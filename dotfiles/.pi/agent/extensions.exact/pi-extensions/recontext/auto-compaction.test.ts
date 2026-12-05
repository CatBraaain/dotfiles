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
  SUMMARY_INSTRUCTION,
} from "./auto-compaction.ts";
import { assistant, fakeModel, seedConversation } from "./test-fixture.ts";

function candidates(manager: SessionManager, contextWindow = 12_000) {
  const projection = manager.buildSessionProjection();
  return compactionCandidates(
    manager,
    projection.entries,
    fakeModel({ contextWindow }),
    normalizeContext({ messages: convertToLlm(projection.messages) }),
  );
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

  it("accepts a prefix with one token available for the summary, but not zero", () => {
    const manager = SessionManager.inMemory();
    seedConversation(manager, 7_000);
    const [first] = candidates(manager);
    const prefixTokens = estimateInput(first!.summaryContext.messages);
    assert.equal(candidates(manager, prefixTokens + 1).length, 1);
    assert.deepEqual(candidates(manager, prefixTokens), []);
  });

  it("leaves an initial oversized user message unchanged when no complete exchange exists", () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "user", content: "x".repeat(100_000), timestamp: 1 });
    assert.deepEqual(candidates(manager), []);
    assert.equal(manager.getEntries().length, 1);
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
