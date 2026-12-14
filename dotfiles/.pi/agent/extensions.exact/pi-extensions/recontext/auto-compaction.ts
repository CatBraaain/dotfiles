import type {
  Api,
  AssistantMessage,
  Message,
  Model,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { getCurrentSystemMessage, getSystemMessageText } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  convertToLlm,
  type ProjectedSessionEntry,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  committedPriorReplacementEditIndices,
  createReplacement,
  mapMessageSources,
  matchMessageSources,
  replaceRequestMessages,
  replacementTargetIds,
  type ProjectionManager,
} from "./projection.ts";

export const SUMMARY_INSTRUCTION =
  "次のエージェントが続きを理解できるよう、古い会話を要約せよ。この要約の後に、最新のやり取りが原文のまま続く。要約には、目的、決定事項、制約、現在の作業、未完了のタスクを含めよ。後続の原文から参照される対象と選択肢を明確にせよ。作業を続行せず、ツールを呼び出さず、引継ぎ要約だけを出力せよ。";
export const COMPACTION_THRESHOLD_TOKENS = 32_768;
const CONTEXT_SAFETY_TOKENS = 4_096;
const TARGET_OUTPUT_ROOM_TOKENS = 8_192;
const MAX_OUTPUT_RESERVATION_DIVISOR = 4;
const CHARACTERS_PER_TOKEN = 3.5;
const IMAGE_CHARACTERS = 4800;

export interface InputEstimateScope {
  sessionId: string;
  branch: readonly SessionEntry[];
  entries: ProjectedSessionEntry[];
  sources?: ReadonlyArray<ProjectedSessionEntry | undefined>;
}

interface ScopedEstimateCache {
  branchIndexById: Map<string, number>;
  projectedNonSystem: Message[];
  nonSystemCountByEntryId: Map<string, number>;
}

export interface CompactionCandidate {
  keptExchanges: number;
  targetIds: Set<string>;
  summaryContext: TranscriptContext;
}

export function requiredRemainingTokens(model: Model<Api>): number {
  assertUsableContextWindow(model);
  const usableWindow = model.contextWindow - CONTEXT_SAFETY_TOKENS;
  if (usableWindow <= 0) return 1;
  const modelCap =
    Number.isFinite(model.maxTokens) && model.maxTokens > 0 ? model.maxTokens : usableWindow;
  const outputRoom = Math.min(
    modelCap,
    TARGET_OUTPUT_ROOM_TOKENS,
    Math.max(1, Math.floor(usableWindow / MAX_OUTPUT_RESERVATION_DIVISOR)),
  );
  return CONTEXT_SAFETY_TOKENS + outputRoom;
}

export function remainingTokens(
  model: Model<Api>,
  messages: Message[],
  scope?: InputEstimateScope,
): number {
  assertUsableContextWindow(model);
  const inputTokens = scope ? estimateScopedInput(model, messages, scope) : estimateInput(messages);
  return model.contextWindow - inputTokens;
}

export function compactionCandidates(
  manager: ProjectionManager,
  entries: ProjectedSessionEntry[],
  model: Model<Api>,
  context: TranscriptContext,
): CompactionCandidate[] {
  const sources = matchMessageSources(context.messages, entries);
  const branch = manager.getBranch();
  const sessionId = manager.getSessionId();
  const cache = buildScopedEstimateCache(branch, entries);
  const complete = completedExchanges(context.messages);
  const requiredRemaining = requiredRemainingTokens(model);
  const candidates: CompactionCandidate[] = [];
  for (let keptExchanges = 1; keptExchanges <= complete.length; keptExchanges++) {
    const cut = complete[complete.length - keptExchanges]!;
    const prefix = context.messages.slice(0, cut);
    if (!hasClosedTools(prefix)) continue;
    const targetIds = new Set(
      sources
        .slice(0, cut)
        .filter((entry) => entry !== undefined)
        .map((entry) => entry!.sourceEntry.id),
    );
    const hasAnchor = entries.some(
      ({ sourceEntry, messages }) =>
        targetIds.has(sourceEntry.id) &&
        messages.length > 0 &&
        (sourceEntry.type === "custom_message" ||
          (sourceEntry.type === "message" && sourceEntry.message.role === "user")),
    );
    if (!hasAnchor) continue;
    const emptyReplacement = createReplacement(manager, entries, targetIds, "");
    const laterSystems = context.messages.slice(cut).filter((message) => message.role === "system");
    const summaryPrompt: Message = {
      role: "user",
      content: SUMMARY_INSTRUCTION,
      timestamp: Date.now(),
    };
    const summaryContext = {
      ...context,
      messages: [...prefix, ...laterSystems, summaryPrompt],
    };
    const summarySources: ReadonlyArray<ProjectedSessionEntry | undefined> = [
      ...sources.slice(0, cut),
      ...laterSystems.map(() => undefined),
      undefined,
    ];
    const summaryInputTokens = estimateScopedInput(
      model,
      summaryContext.messages,
      { sessionId, branch, entries, sources: summarySources },
      cache,
    );
    const summaryRemaining = model.contextWindow - summaryInputTokens;
    const compressed = replaceRequestMessages(context.messages, sources, emptyReplacement);
    const compressedRemaining = remainingTokens(model, compressed);
    if (summaryRemaining >= requiredRemaining && compressedRemaining > requiredRemaining)
      candidates.push({ keptExchanges, targetIds, summaryContext });
  }
  return candidates;
}

export function estimateInput(messages: Message[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

function assertUsableContextWindow(model: Model<Api>): void {
  if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0)
    throw new Error("The model has no usable context window");
}

function buildScopedEstimateCache(
  branch: readonly SessionEntry[],
  entries: readonly ProjectedSessionEntry[],
): ScopedEstimateCache {
  const branchIndexById = new Map(branch.map((entry, index) => [entry.id, index]));
  const projectedNonSystem: Message[] = [];
  const nonSystemCountByEntryId = new Map<string, number>();
  for (const entry of entries) {
    for (const message of convertToLlm(entry.messages)) {
      if (message.role !== "system") projectedNonSystem.push(message);
    }
    nonSystemCountByEntryId.set(entry.sourceEntry.id, projectedNonSystem.length);
  }
  return { branchIndexById, projectedNonSystem, nonSystemCountByEntryId };
}

function estimateScopedInput(
  model: Model<Api>,
  messages: Message[],
  scope: InputEstimateScope,
  cache = buildScopedEstimateCache(scope.branch, scope.entries),
): number {
  const sources = scope.sources ?? mapMessageSources(messages, scope.entries);
  if (!sources) return estimateInput(messages);

  const nonSystemCountAt: number[] = [];
  let nonSystemCount = 0;
  let matchedNonSystemCount = 0;
  let prefixMatching = true;
  for (const message of messages) {
    if (message.role !== "system") {
      if (prefixMatching) {
        const projected = cache.projectedNonSystem[nonSystemCount];
        if (projected && sameNonSystemMessage(message, projected)) matchedNonSystemCount++;
        else prefixMatching = false;
      }
      nonSystemCount++;
    }
    nonSystemCountAt.push(nonSystemCount);
  }

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!isSameModelAssistantWithUsage(message, model)) continue;

    const source = sources[index];
    if (!source) continue;
    const usageBranchIndex = cache.branchIndexById.get(source.sourceEntry.id);
    if (usageBranchIndex === undefined) continue;
    const expectedNonSystemCount = cache.nonSystemCountByEntryId.get(source.sourceEntry.id);
    const actualNonSystemCount = nonSystemCountAt[index]!;
    if (expectedNonSystemCount !== actualNonSystemCount) continue;
    if (matchedNonSystemCount < actualNonSystemCount) continue;
    if (isPrefixInvalidated(scope.branch, cache.branchIndexById, usageBranchIndex, scope.sessionId))
      continue;

    const usageTokens = calculateContextTokens(message.usage);
    const trailingMessages = messages.slice(index + 1);
    const trailingTokens = estimateInput(trailingMessages);
    const prefixSystems = messages.slice(0, index + 1).filter((entry) => entry.role === "system");
    const branchSystemsAtUsage = branchSystemMessagesUpTo(scope.branch, usageBranchIndex);
    const prefixSystemDelta = Math.max(
      0,
      estimateEffectiveSystemTokens(prefixSystems) -
        estimateEffectiveSystemTokens(branchSystemsAtUsage),
    );
    return usageTokens + trailingTokens + prefixSystemDelta;
  }

  return estimateInput(messages);
}

function isSameModelAssistantWithUsage(
  message: Message,
  model: Model<Api>,
): message is AssistantMessage {
  if (message.role !== "assistant") return false;
  if (message.provider !== model.provider || message.model !== model.id) return false;
  if (message.stopReason === "aborted" || message.stopReason === "error") return false;
  if (!message.usage) return false;
  const usageTokens = calculateContextTokens(message.usage);
  return Number.isFinite(usageTokens) && usageTokens > 0;
}

function isPrefixInvalidated(
  branch: readonly SessionEntry[],
  branchIndexById: ReadonlyMap<string, number>,
  usageBranchIndex: number,
  sessionId: string,
): boolean {
  const exemptEditIndices = committedPriorReplacementEditIndices(
    branch,
    usageBranchIndex,
    sessionId,
  );
  for (let index = usageBranchIndex + 1; index < branch.length; index++) {
    const entry = branch[index]!;
    if (entry.type === "compaction") return true;
    if (entry.type === "context_edit") {
      if (exemptEditIndices.has(index)) continue;
      const targetIndex = branchIndexById.get(entry.targetId);
      if (targetIndex === undefined || targetIndex <= usageBranchIndex) return true;
      continue;
    }
    const targetIds = replacementTargetIds(entry, sessionId);
    if (!targetIds) continue;
    const touchesPrefix = targetIds.some((targetId) => {
      const targetIndex = branchIndexById.get(targetId);
      return targetIndex === undefined || targetIndex <= usageBranchIndex;
    });
    if (touchesPrefix) return true;
  }
  return false;
}

function sameNonSystemMessage(actual: Message, projected: Message): boolean {
  if (actual.role !== projected.role || actual.timestamp !== projected.timestamp) return false;
  if (actual.role === "toolResult" && projected.role === "toolResult") {
    if (actual.toolCallId !== projected.toolCallId || actual.isError !== projected.isError)
      return false;
  }
  if (typeof actual.content === "string" && typeof projected.content === "string")
    return actual.content === projected.content;
  return JSON.stringify(actual.content) === JSON.stringify(projected.content);
}

function branchSystemMessagesUpTo(
  branch: readonly SessionEntry[],
  lastBranchIndex: number,
): Message[] {
  const systems: Message[] = [];
  for (let index = 0; index <= lastBranchIndex; index++) {
    const entry = branch[index]!;
    if (entry.type === "message" && entry.message.role === "system") systems.push(entry.message);
  }
  return systems;
}

function estimateEffectiveSystemTokens(systemMessages: Message[]): number {
  const current = getCurrentSystemMessage(systemMessages);
  return current ? estimateMessageTokens(current) : 0;
}

function completedExchanges(messages: Message[]): number[] {
  const complete: number[] = [];
  let start: number | undefined;
  let lastConversation: Message | undefined;
  let span: Message[] = [];
  function finish(): void {
    if (
      start !== undefined &&
      lastConversation?.role === "assistant" &&
      lastConversation.stopReason === "stop" &&
      hasClosedTools(span)
    )
      complete.push(start);
  }
  for (const [index, message] of messages.entries()) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      finish();
      start = index;
      span = [];
    }
    span.push(message);
    lastConversation = message;
  }
  finish();
  return complete;
}

function hasClosedTools(messages: Message[]): boolean {
  const pending = new Set<string>();
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall") pending.add(block.id);
      }
    }
    if (message.role === "toolResult" && !pending.delete(message.toolCallId)) return false;
    if (message.role === "user" && pending.size > 0) return false;
  }
  return pending.size === 0;
}

function estimateMessageTokens(message: Message): number {
  let characters = 0;
  if (message.role === "system") {
    characters = getSystemMessageText(message).length;
    if (message.toolsAdded?.length) characters += JSON.stringify(message.toolsAdded).length;
    if (message.toolsRemoved?.length) characters += JSON.stringify(message.toolsRemoved).length;
  } else if (typeof message.content === "string") {
    characters = message.content.length;
  } else {
    for (const block of message.content) {
      switch (block.type) {
        case "text":
          characters += block.text.length;
          break;
        case "thinking":
          characters += block.thinking.length;
          break;
        case "toolCall":
          characters += block.name.length + JSON.stringify(block.arguments).length;
          break;
        case "image":
          characters += IMAGE_CHARACTERS;
          break;
      }
    }
  }
  return Math.ceil(characters / CHARACTERS_PER_TOKEN);
}
