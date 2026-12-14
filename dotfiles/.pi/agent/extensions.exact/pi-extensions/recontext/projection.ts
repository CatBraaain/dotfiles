import { createHash, randomUUID } from "node:crypto";
import {
  convertToLlm,
  type ContextEditEntryDraft,
  type ProjectedSessionEntry,
  type ExtensionContext,
  type SessionBoundaryDraft,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent, Message, TextContent, UserMessage } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export type ProjectionManager = ExtensionContext["sessionManager"];

export const REPLACEMENT_STATE = "recontext-projection";
export const HANDOFF_COUNTER_STATE = "handoff-session-counter";
const REPLACEMENT_COMMITTED = "recontext-committed";
const STATE_VERSION = 1;
const EMPTY_MESSAGES_FINGERPRINT = createHash("sha256").update("[]").digest("hex");

interface ContextBranch {
  sessionId: string;
  leafId: string | null;
  entryCount: number;
}

export function captureContextBranch(manager: ProjectionManager): ContextBranch {
  return {
    sessionId: manager.getSessionId(),
    leafId: manager.getLeafId(),
    entryCount: manager.getEntries().length,
  };
}

export function isCurrentContextBranch(
  manager: ProjectionManager,
  baseline: ContextBranch,
): boolean {
  if (manager.getSessionId() !== baseline.sessionId) return false;
  if (manager.getLeafId() === baseline.leafId) return true;
  const branch = manager.getBranch();
  const baselineIndex = branch.findIndex((entry) => entry.id === baseline.leafId);
  if (baseline.leafId !== null && baselineIndex < 0) return false;
  const suffix = branch.slice(baselineIndex + 1);
  const appended = manager.getEntries().slice(baseline.entryCount);
  return (
    suffix.length === appended.length &&
    suffix.every(
      (entry, index) => entry.id === appended[index]?.id && isContextNeutralMetadata(entry),
    )
  );
}

function isContextNeutralMetadata(entry: SessionEntry): boolean {
  if (entry.type === "session_info") return true;
  if (entry.type !== "custom") return false;
  return ![REPLACEMENT_STATE, REPLACEMENT_COMMITTED, HANDOFF_COUNTER_STATE].includes(
    entry.customType,
  );
}

const targetRefSchema = Type.Object({ id: Type.String(), fingerprint: Type.String() });
const contentBlockSchema = Type.Union([
  Type.Object({
    type: Type.Literal("text"),
    text: Type.String(),
    textSignature: Type.Optional(Type.String()),
  }),
  Type.Object({
    type: Type.Literal("image"),
    data: Type.String(),
    mimeType: Type.String(),
  }),
]);
const toolSummarySchema = Type.Object({
  baseBlocks: Type.Integer({ minimum: 0 }),
  replaced: Type.Boolean(),
  resultFingerprint: Type.String(),
});
const replacementSchema = Type.Object({
  version: Type.Literal(STATE_VERSION),
  id: Type.String(),
  sessionId: Type.String(),
  targets: Type.Array(targetRefSchema, { minItems: 1 }),
  suppressed: Type.Array(targetRefSchema),
  guarded: Type.Optional(Type.Array(targetRefSchema)),
  anchorId: Type.Union([Type.String(), Type.Null()]),
  content: Type.Union([Type.String(), Type.Array(contentBlockSchema, { minItems: 1 })]),
  toolSummary: Type.Optional(toolSummarySchema),
});
export type ReplacementState = Static<typeof replacementSchema>;

export interface ToolRoundTarget {
  anchorId: string;
  guardedIds: ReadonlySet<string>;
}

export interface ReplacementProjection {
  entries: ProjectedSessionEntry[];
  drafts: SessionBoundaryDraft[];
  modelChanged: boolean;
}

export function createReplacement(
  manager: ProjectionManager,
  entries: ProjectedSessionEntry[],
  targetIds: ReadonlySet<string>,
  summary: string,
): ReplacementState & { content: string };
export function createReplacement(
  manager: ProjectionManager,
  entries: ProjectedSessionEntry[],
  targetIds: ReadonlySet<string>,
  summary: string,
  toolRound?: ToolRoundTarget,
): ReplacementState;
export function createReplacement(
  manager: ProjectionManager,
  entries: ProjectedSessionEntry[],
  targetIds: ReadonlySet<string>,
  summary: string,
  toolRound?: ToolRoundTarget,
): ReplacementState {
  const selected = entries.filter(
    (entry) =>
      targetIds.has(entry.sourceEntry.id) &&
      entry.messages.some((message) => message.role !== "system"),
  );
  const targets = selected.filter((entry) => isEditable(entry.sourceEntry));
  if (targets.length === 0) throw new Error("No editable message can hold the replacement");
  const suppressed = selected.filter((entry) => !isEditable(entry.sourceEntry));
  const targetRefs = targets.map((entry) => ({
    id: entry.sourceEntry.id,
    fingerprint: fingerprint(entry.messages),
  }));
  if (!toolRound) {
    const anchor = targets.find((entry) => isUserAnchor(entry.sourceEntry));
    return {
      version: STATE_VERSION,
      id: randomUUID(),
      sessionId: manager.getSessionId(),
      targets: targetRefs,
      suppressed: suppressed.map((entry) => ({
        id: entry.sourceEntry.id,
        fingerprint: fingerprint(entry.messages),
      })),
      anchorId: anchor?.sourceEntry.id ?? null,
      content: summaryContent(summary),
    };
  }
  const anchor = targets.find((entry) => entry.sourceEntry.id === toolRound.anchorId);
  const anchorMessage = anchor?.messages[0];
  if (
    !anchor ||
    !isUserAnchor(anchor.sourceEntry) ||
    !anchorMessage ||
    (anchorMessage.role !== "user" && anchorMessage.role !== "custom") ||
    targets.length < 2 ||
    suppressed.length > 0
  ) {
    throw new Error(`Invalid tool-round replacement target for anchor: ${toolRound.anchorId}`);
  }
  const priorBaseBlocks = activeToolSummaryBaseBlocks(manager, anchor);
  const summaryBlock: TextContent = { type: "text", text: summaryContent(summary) };
  const content = appendToolSummaryBlock(anchorMessage.content, summaryBlock, priorBaseBlocks);
  const resultMessages = anchor.messages.map((message) => replaceContent(message, content));
  const targetIdSet = new Set(targetRefs.map((target) => target.id));
  const expectedGuardedIds = new Set(
    [...toolRound.guardedIds].filter((id) => !targetIdSet.has(id)),
  );
  const guarded = entries
    .filter((entry) => expectedGuardedIds.has(entry.sourceEntry.id))
    .map((entry) => ({
      id: entry.sourceEntry.id,
      fingerprint: fingerprint(entry.messages),
    }));
  if (guarded.length !== expectedGuardedIds.size) {
    throw new Error("Summarized prefix entry disappeared before tool-round replacement");
  }
  return {
    version: STATE_VERSION,
    id: randomUUID(),
    sessionId: manager.getSessionId(),
    targets: targetRefs,
    suppressed: [],
    ...(guarded.length > 0 ? { guarded } : {}),
    anchorId: toolRound.anchorId,
    content,
    toolSummary: {
      baseBlocks: content.length - 1,
      replaced: priorBaseBlocks !== undefined,
      resultFingerprint: fingerprint(resultMessages),
    },
  };
}

export function activeToolSummaryBaseBlocks(
  manager: ProjectionManager,
  anchorEntry: ProjectedSessionEntry,
  branch: readonly SessionEntry[] = manager.getBranch(),
): number | undefined {
  const sessionId = manager.getSessionId();
  const anchorId = anchorEntry.sourceEntry.id;
  let anchorFingerprint: string | undefined;
  for (let index = branch.length - 1; index >= 0; index--) {
    const state = readReplacementState(branch[index]!, sessionId);
    if (!state || state.anchorId !== anchorId || !state.toolSummary) continue;
    anchorFingerprint ??= fingerprint(anchorEntry.messages);
    if (state.toolSummary.resultFingerprint === anchorFingerprint) {
      return state.toolSummary.baseBlocks;
    }
  }
  return undefined;
}

export function replacementTargetIds(entry: SessionEntry, sessionId: string): string[] | undefined {
  const state = readReplacementState(entry, sessionId);
  if (!state) return undefined;
  return [
    ...state.targets.map((target) => target.id),
    ...state.suppressed.map((target) => target.id),
  ];
}

export function committedPriorReplacementEditIndices(
  branch: readonly SessionEntry[],
  usageBranchIndex: number,
  sessionId: string,
): Set<number> {
  const priorStates = new Map<string, ReplacementState>();
  for (let index = 0; index < usageBranchIndex; index++) {
    const state = readReplacementState(branch[index]!, sessionId);
    if (state) priorStates.set(state.id, state);
  }
  const exempt = new Set<number>();
  if (priorStates.size === 0) return exempt;
  for (let index = usageBranchIndex + 1; index < branch.length; index++) {
    const entry = branch[index]!;
    if (
      entry.type !== "custom" ||
      entry.customType !== REPLACEMENT_COMMITTED ||
      typeof entry.data !== "string"
    )
      continue;
    const state = priorStates.get(entry.data);
    if (!state) continue;
    const expectedEdits = replacementEdits(state);
    const editStart = index - expectedEdits.length;
    if (editStart <= usageBranchIndex) continue;
    const matchesAll = expectedEdits.every((expected, offset) =>
      matchesContextEdit(branch[editStart + offset]!, expected),
    );
    if (!matchesAll) continue;
    for (let editIndex = editStart; editIndex < index; editIndex++) exempt.add(editIndex);
  }
  return exempt;
}

export function pendingProjection(
  manager: ProjectionManager,
  initial = manager.buildSessionProjection().entries,
): ReplacementProjection {
  const branch = manager.getBranch();
  const committed = new Set(
    branch.flatMap((entry) =>
      entry.type === "custom" &&
      entry.customType === REPLACEMENT_COMMITTED &&
      typeof entry.data === "string"
        ? [entry.data]
        : [],
    ),
  );
  let entries = initial;
  const drafts: SessionBoundaryDraft[] = [];
  let modelChanged = false;
  for (const entry of branch) {
    const state = readReplacementState(entry, manager.getSessionId());
    if (!state) continue;
    if (!committed.has(state.id)) {
      if (!isReplacementCurrent(manager, entries, state)) continue;
      const edits = replacementEdits(state);
      entries = applyProjectionEdits(entries, edits);
      drafts.push(...edits, replacementCommitDraft(state));
      modelChanged = true;
    }
    const hidden = new Map(state.suppressed.map((target) => [target.id, target.fingerprint]));
    entries = entries.map((entry) => {
      const expected = hidden.get(entry.sourceEntry.id);
      if (expected === undefined || expected !== fingerprint(entry.messages)) return entry;
      modelChanged = true;
      return {
        sourceEntry: entry.sourceEntry,
        messages: entry.messages.filter((message) => message.role === "system"),
      };
    });
  }
  return { entries, drafts, modelChanged };
}

export function isReplacementCurrent(
  manager: ProjectionManager,
  entries: ProjectedSessionEntry[],
  state: ReplacementState,
): boolean {
  if (manager.getSessionId() !== state.sessionId) return false;
  const byId = new Map(entries.map((entry) => [entry.sourceEntry.id, entry]));
  return [...state.targets, ...state.suppressed, ...(state.guarded ?? [])].every((target) => {
    const entry = byId.get(target.id);
    return entry && fingerprint(entry.messages) === target.fingerprint;
  });
}

export function replacementEdits(state: ReplacementState): ContextEditEntryDraft[] {
  return state.targets.map((target) => ({
    type: "context_edit",
    targetId: target.id,
    replacement: target.id === state.anchorId ? { content: state.content } : null,
  }));
}

export function replacementCommitDraft(state: ReplacementState): SessionBoundaryDraft {
  return { type: "custom", customType: REPLACEMENT_COMMITTED, data: state.id };
}

export function applyProjectionEdits(
  entries: ProjectedSessionEntry[],
  edits: ContextEditEntryDraft[],
): ProjectedSessionEntry[] {
  const byId = new Map(edits.map((edit) => [edit.targetId, edit.replacement]));
  return entries.map((entry) => {
    if (!byId.has(entry.sourceEntry.id)) return entry;
    const replacement = byId.get(entry.sourceEntry.id);
    return {
      sourceEntry: entry.sourceEntry,
      messages: replacement
        ? entry.messages.map((message) => replaceContent(message, replacement.content))
        : [],
    };
  });
}

export function projectPendingMessages(
  messages: AgentMessage[],
  manager: ProjectionManager,
): AgentMessage[] {
  const current = manager.buildSessionProjection().entries;
  const pending = pendingProjection(manager, current);
  if (!pending.modelChanged) return messages;
  const sources = matchMessageSources(messages, current, false);
  const replacements = new Map(
    pending.entries.map((entry) => [entry.sourceEntry.id, entry.messages]),
  );
  return messages.flatMap((message, index) => {
    const source = sources[index];
    if (!source) return [message];
    const replacement = replacements.get(source.sourceEntry.id);
    if (!replacement || replacement === source.messages) return [message];
    const match = replacement.find((candidate) => messageKey(candidate) === messageKey(message));
    if (!match) return [];
    return isEditable(source.sourceEntry) && "content" in match
      ? [replaceContent(message, match.content)]
      : [message];
  });
}

export function mapMessageSources(
  messages: AgentMessage[] | Message[],
  entries: ProjectedSessionEntry[],
  llm = true,
): Array<ProjectedSessionEntry | undefined> | undefined {
  const sources = new Map<string, ProjectedSessionEntry[]>();
  for (const entry of entries) {
    const projected = llm ? convertToLlm(entry.messages) : entry.messages;
    for (const message of projected) {
      if (message.role === "system") continue;
      const key = messageKey(message);
      const matches = sources.get(key) ?? [];
      matches.push(entry);
      sources.set(key, matches);
    }
  }
  const counts = new Map<string, number>();
  for (const message of messages) {
    if (message.role === "system") continue;
    const key = messageKey(message);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const [key, count] of counts) {
    if (sources.get(key)?.length !== count) return undefined;
  }
  return messages.map((message) =>
    message.role === "system" ? undefined : sources.get(messageKey(message))?.shift(),
  );
}

export function matchMessageSources(
  messages: AgentMessage[] | Message[],
  entries: ProjectedSessionEntry[],
  llm = true,
): Array<ProjectedSessionEntry | undefined> {
  const mapped = mapMessageSources(messages, entries, llm);
  if (!mapped)
    throw new Error("Request messages cannot be mapped unambiguously to the active session");
  return mapped;
}

export function previewReplacedMessages(
  messages: Message[],
  sources: ReadonlyArray<ProjectedSessionEntry | undefined>,
  targetIds: ReadonlySet<string>,
  anchorId: string | null,
  summary: string,
  toolSummary?: { priorBaseBlocks?: number },
): Message[] {
  const text = summaryContent(summary);
  return applyRequestReplacement(messages, sources, targetIds, anchorId, (content) =>
    toolSummary
      ? appendToolSummaryBlock(content, { type: "text", text }, toolSummary.priorBaseBlocks)
      : text,
  );
}

export function replaceRequestMessages(
  messages: Message[],
  sources: ReadonlyArray<ProjectedSessionEntry | undefined>,
  state: ReplacementState,
): Message[] {
  const targetIds = new Set([...state.targets, ...state.suppressed].map((target) => target.id));
  return applyRequestReplacement(messages, sources, targetIds, state.anchorId, (content) => {
    if (!state.toolSummary || !Array.isArray(state.content)) return state.content;
    const summaryBlock = state.content[state.toolSummary.baseBlocks];
    if (summaryBlock?.type !== "text") return state.content;
    const priorBaseBlocks = state.toolSummary.replaced ? state.toolSummary.baseBlocks : undefined;
    return appendToolSummaryBlock(content, summaryBlock, priorBaseBlocks);
  });
}

export function isEditable(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" ||
    (entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message.role))
  );
}

export function summaryContent(summary: string): string {
  const message = convertToLlm([
    { role: "compactionSummary", summary, tokensBefore: 0, timestamp: 0 },
  ])[0];
  if (!message || message.role !== "user") throw new Error("The summary wrapper is unavailable");
  return typeof message.content === "string"
    ? message.content
    : message.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
}

export function isUserAnchor(entry: SessionEntry): boolean {
  return (
    entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user")
  );
}

function applyRequestReplacement(
  messages: Message[],
  sources: ReadonlyArray<ProjectedSessionEntry | undefined>,
  targetIds: ReadonlySet<string>,
  anchorId: string | null,
  buildAnchorContent: (content: UserMessage["content"]) => UserMessage["content"],
): Message[] {
  return messages.flatMap((message, index) => {
    const id = sources[index]?.sourceEntry.id;
    if (!id || !targetIds.has(id)) return [message];
    if (id !== anchorId || message.role !== "user") return [];
    return [{ ...message, content: buildAnchorContent(message.content) }];
  });
}

function appendToolSummaryBlock(
  content: UserMessage["content"],
  summaryBlock: TextContent,
  priorBaseBlocks?: number,
): (TextContent | ImageContent)[] {
  if (
    priorBaseBlocks !== undefined &&
    Array.isArray(content) &&
    content.length === priorBaseBlocks + 1 &&
    content[priorBaseBlocks]?.type === "text"
  ) {
    return [...content.slice(0, priorBaseBlocks), summaryBlock];
  }
  const baseBlocks =
    typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
  return [...baseBlocks, summaryBlock];
}

function replaceContent(
  message: AgentMessage,
  content: NonNullable<ContextEditEntryDraft["replacement"]>["content"],
): AgentMessage {
  if (message.role === "user") return { ...message, content: content as typeof message.content };
  if (message.role === "custom") return { ...message, content: content as typeof message.content };
  if (message.role === "assistant")
    return {
      ...message,
      content: (typeof content === "string"
        ? [{ type: "text", text: content }]
        : content) as typeof message.content,
    };
  if (message.role === "toolResult")
    return {
      ...message,
      content: (typeof content === "string"
        ? [{ type: "text", text: content }]
        : content) as typeof message.content,
    };
  return message;
}

function messageKey(message: AgentMessage | Message): string {
  return `${message.role}:${message.timestamp}:${message.role === "toolResult" ? message.toolCallId : ""}`;
}

function fingerprint(messages: AgentMessage[]): string {
  if (messages.length === 0) return EMPTY_MESSAGES_FINGERPRINT;
  return createHash("sha256").update(JSON.stringify(messages)).digest("hex");
}

function readReplacementState(
  entry: SessionEntry,
  sessionId: string,
): ReplacementState | undefined {
  if (
    entry.type !== "custom" ||
    entry.customType !== REPLACEMENT_STATE ||
    !isReplacementState(entry.data) ||
    entry.data.sessionId !== sessionId
  )
    return undefined;
  return entry.data;
}

function matchesContextEdit(entry: SessionEntry, expected: ContextEditEntryDraft): boolean {
  if (entry.type !== "context_edit" || entry.targetId !== expected.targetId) return false;
  if (expected.replacement === null) return entry.replacement === null;
  return (
    entry.replacement !== null &&
    JSON.stringify(entry.replacement) === JSON.stringify(expected.replacement)
  );
}

function isReplacementState(value: unknown): value is ReplacementState {
  if (!Value.Check(replacementSchema, value)) return false;
  if (value.anchorId !== null && !value.targets.some((target) => target.id === value.anchorId))
    return false;
  if (!value.toolSummary) return typeof value.content === "string";
  const { baseBlocks } = value.toolSummary;
  return (
    value.anchorId !== null &&
    value.targets.length >= 2 &&
    Array.isArray(value.content) &&
    value.content.length === baseBlocks + 1 &&
    value.content[baseBlocks]?.type === "text"
  );
}
