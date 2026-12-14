import { randomUUID } from "node:crypto";
import {
  BorderedLoader,
  convertToLlm,
  CustomEditor,
  estimateTokens,
  type ExtensionAPI,
  type ExtensionContext,
  type ProjectedSessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { EditorComponent } from "@earendil-works/pi-tui";
import { SUMMARY_INSTRUCTION } from "./auto-compaction.ts";
import {
  captureContextBranch,
  createReplacement,
  isCurrentContextBranch,
  isReplacementCurrent,
  isUserAnchor,
  pendingProjection,
  REPLACEMENT_STATE,
  summaryContent,
} from "./projection.ts";
import { abortable, type ProviderGates } from "./provider-gate.ts";

const KEEP_RECENT_TOKENS = 50_000;

export function registerManualCompaction(
  pi: ExtensionAPI,
  getGates: () => ProviderGates | undefined,
) {
  let idle: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  pi.on("agent_settled", () => idle?.resolve());
  pi.on("session_start", (_event, ctx) => {
    const gates = getGates();
    if (ctx.mode !== "tui" || !gates) return;
    const { ui } = ctx;
    const previous = ui.getEditorComponent();
    let editor: EditorComponent | undefined;
    ui.setEditorComponent((...args) => {
      editor = previous?.(...args) ?? new CustomEditor(...args);
      return editor;
    });
    if (!editor) return;
    const submit = editor.onSubmit;
    let active: Promise<void> | undefined;
    editor.onSubmit = async (text) => {
      while (active) await active;
      if (gates.signal.aborted) return;
      const command = text.trim();
      if (command !== "/compact" && !command.startsWith("/compact ")) return submit?.(text);
      active = compact(ctx, gates, command.slice("/compact".length).trim()).finally(() => {
        active = undefined;
        idle = undefined;
      });
      await active;
    };
  });

  async function compact(ctx: ExtensionContext, gates: ProviderGates, instructions: string) {
    const { ui } = ctx;
    try {
      if (!ctx.isIdle()) {
        idle = Promise.withResolvers<void>();
        ctx.abort();
      }
      const failure = await ui.custom<string | undefined>((tui, theme, _keys, done) => {
        const loader = new BorderedLoader(tui, theme, "Compacting context...");
        const signal = AbortSignal.any([loader.signal, gates.signal]);
        async function run() {
          if (idle) await idle.promise;
          signal.throwIfAborted();
          await summarize(pi, ctx, gates, instructions, signal);
        }
        void abortable(run(), signal).then(
          () => done(undefined),
          (error) => done(signal.aborted ? "Cancelled" : errorMessage(error)),
        );
        return loader;
      });
      if (gates.signal.aborted) return;
      if (failure !== undefined) ui.notify(`Compaction: ${failure}`, "warning");
      else ui.notify("Context compacted", "info");
    } catch (error) {
      if (!gates.signal.aborted) ui.notify(`Compaction: ${errorMessage(error)}`, "error");
    }
  }
}

async function summarize(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  gates: ProviderGates,
  instructions: string,
  signal: AbortSignal,
) {
  const { model, sessionManager: manager } = ctx;
  if (!model) throw new Error("No model selected");
  const baseline = captureContextBranch(manager);
  const projection = pendingProjection(manager).entries;
  const prefix = summaryPrefix(projection);
  if (!prefix.some(({ sourceEntry, messages }) => messages.length && isUserAnchor(sourceEntry)))
    throw new Error("Nothing to compact");
  const targetIds = new Set(prefix.map(({ sourceEntry }) => sourceEntry.id));
  const state = createReplacement(manager, projection, targetIds, "");
  const messages = convertToLlm(prefix.flatMap((entry) => entry.messages));
  messages.push({
    role: "user",
    content: instructions ? `${SUMMARY_INSTRUCTION}\n\n${instructions}` : SUMMARY_INSTRUCTION,
    timestamp: Date.now(),
  });

  await gates.ensure();
  signal.throwIfAborted();
  const response = await ctx.modelRegistry
    .streamSimple(model, { messages }, { signal, cacheRetention: "none", sessionId: randomUUID() })
    .result();
  signal.throwIfAborted();
  if (response.stopReason !== "stop" || response.content.some((block) => block.type === "toolCall"))
    throw new Error(response.errorMessage || `Incomplete summary (${response.stopReason})`);
  const summary = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  if (!summary) throw new Error("Empty summary");
  if (
    !isCurrentContextBranch(manager, baseline) ||
    !isReplacementCurrent(manager, pendingProjection(manager).entries, state)
  )
    throw new Error("The session or context changed during summarization");
  pi.appendEntry(REPLACEMENT_STATE, { ...state, content: summaryContent(summary) });
}

function summaryPrefix(entries: ProjectedSessionEntry[]): ProjectedSessionEntry[] {
  let keptTokens = 0;
  const keptResults = new Set<string>();
  for (let index = entries.length - 1; index >= 0; index--) {
    for (const message of entries[index]!.messages) {
      if (message.role === "system") continue;
      keptTokens += estimateTokens(message);
      if (message.role === "toolResult") keptResults.add(message.toolCallId);
      if (message.role === "assistant") {
        for (const block of message.content) {
          if (block.type === "toolCall") keptResults.delete(block.id);
        }
      }
    }
    if (keptTokens >= KEEP_RECENT_TOKENS && keptResults.size === 0) return entries.slice(0, index);
  }
  return [];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
