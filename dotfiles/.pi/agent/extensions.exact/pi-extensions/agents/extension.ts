import { spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, isAbsolute, join, posix, resolve, sep, win32 } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Message, Model } from "@earendil-works/pi-ai";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { parse as parseYaml } from "yaml";
import {
  DEFAULT_COOLDOWN_MS,
  isManualSelect,
  modelKey,
  parseRetryAfter,
  pickCandidates,
  recordCooldown,
  resolveCandidates,
  type ModelCandidate,
  type ProviderSettings,
} from "./routing.ts";
import { compileScore, type Score } from "./score.ts";
import { subagentSessionDir } from "./session-path.ts";
import { registerAgentTool } from "./agent.ts";
import { previewPromptSubmission } from "../send-delay/preview.ts";
import { registerSessionTitle } from "../session-title/extension.ts";
import {
  CLASS_CHANGE_EVENT,
  requestClassChange,
  type ClassChangeOptions,
  type ClassChangeRequest,
  type ClassChangeResult,
  type SelectionSource,
} from "./class-change.ts";
import { STARTUP_MODEL_EVENT, type StartupModelUpdate } from "./startup-model.ts";
import { AGENT_STATUS_EVENT, type AgentStatusUpdate } from "./agent-status.ts";
import {
  isUnderSubagentIpc,
  launchedChild,
  parentIpcChannel,
  parseChildLaunchMessage,
  reportChildLaunched,
  type ChildLaunchReporter,
} from "./child-launch.ts";
import { isResourceLoggingActive } from "../resource-logging/extension.ts";
import { truncateErrorOutput } from "../shared/tool-text.ts";
import { isQuotaExhaustedError } from "../shared/quota-exhaustion.ts";
import { isZaiProvider } from "../shared/zai-concurrency.ts";
import { isConcurrencyError } from "../run/classification.ts";
import { isRunInputBlocked } from "../run/restart.ts";
import { QUOTA_ROUTED_EVENT, type QuotaRoute } from "../run/routing.ts";
import { getLatestPromptSections, onFinalFallbackPrompt } from "../system-prompt/version.ts";
import { parseUsageFacts, runUsage, scoreCandidates, type ProviderUsageFacts } from "./usage.ts";
import { providerSlotStoreScope } from "./provider-concurrency.ts";
import {
  installProviderSlots,
  providersWithFreeSlotFirst,
  type ProviderConcurrencyLimits,
} from "./provider-slots.ts";

export { __slotStore, __resetSlotState } from "./provider-slots.ts";

export type Agent = string;

type AssistantErrorClassification = "quota_exhausted" | "concurrency_limit" | "unknown";

const RECENT_SESSION_MODEL_WINDOW_MS = 60 * 60 * 1000;

function recentSessionModelKey(session: ExtensionContext["sessionManager"]): string | undefined {
  const header = session.getHeader();
  if (!header) return;
  const response = session
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === "message" &&
        entry.message.role === "assistant" &&
        (entry.message.stopReason === "stop" || entry.message.stopReason === "toolUse"),
    );
  if (response?.type !== "message" || response.message.role !== "assistant") return;
  const recordedAt = Date.parse(response.timestamp);
  const age = Date.now() - recordedAt;
  if (
    recordedAt > Date.parse(header.timestamp) &&
    age >= 0 &&
    age <= RECENT_SESSION_MODEL_WINDOW_MS
  ) {
    return modelKey({ provider: response.message.provider, id: response.message.model });
  }
}

export interface AgentDefinition {
  class: string;
  tools: readonly string[];
  subagents: readonly Agent[];
  systemPrompt: readonly string[];
}

export interface AgentConfig {
  default: Agent;
  settings?: ProviderSettings;
  defaultMode: string;
  fallbackModel: Pick<ModelCandidate, "provider" | "model">;
  providerConcurrencyLimits?: ProviderConcurrencyLimits;
  modes: Record<string, Record<string, readonly ModelCandidate[]>>;
  agents: Record<Agent, AgentDefinition>;
}

export interface ConfigLoadResult {
  config?: AgentConfig;
  error?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function parseScore(raw: unknown, path: string): Score | string {
  if (typeof raw !== "string") return `${path} must be a string`;
  try {
    return compileScore(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return `${path} is invalid: ${reason}`;
  }
}

function parseProviderSettings(
  raw: unknown,
): Pick<AgentConfig, "settings" | "providerConcurrencyLimits"> | string {
  if (raw === undefined) return {};
  if (!isRecord(raw)) return "settings must be an object keyed by provider ID";

  const entries: Array<[string, { score?: Score }]> = [];
  const limitEntries: Array<[string, number]> = [];
  for (const [provider, entry] of Object.entries(raw)) {
    if (provider.trim() === "") return "settings has a blank provider ID";
    const path = `settings.${provider}`;
    if (!isRecord(entry)) return `${path} must be an object`;
    for (const key of Object.keys(entry)) {
      if (key !== "score" && key !== "concurrencyLimit")
        return `${path} has an unknown key: ${key}`;
    }

    const { score, concurrencyLimit } = entry;
    if (concurrencyLimit !== undefined) {
      if (
        typeof concurrencyLimit !== "number" ||
        !Number.isSafeInteger(concurrencyLimit) ||
        concurrencyLimit < 1
      ) {
        return `${path}.concurrencyLimit must be a positive safe integer`;
      }
      limitEntries.push([provider, concurrencyLimit]);
    }
    const parsed = score === undefined ? undefined : parseScore(score, `${path}.score`);
    if (typeof parsed === "string") return parsed;
    entries.push([provider, parsed === undefined ? {} : { score: parsed }]);
  }

  return {
    ...(entries.length === 0 ? {} : { settings: Object.fromEntries(entries) }),
    ...(limitEntries.length === 0
      ? {}
      : { providerConcurrencyLimits: Object.fromEntries(limitEntries) }),
  };
}

function parseModelReference(value: string): AgentConfig["fallbackModel"] | undefined {
  const separator = value.indexOf("/");
  if (separator === -1) return;
  const provider = value.slice(0, separator);
  const model = value.slice(separator + 1);
  if (provider.trim() && model.trim()) return { provider, model };
}

function parseCandidates(raw: unknown, className: string): ModelCandidate[] | string {
  if (!Array.isArray(raw)) return `class ${className} must be an array of candidates`;
  const candidates: ModelCandidate[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) return `class ${className} candidate must be an object`;
    for (const key of Object.keys(entry)) {
      if (key !== "model" && key !== "settings") {
        return `class ${className} candidate has an unknown key: ${key}`;
      }
    }
    const { model, settings } = entry;
    if (!isNonEmptyString(model)) {
      return `class ${className} candidate needs a model string`;
    }
    const separator = model.indexOf("/");
    const provider = model.slice(0, separator);
    const modelName = model.slice(separator + 1);
    if (separator === -1 || provider === "" || modelName === "") {
      return `class ${className} candidate model must be <provider>/<model>: ${model}`;
    }
    let score: Score | undefined;
    if (settings !== undefined) {
      const path = `class ${className} candidate settings`;
      if (!isRecord(settings)) return `${path} must be an object`;
      for (const key of Object.keys(settings)) {
        if (key !== "score") return `${path} has an unknown key: ${key}`;
      }
      const parsed = parseScore(settings.score, `${path}.score`);
      if (typeof parsed === "string") return parsed;
      score = parsed;
    }
    candidates.push({
      provider,
      model: modelName,
      ...(score === undefined ? {} : { settings: { score } }),
    });
  }
  return candidates;
}

export function parseAgentConfig(source: string): ConfigLoadResult {
  try {
    const document = parseYaml(source) as unknown;
    if (!isRecord(document) || !isNonEmptyString(document.default) || !isRecord(document.agents)) {
      return { error: "default and agents are required" };
    }
    if (!isNonEmptyString(document.defaultMode)) return { error: "defaultMode is required" };
    const fallbackModel =
      typeof document.fallbackModel === "string" && parseModelReference(document.fallbackModel);
    if (!fallbackModel)
      return { error: "fallbackModel is required and must be <provider>/<model>" };
    if (!isRecord(document.modes)) return { error: "modes are required" };
    if (!Object.hasOwn(document.modes, document.defaultMode)) {
      return { error: `default mode ${document.defaultMode} is not defined` };
    }

    if (Object.hasOwn(document, "providerConcurrencyLimits")) {
      return {
        error: "set provider concurrency limits under settings.<provider>.concurrencyLimit",
      };
    }
    const providerSettings = parseProviderSettings(document.settings);
    if (typeof providerSettings === "string") return { error: providerSettings };

    const modeEntries: Array<[string, Record<string, readonly ModelCandidate[]>]> = [];
    for (const [modeName, rawClasses] of Object.entries(document.modes)) {
      if (!isRecord(rawClasses)) return { error: `mode ${modeName} must be an object of classes` };
      const classEntries: Array<[string, readonly ModelCandidate[]]> = [];
      for (const [className, rawCandidates] of Object.entries(rawClasses)) {
        const candidates = parseCandidates(rawCandidates, className);
        if (typeof candidates === "string") return { error: `mode ${modeName} ${candidates}` };
        classEntries.push([className, candidates]);
      }
      modeEntries.push([modeName, Object.fromEntries(classEntries)]);
    }
    const modes = Object.fromEntries(modeEntries);
    const classes = modes[document.defaultMode]!;
    const classNames = Object.keys(classes);
    for (const [modeName, table] of Object.entries(modes)) {
      const names = Object.keys(table);
      if (
        names.length !== classNames.length ||
        names.some((name) => !Object.hasOwn(classes, name))
      ) {
        return {
          error: `mode ${modeName} must define the same classes as mode ${document.defaultMode}`,
        };
      }
    }

    const agents: Record<Agent, AgentDefinition> = {};
    for (const [name, rawDefinition] of Object.entries(document.agents)) {
      if (!isRecord(rawDefinition)) return { error: `agent ${name} must be an object` };
      const { class: className, tools, subagents, systemPrompt } = rawDefinition;
      if (!isNonEmptyString(className)) return { error: `agent ${name} has an invalid class` };
      if (!Object.hasOwn(classes, className))
        return { error: `agent ${name} references undefined class ${className}` };
      if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string")) {
        return { error: `agent ${name} has invalid tools` };
      }
      if (!Array.isArray(subagents) || !subagents.every((agent) => typeof agent === "string")) {
        return { error: `agent ${name} has invalid subagents` };
      }
      if (
        !Array.isArray(systemPrompt) ||
        !systemPrompt.every((prompt) => typeof prompt === "string")
      ) {
        return { error: `agent ${name} has an invalid systemPrompt` };
      }
      agents[name] = { class: className, tools, subagents, systemPrompt };
    }

    if (!agents[document.default])
      return { error: `default agent ${document.default} is not defined` };
    for (const [name, definition] of Object.entries(agents)) {
      const unknownSubagent = definition.subagents.find((agent) => !agents[agent]);
      if (unknownSubagent)
        return { error: `agent ${name} delegates to undefined agent ${unknownSubagent}` };
    }

    for (const [name, definition] of Object.entries(agents)) {
      for (const entry of definition.tools) {
        if (!entry.startsWith("!")) continue;
        const negatedTool = entry.slice(1);
        if (negatedTool === "") {
          return { error: `agent ${name} has a bare "!" negation` };
        }
        if (negatedTool !== "*" && definition.tools.includes(negatedTool)) {
          return { error: `agent ${name} both allows and negates tool ${negatedTool}` };
        }
      }
    }

    return {
      config: {
        default: document.default,
        ...providerSettings,
        defaultMode: document.defaultMode,
        fallbackModel,
        modes,
        agents,
      },
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function parseRoutingUsage(stdout: string, nowMs: number) {
  const facts = parseUsageFacts(stdout);
  if (facts === null) return null;
  const urgencies = new Map<string, number | null>();
  const shortExhaustedProviders = new Set<string>();
  for (const [provider, fact] of facts) {
    urgencies.set(provider, urgencyOfFact(fact, nowMs));
    if (fact.short === 0) shortExhaustedProviders.add(provider);
  }
  return { urgencies, shortExhaustedProviders };
}

const USAGE_MINUTE_MS = 60_000;
const MIN_USAGE_REMAINING_MINUTES = 60;
const USAGE_URGENCY_EXPONENT = 2.5;

export function urgencyOfFact(
  { long, longResetsAt, longWindowMinutes }: ProviderUsageFacts,
  nowMs: number,
): number | null {
  if (long === null || longResetsAt === null || !Number.isFinite(nowMs)) return null;
  if (longWindowMinutes === null || !Number.isFinite(longWindowMinutes) || longWindowMinutes <= 0)
    return null;
  const resetMs = Date.parse(longResetsAt);
  if (!Number.isFinite(resetMs) || resetMs <= nowMs) return null;
  const remainingMinutes = Math.max(
    (resetMs - nowMs) / USAGE_MINUTE_MS,
    MIN_USAGE_REMAINING_MINUTES,
  );
  const resetRate = remainingMinutes / longWindowMinutes;
  if (!Number.isFinite(resetRate)) return null;
  const urgency = long / 100 / resetRate ** USAGE_URGENCY_EXPONENT;
  return Number.isFinite(urgency) ? urgency : null;
}

export function agentConfigPath(agentDir = getAgentDir()): string {
  return join(agentDir, "config", "agents.yaml");
}

export function loadAgentConfig(configPath = agentConfigPath()): ConfigLoadResult {
  if (!existsSync(configPath)) return { error: `config file not found: ${configPath}` };
  try {
    return parseAgentConfig(readFileSync(configPath, "utf8"));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export function initialAgent(config: AgentConfig, requestedAgent?: Agent): Agent {
  return requestedAgent && config.agents[requestedAgent] ? requestedAgent : config.default;
}

export function isToolAllowed(agent: Agent, toolName: string, config: AgentConfig): boolean {
  if (toolName === "subagent") return true;
  const tools = config.agents[agent]?.tools ?? [];
  if (tools.includes(`!${toolName}`)) return false;
  return tools.includes("*") || tools.includes(toolName);
}

export function shouldBlockToolCall(agent: Agent, toolName: string, config: AgentConfig): boolean {
  return !isToolAllowed(agent, toolName, config);
}

export function buildAgentInstructions(agent: Agent, config: AgentConfig): string {
  return (config.agents[agent]?.systemPrompt ?? []).filter(Boolean).join("\n\n");
}

export function canDelegate(fromAgent: Agent, toAgent: Agent, config: AgentConfig): boolean {
  return config.agents[fromAgent]?.subagents.includes(toAgent) ?? false;
}

export function childAgent(
  fromAgent: Agent,
  toAgent: Agent,
  config: AgentConfig,
): Agent | undefined {
  return canDelegate(fromAgent, toAgent, config) ? toAgent : undefined;
}

export const __spawn = { current: spawn, resolvePiInvocation: getPiInvocation };

export const __abortTimer: {
  set: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clear: (timer: ReturnType<typeof setTimeout>) => void;
} = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (timer) => clearTimeout(timer),
};

// /reload で拡張インスタンスが再生成されても手動選択状態と cooldown を維持するため、
// session_shutdown 時に globalThis へ退避し、次インスタンスの session_start で復元する。
interface SavedRoutingState {
  agent: Agent;
  manual: boolean;
  selectionSource: SelectionSource;
  mode: string;
  class: string | undefined;
  cooldowns: Map<string, number>;
}

const ROUTING_STATE_KEY = "__piAgentRoutingState";

function saveRoutingState(state: SavedRoutingState): void {
  (globalThis as Record<string, unknown>)[ROUTING_STATE_KEY] = state;
}

function takeSavedRoutingState(): SavedRoutingState | undefined {
  return (globalThis as Record<string, unknown>)[ROUTING_STATE_KEY] as
    | SavedRoutingState
    | undefined;
}

export function __resetRoutingState(): void {
  delete (globalThis as Record<string, unknown>)[ROUTING_STATE_KEY];
}

const EXIT_STDIO_GRACE_MS = 100;
const UPDATE_THROTTLE_MS = 150;

// SPEC「停止」の無進捗タイムアウト。エージェント側ターン（tool 実行中でない区間）で
// 子から意味のある stdout イベントが来ないままこの時間が経過したら、子の停止と
// 判定して kill する。tool 実行中は bash timeout 等ツール側の時間管理に任せ、
// このタイマーを止める（静かな長時間コマンドの誤発火を防ぐ）。
const STALL_TIMEOUT_MS = 15 * 60_000;

// テストが onUpdate のスロットリング用タイマーを差し替える出口。本番は標準の
// setTimeout / Date.now を使う。
export const __updateTimers: {
  set: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clear: (timer: ReturnType<typeof setTimeout>) => void;
  now: () => number;
} = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (timer) => clearTimeout(timer),
  now: () => Date.now(),
};

// onUpdate はレンダリングを同期実行する重処理になり得る。stdout の data ハンドラから
// 直接呼ぶと、子が bash 等で大量の tool_execution_update を流したときに親のイベント
// ループがレンダリングで占有され、stdout の読み取りが止まる。子 pi（--mode json）は
// stdout のバックプレッシャーで agent loop を止めるため、親が読み続けることが子の
// 進行条件になる。そこで表示更新を UPDATE_THROTTLE_MS に1回までに間引き、data
// ハンドラの処理（イベントの受領・記録）だけを軽量に保つ。窓内の連続したイベントは
// 最新状態に併合され、flush で即座に送出する。
export function createThrottledEmitter(emit: () => void): {
  call: () => void;
  flush: () => void;
} {
  let lastSentAt = -Infinity;
  let pending = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const send = (): void => {
    if (!pending) return;
    pending = false;
    if (timer !== undefined) {
      __updateTimers.clear(timer);
      timer = undefined;
    }
    lastSentAt = __updateTimers.now();
    emit();
  };

  return {
    call(): void {
      if (pending) return;
      const delay = UPDATE_THROTTLE_MS - (__updateTimers.now() - lastSentAt);
      pending = true;
      if (delay <= 0) {
        send();
        return;
      }
      timer = __updateTimers.set(() => {
        timer = undefined;
        send();
      }, delay);
    },
    flush(): void {
      send();
    },
  };
}

const MAX_CONCURRENT_CHILDREN = 2;
let runningChildren = 0;
const childWaiters: Array<() => void> = [];

// 同時実行数の上限（SPEC.md「同時実行数の制限」）。tryAcquireChildSlot は同期で取得を
// 試み、上限に達している場合は waitChildSlot で空きが出るまで待機する。待機中に
// abort されたら false を返す。即時取得を await なしで済ませるのは、execute の呼び出し
// 直後に子プロセスが起動する同期性を既存の振る舞いとして維持するためである。
function tryAcquireChildSlot(): boolean {
  if (runningChildren < MAX_CONCURRENT_CHILDREN) {
    runningChildren++;
    return true;
  }
  return false;
}

function waitChildSlot(signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    const wake = () => {
      signal?.removeEventListener("abort", onAbort);
      runningChildren++;
      resolve(true);
    };
    const onAbort = () => {
      const index = childWaiters.indexOf(wake);
      if (index !== -1) childWaiters.splice(index, 1);
      resolve(false);
    };
    childWaiters.push(wake);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseChildSlot(): void {
  runningChildren--;
  childWaiters.shift()?.();
}

type ToolResultLike = {
  content?: { type: string; text?: string }[];
  details?: unknown;
};

interface ChildAction {
  toolCallId?: string;
  name: string;
  args: Record<string, unknown>;
  startedAt?: number;
  endedAt?: number;
  result?: ToolResultLike;
  isError?: boolean;
}

interface ChildRun {
  agent: Agent;
  task: string;
  cwd: string;
  pending: boolean;
  exitCode: number;
  messages?: Message[];
  actions?: ChildAction[];
  stderr: string;
  stopReason?: string;
  errorMessage?: string;
  sessionId?: string;
  sessionReference?: SubagentSessionReference;
}

export interface SubagentSessionReference {
  version: 1;
  invocationId: string;
  sessionId: string;
  fileName: string;
  startedAtMs: number;
  endedAtMs: number;
  toolCallTimings: Array<{
    toolCallId: string;
    startedAtMs?: number;
    endedAtMs?: number;
  }>;
}

export interface AgentToolDetails {
  results: ChildRun[];
}

interface ChildRunExecution {
  result: ChildRun & { messages: Message[]; actions: ChildAction[] };
  sessionFile?: string;
  startedAtMs?: number;
  endedAtMs?: number;
}

function textPart(text: string): { type: "text"; text: string } {
  return { type: "text", text };
}

function getFinalOutput(messages: Message[]): string {
  for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex--) {
    const message = messages[messageIndex];
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type === "text") return part.text;
    }
  }
  return "";
}

function createSessionReference(
  execution: ChildRunExecution,
  invocationId: string,
  branchEntries: unknown[],
): SubagentSessionReference | undefined {
  const { result, sessionFile, startedAtMs, endedAtMs } = execution;
  if (
    !sessionFile ||
    !result.sessionId ||
    !Number.isFinite(startedAtMs) ||
    !Number.isFinite(endedAtMs) ||
    startedAtMs! > endedAtMs!
  ) {
    return undefined;
  }

  try {
    if (!lstatSync(sessionFile).isFile()) return undefined;
    const lines = readFileSync(sessionFile, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim());
    if (lines.length === 0) return undefined;
    const records = lines.map((line) => JSON.parse(line) as unknown);
    const [header, ...entries] = records;
    if (
      !isRecord(header) ||
      header.type !== "session" ||
      header.id !== result.sessionId ||
      typeof header.timestamp !== "string" ||
      !Number.isFinite(Date.parse(header.timestamp))
    ) {
      return undefined;
    }

    const timestampedEntries: Array<{ entry: Record<string, unknown>; timestampMs: number }> = [];
    for (const entry of entries) {
      if (
        !isRecord(entry) ||
        typeof entry.type !== "string" ||
        typeof entry.id !== "string" ||
        !(entry.parentId === null || typeof entry.parentId === "string") ||
        typeof entry.timestamp !== "string" ||
        !Number.isFinite(Date.parse(entry.timestamp))
      ) {
        return undefined;
      }
      timestampedEntries.push({ entry, timestampMs: Date.parse(entry.timestamp) });
    }

    const inRangeEntries = timestampedEntries.filter(
      (entry) => entry.timestampMs >= startedAtMs! && entry.timestampMs <= endedAtMs!,
    );
    const recordedMessages = inRangeEntries
      .filter((entry) => entry.entry.type === "message")
      .map((entry) => entry.entry.message);
    if (!sameJsonValue(recordedMessages, result.messages)) return undefined;

    const toolCallTimings = validateRecordedActions(inRangeEntries, result.actions);
    if (!toolCallTimings) return undefined;
    if (
      !hasUniqueReferenceRange(branchEntries, sessionFile, invocationId, startedAtMs!, endedAtMs!)
    ) {
      return undefined;
    }

    return {
      version: 1,
      invocationId,
      sessionId: result.sessionId,
      fileName: basename(sessionFile),
      startedAtMs: startedAtMs!,
      endedAtMs: endedAtMs!,
      toolCallTimings,
    };
  } catch {
    return undefined;
  }
}

function validateRecordedActions(
  entries: Array<{ entry: Record<string, unknown>; timestampMs: number }>,
  actions: ChildAction[],
): SubagentSessionReference["toolCallTimings"] | undefined {
  const recordedToolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const recordedToolResults = new Map<string, Record<string, unknown>>();
  for (const { entry } of entries) {
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const message = entry.message;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!isRecord(part) || part.type !== "toolCall") continue;
        if (
          typeof part.id !== "string" ||
          part.id === "" ||
          typeof part.name !== "string" ||
          !isRecord(part.arguments) ||
          recordedToolCalls.has(part.id)
        ) {
          return undefined;
        }
        recordedToolCalls.set(part.id, { name: part.name, args: part.arguments });
      }
    }
    if (message.role === "toolResult") {
      if (
        typeof message.toolCallId !== "string" ||
        message.toolCallId === "" ||
        !Array.isArray(message.content) ||
        recordedToolResults.has(message.toolCallId)
      ) {
        return undefined;
      }
      recordedToolResults.set(message.toolCallId, message);
    }
  }

  const actionIds = new Set<string>();
  const timings: SubagentSessionReference["toolCallTimings"] = [];
  for (const action of actions) {
    const toolCallId = action.toolCallId;
    if (
      !toolCallId ||
      actionIds.has(toolCallId) ||
      action.result === undefined ||
      action.startedAt === undefined ||
      action.endedAt === undefined
    ) {
      return undefined;
    }
    const recordedCall = recordedToolCalls.get(toolCallId);
    const recordedResult = recordedToolResults.get(toolCallId);
    if (
      !recordedCall ||
      !recordedResult ||
      recordedCall.name !== action.name ||
      !sameJsonValue(recordedCall.args, action.args) ||
      recordedResult.toolName !== action.name ||
      !sameJsonValue(recordedResult.content, action.result.content) ||
      !sameJsonValue(recordedResult.details, action.result.details) ||
      (recordedResult.isError === true) !== (action.isError === true)
    ) {
      return undefined;
    }
    actionIds.add(toolCallId);
    timings.push({ toolCallId, startedAtMs: action.startedAt, endedAtMs: action.endedAt });
  }
  if (recordedToolCalls.size !== actions.length || recordedToolResults.size !== actions.length) {
    return undefined;
  }
  return timings;
}

function hasUniqueReferenceRange(
  branchEntries: unknown[],
  sessionFile: string,
  invocationId: string,
  startedAtMs: number,
  endedAtMs: number,
): boolean {
  const ranges = new Map<string, { startedAtMs?: number; endedAtMs?: number }>();
  for (const entry of branchEntries) {
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== CHILD_SESSION_CUSTOM_TYPE
    ) {
      continue;
    }
    if (!isRecord(entry.data) || entry.data.sessionFile !== sessionFile) continue;
    if (entry.data.invocationId === invocationId) continue;
    if (typeof entry.data.invocationId !== "string") return false;
    const range = ranges.get(entry.data.invocationId) ?? {};
    if (entry.data.phase === "start") {
      if (range.startedAtMs !== undefined || !Number.isFinite(entry.data.startedAtMs)) return false;
      range.startedAtMs = entry.data.startedAtMs as number;
    } else if (entry.data.phase === "end") {
      if (range.endedAtMs !== undefined || !Number.isFinite(entry.data.endedAtMs)) return false;
      range.endedAtMs = entry.data.endedAtMs as number;
    }
    ranges.set(entry.data.invocationId, range);
  }

  for (const range of ranges.values()) {
    if (range.startedAtMs === undefined || range.endedAtMs === undefined) return false;
    const isOverlapping = range.startedAtMs <= endedAtMs && startedAtMs <= range.endedAtMs;
    if (isOverlapping) return false;
  }
  return true;
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function completedChildResult(
  result: ChildRun,
  sessionReference: SubagentSessionReference,
): ChildRun {
  const details = { ...result };
  delete details.messages;
  delete details.actions;
  return { ...details, sessionReference };
}

function isFailedResult(result: ChildRun): boolean {
  // exit 0 でも最終アシスタント出力が空なら、モデル未割当等の静かな失敗として扱う
  return (
    result.exitCode !== 0 ||
    result.stopReason === "error" ||
    result.stopReason === "aborted" ||
    result.stopReason === "stalled" ||
    getFinalOutput(result.messages ?? []) === ""
  );
}

function withSessionLine(output: string, result: ChildRun): string {
  return `${output}${result.sessionId ? `\n\nsession: ${result.sessionId}` : ""}`;
}

function getResultOutput(result: ChildRun): string {
  if (isFailedResult(result)) {
    return truncateErrorOutput(
      result.errorMessage ||
        result.stderr ||
        getFinalOutput(result.messages ?? []) ||
        "(no output)",
    );
  }
  return getFinalOutput(result.messages ?? []) || "(no output)";
}

function isFullyQualifiedWindowsPath(path: string): boolean {
  return win32.isAbsolute(path) && win32.parse(path).root.length > 1;
}

export function getPiInvocation(
  args: string[],
  runtime: Pick<NodeJS.Process, "argv" | "env" | "execPath" | "platform"> = process,
  canUsePath: (candidate: string) => boolean = runtime.platform === "win32"
    ? (candidate) => statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false
    : existsSync,
): { command: string; args: string[] } {
  const isWindows = runtime.platform === "win32";
  const executableName = (isWindows ? win32 : posix).basename(runtime.execPath).toLowerCase();
  const currentScript = runtime.argv[1];
  if (currentScript && !currentScript.startsWith("/$bunfs/root/")) {
    const canReuseScript =
      !isWindows || (executableName === "node.exe" && isFullyQualifiedWindowsPath(currentScript));
    if (canReuseScript && canUsePath(currentScript)) {
      return { command: runtime.execPath, args: [currentScript, ...args] };
    }
  }

  if (isWindows) {
    const path = runtime.env.PATH ?? runtime.env.Path ?? "";
    for (const entry of path.split(win32.delimiter)) {
      const directory = entry.replace(/^"(.*)"$/, "$1");
      if (!isFullyQualifiedWindowsPath(directory)) continue;
      const command = win32.join(directory, "pi.exe");
      if (canUsePath(command)) return { command, args };
    }
    throw new Error("pi.exe not found on absolute Windows PATH directories");
  }

  if (!/^(node|bun)(\.exe)?$/.test(executableName)) return { command: runtime.execPath, args };
  return { command: "pi", args };
}

export function isSameRuntimeInvocation(
  invocation: { command: string; args: readonly string[] },
  runtime: Pick<NodeJS.Process, "execPath" | "argv"> = process,
): boolean {
  return invocation.command === runtime.execPath && invocation.args[0] === runtime.argv[1];
}

function stopWindowsProcessTree(pid: number): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    const taskkill = win32.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    const termination = __spawn.current(taskkill, ["/F", "/T", "/PID", String(pid)], {
      stdio: "ignore",
      timeout: 5000,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    termination.once("error", (error: Error) => resolve(error.message));
    termination.once("close", (code) => {
      if (code === 0) resolve(undefined);
      else
        resolve(
          code === null
            ? "taskkill was interrupted or timed out"
            : `taskkill exited with code ${code}`,
        );
    });
  }).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
}

type OnUpdateCallback = (partialResult: AgentToolResult<AgentToolDetails>) => void;

const CHILD_SESSION_CUSTOM_TYPE = "agents.subagent-session";

interface ChildSessionRecorder extends ChildLaunchReporter {
  invocationId: string;
  appendEntry: ExtensionAPI["appendEntry"];
}

export interface ChildSessionStart {
  path: string;
  fork: boolean;
}

export function resolveChildSession(
  session: string,
  sessionDir: string,
): { path: string } | { error: string } {
  if (isAbsolute(session)) {
    const sessionPath = resolve(session);
    if (sessionPath !== sessionDir && !sessionPath.startsWith(sessionDir + sep)) {
      return { error: `session file must be inside ${sessionDir}` };
    }
    let sessionStat: ReturnType<typeof statSync>;
    try {
      sessionStat = statSync(sessionPath);
    } catch {
      return { error: `session file not found: ${session}` };
    }
    if (!sessionStat.isFile()) {
      return { error: `session file is not a file: ${session}` };
    }
    if (!sessionPath.endsWith(".jsonl")) {
      return { error: `session file must have the .jsonl extension: ${session}` };
    }
    return { path: sessionPath };
  }
  if (session.includes("/") || session.includes("\\")) {
    return { error: `session must be an absolute path or a session ID: ${session}` };
  }
  let entries: string[];
  try {
    entries = readdirSync(sessionDir);
  } catch {
    return { error: `child session directory not found: ${sessionDir}` };
  }
  const childSessions = entries
    .filter((entry) => entry.endsWith(".jsonl"))
    .map((entry) => ({
      entry,
      id: entry.slice(entry.lastIndexOf("_") + 1, -".jsonl".length),
    }))
    .filter(({ id }) => id.length > 0);
  const exact = childSessions.filter(({ id }) => id === session);
  const candidates =
    exact.length > 0 ? exact : childSessions.filter(({ id }) => id.startsWith(session));
  if (candidates.length === 0) return { error: `child session not found: ${session}` };
  if (candidates.length > 1) return { error: `ambiguous child session ID: ${session}` };
  return { path: join(sessionDir, candidates[0]!.entry) };
}

export function childInvocationArgs(
  agent: Agent,
  task: string,
  sessionDir: string,
  session?: ChildSessionStart,
): string[] {
  return [
    "--mode",
    "json",
    "-p",
    "--agent",
    agent,
    "--session-dir",
    sessionDir,
    ...(session === undefined
      ? []
      : session.fork
        ? ["--fork", session.path]
        : ["--session", session.path]),
    `Task: ${task}`,
  ];
}

function isToolExecutionError(
  event: { isError?: boolean; result?: { isError?: boolean } | undefined },
  result: { isError?: boolean } | undefined,
): boolean {
  return event.isError === true || result?.isError === true;
}

async function runChild(
  childCwd: string,
  task: string,
  agent: Agent,
  agentMode: string,
  sessionDir: string,
  session: ChildSessionStart | undefined,
  signal: AbortSignal | undefined,
  onUpdate: OnUpdateCallback | undefined,
  recorder: ChildSessionRecorder,
): Promise<ChildRunExecution> {
  const args = childInvocationArgs(agent, task, sessionDir, session);
  const mode = session === undefined ? "new" : session.fork ? "fork" : "resume";
  let childSession: { sessionId: string; sessionFile: string } | undefined;

  function recordSession(phase: "start" | "end", completion?: Record<string, unknown>): void {
    recorder.appendEntry(CHILD_SESSION_CUSTOM_TYPE, {
      invocationId: recorder.invocationId,
      source: "subagent",
      agent,
      task,
      cwd: childCwd,
      sessionDir,
      mode,
      ...(session === undefined ? {} : { resumedFrom: session.path }),
      ...childSession,
      phase,
      ...completion,
    });
  }
  const childResult: ChildRun & { messages: Message[]; actions: ChildAction[] } = {
    agent,
    task,
    cwd: childCwd,
    pending: true,
    exitCode: 0,
    messages: [],
    actions: [],
    stderr: "",
  };
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;
  let wasAborted = false;
  let wasStalled = false;
  let windowsTermination: Promise<string | undefined> | undefined;
  let activeToolExecutions = 0;

  const emitUpdate = () => {
    onUpdate?.({
      content: [textPart(getFinalOutput(childResult.messages ?? []) || "(running...)")],
      details: { results: [childResult] },
    });
  };

  const throttledEmit = createThrottledEmitter(emitUpdate);

  emitUpdate();

  const exitCode = await new Promise<number>((resolve) => {
    if (signal?.aborted) {
      wasAborted = true;
      resolve(1);
      return;
    }

    startedAtMs = Date.now();
    const invocation = __spawn.resolvePiInvocation(args);
    const useIpc =
      isSameRuntimeInvocation(invocation) &&
      (isResourceLoggingActive() || isUnderSubagentIpc(process));
    const processHandle = __spawn.current(invocation.command, invocation.args, {
      cwd: childResult.cwd,
      shell: false,
      stdio: useIpc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
      // 子セッションの拡張が active agent を知るため。
      // pi の ExtensionContext に agent フィールドはないため、環境変数で伝える。
      env: {
        ...process.env,
        PI_AGENT_NAME: agent,
        PI_AGENT_MODE: agentMode,
        PI_SUBAGENT_SESSION_DIR: sessionDir,
      },
    });
    if (processHandle.pid !== undefined) {
      const launch = launchedChild(recorder.invocationId, processHandle.pid);
      if (launch !== null) reportChildLaunched(recorder, launch);
    }
    if (useIpc) {
      processHandle.on("message", (message) => {
        const launch = parseChildLaunchMessage(message);
        if (launch !== null) reportChildLaunched(recorder, launch);
      });
    }
    let buffer = "";
    let settled = false;
    let processExitCode: number | null | undefined;
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let stallTimer: ReturnType<typeof setTimeout> | undefined;
    const clearIdleTimer = () => {
      if (idleTimer !== undefined) {
        __abortTimer.clear(idleTimer);
        idleTimer = undefined;
      }
    };
    const clearStallTimer = () => {
      if (stallTimer !== undefined) {
        __abortTimer.clear(stallTimer);
        stallTimer = undefined;
      }
    };
    const armStallTimer = () => {
      stallTimer = __abortTimer.set(() => {
        stallTimer = undefined;
        if (settled) return;
        wasStalled = true;
        childResult.stopReason = "stalled";
        childResult.errorMessage = `Child stalled: no child events for ${Math.round(
          STALL_TIMEOUT_MS / 60000,
        )} min`;
        terminateChild();
      }, STALL_TIMEOUT_MS);
    };
    const cleanup = () => {
      signal?.removeEventListener("abort", killChild);
      if (abortTimer !== undefined) {
        __abortTimer.clear(abortTimer);
        abortTimer = undefined;
      }
      clearIdleTimer();
      clearStallTimer();
      processHandle.stdout?.destroy();
      processHandle.stderr?.destroy();
      if (processHandle.connected) processHandle.disconnect();
    };

    const processLine = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (
        event.type === "session" &&
        !childSession &&
        isNonEmptyString(event.id) &&
        isNonEmptyString(event.timestamp)
      ) {
        childSession = {
          sessionId: event.id,
          sessionFile: join(
            sessionDir,
            `${event.timestamp.replace(/[:.]/g, "-")}_${event.id}.jsonl`,
          ),
        };
        childResult.sessionId = event.id;
        recordSession("start", { startedAtMs });
      }

      if (event.type === "message_end" && event.message) {
        const message = event.message as Message;
        childResult.messages.push(message);
        if (message.role === "assistant") {
          if (!wasStalled) {
            if (message.stopReason) childResult.stopReason = message.stopReason;
            if (message.errorMessage) childResult.errorMessage = message.errorMessage;
          }
        }
        throttledEmit.call();
      }
      if (event.type === "tool_execution_start") {
        activeToolExecutions += 1;
        if (typeof event.toolName === "string") {
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
          const toolArgs = isRecord(event.args) ? event.args : {};
          childResult.actions.push({
            toolCallId,
            name: event.toolName,
            args: toolArgs,
            startedAt: Date.now(),
          });
        }
        throttledEmit.call();
      }
      if (event.type === "tool_execution_update") throttledEmit.call();
      if (event.type === "tool_execution_end") {
        activeToolExecutions = Math.max(0, activeToolExecutions - 1);
        const action = childResult.actions.find(
          (candidate) =>
            candidate.toolCallId !== undefined && candidate.toolCallId === event.toolCallId,
        );
        if (action) {
          action.endedAt = Date.now();
          const result = isRecord(event.result) ? event.result : undefined;
          action.result = result;
          action.isError = isToolExecutionError(event, result);
        }
        throttledEmit.call();
      }
      if (event.type === "tool_result_end" && event.message) {
        childResult.messages.push(event.message as Message);
        throttledEmit.call();
      }
      // SPEC「停止」の無進捗タイムアウト: 子から意味のある stdout イベントを受け取る
      // たびに計測をやり直す。tool 実行中はツール側の時間管理に任せるため計測しない。
      if (!settled) {
        clearStallTimer();
        if (activeToolExecutions === 0) armStallTimer();
      }
    };

    // A grandchild holding stdout's fd would otherwise prevent close indefinitely.
    // Like pi's waitForChildProcess, settle after stdio is quiet for 0.1 seconds after exit.
    const finalize = (code: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (buffer.trim()) processLine(buffer);
      if (code === null && !wasAborted && !wasStalled) {
        childResult.stopReason = "killed";
        childResult.errorMessage = "Child process was killed by a signal";
      }
      resolve(code ?? 1);
    };

    const armIdleTimer = () => {
      clearIdleTimer();
      idleTimer = __abortTimer.set(() => {
        idleTimer = undefined;
        if (processExitCode !== undefined) finalize(processExitCode);
      }, EXIT_STDIO_GRACE_MS);
    };

    const terminateChild = () => {
      if (settled || processExitCode !== undefined) return;
      if (process.platform === "win32" && processHandle.pid !== undefined) {
        windowsTermination ??= stopWindowsProcessTree(processHandle.pid).then((failure) => {
          if (
            failure !== undefined &&
            !settled &&
            processExitCode === undefined &&
            !processHandle.kill("SIGKILL")
          ) {
            finalize(1);
          }
          return failure;
        });
        return;
      }
      processHandle.kill("SIGTERM");
      if (abortTimer === undefined) {
        abortTimer = __abortTimer.set(() => {
          abortTimer = undefined;
          if (!settled) processHandle.kill("SIGKILL");
        }, 5000);
      }
    };

    const killChild = () => {
      if (wasAborted) return;
      wasAborted = true;
      terminateChild();
    };

    processHandle.stdout?.on("data", (data) => {
      buffer += data.toString();
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) processLine(line);
      if (processExitCode !== undefined && !settled) armIdleTimer();
    });
    processHandle.stderr?.on("data", (data) => {
      childResult.stderr += data.toString();
      if (processExitCode !== undefined && !settled) armIdleTimer();
    });
    processHandle.on("exit", (code) => {
      processExitCode = code;
      if (!settled) armIdleTimer();
    });
    processHandle.on("close", (code) => {
      finalize(code);
    });
    processHandle.on("error", (error) => {
      childResult.errorMessage = error.message;
      finalize(1);
    });

    // 起動〜最初のイベントの間も無進捗計測対象にする。
    armStallTimer();

    if (signal?.aborted) killChild();
    else signal?.addEventListener("abort", killChild, { once: true });
  }).catch((error: unknown) => {
    childResult.errorMessage = error instanceof Error ? error.message : String(error);
    return 1;
  });

  const windowsFailure = windowsTermination ? await windowsTermination : undefined;
  endedAtMs = Date.now();
  childResult.exitCode = exitCode;
  childResult.pending = false;
  if (wasAborted) {
    childResult.stopReason = "aborted";
    childResult.errorMessage = "Subagent was aborted";
  }
  if (windowsFailure !== undefined) {
    childResult.errorMessage = [
      childResult.errorMessage,
      `Could not confirm that the Windows subagent process tree stopped: ${windowsFailure}`,
    ]
      .filter(Boolean)
      .join(". ");
  }
  recordSession("end", {
    endedAtMs,
    exitCode: childResult.exitCode,
    ...(childResult.stopReason ? { stopReason: childResult.stopReason } : {}),
    ...(childResult.errorMessage ? { errorMessage: childResult.errorMessage } : {}),
    sessionFileExists: childSession !== undefined && existsSync(childSession.sessionFile),
  });
  throttledEmit.flush();
  return {
    result: childResult,
    sessionFile: childSession?.sessionFile,
    startedAtMs,
    endedAtMs,
  };
}

function listChatModelIds(ctx: ExtensionContext): (provider: string) => readonly string[] {
  return (provider) => ctx.modelRegistry.getModelsOfType("chat", provider).map((model) => model.id);
}

export default function agentsExtension(
  pi: ExtensionAPI,
  injectedConfig: ConfigLoadResult = loadAgentConfig(),
  executeUsage: typeof runUsage = runUsage,
): void {
  if (injectedConfig.config === undefined)
    throw new Error(`agents.yaml: ${injectedConfig.error ?? "configuration is invalid"}`);
  const config = injectedConfig.config;
  const providerSlots = installProviderSlots(
    () => config.providerConcurrencyLimits,
    () => providerSlotStoreScope(agentConfigPath()),
  );
  let currentAgent = config.default;
  let currentMode = config.defaultMode;
  const inheritedMode = process.env.PI_AGENT_MODE;
  registerAgentTool(pi, () => currentMode);

  pi.registerFlag("agent", { type: "string", description: "Agent for a child session." });
  pi.registerFlag("class", { type: "string", description: "Initial class for the session." });
  pi.registerFlag("max", { type: "boolean", description: "Use max agent mode." });

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: "設定済みのエージェントを使い、独立した pi の子プロセスを起動する。",
    parameters: Type.Object({
      task: Type.String({ description: "子プロセスに委譲するタスク" }),
      agent: Type.String({ description: "設定済みの子エージェント名" }),
      session: Type.Optional(
        Type.String({
          description:
            "引き継ぐ子セッションの ID またはセッションファイルの絶対パス。省略時は新しい子セッションを開始する。",
        }),
      ),
      fork: Type.Optional(
        Type.Boolean({
          description:
            "指定したセッションを再開せず、新しい子セッションにフォークする。`session` の指定が必要。",
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const agentMode = currentMode;
      if (!params.task)
        return {
          content: [textPart("Invalid parameters. Provide a task.")],
          details: { results: [] },
        };
      if (!config.agents[params.agent]) {
        return {
          content: [textPart(`Cannot delegate: agent ${params.agent} is not defined.`)],
          details: { results: [] },
          isError: true,
        };
      }
      if (!canDelegate(currentAgent, params.agent, config)) {
        return {
          content: [
            textPart(
              `Permission denied: agent ${currentAgent} cannot delegate to ${params.agent}.`,
            ),
          ],
          details: { results: [] },
          isError: true,
        };
      }
      if (params.fork && !params.session) {
        return {
          content: [textPart("Invalid parameters. fork requires a session.")],
          details: { results: [] },
          isError: true,
        };
      }
      const sessionDir = subagentSessionDir(ctx);
      let session: ChildSessionStart | undefined;
      if (params.session) {
        const resolved = resolveChildSession(params.session, sessionDir);
        if ("error" in resolved) {
          return {
            content: [textPart(`Cannot delegate: ${resolved.error}`)],
            details: { results: [] },
            isError: true,
          };
        }
        session = { path: resolved.path, fork: params.fork === true };
      }

      if (!tryAcquireChildSlot()) {
        onUpdate?.({
          content: [textPart("(waiting for a free subagent slot...)")],
          details: { results: [] },
        });
        if (!(await waitChildSlot(signal))) {
          return {
            content: [textPart("Subagent was aborted while waiting for a free slot.")],
            details: { results: [] },
            isError: true,
          };
        }
      }
      let execution: ChildRunExecution;
      try {
        execution = await runChild(
          ctx.cwd,
          params.task,
          params.agent,
          agentMode,
          sessionDir,
          session,
          signal,
          onUpdate,
          {
            invocationId: toolCallId,
            appendEntry: pi.appendEntry.bind(pi),
            events: pi.events,
            parentIpc: parentIpcChannel(),
          },
        );
      } finally {
        releaseChildSlot();
      }
      const { result } = execution;
      const sessionReference = createSessionReference(
        execution,
        toolCallId,
        ctx.sessionManager.getBranch(),
      );
      const completedDetails = sessionReference
        ? { results: [completedChildResult(result, sessionReference)] }
        : undefined;
      if (isFailedResult(result)) {
        return {
          content: [
            textPart(
              withSessionLine(
                `Child ${result.stopReason || "failed"}: ${getResultOutput(result)}`,
                result,
              ),
            ),
          ],
          details: completedDetails,
          isError: true,
        };
      }
      return {
        content: [
          textPart(withSessionLine(getFinalOutput(result.messages ?? []) || "(no output)", result)),
        ],
        details: completedDetails,
      };
    },
  });

  // ── model routing state ─────────────────────────────────────────────
  let manual = false; // user picked a model manually -> suspend auto-routing
  let manualSelectionVersion = 0;
  let selectionSource: SelectionSource = "auto";
  let pendingModelSwitch: { targetKey: string; manualOverride?: Model<Api> } | undefined;
  let lastAutoSelection: { key: string; source: "class" | "final" } | undefined;
  let cooldowns = new Map<string, number>(); // modelKey -> expiry epoch ms
  // /class で切り替えた class。undefined は currentAgent の既定 class を使う（SPEC「class によるモデル選択」）。
  let currentClass: string | undefined;
  let routingChangeQueue: Promise<unknown> = Promise.resolve();
  interface StartupModelLookup {
    sessionId: string;
    controller: AbortController;
    published: boolean;
  }
  let startupModelLookup: StartupModelLookup | undefined;
  let quotaResponse: { key: string; retryAfterMs: number | null } | undefined;
  let quotaRequest: { key: string; selectionVersion: number } | undefined;
  let routingUsageDisabled = false;

  async function routeCandidates(
    candidates: readonly ModelCandidate[],
    ctx: ExtensionContext,
    signal?: AbortSignal,
    { recordUsageFailure = true } = {},
  ): Promise<readonly ModelCandidate[]> {
    let result: Awaited<ReturnType<typeof runUsage>> | undefined;
    if (!routingUsageDisabled) {
      try {
        result = await executeUsage(pi, signal, { cwd: ctx.cwd });
        if (result.exitCode === 127 && recordUsageFailure && !signal?.aborted)
          routingUsageDisabled = true;
      } catch (error) {
        if (
          recordUsageFailure &&
          !signal?.aborted &&
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          routingUsageDisabled = true;
        }
      }
    }
    const nowMs = Date.now();
    const usage =
      result?.exitCode === 0 || result?.exitCode === 1
        ? parseRoutingUsage(result.stdout, nowMs)
        : undefined;
    if (result?.exitCode === 0 && usage === null && recordUsageFailure && !signal?.aborted) {
      routingUsageDisabled = true;
    }
    const eligible = usage
      ? candidates.filter(({ provider }) => !usage.shortExhaustedProviders.has(provider))
      : candidates;
    return scoreCandidates(
      eligible,
      usage?.urgencies ?? new Map(),
      config.settings ?? {},
      new Date(nowMs),
      (message) => {
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else process.stderr.write(`${message}\n`);
      },
    );
  }

  async function switchTo(model: Model<Api>, ctx: ExtensionContext): Promise<boolean | null> {
    const change: NonNullable<typeof pendingModelSwitch> = { targetKey: modelKey(model) };
    pendingModelSwitch = change;
    try {
      try {
        const applied = await pi.setModel(model);
        return change.manualOverride ? null : applied;
      } finally {
        while (change.manualOverride && ctx.model && modelKey(ctx.model) === change.targetKey) {
          const selected = change.manualOverride;
          change.manualOverride = undefined;
          const selectedKey = modelKey(selected);
          if (selectedKey === change.targetKey) break;
          change.targetKey = selectedKey;
          await pi.setModel(selected);
        }
      }
    } finally {
      if (pendingModelSwitch === change) pendingModelSwitch = undefined;
    }
  }

  function effectiveClass(agent: Agent): string | undefined {
    return currentClass ?? config.agents[agent]?.class;
  }

  registerSessionTitle(pi, resolveClassModels);

  function resolveClassCandidates(className: string, ctx: ExtensionContext): ModelCandidate[] {
    return resolveCandidates(config.modes[currentMode]![className] ?? [], listChatModelIds(ctx));
  }

  function scoreResolvedCandidates(
    candidates: readonly ModelCandidate[],
    ctx: ExtensionContext,
    signal?: AbortSignal,
    usageOptions?: { recordUsageFailure?: boolean },
  ): Promise<Model<Api>[]> {
    return pickCandidates(
      candidates,
      cooldowns,
      (provider, id) => ctx.modelRegistry.find(provider, id),
      Date.now(),
      (survivors) => routeCandidates(survivors, ctx, signal, usageOptions),
    );
  }

  async function resolveClassModels(
    className: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<Model<Api>[]> {
    return scoreResolvedCandidates(resolveClassCandidates(className, ctx), ctx, signal);
  }

  interface ModelApplyOptions {
    signal?: AbortSignal;
    notifySwitch?: boolean;
    isCurrent?: () => boolean;
    onApplyError?: (error: unknown) => void;
  }

  async function applyModels(
    models: readonly Model<Api>[],
    ctx: ExtensionContext,
    options: ModelApplyOptions,
  ): Promise<string | null> {
    const { signal, notifySwitch = true, isCurrent, onApplyError } = options;
    for (const model of models) {
      if (signal?.aborted || isCurrent?.() === false) return null;
      if (ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id) {
        return modelKey(model);
      }
      let applied: boolean | null;
      try {
        applied = await switchTo(model, ctx);
      } catch (error) {
        onApplyError?.(error);
        if (ctx.hasUI) ctx.ui.notify(`Could not apply model ${modelKey(model)}.`, "warning");
        continue;
      }
      if (applied === null) return null;
      if (applied) {
        if (notifySwitch && ctx.hasUI)
          ctx.ui.notify(`agent model → ${model.provider}/${model.id}`, "info");
        return modelKey(model);
      }
    }
    return null;
  }

  interface ClassModelOptions extends ModelApplyOptions {
    freeSlotFirst?: boolean;
    preferredModelKey?: string;
  }

  async function applyClassModel(
    agent: Agent,
    ctx: ExtensionContext,
    options: ClassModelOptions = {},
  ): Promise<string | null> {
    const { freeSlotFirst = false, preferredModelKey, ...applyOptions } = options;
    const className = effectiveClass(agent);
    if (!className) return null;
    const scored = await resolveClassModels(className, ctx, applyOptions.signal);
    const preferred = scored.find((model) => modelKey(model) === preferredModelKey);
    if (preferred) {
      const applied = await applyModels([preferred], ctx, applyOptions);
      if (applied) return applied;
    }
    const remaining = preferred
      ? scored.filter((model) => modelKey(model) !== preferredModelKey)
      : scored;
    const models = freeSlotFirst
      ? await providersWithFreeSlotFirst(remaining, config.providerConcurrencyLimits)
      : remaining;
    return applyModels(models, ctx, applyOptions);
  }

  function findFinalFallbackModel(ctx: ExtensionContext): Model<Api> | undefined {
    const [resolved] = resolveCandidates([config.fallbackModel], listChatModelIds(ctx));
    return resolved && ctx.modelRegistry.find(resolved.provider, resolved.model);
  }

  type ConversationModelResult =
    | { kind: "applied"; key: string }
    | { kind: "unavailable"; reason: string }
    | { kind: "interrupted" };

  async function applyConversationModel(
    ctx: ExtensionContext,
    options: ClassModelOptions & { propagateApplyError?: boolean } = {},
  ): Promise<ConversationModelResult> {
    const { propagateApplyError, ...applyOptions } = options;
    let firstApplyFailure: { error: unknown } | undefined;
    function unavailable(reason: string): ConversationModelResult {
      if (propagateApplyError && firstApplyFailure) throw firstApplyFailure.error;
      return { kind: "unavailable", reason };
    }
    const selectionVersion = manualSelectionVersion;
    const isCurrent = () =>
      !applyOptions.signal?.aborted &&
      manualSelectionVersion === selectionVersion &&
      applyOptions.isCurrent?.() !== false;
    const normal = await applyClassModel(currentAgent, ctx, {
      ...applyOptions,
      isCurrent,
      onApplyError: (error) => {
        firstApplyFailure ??= { error };
      },
    });
    if (!isCurrent()) return { kind: "interrupted" };
    if (normal) {
      lastAutoSelection = { key: normal, source: "class" };
      return { kind: "applied", key: normal };
    }

    const model = findFinalFallbackModel(ctx);
    if (!model) {
      const { provider, model: id } = config.fallbackModel;
      return unavailable(`final fallback ${modelKey({ provider, id })} is not registered`);
    }
    const key = modelKey(model);
    const previousKey = ctx.model && modelKey(ctx.model);
    let applied: boolean | null;
    try {
      if (key === previousKey) {
        const available = await ctx.modelRegistry.getAvailableOfType("chat", model.provider, {
          signal: options.signal,
        });
        applied = available.some(({ id }) => id === model.id);
      } else {
        applied = await switchTo(model, ctx);
      }
    } catch {
      applied = false;
    }
    if (applied === null || !isCurrent()) return { kind: "interrupted" };
    if (!applied) {
      return unavailable(
        `could not apply final fallback ${key} (check authentication and model configuration)`,
      );
    }
    lastAutoSelection = { key, source: "final" };
    if (key !== previousKey && options.notifySwitch !== false && ctx.hasUI) {
      ctx.ui.notify(`agent model → ${key}`, "info");
    }
    return { kind: "applied", key };
  }

  onFinalFallbackPrompt(pi.events, (ctx) => {
    if (manual || !ctx.model) return false;
    const key = modelKey(ctx.model);
    if (lastAutoSelection?.key === key) return lastAutoSelection.source === "final";
    const fallback = findFinalFallbackModel(ctx);
    return fallback !== undefined && modelKey(fallback) === key;
  });

  function notifyNoModel(ctx: ExtensionContext, level: "warning" | "error", reason: string): void {
    const className = effectiveClass(currentAgent) ?? "unknown";
    const message = `no available model for agent ${currentAgent}: class ${className}; ${reason}`;
    if (ctx.hasUI) ctx.ui.notify(message, level);
    else if (level === "error") {
      process.stderr.write(`${message}\n`);
      process.exitCode = 1;
    }
  }

  function applyAgentTools(ctx: ExtensionContext, agent: Agent): void {
    const agentDefinition = config.agents[agent];
    if (!agentDefinition) return;
    // 親セッション自身の active agent も拡張間で共有する。
    process.env.PI_AGENT_NAME = agent;
    const excluded = new Set(
      agentDefinition.tools.filter((tool) => tool.startsWith("!")).map((tool) => tool.slice(1)),
    );
    const included = agentDefinition.tools.filter((tool) => tool !== "*" && !tool.startsWith("!"));
    const activeTools = agentDefinition.tools.includes("*")
      ? pi
          .getAllTools()
          .filter((tool) => {
            const isBuiltinToolSearch =
              tool.name === "tool_search" && tool.sourceInfo.source === "builtin";
            return (
              !isBuiltinToolSearch ||
              included.includes(tool.name) ||
              pi.getActiveTools().includes(tool.name)
            );
          })
          .map((tool) => tool.name)
          .filter((tool) => !excluded.has(tool))
      : [...new Set([...included, "subagent"])].filter((tool) => !excluded.has(tool));
    pi.setActiveTools(activeTools);
    publishAgentStatus(ctx);
  }

  function publishAgentStatus(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    const modeSuffix = currentMode === config.defaultMode ? "" : ` (${currentMode})`;
    const agent = `🤖 agent: ${currentAgent}${modeSuffix}`;
    const className = effectiveClass(currentAgent);
    const status = className ? `${agent} | 💎 class: ${className} (${selectionSource})` : agent;
    pi.events.emit(AGENT_STATUS_EVENT, {
      sessionId: ctx.sessionManager.getSessionId(),
      text: status,
    } satisfies AgentStatusUpdate);
  }

  // ── session lifecycle ───────────────────────────────────────────────

  // SPEC「class によるモデル選択」: 初期 class は --class フラグで決める。未定義の値は
  // warning で通知し、agent の既定 class を使う。
  function resolveInitialClass(ctx: ExtensionContext): string | undefined {
    const requested = pi.getFlag("class") as string | undefined;
    if (!requested) return undefined;
    if (Object.hasOwn(config.modes[currentMode]!, requested)) return requested;
    if (ctx.hasUI) ctx.ui.notify(`unknown class flag: ${requested}`, "warning");
    return undefined;
  }

  function resolveInitialMode(ctx: ExtensionContext): string {
    if (pi.getFlag("max") === true) {
      if (Object.hasOwn(config.modes, "max")) return "max";
      if (ctx.hasUI) ctx.ui.notify("unknown mode flag: max", "warning");
    }
    return inheritedMode !== undefined && Object.hasOwn(config.modes, inheritedMode)
      ? inheritedMode
      : config.defaultMode;
  }

  async function resolveStartupModel(
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<Model<Api> | undefined> {
    if (signal.aborted) return;
    const className = effectiveClass(currentAgent);
    const scored = className
      ? await scoreResolvedCandidates(resolveClassCandidates(className, ctx), ctx, signal, {
          recordUsageFailure: false,
        })
      : [];
    if (signal.aborted) return;
    const candidates = await providersWithFreeSlotFirst(scored, config.providerConcurrencyLimits);
    const authenticatedIdsByProvider = new Map<string, Set<string>>();

    async function hasAuthentication({ provider, id }: Model<Api>): Promise<boolean> {
      if (signal.aborted) return false;
      let authenticatedIds = authenticatedIdsByProvider.get(provider);
      if (authenticatedIds === undefined) {
        try {
          const available = await ctx.modelRegistry.getAvailableOfType("chat", provider, {
            signal,
          });
          authenticatedIds = new Set(available.map(({ id }) => id));
        } catch {
          authenticatedIds = new Set();
        }
        authenticatedIdsByProvider.set(provider, authenticatedIds);
      }
      return !signal.aborted && authenticatedIds.has(id);
    }

    for (const candidate of candidates) {
      if (signal.aborted) return;
      if (await hasAuthentication(candidate)) return candidate;
    }
    if (signal.aborted) return;
    const fallback = findFinalFallbackModel(ctx);
    if (fallback && (await hasAuthentication(fallback))) return fallback;
  }

  function emitStartupModel(update: StartupModelUpdate): void {
    pi.events.emit(STARTUP_MODEL_EVENT, update);
  }

  function startStartupModelLookup(ctx: ExtensionContext): void {
    const lookup = {
      sessionId: ctx.sessionManager.getSessionId(),
      controller: new AbortController(),
      published: false,
    };
    startupModelLookup = lookup;
    const sessionSignal = ctx.signal;
    const signal = sessionSignal
      ? AbortSignal.any([sessionSignal, lookup.controller.signal])
      : lookup.controller.signal;
    setImmediate(() => void publish());

    async function publish(): Promise<void> {
      const model = await resolveStartupModel(ctx, signal).catch(() => undefined);
      if (startupModelLookup !== lookup) return;
      if (!model || signal.aborted) {
        startupModelLookup = undefined;
        return;
      }
      lookup.published = true;
      emitStartupModel({
        sessionId: lookup.sessionId,
        model: { provider: model.provider, id: model.id },
      });
    }
  }

  function clearStartupModel(): void {
    const lookup = startupModelLookup;
    if (!lookup) return;
    startupModelLookup = undefined;
    lookup.controller.abort();
    if (lookup.published) emitStartupModel({ sessionId: lookup.sessionId });
  }

  pi.on("session_start", async (event, ctx) => {
    providerSlots.activate(ctx);
    lastAutoSelection = undefined;
    if (event.reason === "reload") {
      // 設定を読み込み直す。手動選択状態・実効 class・cooldown は維持し、モデルは変更しない。
      const saved = takeSavedRoutingState();
      if (saved) {
        currentAgent = config.agents[saved.agent]
          ? saved.agent
          : initialAgent(config, pi.getFlag("agent") as string | undefined);
        currentMode = Object.hasOwn(config.modes, saved.mode) ? saved.mode : config.defaultMode;
        manual = saved.manual;
        selectionSource = saved.selectionSource ?? (saved.manual ? "manual" : "auto");
        // 保存済み class が reload 後の設定に存在しない場合は既定 class へ戻す（agent の default 戻しと同じ扱い）。
        currentClass =
          saved.class !== undefined && Object.hasOwn(config.modes[currentMode]!, saved.class)
            ? saved.class
            : undefined;
        cooldowns = saved.cooldowns;
      }
      applyAgentTools(ctx, currentAgent);
      return;
    }

    manual = false;
    routingUsageDisabled = false;
    selectionSource = "auto";
    currentMode = resolveInitialMode(ctx);
    currentClass = resolveInitialClass(ctx);
    // /new は cooldown をすべて破棄する。セッション切替・分岐（resume/fork）は維持する。
    cooldowns =
      event.reason === "startup" || event.reason === "new"
        ? new Map()
        : (takeSavedRoutingState()?.cooldowns ?? new Map());
    currentAgent = initialAgent(config, pi.getFlag("agent") as string | undefined);
    applyAgentTools(ctx, currentAgent);
    const isWarmTuiStartup =
      event.reason === "startup" &&
      ctx.mode === "tui" &&
      process.env.PI_TMUX_STARTUP_MODE === "warm";
    if (isWarmTuiStartup) {
      startStartupModelLookup(ctx);
      return;
    }
    const applied = await applyConversationModel(ctx, { signal: ctx.signal, freeSlotFirst: true });
    if (applied.kind === "unavailable") notifyNoModel(ctx, "warning", applied.reason);
  });

  pi.on("session_shutdown", async () => {
    clearStartupModel();
    providerSlots.deactivate();
    saveRoutingState({
      agent: currentAgent,
      manual,
      selectionSource,
      mode: currentMode,
      class: currentClass,
      cooldowns,
    });
  });

  // ── pre-prompt model selection ──────────────────────────────────────

  function applyPromptModel(
    ctx: ExtensionContext,
    canSelect: () => boolean = () => true,
  ): Promise<ConversationModelResult> {
    clearStartupModel();
    const isCurrent = () => !manual && canSelect();
    return enqueueRoutingChange(async () => {
      if (!isCurrent()) return { kind: "interrupted" };
      return applyConversationModel(ctx, {
        signal: ctx.signal,
        isCurrent,
        freeSlotFirst: true,
        preferredModelKey: recentSessionModelKey(ctx.sessionManager),
      });
    });
  }

  pi.on("input", async (event, ctx) => {
    if (isRunInputBlocked(pi.events)) return;
    const submission = previewPromptSubmission(event, ctx);
    if (submission && (await submission) === "discard") return { action: "handled" };
    if (!manual && event.streamingBehavior === undefined && ctx.isIdle()) {
      const applied = await applyPromptModel(ctx, () => ctx.isIdle());
      if (applied.kind === "unavailable" && !manual && ctx.isIdle()) {
        notifyNoModel(ctx, "error", applied.reason);
        return { action: "handled" };
      }
      if (ctx.signal?.aborted) return { action: "handled" };
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    if (!manual && event.messageType === "custom" && event.message.customType === "agent-message") {
      const applied = await applyPromptModel(ctx).catch((): ConversationModelResult => {
        if (ctx.hasUI)
          ctx.ui.notify("Could not select a model for the incoming agent message.", "warning");
        return { kind: "interrupted" };
      });
      if (applied.kind === "unavailable") notifyNoModel(ctx, "warning", applied.reason);
    }
    const { systemPromptOptions } = event;
    providerSlots.ensure();
    const sections = getLatestPromptSections(systemPromptOptions);
    const instructions = buildAgentInstructions(currentAgent, config);
    if (!instructions) {
      delete sections.agent_instructions;
      return;
    }
    sections.agent_instructions = instructions;
    if (systemPromptOptions.forceSystemPrompt !== undefined)
      return { systemPrompt: `${systemPromptOptions.forceSystemPrompt}\n\n${instructions}` };
  });

  // ── manual selection tracking ───────────────────────────────────────

  // 手動選択はモデルを問わず受け入れる。class はデフォルトフォールバックの候補
  // 順序であり、モデル制限ではない。
  pi.on("model_select", async (event, ctx) => {
    const isOwnSwitch =
      event.source === "set" &&
      pendingModelSwitch !== undefined &&
      (!event.model || pendingModelSwitch.targetKey === modelKey(event.model));
    if (!isManualSelect(event.source, isOwnSwitch)) return;
    if (pendingModelSwitch) pendingModelSwitch.manualOverride = event.model;
    manualSelectionVersion += 1;
    manual = true;
    lastAutoSelection = undefined;
    selectionSource = "manual";
    clearStartupModel();
    publishAgentStatus(ctx);
  });

  // ── quota exhaustion fallback ───────────────────────────────────────

  function recordRateLimitEvent(data: Record<string, unknown>): void {
    try {
      pi.appendEntry("agents-rate-limit", data);
    } catch {
      return;
    }
  }

  async function fallbackAfterQuotaExhaustion(
    rateLimitedModelKey: string,
    cooldownMs: number,
    ctx: ExtensionContext,
    isCurrent: () => boolean,
  ): Promise<ConversationModelResult> {
    recordCooldown(cooldowns, rateLimitedModelKey, cooldownMs, Date.now());
    const observation = { source: "assistant_error", rateLimitedModelKey };
    recordRateLimitEvent({
      ...observation,
      event: "fallback_started",
      cooldownMs,
      cooldownUntil: cooldowns.get(rateLimitedModelKey),
    });

    try {
      const result = await applyConversationModel(ctx, {
        signal: ctx.signal,
        notifySwitch: false,
        isCurrent,
      });
      const switchedTo = "key" in result ? result.key : null;
      recordRateLimitEvent({
        ...observation,
        event: "fallback_finished",
        switchedTo,
        outcome: switchedTo ? "switched" : "unavailable",
      });
      return result;
    } catch (error) {
      recordRateLimitEvent({
        ...observation,
        event: "fallback_finished",
        switchedTo: null,
        outcome: "failed",
      });
      throw error;
    }
  }

  function classifyAssistantError(message: AssistantMessage): AssistantErrorClassification {
    if (isQuotaExhaustedError(message.errorMessage)) return "quota_exhausted";
    return isConcurrencyError(message.provider, message.errorMessage)
      ? "concurrency_limit"
      : "unknown";
  }

  pi.on("before_provider_request", (_event, ctx) => {
    quotaResponse = undefined;
    quotaRequest = ctx.model && {
      key: modelKey(ctx.model),
      selectionVersion: manualSelectionVersion,
    };
  });

  pi.on("after_provider_response", (event, ctx) => {
    quotaResponse = undefined;
    if (event.status !== 429) return;
    const observation = {
      event: "http_429",
      status: event.status,
      modelKey: ctx.model ? modelKey(ctx.model) : null,
    };
    if (!ctx.model) {
      recordRateLimitEvent({ ...observation, decision: "missing_model" });
      return;
    }
    recordRateLimitEvent({ ...observation, decision: "deferred" });
    if (quotaRequest?.key === observation.modelKey) {
      quotaResponse = {
        key: quotaRequest.key,
        retryAfterMs: parseRetryAfter(event.headers["retry-after"]),
      };
    }
  });

  pi.on("turn_end", async () => {
    quotaResponse = undefined;
    quotaRequest = undefined;
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant" || message.stopReason !== "error") return;

    const messageModelKey = modelKey({ provider: message.provider, id: message.model });
    const classification = classifyAssistantError(message);
    const observedResponse = quotaResponse?.key === messageModelKey ? quotaResponse : undefined;
    const observation = {
      event: "assistant_error",
      messageModelKey,
      classification,
      ...(observedResponse && { rateLimitedModelKey: observedResponse.key }),
    };
    if (classification !== "quota_exhausted") {
      recordRateLimitEvent({ ...observation, decision: "keep" });
      return;
    }

    recordRateLimitEvent({ ...observation, decision: "switch" });
    const cooldownMs = isZaiProvider(message.provider)
      ? DEFAULT_COOLDOWN_MS
      : (observedResponse?.retryAfterMs ?? DEFAULT_COOLDOWN_MS);
    const selectionVersion = quotaRequest?.selectionVersion ?? manualSelectionVersion;
    const isCurrent = () => selectionVersion === manualSelectionVersion;
    const result = await fallbackAfterQuotaExhaustion(messageModelKey, cooldownMs, ctx, isCurrent);
    if (
      result.kind === "applied" &&
      isCurrent() &&
      ctx.model &&
      modelKey(ctx.model) === result.key
    ) {
      if (ctx.hasUI) {
        ctx.ui.notify(`rate limited on ${messageModelKey}; switched to ${result.key}`, "warning");
      }
      const route: QuotaRoute = { failedMessage: message, modelKey: result.key, isCurrent };
      pi.events.emit(QUOTA_ROUTED_EVENT, route);
      return;
    }

    if (result.kind === "unavailable" && ctx.hasUI) {
      ctx.ui.notify(
        `rate limited on ${messageModelKey}; no fallback available: ${result.reason}\n${message.errorMessage ?? ""}\nResend your message to retry.`,
        "error",
      );
    }
  });

  // ── tool gating & agent commands ─────────────────────────────────────

  pi.on("tool_call", async (event) => {
    if (shouldBlockToolCall(currentAgent, event.toolName, config)) {
      return { block: true, reason: `agent ${currentAgent} cannot use ${event.toolName}` };
    }
  });

  // SPEC「モデルの適用タイミング」: 現在の実効 class の候補を適用し、全候補不成立なら
  // warning で通知してモデルを維持する。
  async function applyCurrentClass(ctx: ExtensionContext): Promise<void> {
    const applied = await applyConversationModel(ctx, {
      signal: ctx.signal,
      propagateApplyError: true,
    });
    if (applied.kind === "unavailable") notifyNoModel(ctx, "warning", applied.reason);
  }

  function classChangeBlock(
    request: ClassChangeOptions,
  ): "ignored" | "manual" | "unchanged" | undefined {
    const { class: className, context: ctx, preserveManualSelection, requiredAgent } = request;
    if (ctx.signal?.aborted) return "ignored";
    if (requiredAgent !== undefined && currentAgent !== requiredAgent) return "ignored";
    if (preserveManualSelection && manual) return "manual";
    if (className !== undefined && !Object.hasOwn(config.modes[currentMode]!, className))
      return "ignored";
    if (preserveManualSelection && effectiveClass(currentAgent) === className) return "unchanged";
  }

  async function handleClassChange(request: ClassChangeOptions): Promise<ClassChangeResult> {
    const { class: className, context: ctx } = request;
    const blocked = classChangeBlock(request);
    if (blocked === "manual") {
      if (ctx.hasUI) {
        ctx.ui.notify(
          `class change to ${className} ignored: manual model selection is active`,
          "warning",
        );
      }
      return "ignored";
    }
    if (blocked) return blocked;
    currentClass = className;
    manual = false;
    selectionSource = request.source ?? "agent";
    publishAgentStatus(ctx);
    await applyCurrentClass(ctx);
    return "applied";
  }

  async function applyMode(mode: string, ctx: ExtensionContext): Promise<void> {
    if (ctx.signal?.aborted) return;
    currentMode = mode;
    manual = false;
    selectionSource = "manual";
    publishAgentStatus(ctx);
    await applyCurrentClass(ctx);
    if (ctx.hasUI) ctx.ui.notify(`agent mode → ${currentMode}`, "info");
  }

  function enqueueRoutingChange<T>(change: () => Promise<T>): Promise<T> {
    const completion = routingChangeQueue.then(change);
    routingChangeQueue = completion.catch(() => {});
    return completion;
  }

  pi.events.on(CLASS_CHANGE_EVENT, (data) => {
    if (!isRecord(data) || typeof data.respond !== "function" || !isRecord(data.context)) return;
    if (data.class !== undefined && typeof data.class !== "string") return;
    const request = data as unknown as ClassChangeRequest;
    if (startupModelLookup && !classChangeBlock(request)) clearStartupModel();
    request.respond(enqueueRoutingChange(() => handleClassChange(request)));
  });

  for (const agent of Object.keys(config.agents)) {
    pi.registerCommand(`agent:${agent}`, {
      description: `Switch the session agent to ${agent}.`,
      handler: async (args, ctx) => {
        clearStartupModel();
        currentAgent = agent;
        applyAgentTools(ctx, currentAgent);
        await requestClassChange(pi.events, { class: undefined, context: ctx, source: "manual" });
        const followUpMessage = args.trim();
        if (followUpMessage) pi.sendUserMessage(followUpMessage);
      },
    });
  }

  for (const className of Object.keys(config.modes[config.defaultMode]!)) {
    pi.registerCommand(`class:${className}`, {
      description: `Switch the effective class to ${className}.`,
      handler: async (_args, ctx) => {
        await requestClassChange(pi.events, { class: className, context: ctx, source: "manual" });
      },
    });
  }

  for (const mode of Object.keys(config.modes)) {
    pi.registerCommand(`mode:${mode}`, {
      description: `Switch the effective agent mode to ${mode}.`,
      handler: async (_args, ctx) => {
        if (!ctx.signal?.aborted) clearStartupModel();
        await enqueueRoutingChange(() => applyMode(mode, ctx));
      },
    });
  }
}
