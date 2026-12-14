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
  activeToolSummaryBaseBlocks,
  committedPriorReplacementEditIndices,
  isEditable,
  isUserAnchor,
  mapMessageSources,
  matchMessageSources,
  previewReplacedMessages,
  replacementTargetIds,
  type ProjectionManager,
  type ToolRoundTarget,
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
  keptToolRounds?: number;
  targetIds: Set<string>;
  toolRound?: ToolRoundTarget;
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
  const scopeBase = { sessionId, branch, entries };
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
    const anchor = entries.find(
      ({ sourceEntry, messages }) =>
        targetIds.has(sourceEntry.id) &&
        messages.some((message) => message.role !== "system") &&
        isUserAnchor(sourceEntry),
    );
    if (!anchor) continue;
    const { summaryContext, summarySources } = buildSummaryContext(context, sources, cut);
    const compressed = previewReplacedMessages(
      context.messages,
      sources,
      targetIds,
      anchor.sourceEntry.id,
      "",
    );
    if (
      fitsCompactionBudget(
        model,
        summaryContext.messages,
        { ...scopeBase, sources: summarySources },
        cache,
        compressed,
        requiredRemaining,
      )
    ) {
      candidates.push({ keptExchanges, targetIds, summaryContext });
    }
  }
  if (candidates.length > 0) return candidates;
  return findToolRoundCandidate(
    manager,
    branch,
    entries,
    model,
    context,
    sources,
    complete,
    scopeBase,
    cache,
    requiredRemaining,
  );
}

export function estimateInput(messages: Message[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
}

function assertUsableContextWindow(model: Model<Api>): void {
  if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0)
    throw new Error("The model has no usable context window");
}

function buildSummaryContext(
  context: TranscriptContext,
  sources: ReadonlyArray<ProjectedSessionEntry | undefined>,
  cut: number,
): {
  summaryContext: TranscriptContext;
  summarySources: ReadonlyArray<ProjectedSessionEntry | undefined>;
} {
  const prefix = context.messages.slice(0, cut);
  const laterSystems = context.messages.slice(cut).filter((message) => message.role === "system");
  const summaryPrompt: Message = {
    role: "user",
    content: SUMMARY_INSTRUCTION,
    timestamp: Date.now(),
  };
  return {
    summaryContext: { ...context, messages: [...prefix, ...laterSystems, summaryPrompt] },
    summarySources: [...sources.slice(0, cut), ...laterSystems.map(() => undefined), undefined],
  };
}

function fitsCompactionBudget(
  model: Model<Api>,
  summaryMessages: Message[],
  summaryScope: InputEstimateScope,
  cache: ScopedEstimateCache,
  compressedMessages: Message[],
  requiredRemaining: number,
): boolean {
  const summaryRemaining =
    model.contextWindow - estimateScopedInput(model, summaryMessages, summaryScope, cache);
  const compressedRemaining = remainingTokens(model, compressedMessages);
  return summaryRemaining >= requiredRemaining && compressedRemaining > requiredRemaining;
}

function findToolRoundCandidate(
  manager: ProjectionManager,
  branch: readonly SessionEntry[],
  entries: ProjectedSessionEntry[],
  model: Model<Api>,
  context: TranscriptContext,
  sources: ReadonlyArray<ProjectedSessionEntry | undefined>,
  complete: readonly number[],
  scopeBase: Omit<InputEstimateScope, "sources">,
  cache: ScopedEstimateCache,
  requiredRemaining: number,
): CompactionCandidate[] {
  const latestInputIndex = context.messages.findLastIndex((message) => message.role === "user");
  if (latestInputIndex < 0 || complete.at(-1) === latestInputIndex) return [];
  const anchorEntry = sources[latestInputIndex];
  if (!anchorEntry || !isUserAnchor(anchorEntry.sourceEntry)) return [];
  if (!hasClosedTools(context.messages.slice(0, latestInputIndex + 1))) return [];

  const roundLastIndices = consecutiveEditableToolRoundEnds(
    context.messages,
    sources,
    latestInputIndex + 1,
  );
  if (roundLastIndices.length <= 1) return [];

  const anchorId = anchorEntry.sourceEntry.id;
  const priorBaseBlocks = activeToolSummaryBaseBlocks(manager, anchorEntry, branch);
  for (let keptToolRounds = 1; keptToolRounds < roundLastIndices.length; keptToolRounds++) {
    const cut = roundLastIndices[roundLastIndices.length - keptToolRounds - 1]! + 1;
    const targetIds = new Set<string>([anchorId]);
    for (let index = latestInputIndex + 1; index < cut; index++) {
      const source = sources[index];
      if (source) targetIds.add(source.sourceEntry.id);
    }
    const { summaryContext, summarySources } = buildSummaryContext(context, sources, cut);
    const compressed = previewReplacedMessages(context.messages, sources, targetIds, anchorId, "", {
      priorBaseBlocks,
    });
    if (
      !fitsCompactionBudget(
        model,
        summaryContext.messages,
        { ...scopeBase, sources: summarySources },
        cache,
        compressed,
        requiredRemaining,
      )
    ) {
      continue;
    }
    const guardedIds = collectPrefixGuardedIds(entries, targetIds);
    return [
      {
        keptExchanges: 0,
        keptToolRounds,
        targetIds,
        toolRound: { anchorId, guardedIds },
        summaryContext,
      },
    ];
  }
  return [];
}

function consecutiveEditableToolRoundEnds(
  messages: readonly Message[],
  sources: ReadonlyArray<ProjectedSessionEntry | undefined>,
  startIndex: number,
): number[] {
  const lastIndices: number[] = [];
  let pending: Set<string> | undefined;
  for (let index = startIndex; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "system") continue;
    const source = sources[index];
    if (!source || !isEditable(source.sourceEntry)) break;
    if (!pending) {
      if (message.role !== "assistant" || message.stopReason !== "toolUse") break;
      const callIds = extractToolCallIds(message);
      if (!callIds) break;
      pending = callIds;
      continue;
    }
    if (message.role !== "toolResult" || !pending.delete(message.toolCallId)) break;
    if (pending.size === 0) {
      lastIndices.push(index);
      pending = undefined;
    }
  }
  return lastIndices;
}

function extractToolCallIds(message: AssistantMessage): Set<string> | undefined {
  const callIds = new Set<string>();
  for (const block of message.content) {
    if (block.type !== "toolCall") continue;
    if (!block.id || callIds.has(block.id)) return undefined;
    callIds.add(block.id);
  }
  return callIds.size > 0 ? callIds : undefined;
}

function collectPrefixGuardedIds(
  entries: readonly ProjectedSessionEntry[],
  targetIds: ReadonlySet<string>,
): Set<string> {
  const lastPrefixEntryIndex = entries.findLastIndex((entry) =>
    targetIds.has(entry.sourceEntry.id),
  );
  const guardedIds = new Set<string>();
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!.sourceEntry;
    if (targetIds.has(entry.id)) continue;
    if (index <= lastPrefixEntryIndex) {
      if (
        entry.type === "message" ||
        entry.type === "custom_message" ||
        entry.type === "compaction" ||
        entry.type === "branch_summary"
      ) {
        guardedIds.add(entry.id);
      }
    } else if (entry.type === "message" && entry.message.role === "system") {
      guardedIds.add(entry.id);
    }
  }
  return guardedIds;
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
  if (actual.content === projected.content) return true;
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
