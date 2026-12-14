import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "bun:test";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  normalizeContext,
  getCurrentSystemPrompt,
  getCurrentTools,
  type Message,
} from "@earendil-works/pi-ai";
import {
  compactionCandidates,
  estimateInput,
  remainingTokens,
  requiredRemainingTokens,
  SUMMARY_INSTRUCTION,
} from "./auto-compaction.ts";
import { createReplacement, pendingProjection, REPLACEMENT_STATE } from "./projection.ts";
import {
  appendToolRound,
  assistant,
  commitDrafts,
  fakeModel,
  seedConversation,
  withTotalTokens,
} from "./test-fixture.ts";

function candidates(manager: SessionManager, contextWindow = 16_000) {
  const projection = manager.buildSessionProjection();
  return compactionCandidates(
    manager,
    projection.entries,
    fakeModel({ contextWindow }),
    normalizeContext({ messages: convertToLlm(projection.messages) }),
  );
}

function scopedRemaining(
  manager: SessionManager,
  model = fakeModel(),
  messages = convertToLlm(pendingProjection(manager).entries.flatMap((entry) => entry.messages)),
) {
  return remainingTokens(model, messages, {
    sessionId: manager.getSessionId(),
    branch: manager.getBranch(),
    entries: pendingProjection(manager).entries,
  });
}

function exchange(manager: SessionManager, label: string, chars: number, timestamp: number) {
  const id = manager.appendMessage({ role: "user", content: label + "x".repeat(chars), timestamp });
  manager.appendMessage(assistant(undefined, label + "a".repeat(chars), "stop", timestamp + 1));
  return id;
}

describe("structured input estimates", () => {
  it("rejects invalid context windows", () => {
    for (const contextWindow of [NaN, Infinity, 0, -1]) {
      assert.throws(() => remainingTokens(fakeModel({ contextWindow }), []), /context window/);
    }
  });

  it("does not reuse provider usage recorded before projection edits", () => {
    const reply = assistant(undefined, "x".repeat(35_000));
    reply.usage = { ...reply.usage, input: 1, output: 1, totalTokens: 2 };
    assert.equal(estimateInput([reply]), 10_000);
  });

  it("includes image estimates and system/tool declaration updates", () => {
    const base: Message[] = [
      {
        role: "system",
        content: "instructions",
        toolsAdded: [{ name: "read", description: "r", parameters: { type: "object" } }],
        timestamp: 1,
      },
    ];
    const expanded: Message[] = [
      ...base,
      {
        role: "user",
        content: [{ type: "image", mimeType: "image/png", data: "opaque" }],
        timestamp: 2,
      },
      { role: "system", content: "updated", toolsRemoved: [{ name: "read" }], timestamp: 3 },
    ];
    assert.ok(estimateInput(expanded) > estimateInput(base) + 1_300);
  });
});

describe("finite verbatim retention", () => {
  it("starts with the latest complete exchange and retains the current incomplete suffix", () => {
    const manager = SessionManager.inMemory();
    const ids = seedConversation(manager, 12_500);
    const available = candidates(manager);
    assert.equal(available[0]?.keptExchanges, 1);
    assert.ok(available[0]!.targetIds.has(ids.old));
    assert.equal(available[0]!.targetIds.has(ids.recent), false);
    assert.equal(available[0]!.targetIds.has(ids.pending), false);
    assert.equal(available[0]!.summaryContext.messages.at(-1)?.content, SUMMARY_INSTRUCTION);
  });

  it("expands retention from one exchange to two when the shorter old prefix fits", () => {
    const manager = SessionManager.inMemory();
    exchange(manager, "old", 7_000, 1);
    const middle = exchange(manager, "middle", 15_000, 3);
    exchange(manager, "recent", 1_000, 5);
    manager.appendMessage({ role: "user", content: "new", timestamp: 7 });
    const available = candidates(manager);
    assert.equal(available[0]?.keptExchanges, 2);
    assert.equal(available[0]!.targetIds.has(middle), false);
    assert.ok(available.length <= 3);
  });

  it("rejects a smaller summary prefix when verbatim retention makes the normal request too large", () => {
    const manager = SessionManager.inMemory();
    exchange(manager, "old", 1_000, 1);
    exchange(manager, "recent", 22_000, 3);
    manager.appendMessage({ role: "user", content: "new", timestamp: 5 });
    assert.deepEqual(candidates(manager), []);
  });

  it("keeps parallel calls, all results, and the following response in one exchange", () => {
    const manager = SessionManager.inMemory();
    exchange(manager, "old", 6_000, 1);
    const toolUser = manager.appendMessage({ role: "user", content: "tools", timestamp: 3 });
    const call = assistant(undefined, "", "toolUse", 4);
    call.content = ["one", "two"].map((id) => ({
      type: "toolCall",
      id,
      name: "read",
      arguments: {},
    }));
    const callId = manager.appendMessage(call);
    const resultIds = ["two", "one"].map((toolCallId, index) =>
      manager.appendMessage({
        role: "toolResult",
        toolName: "read",
        toolCallId,
        content: [{ type: "text", text: "result" }],
        isError: false,
        timestamp: 5 + index,
      }),
    );
    const replyId = manager.appendMessage(assistant(undefined, "finished tools", "stop", 7));
    manager.appendMessage({ role: "user", content: "new unfinished request", timestamp: 8 });
    const candidate = candidates(manager)[0]!;
    for (const id of [toolUser, callId, ...resultIds, replyId])
      assert.equal(candidate.targetIds.has(id), false);
  });

  it("does not cut an unresolved tool batch at a later user message", () => {
    const manager = SessionManager.inMemory();
    exchange(manager, "old", 6_000, 1);
    const call = assistant(undefined, "", "toolUse", 4);
    call.content = [{ type: "toolCall", id: "missing", name: "read", arguments: {} }];
    manager.appendMessage({ role: "user", content: "unfinished tools", timestamp: 3 });
    manager.appendMessage(call);
    exchange(manager, "newer", 100, 5);
    manager.appendMessage({ role: "user", content: "current", timestamp: 7 });
    const available = candidates(manager);
    assert.equal(
      available.some((candidate) => candidate.targetIds.has(manager.getBranch()[2]!.id)),
      false,
    );
  });

  it("preserves the exact structured prefix and the effective later system/tool state", () => {
    const manager = SessionManager.inMemory();
    seedConversation(manager, 12_500);
    manager.appendMessage({
      role: "system",
      content: "later rules",
      sections: { policy: "new policy" },
      toolsAdded: [{ name: "new_tool", description: "n", parameters: {} }],
      toolsRemoved: [{ name: "old_tool" }],
      timestamp: 7,
    });
    const normal = convertToLlm(manager.buildSessionProjection().messages);
    const candidate = candidates(manager)[0]!;
    assert.deepEqual(candidate.summaryContext.messages.slice(0, 3), normal.slice(0, 3));
    assert.strictEqual(candidate.summaryContext.messages[2], normal[2]);
    assert.equal(
      getCurrentSystemPrompt(candidate.summaryContext.messages),
      getCurrentSystemPrompt(normal),
    );
    assert.deepEqual(getCurrentTools(candidate.summaryContext.messages), getCurrentTools(normal));
  });

  it("computes required remaining tokens across normal, small, and invalid model limits", () => {
    assert.equal(
      requiredRemainingTokens(fakeModel({ contextWindow: 272_000, maxTokens: 128_000 })),
      12_288,
    );
    assert.equal(
      requiredRemainingTokens(fakeModel({ contextWindow: 16_384, maxTokens: 8_000 })),
      4_096 + 3_072,
    );
    assert.equal(
      requiredRemainingTokens(fakeModel({ contextWindow: 39_000, maxTokens: 1_000 })),
      5_096,
    );
    assert.equal(requiredRemainingTokens(fakeModel({ contextWindow: 4_096, maxTokens: 1_000 })), 1);
    assert.equal(
      requiredRemainingTokens(fakeModel({ contextWindow: 272_000, maxTokens: 0 })),
      12_288,
    );
    assert.equal(
      requiredRemainingTokens(fakeModel({ contextWindow: 272_000, maxTokens: Number.NaN })),
      12_288,
    );
    for (const contextWindow of [NaN, Infinity, 0, -1]) {
      assert.throws(() => requiredRemainingTokens(fakeModel({ contextWindow })), /context window/);
    }
  });

  it("accepts a prefix with the required reply room available for the summary, but not one token less", () => {
    const manager = SessionManager.inMemory();
    seedConversation(manager, 7_000);
    const projection = manager.buildSessionProjection();
    const context = normalizeContext({ messages: convertToLlm(projection.messages) });
    const [first] = candidates(manager);
    const prefixTokens = estimateInput(first!.summaryContext.messages);
    const exactWindow = prefixTokens + 4_096 + 1_000;
    const fittingModel = fakeModel({ contextWindow: exactWindow, maxTokens: 1_000 });
    assert.equal(requiredRemainingTokens(fittingModel), 5_096);
    assert.equal(
      compactionCandidates(manager, projection.entries, fittingModel, context).length,
      1,
    );
    const tightModel = fakeModel({ contextWindow: exactWindow - 1, maxTokens: 1_000 });
    assert.deepEqual(compactionCandidates(manager, projection.entries, tightModel, context), []);
  });

  it("uses same-model observed usage plus trailing tokens when estimating remaining capacity", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({
      provider: "openai-codex",
      id: "gpt-6.3-astra",
      contextWindow: 272_000,
      maxTokens: 128_000,
    });
    manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 2), 250_000));
    manager.appendMessage({ role: "user", content: "x".repeat(350), timestamp: 3 });
    assert.equal(scopedRemaining(manager, model), 272_000 - (250_000 + 100));
  });

  it("ignores observed usage recorded by a different provider or model", () => {
    const manager = SessionManager.inMemory();
    const previous = fakeModel({ provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 });
    const current = fakeModel({
      provider: "openai-codex",
      id: "gpt-6.3-astra",
      contextWindow: 272_000,
      maxTokens: 128_000,
    });
    manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(previous, "reply", "stop", 2), 269_007));
    manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
    const messages = convertToLlm(manager.buildSessionProjection().messages);
    assert.equal(scopedRemaining(manager, current, messages), 272_000 - estimateInput(messages));
  });

  it("reuses an earlier same-model usage and adds structural estimates for later different-model turns", () => {
    const manager = SessionManager.inMemory();
    const current = fakeModel({
      provider: "openai-codex",
      id: "gpt-6.3-astra",
      contextWindow: 272_000,
      maxTokens: 128_000,
    });
    const other = fakeModel({ provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 });
    manager.appendMessage({ role: "user", content: "turn one", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(current, "reply one", "stop", 2), 50_000));
    const userTwo = { role: "user" as const, content: "u".repeat(3_500), timestamp: 3 };
    const replyTwo = withTotalTokens(assistant(other, "a".repeat(3_500), "stop", 4), 260_000);
    const userThree = { role: "user" as const, content: "x".repeat(350), timestamp: 5 };
    manager.appendMessage(userTwo);
    manager.appendMessage(replyTwo);
    manager.appendMessage(userThree);
    const trailingTokens = estimateInput([userTwo, replyTwo, userThree]);
    assert.equal(scopedRemaining(manager, current), 272_000 - (50_000 + trailingTokens));
  });

  it("ignores missing or non-finite assistant usage safely", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    const corrupted = assistant(model, "reply", "stop", 2);
    corrupted.usage = { ...corrupted.usage, totalTokens: Number.POSITIVE_INFINITY };
    manager.appendMessage(corrupted);
    manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
    const messages = convertToLlm(manager.buildSessionProjection().messages);
    assert.equal(scopedRemaining(manager, model, messages), 272_000 - estimateInput(messages));
  });

  it("invalidates observed usage after a prefix context_edit", () => {
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    const manager = SessionManager.inMemory();
    const userId = manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 2), 250_000));
    manager.appendContextEdit(userId, { content: "replaced" });
    manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
    const messages = convertToLlm(manager.buildSessionProjection().messages);
    assert.equal(scopedRemaining(manager, model, messages), 272_000 - estimateInput(messages));
  });

  it("invalidates observed usage after a standard compaction", () => {
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    const keptId = manager.appendMessage(
      withTotalTokens(assistant(model, "reply", "stop", 2), 250_000),
    );
    manager.appendCompaction("summary", keptId, 250_000);
    manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
    const messages = convertToLlm(manager.buildSessionProjection().messages);
    assert.equal(scopedRemaining(manager, model, messages), 272_000 - estimateInput(messages));
  });

  it("invalidates observed usage after a later pending replacement targeting the prefix", () => {
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    const manager = SessionManager.inMemory();
    const userId = manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 2), 250_000));
    const state = createReplacement(
      manager,
      manager.buildSessionProjection().entries,
      new Set([userId]),
      "summary",
    );
    manager.appendCustomEntry(REPLACEMENT_STATE, state);
    manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
    const messages = convertToLlm(
      pendingProjection(manager).entries.flatMap((entry) => entry.messages),
    );
    assert.equal(scopedRemaining(manager, model, messages), 272_000 - estimateInput(messages));
  });

  it("preserves post-compaction usage after turn_end commits the preceding replacement", () => {
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    const manager = SessionManager.inMemory();
    const oldUserId = manager.appendMessage({ role: "user", content: "old task", timestamp: 1 });
    const oldReplyId = manager.appendMessage(
      withTotalTokens(assistant(model, "old reply", "stop", 2), 250_000),
    );
    manager.appendMessage({ role: "user", content: "recent task", timestamp: 3 });
    const replacement = createReplacement(
      manager,
      manager.buildSessionProjection().entries,
      new Set([oldUserId, oldReplyId]),
      "compact handoff",
    );
    manager.appendCustomEntry(REPLACEMENT_STATE, replacement);
    manager.appendMessage(
      withTotalTokens(assistant(model, "post-compact reply", "stop", 4), 40_000),
    );
    commitDrafts(manager, pendingProjection(manager).drafts);
    manager.appendMessage({ role: "user", content: "x".repeat(350), timestamp: 5 });
    assert.equal(scopedRemaining(manager, model), 272_000 - (40_000 + 100));

    manager.appendContextEdit(oldUserId, { content: "manually rewritten" });
    const rewrittenMessages = convertToLlm(manager.buildSessionProjection().messages);
    assert.equal(
      scopedRemaining(manager, model, rewrittenMessages),
      272_000 - estimateInput(rewrittenMessages),
    );
  });

  it("keeps observed usage when a later context_edit removes a failed turn after the valid reply", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 2), 250_000));
    manager.appendMessage({ role: "user", content: "x".repeat(350), timestamp: 3 });
    const failedId = manager.appendMessage(assistant(model, "", "error", 4));
    manager.appendContextEdit(failedId, null);
    assert.equal(scopedRemaining(manager, model), 272_000 - (250_000 + 100));
  });

  it("falls back to structural estimate when a context hook mutates prefix content including equal-length rewrites", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "user", content: "short", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 2), 100_000));
    manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
    const expanded = convertToLlm(manager.buildSessionProjection().messages).map((message, index) =>
      index === 0 && message.role === "user"
        ? { ...message, content: "x".repeat(35_000) }
        : message,
    );
    assert.equal(scopedRemaining(manager, model, expanded), 272_000 - estimateInput(expanded));

    const equalLengthRewrite = convertToLlm(manager.buildSessionProjection().messages).map(
      (message, index) =>
        index === 0 && message.role === "user" ? { ...message, content: "OTHER" } : message,
    );
    assert.equal(
      scopedRemaining(manager, model, equalLengthRewrite),
      272_000 - estimateInput(equalLengthRewrite),
    );
  });

  it("adds folded and force-replaced system prompt growth when estimating from observed usage", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "system", content: "initial", timestamp: 1 });
    manager.appendMessage({ role: "user", content: "old", timestamp: 2 });
    manager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 3), 250_000));
    manager.appendMessage({ role: "system", content: "s".repeat(3_500), timestamp: 4 });
    manager.appendMessage({ role: "user", content: "x".repeat(350), timestamp: 5 });
    const raw = convertToLlm(manager.buildSessionProjection().messages);
    const foldedSystem: Message = {
      role: "system",
      content: "initial\n" + "s".repeat(3_500),
      timestamp: 4,
    };
    const folded: Message[] = [foldedSystem, ...raw.filter((message) => message.role !== "system")];
    const initialTokens = estimateInput([{ role: "system", content: "initial", timestamp: 1 }]);
    const foldedDelta = estimateInput([foldedSystem]) - initialTokens;
    assert.equal(scopedRemaining(manager, model, folded), 272_000 - (250_000 + 100 + foldedDelta));

    const partialFold: Message[] = [
      { role: "system", content: "initial\n" + "a".repeat(1_400), timestamp: 4 },
      ...raw.filter((message) => message.role !== "system"),
      { role: "system", content: "b".repeat(2_100), timestamp: 6 },
    ];
    const partialDelta = estimateInput([partialFold[0]!]) - initialTokens + 600;
    assert.equal(
      scopedRemaining(manager, model, partialFold),
      272_000 - (250_000 + 100 + partialDelta),
    );

    const forcedManager = SessionManager.inMemory();
    forcedManager.appendMessage({ role: "system", content: "initial", timestamp: 1 });
    forcedManager.appendMessage({ role: "user", content: "old", timestamp: 2 });
    forcedManager.appendMessage(withTotalTokens(assistant(model, "reply", "stop", 3), 250_000));
    forcedManager.appendMessage({ role: "user", content: "x".repeat(350), timestamp: 4 });
    const forcedRaw = convertToLlm(forcedManager.buildSessionProjection().messages);
    const forcedSystem: Message = { role: "system", content: "f".repeat(70_000), timestamp: 1 };
    const forced = [forcedSystem, ...forcedRaw.slice(1)];
    const forcedDelta = estimateInput([forcedSystem]) - initialTokens;
    assert.equal(
      scopedRemaining(forcedManager, model, forced),
      272_000 - (250_000 + 100 + forcedDelta),
    );
  });

  it("does not reuse pre-replacement usage from kept exchanges when sizing the compressed request", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "user", content: "old", timestamp: 1 });
    manager.appendMessage(withTotalTokens(assistant(model, "old reply", "stop", 2), 150_000));
    manager.appendMessage({ role: "user", content: "recent", timestamp: 3 });
    manager.appendMessage(withTotalTokens(assistant(model, "recent reply", "stop", 4), 265_000));
    manager.appendMessage({ role: "user", content: "pending", timestamp: 5 });
    const projection = manager.buildSessionProjection();
    const available = compactionCandidates(
      manager,
      projection.entries,
      model,
      normalizeContext({ messages: convertToLlm(projection.messages) }),
    );
    assert.equal(available.length, 1);
    assert.equal(available[0]?.keptExchanges, 1);
  });

  it("expands retention past tight summary prefixes that leave less than the required output room", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "user", content: "OLD " + "x".repeat(700_000), timestamp: 1 });
    manager.appendMessage(assistant(model, "old reply", "stop", 2));
    manager.appendMessage({ role: "user", content: "MID " + "m".repeat(245_000), timestamp: 3 });
    manager.appendMessage(assistant(model, "mid reply", "stop", 4));
    manager.appendMessage({ role: "user", content: "RECENT", timestamp: 5 });
    manager.appendMessage(assistant(model, "recent reply", "stop", 6));
    manager.appendMessage({ role: "user", content: "pending", timestamp: 7 });
    const projection = manager.buildSessionProjection();
    const available = compactionCandidates(
      manager,
      projection.entries,
      model,
      normalizeContext({ messages: convertToLlm(projection.messages) }),
    );
    assert.equal(available[0]?.keptExchanges, 2);
    assert.ok(
      remainingTokens(model, available[0]!.summaryContext.messages) >=
        requiredRemainingTokens(model),
    );
  });

  it("leaves an initial oversized user message unchanged when no complete exchange exists", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "x".repeat(100_000), timestamp: 1 });
    assert.deepEqual(candidates(manager), []);
    assert.equal(manager.getEntries().length, 1);
  });
});

describe("completed tool-round fallback", () => {
  it("prefers completed-exchange boundaries over tool-round fallback whenever an exchange candidate fits", () => {
    const manager = SessionManager.inMemory();
    const oldId = exchange(manager, "OLD_EXCHANGE", 12_000, 1);
    const recentId = exchange(manager, "RECENT_EXCHANGE", 500, 3);
    manager.appendMessage({ role: "user", content: "ONGOING", timestamp: 5 });
    const round1 = appendToolRound(manager, {
      callIds: ["c1"],
      resultChars: 500,
      label: "R1",
      timestamp: 6,
    });
    appendToolRound(manager, { callIds: ["c2"], resultChars: 500, label: "R2", timestamp: 8 });
    const available = candidates(manager, 16_000);
    assert.equal(available[0]?.keptExchanges, 1);
    assert.equal(available[0]?.toolRound, undefined);
    assert.ok(available[0]!.targetIds.has(oldId));
    assert.equal(available[0]!.targetIds.has(recentId), false);
    assert.equal(available[0]!.targetIds.has(round1.callId), false);
  });

  it("expands kept tool rounds until the summary fits and returns only the first valid candidate", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 272_000, maxTokens: 128_000 });
    manager.appendMessage({ role: "user", content: "LONG_LOOP", timestamp: 1 });
    const round1 = appendToolRound(manager, {
      callIds: ["c1"],
      resultChars: Math.floor(100_000 * 3.5),
      label: "R1",
      timestamp: 2,
      model,
    });
    const round2 = appendToolRound(manager, {
      callIds: ["c2"],
      resultChars: Math.floor(50_000 * 3.5),
      label: "R2",
      timestamp: 4,
      model,
    });
    const round3 = appendToolRound(manager, {
      callIds: ["c3"],
      resultChars: Math.floor(115_000 * 3.5),
      label: "R3",
      timestamp: 6,
      model,
    });
    const round4 = appendToolRound(manager, {
      callIds: ["c4"],
      resultChars: 1_000,
      label: "R4",
      timestamp: 8,
      model,
    });
    const projection = manager.buildSessionProjection();
    const available = compactionCandidates(
      manager,
      projection.entries,
      model,
      normalizeContext({ messages: convertToLlm(projection.messages) }),
    );
    assert.equal(available.length, 1);
    assert.equal(available[0]?.keptToolRounds, 2);
    assert.ok(available[0]!.targetIds.has(round1.callId));
    assert.ok(available[0]!.targetIds.has(round2.callId));
    assert.equal(available[0]!.targetIds.has(round3.callId), false);
    assert.equal(available[0]!.targetIds.has(round4.callId), false);
    assert.ok(
      remainingTokens(model, available[0]!.summaryContext.messages) >=
        requiredRemainingTokens(model),
    );
  });

  it("does not split an incomplete parallel call or cross a non-tool interruption or earlier unresolved batch", () => {
    const partial = SessionManager.inMemory();
    partial.appendMessage({ role: "user", content: "TASK", timestamp: 1 });
    appendToolRound(partial, { callIds: ["c1"], resultChars: 12_000, label: "R1", timestamp: 2 });
    const unfinished = assistant(undefined, "", "toolUse", 4);
    unfinished.content = [
      { type: "toolCall", id: "c2a", name: "read", arguments: {} },
      { type: "toolCall", id: "c2b", name: "read", arguments: {} },
    ];
    partial.appendMessage(unfinished);
    partial.appendMessage({
      role: "toolResult",
      toolName: "read",
      toolCallId: "c2a",
      content: [{ type: "text", text: "partial" }],
      isError: false,
      timestamp: 5,
    });
    assert.deepEqual(candidates(partial, 18_000), []);

    const interrupted = SessionManager.inMemory();
    interrupted.appendMessage({ role: "user", content: "TASK", timestamp: 1 });
    appendToolRound(interrupted, {
      callIds: ["c1"],
      resultChars: 8_000,
      label: "R1",
      timestamp: 2,
    });
    interrupted.appendMessage(assistant(undefined, "partial text", "length", 4));
    appendToolRound(interrupted, {
      callIds: ["c2"],
      resultChars: 1_000,
      label: "R2",
      timestamp: 5,
    });
    assert.deepEqual(candidates(interrupted, 18_000), []);

    const unresolvedBefore = SessionManager.inMemory();
    unresolvedBefore.appendMessage({ role: "user", content: "BROKEN", timestamp: 1 });
    const orphan = assistant(undefined, "", "toolUse", 2);
    orphan.content = [{ type: "toolCall", id: "missing", name: "read", arguments: {} }];
    unresolvedBefore.appendMessage(orphan);
    unresolvedBefore.appendMessage({ role: "user", content: "ONGOING", timestamp: 3 });
    appendToolRound(unresolvedBefore, {
      callIds: ["c1"],
      resultChars: 8_000,
      label: "R1",
      timestamp: 4,
    });
    appendToolRound(unresolvedBefore, {
      callIds: ["c2"],
      resultChars: 1_000,
      label: "R2",
      timestamp: 6,
    });
    assert.deepEqual(candidates(unresolvedBefore, 18_000), []);
  });

  it("does not compact inside a completed exchange or after non-editable compaction/bash inputs", () => {
    const completed = SessionManager.inMemory();
    completed.appendMessage({ role: "user", content: "DONE_TASK", timestamp: 1 });
    appendToolRound(completed, { callIds: ["c1"], resultChars: 12_000, label: "R1", timestamp: 2 });
    appendToolRound(completed, { callIds: ["c2"], resultChars: 12_000, label: "R2", timestamp: 4 });
    completed.appendMessage(assistant(undefined, "final answer", "stop", 6));
    assert.deepEqual(candidates(completed, 18_000), []);

    const compacted = SessionManager.inMemory();
    compacted.appendCompaction("LEGACY", null, 1);
    appendToolRound(compacted, { callIds: ["c1"], resultChars: 12_000, label: "R1", timestamp: 2 });
    appendToolRound(compacted, { callIds: ["c2"], resultChars: 1_000, label: "R2", timestamp: 4 });
    assert.deepEqual(candidates(compacted, 18_000), []);

    const bashed = SessionManager.inMemory();
    bashed.appendMessage({
      role: "bashExecution",
      command: "ls",
      output: "ok",
      exitCode: 0,
      cancelled: false,
      truncated: false,
      timestamp: 1,
    });
    appendToolRound(bashed, { callIds: ["c1"], resultChars: 12_000, label: "R1", timestamp: 2 });
    appendToolRound(bashed, { callIds: ["c2"], resultChars: 1_000, label: "R2", timestamp: 4 });
    assert.deepEqual(candidates(bashed, 18_000), []);
  });

  it("replaces a large previous tool-round summary during capacity evaluation on re-compaction", () => {
    const manager = SessionManager.inMemory();
    const model = fakeModel({ contextWindow: 24_000, maxTokens: 8_000 });
    const anchor = manager.appendMessage({ role: "user", content: "RECOMPACT_TASK", timestamp: 1 });
    const round1 = appendToolRound(manager, {
      callIds: ["c1"],
      resultChars: 2_000,
      label: "R1",
      timestamp: 2,
      model,
    });
    const round2 = appendToolRound(manager, {
      callIds: ["c2"],
      resultChars: 1_000,
      label: "R2",
      timestamp: 4,
      model,
    });
    const largePriorSummary = "p".repeat(Math.floor(14_500 * 3.5));
    const firstState = createReplacement(
      manager,
      pendingProjection(manager).entries,
      new Set([anchor, round1.callId, ...round1.resultIds]),
      largePriorSummary,
      { anchorId: anchor, guardedIds: new Set() },
    );
    manager.appendCustomEntry(REPLACEMENT_STATE, firstState);
    commitDrafts(manager, pendingProjection(manager).drafts);

    const round3 = appendToolRound(manager, {
      callIds: ["c3"],
      resultChars: 3_500,
      label: "R3",
      timestamp: 6,
      model,
    });
    const projection = pendingProjection(manager).entries;
    const messages = convertToLlm(projection.flatMap((entry) => entry.messages));
    const available = compactionCandidates(
      manager,
      projection,
      model,
      normalizeContext({ messages }),
    );
    assert.equal(available.length, 1);
    assert.equal(available[0]?.keptToolRounds, 1);
    assert.ok(available[0]!.targetIds.has(round2.callId));
    assert.equal(available[0]!.targetIds.has(round3.callId), false);
    assert.match(
      JSON.stringify(available[0]!.summaryContext.messages),
      new RegExp(largePriorSummary.slice(0, 40)),
    );
  });

  it("accounts for attached images on the ongoing input when sizing the compressed request", () => {
    const manager = SessionManager.inMemory();
    const images = Array.from({ length: 12 }, () => ({
      type: "image" as const,
      mimeType: "image/png",
      data: "opaque",
    }));
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "IMAGE_TASK" }, ...images],
      timestamp: 1,
    });
    appendToolRound(manager, { callIds: ["c1"], resultChars: 1_000, label: "R1", timestamp: 2 });
    appendToolRound(manager, { callIds: ["c2"], resultChars: 1_000, label: "R2", timestamp: 4 });
    assert.deepEqual(candidates(manager, 18_000), []);
  });
});

describe("summary instruction specification", () => {
  it("matches the summary instruction in the specification exactly", () => {
    const spec = readFileSync(new URL("./SPEC.md", import.meta.url), "utf8");
    const sectionHeading = "## 自動圧縮プロンプト\n";
    const sectionStart = spec.indexOf(sectionHeading);
    assert.notEqual(sectionStart, -1);
    assert.equal(spec.indexOf(sectionHeading, sectionStart + sectionHeading.length), -1);

    const nextSectionStart = spec.indexOf("\n## ", sectionStart + sectionHeading.length);
    const section = spec.slice(
      sectionStart,
      nextSectionStart === -1 ? spec.length : nextSectionStart,
    );
    const openingFence = "```text\n";
    const openingFenceStart = section.indexOf(openingFence);
    assert.notEqual(openingFenceStart, -1);
    assert.equal(section.indexOf(openingFence, openingFenceStart + openingFence.length), -1);

    const instructionStart = openingFenceStart + openingFence.length;
    const closingFence = "\n```";
    const closingFenceStart = section.indexOf(closingFence, instructionStart);
    assert.notEqual(closingFenceStart, -1);
    assert.equal(section.indexOf(closingFence, closingFenceStart + closingFence.length), -1);

    const specificationInstruction = section.slice(instructionStart, closingFenceStart);
    assert.equal(specificationInstruction, SUMMARY_INSTRUCTION);
  });
});
