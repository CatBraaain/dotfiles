import type { Api, Message, Model, TranscriptContext } from "@earendil-works/pi-ai";
import { getSystemMessageText } from "@earendil-works/pi-ai";
import type { ProjectedSessionEntry } from "@earendil-works/pi-coding-agent";
import {
  createReplacement,
  matchMessageSources,
  replaceRequestMessages,
  type ProjectionManager,
} from "./projection.ts";

export const SUMMARY_INSTRUCTION =
  "次のエージェントが続きを理解できるよう、古い会話を要約せよ。この要約の後に、最新のやり取りが原文のまま続く。要約には、目的、決定事項、制約、現在の作業、未完了のタスクを含めよ。後続の原文から参照される対象と選択肢を明確にせよ。作業を続行せず、ツールを呼び出さず、引継ぎ要約だけを出力せよ。";
export const COMPACTION_THRESHOLD_TOKENS = 32_768;
const CHARACTERS_PER_TOKEN = 3.5;
const IMAGE_CHARACTERS = 4800;

export interface CompactionCandidate {
  keptExchanges: number;
  targetIds: Set<string>;
  summaryContext: TranscriptContext;
}

export function remainingTokens(model: Model<Api>, messages: Message[]): number {
  if (!Number.isFinite(model.contextWindow) || model.contextWindow <= 0)
    throw new Error("The model has no usable context window");
  return model.contextWindow - estimateInput(messages);
}

export function compactionCandidates(
  manager: ProjectionManager,
  entries: ProjectedSessionEntry[],
  model: Model<Api>,
  context: TranscriptContext,
): CompactionCandidate[] {
  const sources = matchMessageSources(context.messages, entries);
  const complete = completedExchanges(context.messages);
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
    const summaryContext = {
      ...context,
      messages: [
        ...prefix,
        ...context.messages.slice(cut).filter((message) => message.role === "system"),
        { role: "user" as const, content: SUMMARY_INSTRUCTION, timestamp: Date.now() },
      ],
    };
    const compressed = replaceRequestMessages(context.messages, sources, emptyReplacement);
    if (
      remainingTokens(model, summaryContext.messages) > 0 &&
      remainingTokens(model, compressed) > 1
    )
      candidates.push({ keptExchanges, targetIds, summaryContext });
  }
  return candidates;
}

export function estimateInput(messages: Message[]): number {
  return messages.reduce((total, message) => total + estimateMessageTokens(message), 0);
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
