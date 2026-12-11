import { homedir } from "node:os";
import { basename, dirname, relative, resolve, sep } from "node:path";
import {
  getMarkdownTheme,
  InteractiveMode,
  type ExtensionAPI,
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  getKeybindings,
  Markdown,
  Marked,
  Spacer,
  stripTerminalSequences,
  Text,
  type Component,
  type Token,
  type Tokens,
  type TUI,
} from "@earendil-works/pi-tui";
import type { AgentToolDetails } from "../agents/extension.ts";
import type { WebToolDetails } from "../web-search/extension.ts";
import { isHandoffPayload, type HandoffPayload } from "../recontext/extension.ts";
import { spinnerFrame } from "../titlebar/extension.ts";
import { spinnerTimers } from "../shared/spinner-timers.ts";
import { stampSuffix, stampTime } from "./stamp-time.ts";
import { installMessageStamps, recordMessageStart } from "./message-stamps.ts";
import { startMarkdownImages } from "./markdown-images.ts";
import { normalizeMarkdownFileLinks } from "./markdown-file-links.ts";
import { installTerminalLinks } from "./terminal-links.ts";
import { installAssistantProseCopy } from "./assistant-prose-copy.ts";
import {
  resultText,
  truncateErrorOutput,
  truncateText,
  type ToolResultLike,
} from "../shared/tool-text.ts";

import {
  installToolRowFolding,
  invalidateCollapsedToolRowStamps,
  isPermissionDenied,
  requestSpinnerFrame,
  type ToolRowState,
} from "./tool-rows.ts";

export type ToolTheme = Pick<Theme, "fg" | "bold">;
export type ToolRenderers = {
  renderShell?: "default" | "self";
  renderCall?: (args: any, theme: any, context: any) => Component;
  renderResult?: (result: any, options: any, theme: any, context: any) => Component;
};
type ToolRendererResolver = (
  toolName: string,
  next: () => ToolRenderers | undefined,
) => ToolRenderers | undefined;
type RendererEntry =
  | ToolRenderers
  | ((next: () => ToolRenderers | undefined) => ToolRenderers | undefined);
type ResultOptions = { expanded: boolean; isPartial: boolean };
type TextDisplay = {
  call(args: any, theme: any, context: any): string;
  result(result: any, options: ResultOptions, theme: any, context: any): string;
};

export const CALL_PREVIEW_LIMIT = 100;
export const ASK_PERMISSION_TARGET_PREVIEW_LIMIT = 80;
export const DENIED_REASON_PREVIEW_LIMIT = 80;
const ERROR_PREVIEW_LINE_LIMIT = 3;
const SESSION_PREVIEW_LIMIT = 40;
const TOOL_LABEL = "[compaction]";
const PENDING_TEXT = "Requesting context replacement...";
const COLLAPSED_TEXT = "Context will be replaced at end of turn";
const EXPAND_KEYBINDING = "app.tools.expand";

const FS_TOOL_NAMES = ["bash", "read", "write", "edit", "grep", "find", "ls", "ask_permission"];
const WEB_DISPLAYS = {
  web_search: { kind: "web-search", source: "engine" },
  web_fetch: { kind: "web-fetch", source: "backend" },
} as const;
const SESSION_DISPLAYS = {
  session_search: { successStatus: "complete", text: allTextContent },
  agent: { successStatus: "created", text: allTextContent },
};

const REGISTRY: Record<string, RendererEntry> = {
  ...Object.fromEntries(
    FS_TOOL_NAMES.map((name) => [
      name,
      textRenderers({
        call(args, theme, context) {
          if (
            name === "bash" &&
            context?.state &&
            context.executionStarted &&
            context.state.startedAt === undefined
          ) {
            context.state.startedAt = Date.now();
          }
          return formatToolCall(name, args, context?.cwd ?? process.cwd(), theme);
        },
        result(result, options, theme, context) {
          return formatFsResult(name, result, options, theme, context);
        },
      }),
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(WEB_DISPLAYS).map(([name, display]) => [
      name,
      textRenderers({
        call(args, theme) {
          return formatWebCall(name, args, theme);
        },
        result(result, options, theme, context) {
          const details = detailsForRender(result, context?.state);
          const failure = failureLine(display.kind, result, details, context?.isError ?? false);
          if (options.expanded) {
            const text = allTextContent(result) || failure || "";
            return theme.fg(failure ? "error" : "toolOutput", text);
          }
          if (failure) return failure;
          return details ? successLine(details[display.source] ?? "", details) : "";
        },
      }),
    ]),
  ),
  ...Object.fromEntries(
    Object.entries(SESSION_DISPLAYS).map(([name, display]) => [
      name,
      textRenderers({
        call(args, theme) {
          return formatSessionCall(name, args, theme);
        },
        result(result, { expanded, isPartial }, theme, context) {
          const status =
            result.structuredContent?.status ??
            result.details?.status ??
            (context.isError ? "error" : display.successStatus);
          const summary = isPartial ? "Running..." : `${name}: ${status}`;
          return theme.fg(
            context.isError ? "error" : "toolOutput",
            expanded ? display.text(result) : summary,
          );
        },
      }),
    ]),
  ),
  codemode: codemodeRenderers,
  subagent: subagentRenderers(),
  recontext: recontextRenderers(),
};

export function renderersOf(
  toolName: string,
  next: () => ToolRenderers | undefined = () => undefined,
): ToolRenderers | undefined {
  const entry = Object.hasOwn(REGISTRY, toolName) ? REGISTRY[toolName] : undefined;
  if (entry === undefined) return next();
  return typeof entry === "function" ? entry(next) : entry;
}

const executionEndedAtMsByCallId = new Map<string, number>();
const executionStartedAtMsByCallId = new Map<string, number>();
const LEGACY_STAMP_ENTRY_TYPE = "pi-stamp";
const EMPTY_ROW = { render: () => [] as string[], invalidate: () => {} };

export default function (pi: ExtensionAPI) {
  const registerable = pi as ExtensionAPI & {
    registerToolRenderer?: (resolver: ToolRendererResolver) => void;
  };
  registerable.registerToolRenderer?.((toolName, next) => renderersOf(toolName, next));
  pi.registerEntryRenderer?.(LEGACY_STAMP_ENTRY_TYPE, () => EMPTY_ROW);
  let images: Awaited<ReturnType<typeof startMarkdownImages>> | undefined;
  let linkCwd: string | undefined;
  pi.registerMarkdownTransformer?.((markdown, context) => {
    if (context.messageType !== "assistant") return markdown;
    const body = context.isStreaming ? markdown : (images?.transform(markdown) ?? markdown);
    const withFileLinks = linkCwd === undefined ? body : normalizeMarkdownFileLinks(body, linkCwd);
    return colorizeStrongText(convertAnsiEscapeLiterals(withFileLinks));
  });
  let dispose: (() => void) | undefined;
  pi.on?.("session_start", async (_event, ctx) => {
    dispose?.();
    dispose = undefined;
    executionEndedAtMsByCallId.clear();
    executionStartedAtMsByCallId.clear();
    if (ctx.mode === "tui") {
      linkCwd = ctx.sessionManager.getHeader()?.cwd ?? ctx.cwd;
      const transcript = hideThinkingLabelAndFindTranscript(ctx.ui);
      const theme = ctx.ui.theme;
      let terminalUI: TUI | undefined;
      const disposeToolRows = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, theme, width),
        theme,
        {
          transcript,
          getTuiMode: () => terminalUI?.mode,
          latestEventMs: latestToolEventMs,
          executionStartedMs: toolStartedAtMs,
        },
      );
      if (typeof pi.registerMarkdownTransformer === "function")
        images = await startMarkdownImages(pi, ctx);
      const disposeStamps = installMessageStamps(theme, images);
      const disposeTerminalLinks = installTerminalLinks(ctx.ui, (tui) => {
        terminalUI = tui;
      });
      const disposeAssistantProseCopy = installAssistantProseCopy();
      dispose = () => {
        linkCwd = undefined;
        disposeAssistantProseCopy();
        disposeTerminalLinks();
        images?.dispose();
        images = undefined;
        disposeToolRows();
        disposeStamps();
        ctx.ui.setHiddenThinkingLabel();
      };
    }
  });
  pi.on?.("tool_execution_start", (event) => {
    executionStartedAtMsByCallId.set(event.toolCallId, Date.now());
  });
  pi.on?.("tool_execution_end", (event) => {
    executionEndedAtMsByCallId.set(event.toolCallId, Date.now());
    invalidateCollapsedToolRowStamps();
  });
  pi.on?.("message_start", (event) => {
    recordMessageStart(event.message);
  });
  pi.on?.("session_shutdown", () => {
    dispose?.();
    dispose = undefined;
    executionEndedAtMsByCallId.clear();
    executionStartedAtMsByCallId.clear();
  });
}

function hideThinkingLabelAndFindTranscript(
  ui: Pick<ExtensionContext["ui"], "setHiddenThinkingLabel">,
): Container | undefined {
  const prototype = InteractiveMode.prototype;
  const method = "setHiddenThinkingLabel";
  const descriptor = Object.getOwnPropertyDescriptor(prototype, method);
  const nativeSetHiddenThinkingLabel = descriptor?.value;
  if (!descriptor?.writable || typeof nativeSetHiddenThinkingLabel !== "function") {
    ui.setHiddenThinkingLabel("");
    return undefined;
  }

  let transcript: Container | undefined;
  function captureTranscript(this: { chatContainer?: unknown }, label?: string): void {
    if (this.chatContainer instanceof Container) transcript = this.chatContainer;
    nativeSetHiddenThinkingLabel.call(this, label);
  }
  Object.defineProperty(prototype, method, { ...descriptor, value: captureTranscript });
  try {
    ui.setHiddenThinkingLabel("");
  } finally {
    Object.defineProperty(prototype, method, descriptor);
  }
  return transcript;
}

export function formatCollapsedToolRow(row: ToolRowState, theme: Theme, width: number): string {
  const args = row.args ?? {};
  const call = formatRowCall(row.toolName, args, row.cwd, theme);
  const summary = formatRowSummary(row, theme);
  return formatToolRowLine(call, summary, rowStamp(row), width);
}

function formatToolRowLine(call: string, summary: string, stamp: string, width: number): string {
  const line = (summary ? `${call} — ${summary}` : call).replace(/[\r\n\t\u2028\u2029]/g, " ");
  return stampSuffix(line, stamp, width);
}

function rowStamp(row: ToolRowState): string {
  return stampTime(rowEndedAtMs(row));
}

function toolStartedAtMs(row: ToolRowState): number | undefined {
  return executionStartedAtMsByCallId.get(row.toolCallId);
}

function rowEndedAtMs(row: ToolRowState): number | undefined {
  if (row.isPartial) return undefined;
  if (typeof row.result?.timestamp === "number") return row.result.timestamp;
  return executionEndedAtMsByCallId.get(row.toolCallId);
}

function latestToolEventMs(row: ToolRowState): number | undefined {
  const endedAtMs = rowEndedAtMs(row);
  const startedAtMs = executionStartedAtMsByCallId.get(row.toolCallId);
  if (endedAtMs === undefined) return startedAtMs;
  if (startedAtMs === undefined) return endedAtMs;
  return Math.max(endedAtMs, startedAtMs);
}

function formatRowCall(name: string, args: Record<string, any>, cwd: string, theme: Theme): string {
  if (Object.hasOwn(WEB_DISPLAYS, name)) return formatWebCall(name, args, theme);
  if (Object.hasOwn(SESSION_DISPLAYS, name)) return formatSessionCall(name, args, theme);
  if (name === "subagent") return formatSubagentCall(args, theme);
  if (name === "recontext") return titleLine(TOOL_LABEL, theme);
  return formatToolCall(name, args, cwd, theme);
}

function formatRowSummary(
  row: Pick<ToolRowState, "toolName" | "args" | "result" | "isPartial" | "rendererState">,
  theme: Theme,
): string {
  const { toolName, result } = row;
  if (!result || row.isPartial) {
    const progress = toolName === "bash" ? singleLine(resultText(result ?? {})) : "";
    return theme.fg("warning", progress || "Running...");
  }
  if (Object.hasOwn(WEB_DISPLAYS, toolName)) {
    const display = WEB_DISPLAYS[toolName as keyof typeof WEB_DISPLAYS];
    const details = detailsForRender(result, row.rendererState);
    return (
      failureLine(display.kind, result, details, result.isError) ??
      (details ? successLine(details[display.source] ?? "", details) : "done")
    );
  }
  if (result.isError && !isPermissionDenied(toolName, result.details)) {
    return theme.fg("error", singleLine(allTextContent(result)) || "Error");
  }
  if (Object.hasOwn(SESSION_DISPLAYS, toolName)) {
    const display = SESSION_DISPLAYS[toolName as keyof typeof SESSION_DISPLAYS];
    return `${toolName}: ${result.details?.status ?? display.successStatus}`;
  }
  if (toolName === "recontext") return COLLAPSED_TEXT;
  if (toolName === "codemode" || toolName === "subagent") {
    const durationMs =
      toolName === "codemode" ? completedDurationMs(result.content[0]) : result.durationMs;
    const status = durationMs === undefined ? "done" : formatDuration(durationMs);
    const failedCall = result.details?.calls?.some(
      (call: { status: string }) => call.status !== "ok",
    );
    return failedCall ? theme.fg("error", `${status} (failed calls)`) : status;
  }
  const summary = formatToolResultSummary(
    toolName,
    row.args ?? {},
    result,
    { durationMs: result.durationMs },
    theme,
  );
  return summary ?? (singleLine(allTextContent(result)) || "done");
}

function singleLine(text: string): string {
  return stripTerminalSequences(text).replace(/\s+/g, " ").trim();
}

function formatWebCall(name: string, args: Record<string, any>, theme: ToolTheme): string {
  const input = name === "web_search" ? args.query : args.url;
  const langSuffix = name === "web_search" && args.lang ? ` [lang=${args.lang}]` : "";
  return titleLine(`${name} - "${input ?? ""}"${langSuffix}`, theme);
}

function formatSessionCall(name: string, args: Record<string, unknown>, theme: ToolTheme): string {
  const preview =
    name === "session_search"
      ? (args.action ?? "")
      : truncateText(agentCallTarget(args), SESSION_PREVIEW_LIMIT);
  return titleLine(`${name} ${preview}`, theme);
}

function agentCallTarget(args: Record<string, unknown>): string {
  const sessionId = typeof args["session-id"] === "string" ? args["session-id"].trim() : "";
  const message = typeof args.message === "string" ? args.message : "";
  return sessionId || message;
}

function formatSubagentCall(args: Record<string, any>, theme: ToolTheme): string {
  const sessionLabel =
    typeof args.session === "string" && args.session.length > 0
      ? ` (${args.fork ? "fork" : "resume"} ${basename(args.session)})`
      : "";
  return titleLine(`subagent ${args.agent ?? "..."}${sessionLabel}`, theme);
}

function textRenderers(display: TextDisplay): ToolRenderers {
  return {
    renderCall(args, theme, context) {
      return new Text(display.call(args, theme, context), 0, 0);
    },
    renderResult(result, options, theme, context) {
      return new Text(display.result(result, options, theme, context), 0, 0);
    },
  };
}

function titleLine(text: string, theme: any): string {
  return theme.fg("toolTitle", theme.bold(text));
}

function allTextContent(result: { content: { type: string; text?: string }[] }): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function formatFsResult(
  name: string,
  result: any,
  options: ResultOptions,
  theme: any,
  context: any,
): string {
  if (options.expanded) {
    if (context.isError) return theme.fg("error", allTextContent(result));
    if (name === "write") return theme.fg("toolOutput", context.args?.content ?? "");
    if (name === "edit") {
      return theme.fg("toolOutput", result.details?.diff ?? allTextContent(result));
    }
    return theme.fg("toolOutput", allTextContent(result));
  }
  if (options.isPartial) {
    const progress = name === "bash" ? resultText(result) : "";
    return theme.fg("warning", progress === "" ? "Running..." : progress);
  }
  if (context.isError && !isPermissionDenied(name, result.details)) {
    return formatToolError(result, theme);
  }
  const state = context.state;
  const durationMs =
    context.durationMs ??
    (name === "bash" && state?.startedAt !== undefined
      ? (state.endedAt ?? Date.now()) - state.startedAt
      : undefined);
  return formatToolResultSummary(name, context.args ?? {}, result, { durationMs }, theme) ?? "";
}

function formatToolError(result: ToolResultLike, theme: any): string {
  const errorLines = resultText(result).split(/\r?\n/);
  if (errorLines.at(-1) === "") errorLines.pop();
  const preview = errorLines.slice(0, ERROR_PREVIEW_LINE_LIMIT).join("\n");
  const displayText = errorLines.length > ERROR_PREVIEW_LINE_LIMIT ? `${preview}\n…` : preview;
  return theme.fg("error", displayText);
}

export function formatDuration(milliseconds: number): string {
  return `${(milliseconds / 1000).toFixed(1)}s`;
}

export function countResultLines(text: string): number {
  if (text === "") return 0;
  const trimmed = text.trimEnd();
  return trimmed === "" ? 0 : trimmed.split("\n").length;
}

export function countMatchLines(output: string): number {
  return output.split("\n").filter((line) => /:\d+: /.test(line)).length;
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

export function classifyReadPath(
  args: { path?: unknown },
  cwd: string,
): { kind: "skill"; label: string } | undefined {
  const rawPath = args?.path;
  if (typeof rawPath !== "string" || rawPath === "") return undefined;
  const absolutePath = resolve(cwd, rawPath);
  if (basename(absolutePath) !== "SKILL.md") return undefined;
  return { kind: "skill", label: basename(dirname(absolutePath)) || "SKILL.md" };
}

export function formatBashCall(command: string, theme: ToolTheme): string {
  return `${theme.fg("toolTitle", theme.bold("$ "))}${theme.fg("accent", truncateText(command))}`;
}

export function formatNamedCall(name: string, value: string, theme: ToolTheme): string {
  return `${theme.fg("toolTitle", theme.bold(`${name} `))}${theme.fg("accent", value)}`;
}

export function formatPath(path: string, cwd: string): string {
  const absolutePath = resolve(cwd, path);
  const relativePath = relative(cwd, absolutePath);
  const isOutsideCwd = relativePath === ".." || relativePath.startsWith(`..${sep}`);
  if (!isOutsideCwd) return relativePath ? `./${relativePath}` : ".";

  const homePath = homedir();
  if (absolutePath === homePath) return "~";
  if (absolutePath.startsWith(`${homePath}${sep}`)) {
    return `~${absolutePath.slice(homePath.length)}`;
  }
  return absolutePath;
}

export function formatReadCall(args: { path?: unknown }, cwd: string, theme: ToolTheme): string {
  const skill = classifyReadPath(args, cwd);
  if (skill) {
    return (
      theme.fg("customMessageLabel", "\x1b[1m[skill]\x1b[22m ") +
      theme.fg("customMessageText", skill.label)
    );
  }
  const rawPath = args?.path;
  const pathText = typeof rawPath === "string" ? formatPath(rawPath, cwd) : "";
  return formatNamedCall("read", pathText, theme);
}

export function formatFallbackCall(
  toolName: string,
  args: Record<string, unknown>,
  theme: ToolTheme,
): string {
  const argsString = JSON.stringify(args) ?? "{}";
  const preview =
    argsString.length > CALL_PREVIEW_LIMIT
      ? `${argsString.slice(0, CALL_PREVIEW_LIMIT)}...`
      : argsString;
  return `${theme.fg("toolTitle", theme.bold(toolName))}${theme.fg("dim", ` ${preview}`)}`;
}

export function formatToolCall(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
  theme: ToolTheme,
): string {
  switch (toolName) {
    case "codemode": {
      const code = typeof args.code === "string" ? args.code : "";
      return formatNamedCall("codemode", code.split(/\r\n|[\r\n\u2028\u2029]/, 1)[0] ?? "", theme);
    }
    case "bash":
      return formatBashCall(String(args.command ?? ""), theme);
    case "read":
      return formatReadCall(args, cwd, theme);
    case "write":
      return formatNamedCall("write", formatPath(String(args.path ?? ""), cwd), theme);
    case "edit":
      return formatNamedCall("edit", formatPath(String(args.path ?? ""), cwd), theme);
    case "grep":
      return formatNamedCall(
        "grep",
        `${String(args.pattern ?? "")} in ${formatPath(String(args.path ?? ""), cwd)}`,
        theme,
      );
    case "find":
      return formatNamedCall(
        "find",
        `${String(args.pattern ?? "")} in ${formatPath(String(args.path ?? ""), cwd)}`,
        theme,
      );
    case "ls":
      return formatNamedCall("ls", formatPath(String(args.path ?? ""), cwd), theme);
    case "ask_permission": {
      const target =
        typeof args.command === "string"
          ? truncateText(args.command, ASK_PERMISSION_TARGET_PREVIEW_LIMIT)
          : truncateText(
              formatPath(String(args.path ?? ""), cwd),
              ASK_PERMISSION_TARGET_PREVIEW_LIMIT,
            );
      return formatNamedCall("ask_permission", target, theme);
    }
    default:
      return formatFallbackCall(toolName, args, theme);
  }
}

export function formatToolResultSummary(
  toolName: string,
  args: Record<string, unknown>,
  result: ToolResultLike,
  options: { isError?: boolean; durationMs?: number },
  theme: ToolTheme,
): string | undefined {
  if (options.isError) {
    return theme.fg("error", truncateErrorOutput(resultText(result)));
  }
  switch (toolName) {
    case "bash":
      return theme.fg(
        "success",
        options.durationMs !== undefined ? formatDuration(options.durationMs) : "done",
      );
    case "write": {
      const content = typeof args.content === "string" ? args.content : "";
      return theme.fg("success", `wrote ${formatSize(content.length)}`);
    }
    case "edit": {
      const editCount = Array.isArray(args.edits) ? args.edits.length : 1;
      return theme.fg("success", `edited ${editCount} block(s)`);
    }
    case "read": {
      const hasImage =
        Array.isArray(result.content) &&
        result.content.some((part) => (part as { type: string }).type === "image");
      if (hasImage) return theme.fg("success", "image input");
      return theme.fg("success", `${countResultLines(resultText(result))} lines`);
    }
    case "grep":
      return theme.fg("success", `${countMatchLines(resultText(result))} matches`);
    case "find":
      return theme.fg("success", `${countResultLines(resultText(result))} files`);
    case "ls":
      return theme.fg("success", `${countResultLines(resultText(result))} entries`);
    case "ask_permission": {
      const details = result.details as { status?: string; reason?: string } | undefined;
      const status = details?.status;
      if (status !== "granted" && status !== "denied" && status !== "already granted")
        return undefined;
      const isDenied = status === "denied";
      const label = theme.fg(isDenied ? "error" : "success", status);
      const reason = isDenied ? details?.reason : undefined;
      if (typeof reason !== "string" || reason === "") return label;
      return `${label} — ${theme.fg("dim", truncateText(reason, DENIED_REASON_PREVIEW_LIMIT))}`;
    }
    default:
      return undefined;
  }
}

type WebRenderState = { details?: WebToolDetails };

function detailsForRender(
  result: { details?: unknown },
  state?: WebRenderState,
): WebToolDetails | undefined {
  const details = result.details as WebToolDetails | undefined;
  const hasDetails = details !== undefined && Object.keys(details).length > 0;
  if (hasDetails && state) state.details = details;
  return hasDetails ? details : state?.details;
}

function webResultText(result: {
  content?: ReadonlyArray<{ type: string; text?: string }>;
}): string | undefined {
  return result.content?.find((block) => block.type === "text")?.text?.trim() || undefined;
}

function tookSuffix(tookMs: number | undefined): string {
  return typeof tookMs === "number" ? ` (${(tookMs / 1000).toFixed(1)}s)` : "";
}

function fallbackSuffix(fallback: string | undefined): string {
  return fallback ? ` (fallback: ${fallback})` : "";
}

function successLine(name: string, details: WebToolDetails): string {
  const title = details.title ? ` - "${details.title}"` : "";
  return `✓ ${name}${title}${fallbackSuffix(details.fallback)}${tookSuffix(details.tookMs)}`;
}

function errorLine(kind: "web-search" | "web-fetch", message: string): string {
  return `✗ ${kind} - "${message}"`;
}

function failureLine(
  kind: "web-search" | "web-fetch",
  result: { content?: ReadonlyArray<{ type: string; text?: string }> },
  details: WebToolDetails | undefined,
  isError: boolean,
): string | undefined {
  if (!isError && !details?.error) return undefined;
  return errorLine(kind, details?.error ?? webResultText(result) ?? "Error");
}

type CodemodeFormat = { source: string; code?: string };
type CodemodeRenderState = { codemodeFormat?: CodemodeFormat };

async function formatCodemodeSource(source: string): Promise<string> {
  const { format } = await import("oxfmt");
  const result = await format("codemode.js", source);
  return result.errors.length === 0 ? result.code : source;
}

function codemodeCallRenderer(
  renderCall: NonNullable<ToolRenderers["renderCall"]>,
  formatCode: (source: string) => Promise<string>,
): NonNullable<ToolRenderers["renderCall"]> {
  return function (args, theme, context) {
    const state = context?.state as CodemodeRenderState | undefined;
    if (!state) return renderCall(args, theme, context);

    const source = args?.code;
    if (state.codemodeFormat?.source !== source || !context.argsComplete) {
      state.codemodeFormat = undefined;
    }
    if (!context.expanded || !context.argsComplete || typeof source !== "string") {
      return renderCall(args, theme, context);
    }

    if (!state.codemodeFormat) {
      const entry: CodemodeFormat = { source };
      state.codemodeFormat = entry;
      formatCode(source)
        .catch(() => source)
        .then((code) => {
          if (state.codemodeFormat !== entry) return;
          entry.code = code;
          context.invalidate();
        });
    }
    const displayArgs = { ...args, code: state.codemodeFormat.code ?? source };
    return renderCall(displayArgs, theme, { ...context, args: displayArgs });
  };
}

export function codemodeRenderers(
  next: () => ToolRenderers | undefined,
  formatCode: (source: string) => Promise<string> = formatCodemodeSource,
): ToolRenderers | undefined {
  const inner = next();
  const renderResult = inner?.renderResult;
  if (!inner || !renderResult) return inner;
  return {
    renderShell: inner.renderShell,
    renderCall: inner.renderCall ? codemodeCallRenderer(inner.renderCall, formatCode) : undefined,
    renderResult(result: any, options: any, theme: any, context: any) {
      const innerContext = { ...context, lastComponent: undefined };
      const details = result.details as { calls?: { status: string }[] } | undefined;
      const durationMs = completedDurationMs(result.content[0]);
      const useStandardDisplay =
        options.isPartial ||
        context.isError ||
        result.isError ||
        durationMs === undefined ||
        details?.calls?.some((call) => call.status !== "ok");
      if (useStandardDisplay) return renderResult(result, options, theme, innerContext);

      const view = options.expanded ? result : { ...result, details: { ...details, calls: [] } };
      const component = new Container();
      component.addChild(
        new Text(formatToolResultSummary("bash", {}, result, { durationMs }, theme) ?? "", 0, 0),
      );
      component.addChild(renderResult(view, options, theme, innerContext));
      return component;
    },
  };
}

function completedDurationMs(
  first: { type: string; text?: string } | undefined,
): number | undefined {
  if (first?.type !== "text" || first.text === undefined) return undefined;
  const header = /^Script completed\nWall time (\d+(?:\.\d+)?) seconds\nOutput:\n$/.exec(
    first.text,
  );
  if (!header || header[0] !== first.text) return undefined;
  const durationMs = Number(header[1]) * 1000;
  return Number.isFinite(durationMs) ? durationMs : undefined;
}

function subagentRenderers(): ToolRenderers {
  return {
    renderCall(args: any, theme: any) {
      return new Text(formatSubagentCall(args, theme), 0, 0);
    },
    renderResult(result: any, options: any, theme: any) {
      const details = result.details as AgentToolDetails | undefined;
      const childResult = details?.results[0];
      if (!childResult) {
        const fallback = result.content[0];
        return new Text(fallback?.type === "text" ? fallback.text : "(no output)", 0, 0);
      }

      const actions = childResult.actions;
      const finalOutput = getFinalOutput(childResult.messages);
      const childCwd = childResult.cwd ?? process.cwd();
      const container = new Container();
      container.addChild(new Text(theme.fg("muted", "┌─── Task ──────"), 0, 0));
      container.addChild(new Text(theme.fg("text", childResult.task), 0, 0));
      container.addChild(new Text(theme.fg("muted", "└───────────────"), 0, 0));
      if (actions.length > 0) {
        container.addChild(new Text(theme.fg("muted", "┌─── Actions ───"), 0, 0));
        for (const action of actions) {
          container.addChild({
            render: (width) => [formatSubagentAction(action, childCwd, theme, width)],
            invalidate: () => {},
          });
        }
        container.addChild(new Text(theme.fg("muted", "└───────────────"), 0, 0));
      }
      if (finalOutput && !options.isPartial) {
        container.addChild(new Text(theme.fg("muted", "┌─── Output ────"), 0, 0));
        container.addChild(new Markdown(finalOutput.trim(), 0, 0, getMarkdownTheme()));
        container.addChild(new Text(theme.fg("muted", "└───────────────"), 0, 0));
      }
      if (childResult.sessionId && !options.isPartial) {
        container.addChild(new Text(theme.fg("muted", `session: ${childResult.sessionId}`), 0, 0));
      }
      if (childResult.pending) {
        function isPending(): boolean {
          return childResult?.pending === true;
        }
        container.addChild({
          render() {
            if (!isPending()) return [];
            requestSpinnerFrame(isPending);
            return [theme.fg("muted", `${spinnerFrame(spinnerTimers.now())} ${childResult.agent}`)];
          },
          invalidate: () => {},
        });
      }
      return container;
    },
  };
}

function formatSubagentAction(
  action: AgentToolDetails["results"][number]["actions"][number],
  cwd: string,
  theme: Theme,
  width: number,
): string {
  const durationMs =
    action.startedAt !== undefined && action.endedAt !== undefined
      ? action.endedAt - action.startedAt
      : undefined;
  const summary = formatRowSummary(
    {
      toolName: action.name,
      args: action.args,
      isPartial: action.result === undefined,
      rendererState: {},
      result: action.result
        ? {
            ...action.result,
            content: action.result.content ?? [],
            isError: action.isError ?? false,
            durationMs,
          }
        : undefined,
    },
    theme,
  );
  const stamp = action.result === undefined ? "" : stampTime(action.endedAt);
  return formatToolRowLine(
    formatRowCall(action.name, action.args, cwd, theme),
    summary,
    stamp ? theme.fg("dim", stamp) : "",
    width,
  );
}

function getFinalOutput(messages: any[]): string {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "text") return part.text;
    }
  }
  return "";
}

function recontextRenderers(): ToolRenderers {
  return {
    renderShell: "self",
    renderCall(_args: any, theme: any, context: any) {
      const box = stateBox(theme, context.state);
      box.clear();
      addLabel(box, theme);
      box.addChild(new Spacer(1));
      box.addChild(new Text(theme.fg("dim", PENDING_TEXT), 0, 0));
      return box;
    },
    renderResult(result: any, { expanded }: any, theme: any, context: any) {
      const tracked = context.state.box as Box | undefined;
      const box = tracked ?? stateBox(theme, context.state);
      box.clear();
      addLabel(box, theme);
      box.addChild(new Spacer(1));
      if (context.isError || !isHandoffPayload(result.details)) {
        box.addChild(new Text(theme.fg("error", firstTextContent(result.content)), 0, 0));
      } else if (expanded) {
        box.addChild(
          new Markdown(recontextDetailsMarkdown(result.details), 0, 0, getMarkdownTheme(), {
            color: (text: string) => theme.fg("customMessageText", text),
          }),
        );
      } else {
        box.addChild(new Text(collapsedResultLine(theme), 0, 0));
      }
      return tracked ? new Container() : box;
    },
  };
}

function stateBox(theme: any, state: { box?: Box }): Box {
  state.box ??= recontextBox(theme);
  return state.box;
}

function recontextBox(theme: any): Box {
  return new Box(1, 1, (text) => theme.bg("customMessageBg", text));
}

function addLabel(box: Box, theme: any): void {
  box.addChild(new Text(theme.fg("customMessageLabel", `\x1b[1m${TOOL_LABEL}\x1b[22m`), 0, 0));
}

function collapsedResultLine(theme: any): string {
  return (
    theme.fg("customMessageText", `${COLLAPSED_TEXT} (`) +
    theme.fg("dim", expandKeyText()) +
    theme.fg("customMessageText", " to expand)")
  );
}

function recontextDetailsMarkdown(payload: HandoffPayload): string {
  return [
    `**${COLLAPSED_TEXT}**`,
    "",
    "**Reason**",
    "",
    payload.reason,
    "",
    "**Handoff**",
    "",
    payload.handoff,
  ].join("\n");
}

function expandKeyText(): string {
  const altKeyName = process.platform === "darwin" ? "option" : "alt";
  return getKeybindings()
    .getKeys(EXPAND_KEYBINDING)
    .map((key) =>
      key
        .split("+")
        .map((part) => (part.toLowerCase() === "alt" ? altKeyName : part))
        .join("+"),
    )
    .join("/");
}

function firstTextContent(content: Array<{ type: string; text?: string }>): string {
  return content.find((block) => block.type === "text")?.text ?? "";
}

const ANSI_FENCE_OPEN_PATTERN = /^\s{0,3}```\s*ansi\s*$/;
const FENCE_CLOSE_PATTERN = /^\s{0,3}```\s*$/;

export function convertAnsiEscapeLiterals(markdown: string): string {
  const lines = markdown.split("\n");
  const converted: string[] = [];
  let insideAnsiFence = false;
  for (const line of lines) {
    if (!insideAnsiFence) {
      insideAnsiFence = ANSI_FENCE_OPEN_PATTERN.test(line);
      converted.push(line);
      continue;
    }
    const isFenceEnd = FENCE_CLOSE_PATTERN.test(line);
    insideAnsiFence = !isFenceEnd;
    converted.push(isFenceEnd ? line : convertEscapeLiterals(line));
  }
  return converted.join("\n");
}

function convertEscapeLiterals(line: string): string {
  const escape = "\x1b";
  return line.replace(/\\x1b/gi, escape).replace(/\\u001b/gi, escape);
}

const STRONG_COLOR_SGR = "\x1b[38;2;245;167;66m";
const DEFAULT_FG_SGR = "\x1b[39m";
const STRONG_DELIMITER_WIDTH = 2;

const strongTextLexer = new Marked();

type StrongSpan = { raw: string; coloredRaw: string };
type SequenceInsertion = { at: number; sequence: string };

export function colorizeStrongText(markdown: string): string {
  const spans: StrongSpan[] = [];
  strongTextLexer.walkTokens(strongTextLexer.lexer(markdown), (token) => {
    if (!isStrongToken(token)) return;
    const span = coloredStrongSpan(token);
    if (span) spans.push(span);
  });
  let colored = "";
  let copiedUpTo = 0;
  let searchFrom = 0;
  for (const span of spans) {
    const at = markdown.indexOf(span.raw, searchFrom);
    if (at < 0) continue;
    colored += markdown.slice(copiedUpTo, at) + span.coloredRaw;
    copiedUpTo = at + span.raw.length;
    searchFrom = copiedUpTo;
  }
  return colored + markdown.slice(copiedUpTo);
}

function isStrongToken(token: Token): token is Tokens.Strong {
  return token.type === "strong";
}

function coloredStrongSpan(strong: Tokens.Strong): StrongSpan | undefined {
  const leafOffsets = textLeafOffsets(strong.tokens ?? [], STRONG_DELIMITER_WIDTH);
  if (leafOffsets.length === 0) return undefined;
  const insertions: SequenceInsertion[] = leafOffsets.map((at) => ({
    at,
    sequence: STRONG_COLOR_SGR,
  }));
  insertions.push({
    at: strong.raw.length - STRONG_DELIMITER_WIDTH,
    sequence: DEFAULT_FG_SGR,
  });
  return { raw: strong.raw, coloredRaw: insertSequences(strong.raw, insertions) };
}

function nestedTokensOf(token: Token): Token[] | undefined {
  return "tokens" in token && Array.isArray(token.tokens) ? token.tokens : undefined;
}

function textLeafOffsets(tokens: Token[], startAt: number): number[] {
  const offsets: number[] = [];
  let at = startAt;
  for (const token of tokens) {
    const nested = nestedTokensOf(token) ?? [];
    const hasNestedTokens = nested.length > 0;
    const stylesOwnForeground = token.type === "link";
    if (token.type === "text" && !hasNestedTokens) {
      offsets.push(at);
    } else if (hasNestedTokens && !stylesOwnForeground) {
      offsets.push(...textLeafOffsets(nested, at));
    }
    at += token.raw.length;
  }
  return offsets;
}

function insertSequences(source: string, insertions: SequenceInsertion[]): string {
  let withSequences = "";
  let copiedUpTo = 0;
  for (const { at, sequence } of insertions) {
    withSequences += source.slice(copiedUpTo, at) + sequence;
    copiedUpTo = at;
  }
  return withSequences + source.slice(copiedUpTo);
}
