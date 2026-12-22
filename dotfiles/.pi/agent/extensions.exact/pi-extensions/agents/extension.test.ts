import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
  createEventBus,
  getAgentDir,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTask } from "node:timers/promises";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { beforeEach, describe, it, spyOn } from "bun:test";
import { stringify as stringifyYaml } from "yaml";
import { CombinedAutocompleteProvider, Container, Text } from "@earendil-works/pi-tui";
import { onBlockedRunInput, RUN_RESTART_MARKER } from "../run/restart.ts";
import { QUOTA_ROUTED_EVENT, type QuotaRoute } from "../run/routing.ts";
import agentsExtension, {
  __abortTimer,
  __resetRoutingState,
  __spawn,
  __updateTimers,
  createThrottledEmitter,
  agentConfigPath,
  type AgentConfig,
  buildAgentInstructions,
  canDelegate,
  childAgent,
  childInvocationArgs,
  getPiInvocation,
  resolveChildSession,
  initialAgent,
  isSameRuntimeInvocation,
  loadAgentConfig,
  parseAgentConfig,
  parseRoutingUsage,
  urgencyOfFact,
  shouldBlockToolCall,
} from "./extension";
import { SPINNER_FRAMES, spinnerFrame } from "../titlebar/extension.ts";
import { ERROR_OUTPUT_PREVIEW_LIMIT } from "../shared/tool-text.ts";
import { spinnerTimers as __spinnerTimers } from "../shared/spinner-timers.ts";
import { renderersOf } from "../chat-renderer/extension.ts";
import { CLASS_CHANGE_EVENT, requestClassChange } from "./class-change.ts";
import { AGENT_STATUS_EVENT, type AgentStatusUpdate } from "./agent-status.ts";
import { CHILD_LAUNCHED_EVENT, type ChildLaunch } from "./child-launch.ts";
import { parseStatLine } from "../resource-logging/linux-process.ts";
import { STARTUP_MODEL_EVENT, type StartupModelUpdate } from "./startup-model.ts";
import { compileScore } from "./score.ts";
import { runUsage, scoreCandidates } from "./usage.ts";
import { parseUsageJson } from "../provider-usage/extension.ts";
import type { ModelCandidate } from "./routing.ts";
import { __resetSlotState, __slotStore } from "./provider-slots.ts";
import type { ProviderSlotStore } from "./provider-concurrency.ts";
import resourceLoggingExtension, {
  __resetResourceLoggingState,
  isResourceLoggingActive,
} from "../resource-logging/extension.ts";
import { ResourceLogFile, ResourceSummaryLogFile } from "../resource-logging/log-file.ts";
import { SESSION_STATE_EVENT } from "../pi-mux-bridge/session-state-tmux.ts";

function runUsageThroughMockExec(pi: Pick<ExtensionAPI, "exec">, signal?: AbortSignal) {
  return runUsage(pi, signal, { platform: "win32" });
}

describe("Pi invocation", () => {
  const nodeInstallations = [
    [
      "win32",
      "C:\\Program Files\\nodejs\\node.exe",
      "D:\\npm prefix\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\cli.js",
    ],
    ["linux", "/usr/bin/node", "/usr/local/lib/node_modules/pi/dist/cli.js"],
    ["darwin", "/opt/homebrew/bin/node", "/opt/homebrew/lib/node_modules/pi/dist/cli.js"],
  ] as const;

  for (const [platform, node, cli] of nodeInstallations) {
    it(`starts the same Node and CLI as the parent on ${platform} without searching PATH`, () => {
      const args = ["two words", 'a"b', "", "C:\\path with space\\"];
      const checked: string[] = [];
      const invocation = getPiInvocation(
        args,
        { platform, execPath: node, argv: [node, cli, "--parent-only"], env: {} },
        (candidate) => {
          checked.push(candidate);
          return candidate === cli;
        },
      );

      assert.deepEqual(invocation, { command: node, args: [cli, ...args] });
      assert.deepEqual(checked, [cli]);
    });
  }

  it("reuses an existing script outside Node on non-Windows platforms", () => {
    const bun = "/usr/bin/bun";
    const cli = fileURLToPath(import.meta.url);
    const invocation = getPiInvocation(["--version"], {
      platform: "linux",
      execPath: bun,
      argv: [bun, cli],
      env: {},
    });
    assert.deepEqual(invocation, { command: bun, args: [cli, "--version"] });
  });

  it("runs the standalone executable instead of its Bun virtual script", () => {
    const executable = "/usr/local/bin/pi";
    const invocation = getPiInvocation(["--version"], {
      platform: "linux",
      execPath: executable,
      argv: [executable, "/$bunfs/root/pi"],
      env: {},
    });
    assert.deepEqual(invocation, { command: executable, args: ["--version"] });
  });

  it("uses pi on PATH when a non-Windows Node parent has no script", () => {
    const invocation = getPiInvocation(["--version"], {
      platform: "linux",
      execPath: "/usr/bin/node",
      argv: ["/usr/bin/node"],
      env: {},
    });
    assert.deepEqual(invocation, { command: "pi", args: ["--version"] });
  });

  it("uses pi on PATH when a non-Windows Node script path cannot be resolved", () => {
    const unreachableScript = join(fileURLToPath(import.meta.url), "cli.js");
    const invocation = getPiInvocation(["--version"], {
      platform: "linux",
      execPath: "/usr/bin/node",
      argv: ["/usr/bin/node", unreachableScript],
      env: {},
    });
    assert.deepEqual(invocation, { command: "pi", args: ["--version"] });
  });

  it("keeps the parent IPC to the one path that reuses the parent's own runtime and script", () => {
    const node = "/usr/bin/node";
    const cli = "/usr/local/lib/node_modules/pi/dist/cli.js";
    const runtime = { platform: "linux" as const, execPath: node, argv: [node, cli], env: {} };
    const invocations = {
      sameRuntime: getPiInvocation([], runtime, (candidate) => candidate === cli),
      standalone: getPiInvocation([], {
        platform: "linux",
        execPath: "/usr/local/bin/pi",
        argv: ["/usr/local/bin/pi", "/$bunfs/root/pi"],
        env: {},
      }),
      piOnPath: getPiInvocation([], { ...runtime, argv: [node] }),
      piExeOnPath: getPiInvocation(
        [],
        {
          platform: "win32",
          execPath: "C:\\nodejs\\node.exe",
          argv: ["C:\\nodejs\\node.exe", "C:\\npm\\cli.js"],
          env: { PATH: "C:\\bin" },
        },
        (candidate) => candidate === "C:\\bin\\pi.exe",
      ),
    };
    const usesIpc = Object.fromEntries(
      Object.entries(invocations).map(([name, invocation]) => [
        name,
        isSameRuntimeInvocation(invocation, runtime),
      ]),
    );

    assert.deepEqual(usesIpc, {
      sameRuntime: true,
      standalone: false,
      piOnPath: false,
      piExeOnPath: false,
    });
  });
});

describe("Windows Pi invocation fallback", () => {
  const runtime = { platform: "win32" as const, execPath: "C:\\parent\\pi.exe", argv: [] };

  it("does not resolve a root-relative Node script against the child working directory", () => {
    const node = "C:\\nodejs\\node.exe";
    const cli = "\\relative\\cli.js";
    const command = "C:\\bin\\pi.exe";
    const checked: string[] = [];
    const invocation = getPiInvocation(
      [],
      { ...runtime, execPath: node, argv: [node, cli], env: { PATH: "C:\\bin" } },
      (candidate) => {
        checked.push(candidate);
        return true;
      },
    );

    assert.deepEqual(invocation, { command, args: [] });
    assert.deepEqual(checked, [command]);
  });

  it("uses pi.exe if the parent Node script is not a file", () => {
    const node = "C:\\nodejs\\node.exe";
    const cli = "C:\\npm\\cli.js";
    const command = "C:\\bin\\pi.exe";
    const invocation = getPiInvocation(
      [],
      { ...runtime, execPath: node, argv: [node, cli], env: { PATH: "C:\\bin" } },
      (candidate) => candidate === command,
    );

    assert.deepEqual(invocation, { command, args: [] });
  });

  it("starts the first pi.exe on absolute PATH directories, not the parent or working directory", () => {
    const command = "D:\\npm prefix\\pi.exe";
    const env = { Path: ';.;relative;\\local;C:relative;C:\\before;"D:\\npm prefix";C:\\after' };
    const args = ["two words", 'a"b', "", "C:\\path with space\\"];
    const checked: string[] = [];

    const invocation = getPiInvocation(args, { ...runtime, env }, (candidate) => {
      checked.push(candidate);
      return candidate === command || candidate === "C:\\after\\pi.exe";
    });

    assert.deepEqual(invocation, { command, args });
    assert.deepEqual(checked, ["C:\\before\\pi.exe", command]);
  });

  it("reports a missing pi.exe without selecting npm shims", () => {
    const env = { PATH: "C:\\npm" };
    const npmShims = new Set(["C:\\npm\\pi.cmd", "C:\\npm\\pi.ps1"]);
    assert.throws(
      () => getPiInvocation([], { ...runtime, env }, (path) => npmShims.has(path)),
      /pi\.exe not found/,
    );
  });
});

function usageFixture(
  rows: Array<{
    provider: string;
    short?: number | null;
    long: number | null;
    remainingFraction: number | null;
  }>,
  nowMs = Date.now(),
): string {
  const longWindowMinutes = 10080;
  const windowMs = longWindowMinutes * 60_000;
  return JSON.stringify(
    rows.map(({ provider, short = null, long, remainingFraction }) => ({
      provider,
      short,
      shortResetsAt: null,
      long,
      longResetsAt:
        remainingFraction === null
          ? null
          : new Date(nowMs + remainingFraction * windowMs).toISOString(),
      longWindowMinutes,
    })),
  );
}

const unavailableFallbackModel = { provider: "fallback-test", model: "unavailable" };
const unavailableFallbackReference = `${unavailableFallbackModel.provider}/${unavailableFallbackModel.model}`;
const fallbackNotRegistered = `final fallback ${unavailableFallbackReference} is not registered`;

const config: AgentConfig = {
  default: "manager",
  defaultMode: "standard",
  fallbackModel: unavailableFallbackModel,
  modes: {
    standard: {
      middle: [
        { provider: "zai", model: "glm-5.2" },
        { provider: "commandcode", model: "gpt-5.6-luna" },
      ],
      low: [{ provider: "commandcode", model: "gpt-5.6-luna" }],
      reviewer: [{ provider: "zai", model: "glm-5.3-flash" }],
    },
  },
  agents: {
    manager: {
      class: "middle",
      tools: ["*", "!recontext"],
      subagents: ["worker", "reviewer"],
      systemPrompt: ["ファイル操作は禁止"],
    },
    worker: { class: "low", tools: ["bash"], subagents: ["chat"], systemPrompt: ["worker prompt"] },
    chat: {
      class: "low",
      tools: ["mcp__stealthweb__search", "mcp__stealthweb__fetch"],
      subagents: [],
      systemPrompt: ["チャット用"],
    },
    locked: { class: "low", tools: [], subagents: [], systemPrompt: [] },
    reviewer: {
      class: "reviewer",
      tools: ["*"],
      subagents: [],
      systemPrompt: ["review prompt"],
    },
  },
};

const modeConfig: AgentConfig = {
  ...config,
  modes: {
    standard: {
      ...config.modes.standard!,
      high: [{ provider: "standard", model: "high" }],
    },
    max: {
      high: [{ provider: "openai-codex", model: "astra" }],
      middle: [{ provider: "openai-codex", model: "astra" }],
      low: [{ provider: "openai-codex", model: "sol" }],
      reviewer: [{ provider: "max-reviewer", model: "image" }],
    },
    batch: {
      high: [{ provider: "batch", model: "high" }],
      middle: [{ provider: "batch", model: "middle" }],
      low: [{ provider: "batch", model: "low" }],
      reviewer: [{ provider: "batch", model: "image" }],
    },
  },
  agents: {
    ...config.agents,
    main: { ...config.agents.manager!, tools: ["*"], subagents: ["worker", "reviewer"] },
  },
};

type CapturedTool = {
  name: string;
  label: string;
  execute: (...args: any[]) => Promise<any>;
  renderCall?: (...args: any[]) => unknown;
  renderResult?: (...args: any[]) => unknown;
};
type Handler = (event: any, ctx: any) => Promise<any>;

class FakeChildStream extends EventEmitter {
  destroy(): void {}
}

class FakeChild extends EventEmitter {
  stdout = new FakeChildStream();
  stderr = new FakeChildStream();
  killed = false;
  killHistory: string[] = [];
  ignoreTerm = false;

  kill(signal = "SIGTERM"): boolean {
    this.killHistory.push(signal);
    if (signal === "SIGKILL" || !this.ignoreTerm) {
      this.killed = true;
      setImmediate(() => this.emit("close", 1));
    }
    return true;
  }
}

function parentSessionDir(): string {
  return join(getAgentDir(), "custom");
}

function succeedChild(child: FakeChild): void {
  child.stdout.emit(
    "data",
    Buffer.from(
      `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`,
    ),
  );
  child.emit("close", 0);
}

interface CaptureOptions {
  mode?: ExtensionContext["mode"];
  startupMode?: string;
  flags?: Record<string, string | boolean | undefined>;
  inheritedMode?: string;
  additionalTools?: Array<{ name: string; sourceInfo: { source: "builtin" | "local" } }>;
  initiallyActiveTools?: string[];
  findModel?: (
    provider: string,
    id: string,
  ) => { provider: string; id: string; input?: string[] } | undefined;
  models?: Array<{ provider: string; id: string }>;
  getAvailableModels?: (
    provider: string,
    signal?: AbortSignal,
  ) => Promise<Array<{ provider: string; id: string }>>;
  setModelSucceeds?: boolean | boolean[];
  beforeSetModel?: (model: { provider: string; id: string }) => Promise<void>;
  beforeAppendEntry?: (customType: string, data: Record<string, unknown>) => void;
  executeUsage?: typeof runUsage;
  hasConfiguredAuth?: (model: { provider: string; id: string }) => boolean;
  resolveAuth?: (model: {
    provider: string;
    id: string;
  }) => Promise<{ ok: true } | { ok: false; error: string }>;
  branch?: ReturnType<SessionManager["getBranch"]>;
  signal?: AbortSignal;
  usageExec?: ExtensionAPI["exec"];
  slotStore?: ProviderSlotStore;
}

function captureAgentsExtension(
  injectedConfig: { config?: AgentConfig; error?: string } = { config },
  options: CaptureOptions = {},
) {
  const handlers = new Map<string, Handler[]>();
  const commands = new Map<string, Handler>();
  const commandDefinitions = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const notifications: string[] = [];
  const notificationEvents: Array<{ message: string; level: string }> = [];
  const activeTools: string[][] = [];
  const selectedModels: unknown[] = [];
  const registeredFlags: string[] = [];
  const registeredFlagDefinitions = new Map<string, { type: string }>();
  const sentMessages: Array<{ content: string; options?: unknown }> = [];
  const spawnCalls: Array<{
    command: string;
    args: string[];
    cwd?: string;
    env?: Record<string, string | undefined>;
  }> = [];
  const appendedEntries: Array<{ customType: string; data: Record<string, unknown> }> = [];
  const children: FakeChild[] = [];
  let spawnResponder: (child: FakeChild) => void = () => {};
  let registeredTool: CapturedTool | undefined;
  const registeredTools: CapturedTool[] = [];
  const eventBusHandlers = new Map<string, Array<(data: unknown) => void>>();
  const classChangeRequests: unknown[] = [];
  const agentStatusUpdates: AgentStatusUpdate[] = [];
  const titleManager = SessionManager.inMemory("/parent");
  const titleModels: Array<{ provider: string; id: string }> = [];
  const statuses: Array<[key: string, text: string | undefined]> = [];
  const modelQueries: string[] = [];
  const builtinProviders = new Map<string, unknown>();
  const nativeProviders = new Map<string, unknown>();

  const originalSpawn = { ...__spawn };
  const originalSlotStoreOpen = __slotStore.open;
  if (options.slotStore) __slotStore.open = () => options.slotStore!;
  __resetSlotState();
  __spawn.resolvePiInvocation = (args) => ({ command: "node", args: ["fake-pi.js", ...args] });
  __spawn.current = ((
    command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string | undefined> },
  ) => {
    const child = new FakeChild();
    spawnCalls.push({ command, args, cwd: options.cwd, env: options.env });
    children.push(child);
    setImmediate(() => spawnResponder(child));
    return child;
  }) as unknown as typeof __spawn.current;

  const previousInheritedMode = process.env.PI_AGENT_MODE;
  if (options.inheritedMode === undefined) delete process.env.PI_AGENT_MODE;
  else process.env.PI_AGENT_MODE = options.inheritedMode;
  try {
    agentsExtension(
      {
        on(event: string, handler: Handler) {
          const eventHandlers = handlers.get(event) ?? [];
          eventHandlers.push(handler);
          handlers.set(event, eventHandlers);
        },
        registerCommand(name: string, definition: Parameters<ExtensionAPI["registerCommand"]>[1]) {
          commands.set(name, definition.handler);
          commandDefinitions.set(name, definition);
        },
        registerFlag(name: string, definition: { type: string }) {
          registeredFlags.push(name);
          registeredFlagDefinitions.set(name, definition);
        },
        registerTool(tool: CapturedTool) {
          registeredTools.push(tool);
          if (tool.name === "subagent") registeredTool = tool;
        },
        getFlag(name: string) {
          return options.flags?.[name];
        },
        exec:
          options.usageExec ??
          (async () => ({
            code: 127,
            stdout: "",
            stderr: "",
            killed: false,
            truncated: false,
          })),
        getAllTools() {
          return [
            { name: "read" },
            { name: "bash" },
            { name: "subagent" },
            ...(options.additionalTools ?? []),
          ];
        },
        getActiveTools() {
          return activeTools.at(-1) ?? options.initiallyActiveTools ?? [];
        },
        appendEntry(customType: string, data: Record<string, unknown>) {
          options.beforeAppendEntry?.(customType, data);
          appendedEntries.push({ customType, data });
          titleManager.appendCustomEntry(customType, data);
        },
        setSessionName(name: string) {
          titleManager.appendSessionInfo(name);
        },
        setActiveTools(tools: string[]) {
          activeTools.push(tools);
        },
        async setModel(model: { provider: string; id: string }) {
          const attemptIndex = selectedModels.length;
          selectedModels.push(model);
          await options.beforeSetModel?.(model);
          const applied = Array.isArray(options.setModelSucceeds)
            ? (options.setModelSucceeds[attemptIndex] ?? true)
            : (options.setModelSucceeds ?? true);
          if (!applied) return false;
          const previousModel = context.model;
          context.model = model;
          if (previousModel?.provider !== model.provider || previousModel.id !== model.id) {
            for (const handler of handlers.get("model_select") ?? []) {
              await handler({ type: "model_select", source: "set", model, previousModel }, context);
            }
          }
          return true;
        },
        sendUserMessage(content: string, messageOptions?: unknown) {
          sentMessages.push(
            messageOptions === undefined ? { content } : { content, options: messageOptions },
          );
        },
        events: {
          emit(channel: string, data: unknown) {
            if (channel === CLASS_CHANGE_EVENT) classChangeRequests.push(data);
            if (channel === AGENT_STATUS_EVENT) agentStatusUpdates.push(data as AgentStatusUpdate);
            for (const handler of eventBusHandlers.get(channel) ?? []) handler(data);
          },
          on(channel: string, handler: (data: unknown) => void) {
            const list = eventBusHandlers.get(channel) ?? [];
            eventBusHandlers.set(channel, [...list, handler]);
            return () => {
              eventBusHandlers.set(
                channel,
                (eventBusHandlers.get(channel) ?? []).filter(
                  (registered) => registered !== handler,
                ),
              );
            };
          },
        },
      } as never,
      injectedConfig,
      options.executeUsage ?? (async () => ({ exitCode: 127, stdout: "" })),
    );
  } finally {
    if (previousInheritedMode === undefined) delete process.env.PI_AGENT_MODE;
    else process.env.PI_AGENT_MODE = previousInheritedMode;
  }

  const ui = {
    notify(message: string, level: string) {
      notifications.push(message);
      notificationEvents.push({ message, level });
    },
    setStatus(key: string, text: string | undefined) {
      statuses.push([key, text]);
    },
  };
  const context = {
    cwd: "/parent",
    mode: options.mode ?? "tui",
    sessionManager: {
      getSessionDir: parentSessionDir,
      getBranch: () => options.branch ?? titleManager.getBranch(),
      getSessionId: () => titleManager.getSessionId(),
      getEntries: () => titleManager.getEntries(),
      getHeader: () => titleManager.getHeader(),
      getLeafId: () => titleManager.getLeafId(),
    },
    isIdle: () => true,
    signal: options.signal,
    hasUI: true,
    ui,
    model: undefined as { provider: string; id: string } | undefined,
    modelRegistry: {
      async complete(model: { provider: string; id: string }) {
        titleModels.push(model);
        return { stopReason: "stop", content: [{ type: "text", text: "Generated title" }] };
      },
      hasConfiguredAuth: options.hasConfiguredAuth ?? (() => true),
      getApiKeyAndHeaders: options.resolveAuth ?? (async () => ({ ok: true as const })),
      async getAvailableOfType(
        _type: string,
        provider: string,
        authOptions?: { signal?: AbortSignal },
      ) {
        if (options.getAvailableModels)
          return options.getAvailableModels(provider, authOptions?.signal);
        const current = context.model;
        return current?.provider === provider && (options.hasConfiguredAuth?.(current) ?? true)
          ? [current]
          : [];
      },
      find(provider: string, id: string) {
        if (provider === unavailableFallbackModel.provider && id === unavailableFallbackModel.model)
          return undefined;
        return options.findModel ? options.findModel(provider, id) : { provider, id };
      },
      getModelsOfType: (_type: string, provider?: string) => {
        modelQueries.push(provider ?? "");
        return (options.models ?? []).filter((model) => model.provider === provider);
      },
      getRegisteredNativeProvider: (id: string) => nativeProviders.get(id),
      getRegisteredProviderConfig: () => undefined,
      getProvider: (id: string) => builtinProviders.get(id),
      registerProvider(providerOrName: unknown, _config?: unknown) {
        if (typeof providerOrName === "string") nativeProviders.delete(providerOrName);
        else nativeProviders.set((providerOrName as { id: string }).id, providerOrName);
      },
    },
  };

  return {
    children,
    commands,
    commandDefinitions,
    context,
    notifications,
    notificationEvents,
    statuses,
    modelQueries,
    activeTools,
    selectedModels,
    registeredFlags,
    registeredFlagDefinitions,
    registeredTools,
    sentMessages,
    spawnCalls,
    appendedEntries,
    classChangeRequests,
    agentStatusUpdates,
    events: {
      emit(channel: string, data: unknown) {
        for (const handler of eventBusHandlers.get(channel) ?? []) handler(data);
      },
      on(channel: string, handler: (data: unknown) => void) {
        const list = eventBusHandlers.get(channel) ?? [];
        eventBusHandlers.set(channel, [...list, handler]);
        return () =>
          eventBusHandlers.set(
            channel,
            (eventBusHandlers.get(channel) ?? []).filter((entry) => entry !== handler),
          );
      },
    },
    async retitle() {
      if (!titleManager.getBranch().some((entry) => entry.type === "message"))
        titleManager.appendMessage({
          role: "user",
          content: "Title this conversation",
          timestamp: Date.now(),
        });
      const before = titleModels.length;
      await commands.get("retitle")!("", context as never);
      return titleModels[before];
    },
    restore() {
      Object.assign(__spawn, originalSpawn);
      __resetRoutingState();
      __resetSlotState();
      __slotStore.open = originalSlotStoreOpen;
    },
    registerBuiltinProvider(providerId: string, provider: unknown) {
      builtinProviders.set(providerId, provider);
    },
    registerNativeProvider(providerId: string, provider: unknown) {
      nativeProviders.set(providerId, provider);
    },
    respondToChild(responder: (child: FakeChild) => void) {
      spawnResponder = responder;
    },
    async sessionStart(reason?: string) {
      for (const handler of handlers.get("session_start") ?? []) {
        const previous = process.env.PI_TMUX_STARTUP_MODE;
        let completion: Promise<unknown>;
        try {
          if (options.startupMode === undefined) delete process.env.PI_TMUX_STARTUP_MODE;
          else process.env.PI_TMUX_STARTUP_MODE = options.startupMode;
          completion = handler({ reason }, context);
        } finally {
          if (previous === undefined) delete process.env.PI_TMUX_STARTUP_MODE;
          else process.env.PI_TMUX_STARTUP_MODE = previous;
        }
        await completion;
      }
    },
    setRoutingHistory(startedAtMs: number, branch: ReturnType<SessionManager["getBranch"]>) {
      options.branch = branch;
      context.sessionManager.getHeader = () => ({
        ...titleManager.getHeader()!,
        timestamp: new Date(startedAtMs).toISOString(),
      });
    },
    async sessionTree(branch: ReturnType<SessionManager["getBranch"]>) {
      const oldLeafId = options.branch?.at(-1)?.id ?? null;
      options.branch = branch;
      const event = { type: "session_tree", oldLeafId, newLeafId: branch.at(-1)?.id ?? null };
      for (const handler of handlers.get("session_tree") ?? []) await handler(event, context);
    },
    async sessionShutdown(reason = "quit") {
      for (const handler of handlers.get("session_shutdown") ?? [])
        await handler({ reason }, context);
    },
    async turnStart() {
      for (const handler of handlers.get("turn_start") ?? [])
        await handler({ type: "turn_start", turnIndex: 0, timestamp: 0 }, context);
    },
    async turnEnd() {
      const message = { role: "user", content: "done", timestamp: 0 };
      for (const handler of handlers.get("turn_end") ?? [])
        await handler({ type: "turn_end", turnIndex: 0, timestamp: 0, message }, context);
    },
    requestClassChange(className: string) {
      return requestClassChange(
        {
          emit(channel, data) {
            for (const handler of eventBusHandlers.get(channel) ?? []) handler(data);
          },
          on() {
            return () => {};
          },
        },
        {
          class: className,
          context: context as never,
          preserveManualSelection: true,
          requiredAgent: "main",
        },
      );
    },
    async runCommand(agent: string, args = "") {
      await commands.get(`agent:${agent}`)?.(args, context);
    },
    async runClassCommand(className: string) {
      await commands.get(`class:${className}`)!("", context);
    },
    async runModeCommand(modeName: string) {
      await commands.get(`mode:${modeName}`)!("", context);
    },
    async input(
      text: string,
      source = "interactive",
      images?: Array<{ type: "image"; data: string; mimeType: string }>,
    ) {
      const result = await this.preflightInput(text, source, images);
      if (result?.action !== "handled") {
        const message = { role: "user", content: text };
        await this.messageStart(message);
        await this.messageEnd(message);
      }
      return result;
    },
    async preflightInput(
      text: string,
      source: string,
      images?: Array<{ type: "image"; data: string; mimeType: string }>,
      streamingBehavior?: "steer" | "followUp",
    ) {
      let result: { action: string } | undefined;
      for (const handler of handlers.get("input") ?? []) {
        const handled = await handler({ text, source, images, streamingBehavior }, context);
        if (handled) result = handled;
      }
      return result ?? { action: "continue" };
    },
    async modelSelect(source: string, model?: { provider: string; id: string; input?: string[] }) {
      for (const handler of handlers.get("model_select") ?? [])
        await handler(
          model ? { source, model, previousModel: context.model } : { source },
          context,
        );
    },
    async providerRequest() {
      for (const handler of handlers.get("before_provider_request") ?? [])
        await handler({}, context);
    },
    async providerResponse(status: number, headers: Record<string, string> = {}) {
      for (const handler of handlers.get("after_provider_response") ?? [])
        await handler({ status, headers }, context);
    },
    async messageStart(message: unknown) {
      for (const handler of handlers.get("message_start") ?? [])
        await handler({ message }, context);
    },
    async messageEnd(message: unknown): Promise<any> {
      let result: any;
      for (const handler of handlers.get("message_end") ?? []) {
        const handled = await handler({ message }, context);
        if (handled !== undefined) result = handled;
      }
      return result;
    },
    agentStatus() {
      return agentStatusUpdates.at(-1)?.text;
    },
    async toolCall(toolName: string) {
      for (const handler of handlers.get("tool_call") ?? []) {
        const result = await handler({ toolName }, context);
        if (result) return result;
      }
      return undefined;
    },
    async beforeAgentStart(forceSystemPrompt?: string, customType?: string) {
      const systemPromptOptions = { sections: {} as Record<string, string>, forceSystemPrompt };
      const trigger =
        customType === undefined
          ? { messageType: "user", prompt: "hello" }
          : { messageType: "custom", message: { role: "custom", customType } };
      let result: { systemPrompt: string } | undefined;
      for (const handler of handlers.get("before_agent_start") ?? [])
        result = await handler({ ...trigger, systemPromptOptions }, context);
      return { sections: systemPromptOptions.sections, forced: result?.systemPrompt };
    },
    async executeSubagent(
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: (update: any) => void,
      toolCallId = "call",
    ) {
      return registeredTool?.execute(toolCallId, params, signal, onUpdate, context);
    },
    renderCall(...args: any[]) {
      return renderersOf("subagent")?.renderCall?.(...(args as [any, any, any]));
    },
    renderResult(...args: any[]) {
      return renderersOf("subagent")?.renderResult?.(...(args as [any, any, any, any]));
    },
  };
}
describe("warm TUI startup model selection", () => {
  const firstModel = { provider: "zai", id: "glm-5.2" };
  const secondModel = { provider: "commandcode", id: "gpt-5.6-luna" };
  const currentModel = { provider: "external", id: "current" };

  function captureStartup(options: CaptureOptions = {}, config = modeConfig) {
    const extension = captureAgentsExtension(
      { config },
      {
        startupMode: "warm",
        getAvailableModels: async () => [firstModel],
        ...options,
      },
    );
    extension.context.model = currentModel;
    const session = { sessionId: extension.context.sessionManager.getSessionId() };
    const updates: StartupModelUpdate[] = [];
    extension.events.on(STARTUP_MODEL_EVENT, (update) =>
      updates.push(update as StartupModelUpdate),
    );
    return { extension, session, updates };
  }

  function capturePausedAuthentication(options: CaptureOptions = {}) {
    const authStarted = Promise.withResolvers<AbortSignal | undefined>();
    const authentication = Promise.withResolvers<(typeof firstModel)[]>();
    const startup = captureStartup({
      ...options,
      getAvailableModels: (_provider, signal) => {
        authStarted.resolve(signal);
        return authentication.promise;
      },
    });
    return { ...startup, authStarted, authentication };
  }

  it("finishes startup before authentication completes and only publishes the model", async () => {
    const { extension, session, updates, authStarted, authentication } =
      capturePausedAuthentication();
    try {
      await extension.sessionStart("startup");
      await authStarted.promise;
      assert.deepEqual(updates, []);
      authentication.resolve([firstModel]);
      await nextTask();
      assert.deepEqual(updates, [{ ...session, model: firstModel }]);
      assert.deepEqual(extension.context.model, currentModel);
      assert.deepEqual(extension.selectedModels, []);
    } finally {
      authentication.resolve([]);
      await nextTask();
      extension.restore();
    }
  });

  it.each([
    { reason: "startup", startupMode: "cold", mode: "tui" },
    { reason: "startup", startupMode: "warm", mode: "rpc" },
    { reason: "new", startupMode: "warm", mode: "tui" },
    { reason: "resume", startupMode: "warm", mode: "tui" },
    { reason: "fork", startupMode: "warm", mode: "tui" },
  ] as const)("still applies a model during $reason ($mode, $startupMode)", async (options) => {
    const { extension, updates } = captureStartup(options);
    try {
      await extension.sessionStart(options.reason);
      assert.deepEqual(extension.selectedModels, [firstModel]);
      assert.deepEqual(updates, []);
    } finally {
      extension.restore();
    }
  });

  it.each(["lower", "fallback", "unauthenticated", "unregistered"] as const)(
    "publishes only eligible and authenticated models: %s",
    async (scenario) => {
      const fallback = { provider: "zai", id: "backup-2" };
      const fallbackModel =
        scenario === "unregistered"
          ? unavailableFallbackModel
          : { provider: fallback.provider, model: "backup-<LATEST>" };
      const queriedProviders: string[] = [];
      const { extension, session, updates } = captureStartup(
        {
          models: [{ provider: "zai", id: "backup-1" }, fallback],
          async getAvailableModels(provider) {
            queriedProviders.push(provider);
            if (scenario === "lower" && provider === secondModel.provider) return [secondModel];
            if (scenario === "fallback" && provider === fallback.provider) return [fallback];
            return [];
          },
        },
        { ...modeConfig, fallbackModel },
      );
      try {
        await extension.sessionStart("startup");
        await nextTask();
        const model =
          scenario === "lower" ? secondModel : scenario === "fallback" ? fallback : undefined;
        assert.deepEqual(updates, model ? [{ ...session, model }] : []);
        assert.deepEqual(queriedProviders, [firstModel.provider, secondModel.provider]);
        assert.deepEqual(extension.context.model, currentModel);
        assert.deepEqual(extension.selectedModels, []);
      } finally {
        extension.restore();
      }
    },
  );

  it.each(["prompt", "agent message"] as const)(
    "re-resolves the first %s after invalid startup usage without waiting for authentication",
    async (input) => {
      let usageCalls = 0;
      const { extension, updates, authStarted, authentication } = capturePausedAuthentication({
        async executeUsage() {
          usageCalls += 1;
          if (usageCalls === 1) return { exitCode: 0, stdout: "not JSON" };
          return {
            exitCode: 0,
            stdout: usageFixture([
              { provider: firstModel.provider, short: 0, long: null, remainingFraction: null },
            ]),
          };
        },
      });
      let sending: Promise<unknown> | undefined;
      try {
        await extension.sessionStart("startup");
        const startupSignal = await authStarted.promise;
        sending =
          input === "prompt"
            ? extension.input("first prompt")
            : extension.beforeAgentStart(undefined, "agent-message");
        await nextTask();
        assert.equal(startupSignal?.aborted, true);
        assert.equal(usageCalls, 2);
        assert.deepEqual(extension.selectedModels, [secondModel]);
        await sending;
        authentication.resolve([firstModel]);
        await nextTask();
        assert.deepEqual(updates, []);
      } finally {
        authentication.resolve([]);
        await sending;
        await nextTask();
        extension.restore();
      }
    },
  );

  it.each(["manual", "quit"] as const)(
    "discards late authentication after %s without waiting",
    async (action) => {
      const { extension, updates, authStarted, authentication } = capturePausedAuthentication();
      let invalidation: Promise<unknown> | undefined;
      try {
        await extension.sessionStart("startup");
        const signal = await authStarted.promise;
        invalidation =
          action === "manual"
            ? extension.modelSelect("cycle", currentModel)
            : extension.sessionShutdown("quit");
        const waiting = Symbol("waiting");
        assert.notEqual(await Promise.race([invalidation, nextTask(waiting)]), waiting);
        assert.equal(signal?.aborted, true);
        authentication.resolve([firstModel]);
        await nextTask();
        assert.deepEqual(updates, []);
        assert.deepEqual(extension.selectedModels, []);
      } finally {
        authentication.resolve([]);
        await invalidation;
        await nextTask();
        extension.restore();
      }
    },
  );

  it.each([
    "manual",
    "agent",
    "class",
    "mode",
    "prompt",
    "agent message",
    "new",
    "resume",
    "fork",
    "reload",
    "quit",
  ] as const)("clears the displayed model at the start of %s", async (action) => {
    const { extension, session, updates } = captureStartup();
    const invalidate = {
      manual: () => extension.modelSelect("cycle", currentModel),
      agent: () => extension.runCommand("worker"),
      class: () => extension.runClassCommand("reviewer"),
      mode: () => extension.runModeCommand("batch"),
      prompt: () => extension.input("first prompt"),
      "agent message": () => extension.beforeAgentStart(undefined, "agent-message"),
      new: () => extension.sessionShutdown("new"),
      resume: () => extension.sessionShutdown("resume"),
      fork: () => extension.sessionShutdown("fork"),
      reload: () => extension.sessionShutdown("reload"),
      quit: () => extension.sessionShutdown("quit"),
    };
    let invalidation: Promise<unknown> | undefined;
    try {
      await extension.sessionStart("startup");
      await nextTask();
      assert.deepEqual(updates, [{ ...session, model: firstModel }]);
      invalidation = invalidate[action]();
      await nextTask();
      assert.deepEqual(updates, [{ ...session, model: firstModel }, session]);
    } finally {
      await invalidation;
      extension.restore();
    }
  });
});

describe("best-effort rate-limit observations", () => {
  const scenarios = [
    { kind: "http_429", records: 1 },
    { kind: "missing_model", records: 1 },
    { kind: "quota_switch", records: 3 },
    { kind: "zai_concurrency", records: 1 },
    { kind: "unknown", records: 1 },
    { kind: "unavailable", records: 3 },
    { kind: "registry_throws", records: 3 },
    { kind: "aborted_before_switch", records: 3 },
    { kind: "aborted_during_switch", records: 3 },
  ] as const;
  type Scenario = (typeof scenarios)[number]["kind"];
  const registryFailure = new Error("original registry failure");
  const quotaMessage = {
    role: "assistant",
    stopReason: "error",
    provider: "zai",
    model: "glm-5.2",
    errorMessage: 'secret-token {"code":"1310","message":"Weekly/Monthly Limit Exhausted"}',
  };

  async function runScenario(kind: Scenario, throwAt = -1) {
    const attempts: Record<string, unknown>[] = [];
    let recordingEnabled = false;
    let failLookup = false;
    const controller = new AbortController();
    const extension = captureAgentsExtension(
      { config },
      {
        signal: controller.signal,
        findModel(provider, id) {
          if (failLookup) throw registryFailure;
          if (kind !== "unavailable" || provider !== "commandcode") return { provider, id };
        },
        beforeSetModel: async () => {
          if (recordingEnabled && kind === "aborted_during_switch") controller.abort();
        },
        setModelSucceeds: kind === "aborted_during_switch" ? [true, false] : true,
        beforeAppendEntry: (customType, data) => {
          if (!recordingEnabled || customType !== "agents-rate-limit") return;
          attempts.push(data);
          if (attempts.length - 1 === throwAt) throw new Error("private storage failure");
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      extension.appendedEntries.length = 0;
      const initialNotifications = extension.notifications.length;
      const initialSelections = extension.selectedModels.length;
      recordingEnabled = true;
      let result: unknown;
      switch (kind) {
        case "http_429":
          extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
          result = await extension.providerResponse(429, { "retry-after": "60" });
          break;
        case "missing_model":
          extension.context.model = undefined;
          result = await extension.providerResponse(429);
          break;
        case "zai_concurrency":
          result = await extension.messageEnd({
            ...quotaMessage,
            errorMessage: '{"error":{"code":"1302","message":"secret-token"}}',
          });
          break;
        case "unknown":
          result = await extension.messageEnd({
            ...quotaMessage,
            errorMessage: "service unavailable",
          });
          break;
        case "registry_throws":
          failLookup = true;
          await assert.rejects(
            extension.messageEnd(quotaMessage),
            (error) => error === registryFailure,
          );
          break;
        case "aborted_before_switch":
          controller.abort();
          result = await extension.messageEnd(quotaMessage);
          break;
        default:
          result = await extension.messageEnd(quotaMessage);
      }
      return {
        attempts,
        entries: [...extension.appendedEntries],
        behavior: {
          result,
          model: extension.context.model,
          selectedModels: extension.selectedModels.slice(initialSelections),
          notifications: extension.notifications.slice(initialNotifications),
          sentMessages: extension.sentMessages,
        },
      };
    } finally {
      extension.restore();
    }
  }

  for (const { kind, records } of scenarios) {
    for (let throwAt = 0; throwAt < records; throwAt++) {
      it(`preserves ${kind} behavior when recording site ${throwAt + 1} throws`, async () => {
        const baseline = await runScenario(kind);
        const failedRecording = await runScenario(kind, throwAt);
        assert.equal(baseline.attempts.length, records);
        assert.equal(failedRecording.attempts.length, records);
        assert.equal(failedRecording.entries.length, records - 1);
        assert.deepEqual(failedRecording.behavior, baseline.behavior);
        assert.equal(
          JSON.stringify(failedRecording.entries).includes("private storage failure"),
          false,
        );
      });
    }
  }
});

describe("rate-limit session observations", () => {
  const quotaMessage = {
    role: "assistant",
    stopReason: "error",
    provider: "zai",
    model: "glm-5.2",
    errorMessage: 'secret-token {"code":"1310","message":"Weekly/Monthly Limit Exhausted"}',
  };

  function rateLimitEntries(extension: ReturnType<typeof captureAgentsExtension>) {
    return extension.appendedEntries.filter((entry) => entry.customType === "agents-rate-limit");
  }

  it("records the HTTP status and the observed model without deciding or copying headers", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      extension.context.hasUI = false;
      const startupAttempts = extension.selectedModels.length;
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, {
        "retry-after": "120",
        authorization: "secret-token",
      });
      const entries = rateLimitEntries(extension);
      assert.deepEqual(
        entries.map((entry) => entry.data),
        [
          {
            event: "http_429",
            status: 429,
            modelKey: "commandcode/gpt-5.6-luna",
            decision: "deferred",
          },
        ],
      );
      assert.equal(JSON.stringify(entries).includes("secret-token"), false);
      assert.equal(extension.selectedModels.length, startupAttempts);
      assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("uses the failed request's Retry-After as the cooldown of its quota fallback", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, {
        "retry-after": "120",
        authorization: "secret-token",
      });
      const before = Date.now();
      await extension.messageEnd({
        ...quotaMessage,
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: "insufficient_quota",
      });
      const after = Date.now();
      const entries = rateLimitEntries(extension);
      assert.deepEqual(
        entries.map((entry) => entry.data.event),
        ["http_429", "assistant_error", "fallback_started", "fallback_finished"],
      );
      assert.deepEqual(entries[1]?.data, {
        event: "assistant_error",
        messageModelKey: "commandcode/gpt-5.6-luna",
        rateLimitedModelKey: "commandcode/gpt-5.6-luna",
        classification: "quota_exhausted",
        decision: "switch",
      });
      const started = entries[2]?.data;
      assert.ok(started);
      assert.equal(started.source, "assistant_error");
      assert.equal(started.rateLimitedModelKey, "commandcode/gpt-5.6-luna");
      assert.equal(started.cooldownMs, 120_000);
      assert.ok(Number(started.cooldownUntil) >= before + 120_000);
      assert.ok(Number(started.cooldownUntil) <= after + 120_000);
      assert.deepEqual(entries[3]?.data, {
        event: "fallback_finished",
        source: "assistant_error",
        rateLimitedModelKey: "commandcode/gpt-5.6-luna",
        switchedTo: "zai/glm-5.2",
        outcome: "switched",
      });
      assert.equal(JSON.stringify(entries).includes("secret-token"), false);
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("records the string classification without inventing an HTTP status", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      await extension.messageEnd(quotaMessage);
      const entries = rateLimitEntries(extension);
      assert.deepEqual(
        entries.map((entry) => entry.data.event),
        ["assistant_error", "fallback_started", "fallback_finished"],
      );
      assert.deepEqual(entries[0]?.data, {
        event: "assistant_error",
        messageModelKey: "zai/glm-5.2",
        classification: "quota_exhausted",
        decision: "switch",
      });
      assert.equal(entries[1]?.data.source, "assistant_error");
      assert.equal(entries[1]?.data.cooldownMs, 30 * 60_000);
      for (const { data } of entries) assert.equal("status" in data, false);
      assert.equal(JSON.stringify(entries).includes("secret-token"), false);
      assert.equal(JSON.stringify(entries).includes("Weekly/Monthly"), false);
    } finally {
      extension.restore();
    }
  });

  it("keeps the model for a Z.AI concurrency error after an HTTP 429", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      const startupAttempts = extension.selectedModels.length;
      extension.context.model = { provider: "zai", id: "glm-5.2" };
      await extension.providerRequest();
      await extension.providerResponse(429);
      const replacement = await extension.messageEnd({
        ...quotaMessage,
        errorMessage: '{"error":{"code":"1302","message":"secret-token"}}',
      });
      assert.equal(replacement, undefined);
      assert.deepEqual(
        rateLimitEntries(extension).map((entry) => entry.data),
        [
          { event: "http_429", status: 429, modelKey: "zai/glm-5.2", decision: "deferred" },
          {
            event: "assistant_error",
            messageModelKey: "zai/glm-5.2",
            rateLimitedModelKey: "zai/glm-5.2",
            classification: "concurrency_limit",
            decision: "keep",
          },
        ],
      );
      assert.equal(extension.selectedModels.length, startupAttempts);
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.2" });
    } finally {
      extension.restore();
    }
  });

  it("records an unknown final error and keeps the model", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      const replacement = await extension.messageEnd({
        ...quotaMessage,
        errorMessage: "private context overflow",
      });
      assert.equal(replacement, undefined);
      assert.deepEqual(
        rateLimitEntries(extension).map((entry) => entry.data),
        [
          {
            event: "assistant_error",
            messageModelKey: "zai/glm-5.2",
            classification: "unknown",
            decision: "keep",
          },
        ],
      );
    } finally {
      extension.restore();
    }
  });

  it("records a missing model for an HTTP 429 without storing a Retry-After", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      extension.context.model = undefined;
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "120" });
      assert.deepEqual(
        rateLimitEntries(extension).map((entry) => entry.data),
        [{ event: "http_429", status: 429, modelKey: null, decision: "missing_model" }],
      );
    } finally {
      extension.restore();
    }
  });

  it("records fallback unavailability without a retryable rewrite or a resend", async () => {
    const extension = captureAgentsExtension(
      { config },
      { findModel: (provider, id) => (provider === "commandcode" ? undefined : { provider, id }) },
    );
    try {
      await extension.sessionStart("startup");
      const originalMessage = Object.freeze({ ...quotaMessage });
      assert.equal(await extension.messageEnd(originalMessage), undefined);
      assert.deepEqual(extension.notificationEvents.at(-1), {
        message: `rate limited on zai/glm-5.2; no fallback available: ${fallbackNotRegistered}\n${originalMessage.errorMessage}\nResend your message to retry.`,
        level: "error",
      });
      assert.deepEqual(rateLimitEntries(extension).at(-1)?.data, {
        event: "fallback_finished",
        source: "assistant_error",
        rateLimitedModelKey: "zai/glm-5.2",
        switchedTo: null,
        outcome: "unavailable",
      });
      assert.deepEqual(extension.sentMessages, []);
    } finally {
      extension.restore();
    }
  });

  it.each([
    { nextApplies: true, selected: "next normal candidate" },
    { nextApplies: false, selected: "final fallback" },
  ])(
    "applies the $selected after a normal switch throws without exposing the exception",
    async ({ nextApplies }) => {
      const lastNormal = { provider: "normal-test", id: "backup" };
      const finalModel = { provider: "final-test", id: "backup" };
      const privateFailure = "private model application failure";
      const extension = captureAgentsExtension(
        {
          config: {
            ...config,
            fallbackModel: { provider: finalModel.provider, model: finalModel.id },
            modes: {
              standard: {
                ...config.modes.standard!,
                middle: [
                  ...config.modes.standard!.middle!,
                  { provider: lastNormal.provider, model: lastNormal.id },
                ],
              },
            },
          },
        },
        {
          async beforeSetModel(model) {
            if (
              model.provider === "commandcode" ||
              (!nextApplies && model.provider === lastNormal.provider)
            )
              throw new Error(privateFailure);
          },
        },
      );
      try {
        await extension.sessionStart("startup");
        const result = await extension.messageEnd(quotaMessage);
        const selectedModel = nextApplies ? lastNormal : finalModel;
        assert.deepEqual(extension.selectedModels, [
          { provider: "zai", id: "glm-5.2" },
          { provider: "commandcode", id: "gpt-5.6-luna" },
          lastNormal,
          ...(nextApplies ? [] : [finalModel]),
        ]);
        assert.deepEqual(extension.context.model, selectedModel);
        assert.deepEqual(
          rateLimitEntries(extension).find((entry) => entry.data.event === "fallback_finished")
            ?.data,
          {
            event: "fallback_finished",
            source: "assistant_error",
            rateLimitedModelKey: "zai/glm-5.2",
            switchedTo: `${selectedModel.provider}/${selectedModel.id}`,
            outcome: "switched",
          },
        );
        assert.equal(result, undefined);
        assert.deepEqual(extension.notificationEvents.at(-1), {
          message: `rate limited on zai/glm-5.2; switched to ${selectedModel.provider}/${selectedModel.id}`,
          level: "warning",
        });
        assert.deepEqual(extension.sentMessages, []);
        assert.ok(
          !JSON.stringify({
            entries: extension.appendedEntries,
            notifications: extension.notifications,
            result,
          }).includes(privateFailure),
        );
        assert.ok(!JSON.stringify(extension.appendedEntries).includes("secret-token"));
      } finally {
        extension.restore();
      }
    },
  );
});

describe("設定", () => {
  it("agent retry configuration retries five times without a delay", () => {
    const settingsPath = new URL("../../../settings.merge.json", import.meta.url);
    const settings = readFileSync(settingsPath, "utf8");

    assert.match(
      settings,
      /"maxRetries": 5,\s*"baseDelayMs": 0,\s*"provider": \{\s*"maxRetries": 0/m,
    );
  });

  it("YAML を class つき agent 設定として読み込む", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle:
        - model: zai/glm-5.2
      reviewer: [{model: zai/glm-5.3-flash}]
agents:
  manager:
    class: middle
    tools: [read]
    subagents: []
    systemPrompt: [hello]
  reviewer:
    class: reviewer
    tools: ["*"]
    subagents: []
    systemPrompt: []`);
    assert.equal(result.config?.default, "manager");
    assert.deepEqual(result.config?.modes.standard?.middle, [
      { provider: "zai", model: "glm-5.2" },
    ]);
    assert.equal(result.config?.agents.manager?.class, "middle");
    assert.deepEqual(result.config?.agents.manager?.tools, ["read"]);
  });

  it("YAML アンカーで共有した prompt 要素を配列として読み込む", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
      reviewer: [{model: zai/glm-5.3-flash}]
_common: &common shared
agents:
  manager:
    class: middle
    tools: []
    subagents: []
    systemPrompt: [*common]
  reviewer:
    class: reviewer
    tools: ["*"]
    subagents: []
    systemPrompt: []`);
    assert.deepEqual(result.config?.agents.manager?.systemPrompt, ["shared"]);
  });

  it("集約された config ディレクトリから agent 設定を読み込む", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "agents-config-test-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    try {
      const configPath = join(agentDir, "config", "agents.yaml");
      mkdirSync(join(agentDir, "config"));
      writeFileSync(
        configPath,
        `default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: []
      reviewer: []
agents:
  manager:
    class: middle
    tools: ["!recontext"]
    subagents: [reviewer]
    systemPrompt: []
  reviewer:
    class: reviewer
    tools: ["*"]
    subagents: []
    systemPrompt: []
`,
      );
      process.env.PI_CODING_AGENT_DIR = agentDir;
      assert.equal(agentConfigPath(agentDir), configPath);
      const result = loadAgentConfig();
      assert.equal(result.config?.default, "manager");
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("設定ファイルがない場合は読み込みエラーを返す", () => {
    const result = loadAgentConfig("/path/that/does/not/exist/agents-config.yaml");
    assert.match(result.error ?? "", /config file not found/);
  });

  it("設定ファイルを読み取れない場合は読み込みエラーを返す", () => {
    const result = loadAgentConfig("/");
    assert.ok(result.error);
  });

  it("YAML として不正な設定を拒否する", () => {
    const result = parseAgentConfig("agents: [");
    assert.ok(result.error);
  });

  it("default が文字列でない設定を拒否する", () => {
    const result = parseAgentConfig(`default: 123
agents: {}
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard: {}`);
    assert.match(result.error ?? "", /default and agents are required/);
  });

  it("agents がオブジェクトでない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
agents: []
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard: {}`);
    assert.match(result.error ?? "", /default and agents are required/);
  });

  it("class の候補要素がオブジェクトでない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [invalid]
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /candidate must be an object/);
  });

  it("agent 定義がオブジェクトでない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: []
agents:
  manager: invalid`);
    assert.match(result.error ?? "", /agent manager must be an object/);
  });

  it("tools の要素が文字列でない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: []
agents:
  manager: {class: middle, tools: [123], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /invalid tools/);
  });

  it("subagents の要素が文字列でない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: []
agents:
  manager: {class: middle, tools: [], subagents: [123], systemPrompt: []}`);
    assert.match(result.error ?? "", /invalid subagents/);
  });

  it("systemPrompt の要素が文字列でない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: []
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: [123]}`);
    assert.match(result.error ?? "", /invalid systemPrompt/);
  });

  it("複数の systemPrompt 要素を順序どおりに読み込み、agent 間で共有する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
      reviewer: [{model: zai/glm-5.3-flash}]
_common: &common shared
agents:
  manager:
    class: middle
    tools: []
    subagents: []
    systemPrompt: [*common, manager-only]
  worker:
    class: middle
    tools: []
    subagents: []
    systemPrompt: [*common, worker-only]
  reviewer:
    class: reviewer
    tools: ["*"]
    subagents: []
    systemPrompt: []`);
    assert.deepEqual(result.config?.agents.manager?.systemPrompt, ["shared", "manager-only"]);
    assert.deepEqual(result.config?.agents.worker?.systemPrompt, ["shared", "worker-only"]);
  });

  it("rejects a missing modes table", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /modes are required/);
  });

  it("class が配列でないものを拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: {provider: zai}
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /must be an array/);
  });

  it("/ のない model 持つ候補を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle:
        - model: glm-5.2
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /must be <provider>\/<model>/);
  });

  it("空の provider か model になる候補を拒否する", () => {
    for (const model of ["/glm-5.2", "zai/", "/"]) {
      const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: ${JSON.stringify(model)}}]
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
      assert.match(result.error ?? "", /must be <provider>\/<model>/, `model: ${model}`);
    }
  });

  it("未知キーを持つ候補を拒否する", () => {
    for (const key of ["provider", "adjust", "unknownKey"]) {
      const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2, ${key}: x}]
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
      assert.match(result.error ?? "", new RegExp(`candidate has an unknown key: ${key}`), key);
    }
  });

  it("agent の class がない設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
agents:
  manager: {tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /invalid class/);
  });

  it("未定義の class を参照する agent を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
agents:
  manager: {class: high, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /undefined class high/);
  });

  it("配列でない systemPrompt を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
agents:
  manager:
    class: middle
    tools: []
    subagents: []
    systemPrompt: hello`);
    assert.match(result.error ?? "", /invalid systemPrompt/);
  });

  it("未定義の default agent を拒否する", () => {
    const result = parseAgentConfig(`default: missing
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
agents: {}`);
    assert.match(result.error ?? "", /not defined/);
  });

  it("未定義の委譲先を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
agents:
  manager:
    class: middle
    tools: []
    subagents: [missing]
    systemPrompt: []`);
    assert.match(result.error ?? "", /undefined agent/);
  });

  it("廃止した profiles キーを agent 定義として受け入れない", () => {
    const result = parseAgentConfig(`default: main
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      high: []
profiles:
  main: {class: high, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /default and agents are required/);
  });

  it("accepts a configuration without a dedicated image role or class", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.equal(result.error, undefined);
    assert.deepEqual(Object.keys(result.config?.agents ?? {}), ["manager"]);
  });

  it("否定指定が ! 単体の設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
      reviewer: [{model: zai/glm-5.3-flash}]
agents:
  manager: {class: middle, tools: ["!"], subagents: [reviewer], systemPrompt: []}
  reviewer: {class: reviewer, tools: ["*"], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /bare "!" negation/);
  });

  it("同じツールを許可と否定の両方で指定する設定を拒否する", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
      reviewer: [{model: zai/glm-5.3-flash}]
agents:
  manager: {class: middle, tools: [read, "!read", "*"], subagents: [reviewer], systemPrompt: []}
  reviewer: {class: reviewer, tools: ["*"], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /both allows and negates tool read/);
  });

  describe("mandatory fallbackModel", () => {
    const document = {
      default: "manager",
      defaultMode: "standard",
      modes: { standard: { middle: [], reviewer: [] } },
      agents: {
        manager: { class: "middle", tools: [], subagents: [], systemPrompt: [] },
        reviewer: { class: "reviewer", tools: [], subagents: [], systemPrompt: [] },
      },
    };
    const expectedError = "fallbackModel is required and must be <provider>/<model>";

    it("rejects configuration without a fallback instead of supplying a default", () => {
      const result = parseAgentConfig(stringifyYaml(document));
      assert.deepEqual(result, { error: expectedError });
    });

    it.each([
      { name: "null", fallbackModel: null },
      { name: "number", fallbackModel: 1 },
      { name: "mapping", fallbackModel: unavailableFallbackModel },
      { name: "array", fallbackModel: [unavailableFallbackReference] },
      { name: "empty string", fallbackModel: "" },
      { name: "missing separator", fallbackModel: "model" },
      { name: "empty provider", fallbackModel: "/model" },
      { name: "empty model", fallbackModel: "provider/" },
      { name: "blank provider", fallbackModel: " /model" },
      { name: "blank model", fallbackModel: "provider/ " },
    ])("rejects $name as a fallback model reference", ({ fallbackModel }) => {
      const result = parseAgentConfig(stringifyYaml({ ...document, fallbackModel }));
      assert.deepEqual(result, { error: expectedError });
    });

    it("splits a fallback reference at its first slash without resolving it at load time", () => {
      const fallbackModel = "fallback-test/vendor/model-<LATEST>";
      const result = parseAgentConfig(stringifyYaml({ ...document, fallbackModel }));
      assert.equal(result.error, undefined);
      assert.deepEqual(result.config?.fallbackModel, {
        provider: "fallback-test",
        model: "vendor/model-<LATEST>",
      });
    });
  });

  describe("settings provider entries", () => {
    const document = {
      default: "manager",
      defaultMode: "standard",
      fallbackModel: unavailableFallbackReference,
      modes: { standard: { middle: [], reviewer: [] } },
      agents: {
        manager: { class: "middle", tools: [], subagents: [], systemPrompt: [] },
        reviewer: { class: "reviewer", tools: [], subagents: [], systemPrompt: [] },
      },
    };

    it("keeps all configured provider IDs and compiles scores independently of limits", () => {
      const limitOnly = parseAgentConfig(
        stringifyYaml({
          ...document,
          settings: { zai: { concurrencyLimit: 2 }, "openai-codex": { concurrencyLimit: 1 } },
        }),
      );
      assert.equal(limitOnly.error, undefined);
      assert.deepEqual(limitOnly.config?.providerConcurrencyLimits, { zai: 2, "openai-codex": 1 });
      assert.deepEqual(limitOnly.config?.settings, { zai: {}, "openai-codex": {} });

      const scoreOnly = parseAgentConfig(
        stringifyYaml({ ...document, settings: { deepseek: { score: "0.0" } } }),
      );
      assert.equal(scoreOnly.error, undefined);
      assert.equal(typeof scoreOnly.config?.settings?.deepseek?.score, "function");
      assert.equal(scoreOnly.config?.providerConcurrencyLimits, undefined);

      const both = parseAgentConfig(
        stringifyYaml({
          ...document,
          settings: { zai: { concurrencyLimit: 2, score: "urgency" } },
        }),
      );
      assert.equal(both.error, undefined);
      assert.deepEqual(both.config?.providerConcurrencyLimits, { zai: 2 });
      assert.equal(typeof both.config?.settings?.zai?.score, "function");

      const omitted = parseAgentConfig(stringifyYaml(document));
      assert.equal(omitted.error, undefined);
      assert.equal(omitted.config?.providerConcurrencyLimits, undefined);
      assert.equal(omitted.config?.settings, undefined);
    });

    it.each([
      {
        name: "non-object provider entry",
        value: { zai: [2] },
        error: /settings\.zai must be an object/,
      },
      {
        name: "blank provider ID",
        value: { "": { concurrencyLimit: 1 } },
        error: /blank provider ID/,
      },
      {
        name: "whitespace-only provider ID",
        value: { "  ": { concurrencyLimit: 1 } },
        error: /blank provider ID/,
      },
      {
        name: "unknown key",
        value: { zai: { concurrencyLimit: 2, limit: 3 } },
        error: /settings\.zai has an unknown key: limit/,
      },
      {
        name: "zero limit",
        value: { zai: { concurrencyLimit: 0 } },
        error: /settings\.zai\.concurrencyLimit must be a positive safe integer/,
      },
      {
        name: "negative limit",
        value: { zai: { concurrencyLimit: -1 } },
        error: /settings\.zai\.concurrencyLimit must be a positive safe integer/,
      },
      {
        name: "fractional limit",
        value: { zai: { concurrencyLimit: 1.5 } },
        error: /settings\.zai\.concurrencyLimit must be a positive safe integer/,
      },
      {
        name: "non-numeric limit",
        value: { zai: { concurrencyLimit: "2" } },
        error: /settings\.zai\.concurrencyLimit must be a positive safe integer/,
      },
    ])("rejects $name", ({ value, error }) => {
      const result = parseAgentConfig(stringifyYaml({ ...document, settings: value }));
      assert.match(result.error ?? "", error);
    });

    it("rejects the legacy top-level providerConcurrencyLimits section", () => {
      const result = parseAgentConfig(
        stringifyYaml({ ...document, providerConcurrencyLimits: { zai: 2, "openai-codex": 1 } }),
      );
      assert.match(
        result.error ?? "",
        /set provider concurrency limits under settings\.<provider>\.concurrencyLimit/,
      );
    });
  });
});

describe("mode configuration", () => {
  const table = {
    analysis: [{ model: "test/reasoner", settings: { score: "2.0" } }],
    reviewer: [],
  };
  const document = {
    default: "manager",
    defaultMode: "custom",
    fallbackModel: unavailableFallbackReference,
    modes: { custom: table, max: { analysis: [], reviewer: [{ model: "test/image" }] } },
    agents: {
      manager: { class: "analysis", tools: [], subagents: [], systemPrompt: [] },
      reviewer: { class: "reviewer", tools: [], subagents: [], systemPrompt: [] },
    },
  };

  it("parses complete tables with generic mode and class names", () => {
    const result = parseAgentConfig(stringifyYaml(document));
    assert.equal(result.error, undefined);
    assert.equal(result.config?.defaultMode, "custom");
    const [candidate] = result.config!.modes.custom!.analysis!;
    assert.ok(candidate?.settings);
    assert.deepEqual(candidate, {
      provider: "test",
      model: "reasoner",
      settings: candidate.settings,
    });
    assert.equal(candidate.settings.score({ urgency: 0, providers: new Map() }, new Date()), 2);
    assert.deepEqual(result.config?.modes.max?.analysis, []);
    assert.deepEqual(result.config?.modes.max?.reviewer, [{ provider: "test", model: "image" }]);
  });

  it.each([
    {
      name: "missing defaultMode",
      patch: { defaultMode: undefined },
      expected: /defaultMode is required/,
    },
    { name: "empty defaultMode", patch: { defaultMode: "" }, expected: /defaultMode is required/ },
    {
      name: "non-string defaultMode",
      patch: { defaultMode: 1 },
      expected: /defaultMode is required/,
    },
    {
      name: "unknown defaultMode",
      patch: { defaultMode: "missing" },
      expected: /default mode missing is not defined/,
    },
    { name: "missing modes", patch: { modes: undefined }, expected: /modes are required/ },
    { name: "non-object modes", patch: { modes: [] }, expected: /modes are required/ },
    {
      name: "non-object mode",
      patch: { modes: { custom: [] } },
      expected: /mode custom must be an object/,
    },
    {
      name: "missing class",
      patch: { modes: { custom: table, max: { reviewer: [] } } },
      expected: /mode max must define the same classes as mode custom/,
    },
    {
      name: "extra class",
      patch: { modes: { custom: table, max: { ...table, extra: [] } } },
      expected: /mode max must define the same classes as mode custom/,
    },
    {
      name: "non-array class",
      patch: { modes: { custom: table, max: { analysis: {}, reviewer: [] } } },
      expected: /mode max class analysis must be an array/,
    },
    {
      name: "invalid candidate in another mode",
      patch: { modes: { custom: table, max: { analysis: [{ model: 123 }], reviewer: [] } } },
      expected: /mode max class analysis candidate needs a model string/,
    },
  ])("rejects $name", ({ patch, expected }) => {
    const result = parseAgentConfig(stringifyYaml({ ...document, ...patch }));
    assert.equal(result.config, undefined);
    assert.match(result.error ?? "", expected);
  });

  it("rejects the old classes-only schema", () => {
    const result = parseAgentConfig(
      stringifyYaml({
        default: document.default,
        classes: table,
        agents: document.agents,
      }),
    );
    assert.equal(result.config, undefined);
    assert.match(result.error ?? "", /defaultMode is required/);
  });

  it("supports object-prototype names as configured mode and class names", () => {
    const result = parseAgentConfig(
      stringifyYaml({
        ...document,
        defaultMode: "constructor",
        modes: {
          constructor: { constructor: [], reviewer: [] },
          custom: { constructor: [], reviewer: [] },
        },
        agents: {
          ...document.agents,
          manager: { ...document.agents.manager, class: "constructor" },
        },
      }),
    );
    assert.equal(result.error, undefined);
    assert.deepEqual(result.config?.modes.constructor?.constructor, []);
  });
});

describe("セッションの agent", () => {
  it("config の default agent で開始し、指定された agent は子セッションの開始 agent にする", () => {
    assert.equal(initialAgent(config), "manager");
    assert.equal(initialAgent(config, "chat"), "chat");
    assert.equal(initialAgent(config, "missing"), "manager");
  });
});

describe("ツール許可", () => {
  it("許可一覧にないツールをブロックする", () => {
    assert.equal(shouldBlockToolCall("chat", "bash", config), true);
  });

  it("ワイルドカードは未知のツールを含むすべてを許可する", () => {
    assert.equal(shouldBlockToolCall("manager", "future_tool", config), false);
  });

  it("subagent は agent のツール一覧に関係なく利用可能", () => {
    assert.equal(shouldBlockToolCall("chat", "subagent", config), false);
  });

  it("chat は mcp__stealthweb__search と mcp__stealthweb__fetch だけを許可する", () => {
    assert.equal(shouldBlockToolCall("chat", "mcp__stealthweb__search", config), false);
    assert.equal(shouldBlockToolCall("chat", "mcp__stealthweb__fetch", config), false);
  });

  it("!<tool> はワイルドカードがあってもそのツールを拒否する", () => {
    assert.equal(shouldBlockToolCall("manager", "recontext", config), true);
    assert.equal(isToolAllowed("manager", "future_tool", config), true);
  });
});

function isToolAllowed(
  agent: Parameters<typeof shouldBlockToolCall>[0],
  toolName: string,
  agentConfig: Parameters<typeof shouldBlockToolCall>[2],
): boolean {
  return !shouldBlockToolCall(agent, toolName, agentConfig);
}

describe("委譲", () => {
  it("親 agent と子 agent の subagents 設定に従って再委譲を許可する", () => {
    assert.equal(canDelegate("manager", "worker", config), true);
    assert.equal(canDelegate("manager", "chat", config), false);
    assert.equal(canDelegate("worker", "chat", config), true);
    assert.equal(childAgent("manager", "worker", config), "worker");
    assert.equal(childAgent("worker", "chat", config), "chat");
  });
});

describe("システムプロンプト", () => {
  it("builds the configured agent instructions", () => {
    assert.match(buildAgentInstructions("manager", config), /ファイル操作は禁止/);
  });

  it("appends multiple prompts in configured order", () => {
    const configuredPrompts: AgentConfig = {
      ...config,
      agents: {
        ...config.agents,
        manager: { ...config.agents.manager!, systemPrompt: ["first", "second"] },
      },
    };

    assert.equal(buildAgentInstructions("manager", configuredPrompts), "first\n\nsecond");
  });
});

describe("待機スピナー", () => {
  it("titlebar と同じ10フレームを 80 ミリ秒間隔で循環させる", () => {
    const displayedFrames = SPINNER_FRAMES.map((_, frameIndex) => spinnerFrame(frameIndex * 80));

    assert.deepEqual(displayedFrames, SPINNER_FRAMES);
  });
});

describe("拡張の接続", () => {
  it("registers agent and subagent exactly once as separate tools", () => {
    const extension = captureAgentsExtension();
    try {
      assert.deepEqual(extension.registeredTools.map((tool) => tool.name).sort(), [
        "agent",
        "subagent",
      ]);
      assert.equal(extension.registeredTools.find((tool) => tool.name === "agent")?.label, "Agent");
    } finally {
      extension.restore();
    }
  });

  it("allows agent only for main in the shipped configuration", () => {
    const shippedConfig = parseAgentConfig(
      readFileSync(
        new URL("../../../../../.agents/config.exact/agents.yaml", import.meta.url),
        "utf8",
      ),
    );
    assert.ok(shippedConfig.config);
    for (const agent of Object.keys(shippedConfig.config.agents)) {
      assert.equal(
        shouldBlockToolCall(agent, "agent", shippedConfig.config),
        agent !== "main",
        agent,
      );
    }
  });

  it("requires a fresh approval for each agent call across lifecycle events", async () => {
    const previousAgentName = process.env.PI_AGENT_NAME;
    const extension = captureAgentsExtension({ config: modeConfig }, { flags: { agent: "main" } });
    const agentTool = extension.registeredTools.find((tool) => tool.name === "agent")!;
    let approvalCount = 0;
    const bashCalls: string[] = [];
    const context = {
      ...extension.context,
      mode: "tui",
      ui: {
        ...extension.context.ui,
        async select() {
          approvalCount++;
          return "Allow once";
        },
      },
      async executeTool(name: string) {
        bashCalls.push(name);
        return {
          isError: false,
          result: { content: [{ type: "text", text: "Pi session fixture-id" }], details: {} },
        };
      },
    };
    async function executeAgentTool() {
      return agentTool.execute("call", { message: "fix the build" }, undefined, undefined, context);
    }
    try {
      await extension.sessionStart();
      assert.deepEqual((await executeAgentTool()).structuredContent, { status: "created" });
      await executeAgentTool();
      assert.equal(approvalCount, 2);
      await extension.preflightInput("next request", "interactive");
      await executeAgentTool();
      assert.equal(approvalCount, 3);
      await extension.messageStart({ role: "user", content: "next request" });
      await executeAgentTool();
      assert.equal(approvalCount, 4);
      assert.deepEqual(bashCalls, ["bash", "bash", "bash", "bash"]);
      await extension.runCommand("worker");
      await assert.rejects(executeAgentTool(), /restricted to the main agent/);
      assert.equal(bashCalls.length, 4);
    } finally {
      if (previousAgentName === undefined) delete process.env.PI_AGENT_NAME;
      else process.env.PI_AGENT_NAME = previousAgentName;
      extension.restore();
    }
  });

  it("起動時に agent 表示と allowlist を更新し、class 候補を目安として適用して最初のプロンプトで選び直す", async () => {
    let usageCalls = 0;
    const extension = captureAgentsExtension(
      { config },
      {
        async executeUsage() {
          usageCalls++;
          return { exitCode: 0, stdout: "[]" };
        },
      },
    );
    const expectedModel = { provider: "zai", id: "glm-5.2" };
    const expectedNotification = { message: "agent model → zai/glm-5.2", level: "info" };
    try {
      await extension.sessionStart();
      assert.equal(usageCalls, 1);
      assert.deepEqual(extension.selectedModels, [expectedModel]);
      assert.deepEqual(extension.context.model, expectedModel);
      assert.deepEqual(extension.notificationEvents, [expectedNotification]);
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (auto)");
      assert.deepEqual(extension.activeTools.at(-1), ["read", "bash", "subagent"]);

      assert.deepEqual(await extension.input("hello"), { action: "continue" });
      assert.equal(usageCalls, 2);
      assert.deepEqual(extension.selectedModels, [expectedModel]);
      assert.deepEqual(extension.notificationEvents, [expectedNotification]);
    } finally {
      extension.restore();
    }
  });

  for (const { name, source, wasActive, tools, expectedActive } of [
    {
      name: "does not activate inactive built-in tool search via the wildcard",
      source: "builtin",
      wasActive: false,
      tools: ["*"],
      expectedActive: false,
    },
    {
      name: "keeps active built-in tool search via the wildcard",
      source: "builtin",
      wasActive: true,
      tools: ["*"],
      expectedActive: true,
    },
    {
      name: "activates built-in tool search explicitly named alongside the wildcard",
      source: "builtin",
      wasActive: false,
      tools: ["*", "tool_search"],
      expectedActive: true,
    },
    {
      name: "excludes active built-in tool search explicitly denied alongside the wildcard",
      source: "builtin",
      wasActive: true,
      tools: ["*", "!tool_search"],
      expectedActive: false,
    },
    {
      name: "activates a non-built-in tool search via the wildcard as before",
      source: "local",
      wasActive: false,
      tools: ["*"],
      expectedActive: true,
    },
  ] as const) {
    it(name, async () => {
      const extension = captureAgentsExtension(
        {
          config: {
            ...config,
            agents: { ...config.agents, manager: { ...config.agents.manager!, tools } },
          },
        },
        {
          additionalTools: [{ name: "tool_search", sourceInfo: { source } }],
          initiallyActiveTools: wasActive ? ["tool_search"] : [],
        },
      );
      const expectedTools = [
        "read",
        "bash",
        "subagent",
        ...(expectedActive ? ["tool_search"] : []),
      ];
      try {
        await extension.sessionStart();
        assert.deepEqual(extension.activeTools.at(-1), expectedTools);
      } finally {
        extension.restore();
      }
    });
  }

  it("起動時に全候補が不成立でもモデルを維持し、UI の warning のみで通知する", async () => {
    const stderr: string[] = [];
    const originalWrite = process.stderr.write;
    const originalExitCode = process.exitCode;
    process.stderr.write = ((chunk: Uint8Array | string) => {
      stderr.push(Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write;
    try {
      for (const hasUI of [true, false]) {
        const extension = captureAgentsExtension({ config }, { findModel: () => undefined });
        const currentModel = { provider: "external", id: "kept" };
        try {
          extension.context.hasUI = hasUI;
          extension.context.model = currentModel;

          await extension.sessionStart("startup");

          assert.deepEqual(extension.context.model, currentModel);
          assert.deepEqual(extension.selectedModels, []);
          assert.deepEqual(
            extension.notificationEvents,
            hasUI
              ? [
                  {
                    message: `no available model for agent manager: class middle; ${fallbackNotRegistered}`,
                    level: "warning",
                  },
                ]
              : [],
          );
          assert.deepEqual(stderr, []);
          assert.equal(process.exitCode, originalExitCode);
        } finally {
          extension.restore();
        }
      }
    } finally {
      process.stderr.write = originalWrite;
      process.exitCode = originalExitCode ?? 0;
    }
  });

  it("does not notify model switches without a UI", async () => {
    const extension = captureAgentsExtension();
    try {
      extension.context.hasUI = false;
      await extension.sessionStart();
      await extension.input("hello");

      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.2" });
      assert.deepEqual(extension.notifications, []);
    } finally {
      extension.restore();
    }
  });

  it("--agent フラグの agent で開始する", async () => {
    const extension = captureAgentsExtension({ config }, { flags: { agent: "chat" } });
    try {
      assert.deepEqual(extension.registeredFlags, ["agent", "class", "max"]);
      await extension.sessionStart();
      assert.equal(extension.agentStatus(), "🤖 agent: chat | 💎 class: low (auto)");
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [{ provider: "commandcode", id: "gpt-5.6-luna" }]);
    } finally {
      extension.restore();
    }
  });

  it("agent 切り替え時に class 候補のモデル、ツール、表示を切り替える", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("chat");
      assert.deepEqual(extension.activeTools.at(-1), [
        "mcp__stealthweb__search",
        "mcp__stealthweb__fetch",
        "subagent",
      ]);
      assert.deepEqual(extension.selectedModels.at(-1), {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.equal(extension.agentStatus(), "🤖 agent: chat | 💎 class: low (manual)");
      assert.ok(extension.notifications.includes("agent model → commandcode/gpt-5.6-luna"));
    } finally {
      extension.restore();
    }
  });

  it("tools が空の agent は標準ツールを拒否し subagent だけを有効にする", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("locked");
      assert.deepEqual(extension.activeTools.at(-1), ["subagent"]);
      assert.deepEqual(await extension.toolCall("bash"), {
        block: true,
        reason: "agent locked cannot use bash",
      });
    } finally {
      extension.restore();
    }
  });

  it("subagents が空の agent は子 agent の起動を拒否する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("locked");
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Permission denied/);
      assert.equal(extension.spawnCalls.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("最初のプロンプトで先頭候補の適用失敗後に次候補を適用する", async () => {
    const extension = captureAgentsExtension({ config }, { setModelSucceeds: [true, false, true] });
    const firstCandidate = { provider: "zai", id: "glm-5.2" };
    const nextCandidate = { provider: "commandcode", id: "gpt-5.6-luna" };
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [firstCandidate]);
      extension.context.model = { provider: "external", id: "other" };

      assert.deepEqual(await extension.input("hello"), { action: "continue" });
      assert.deepEqual(extension.selectedModels, [firstCandidate, firstCandidate, nextCandidate]);
      assert.deepEqual(extension.context.model, nextCandidate);
      assert.equal(extension.notifications.at(-1), "agent model → commandcode/gpt-5.6-luna");
    } finally {
      extension.restore();
    }
  });

  it("最初のプロンプトで全候補に失敗したら error を通知してプロンプトを実行しない", async () => {
    const extension = captureAgentsExtension({ config }, { setModelSucceeds: false });
    const candidates = [
      { provider: "zai", id: "glm-5.2" },
      { provider: "commandcode", id: "gpt-5.6-luna" },
    ];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, candidates);

      assert.deepEqual(await extension.input("hello"), { action: "handled" });
      assert.deepEqual(extension.selectedModels, [...candidates, ...candidates]);
      assert.deepEqual(extension.notificationEvents.at(-1), {
        message: `no available model for agent manager: class middle; ${fallbackNotRegistered}`,
        level: "error",
      });
    } finally {
      extension.restore();
    }
  });

  it("agent 切り替え時の引数を切り替え後のユーザーメッセージとして送信する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("chat", "  hello world  ");
      assert.deepEqual(extension.sentMessages, [{ content: "hello world" }]);
    } finally {
      extension.restore();
    }
  });

  it("agent 切り替え後の follow-up は切替先の systemPrompt で実行される", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("chat", "hello");
      const prompt = await extension.beforeAgentStart();
      assert.deepEqual(prompt.sections, { agent_instructions: "チャット用" });
      assert.equal(prompt.forced, undefined);
      assert.deepEqual(extension.sentMessages, [{ content: "hello" }]);
    } finally {
      extension.restore();
    }
  });

  it("引数のない agent 切り替えはユーザーメッセージを送信しない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("chat");
      assert.deepEqual(extension.sentMessages, []);
    } finally {
      extension.restore();
    }
  });

  it("許可されないツールの tool_call をブロックし、セッション継続理由を返す", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("chat");
      const blockedCall = await extension.toolCall("bash");
      assert.deepEqual(blockedCall, { block: true, reason: "agent chat cannot use bash" });
    } finally {
      extension.restore();
    }
  });

  it("設定された systemPrompt を次回実行のシステムプロンプトへ追記する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.runCommand("manager");
      const result = await extension.beforeAgentStart("Already forced.");
      assert.deepEqual(result.sections, { agent_instructions: "ファイル操作は禁止" });
      assert.equal(result.forced, "Already forced.\n\nファイル操作は禁止");
    } finally {
      extension.restore();
    }
  });
});

function routingResponse(
  model: { provider: string; id: string },
  recordedAtMs: number,
  options: {
    parentId?: string;
    stopReason?: "stop" | "toolUse" | "error";
    responseTimestampMs?: number;
  } = {},
) {
  return {
    type: "message",
    id: String(recordedAtMs),
    parentId: options.parentId ?? null,
    timestamp: new Date(recordedAtMs).toISOString(),
    message: {
      role: "assistant",
      api: "openai-completions",
      provider: model.provider,
      model: model.id,
      content: [],
      stopReason: options.stopReason ?? "stop",
      timestamp: options.responseTimestampMs ?? recordedAtMs,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    },
  } satisfies ReturnType<SessionManager["getBranch"]>[number];
}

describe("class によるモデルルーティング", () => {
  it("選んだモデルが応答に成功した場合は上位候補が復帰しても次のターンで維持する", async () => {
    let firstCandidateAvailable = true;
    const firstCandidate = { provider: "zai", id: "glm-5.2" };
    const nextCandidate = { provider: "commandcode", id: "gpt-5.6-luna" };
    const extension = captureAgentsExtension(
      { config },
      {
        findModel: (provider, id) =>
          id === firstCandidate.id && !firstCandidateAvailable ? undefined : { provider, id },
      },
    );
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [firstCandidate]);
      firstCandidateAvailable = false;

      assert.deepEqual(await extension.input("hello"), { action: "continue" });
      assert.deepEqual(extension.selectedModels, [firstCandidate, nextCandidate]);
      firstCandidateAvailable = true;
      const recordedAtMs = Date.now();
      extension.setRoutingHistory(recordedAtMs - 1, [routingResponse(nextCandidate, recordedAtMs)]);

      assert.deepEqual(await extension.input("again"), { action: "continue" });
      assert.deepEqual(extension.selectedModels, [firstCandidate, nextCandidate]);
      assert.deepEqual(extension.context.model, nextCandidate);
    } finally {
      extension.restore();
    }
  });

  it("最初のプロンプトで現在のモデルと異なる候補を選んだときは切り替える", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      extension.context.model = { provider: "zai", id: "other" };
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels.at(-1), { provider: "zai", id: "glm-5.2" });
    } finally {
      extension.restore();
    }
  });

  it("プロンプト送信前に全候補が不成立ならエラー通知してプロンプトを実行しない", async () => {
    const extension = captureAgentsExtension({ config }, { findModel: () => undefined });
    try {
      extension.context.model = { provider: "external", id: "kept" };
      await extension.sessionStart();
      const result = await extension.input("hello");
      assert.deepEqual(result, { action: "handled" });
      assert.deepEqual(extension.context.model, { provider: "external", id: "kept" });
      assert.equal(extension.sentMessages.length, 0);
      assert.deepEqual(
        extension.notifications.at(-1),
        `no available model for agent manager: class middle; ${fallbackNotRegistered}`,
      );
    } finally {
      extension.restore();
    }
  });

  it("class の候補が不成立でも別 class へ降格せずプロンプトを実行しない", async () => {
    const noDowngradeConfig: AgentConfig = {
      default: "highProfile",
      defaultMode: "standard",
      fallbackModel: unavailableFallbackModel,
      modes: {
        standard: {
          high: [{ provider: "zai", model: "high-model" }],
          low: [{ provider: "zai", model: "low-model" }],
        },
      },
      agents: { highProfile: { class: "high", tools: [], subagents: [], systemPrompt: [] } },
    };
    const extension = captureAgentsExtension(
      { config: noDowngradeConfig },
      {
        findModel: (_provider, id) => (id === "low-model" ? { provider: "zai", id } : undefined),
      },
    );
    try {
      extension.context.model = { provider: "external", id: "kept" };
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, []);
      assert.deepEqual(await extension.input("hello"), { action: "handled" });
      assert.deepEqual(extension.context.model, { provider: "external", id: "kept" });
      assert.deepEqual(extension.notificationEvents.at(-1), {
        message: `no available model for agent highProfile: class high; ${fallbackNotRegistered}`,
        level: "error",
      });
    } finally {
      extension.restore();
    }
  });

  it("UI のない環境で全候補が不成立のとき stderr へ出力し終了コードを 1 にする", async () => {
    const extension = captureAgentsExtension({ config }, { findModel: () => undefined });
    const stderrLines: string[] = [];
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    const originalExitCode = process.exitCode;
    process.stderr.write = ((chunk: Uint8Array | string) => {
      stderrLines.push(Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write;
    try {
      extension.context.hasUI = false;
      await extension.sessionStart();
      const handledPrompt = await extension.input("hello");
      assert.deepEqual(handledPrompt, { action: "handled" });
      assert.deepEqual(stderrLines, [
        `no available model for agent manager: class middle; ${fallbackNotRegistered}\n`,
      ]);
      assert.equal(process.exitCode, 1);
    } finally {
      process.stderr.write = originalStderrWrite;
      process.exitCode = originalExitCode ?? 0;
      extension.restore();
    }
  });

  it("applies the same history priority to extension follow-up input", async () => {
    const extension = captureAgentsExtension();
    const historyModel = { provider: "commandcode", id: "gpt-5.6-luna" };
    try {
      await extension.sessionStart();
      await extension.input("first", "extension");
      const startupModel = { provider: "zai", id: "glm-5.2" };
      assert.deepEqual(extension.selectedModels, [startupModel]);

      const recordedAtMs = Date.now();
      extension.setRoutingHistory(recordedAtMs - 1, [routingResponse(historyModel, recordedAtMs)]);
      await extension.input("second", "extension");
      assert.deepEqual(extension.selectedModels, [startupModel, historyModel]);
    } finally {
      extension.restore();
    }
  });

  it("自動選択は画像能力で候補を除外しない", async () => {
    const extension = captureAgentsExtension(
      { config },
      {
        findModel: (provider, id) => ({
          provider,
          id,
          input: id === "glm-5.2" ? ["text", "image"] : ["text"],
        }),
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("hello");
      // class はデフォルトフォールバックの候補順序であり、モデルの種類による制限は
      // しない。仮に画像対応除外が復活すると先頭候補が飛ばされて次候補
      // （gpt-5.6-luna）へ変わり、この assert が失敗する。
      assert.deepEqual(extension.selectedModels, [
        { provider: "zai", id: "glm-5.2", input: ["text", "image"] },
      ]);
    } finally {
      extension.restore();
    }
  });

  it("main の自動選択は class 先頭の画像対応候補を除外しない", async () => {
    const extension = captureAgentsExtension(
      {
        config: {
          ...config,
          default: "main",
          agents: {
            ...config.agents,
            main: {
              class: "middle",
              tools: ["*", "!recontext"],
              subagents: ["worker", "reviewer"],
              systemPrompt: [],
            },
          },
        },
      },
      {
        findModel: (provider, id) => ({
          provider,
          id,
          input: id === "glm-5.2" ? ["text", "image"] : ["text"],
        }),
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [
        { provider: "zai", id: "glm-5.2", input: ["text", "image"] },
      ]);
    } finally {
      extension.restore();
    }
  });
});

describe("final conversation model fallback", () => {
  const normalModel = { provider: "zai", id: "glm-5.2" };
  const fallbackModel = { provider: "zai", model: "backup" };
  const finalModel = { provider: fallbackModel.provider, id: fallbackModel.model };
  const imageFinalModel = { ...finalModel, input: ["text", "image"] };
  const previousModel = { provider: "external", id: "kept", input: ["text", "image"] };
  const images = [{ type: "image" as const, data: "AA==", mimeType: "image/png" }];

  it("applies the latest registered fallback at startup without scoring or sending", async () => {
    const latest = { provider: "final-test", id: "model-6.10" };
    const older = { provider: "final-test", id: "model-6.9" };
    const registry = [latest, older];
    let usageCalls = 0;
    const extension = captureAgentsExtension(
      {
        config: {
          ...config,
          fallbackModel: { provider: latest.provider, model: "model-<LATEST>" },
        },
      },
      {
        models: registry,
        findModel: (provider, id) =>
          registry.find((model) => model.provider === provider && model.id === id),
        async executeUsage() {
          usageCalls++;
          return { exitCode: 0, stdout: "[]" };
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      assert.deepEqual(extension.selectedModels, [latest]);
      assert.deepEqual(extension.context.model, latest);
      assert.deepEqual(extension.notificationEvents, [
        { message: "agent model → final-test/model-6.10", level: "info" },
      ]);
      assert.equal(usageCalls, 0);
      assert.deepEqual(extension.sentMessages, []);
    } finally {
      extension.restore();
    }
  });

  it("rechecks auth without switching when the final model is already active", async () => {
    let authAvailable = true;
    const extension = captureAgentsExtension(
      { config: { ...config, fallbackModel } },
      {
        findModel(provider, id) {
          return provider === imageFinalModel.provider && id === imageFinalModel.id
            ? imageFinalModel
            : undefined;
        },
        hasConfiguredAuth: () => authAvailable,
      },
    );
    try {
      await extension.sessionStart("startup");
      assert.deepEqual(await extension.preflightInput("keep the final model", "interactive"), {
        action: "continue",
      });
      authAvailable = false;
      assert.deepEqual(await extension.preflightInput("blocked without auth", "interactive"), {
        action: "handled",
      });
      assert.deepEqual(extension.selectedModels, [imageFinalModel]);
      assert.match(
        extension.notifications.at(-1) ?? "",
        /could not apply final fallback.*authentication/,
      );
    } finally {
      extension.restore();
    }
  });

  it.each(["low", "reviewer"])(
    "applies the fallback on /class:%s without sending",
    async (className) => {
      const registry = [normalModel, imageFinalModel];
      const extension = captureAgentsExtension(
        { config: { ...config, fallbackModel } },
        {
          findModel: (provider, id) =>
            registry.find((model) => model.provider === provider && model.id === id),
        },
      );
      try {
        await extension.sessionStart("startup");
        assert.deepEqual(extension.selectedModels, [normalModel]);
        await extension.runClassCommand(className);
        assert.deepEqual(extension.selectedModels, [normalModel, imageFinalModel]);
        assert.deepEqual(extension.context.model, imageFinalModel);
        assert.deepEqual(extension.notificationEvents.at(-1), {
          message: "agent model → zai/backup",
          level: "info",
        });
        assert.equal(
          extension.agentStatus(),
          `🤖 agent: manager | 💎 class: ${className} (manual)`,
        );
        assert.deepEqual(extension.sentMessages, []);
      } finally {
        extension.restore();
      }
    },
  );

  it.each(["short: 0", "a cron score of zero"])(
    "can send with the fallback despite %s",
    async (filter) => {
      const clock = spyOn(Date, "now").mockReturnValue(Date.parse("2026-06-17T11:59:00Z"));
      let usageCalls = 0;
      const useCron = filter === "a cron score of zero";
      const extension = captureAgentsExtension(
        {
          config: {
            ...config,
            fallbackModel,
            settings: useCron
              ? { zai: { score: compileScore('cron("0 12 * * *") ? 0.0 : 1.0') } }
              : {},
            modes: {
              standard: {
                ...config.modes.standard!,
                middle: [{ provider: normalModel.provider, model: normalModel.id }],
              },
            },
          },
        },
        {
          async executeUsage() {
            usageCalls++;
            const short = !useCron && usageCalls === 2 ? 0 : 50;
            return {
              exitCode: 0,
              stdout: usageFixture([{ provider: "zai", short, long: 50, remainingFraction: 1 }]),
            };
          },
        },
      );
      try {
        await extension.sessionStart("startup");
        assert.deepEqual(extension.selectedModels, [normalModel]);
        clock.mockReturnValue(Date.parse("2026-06-17T12:00:00Z"));

        assert.deepEqual(await extension.input("hello"), { action: "continue" });
        assert.deepEqual(extension.selectedModels, [normalModel, finalModel]);
        assert.deepEqual(extension.context.model, finalModel);
        assert.equal(usageCalls, 2);
        assert.deepEqual(extension.sentMessages, []);
      } finally {
        clock.mockRestore();
        extension.restore();
      }
    },
  );

  it.each([
    { agent: "manager", className: "middle", auth: "missing" },
    { agent: "manager", className: "middle", auth: "invalid" },
    { agent: "reviewer", className: "reviewer", auth: "missing" },
    { agent: "reviewer", className: "reviewer", auth: "invalid" },
  ])(
    "$agent keeps its current model and blocks the prompt when final auth is $auth",
    async ({ agent, className, auth }) => {
      const privateFailure = "private auth failure";
      const extension = captureAgentsExtension(
        { config: { ...config, fallbackModel } },
        {
          flags: { agent },
          findModel: (provider, id) =>
            provider === finalModel.provider && id === finalModel.id ? imageFinalModel : undefined,
          setModelSucceeds: auth !== "missing",
          async beforeSetModel() {
            if (auth === "invalid") throw new Error(privateFailure);
          },
        },
      );
      const message = `no available model for agent ${agent}: class ${className}; could not apply final fallback zai/backup (check authentication and model configuration)`;
      try {
        extension.context.model = previousModel;
        await extension.sessionStart("startup");
        assert.deepEqual(extension.selectedModels, [imageFinalModel]);
        assert.deepEqual(extension.context.model, previousModel);
        assert.deepEqual(extension.notificationEvents, [{ message, level: "warning" }]);

        assert.deepEqual(
          await extension.input("hello", "interactive", agent === "reviewer" ? images : undefined),
          { action: "handled" },
        );
        assert.deepEqual(extension.selectedModels, [imageFinalModel, imageFinalModel]);
        assert.deepEqual(extension.context.model, previousModel);
        assert.deepEqual(extension.notificationEvents, [
          { message, level: "warning" },
          { message, level: "error" },
        ]);
        assert.deepEqual(extension.sentMessages, []);
        assert.deepEqual(extension.spawnCalls, []);
      } finally {
        extension.restore();
      }
    },
  );
});

describe("provider ごとの同時実行枠", () => {
  beforeEach(() => {
    const loadedKey = Symbol.for("dotfiles.recontext.loaded.v1");
    const shared = globalThis as typeof globalThis & { [loadedKey]?: boolean };
    delete shared[loadedKey];
  });

  const limitsConfig = (() => {
    const result = parseAgentConfig(
      stringifyYaml({
        default: "manager",
        defaultMode: "standard",
        fallbackModel: unavailableFallbackReference,
        settings: {
          zai: { concurrencyLimit: 1, score: "urgency" },
          commandcode: { concurrencyLimit: 1 },
        },
        modes: {
          standard: {
            middle: [
              { model: "zai/glm-5.2" },
              { model: "commandcode/gpt-5.6-luna" },
              { model: "zai/glm-5.1", settings: { score: "1.0" } },
            ],
            low: [{ model: "commandcode/gpt-5.6-luna" }],
            reviewer: [{ model: "zai/glm-5.3-flash" }],
          },
        },
        agents: config.agents,
      }),
    );
    assert.equal(result.error, undefined);
    assert.deepEqual(result.config?.providerConcurrencyLimits, { zai: 1, commandcode: 1 });
    assert.equal(typeof result.config?.modes.standard?.middle?.at(-1)?.settings?.score, "function");
    return result.config!;
  })();

  function slotStore(free: Record<string, boolean>): {
    store: ProviderSlotStore;
    checked: string[];
  } {
    const checked: string[] = [];
    return {
      checked,
      store: {
        async hasFreeSlot(provider) {
          checked.push(provider);
          if (provider in free) return free[provider]!;
          throw new Error(`provider slot store: cannot tell for ${provider}`);
        },
        acquire() {
          throw new Error("not used in routing tests");
        },
        close() {},
      },
    };
  }

  it("最初の自動選択は満員の provider より空きのある候補を優先し、各グループ内の順序を保つ", async () => {
    const { store, checked } = slotStore({ zai: false, commandcode: true });
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [{ provider: "commandcode", id: "gpt-5.6-luna" }]);
      assert.deepEqual(checked, ["zai", "commandcode"]);

      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [{ provider: "commandcode", id: "gpt-5.6-luna" }]);
      assert.deepEqual(checked, ["zai", "commandcode", "zai", "commandcode"]);
    } finally {
      extension.restore();
    }
  });

  it("空きを確認できない provider は優先せず、確認できない provider 同士は候補順を保つ", async () => {
    const { store, checked } = slotStore({});
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
      assert.deepEqual(checked, ["zai", "commandcode"]);

      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
      assert.deepEqual(checked, ["zai", "commandcode", "zai", "commandcode"]);
    } finally {
      extension.restore();
    }
  });

  it("手動選択では空き優先を使わずモデルを変えない", async () => {
    const { store, checked } = slotStore({ zai: false, commandcode: true });
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const startupModel = { provider: "commandcode", id: "gpt-5.6-luna" };
    const manualModel = { provider: "zai", id: "glm-5.2" };
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [startupModel]);
      await extension.modelSelect("set");
      extension.context.model = manualModel;

      assert.deepEqual(await extension.input("hello"), { action: "continue" });
      assert.deepEqual(extension.context.model, manualModel);
      assert.deepEqual(extension.selectedModels, [startupModel]);
      assert.deepEqual(checked, ["zai", "commandcode"]);

      await extension.runClassCommand("middle");
      await extension.input("automatic follow-up");
      assert.deepEqual(extension.context.model, startupModel);
      assert.deepEqual(checked, ["zai", "commandcode", "zai", "commandcode"]);
    } finally {
      extension.restore();
    }
  });

  it("checks slot availability for the first prompt even after an explicit class change", async () => {
    const { store, checked } = slotStore({ zai: false, commandcode: true });
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const startupModel = { provider: "commandcode", id: "gpt-5.6-luna" };
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [startupModel]);

      await extension.runClassCommand("middle");
      assert.deepEqual(extension.selectedModels, [
        startupModel,
        { provider: "zai", id: "glm-5.2" },
      ]);
      assert.deepEqual(checked, ["zai", "commandcode"]);

      await extension.input("first prompt");
      assert.deepEqual(extension.context.model, startupModel);
      assert.deepEqual(checked, ["zai", "commandcode", "zai", "commandcode"]);
    } finally {
      extension.restore();
    }
  });

  const historyModel = { provider: "commandcode", id: "gpt-5.6-luna" };
  const normalModel = { provider: "zai", id: "glm-5.2" };

  function withRecentHistory(
    options: CaptureOptions = {},
    { ageMinutes = 59, headerOffsetMs = -1 }: { ageMinutes?: number; headerOffsetMs?: number } = {},
    routingConfig = limitsConfig,
  ) {
    const recordedAt = Date.now() - ageMinutes * 60_000;
    const extension = captureAgentsExtension(
      { config: routingConfig },
      { slotStore: slotStore({ zai: true, commandcode: false }).store, ...options },
    );
    const reply = routingResponse(historyModel, recordedAt, {
      stopReason: "toolUse",
      responseTimestampMs: recordedAt - 60 * 60_000,
    });
    extension.setRoutingHistory(recordedAt + headerOffsetMs, [
      reply,
      routingResponse(normalModel, recordedAt + 1, { parentId: reply.id, stopReason: "error" }),
    ]);
    return extension;
  }

  it.each([
    { ageMinutes: 59, headerOffsetMs: -1, reason: "startup", expected: historyModel },
    { ageMinutes: 61, headerOffsetMs: -1, reason: "startup", expected: normalModel },
    { ageMinutes: 59, headerOffsetMs: 1, reason: "fork", expected: normalModel },
  ])(
    "selects from eligible history after $reason (age: $ageMinutes minutes, header offset: $headerOffsetMs ms)",
    async ({ ageMinutes, headerOffsetMs, reason, expected }) => {
      const extension = withRecentHistory({}, { ageMinutes, headerOffsetMs });
      try {
        await extension.sessionStart(reason);
        assert.deepEqual(extension.context.model, normalModel);
        await extension.input("first prompt");
        assert.deepEqual(extension.context.model, expected);
      } finally {
        extension.restore();
      }
    },
  );

  const sharedCandidates = limitsConfig.modes.standard!.middle!;
  const switchHistoryConfig: AgentConfig = {
    ...limitsConfig,
    modes: { standard: { ...limitsConfig.modes.standard!, low: sharedCandidates } },
    agents: {
      ...limitsConfig.agents,
      sameInstructions: { ...config.agents.manager!, class: "low" },
    },
  };

  it("keeps eligible model history when switching both agent class and instructions", async () => {
    const extension = withRecentHistory({}, {}, switchHistoryConfig);
    try {
      await extension.sessionStart();
      await extension.input("before switch");
      assert.deepEqual(extension.context.model, historyModel);
      await extension.runCommand("worker");
      await extension.input("after switch");
      const prompt = await extension.beforeAgentStart();
      assert.equal(prompt.sections.agent_instructions, "worker prompt");
      assert.deepEqual(extension.context.model, historyModel);
    } finally {
      extension.restore();
    }
  });

  it("ignores a forked response at the header timestamp but prefers a later success in the fork", async () => {
    const extension = withRecentHistory({}, { headerOffsetMs: 0 });
    try {
      await extension.sessionStart("fork");
      await extension.input("first in fork");
      assert.deepEqual(extension.selectedModels, [normalModel]);

      const branch = extension.context.sessionManager.getBranch();
      branch.push(routingResponse(historyModel, Date.now(), { parentId: branch.at(-1)!.id }));
      await extension.input("next in fork");
      assert.deepEqual(extension.selectedModels, [normalModel, historyModel]);
    } finally {
      extension.restore();
    }
  });

  it("uses normal candidate order rather than an older success when the latest model is unavailable", async () => {
    const unavailableModel = { provider: "zai", id: "glm-5.1" };
    const extension = withRecentHistory({
      findModel: (provider, id) => (id === unavailableModel.id ? undefined : { provider, id }),
    });
    try {
      await extension.sessionStart("startup");
      await extension.input("first prompt");
      assert.deepEqual(extension.context.model, historyModel);

      const branch = extension.context.sessionManager.getBranch();
      branch.push(routingResponse(unavailableModel, Date.now(), { parentId: branch.at(-1)!.id }));
      await extension.input("next prompt");
      assert.deepEqual(extension.selectedModels, [normalModel, historyModel, normalModel]);
    } finally {
      extension.restore();
    }
  });

  it("applies a normal candidate after the recent model switch rejects", async () => {
    const { store, checked } = slotStore({ zai: true, commandcode: false });
    const extension = withRecentHistory({
      slotStore: store,
      async beforeSetModel(model) {
        if (model.id === historyModel.id) throw new Error("Cannot apply the recent model");
      },
    });
    try {
      await extension.sessionStart("startup");
      checked.length = 0;
      extension.context.model = { provider: "external", id: "other" };

      assert.deepEqual(await extension.input("first prompt"), { action: "continue" });
      assert.deepEqual(extension.selectedModels, [normalModel, historyModel, normalModel]);
      assert.deepEqual(checked, [normalModel.provider]);
      assert.deepEqual(extension.context.model, normalModel);
    } finally {
      extension.restore();
    }
  });

  it("uses the latest success in the same session for each agent message", async () => {
    const free = { zai: true, commandcode: false };
    const extension = withRecentHistory({ slotStore: slotStore(free).store });
    try {
      await extension.sessionStart("startup");
      extension.context.isIdle = () => false;
      const sessionId = extension.context.sessionManager.getSessionId();
      await extension.beforeAgentStart(undefined, "agent-message");
      assert.deepEqual(extension.context.model, historyModel);
      await extension.messageEnd({ role: "custom", customType: "agent-message" });

      const branch = extension.context.sessionManager.getBranch();
      branch.push(routingResponse(normalModel, Date.now(), { parentId: branch.at(-1)!.id }));
      free.zai = false;
      free.commandcode = true;
      await extension.beforeAgentStart(undefined, "agent-message");
      assert.equal(extension.context.sessionManager.getSessionId(), sessionId);
      assert.deepEqual(extension.selectedModels, [normalModel, historyModel, normalModel]);
    } finally {
      extension.restore();
    }
  });

  it("does not reselect the model for a concurrency retry", async () => {
    const { store, checked } = slotStore({ zai: true, commandcode: false });
    const extension = withRecentHistory({ slotStore: store });
    try {
      await extension.sessionStart("startup");
      assert.deepEqual(extension.context.model, normalModel);
      checked.length = 0;

      await extension.beforeAgentStart(undefined, RUN_RESTART_MARKER);
      assert.deepEqual(checked, []);
      assert.deepEqual(extension.selectedModels, [normalModel]);
      assert.deepEqual(extension.context.model, normalModel);
    } finally {
      extension.restore();
    }
  });

  function pauseAgentMessageRouting(options: CaptureOptions = {}) {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let shouldPause = false;
    const extension = withRecentHistory({
      ...options,
      async executeUsage() {
        if (shouldPause) {
          shouldPause = false;
          started.resolve();
          await release.promise;
        }
        return { exitCode: 1, stdout: "" };
      },
    });
    return {
      extension,
      started,
      release,
      pause: () => {
        shouldPause = true;
      },
    };
  }

  it("keeps a manual model selected during usage lookup for an agent message", async () => {
    const { extension, started, release, pause } = pauseAgentMessageRouting();
    try {
      await extension.sessionStart("startup");
      pause();
      const routing = extension.beforeAgentStart(undefined, "agent-message");
      await started.promise;
      const manualModel = { provider: "external", id: "manual" };
      extension.context.model = manualModel;
      await extension.modelSelect("set");
      release.resolve();
      await routing;
      assert.deepEqual(extension.context.model, manualModel);
    } finally {
      release.resolve();
      extension.restore();
    }
  });

  it.each([
    { source: "set", model: { provider: "external", id: "manual" } },
    { source: "cycle", model: historyModel },
  ])("keeps a manual $source during an automatic switch", async ({ source, model }) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const extension = withRecentHistory({
      async beforeSetModel(candidate) {
        if (candidate.id !== historyModel.id) return;
        started.resolve();
        await release.promise;
      },
    });
    let routing: ReturnType<typeof extension.beforeAgentStart> | undefined;
    try {
      await extension.sessionStart("startup");
      extension.context.isIdle = () => false;
      routing = extension.beforeAgentStart(undefined, "agent-message");
      await Promise.race([started.promise, routing]);
      assert.deepEqual(extension.selectedModels, [normalModel, historyModel]);

      extension.context.model = model;
      await extension.modelSelect(source, model);
      release.resolve();
      await routing;
      const expected =
        source === "cycle" ? [normalModel, historyModel] : [normalModel, historyModel, model];
      assert.deepEqual(extension.selectedModels, expected);
      assert.deepEqual(extension.context.model, model);

      extension.context.isIdle = () => true;
      extension.context.sessionManager.getBranch = () => [];
      await extension.input("new turn without recent history");
      assert.deepEqual(extension.context.model, model);
    } finally {
      release.resolve();
      try {
        await routing;
      } finally {
        extension.restore();
      }
    }
  });

  it("serializes class changes after incoming agent message routing", async () => {
    const { extension, started, release, pause } = pauseAgentMessageRouting();
    try {
      await extension.sessionStart("startup");
      pause();
      const routing = extension.beforeAgentStart(undefined, "agent-message");
      await started.promise;
      const classChange = extension.runClassCommand("reviewer");
      await new Promise<void>((resolve) => setImmediate(resolve));
      release.resolve();
      await Promise.all([routing, classChange]);
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.3-flash" });
    } finally {
      release.resolve();
      extension.restore();
    }
  });

  it("tries the next normal candidate when a switch rejects for an agent message", async () => {
    let rejectNormalModel = false;
    const extension = withRecentHistory(
      {
        slotStore: slotStore({ zai: true, commandcode: true }).store,
        async beforeSetModel(model) {
          if (rejectNormalModel && model.id === normalModel.id)
            throw new Error("Cannot update model");
        },
      },
      { ageMinutes: 61 },
    );
    try {
      await extension.sessionStart("startup");
      const expected = await extension.beforeAgentStart("base");
      extension.context.model = { provider: "external", id: "other" };
      rejectNormalModel = true;

      assert.deepEqual(await extension.beforeAgentStart("base", "agent-message"), expected);
      assert.deepEqual(extension.selectedModels, [normalModel, normalModel, historyModel]);
      assert.deepEqual(extension.context.model, historyModel);
      assert.ok(
        extension.notifications.includes(
          `Could not apply model ${normalModel.provider}/${normalModel.id}.`,
        ),
      );
    } finally {
      extension.restore();
    }
  });

  it("checks queued images against the model selected for the first agent message", async () => {
    const { extension, started, release, pause } = pauseAgentMessageRouting({
      findModel: (provider, id) => ({
        provider,
        id,
        input: provider === historyModel.provider ? ["text", "image"] : ["text"],
      }),
    });
    try {
      extension.respondToChild(succeedChild);
      await extension.sessionStart("startup");
      pause();
      const routing = extension.beforeAgentStart(undefined, "agent-message");
      await started.promise;
      const queuedInput = extension.preflightInput(
        "queued image",
        "interactive",
        [{ type: "image", data: "AA==", mimeType: "image/png" }],
        "steer",
      );
      release.resolve();
      await routing;
      assert.deepEqual(await queuedInput, { action: "continue" });
    } finally {
      release.resolve();
      extension.restore();
    }
  });

  it.each(["new", "resume", "fork"])(
    "selects again on the first prompt after %s",
    async (reason) => {
      const free = { zai: true, commandcode: false };
      const { store } = slotStore(free);
      const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
      try {
        await extension.sessionStart("startup");
        await extension.input("prompt before the session switch");
        await extension.sessionShutdown();
        await extension.sessionStart(reason);
        assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.2" });
        free.zai = false;
        free.commandcode = true;

        await extension.input("first prompt after the session switch");
        assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
      } finally {
        extension.restore();
      }
    },
  );

  it.each([
    { source: "interactive", isIdle: true, streamingBehavior: "steer" },
    { source: "interactive", isIdle: false, streamingBehavior: "steer" },
    { source: "extension", isIdle: false, streamingBehavior: "followUp" },
    { source: "rpc", isIdle: false, streamingBehavior: undefined },
  ] as const)(
    "does not reselect for $source input (idle: $isIdle, streaming: $streamingBehavior)",
    async ({ source, isIdle, streamingBehavior }) => {
      const free = { zai: false, commandcode: true };
      const { store, checked } = slotStore(free);
      const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
      try {
        await extension.sessionStart();
        await extension.preflightInput("first prompt", "interactive");
        checked.length = 0;
        free.zai = true;
        free.commandcode = false;
        extension.context.isIdle = () => isIdle;

        await extension.preflightInput("queued prompt", source, undefined, streamingBehavior);
        assert.deepEqual(checked, []);
        assert.deepEqual(extension.selectedModels, [historyModel]);
        assert.deepEqual(extension.context.model, historyModel);
      } finally {
        extension.restore();
      }
    },
  );

  it("leaves input handling to run and does not reselect while restart blocks input", async () => {
    const free = { zai: false, commandcode: true };
    const { store, checked } = slotStore(free);
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    try {
      await extension.sessionStart();
      checked.length = 0;
      free.zai = true;
      free.commandcode = false;
      onBlockedRunInput(extension.events, () => true);

      await extension.preflightInput("Input during restart", "rpc");
      assert.deepEqual(checked, []);
      assert.deepEqual(extension.selectedModels, [historyModel]);
      assert.deepEqual(extension.context.model, historyModel);
    } finally {
      extension.restore();
    }
  });

  it("reselects a model for a new turn after unavailable candidates return", async () => {
    const { store, checked } = slotStore({ zai: false, commandcode: true });
    let candidatesAvailable = true;
    const extension = captureAgentsExtension(
      { config: limitsConfig },
      {
        slotStore: store,
        findModel: (provider, id) => (candidatesAvailable ? { provider, id } : undefined),
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("first prompt");
      checked.length = 0;

      candidatesAvailable = false;
      assert.deepEqual(await extension.input("not sent"), { action: "handled" });
      candidatesAvailable = true;
      assert.deepEqual(await extension.input("follow-up"), { action: "continue" });
      assert.deepEqual(checked, ["zai", "commandcode"]);
      assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
    } finally {
      extension.restore();
    }
  });

  it("利用枠切れによる切り替えでは空き優先を使わない", async () => {
    const { store, checked } = slotStore({ zai: false, commandcode: true });
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const startupModel = { provider: "commandcode", id: "gpt-5.6-luna" };
    try {
      await extension.sessionStart();
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [startupModel]);
      assert.deepEqual(checked, ["zai", "commandcode", "zai", "commandcode"]);

      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: startupModel.provider,
        model: startupModel.id,
        errorMessage: "insufficient_quota",
      });
      assert.deepEqual(extension.selectedModels, [
        startupModel,
        { provider: "zai", id: "glm-5.2" },
      ]);
      assert.deepEqual(checked, ["zai", "commandcode", "zai", "commandcode"]);
    } finally {
      extension.restore();
    }
  });

  it("セッション開始時に上限のある provider の wrapper を registry へ登録する", async () => {
    const { store } = slotStore({});
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const builtin = { id: "zai", stream: () => undefined, streamSimple: () => undefined };
    try {
      extension.registerBuiltinProvider("zai", builtin);
      await extension.sessionStart();
      const registered = extension.context.modelRegistry.getRegisteredNativeProvider("zai") as
        | { id: string; stream: unknown }
        | undefined;
      assert.ok(registered);
      assert.equal(registered.id, "zai");
      assert.equal(typeof registered.stream, "function");
      assert.equal(
        extension.context.modelRegistry.getRegisteredNativeProvider("commandcode"),
        undefined,
      );
      await extension.sessionStart("reload");
      assert.equal(extension.context.modelRegistry.getRegisteredNativeProvider("zai"), registered);
    } finally {
      extension.restore();
    }
  });

  it("他拡張の再登録で wrapper が外れたら before_agent_start で載せ直す", async () => {
    const { store } = slotStore({});
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const builtin = { id: "zai", stream: () => undefined, streamSimple: () => undefined };
    try {
      extension.registerBuiltinProvider("zai", builtin);
      await extension.sessionStart();
      const first = extension.context.modelRegistry.getRegisteredNativeProvider("zai");
      assert.ok(first);

      extension.context.modelRegistry.registerProvider("zai", {});
      assert.equal(extension.context.modelRegistry.getRegisteredNativeProvider("zai"), undefined);

      await extension.beforeAgentStart();
      const restored = extension.context.modelRegistry.getRegisteredNativeProvider("zai") as
        | { id: string }
        | undefined;
      assert.ok(restored);
      assert.equal(restored.id, "zai");
      assert.notEqual(restored, first);
    } finally {
      extension.restore();
    }
  });

  const slotWarning =
    "could not install the registry slot wrapper for zai: another extension wrapped the provider first";

  for (const selection of ["automatic", "manual"] as const) {
    it(`lets ${selection} prompts continue and warns once when the registry slot wrapper cannot be installed`, async () => {
      const { store } = slotStore({ zai: true });
      const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
      const foreign = new Proxy({ id: "zai", stream: () => undefined }, {});
      try {
        extension.registerNativeProvider("zai", foreign);
        await extension.sessionStart();
        if (selection === "manual") {
          await extension.modelSelect("set");
          extension.context.model = { provider: "zai", id: "glm-5.2" };
        }
        await extension.beforeAgentStart();
        await extension.beforeAgentStart();

        assert.notDeepEqual(await extension.input("hello"), { action: "handled" });
        assert.equal(extension.context.modelRegistry.getRegisteredNativeProvider("zai"), foreign);
        assert.deepEqual(
          extension.notificationEvents.filter(({ level }) => level !== "info"),
          [{ message: slotWarning, level: "warning" }],
        );
      } finally {
        extension.restore();
      }
    });
  }

  it("does not set an exit code or write to stderr when a registry wrapper cannot be installed without a UI", async () => {
    const { store } = slotStore({ zai: true });
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const stderr: string[] = [];
    const originalWrite = process.stderr.write;
    const originalExitCode = process.exitCode;
    process.stderr.write = ((chunk: Uint8Array | string) => {
      stderr.push(Buffer.from(chunk).toString());
      return true;
    }) as typeof process.stderr.write;
    try {
      extension.context.hasUI = false;
      extension.registerNativeProvider("zai", new Proxy({ id: "zai" }, {}));
      await extension.sessionStart();

      assert.notDeepEqual(await extension.input("hello"), { action: "handled" });

      assert.deepEqual(extension.notifications, []);
      assert.deepEqual(stderr, []);
      assert.equal(process.exitCode, originalExitCode);
    } finally {
      process.stderr.write = originalWrite;
      process.exitCode = originalExitCode ?? 0;
      extension.restore();
    }
  });

  it("does not block manual prompts for a proxied provider without a configured limit", async () => {
    const { store } = slotStore({});
    const extension = captureAgentsExtension({ config: limitsConfig }, { slotStore: store });
    const foreign = new Proxy({ id: "unlimited" }, {});
    try {
      extension.registerNativeProvider("unlimited", foreign);
      await extension.sessionStart();
      await extension.modelSelect("set");
      extension.context.model = { provider: "unlimited", id: "physical" };

      assert.notDeepEqual(await extension.input("hello"), { action: "handled" });

      assert.deepEqual(extension.notificationEvents, [
        { message: "agent model → zai/glm-5.2", level: "info" },
      ]);
      assert.equal(
        extension.context.modelRegistry.getRegisteredNativeProvider("unlimited"),
        foreign,
      );
    } finally {
      extension.restore();
    }
  });
});

describe("configured slash commands", () => {
  it("registers configured names without hardcoded aliases or argument completions", () => {
    const customConfig: AgentConfig = {
      ...config,
      defaultMode: "custom",
      modes: {
        custom: { analysis: [], reviewer: [] },
        nightly: { analysis: [], reviewer: [] },
      },
      agents: {
        manager: { ...config.agents.manager!, class: "analysis", subagents: ["reviewer"] },
        reviewer: config.agents.reviewer!,
      },
    };
    const extension = captureAgentsExtension({ config: customConfig });
    try {
      const registeredNames = [...extension.commands.keys()].sort();
      assert.deepEqual(registeredNames, [
        "agent:manager",
        "agent:reviewer",
        "class:analysis",
        "class:reviewer",
        "mode:custom",
        "mode:nightly",
        "retitle",
        "title",
      ]);
      assert.ok(
        [...extension.commandDefinitions.values()].every(
          (definition) => definition.getArgumentCompletions === undefined,
        ),
      );
    } finally {
      extension.restore();
    }
  });

  it.each([
    { input: "/mode", names: ["mode:standard", "mode:max", "mode:batch"] },
    { input: "/max", names: ["mode:max"] },
    { input: "/class", names: ["class:high", "class:middle", "class:low", "class:reviewer"] },
    { input: "/agent", names: ["agent:manager", "agent:worker", "agent:reviewer"] },
  ])(
    "discovers registered names through native completion for $input",
    async ({ input, names }) => {
      const extension = captureAgentsExtension({ config: modeConfig });
      try {
        const commands = [...extension.commandDefinitions].map(([name, definition]) => ({
          name,
          ...definition,
        }));
        const autocomplete = new CombinedAutocompleteProvider(commands, extension.context.cwd);
        const suggestions = await autocomplete.getSuggestions([input], 0, input.length, {
          signal: new AbortController().signal,
        });
        assert.ok(suggestions);
        const suggestedNames = suggestions.items.map((item) => item.value);
        assert.equal(suggestedNames.includes("class"), false);
        assert.equal(suggestedNames.includes("mode"), false);
        for (const name of names) assert.ok(suggestedNames.includes(name), `command: ${name}`);
        if (input === "/max") {
          const selected = suggestions.items.find((item) => item.value === "mode:max")!;
          const completed = autocomplete.applyCompletion(
            [input],
            0,
            input.length,
            selected,
            suggestions.prefix,
          );
          assert.deepEqual(completed.lines, ["/mode:max "]);
          assert.equal(extension.commands.has("max"), false);
          assert.equal(extension.commands.has("standard"), false);
        }
      } finally {
        extension.restore();
      }
    },
  );

  it.each([
    { name: "high", model: { provider: "openai-codex", id: "astra" } },
    { name: "low", model: { provider: "openai-codex", id: "sol" } },
    { name: "reviewer", model: { provider: "max-reviewer", id: "image" } },
  ])("applies /class:$name while retaining the agent and mode", async ({ name, model }) => {
    const extension = captureAgentsExtension(
      { config: modeConfig },
      { flags: { agent: "worker", max: true } },
    );
    try {
      await extension.sessionStart("startup");
      const tools = extension.activeTools.slice();
      const prompt = await extension.beforeAgentStart("base");
      await extension.modelSelect("set");
      extension.context.model = { provider: "external", id: "manual" };
      await extension.commands.get(`class:${name}`)!("", extension.context);
      assert.deepEqual(extension.context.model, model);
      assert.equal(extension.agentStatus(), `🤖 agent: worker (max) | 💎 class: ${name} (manual)`);
      assert.deepEqual(extension.activeTools, tools);
      assert.deepEqual(await extension.beforeAgentStart("base"), prompt);
      assert.deepEqual(extension.sentMessages, []);
      assert.deepEqual(
        extension.classChangeRequests.map((request: any) => request.class),
        [name],
      );
      await extension.input("automatic routing resumes");
      assert.deepEqual(extension.context.model, model);
    } finally {
      extension.restore();
    }
  });

  it.each([
    { name: "standard", model: { provider: "standard", id: "high" } },
    { name: "max", model: { provider: "openai-codex", id: "astra" } },
    { name: "batch", model: { provider: "batch", id: "high" } },
  ])("applies /mode:$name while retaining the agent and class", async ({ name, model }) => {
    const extension = captureAgentsExtension(
      { config: modeConfig },
      { flags: { agent: "worker", class: "high", max: true } },
    );
    try {
      await extension.sessionStart("startup");
      const tools = extension.activeTools.slice();
      const prompt = await extension.beforeAgentStart("base");
      await extension.modelSelect("set");
      extension.context.model = { provider: "external", id: "manual" };
      await extension.commands.get(`mode:${name}`)!("", extension.context);
      assert.deepEqual(extension.context.model, model);
      const agentLine = name === "standard" ? "🤖 agent: worker" : `🤖 agent: worker (${name})`;
      assert.equal(extension.agentStatus(), `${agentLine} | 💎 class: high (manual)`);
      assert.deepEqual(extension.activeTools, tools);
      assert.deepEqual(await extension.beforeAgentStart("base"), prompt);
      assert.deepEqual(extension.sentMessages, []);
      assert.equal(extension.notifications.at(-1), `agent mode → ${name}`);
      await extension.input("automatic routing resumes");
      assert.deepEqual(extension.context.model, model);
    } finally {
      extension.restore();
    }
  });

  it.each(["class:middle", "mode:standard"])("preserves cooldowns through /%s", async (name) => {
    const extension = captureAgentsExtension({ config: modeConfig });
    try {
      await extension.sessionStart("startup");
      await extension.messageEnd({
        role: "assistant",
        provider: "zai",
        model: "glm-5.2",
        stopReason: "error",
        errorMessage: "usage limit reached",
      });
      await extension.modelSelect("set");
      extension.context.model = { provider: "external", id: "manual" };
      await extension.commands.get(name)!("", extension.context);
      assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
    } finally {
      extension.restore();
    }
  });

  it("awaits named mode and class changes in the shared routing queue", async () => {
    let block = false;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const extension = captureAgentsExtension(
      { config: modeConfig },
      {
        async beforeSetModel() {
          if (!block) return;
          block = false;
          started.resolve();
          await release.promise;
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      block = true;
      let completed = false;
      const mode = extension.commands.get("mode:max")!("", extension.context).then(() => {
        completed = true;
      });
      await started.promise;
      const classChange = extension.commands.get("class:low")!("", extension.context);
      assert.equal(completed, false);
      assert.equal(extension.notifications.includes("agent mode → max"), false);
      release.resolve();
      await Promise.all([mode, classChange]);
      assert.deepEqual(extension.selectedModels.slice(-2), [
        { provider: "openai-codex", id: "astra" },
        { provider: "openai-codex", id: "sol" },
      ]);
    } finally {
      release.resolve();
      extension.restore();
    }
  });

  it.each(["class:low", "mode:max"])("ignores /%s after cancellation", async (name) => {
    const controller = new AbortController();
    const extension = captureAgentsExtension({ config: modeConfig }, { signal: controller.signal });
    try {
      await extension.sessionStart("startup");
      const selectedModels = extension.selectedModels.slice();
      const notifications = extension.notifications.slice();
      controller.abort();
      await extension.commands.get(name)!("", extension.context);
      assert.deepEqual(extension.selectedModels, selectedModels);
      assert.deepEqual(extension.notifications, notifications);
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (auto)");
    } finally {
      extension.restore();
    }
  });
});

describe("mode selection", () => {
  it("registers startup flags and configured mode commands", () => {
    const extension = captureAgentsExtension({ config: modeConfig });
    try {
      assert.deepEqual(extension.registeredFlags, ["agent", "class", "max"]);
      assert.equal(extension.registeredFlagDefinitions.get("max")?.type, "boolean");
      assert.equal(extension.commands.has("mode"), false);
      assert.equal(extension.commands.has("mode:missing"), false);
      assert.equal(extension.commands.has("mode:max"), true);
      assert.equal(extension.registeredFlags.includes("mode"), false);
      assert.equal(extension.registeredFlags.includes("agent-mode"), false);
    } finally {
      extension.restore();
    }
  });

  it.each([
    { name: "default", flags: {}, inheritedMode: undefined, provider: "zai", id: "glm-5.2" },
    {
      name: "max flag",
      flags: { max: true },
      inheritedMode: undefined,
      provider: "openai-codex",
      id: "astra",
    },
    {
      name: "max over inheritance",
      flags: { max: true },
      inheritedMode: "batch",
      provider: "openai-codex",
      id: "astra",
    },
    {
      name: "named inheritance",
      flags: {},
      inheritedMode: "batch",
      provider: "batch",
      id: "middle",
    },
    {
      name: "false max flag",
      flags: { max: false },
      inheritedMode: "batch",
      provider: "batch",
      id: "middle",
    },
    {
      name: "invalid inheritance",
      flags: {},
      inheritedMode: "missing",
      provider: "zai",
      id: "glm-5.2",
    },
  ])("selects the initial mode using $name", async ({ flags, inheritedMode, provider, id }) => {
    const extension = captureAgentsExtension({ config: modeConfig }, { flags, inheritedMode });
    try {
      await extension.sessionStart("startup");
      await extension.input("run");
      assert.deepEqual(extension.context.model, { provider, id });
    } finally {
      extension.restore();
    }
  });

  it("uses a configured named default mode", async () => {
    const extension = captureAgentsExtension({ config: { ...modeConfig, defaultMode: "batch" } });
    try {
      await extension.sessionStart("startup");
      await extension.input("run");
      assert.deepEqual(extension.context.model, { provider: "batch", id: "middle" });
    } finally {
      extension.restore();
    }
  });

  it.each(["standard", "batch"] as const)(
    "shows the mode in the agent line only when it differs from defaultMode %s",
    async (defaultMode) => {
      const extension = captureAgentsExtension({
        config: { ...modeConfig, defaultMode },
      });
      try {
        await extension.sessionStart("startup");
        assert.equal(extension.agentStatus()?.split(" | ")[0], "🤖 agent: manager");
        await extension.runModeCommand("max");
        assert.equal(extension.agentStatus()?.split(" | ")[0], "🤖 agent: manager (max)");
        await extension.runModeCommand(defaultMode);
        assert.equal(extension.agentStatus()?.split(" | ")[0], "🤖 agent: manager");
      } finally {
        extension.restore();
      }
    },
  );

  it("ignores an unavailable max flag and then uses valid inheritance", async () => {
    const extension = captureAgentsExtension(
      {
        config: {
          ...modeConfig,
          modes: { standard: modeConfig.modes.standard!, batch: modeConfig.modes.batch! },
        },
      },
      { flags: { max: true }, inheritedMode: "batch" },
    );
    try {
      await extension.sessionStart("startup");
      await extension.input("run");
      assert.deepEqual(extension.context.model, { provider: "batch", id: "middle" });
      assert.deepEqual(extension.notificationEvents[0], {
        message: "unknown mode flag: max",
        level: "warning",
      });
    } finally {
      extension.restore();
    }
  });

  it("selects agent, class, and mode flags independently", async () => {
    const extension = captureAgentsExtension(
      { config: modeConfig },
      {
        flags: { agent: "worker", class: "high", max: true },
      },
    );
    try {
      await extension.sessionStart("startup");
      await extension.input("run");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "astra" });
      assert.equal(extension.agentStatus(), "🤖 agent: worker (max) | 💎 class: high (auto)");
      assert.deepEqual(extension.activeTools.at(-1), ["bash", "subagent"]);
    } finally {
      extension.restore();
    }
  });

  it("preserves the agent, class, tools, and prompt when switching modes", async () => {
    const extension = captureAgentsExtension({ config: modeConfig });
    try {
      await extension.sessionStart("startup");
      await extension.runClassCommand("low");
      const tools = extension.activeTools.slice();
      const prompt = await extension.beforeAgentStart("base");
      await extension.runModeCommand("max");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "sol" });
      assert.equal(extension.agentStatus(), "🤖 agent: manager (max) | 💎 class: low (manual)");
      assert.deepEqual(extension.activeTools, tools);
      assert.deepEqual(await extension.beforeAgentStart("base"), prompt);
      assert.equal(extension.notifications.at(-1), "agent mode → max");
    } finally {
      extension.restore();
    }
  });

  it("clears manual selection even when the current mode is selected again", async () => {
    const extension = captureAgentsExtension({ config: modeConfig }, { flags: { max: true } });
    try {
      await extension.sessionStart("startup");
      await extension.modelSelect("set");
      extension.context.model = { provider: "external", id: "manual" };
      await extension.runModeCommand("max");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "astra" });
      await extension.input("next");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "astra" });
    } finally {
      extension.restore();
    }
  });

  it.each([
    { name: "standard", model: { provider: "zai", id: "glm-5.2" } },
    { name: "max", model: { provider: "openai-codex", id: "astra" } },
    { name: "batch", model: { provider: "batch", id: "middle" } },
  ])("selects /mode:$name without a UI", async ({ name, model }) => {
    const extension = captureAgentsExtension({ config: modeConfig });
    try {
      extension.context.hasUI = false;
      await extension.sessionStart("startup");
      await extension.modelSelect("set");
      extension.context.model = { provider: "external", id: "manual" };
      await extension.runModeCommand(name);
      assert.deepEqual(extension.context.model, model);
      const agentLine = name === "standard" ? "🤖 agent: manager" : `🤖 agent: manager (${name})`;
      assert.equal(extension.agentStatus(), `${agentLine} | 💎 class: middle (manual)`);
      assert.deepEqual(extension.notifications, []);
    } finally {
      extension.restore();
    }
  });

  it("notifies mode completion when the selected model does not change", async () => {
    const extension = captureAgentsExtension({
      config: {
        ...modeConfig,
        modes: { ...modeConfig.modes, max: modeConfig.modes.standard! },
      },
    });
    try {
      await extension.sessionStart("startup");
      await extension.input("first");
      const count = extension.selectedModels.length;
      await extension.runModeCommand("max");
      assert.equal(extension.selectedModels.length, count);
      assert.equal(extension.notifications.at(-1), "agent mode → max");
      assert.equal(extension.agentStatus(), "🤖 agent: manager (max) | 💎 class: middle (manual)");
    } finally {
      extension.restore();
    }
  });

  it("awaits mode application and serializes it with class changes", async () => {
    let block = false;
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const extension = captureAgentsExtension(
      { config: modeConfig },
      {
        async beforeSetModel() {
          if (!block) return;
          block = false;
          started.resolve();
          await release.promise;
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      block = true;
      let completed = false;
      const mode = extension.runModeCommand("max").then(() => {
        completed = true;
      });
      await started.promise;
      const classChange = extension.runClassCommand("low");
      assert.equal(completed, false);
      assert.equal(extension.notifications.includes("agent mode → max"), false);
      release.resolve();
      await Promise.all([mode, classChange]);
      assert.deepEqual(extension.selectedModels.slice(-2), [
        { provider: "openai-codex", id: "astra" },
        { provider: "openai-codex", id: "sol" },
      ]);
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "sol" });
    } finally {
      release.resolve();
      extension.restore();
    }
  });

  it("preserves mode while switching agents and applies the model before follow-up", async () => {
    const extension = captureAgentsExtension({ config: modeConfig });
    try {
      await extension.sessionStart("startup");
      await extension.runModeCommand("max");
      await extension.runCommand("worker", "continue work");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "sol" });
      assert.deepEqual(extension.sentMessages, [{ content: "continue work" }]);
      await extension.runCommand("manager");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "astra" });
      await extension.runClassCommand("reviewer");
      assert.deepEqual(extension.context.model, { provider: "max-reviewer", id: "image" });
    } finally {
      extension.restore();
    }
  });

  it("propagates the class change error if no replacement can be applied", async () => {
    const failure = new Error("Model application failed");
    const extension = captureAgentsExtension(
      { config: modeConfig },
      {
        flags: { agent: "main", max: true },
        async beforeSetModel(model) {
          if (model.id === "sol") throw failure;
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      await assert.rejects(extension.requestClassChange("low"), (error) => error === failure);
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "astra" });
    } finally {
      extension.restore();
    }
  });

  it("preserves mode for class change events", async () => {
    const extension = captureAgentsExtension(
      { config: modeConfig },
      { flags: { agent: "main", max: true } },
    );
    try {
      await extension.sessionStart("startup");
      assert.equal(await extension.requestClassChange("low"), "applied");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "sol" });
      assert.equal(extension.agentStatus(), "🤖 agent: main (max) | 💎 class: low (agent)");
    } finally {
      extension.restore();
    }
  });
});

describe("mode lifecycle", () => {
  for (const reason of ["startup", "new", "resume", "fork"]) {
    for (const [options, expected, agentLine] of [
      [{}, { provider: "zai", id: "glm-5.2" }, "🤖 agent: manager"],
      [
        { flags: { max: true } },
        { provider: "openai-codex", id: "astra" },
        "🤖 agent: manager (max)",
      ],
      [
        { inheritedMode: "batch" },
        { provider: "batch", id: "middle" },
        "🤖 agent: manager (batch)",
      ],
    ] as const) {
      it(`applies the initial mode on ${reason} and reselects before the first prompt: ${expected.provider}`, async () => {
        const before = captureAgentsExtension({ config: modeConfig }, options);
        let after: ReturnType<typeof captureAgentsExtension> | undefined;
        try {
          await before.sessionStart("startup");
          await before.runModeCommand(expected.provider === "batch" ? "max" : "batch");
          await before.modelSelect("set");
          await before.sessionShutdown();
          after = captureAgentsExtension({ config: modeConfig }, options);
          await after.sessionStart(reason);
          assert.deepEqual(after.selectedModels, [expected]);
          assert.deepEqual(after.context.model, expected);
          assert.equal(after.agentStatus(), `${agentLine} | 💎 class: middle (auto)`);

          after.context.model = { provider: "external", id: "other" };
          await after.input("automatic routing is active");
          assert.deepEqual(after.selectedModels, [expected, expected]);
          assert.deepEqual(after.context.model, expected);
        } finally {
          after?.restore();
          before.restore();
        }
      });
    }
  }

  it("restores mode, class, manual state, and cooldown without applying a model on reload", async () => {
    const before = captureAgentsExtension({ config: modeConfig });
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.runModeCommand("max");
      await before.runClassCommand("low");
      await before.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "openai-codex",
        model: "sol",
        errorMessage: "insufficient_quota: You exceeded your current quota",
      });
      await before.modelSelect("set");
      await before.sessionShutdown();
      after = captureAgentsExtension({ config: modeConfig }, { inheritedMode: "batch" });
      after.context.model = { provider: "external", id: "manual" };
      await after.sessionStart("reload");
      assert.deepEqual(after.selectedModels, []);
      assert.equal(after.agentStatus(), "🤖 agent: manager (max) | 💎 class: low (manual)");
      await after.input("keep the manual model");
      assert.deepEqual(after.context.model, { provider: "external", id: "manual" });
      await after.runModeCommand("max");
      assert.deepEqual(after.selectedModels, []);
      assert.ok(
        after.notifications.includes(
          `no available model for agent manager: class low; ${fallbackNotRegistered}`,
        ),
      );
      await after.runModeCommand("standard");
      assert.deepEqual(after.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("uses defaultMode when the saved mode and its recent model disappear on reload", async () => {
    const before = captureAgentsExtension({ config: modeConfig });
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.runModeCommand("max");
      await before.input("before reload");
      const previousModel = before.context.model!;
      assert.deepEqual(previousModel, { provider: "openai-codex", id: "astra" });
      const recordedAtMs = Date.now();
      await before.sessionShutdown();
      after = captureAgentsExtension(
        {
          config: {
            ...modeConfig,
            defaultMode: "batch",
            modes: { standard: modeConfig.modes.standard!, batch: modeConfig.modes.batch! },
          },
        },
        { flags: { max: true }, inheritedMode: "standard" },
      );
      after.context.model = previousModel;
      after.setRoutingHistory(recordedAtMs - 1, [routingResponse(previousModel, recordedAtMs)]);
      await after.sessionStart("reload");
      assert.deepEqual(after.selectedModels, []);
      await after.input("prompt after reload");
      assert.deepEqual(after.context.model, { provider: "batch", id: "middle" });
      await after.runClassCommand("high");
      assert.deepEqual(after.context.model, { provider: "batch", id: "high" });
    } finally {
      after?.restore();
      before.restore();
    }
  });
});

describe("mode routing boundaries", () => {
  it("shares a model cooldown across modes", async () => {
    const extension = captureAgentsExtension({
      config: {
        ...modeConfig,
        modes: {
          ...modeConfig.modes,
          max: {
            ...modeConfig.modes.max!,
            middle: [
              { provider: "zai", model: "glm-5.2" },
              { provider: "openai-codex", model: "astra" },
            ],
          },
        },
      },
    });
    try {
      await extension.sessionStart("startup");
      await extension.messageEnd({
        role: "assistant",
        provider: "zai",
        model: "glm-5.2",
        stopReason: "error",
        errorMessage: "usage limit reached",
      });
      await extension.runModeCommand("max");
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "astra" });
      await extension.runModeCommand("standard");
      assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
    } finally {
      extension.restore();
    }
  });

  it.each(["missing", "failed", "cooldown"])(
    "does not fall back to another mode or class after %s candidates",
    async (failure) => {
      const extension = captureAgentsExtension(
        { config: modeConfig },
        {
          flags: { max: true },
          findModel: (provider, id) =>
            failure === "missing" && provider === "openai-codex" ? undefined : { provider, id },
          setModelSucceeds: failure !== "failed",
        },
      );
      try {
        extension.context.model = { provider: "external", id: "kept" };
        await extension.sessionStart("startup");
        if (failure === "cooldown")
          await extension.messageEnd({
            role: "assistant",
            stopReason: "error",
            provider: "openai-codex",
            model: "astra",
            errorMessage: "insufficient_quota",
          });
        extension.context.model = { provider: "external", id: "kept" };
        const result = await extension.input("no cross-mode fallback");
        assert.deepEqual(result, { action: "handled" });
        assert.ok(
          extension.selectedModels.every(
            (model) => (model as { provider: string }).provider === "openai-codex",
          ),
        );
        assert.deepEqual(extension.notificationEvents.at(-1), {
          message: `no available model for agent manager: class middle; ${fallbackNotRegistered}`,
          level: "error",
        });
      } finally {
        extension.restore();
      }
    },
  );

  it("reports unavailable max candidates to stderr in a non-UI prompt", async () => {
    const extension = captureAgentsExtension(
      { config: modeConfig },
      { flags: { max: true }, findModel: () => undefined },
    );
    const previousExitCode = process.exitCode;
    const previousWrite = process.stderr.write;
    let stderr = "";
    process.stderr.write = ((chunk: string) => {
      stderr += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      extension.context.hasUI = false;
      await extension.sessionStart("startup");
      assert.deepEqual(await extension.input("cannot run"), { action: "handled" });
      assert.match(stderr, /no available model for agent manager: class middle/);
      assert.equal(process.exitCode, 1);
      assert.deepEqual(extension.notifications, []);
    } finally {
      process.stderr.write = previousWrite;
      process.exitCode = previousExitCode ?? 0;
      extension.restore();
    }
  });

  it.each([
    { manual: false, withBackup: false, expectedProvider: "fallback" },
    { manual: true, withBackup: false, expectedProvider: "openai-codex" },
    { manual: true, withBackup: true, expectedProvider: "backup" },
  ])(
    "resolves LATEST and applies usage rules to rate-limit fallback (manual=$manual, backup=$withBackup)",
    async ({ manual, withBackup, expectedProvider }) => {
      let queries = 0;
      const extension = captureAgentsExtension(
        {
          config: {
            ...modeConfig,
            modes: {
              ...modeConfig.modes,
              max: {
                ...modeConfig.modes.max!,
                middle: [
                  {
                    provider: "openai-codex",
                    model: "gpt-<LATEST>-astra",
                    settings: { score: compileScore('providers["openai-codex"].urgency') },
                  },
                  {
                    provider: "fallback",
                    model: "local",
                    settings: { score: compileScore('providers["fallback"].urgency') },
                  },
                  ...(withBackup
                    ? [
                        {
                          provider: "backup",
                          model: "local",
                          settings: { score: compileScore("1.5") },
                        },
                      ]
                    : []),
                ],
              },
            },
          },
        },
        {
          flags: { max: true },
          models: [
            { provider: "openai-codex", id: "gpt-6.1-astra" },
            { provider: "openai-codex", id: "gpt-6.2-astra" },
          ],
          async executeUsage() {
            queries++;
            return {
              exitCode: 0,
              stdout: usageFixture([
                { provider: "openai-codex", long: 50, remainingFraction: 0.5 },
                {
                  provider: "fallback",
                  short: manual ? 0 : null,
                  long: 100,
                  remainingFraction: 0.8,
                },
              ]),
            };
          },
        },
      );
      try {
        await extension.sessionStart("startup");
        assert.equal(queries, 1);
        await extension.input("start");
        assert.deepEqual(extension.context.model, {
          provider: "openai-codex",
          id: "gpt-6.2-astra",
        });
        assert.equal(queries, 2);
        if (manual) await extension.modelSelect("set");
        const replacement = await extension.messageEnd({
          role: "assistant",
          provider: "openai-codex",
          model: "gpt-6.2-astra",
          stopReason: "error",
          errorMessage: "insufficient_quota",
        });
        assert.equal(extension.context.model?.provider, expectedProvider);
        assert.equal(queries, 3);
        if (expectedProvider === "openai-codex") {
          assert.equal(replacement, undefined);
          assert.deepEqual(extension.notificationEvents.at(-1), {
            message: `rate limited on openai-codex/gpt-6.2-astra; no fallback available: ${fallbackNotRegistered}\ninsufficient_quota\nResend your message to retry.`,
            level: "error",
          });
        } else {
          assert.equal(replacement, undefined);
        }
      } finally {
        extension.restore();
      }
    },
  );

  it("queries usage for a single max candidate on each resolution", async () => {
    let queries = 0;
    const extension = captureAgentsExtension(
      { config: modeConfig },
      {
        flags: { max: true },
        async executeUsage() {
          queries++;
          return { exitCode: 0, stdout: "[]" };
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      assert.equal(queries, 1);
      await extension.runClassCommand("low");
      assert.equal(queries, 2);
      await extension.input("next");
      assert.equal(queries, 3);
      assert.deepEqual(extension.context.model, { provider: "openai-codex", id: "sol" });
    } finally {
      extension.restore();
    }
  });
});

describe("mode inheritance", () => {
  it.each(["new", "resume", "fork"])(
    "passes named mode through the child environment for %s",
    async (kind) => {
      const directory = mkdtempSync(join(tmpdir(), "agent-mode-child-"));
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = directory;
      const extension = captureAgentsExtension({ config: modeConfig });
      extension.respondToChild(succeedChild);
      try {
        const sessionDir = join(parentSessionDir(), "subagents");
        mkdirSync(sessionDir, { recursive: true });
        const sessionFile = join(sessionDir, "2026-10-22T08-00-00-123Z_previous.jsonl");
        writeFileSync(sessionFile, "");
        await extension.sessionStart("startup");
        await extension.runModeCommand("batch");
        await extension.runClassCommand("high");
        await extension.executeSubagent({
          agent: "worker",
          task: "work",
          ...(kind === "new" ? {} : { session: sessionFile, fork: kind === "fork" }),
        });
        const spawn = extension.spawnCalls[0]!;
        assert.equal(spawn.env?.PI_AGENT_MODE, "batch");
        assert.equal(spawn.env?.PI_AGENT_NAME, "worker");
        assert.equal(spawn.env?.PI_SUBAGENT_SESSION_DIR, sessionDir);
        assert.equal(spawn.args[spawn.args.indexOf("--mode") + 1], "json");
        assert.equal(spawn.args.includes("--max"), false);
        assert.equal(spawn.args.includes("--agent-mode"), false);
        assert.equal(spawn.args.includes("--class"), false);
        assert.equal(spawn.args.includes("--model"), false);
        if (kind !== "new")
          assert.equal(
            spawn.args[spawn.args.indexOf(kind === "fork" ? "--fork" : "--session") + 1],
            sessionFile,
          );
        const child = captureAgentsExtension(
          { config: modeConfig },
          { flags: { agent: "worker" }, inheritedMode: spawn.env?.PI_AGENT_MODE },
        );
        try {
          await child.sessionStart("startup");
          await child.input("work");
          assert.deepEqual(child.context.model, { provider: "batch", id: "low" });
          assert.equal(child.agentStatus(), "🤖 agent: worker (batch) | 💎 class: low (auto)");
        } finally {
          child.restore();
        }
      } finally {
        extension.restore();
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("captures mode before waiting for a child slot", async () => {
    const extension = captureAgentsExtension({ config: modeConfig });
    const executions: Array<Promise<unknown>> = [];
    try {
      await extension.sessionStart("startup");
      executions.push(extension.executeSubagent({ agent: "worker", task: "first" }));
      executions.push(extension.executeSubagent({ agent: "worker", task: "second" }));
      executions.push(extension.executeSubagent({ agent: "worker", task: "waiting" }));
      assert.equal(extension.spawnCalls.length, 2);
      await extension.runModeCommand("max");
      assert.deepEqual(
        extension.spawnCalls.map((call) => call.env?.PI_AGENT_MODE),
        ["standard", "standard"],
      );
      succeedChild(extension.children[0]!);
      await executions[0];
      assert.equal(extension.spawnCalls[2]?.env?.PI_AGENT_MODE, "standard");
      succeedChild(extension.children[1]!);
      succeedChild(extension.children[2]!);
      await Promise.all(executions);
      extension.respondToChild(succeedChild);
      await extension.executeSubagent({ agent: "worker", task: "after mode change" });
      assert.equal(extension.spawnCalls[3]?.env?.PI_AGENT_MODE, "max");
    } finally {
      for (const child of extension.children) succeedChild(child);
      await Promise.allSettled(executions);
      extension.restore();
    }
  });

  it("passes the effective mode to an explicit reviewer subagent call", async () => {
    const extension = captureAgentsExtension({ config: modeConfig });
    extension.respondToChild(succeedChild);
    try {
      await extension.sessionStart("startup");
      await extension.runModeCommand("max");
      const result = await extension.executeSubagent({
        agent: "reviewer",
        task: "Review the test output.",
      });
      assert.notEqual(result.isError, true);
      assert.equal(extension.spawnCalls[0]?.env?.PI_AGENT_MODE, "max");
      assert.equal(extension.spawnCalls[0]?.env?.PI_AGENT_NAME, "reviewer");
      await new Promise((resolve) => setImmediate(resolve));
      const reviewer = captureAgentsExtension(
        { config: modeConfig },
        {
          flags: { agent: "reviewer" },
          inheritedMode: extension.spawnCalls[0]?.env?.PI_AGENT_MODE,
        },
      );
      try {
        await reviewer.sessionStart("startup");
        await reviewer.input("inspect");
        assert.deepEqual(reviewer.context.model, { provider: "max-reviewer", id: "image" });
      } finally {
        reviewer.restore();
      }
    } finally {
      extension.restore();
    }
  });
});

describe("class 選択", () => {
  it("switches the effective class, model, and widget through /class:low", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runClassCommand("low");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (manual)");
      assert.deepEqual(extension.selectedModels.at(-1), {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.ok(extension.notifications.includes("agent model → commandcode/gpt-5.6-luna"));
    } finally {
      extension.restore();
    }
  });

  it("releases manual model selection through /class:low", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.modelSelect("set");
      extension.context.model = { provider: "external", id: "manual" };
      await extension.runClassCommand("low");
      assert.deepEqual(extension.context.model, {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      await extension.input("hello");
      assert.deepEqual(extension.context.model, {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
    } finally {
      extension.restore();
    }
  });

  it("registers only configured class commands", () => {
    const extension = captureAgentsExtension();
    try {
      assert.equal(extension.commands.has("class"), false);
      assert.equal(extension.commands.has("class:nope"), false);
      const classCommands = [...extension.commands.keys()].filter((name) =>
        name.startsWith("class:"),
      );
      assert.deepEqual(classCommands, ["class:middle", "class:low", "class:reviewer"]);
    } finally {
      extension.restore();
    }
  });

  it("selects /class:low without a UI", async () => {
    const extension = captureAgentsExtension();
    try {
      extension.context.hasUI = false;
      await extension.sessionStart();
      await extension.runClassCommand("low");
      assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (manual)");
      assert.deepEqual(extension.notifications, []);
    } finally {
      extension.restore();
    }
  });

  it("--class フラグで初期 class を指定できる", async () => {
    const extension = captureAgentsExtension({ config }, { flags: { class: "low" } });
    try {
      await extension.sessionStart();
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (auto)");
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [{ provider: "commandcode", id: "gpt-5.6-luna" }]);
    } finally {
      extension.restore();
    }
  });

  it("--class と --agent は併用でき、agent と class は独立に選ばれる", async () => {
    const extension = captureAgentsExtension(
      { config },
      { flags: { agent: "chat", class: "middle" } },
    );
    try {
      await extension.sessionStart();
      assert.equal(extension.agentStatus(), "🤖 agent: chat | 💎 class: middle (auto)");
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      extension.restore();
    }
  });

  it("--class に未定義の値は warning で無視し既定 class で開始する", async () => {
    const extension = captureAgentsExtension({ config }, { flags: { class: "nope" } });
    try {
      await extension.sessionStart();
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (auto)");
      await extension.input("hello");
      assert.deepEqual(extension.notificationEvents.at(-2), {
        message: "unknown class flag: nope",
        level: "warning",
      });
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      extension.restore();
    }
  });

  it("preserves the model and warns when /class:low has no available candidate", async () => {
    const extension = captureAgentsExtension({ config }, { findModel: () => undefined });
    try {
      extension.context.model = { provider: "external", id: "kept" };
      await extension.sessionStart();
      await extension.runClassCommand("low");
      assert.deepEqual(extension.notificationEvents.at(-1), {
        message: `no available model for agent manager: class low; ${fallbackNotRegistered}`,
        level: "warning",
      });
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (manual)");
      assert.deepEqual(extension.context.model, { provider: "external", id: "kept" });
    } finally {
      extension.restore();
    }
  });

  it("/agent 切り替えで実効 class は切替先 agent の既定 class に戻る", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runClassCommand("low");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (manual)");
      await extension.runCommand("chat");
      assert.equal(extension.agentStatus(), "🤖 agent: chat | 💎 class: low (manual)");
      await extension.runCommand("manager");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
      assert.deepEqual(extension.selectedModels.at(-1), { provider: "zai", id: "glm-5.2" });
    } finally {
      extension.restore();
    }
  });

  it("/new では実効 class を初期 class に戻す", async () => {
    const extension = captureAgentsExtension({ config }, { flags: { class: "low" } });
    try {
      await extension.sessionStart("startup");
      await extension.runClassCommand("middle");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
      await extension.sessionStart("new");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (auto)");
      await extension.input("hello");
      assert.deepEqual(extension.selectedModels.at(-1), {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
    } finally {
      extension.restore();
    }
  });

  it("/resume では実効 class を初期 class に戻す", async () => {
    const extension = captureAgentsExtension({ config }, { flags: { class: "low" } });
    try {
      await extension.sessionStart("startup");
      await extension.runClassCommand("middle");
      await extension.sessionStart("resume");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (auto)");
    } finally {
      extension.restore();
    }
  });

  it("/reload では実効 class を維持する", async () => {
    const before = captureAgentsExtension({ config }, { flags: { class: "low" } });
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.runClassCommand("middle");
      await before.sessionShutdown();

      after = captureAgentsExtension({ config }, { flags: { class: "low" } });
      await after.sessionStart("reload");
      assert.equal(after.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
      assert.equal(after.selectedModels.length, 0);
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("/reload 後に実効 class が設定から消えていたら既定 class へ戻す", async () => {
    const before = captureAgentsExtension();
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.runClassCommand("low");
      await before.sessionShutdown();

      const reducedConfig: AgentConfig = {
        default: "manager",
        defaultMode: "standard",
        fallbackModel: unavailableFallbackModel,
        modes: {
          standard: {
            middle: config.modes.standard!.middle!,
            reviewer: config.modes.standard!.reviewer!,
          },
        },
        agents: { manager: config.agents.manager! },
      };
      after = captureAgentsExtension({ config: reducedConfig });
      await after.sessionStart("reload");
      assert.equal(after.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("最初のプロンプトは実効 class の候補から選ぶ", async () => {
    const extension = captureAgentsExtension({ config }, { flags: { class: "low" } });
    try {
      await extension.sessionStart("startup");
      await extension.input("hello");
      assert.deepEqual(extension.context.model, {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: low (auto)");
    } finally {
      extension.restore();
    }
  });

  it("利用枠切れのフォールバックは実効 class 内の次候補へ切り替える", async () => {
    const twoCandidateLow: AgentConfig = {
      ...config,
      defaultMode: "standard",
      modes: {
        standard: {
          ...config.modes.standard!,
          low: [
            { provider: "commandcode", model: "gpt-5.6-luna" },
            { provider: "zai", model: "glm-5.2" },
          ],
        },
      },
    };
    const extension = captureAgentsExtension(
      { config: twoCandidateLow },
      { flags: { class: "low" } },
    );
    try {
      await extension.sessionStart("startup");
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: "insufficient_quota",
      });
      assert.equal(replacement, undefined);
      assert.deepEqual(extension.selectedModels.at(-1), { provider: "zai", id: "glm-5.2" });
    } finally {
      extension.restore();
    }
  });

  it("preserves cooldowns when switching named classes", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: "insufficient_quota",
      });
      await extension.runClassCommand("low");
      await extension.runClassCommand("middle");
      // cooldown 中の commandcode は候補から除外され続けるため、class 切り替えで setModel は発生しない
      assert.deepEqual(extension.selectedModels, [
        { provider: "zai", id: "glm-5.2" },
        { provider: "zai", id: "glm-5.2" },
      ]);
    } finally {
      extension.restore();
    }
  });
});

describe("手動モデル選択", () => {
  it("ユーザーの model_select で手動状態になり、表示に (manual) を付ける", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.modelSelect("set");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
    } finally {
      extension.restore();
    }
  });

  it("手動状態はプロンプト送信前の再評価を行わない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.modelSelect("set");
      extension.context.model = { provider: "zai", id: "other" };
      const modelCountBefore = extension.selectedModels.length;
      await extension.input("hello");
      assert.equal(extension.selectedModels.length, modelCountBefore);
    } finally {
      extension.restore();
    }
  });

  it("restore 由来の model_select は手動状態にしない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.modelSelect("restore");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (auto)");
    } finally {
      extension.restore();
    }
  });

  it("main の model_select は画像対応モデルも受け入れて手動状態にする", async () => {
    const extension = captureAgentsExtension(
      {
        config: {
          ...config,
          default: "main",
          agents: {
            ...config.agents,
            main: {
              class: "middle",
              tools: ["*", "!recontext"],
              subagents: ["worker", "reviewer"],
              systemPrompt: [],
            },
          },
        },
      },
      {
        findModel: (provider, id) => ({
          provider,
          id,
          input: id.includes("flash") ? ["text", "image"] : ["text"],
        }),
      },
    );
    try {
      await extension.sessionStart();
      await extension.modelSelect("set", {
        provider: "zai",
        id: "glm-5.3-flash",
        input: ["text", "image"],
      });
      assert.equal(extension.agentStatus(), "🤖 agent: main | 💎 class: middle (manual)");
      assert.ok(!extension.notifications.some((message) => message.includes("not allowed")));
    } finally {
      extension.restore();
    }
  });

  it("agent 切り替えで PI_AGENT_NAME を切り替える", async () => {
    const extension = captureAgentsExtension();
    const previousAgentName = process.env.PI_AGENT_NAME;
    try {
      await extension.sessionStart();
      assert.equal(process.env.PI_AGENT_NAME, "manager");
      await extension.runCommand("reviewer");
      assert.equal(process.env.PI_AGENT_NAME, "reviewer");
    } finally {
      if (previousAgentName === undefined) delete process.env.PI_AGENT_NAME;
      else process.env.PI_AGENT_NAME = previousAgentName;
      extension.restore();
    }
  });

  it("設定が無効なときは拡張のロードが失敗する", () => {
    assert.throws(
      () => captureAgentsExtension({ error: "classes are required" }),
      /agents\.yaml: classes are required/,
    );
  });

  it("agent 切り替えで手動状態を解除する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.modelSelect("set");
      await extension.runCommand("chat");
      assert.equal(extension.agentStatus(), "🤖 agent: chat | 💎 class: low (manual)");
    } finally {
      extension.restore();
    }
  });
});

describe("利用枠切れによる切り替え", () => {
  const quotaError = "insufficient_quota: You exceeded your current quota";

  function fallbackStarts(extension: ReturnType<typeof captureAgentsExtension>) {
    return extension.appendedEntries.filter(
      (entry) =>
        entry.customType === "agents-rate-limit" && entry.data.event === "fallback_started",
    );
  }

  it("keeps the final error and does not send a user message after fallback", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: quotaError,
      });
      assert.equal(replacement, undefined);
      assert.deepEqual(extension.selectedModels.at(-1), {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.deepEqual(extension.notificationEvents.at(-1), {
        message: "rate limited on zai/glm-5.2; switched to commandcode/gpt-5.6-luna",
        level: "warning",
      });
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("HTTP 429 だけでは fallback や cooldown をしない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      extension.context.model = { provider: "zai", id: "glm-5.2" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "60" });
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
      assert.deepEqual(extension.notifications, ["agent model → zai/glm-5.2"]);
      await extension.input("next");
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      extension.restore();
    }
  });

  it("HTTP 429 の原因が判別できない最終エラーではモデルを維持する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: "Error: 429: too many requests",
      });
      assert.equal(replacement, undefined);
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      extension.restore();
    }
  });

  it("z-ai の同時実行系エラー（1302/1305）は fallback しない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: '{"error":{"code":"1302","message":"Rate limit reached for requests"}}',
      });

      assert.equal(replacement, undefined);
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      extension.restore();
    }
  });

  it("switches models for Z.AI quota code 1310 without replacing the original error", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage:
          '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-01-01 00:00"}}',
      });
      assert.equal(replacement, undefined);
      assert.deepEqual(extension.selectedModels.at(-1), {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("reports the applied quota destination without changing the error or sending a message", async () => {
    const extension = captureAgentsExtension();
    const quotaMessage = {
      role: "assistant",
      stopReason: "error",
      provider: "zai",
      model: "glm-5.2",
      errorMessage: quotaError,
    };
    const routes: QuotaRoute[] = [];
    extension.events.on(QUOTA_ROUTED_EVENT, (route) => routes.push(route as QuotaRoute));
    try {
      await extension.sessionStart();
      const replacement = await extension.messageEnd(quotaMessage);
      assert.equal(replacement, undefined);
      assert.equal(routes.length, 1);
      assert.equal(routes[0]?.failedMessage, quotaMessage);
      assert.equal(routes[0]?.modelKey, "commandcode/gpt-5.6-luna");
      assert.equal(routes[0]?.isCurrent(), true);
      await extension.modelSelect("cycle");
      assert.equal(routes[0]?.isCurrent(), false);
      assert.deepEqual(extension.sentMessages, []);
    } finally {
      extension.restore();
    }
  });

  it("does not overwrite a manual model changed during the failed request", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.providerRequest();
      const handPicked = { provider: "manual", id: "picked" };
      await extension.modelSelect("cycle", handPicked);
      extension.context.model = handPicked;
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: quotaError,
      });
      assert.deepEqual(extension.context.model, handPicked);
      assert.equal(fallbackStarts(extension).length, 1);
    } finally {
      extension.restore();
    }
  });

  it("does not notify fallback switches without a UI", async () => {
    const extension = captureAgentsExtension();
    try {
      extension.context.hasUI = false;
      await extension.sessionStart();
      await extension.input("hello");
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: quotaError,
      });
      assert.deepEqual(extension.context.model, {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.deepEqual(extension.notifications, []);
    } finally {
      extension.restore();
    }
  });

  it("失敗したリクエストの Retry-After を quota fallback の cooldown に使う", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "120" });
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: quotaError,
      });
      assert.equal(fallbackStarts(extension).length, 1);
      assert.equal(fallbackStarts(extension)[0]!.data.cooldownMs, 120_000);
    } finally {
      extension.restore();
    }
  });

  it("保持した Retry-After は失敗したターンが終わったら消す", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "120" });
      await extension.turnEnd();
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: quotaError,
      });
      assert.equal(fallbackStarts(extension)[0]!.data.cooldownMs, 30 * 60_000);
    } finally {
      extension.restore();
    }
  });

  it("does not use the same model’s Retry-After from a previous request", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "120" });
      await extension.providerRequest();
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: quotaError,
      });
      assert.equal(fallbackStarts(extension)[0]!.data.cooldownMs, 30 * 60_000);
    } finally {
      extension.restore();
    }
  });

  it("Z.AI の利用枠切れは Retry-After に関わらず 30 分の cooldown にする", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      extension.context.model = { provider: "zai", id: "glm-5.2" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "60" });
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted"}}',
      });
      assert.equal(fallbackStarts(extension)[0]!.data.cooldownMs, 30 * 60_000);
    } finally {
      extension.restore();
    }
  });

  it("非 429 の応答で保持した Retry-After を消す", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "120" });
      await extension.providerResponse(200);
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: quotaError,
      });
      assert.equal(fallbackStarts(extension)[0]!.data.cooldownMs, 30 * 60_000);
    } finally {
      extension.restore();
    }
  });

  it("3候補では最大2回だけ切り替え、user message の履歴を増やさない", async () => {
    const threeCandidateConfig: AgentConfig = {
      default: "manager",
      defaultMode: "standard",
      fallbackModel: unavailableFallbackModel,
      modes: {
        standard: {
          middle: [
            { provider: "zai", model: "first" },
            { provider: "zai", model: "second" },
            { provider: "zai", model: "third" },
          ],
        },
      },
      agents: { manager: { class: "middle", tools: [], subagents: [], systemPrompt: [] } },
    };
    const extension = captureAgentsExtension({ config: threeCandidateConfig });
    try {
      await extension.sessionStart();
      await extension.input("start");
      const quotaFailure = (model: string) => ({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model,
        errorMessage: quotaError,
      });
      await extension.messageEnd(quotaFailure("first"));
      await extension.messageEnd(quotaFailure("second"));
      const finalAttempt = await extension.messageEnd(quotaFailure("third"));
      assert.equal(finalAttempt, undefined);
      assert.deepEqual(extension.selectedModels, [
        { provider: "zai", id: "first" },
        { provider: "zai", id: "second" },
        { provider: "zai", id: "third" },
      ]);
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("非利用枠切れの最終assistantエラーでは切り替えない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      const selectedModelCount = extension.selectedModels.length;
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: "Error: service unavailable",
      });
      assert.equal(replacement, undefined);
      assert.equal(extension.selectedModels.length, selectedModelCount);
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("HTTP 429 の後の利用枠切れエラーでは二重に fallback しない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429);
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: quotaError,
      });
      assert.equal(replacement, undefined);
      assert.equal(fallbackStarts(extension).length, 1);
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.2" });
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("別モデルの HTTP 429 を失敗したリクエストの判定に使わない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.providerRequest();
      await extension.providerResponse(429, { "retry-after": "120" });
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: quotaError,
      });
      const started = fallbackStarts(extension)[0]!.data;
      assert.equal(started.rateLimitedModelKey, "zai/glm-5.2");
      assert.equal(started.cooldownMs, 30 * 60_000);
    } finally {
      extension.restore();
    }
  });

  it("次候補がない場合は retryable に置換せず元エラーと再送案内を通知する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.runCommand("worker");
      const replacement = await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: `Error: ${quotaError}`,
      });
      assert.equal(replacement, undefined);
      assert.equal(extension.sentMessages.length, 0);
      const noFallback = extension.notificationEvents.at(-1);
      assert.ok(noFallback);
      assert.equal(noFallback.level, "error");
      assert.match(
        noFallback.message,
        /^rate limited on commandcode\/gpt-5\.6-luna; no fallback available/,
      );
      assert.ok(noFallback.message.includes(fallbackNotRegistered));
      assert.ok(noFallback.message.includes(`Error: ${quotaError}`));
      assert.match(noFallback.message, /resend your message/i);
    } finally {
      extension.restore();
    }
  });

  it("手動状態でもフォールバックし、手動状態を維持する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      await extension.modelSelect("set");
      extension.context.model = { provider: "commandcode", id: "gpt-5.6-luna" };
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: quotaError,
      });
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.2" });
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
    } finally {
      extension.restore();
    }
  });

  it("フォールバック先は次のプロンプトでも維持される", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "zai",
        model: "glm-5.2",
        errorMessage: quotaError,
      });
      const switchedModelCount = extension.selectedModels.length;
      await extension.input("next");
      assert.deepEqual(extension.context.model, {
        provider: "commandcode",
        id: "gpt-5.6-luna",
      });
      assert.equal(extension.selectedModels.length, switchedModelCount);
      assert.ok(!extension.notifications.some((message) => message.includes("no available model")));
    } finally {
      extension.restore();
    }
  });

  it("429 以外のステータスでは何もしない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      const modelCountBefore = extension.selectedModels.length;
      await extension.providerResponse(500);
      assert.equal(extension.selectedModels.length, modelCountBefore);
      assert.equal(extension.sentMessages.length, 0);
    } finally {
      extension.restore();
    }
  });
});

describe("セッションライフサイクル", () => {
  const quotaError = {
    role: "assistant",
    stopReason: "error",
    provider: "zai",
    model: "glm-5.2",
    errorMessage: "insufficient_quota",
  };

  it("/reload では手動選択状態と cooldown を維持し、モデルを変更しない", async () => {
    const before = captureAgentsExtension({ config }, { flags: { agent: "chat" } });
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.input("hello");
      await before.modelSelect("set");
      await before.messageEnd({
        ...quotaError,
        provider: "commandcode",
        model: "gpt-5.6-luna",
      });
      await before.sessionShutdown();

      after = captureAgentsExtension();
      await after.sessionStart("reload");
      assert.equal(after.agentStatus(), "🤖 agent: chat | 💎 class: low (manual)");
      assert.equal(after.selectedModels.length, 0);
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("設定変更を伴う /reload は保存済み agent が消えた場合に default agent へ戻す", async () => {
    const before = captureAgentsExtension({ config }, { flags: { agent: "chat" } });
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    const changedConfig: AgentConfig = {
      default: "manager",
      defaultMode: "standard",
      fallbackModel: unavailableFallbackModel,
      modes: { standard: { middle: config.modes.standard!.middle! } },
      agents: { manager: config.agents.manager! },
    };
    try {
      await before.sessionStart("startup");
      await before.input("hello");
      await before.modelSelect("set");
      await before.sessionShutdown();

      after = captureAgentsExtension({ config: changedConfig });
      await after.sessionStart("reload");
      assert.equal(after.agentStatus(), "🤖 agent: manager | 💎 class: middle (manual)");
      assert.equal(after.selectedModels.length, 0);
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("/fork では手動選択状態を解除する", async () => {
    const before = captureAgentsExtension();
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.input("hello");
      await before.modelSelect("set");
      await before.sessionShutdown();

      after = captureAgentsExtension();
      await after.sessionStart("fork");
      assert.equal(after.agentStatus(), "🤖 agent: manager | 💎 class: middle (auto)");
      await after.input("hello");
      assert.deepEqual(after.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("/new では cooldown を破棄して最初のプロンプトで候補を選び直す", async () => {
    const before = captureAgentsExtension();
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.input("hello");
      await before.messageEnd(quotaError);
      await before.sessionShutdown();

      after = captureAgentsExtension();
      await after.sessionStart("new");
      await after.input("hello");
      assert.deepEqual(after.selectedModels, [{ provider: "zai", id: "glm-5.2" }]);
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("セッション切替（resume）では cooldown を維持して最初のプロンプトで次候補を選ぶ", async () => {
    const before = captureAgentsExtension();
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.input("hello");
      await before.messageEnd(quotaError); // zai/glm-5.2 が cooldown
      await before.sessionShutdown();

      after = captureAgentsExtension();
      await after.sessionStart("resume");
      await after.input("hello");
      assert.deepEqual(after.selectedModels, [{ provider: "commandcode", id: "gpt-5.6-luna" }]);
    } finally {
      after?.restore();
      before.restore();
    }
  });

  it("セッション開始時に手動選択状態を解除する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart("startup");
      await extension.input("hello");
      await extension.modelSelect("set");
      await extension.sessionShutdown();
      await extension.sessionStart("new");
      assert.equal(extension.agentStatus(), "🤖 agent: manager | 💎 class: middle (auto)");
    } finally {
      extension.restore();
    }
  });

  it.each(["new", "resume", "fork"])(
    "%s で全候補が不成立なら warning、最初のプロンプトでも不成立なら error で実行しない",
    async (reason) => {
      const extension = captureAgentsExtension({ config }, { findModel: () => undefined });
      const currentModel = { provider: "external", id: "kept" };
      const message = `no available model for agent manager: class middle; ${fallbackNotRegistered}`;
      try {
        extension.context.model = currentModel;
        await extension.sessionStart(reason);
        assert.deepEqual(extension.context.model, currentModel);
        assert.deepEqual(extension.notificationEvents, [{ message, level: "warning" }]);

        assert.deepEqual(await extension.input("hello"), { action: "handled" });
        assert.deepEqual(extension.context.model, currentModel);
        assert.deepEqual(extension.notificationEvents, [
          { message, level: "warning" },
          { message, level: "error" },
        ]);
      } finally {
        extension.restore();
      }
    },
  );

  it("/agent 切り替えで全候補が不成立でも既存モデルを維持し warning を通知する", async () => {
    const extension = captureAgentsExtension({ config }, { findModel: () => undefined });
    try {
      extension.context.model = { provider: "external", id: "kept" };
      await extension.runCommand("chat");
      assert.deepEqual(extension.context.model, { provider: "external", id: "kept" });
      assert.equal(
        extension.notifications.at(-1),
        `no available model for agent chat: class low; ${fallbackNotRegistered}`,
      );
    } finally {
      extension.restore();
    }
  });
});

describe("subagent", () => {
  it("子 agent の class、tools、systemPrompt、再委譲設定を適用する", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "delegated" }] } })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      await extension.runCommand("worker");
      assert.deepEqual(extension.activeTools.at(-1), ["bash", "subagent"]);
      const prompt = await extension.beforeAgentStart();
      assert.deepEqual(prompt.sections, { agent_instructions: "worker prompt" });
      assert.equal(prompt.forced, undefined);
      assert.equal(
        (await extension.executeSubagent({ agent: "chat", task: "work" })).isError,
        undefined,
      );
    } finally {
      extension.restore();
    }
  });

  it("許可された agent の subagent を起動し、セッションを隔離先へ記録して最終結果を親へ返す", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "pwd" } })}\n${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.content[0].text, "done");
      assert.equal(extension.spawnCalls.length, 1);
      assert.deepEqual(extension.spawnCalls[0]?.args.slice(1), [
        "--mode",
        "json",
        "-p",
        "--agent",
        "worker",
        "--session-dir",
        join(parentSessionDir(), "subagents"),
        "Task: work",
      ]);
    } finally {
      extension.restore();
    }
  });

  it("subagent は親の cwd で起動する", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      await extension.executeSubagent({ agent: "worker", task: "work", model: "forbidden" });
      assert.equal(extension.spawnCalls[0]?.cwd, "/parent");
      assert.equal(extension.spawnCalls[0]?.args.includes("--no-session"), false);
      const sessionDirIndex = extension.spawnCalls[0]!.args.indexOf("--session-dir");
      assert.equal(
        extension.spawnCalls[0]!.args[sessionDirIndex + 1],
        join(parentSessionDir(), "subagents"),
      );
      assert.equal(extension.spawnCalls[0]?.args.includes("--model"), false);
      assert.equal(extension.spawnCalls[0]?.args.includes("--class"), false);
    } finally {
      extension.restore();
    }
  });

  it("委譲が許可されない agent からの subagent を起動せず理由を返す", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "manager", task: "work" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /Permission denied/);
      assert.equal(extension.spawnCalls.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("未定義 agent の subagent を起動せず理由を返す", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "missing", task: "work" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /not defined/);
      assert.equal(extension.spawnCalls.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("子が出力する前から pending の実行結果を onUpdate へ渡す", async () => {
    const extension = captureAgentsExtension();
    const updates: any[] = [];
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent(
        { agent: "worker", task: "work" },
        undefined,
        (update) => updates.push(update),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(updates[0].details.results[0].pending, true);

      extension.children[0]?.emit("close", 0);
      await execution;
    } finally {
      extension.restore();
    }
  });

  function procStartTicks(pid: number): string {
    return parseStatLine(readFileSync(`/proc/${pid}/stat`, "utf8"))!.startTicks.toString();
  }

  const PID_ABOVE_PID_MAX = 2 ** 31 - 2;

  function spawnLiveProcess(): { pid: number; kill: () => void } {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10_000)"], {
      stdio: "ignore",
    });
    assert.ok(child.pid !== undefined);
    return { pid: child.pid, kill: () => void child.kill() };
  }

  function sameRuntimeInvocation(args: readonly string[]) {
    return { command: process.execPath, args: [process.argv[1]!, ...args] };
  }

  function fakeProcessSend(): { sent: unknown[]; restore: () => void } {
    const original = Object.getOwnPropertyDescriptor(process, "send");
    const originalMode = process.env.PI_AGENT_MODE;
    process.env.PI_AGENT_MODE = "standard";
    const sent: unknown[] = [];
    Object.defineProperty(process, "send", {
      value(message: unknown, callback: (error: Error | null) => void) {
        sent.push(message);
        callback(null);
        return true;
      },
      configurable: true,
      writable: true,
    });
    return {
      sent,
      restore() {
        if (original === undefined) delete (process as { send?: unknown }).send;
        else Object.defineProperty(process, "send", original);
        if (originalMode === undefined) delete process.env.PI_AGENT_MODE;
        else process.env.PI_AGENT_MODE = originalMode;
      },
    };
  }

  function startResourceLogging(): () => void {
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const events = createEventBus();
    const logsDir = mkdtempSync(join(tmpdir(), "agents-logging-"));
    resourceLoggingExtension(
      {
        on(type: string, handler: (event: unknown, ctx: unknown) => unknown) {
          handlers.set(type, [...(handlers.get(type) ?? []), handler]);
        },
        events,
      } as unknown as ExtensionAPI,
      {
        platform: "linux",
        workerPath: "/unused/worker.ts",
        rootPid: process.pid,
        logFile: new ResourceLogFile(logsDir),
        summaryFile: new ResourceSummaryLogFile(logsDir),
        launchWorker: () =>
          Object.assign(new EventEmitter(), {
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            kill: () => true,
          }) as unknown as ChildProcess,
      },
    );
    for (const handler of handlers.get("session_start") ?? [])
      handler({ reason: "startup" }, { mode: "tui" });
    events.emit(SESSION_STATE_EVENT, { sessionId: "s1", state: "running", managed: true });
    assert.equal(isResourceLoggingActive(), true);
    return () => {
      __resetResourceLoggingState();
      rmSync(logsDir, { recursive: true, force: true });
    };
  }

  it("子 pi の起動に成功したら起動元・子 PID・呼び出しIDを通知する", async () => {
    const extension = captureAgentsExtension();
    const launches: ChildLaunch[] = [];
    const launch = __spawn.current;
    const liveChild = spawnLiveProcess();
    const childPid = liveChild.pid;
    let spawnStdio: unknown;
    __spawn.current = ((command: string, args: readonly string[], options: SpawnOptions) => {
      spawnStdio = options.stdio;
      return Object.assign(launch(command, args, options), { pid: childPid });
    }) as unknown as typeof __spawn.current;
    extension.events.on(CHILD_LAUNCHED_EVENT, (data) => launches.push(data as ChildLaunch));
    try {
      await extension.sessionStart();
      const before = Date.now();
      const execution = extension.executeSubagent(
        { agent: "worker", task: "work" },
        undefined,
        undefined,
        "call-7",
      );
      const after = Date.now();

      assert.deepEqual(launches, [
        {
          toolName: "subagent",
          invocationId: "call-7",
          launcherPid: process.pid,
          childPid,
          launchedAt: launches[0]?.launchedAt,
          ...(process.platform === "linux" ? { creationTime: procStartTicks(childPid) } : {}),
        },
      ]);
      assert.ok(launches[0]!.launchedAt >= before && launches[0]!.launchedAt <= after);
      assert.deepEqual(spawnStdio, ["ignore", "pipe", "pipe"]);

      extension.children[0]?.emit("close", 0);
      await execution;
    } finally {
      liveChild.kill();
      extension.restore();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "Linux で子の start tick を読めなければ起動を通知しない",
    async () => {
      const extension = captureAgentsExtension();
      const launches: ChildLaunch[] = [];
      const launch = __spawn.current;
      __spawn.current = ((command: string, args: readonly string[], options: SpawnOptions) =>
        Object.assign(launch(command, args, options), {
          pid: PID_ABOVE_PID_MAX,
        })) as unknown as typeof __spawn.current;
      extension.events.on(CHILD_LAUNCHED_EVENT, (data) => launches.push(data as ChildLaunch));
      try {
        await extension.sessionStart();
        const execution = extension.executeSubagent({ agent: "worker", task: "work" });
        succeedChild(extension.children[0]!);
        const result = await execution;

        assert.deepEqual(launches, []);
        assert.equal(result.isError, undefined);
      } finally {
        extension.restore();
      }
    },
  );

  function grandchildLaunch(launcherPid: number): ChildLaunch {
    return {
      toolName: "subagent",
      invocationId: "inner",
      launcherPid,
      childPid: 8888,
      launchedAt: 1_700_000_000_000,
      creationTime: "777",
    };
  }

  it("親 IPC 下の subagent は子を IPC 付きで起動し、子からの起動記録を通知して上位へ送る", async () => {
    const extension = captureAgentsExtension({ config }, { inheritedMode: "mode" });
    const upward = fakeProcessSend();
    const launches: ChildLaunch[] = [];
    const launch = __spawn.current;
    const liveChild = spawnLiveProcess();
    __spawn.resolvePiInvocation = sameRuntimeInvocation;
    __spawn.current = ((command: string, args: readonly string[], options: SpawnOptions) =>
      Object.assign(launch(command, args, options), {
        pid: liveChild.pid,
      })) as unknown as typeof __spawn.current;
    extension.events.on(CHILD_LAUNCHED_EVENT, (data) => launches.push(data as ChildLaunch));
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent(
        { agent: "worker", task: "work" },
        undefined,
        undefined,
        "outer",
      );
      extension.children[0]!.emit("message", {
        type: CHILD_LAUNCHED_EVENT,
        launch: { ...grandchildLaunch(liveChild.pid), args: { command: "secret" } },
      });
      succeedChild(extension.children[0]!);
      const result = await execution;

      assert.deepEqual(
        launches.map((entry) => [entry.invocationId, entry.childPid]),
        [
          ["outer", liveChild.pid],
          ["inner", 8888],
        ],
      );
      assert.deepEqual(upward.sent, [
        { type: CHILD_LAUNCHED_EVENT, launch: launches[0] },
        { type: CHILD_LAUNCHED_EVENT, launch: grandchildLaunch(liveChild.pid) },
      ]);
      assert.equal(result.isError, undefined);
      assert.equal(JSON.stringify(result).includes("secret"), false);
    } finally {
      upward.restore();
      liveChild.kill();
      extension.restore();
    }
  });
  it("IPC message が subagent の起動情報でなければ通知も転送もしない", async () => {
    const extension = captureAgentsExtension({ config }, { inheritedMode: "mode" });
    const upward = fakeProcessSend();
    const launches: ChildLaunch[] = [];
    __spawn.resolvePiInvocation = sameRuntimeInvocation;
    extension.events.on(CHILD_LAUNCHED_EVENT, (data) => launches.push(data as ChildLaunch));
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      extension.children[0]!.emit("message", {
        type: CHILD_LAUNCHED_EVENT,
        launch: { ...grandchildLaunch(9999), launcherPid: "9999" },
      });
      succeedChild(extension.children[0]!);
      const result = await execution;

      assert.deepEqual(launches, []);
      assert.deepEqual(upward.sent, []);
      assert.equal(result.isError, undefined);
    } finally {
      upward.restore();
      extension.restore();
    }
  });

  it("実際の Node IPC で、子が起動した孫とその子の起動記録を起点まで受け取る", async () => {
    const root = mkdtempSync(join(tmpdir(), "child-launch-"));
    const dummyPi = join(root, "dummy-pi.mjs");
    const statParser = fileURLToPath(
      new URL("../resource-logging/linux-process.ts", import.meta.url),
    );
    writeFileSync(
      dummyPi,
      `
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { parseStatLine } from ${JSON.stringify(statParser)};
const argv = process.argv.slice(2);
const task = argv.at(-1);
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
const report = (message) => process.send(message, () => {});
const sessionDir = argv[argv.indexOf("--session-dir") + 1];
function waitForStart() {
  if (!process.connected) return Promise.resolve(false);
  return new Promise((resolve) => {
    function release(message) {
      process.off("message", release);
      process.off("disconnect", release);
      resolve(message === "start");
    }
    process.once("message", release);
    process.once("disconnect", release);
  });
}
function recordChildLaunch(invocationId, childPid) {
  const creationTime = process.platform === "linux"
    ? parseStatLine(readFileSync("/proc/" + childPid + "/stat", "utf8")).startTicks.toString()
    : undefined;
  const identity = { childPid, ...(creationTime === undefined ? {} : { creationTime }) };
  writeFileSync(new URL(invocationId + ".json", import.meta.url), JSON.stringify(identity));
  return { toolName: "subagent", invocationId, launcherPid: process.pid, launchedAt: Date.now(), ...identity };
}
if (!(await waitForStart())) process.exit(0);
emit({ type: "session", version: 3, id: "dummy-" + process.pid, timestamp: new Date().toISOString(), cwd: process.cwd() });
if (task === "Task: spawn a grandchild") {
  const leaf = spawn(process.execPath, [process.argv[1], "--mode", "json", "-p", "--agent", "leaf", "--session-dir", sessionDir, "Task: leaf"], { stdio: ["ignore", "pipe", "pipe", "ipc"], env: { ...process.env, PI_AGENT_NAME: "leaf", PI_AGENT_MODE: "mode" } });
  leaf.stdout.resume();
  leaf.stderr.resume();
  leaf.on("message", report);
  report({ type: "agents:child-launched", launch: recordChildLaunch("inner", leaf.pid) });
  leaf.send("start", (error) => {
    if (error && leaf.connected) leaf.disconnect();
  });
  await new Promise((resolve) => leaf.once("close", resolve));
}
if (task === "Task: leaf") {
  const leafChild = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
  const closed = new Promise((resolve) => leafChild.once("close", resolve));
  const launch = recordChildLaunch("leaf-child", leafChild.pid);
  leafChild.stdin.end();
  await closed;
  report({ type: "agents:child-launched", launch });
}
emit({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done " + JSON.stringify({ connected: process.connected, hasSend: typeof process.send === "function" }) }], stopReason: "stop" } });
`,
    );
    const stopLogging = startResourceLogging();
    const extension = captureAgentsExtension();
    extension.context.cwd = root;
    const observed: ChildLaunch[] = [];
    extension.events.on(CHILD_LAUNCHED_EVENT, (data) => observed.push(data as ChildLaunch));
    let childHandle: ChildProcess | undefined;
    let expectedChildStartTicks: string | undefined;
    let spawnStdio: unknown;
    __spawn.resolvePiInvocation = sameRuntimeInvocation;
    __spawn.current = ((command: string, args: readonly string[], options: SpawnOptions) => {
      spawnStdio = options.stdio;
      const child = spawn(command, [dummyPi, ...args.slice(1)], options);
      childHandle = child;
      if (process.platform === "linux" && child.pid !== undefined) {
        expectedChildStartTicks = procStartTicks(child.pid);
      }
      queueMicrotask(() => {
        child.send("start", (error) => {
          if (error && child.connected) child.disconnect();
        });
      });
      return child;
    }) as unknown as typeof __spawn.current;
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent(
        { agent: "worker", task: "spawn a grandchild" },
        undefined,
        undefined,
        "outer",
      );

      assert.deepEqual(spawnStdio, ["ignore", "pipe", "pipe", "ipc"]);
      assert.equal(result.isError, undefined);
      assert.match(result.content[0]!.text, /done \{"connected":true,"hasSend":true\}/);
      const expectedGrandchild: Pick<ChildLaunch, "childPid" | "creationTime"> = JSON.parse(
        readFileSync(join(root, "inner.json"), "utf8"),
      );
      const expectedLeafChild: Pick<ChildLaunch, "childPid" | "creationTime"> = JSON.parse(
        readFileSync(join(root, "leaf-child.json"), "utf8"),
      );
      assert.deepEqual(
        observed.map(({ invocationId, launcherPid, childPid, creationTime }) => ({
          invocationId,
          launcherPid,
          childPid,
          creationTime,
        })),
        [
          {
            invocationId: "outer",
            launcherPid: process.pid,
            childPid: childHandle?.pid,
            creationTime: expectedChildStartTicks,
          },
          {
            invocationId: "inner",
            launcherPid: childHandle?.pid,
            childPid: expectedGrandchild.childPid,
            creationTime: expectedGrandchild.creationTime,
          },
          {
            invocationId: "leaf-child",
            launcherPid: expectedGrandchild.childPid,
            childPid: expectedLeafChild.childPid,
            creationTime: expectedLeafChild.creationTime,
          },
        ],
      );
      assert.equal(childHandle?.connected, false);
    } finally {
      if (childHandle?.connected) childHandle.disconnect();
      extension.restore();
      stopLogging();
      rmSync(root, { recursive: true, force: true });
    }
  }, 15_000);

  it("同時実行は2つまでで、3つ目以降は空きが出ると先に待機した順に起動する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const executions = [
        extension.executeSubagent({ agent: "worker", task: "first" }),
        extension.executeSubagent({ agent: "worker", task: "second" }),
        extension.executeSubagent({ agent: "worker", task: "third" }),
        extension.executeSubagent({ agent: "worker", task: "fourth" }),
      ];
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(extension.spawnCalls.length, 2);

      succeedChild(extension.children[0]!);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(extension.spawnCalls.length, 3);
      assert.match(extension.spawnCalls[2]!.args.at(-1)!, /Task: third/);

      succeedChild(extension.children[1]!);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(extension.spawnCalls.length, 4);
      assert.match(extension.spawnCalls[3]!.args.at(-1)!, /Task: fourth/);

      succeedChild(extension.children[2]!);
      succeedChild(extension.children[3]!);
      await Promise.all(executions);
    } finally {
      extension.restore();
    }
  });

  it("待機中の呼び出しは待機中の表示を onUpdate へ渡す", async () => {
    const extension = captureAgentsExtension();
    const updates: any[] = [];
    try {
      await extension.sessionStart();
      const first = extension.executeSubagent({ agent: "worker", task: "first" });
      const second = extension.executeSubagent({ agent: "worker", task: "second" });
      const waiting = extension.executeSubagent(
        { agent: "worker", task: "third" },
        undefined,
        (update) => updates.push(update),
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(updates[0].content[0].text, "(waiting for a free subagent slot...)");

      succeedChild(extension.children[0]!);
      succeedChild(extension.children[1]!);
      await new Promise((resolve) => setImmediate(resolve));
      succeedChild(extension.children[2]!);
      await Promise.all([first, second, waiting]);
    } finally {
      extension.restore();
    }
  });

  it("待機中の呼び出しを親がキャンセルしたらエラーとして終了する", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const controller = new AbortController();
      const first = extension.executeSubagent({ agent: "worker", task: "first" });
      const second = extension.executeSubagent({ agent: "worker", task: "second" });
      const waiting = extension.executeSubagent(
        { agent: "worker", task: "third" },
        controller.signal,
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(extension.spawnCalls.length, 2);

      controller.abort();
      const result = await waiting;
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /aborted/);
      assert.equal(extension.spawnCalls.length, 2);
      assert.deepEqual(extension.appendedEntries, []);

      succeedChild(extension.children[0]!);
      succeedChild(extension.children[1]!);
      await Promise.all([first, second]);
    } finally {
      extension.restore();
    }
  });

  it("subagent の実行中に子の結果を onUpdate へ渡す", async () => {
    const extension = captureAgentsExtension();
    const updates: any[] = [];
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "pwd" } })}\n${JSON.stringify({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "pwd" }, partialResult: { content: [] } })}\n${JSON.stringify({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: [] }, isError: false })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      await extension.executeSubagent({ agent: "worker", task: "work" }, undefined, (update) =>
        updates.push(update),
      );
      // 初回の (running...) と tool_execution_start の即時送出、および窓内の
      // update / end が併合された送出1回の計3回。flush で最新状態（end の結果まで）が
      // 反映される。
      assert.equal(updates.length, 3);
      assert.equal(updates[1].details.results[0].actions[0].name, "bash");
      assert.equal(updates[1].details.results[0].actions[0].args.command, "pwd");
      assert.equal(updates[2].details.results[0].actions[0].endedAt !== undefined, true);
    } finally {
      extension.restore();
    }
  });

  it("onUpdate の送出をスロットリングして stdout の読み取りを優先する", () => {
    const originalTimers = { ...__updateTimers };
    let currentNow = 0;
    let scheduled: { callback: () => void; delayMs: number } | undefined;
    __updateTimers.now = () => currentNow;
    __updateTimers.set = (callback, delayMs) => {
      scheduled = { callback, delayMs };
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    __updateTimers.clear = () => {
      scheduled = undefined;
    };
    try {
      const emitted: number[] = [];
      const throttled = createThrottledEmitter(() => emitted.push(currentNow));

      // 初回は同期的に送出する
      throttled.call();
      assert.deepEqual(emitted, [0]);

      // 窓内の連続した call は送出せず、タイマーで1回だけ併合送出する
      throttled.call();
      throttled.call();
      throttled.call();
      assert.deepEqual(emitted, [0]);
      assert.ok(scheduled !== undefined);
      const timer = scheduled!;
      currentNow += timer.delayMs;
      timer.callback();
      assert.deepEqual(emitted, [0, 150]);

      // 窓を空けた call は再び同期的に送出する
      currentNow += 150;
      throttled.call();
      assert.deepEqual(emitted, [0, 150, 300]);

      // flush は保留中の送出を即座に行う
      throttled.call();
      assert.deepEqual(emitted, [0, 150, 300]);
      throttled.flush();
      assert.deepEqual(emitted, [0, 150, 300, 300]);
    } finally {
      Object.assign(__updateTimers, originalTimers);
    }
  });

  it("大量の tool_execution_update が流れても onUpdate の送出は間引き、受領は全伴する", async () => {
    const extension = captureAgentsExtension();
    const eventCount = 2000;
    let onUpdateCalls = 0;
    extension.respondToChild((child) => {
      const lines: string[] = [
        JSON.stringify({
          type: "tool_execution_start",
          toolCallId: "call-1",
          toolName: "bash",
          args: { command: "cat huge.log" },
        }),
      ];
      for (let i = 0; i < eventCount; i++) {
        lines.push(
          JSON.stringify({
            type: "tool_execution_update",
            toolCallId: "call-1",
            toolName: "bash",
            args: { command: "cat huge.log" },
            partialResult: { content: [{ type: "text", text: `chunk ${i}` }] },
          }),
        );
      }
      lines.push(
        JSON.stringify({
          type: "tool_execution_end",
          toolCallId: "call-1",
          toolName: "bash",
          result: { content: [{ type: "text", text: "done" }] },
          isError: false,
        }),
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "finished" }] },
        }),
      );
      child.stdout.emit("data", Buffer.from(`${lines.join("\n")}\n`));
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent(
        { agent: "worker", task: "work" },
        undefined,
        () => {
          onUpdateCalls++;
          // レンダリングの代替の重い同期処理。窓内のイベントごとに呼ばれると stdout の
          // 読み取りが止まるため、間引きが機能していれば呼び出し回数はイベント数より
          // 桁違いに少なくなる。
          const until = Date.now() + 5;
          while (Date.now() < until) {}
        },
      );
      // 受領は全伴: 最終イベントまで処理して確定する
      assert.equal(result.isError, undefined);
      assert.equal(result.content[0].text, "finished");
      assert.equal(result.details, undefined);
      // 送出は間引き: 初回・start・flush の数回に留まる
      assert.ok(onUpdateCalls < 10, `onUpdate called ${onUpdateCalls} times`);
    } finally {
      extension.restore();
    }
  });

  it("tool_execution_end の結果を toolCallId で対応する action へ紐づける", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "pwd" } })}\n${JSON.stringify({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", result: { content: [{ type: "text", text: "/child" }] }, isError: false })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.details, undefined);
    } finally {
      extension.restore();
    }
  });

  it("toolCallId のない tool_execution_end はどの action にも紐づけない", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "pwd" } })}\n${JSON.stringify({ type: "tool_execution_end", toolName: "bash", result: { content: [{ type: "text", text: "done" }] }, isError: false })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.details, undefined);
    } finally {
      extension.restore();
    }
  });

  it("renders nested subagent errors in the error color", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "subagent", args: { agent: "chat", task: "work" } })}\n${JSON.stringify({ type: "tool_execution_end", toolCallId: "call-1", toolName: "subagent", result: { content: [{ type: "text", text: "Permission denied" }], isError: true }, isError: false })}\n${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "delegation failed" }] } })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      const legacyInlineResult = {
        ...result,
        details: {
          results: [
            {
              agent: "worker",
              task: "work",
              cwd: "/parent",
              pending: false,
              messages: [],
              actions: [
                {
                  name: "subagent",
                  args: { agent: "chat", task: "work" },
                  isError: true,
                  result: { content: [{ type: "text", text: "Permission denied" }] },
                },
              ],
            },
          ],
        },
      };
      const rendered = extension.renderResult(
        legacyInlineResult,
        { isPartial: false },
        {
          fg: (color: string, text: string) => `[${color}]${text}`,
          bold: (text: string) => text,
        },
      ) as Container;

      assert.ok(rendered.render(200).some((line) => line.includes("[error]Permission denied")));
    } finally {
      extension.restore();
    }
  });

  it("親のキャンセルを SIGTERM として子へ伝播し、子を中断結果にする", async () => {
    const extension = captureAgentsExtension();
    const controller = new AbortController();
    let scheduledAbortTimer = false;
    let clearedAbortTimer = false;
    const originalAbortTimer = __abortTimer.set;
    const originalClearAbortTimer = __abortTimer.clear;
    __abortTimer.set = (callback) => {
      scheduledAbortTimer = true;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    __abortTimer.clear = () => {
      clearedAbortTimer = true;
    };
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent(
        { agent: "worker", task: "work" },
        controller.signal,
      );
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      const result = await execution;
      assert.equal(result.isError, true);
      assert.equal(result.details, undefined);
      assert.match(result.content[0].text, /aborted/);
      assert.deepEqual(extension.children[0]?.killHistory, ["SIGTERM"]);
      assert.equal(scheduledAbortTimer, true);
      assert.equal(clearedAbortTimer, true);
    } finally {
      __abortTimer.set = originalAbortTimer;
      __abortTimer.clear = originalClearAbortTimer;
      extension.restore();
    }
  });

  for (const reason of ["aborted", "stalled"] as const) {
    it.skipIf(process.platform !== "win32")(
      `stops the Windows launcher and its Node child when ${reason}`,
      async () => {
        const node = Bun.which("node.exe");
        assert.ok(node, "Node.js is required for the Windows process-tree test");
        const root = mkdtempSync(join(tmpdir(), "subagent-abort-"));
        const pidFile = join(root, "child.pid");
        const wrapper = join(root, "launcher.cjs");
        const child = join(root, "pi.cjs");
        writeFileSync(
          wrapper,
          `const child = require('node:child_process').spawn(process.execPath, process.argv.slice(2), { stdio: 'inherit' });
child.once('exit', (status) => { process.exitCode = status; });`,
        );
        writeFileSync(
          child,
          `require('node:fs').writeFileSync(process.argv[2], String(process.pid));
setTimeout(() => process.exit(0), 10_000);`,
        );
        const extension = captureAgentsExtension();
        const controller = new AbortController();
        let fireStall: (() => void) | undefined;
        const originalSet = __abortTimer.set;
        __abortTimer.set = (callback, delay) => {
          if (delay !== 15 * 60_000) return originalSet(callback, delay);
          fireStall = callback;
          return originalSet(() => {}, 0);
        };
        __spawn.current = ((command: string, args: readonly string[], options: SpawnOptions) =>
          command === "node"
            ? spawn(node, [wrapper, child, pidFile], { ...options, cwd: root, windowsHide: true })
            : spawn(command, args, options)) as unknown as typeof __spawn.current;
        try {
          await extension.sessionStart();
          const execution = extension.executeSubagent(
            { agent: "worker", task: "work" },
            controller.signal,
          );
          const until = Date.now() + 5000;
          while (!existsSync(pidFile) && Date.now() < until) await Bun.sleep(20);
          const pid = Number(readFileSync(pidFile, "utf8"));
          assert.ok(Number.isSafeInteger(pid) && pid > 0);
          const stoppingAt = Date.now();
          if (reason === "aborted") controller.abort();
          else {
            assert.ok(fireStall);
            fireStall();
          }
          const result = await execution;
          assert.ok(
            Date.now() - stoppingAt < 5000,
            "stopping must precede the child's natural exit",
          );
          assert.equal(result.isError, true);
          assert.match(result.content[0].text, new RegExp(reason));
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        } finally {
          controller.abort();
          __abortTimer.set = originalSet;
          extension.restore();
          rmSync(root, { recursive: true, force: true });
        }
      },
      15_000,
    );
  }

  for (const launcherExited of [false, true]) {
    it.skipIf(process.platform !== "win32")(
      `reports a Windows tree-stop failure when the launcher is ${launcherExited ? "already stopped" : "still running"}`,
      async () => {
        const extension = captureAgentsExtension();
        const controller = new AbortController();
        const launch = __spawn.current;
        __spawn.current = ((command: string, args: readonly string[], options: SpawnOptions) => {
          if (command.endsWith("\\taskkill.exe")) {
            assert.deepEqual(args, ["/F", "/T", "/PID", "1234"]);
            assert.equal(options.timeout, 5000);
            const taskkill = new FakeChild();
            setImmediate(() => {
              if (launcherExited) {
                extension.children[0]?.emit("exit", 0);
                extension.children[0]?.emit("close", 0);
              }
              setImmediate(() => taskkill.emit("close", 1));
            });
            return taskkill;
          }
          return Object.assign(launch(command, args, options), { pid: 1234 });
        }) as unknown as typeof __spawn.current;
        try {
          await extension.sessionStart();
          const execution = extension.executeSubagent(
            { agent: "worker", task: "work" },
            controller.signal,
          );
          await new Promise((resolve) => setImmediate(resolve));
          controller.abort();
          const result = await execution;
          assert.equal(result.details, undefined);
          assert.match(
            result.content[0].text,
            /Could not confirm that the Windows subagent process tree stopped/,
          );
          assert.deepEqual(extension.children[0]?.killHistory, launcherExited ? [] : ["SIGKILL"]);
        } finally {
          extension.restore();
        }
      },
    );
  }

  it("SIGTERM を無視する子へ 5 秒後に SIGKILL を送る", async () => {
    const extension = captureAgentsExtension();
    const controller = new AbortController();
    let runAbortTimer: (() => void) | undefined;
    const originalAbortTimer = __abortTimer.set;
    __abortTimer.set = (callback) => {
      runAbortTimer = callback;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    extension.respondToChild((child) => {
      child.ignoreTerm = true;
    });
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent(
        { agent: "worker", task: "work" },
        controller.signal,
      );
      await new Promise((resolve) => setImmediate(resolve));
      controller.abort();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(runAbortTimer !== undefined, true);
      runAbortTimer?.();
      const result = await execution;
      assert.equal(result.isError, true);
      assert.deepEqual(extension.children[0]?.killHistory, ["SIGTERM", "SIGKILL"]);
    } finally {
      __abortTimer.set = originalAbortTimer;
      extension.restore();
    }
  });

  it("子が exit しても close が来なければ、静穏タイマーで結果を確定する", async () => {
    const extension = captureAgentsExtension();
    let fireIdleTimer: (() => void) | undefined;
    const originalSet = __abortTimer.set;
    __abortTimer.set = (callback) => {
      fireIdleTimer = callback;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`,
        ),
      );
      child.emit("exit", 0);
    });
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      await new Promise((resolve) => setImmediate(resolve));
      fireIdleTimer?.();
      const result = await execution;
      assert.equal(result.isError, undefined);
      assert.equal(result.content[0].text, "done");
    } finally {
      __abortTimer.set = originalSet;
      extension.restore();
    }
  });

  it("子の exit 後に届いた stdout の行も結果へ含める", async () => {
    const extension = captureAgentsExtension();
    let fireIdleTimer: (() => void) | undefined;
    const originalSet = __abortTimer.set;
    __abortTimer.set = (callback) => {
      fireIdleTimer = callback;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    extension.respondToChild((child) => {
      child.emit("exit", 0);
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "late done" }] } })}\n`,
        ),
      );
    });
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      await new Promise((resolve) => setImmediate(resolve));
      fireIdleTimer?.();
      const result = await execution;
      assert.equal(result.content[0].text, "late done");
    } finally {
      __abortTimer.set = originalSet;
      extension.restore();
    }
  });

  it("シグナルで死亡した子をエラーとして扱う", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => child.emit("close", null));
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.equal(result.details, undefined);
      assert.match(result.content[0].text, /killed by a signal/);
    } finally {
      extension.restore();
    }
  });

  it("エージェント側ターンで 15 分無音の子を stalled として停止する", async () => {
    const extension = captureAgentsExtension();
    let fireStallTimer: (() => void) | undefined;
    const originalSet = __abortTimer.set;
    const originalClear = __abortTimer.clear;
    let clearedTimers = 0;
    __abortTimer.set = (callback) => {
      fireStallTimer = callback;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    __abortTimer.clear = () => {
      clearedTimers += 1;
    };
    extension.respondToChild((child) => {
      // 子は assistant の確定だけを返し、それ以降エージェント側ターンで無音になる。
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })}\n`,
        ),
      );
    });
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(fireStallTimer !== undefined, true);
      fireStallTimer?.();
      await new Promise((resolve) => setImmediate(resolve));
      const result = await execution;
      assert.equal(result.isError, true);
      assert.equal(result.details, undefined);
      assert.match(result.content[0].text, /Child stalled: no child events for 15 min/);
      assert.deepEqual(extension.children[0]?.killHistory, ["SIGTERM"]);
      assert.ok(clearedTimers >= 1, "停止時に無進捗タイマーが解除される");
    } finally {
      __abortTimer.set = originalSet;
      __abortTimer.clear = originalClear;
      extension.restore();
    }
  });

  it("stall 後に遅れて届いた message_end で停止理由とエラーを上書きしない", async () => {
    const extension = captureAgentsExtension();
    let fireStallTimer: (() => void) | undefined;
    const originalSet = __abortTimer.set;
    const originalClear = __abortTimer.clear;
    __abortTimer.set = (callback, delayMs) => {
      if (delayMs === 15 * 60_000) fireStallTimer = callback;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    __abortTimer.clear = () => {};
    extension.respondToChild((child) => {
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "initial" }] } })}\n`,
        ),
      );
    });
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      await new Promise((resolve) => setImmediate(resolve));
      fireStallTimer?.();
      // SIGTERM 後、子が close する前に遅れて assistant error を流す。
      extension.children[0]?.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "late child error", content: [] } })}\n`,
        ),
      );
      const result = await execution;
      assert.equal(result.details, undefined);
      assert.match(result.content[0].text, /Child stalled: no child events for 15 min/);
      assert.doesNotMatch(result.content[0].text, /late child error/);
    } finally {
      __abortTimer.set = originalSet;
      __abortTimer.clear = originalClear;
      extension.restore();
    }
  });

  it("tool 実行中は無進捗タイマーを止めて誤発火を防ぐ", async () => {
    const extension = captureAgentsExtension();
    let setCalls = 0;
    let clearCalls = 0;
    const originalSet = __abortTimer.set;
    const originalClear = __abortTimer.clear;
    __abortTimer.set = (callback) => {
      setCalls += 1;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    __abortTimer.clear = () => {
      clearCalls += 1;
    };
    extension.respondToChild((child) => {
      // tool 実行を開始したまま応答が来ない（静かな長時間 bash 相当）。
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", args: { command: "sleep 3600", timeout: 3600 } })}\n`,
        ),
      );
    });
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      await new Promise((resolve) => setImmediate(resolve));
      // 起動直後の初回 arm だけがスケジュールされ、start イベント受信で解除される。
      // tool 実行中は再 arm されないため、これ以上 set が呼ばれない。
      assert.equal(setCalls, 1);
      assert.ok(clearCalls >= 1, "start イベント受信で初回 arm が解除される");
      assert.equal(extension.children[0]?.killHistory.length ?? 0, 0);
      extension.children[0]?.emit("close", 1);
      const result = await execution;
      assert.equal(result.isError, true);
      assert.equal(result.details, undefined);
    } finally {
      __abortTimer.set = originalSet;
      __abortTimer.clear = originalClear;
      extension.restore();
    }
  });

  it("非0終了した子をエラーとして stderr を親へ返す", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stderr.emit("data", Buffer.from("child stderr\n"));
      child.emit("close", 2);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, "Child failed: child stderr\n");
    } finally {
      extension.restore();
    }
  });

  it("長い stderr は末尾を残して親へ返す", async () => {
    const extension = captureAgentsExtension();
    const stderr = `head${"x".repeat(ERROR_OUTPUT_PREVIEW_LIMIT)}tail`;
    extension.respondToChild((child) => {
      child.stderr.emit("data", Buffer.from(stderr));
      child.emit("close", 2);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      const output = result.content[0].text;
      assert.equal(result.isError, true);
      assert.ok(output.length <= `Child failed: `.length + ERROR_OUTPUT_PREVIEW_LIMIT);
      assert.ok(output.includes("tail"));
      assert.match(output, /Output truncated; showing the tail/);
      assert.ok(!output.includes("head"));
    } finally {
      extension.restore();
    }
  });

  it("子プロセスの error イベントを優先して親へ返す", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stderr.emit("data", Buffer.from("stderr fallback\n"));
      child.emit("error", new Error("spawn failed"));
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, "Child failed: spawn failed");
    } finally {
      extension.restore();
    }
  });

  it("子の error stopReason では errorMessage を stderr と最終出力より優先する", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stderr.emit("data", Buffer.from("stderr fallback\n"));
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              stopReason: "error",
              errorMessage: "assistant error",
              content: [{ type: "text", text: "final text" }],
            },
          })}\n`,
        ),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, "Child error: assistant error");
    } finally {
      extension.restore();
    }
  });

  it("exit 0 でも出力のない子をエラーとして親へ返す", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => child.emit("close", 0));
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.equal(result.content[0].text, "Child failed: (no output)");
    } finally {
      extension.restore();
    }
  });

  it("exit 0 で出力がなく stderr がある子は stderr を失敗出力として親へ返す", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      child.stderr.emit(
        "data",
        Buffer.from(`no available model for agent worker: class low; ${fallbackNotRegistered}\n`),
      );
      child.emit("close", 0);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.equal(
        result.content[0].text,
        `Child failed: no available model for agent worker: class low; ${fallbackNotRegistered}\n`,
      );
    } finally {
      extension.restore();
    }
  });

  it("正常終了した子に対する親の abort を無視する", async () => {
    const extension = captureAgentsExtension();
    const controller = new AbortController();
    extension.respondToChild((child) => child.emit("close", 0));
    try {
      await extension.sessionStart();
      await extension.executeSubagent({ agent: "worker", task: "work" }, controller.signal);
      controller.abort();

      assert.deepEqual(extension.children[0]?.killHistory, []);
    } finally {
      extension.restore();
    }
  });

  it("設定エラーでは拡張のロードが失敗する", () => {
    assert.throws(
      () => captureAgentsExtension({ error: "invalid config" }),
      /agents\.yaml: invalid config/,
    );
  });

  it("空の task を拒否し、子プロセスを起動しない", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "" });
      assert.equal(result.content[0].text, "Invalid parameters. Provide a task.");
      assert.equal(extension.spawnCalls.length, 0);
    } finally {
      extension.restore();
    }
  });

  it("設定エラーでは session_start の登録前にロードが失敗する", () => {
    assert.throws(
      () => captureAgentsExtension({ error: "invalid config" }),
      /agents\.yaml: invalid config/,
    );
  });
});

describe("subagent の表示", () => {
  it("呼び出し時に subagent と agent 名を表示する", () => {
    const extension = captureAgentsExtension();
    try {
      const rendered = extension.renderCall(
        { agent: "worker" },
        { fg: (_color: string, text: string) => text, bold: (text: string) => text },
      ) as Text;
      assert.ok(rendered.render(200).some((line) => line.includes("subagent worker")));
    } finally {
      extension.restore();
    }
  });

  it("renders each action as one call-summary row with a completion time", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          cwd: "/child",
          pending: false,
          exitCode: 0,
          messages: [],
          actions: [
            {
              toolCallId: "call-1",
              name: "edit",
              args: { path: "/child/a.ts", edits: [{ oldText: "x", newText: "y" }] },
              startedAt: 1000,
              endedAt: 2500,
              result: { content: [{ type: "text", text: "" }] },
              isError: false,
            },
          ],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        {},
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
      );
      const lines = (rendered as Container).render(200);
      const actionsStart = lines.findIndex((line) => line.includes("┌─── Actions"));
      const actionRows = lines.slice(actionsStart + 1, -1);
      const endedAt = new Date(2500);
      const stamp = [endedAt.getHours(), endedAt.getMinutes(), endedAt.getSeconds()]
        .map((part) => String(part).padStart(2, "0"))
        .join(":");
      assert.deepEqual(actionRows, ["edit ./a.ts — edited 1 block(s)".padEnd(192) + stamp]);
    } finally {
      extension.restore();
    }
  });

  it("確定結果に session 行を表示し部分表示では出さない", () => {
    const extension = captureAgentsExtension();
    const makeDetails = () => ({
      results: [
        {
          agent: "worker",
          task: "work",
          cwd: "/child",
          pending: false,
          exitCode: 0,
          sessionId: "child-id",
          messages: [],
          actions: [],
          stderr: "",
        },
      ],
    });
    try {
      const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
      const rendered = extension.renderResult(
        { content: [], details: makeDetails() },
        { isPartial: false },
        theme,
      ) as Container;
      assert.ok(rendered.render(200).some((line) => line.includes("session: child-id")));
      const partial = extension.renderResult(
        { content: [], details: makeDetails() },
        { isPartial: true },
        theme,
      ) as Container;
      assert.equal(
        partial.render(200).some((line) => line.includes("session: child-id")),
        false,
      );
    } finally {
      extension.restore();
    }
  });

  it("呼び出し時に resume・fork 対象のセッションを表示する", () => {
    const extension = captureAgentsExtension();
    try {
      const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
      const resumed = extension.renderCall(
        { agent: "worker", session: "/sessions/subagents/2026-10-22T08-00-00-123Z_old-id.jsonl" },
        theme,
      ) as Text;
      assert.ok(
        resumed
          .render(200)
          .some((line) =>
            line.includes("subagent worker (resume 2026-10-22T08-00-00-123Z_old-id.jsonl)"),
          ),
      );
      const forked = extension.renderCall(
        { agent: "worker", session: "old-id", fork: true },
        theme,
      ) as Text;
      assert.ok(forked.render(200).some((line) => line.includes("subagent worker (fork old-id)")));
    } finally {
      extension.restore();
    }
  });

  it("renders unfinished child tools with Running... and no completion time", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          cwd: "/child",
          pending: false,
          exitCode: 0,
          messages: [],
          actions: [{ toolCallId: "call-1", name: "edit", args: { path: "a.ts" } }],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        {},
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
      );
      const lines = (rendered as Container).render(200);
      const actionsStart = lines.findIndex((line) => line.includes("┌─── Actions"));
      assert.deepEqual(lines.slice(actionsStart + 1, -1), ["edit ./a.ts — Running..."]);
    } finally {
      extension.restore();
    }
  });

  it("実行中はブロックの末尾にスピナー行を表示する", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          cwd: "/child",
          pending: true,
          exitCode: 0,
          messages: [],
          actions: [],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        {},
        {
          fg: (color: string, text: string) => `[${color}]${text}`,
          bold: (text: string) => `*${text}*`,
        },
      );
      const lines = (rendered as Container).render(200);
      assert.equal(
        lines.at(-1) &&
          SPINNER_FRAMES.some((frame) => lines.at(-1)?.includes(`[muted]${frame} worker`)),
        true,
      );
    } finally {
      extension.restore();
    }
  });

  it("再描画時に待機スピナーのフレームを進める", () => {
    const extension = captureAgentsExtension();
    const originalNow = __spinnerTimers.now;
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          cwd: "/child",
          pending: true,
          exitCode: 0,
          messages: [],
          actions: [],
          stderr: "",
        },
      ],
    };
    try {
      __spinnerTimers.now = () => 0;
      const rendered = extension.renderResult(
        { content: [], details },
        {},
        {
          fg: (color: string, text: string) => `[${color}]${text}`,
          bold: (text: string) => `*${text}*`,
        },
      ) as Container;
      const initialLines = rendered.render(200);

      __spinnerTimers.now = () => 80;
      const nextLines = rendered.render(200);

      assert.deepEqual(
        [initialLines.length, nextLines.length, initialLines.at(-1), nextLines.at(-1)],
        [4, 4, "[muted]⠋ worker", "[muted]⠙ worker"],
      );
    } finally {
      __spinnerTimers.now = originalNow;
      extension.restore();
    }
  });

  it("実行確定時に表示済みのスピナー行を消す", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          cwd: "/child",
          pending: true,
          exitCode: 0,
          messages: [],
          actions: [],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        {},
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
      ) as Container;
      const displayedSpinnerLine = rendered
        .render(200)
        .some((line) => SPINNER_FRAMES.some((frame) => line.includes(`${frame} worker`)));

      details.results[0]!.pending = false;
      const clearedSpinnerLine = rendered
        .render(200)
        .some((line) => SPINNER_FRAMES.some((frame) => line.includes(`${frame} worker`)));

      assert.deepEqual([displayedSpinnerLine, clearedSpinnerLine], [true, false]);
    } finally {
      extension.restore();
    }
  });

  it("task、Actions、確定した Output の内容を展開表示する", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "inspect files",
          cwd: "/child",
          pending: false,
          exitCode: 0,
          messages: [{ role: "assistant", content: [{ type: "text", text: "finished" }] }],
          actions: [
            {
              toolCallId: "call-1",
              name: "bash",
              args: { command: "pwd" },
              startedAt: 1000,
              endedAt: 1100,
              result: { content: [{ type: "text", text: "/child" }] },
              isError: false,
            },
          ],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        { isPartial: false },
        {
          fg: (color: string, text: string) => `[${color}]${text}`,
          bold: (text: string) => `*${text}*`,
        },
      ) as Container;
      const lines = rendered.render(200);
      const sectionLines = lines
        .filter((line) => line.startsWith("[muted]┌") || line.startsWith("[muted]└"))
        .map((line) => line.trimEnd());
      assert.deepEqual(sectionLines, [
        "[muted]┌─── Task ──────",
        "[muted]└───────────────",
        "[muted]┌─── Actions ───",
        "[muted]└───────────────",
        "[muted]┌─── Output ────",
        "[muted]└───────────────",
      ]);
      assert.ok(lines.some((line) => line.includes("inspect files")));
      assert.ok(lines.some((line) => line.includes("[text]inspect files")));
      assert.ok(lines.some((line) => line.includes("pwd")));
      assert.ok(lines.some((line) => line.includes("finished")));
    } finally {
      extension.restore();
    }
  });

  it("ツール利用がない場合は Actions を表示しない", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        { agent: "worker", task: "work", exitCode: 0, messages: [], actions: [], stderr: "" },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        {},
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
      );
      const lines = (rendered as Container).render(200);
      assert.equal(
        lines.some((line) => line.includes("┌─── Actions ")),
        false,
      );
      assert.equal(lines.filter((line) => line.trimEnd() === "└───────────────").length, 1);
    } finally {
      extension.restore();
    }
  });

  it("出力が確定するまで Output を表示しない", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          exitCode: 0,
          messages: [{ role: "assistant", content: [{ type: "text", text: "partial final" }] }],
          actions: [],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        { isPartial: true },
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
      );
      const lines = (rendered as Container).render(200);
      assert.equal(
        lines.some((line) => line.includes("┌─── Output ")),
        false,
      );
      assert.equal(lines.filter((line) => line.trimEnd() === "└───────────────").length, 1);
    } finally {
      extension.restore();
    }
  });

  it("出力がある場合だけ Output を表示する", () => {
    const extension = captureAgentsExtension();
    const details = {
      results: [
        {
          agent: "worker",
          task: "work",
          exitCode: 0,
          messages: [{ role: "assistant", content: [{ type: "text", text: "done" }] }],
          actions: [],
          stderr: "",
        },
      ],
    };
    try {
      const rendered = extension.renderResult(
        { content: [], details },
        { isPartial: false },
        {
          fg: (_color: string, text: string) => text,
          bold: (text: string) => text,
        },
      );
      const lines = (rendered as Container).render(200);
      assert.ok(lines.some((line) => line.includes("┌─── Output ")));
      assert.equal(lines.filter((line) => line.trimEnd() === "└───────────────").length, 2);
    } finally {
      extension.restore();
    }
  });
});

describe("independent child session storage", () => {
  const header = {
    type: "session",
    version: 3,
    id: "child-id",
    timestamp: "2026-10-22T08:00:00.123Z",
    cwd: "/parent",
  };

  function emitHeader(child: FakeChild): void {
    child.stdout.emit("data", Buffer.from(`${JSON.stringify(header)}\n`));
  }

  it("passes only new-session storage and agent arguments", () => {
    assert.deepEqual(childInvocationArgs("junior", "do the thing", "/sessions/subagents"), [
      "--mode",
      "json",
      "-p",
      "--agent",
      "junior",
      "--session-dir",
      "/sessions/subagents",
      "Task: do the thing",
    ]);
  });

  it("passes session continuation arguments for resume and fork", () => {
    assert.deepEqual(
      childInvocationArgs("junior", "continue work", "/sessions/subagents", {
        path: "/sessions/subagents/a_child.jsonl",
        fork: false,
      }),
      [
        "--mode",
        "json",
        "-p",
        "--agent",
        "junior",
        "--session-dir",
        "/sessions/subagents",
        "--session",
        "/sessions/subagents/a_child.jsonl",
        "Task: continue work",
      ],
    );
    assert.deepEqual(
      childInvocationArgs("junior", "branch work", "/sessions/subagents", {
        path: "/sessions/subagents/a_child.jsonl",
        fork: true,
      }),
      [
        "--mode",
        "json",
        "-p",
        "--agent",
        "junior",
        "--session-dir",
        "/sessions/subagents",
        "--fork",
        "/sessions/subagents/a_child.jsonl",
        "Task: branch work",
      ],
    );
  });

  it("records the header before completion and excludes child history from references", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      const child = extension.children[0]!;
      emitHeader(child);
      const start = extension.appendedEntries[0]!;
      const sessionDir = join(parentSessionDir(), "subagents");
      const sessionFile = join(sessionDir, "2026-10-22T08-00-00-123Z_child-id.jsonl");
      assert.deepEqual(start, {
        customType: "agents.subagent-session",
        data: {
          invocationId: "call",
          source: "subagent",
          agent: "worker",
          task: "work",
          cwd: "/parent",
          sessionDir,
          mode: "new",
          phase: "start",
          startedAtMs: start.data.startedAtMs,
          sessionId: "child-id",
          sessionFile,
        },
      });
      assert.equal(typeof start.data.startedAtMs, "number");
      child.stdout.emit(
        "data",
        Buffer.from(
          `${JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "private reasoning" },
                { type: "text", text: "done" },
              ],
              stopReason: "stop",
            },
          })}\n`,
        ),
      );
      child.emit("close", 0);
      const result = await execution;
      assert.equal(result.content[0].text, "done\n\nsession: child-id");
      const expectedEndData = { ...start.data };
      delete expectedEndData.startedAtMs;
      assert.deepEqual(extension.appendedEntries[1], {
        customType: start.customType,
        data: {
          ...expectedEndData,
          phase: "end",
          endedAtMs: extension.appendedEntries[1]!.data.endedAtMs,
          exitCode: 0,
          stopReason: "stop",
          sessionFileExists: false,
        },
      });
      assert.equal(typeof extension.appendedEntries[1]!.data.endedAtMs, "number");
      assert.equal(extension.appendedEntries.length, 2);
      assert.equal(JSON.stringify(extension.appendedEntries).includes("private reasoning"), false);
      assert.equal(result.details, undefined);
    } finally {
      extension.restore();
    }
  });

  it("stores a session reference instead of copying verified child messages and actions", async () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const temporaryAgentDir = mkdtempSync(join(tmpdir(), "agents-session-reference-"));
    let extension: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      process.env.PI_CODING_AGENT_DIR = temporaryAgentDir;
      const sessionDir = join(parentSessionDir(), "subagents");
      let expectedSessionId = "";
      let expectedFileName = "";
      extension = captureAgentsExtension();
      extension.respondToChild((child) => {
        const manager = SessionManager.create("/parent", sessionDir);
        const sessionHeader = manager.getHeader();
        assert.ok(sessionHeader);
        expectedSessionId = sessionHeader.id;
        expectedFileName = `${sessionHeader.timestamp.replace(/[:.]/g, "-")}_${sessionHeader.id}.jsonl`;
        child.stdout.emit("data", Buffer.from(`${JSON.stringify(sessionHeader)}\n`));

        const userMessage = {
          role: "user",
          content: "Task: work",
          timestamp: Date.now(),
        } as unknown as Parameters<typeof manager.appendMessage>[0];
        const toolCallMessage = {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "child-tool-call",
              name: "bash",
              arguments: { command: "printf output" },
            },
          ],
          stopReason: "toolUse",
          timestamp: Date.now(),
        } as unknown as Parameters<typeof manager.appendMessage>[0];
        const toolResultMessage = {
          role: "toolResult",
          toolCallId: "child-tool-call",
          toolName: "bash",
          content: [{ type: "text", text: "output" }],
          isError: false,
          timestamp: Date.now(),
        } as unknown as Parameters<typeof manager.appendMessage>[0];
        const finalMessage = {
          role: "assistant",
          content: [{ type: "text", text: "completed" }],
          stopReason: "stop",
          timestamp: Date.now(),
        } as unknown as Parameters<typeof manager.appendMessage>[0];
        const messages = [userMessage, toolCallMessage, toolResultMessage, finalMessage];
        messages.forEach((message) => manager.appendMessage(message));

        const events = [
          ...messages.slice(0, 2).map((message) => ({ type: "message_end", message })),
          {
            type: "tool_execution_start",
            toolCallId: "child-tool-call",
            toolName: "bash",
            args: { command: "printf output" },
          },
          {
            type: "tool_execution_end",
            toolCallId: "child-tool-call",
            toolName: "bash",
            result: { content: [{ type: "text", text: "output" }] },
            isError: false,
          },
          { type: "message_end", message: toolResultMessage },
          { type: "message_end", message: finalMessage },
        ];
        child.stdout.emit(
          "data",
          Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`),
        );
        child.emit("close", 0);
      });

      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.ok(result.details);
      const childResult = result.details.results[0];
      const reference = childResult.sessionReference;
      assert.ok(reference);
      assert.equal(reference.version, 1);
      assert.equal(reference.invocationId, "call");
      assert.equal(reference.sessionId, expectedSessionId);
      assert.equal(reference.fileName, expectedFileName);
      assert.equal(reference.toolCallTimings.length, 1);
      assert.equal(reference.toolCallTimings[0]?.toolCallId, "child-tool-call");
      assert.equal("messages" in childResult, false);
      assert.equal("actions" in childResult, false);
      assert.equal(JSON.stringify(reference).includes(sessionDir), false);
      assert.equal(result.content[0].text, `completed\n\nsession: ${expectedSessionId}`);
      assert.equal(result.isError, undefined);
    } finally {
      extension?.restore();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(temporaryAgentDir, { recursive: true, force: true });
    }
  });

  it("omits details and preserves the parent output when the child session file is invalid", async () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const temporaryAgentDir = mkdtempSync(join(tmpdir(), "agents-invalid-session-reference-"));
    let extension: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      process.env.PI_CODING_AGENT_DIR = temporaryAgentDir;
      const currentExtension = captureAgentsExtension();
      extension = currentExtension;
      let expectedSessionId = "";
      currentExtension.respondToChild((child) => {
        const sessionDir = join(parentSessionDir(), "subagents");
        mkdirSync(sessionDir, { recursive: true });
        const manager = SessionManager.create("/parent", sessionDir);
        const sessionHeader = manager.getHeader();
        assert.ok(sessionHeader);
        expectedSessionId = sessionHeader.id;
        child.stdout.emit("data", Buffer.from(`${JSON.stringify(sessionHeader)}\n`));
        const sessionFileName = `${sessionHeader.timestamp.replace(/[:.]/g, "-")}_${sessionHeader.id}.jsonl`;
        writeFileSync(join(sessionDir, sessionFileName), "not-json\n");
        const finalMessage = {
          role: "assistant",
          content: [{ type: "text", text: "child report" }],
          stopReason: "stop",
          timestamp: Date.now(),
        };
        child.stdout.emit(
          "data",
          Buffer.from(`${JSON.stringify({ type: "message_end", message: finalMessage })}\n`),
        );
        child.emit("close", 0);
      });

      await currentExtension.sessionStart();
      const result = await currentExtension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.details, undefined);
      assert.equal(result.content[0].text, `child report\n\nsession: ${expectedSessionId}`);
      assert.equal(result.isError, undefined);
    } finally {
      extension?.restore();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(temporaryAgentDir, { recursive: true, force: true });
    }
  });

  for (const referenceFailure of [
    "header-id-mismatch",
    "overlapping-range",
    "message-mismatch",
    "duplicate-tool-call-id",
    "missing-tool-call-id",
  ] as const) {
    it(`omits details when the child session reference has ${referenceFailure}`, async () => {
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      const temporaryAgentDir = mkdtempSync(join(tmpdir(), "agents-session-reference-invalid-"));
      let extension: ReturnType<typeof captureAgentsExtension> | undefined;
      try {
        process.env.PI_CODING_AGENT_DIR = temporaryAgentDir;
        const sessionDir = join(parentSessionDir(), "subagents");
        mkdirSync(sessionDir, { recursive: true });
        const manager = SessionManager.create("/parent", sessionDir);
        const sessionHeader = manager.getHeader();
        assert.ok(sessionHeader);
        const sessionFileName = `${sessionHeader.timestamp.replace(/[:.]/g, "-")}_${sessionHeader.id}.jsonl`;
        const sessionFile = join(sessionDir, sessionFileName);
        const overlappingBranch =
          referenceFailure === "overlapping-range"
            ? ([
                {
                  type: "custom",
                  id: "previous-start",
                  parentId: null,
                  timestamp: new Date(Date.now() - 60_000).toISOString(),
                  customType: "agents.subagent-session",
                  data: {
                    invocationId: "previous-run",
                    sessionFile,
                    phase: "start",
                    startedAtMs: Date.now() - 60_000,
                  },
                },
                {
                  type: "custom",
                  id: "previous-end",
                  parentId: "previous-start",
                  timestamp: new Date(Date.now() + 60_000).toISOString(),
                  customType: "agents.subagent-session",
                  data: {
                    invocationId: "previous-run",
                    sessionFile,
                    phase: "end",
                    endedAtMs: Date.now() + 60_000,
                  },
                },
              ] as ReturnType<SessionManager["getBranch"]>)
            : undefined;
        const currentExtension = captureAgentsExtension(undefined, { branch: overlappingBranch });
        extension = currentExtension;
        currentExtension.respondToChild((child) => {
          child.stdout.emit("data", Buffer.from(`${JSON.stringify(sessionHeader)}\n`));
          const userMessage = {
            role: "user",
            content: "Task: work",
            timestamp: Date.now(),
          } as unknown as Parameters<typeof manager.appendMessage>[0];
          const toolCallMessage = {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "child-tool-call",
                name: "bash",
                arguments: { command: "printf output" },
              },
            ],
            stopReason: "toolUse",
            timestamp: Date.now(),
          } as unknown as Parameters<typeof manager.appendMessage>[0];
          const toolResultMessage = {
            role: "toolResult",
            toolCallId: "child-tool-call",
            toolName: "bash",
            content: [{ type: "text", text: "output" }],
            isError: false,
            timestamp: Date.now(),
          } as unknown as Parameters<typeof manager.appendMessage>[0];
          const finalMessage = {
            role: "assistant",
            content: [{ type: "text", text: "completed" }],
            stopReason: "stop",
            timestamp: Date.now(),
          } as unknown as Parameters<typeof manager.appendMessage>[0];
          const messages = [userMessage, toolCallMessage, toolResultMessage, finalMessage];
          messages.forEach((message) => manager.appendMessage(message));

          if (
            referenceFailure === "header-id-mismatch" ||
            referenceFailure === "message-mismatch"
          ) {
            const records = readFileSync(sessionFile, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as Record<string, any>);
            if (referenceFailure === "header-id-mismatch") records[0]!.id = "another-session";
            else records.at(-1)!.message.content[0].text = "tampered output";
            writeFileSync(
              sessionFile,
              `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
            );
          }

          const toolStart = {
            type: "tool_execution_start",
            ...(referenceFailure === "missing-tool-call-id"
              ? {}
              : { toolCallId: "child-tool-call" }),
            toolName: "bash",
            args: { command: "printf output" },
          };
          const events = [
            { type: "message_end", message: userMessage },
            { type: "message_end", message: toolCallMessage },
            toolStart,
            ...(referenceFailure === "duplicate-tool-call-id" ? [toolStart] : []),
            {
              type: "tool_execution_end",
              toolCallId: "child-tool-call",
              toolName: "bash",
              result: { content: [{ type: "text", text: "output" }] },
              isError: false,
            },
            { type: "message_end", message: toolResultMessage },
            { type: "message_end", message: finalMessage },
          ];
          child.stdout.emit(
            "data",
            Buffer.from(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`),
          );
          child.emit("close", 0);
        });

        await currentExtension.sessionStart();
        const result = await currentExtension.executeSubagent({ agent: "worker", task: "work" });
        assert.equal(result.details, undefined);
        assert.match(result.content[0]!.text, /completed/);
        assert.equal(result.isError, undefined);
      } finally {
        extension?.restore();
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        rmSync(temporaryAgentDir, { recursive: true, force: true });
      }
    });
  }

  for (const failure of [
    "nonzero",
    "signal",
    "spawn-error",
    "empty-output",
    "assistant-error",
  ] as const) {
    it(`records an end reference for ${failure}`, async () => {
      const extension = captureAgentsExtension();
      extension.respondToChild((child) => {
        if (failure !== "spawn-error") emitHeader(child);
        if (failure === "spawn-error") child.emit("error", new Error("cannot spawn child"));
        else if (failure === "assistant-error") {
          child.stdout.emit(
            "data",
            Buffer.from(
              `${JSON.stringify({
                type: "message_end",
                message: {
                  role: "assistant",
                  content: [],
                  stopReason: "error",
                  errorMessage: "provider failed",
                },
              })}\n`,
            ),
          );
          child.emit("close", 0);
        } else child.emit("close", failure === "nonzero" ? 2 : failure === "signal" ? null : 0);
      });
      try {
        await extension.sessionStart();
        const result = await extension.executeSubagent({ agent: "worker", task: "work" });
        assert.equal(result.isError, true);
        const end = extension.appendedEntries.at(-1)!.data;
        assert.equal(end.phase, "end");
        assert.equal(end.invocationId, "call");
        assert.equal(end.sessionFileExists, false);
        assert.equal(
          end.exitCode,
          failure === "nonzero" ? 2 : failure === "signal" || failure === "spawn-error" ? 1 : 0,
        );
        if (failure === "spawn-error") {
          assert.equal(extension.appendedEntries.length, 1);
          assert.equal("sessionId" in end, false);
          assert.equal("sessionFile" in end, false);
          assert.equal(end.errorMessage, "cannot spawn child");
        } else assert.equal(end.sessionId, header.id);
        if (failure === "signal") assert.equal(end.stopReason, "killed");
        if (failure === "assistant-error") assert.equal(end.errorMessage, "provider failed");
      } finally {
        extension.restore();
      }
    });
  }

  it("records synchronous launch failures without inventing a child session", async () => {
    const extension = captureAgentsExtension();
    __spawn.current = (() => {
      throw new Error("launch failed");
    }) as typeof __spawn.current;
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.deepEqual(
        extension.appendedEntries.map((entry) => entry.data.phase),
        ["end"],
      );
      assert.equal(extension.appendedEntries[0]!.data.errorMessage, "launch failed");
      assert.equal("sessionId" in extension.appendedEntries[0]!.data, false);
    } finally {
      extension.restore();
    }
  });

  it("keeps the same child identity when an active child is aborted", async () => {
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const controller = new AbortController();
      const execution = extension.executeSubagent(
        { agent: "worker", task: "work" },
        controller.signal,
      );
      emitHeader(extension.children[0]!);
      controller.abort();
      const result = await execution;
      assert.equal(result.isError, true);
      assert.deepEqual(
        extension.appendedEntries.map((entry) => entry.data.phase),
        ["start", "end"],
      );
      const end = extension.appendedEntries[1]!.data;
      assert.equal(end.sessionId, header.id);
      assert.equal(end.stopReason, "aborted");
      assert.equal(end.errorMessage, "Subagent was aborted");
    } finally {
      extension.restore();
    }
  });

  it("records a stalled child with its acquired session reference", async () => {
    const extension = captureAgentsExtension();
    const originalTimers = { ...__abortTimer };
    let fireStall: (() => void) | undefined;
    __abortTimer.set = (callback, delayMs) => {
      if (delayMs === 15 * 60_000) fireStall = callback;
      return callback as unknown as ReturnType<typeof setTimeout>;
    };
    __abortTimer.clear = () => {};
    try {
      await extension.sessionStart();
      const execution = extension.executeSubagent({ agent: "worker", task: "work" });
      emitHeader(extension.children[0]!);
      assert.ok(fireStall);
      fireStall();
      const result = await execution;
      assert.equal(result.isError, true);
      const end = extension.appendedEntries.at(-1)!.data;
      assert.equal(end.phase, "end");
      assert.equal(end.sessionId, header.id);
      assert.equal(end.stopReason, "stalled");
      assert.equal(end.errorMessage, "Child stalled: no child events for 15 min");
      assert.equal(end.sessionFileExists, false);
    } finally {
      Object.assign(__abortTimer, originalTimers);
      extension.restore();
    }
  });

  it("uses native pi persistence for parallel runs and new extension instances", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "agents-native-sessions-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = temporaryRoot;
    const savedFiles: string[] = [];
    try {
      for (let instance = 0; instance < 2; instance++) {
        const extension = captureAgentsExtension();
        try {
          await extension.sessionStart();
          const executions = [0, 1].map((index) =>
            extension.executeSubagent(
              { agent: "worker", task: "same task" },
              undefined,
              undefined,
              `call-${instance}-${index}`,
            ),
          );
          for (const child of [...extension.children].reverse()) {
            const call = extension.spawnCalls[extension.children.indexOf(child)]!;
            const sessionDir = call.args[call.args.indexOf("--session-dir") + 1]!;
            assert.equal(sessionDir, join(parentSessionDir(), "subagents"));
            const manager = SessionManager.create(call.cwd!, sessionDir);
            const sessionFile = manager.getSessionFile()!;
            assert.equal(existsSync(sessionFile), false);
            child.stdout.emit("data", Buffer.from(`${JSON.stringify(manager.getHeader())}\n`));
            assert.equal(extension.appendedEntries.at(-1)!.data.sessionFile, sessionFile);
            assert.equal(existsSync(sessionFile), false);
            manager.appendMessage({ role: "user", content: "same task", timestamp: Date.now() });
            assert.equal(existsSync(sessionFile), true);
            succeedChild(child);
            savedFiles.push(sessionFile);
          }
          await Promise.all(executions);
          const starts = extension.appendedEntries.filter((entry) => entry.data.phase === "start");
          const ends = extension.appendedEntries.filter((entry) => entry.data.phase === "end");
          assert.equal(starts.length, 2);
          assert.equal(ends.length, 2);
          for (const start of starts) {
            const end = ends.find((entry) => entry.data.invocationId === start.data.invocationId)!;
            assert.equal(end.data.sessionId, start.data.sessionId);
            assert.equal(end.data.sessionFile, start.data.sessionFile);
            assert.equal(end.data.sessionFileExists, true);
            const records = readFileSync(end.data.sessionFile as string, "utf8")
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line));
            assert.equal(records[0].id, end.data.sessionId);
            assert.equal(records[0].parentSession, undefined);
            assert.ok(records.some((record) => record.message?.content === "same task"));
          }
        } finally {
          extension.restore();
        }
      }
      assert.equal(new Set(savedFiles).size, 4);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("resolves absolute files, exact IDs and partial IDs inside the subagent directory", () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "agents-resolve-sessions-"));
    try {
      const sessionDir = join(temporaryRoot, "subagents");
      mkdirSync(sessionDir, { recursive: true });
      const sessionFile = join(sessionDir, "2026-10-22T08-00-00-123Z_id-a.jsonl");
      writeFileSync(sessionFile, "");
      assert.deepEqual(resolveChildSession(sessionFile, sessionDir), { path: sessionFile });
      assert.deepEqual(resolveChildSession("id-a", sessionDir), { path: sessionFile });
      assert.deepEqual(resolveChildSession("id-", sessionDir), { path: sessionFile });
      writeFileSync(join(sessionDir, "timestamp_id-ab.jsonl"), "");
      assert.deepEqual(resolveChildSession("id-a", sessionDir), { path: sessionFile });
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("rejects sessions outside the directory, without a match, or ambiguous", () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "agents-resolve-sessions-"));
    try {
      const sessionDir = join(temporaryRoot, "subagents");
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(join(sessionDir, "2026-10-22T08-00-00-123Z_id-a.jsonl"), "");
      writeFileSync(join(sessionDir, "2026-10-22T08-00-00-123Z_id-b.jsonl"), "");

      const outside = join(temporaryRoot, "subagents-other", "session.jsonl");
      mkdirSync(join(temporaryRoot, "subagents-other"));
      writeFileSync(outside, "");
      assert.ok("error" in resolveChildSession(outside, sessionDir));
      assert.ok("error" in resolveChildSession(join(sessionDir, "missing.jsonl"), sessionDir));
      assert.ok("error" in resolveChildSession("missing", sessionDir));
      assert.ok("error" in resolveChildSession("id-", sessionDir));
      assert.ok("error" in resolveChildSession("nested/path.jsonl", sessionDir));
      assert.ok("error" in resolveChildSession("id-a", join(temporaryRoot, "other", "subagents")));

      mkdirSync(join(sessionDir, "notebook-dir"));
      assert.ok("error" in resolveChildSession(join(sessionDir, "notebook-dir"), sessionDir));
      writeFileSync(join(sessionDir, "notes.txt"), "");
      const notJsonl = resolveChildSession(join(sessionDir, "notes.txt"), sessionDir);
      assert.ok("error" in notJsonl);
      assert.match(notJsonl.error, /\.jsonl extension/);
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("rejects fork without a session and unresolvable sessions before spawning", async () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const temporaryAgentDir = mkdtempSync(join(tmpdir(), "agents-unknown-session-"));
    process.env.PI_CODING_AGENT_DIR = temporaryAgentDir;
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      const forkOnly = await extension.executeSubagent({
        agent: "worker",
        task: "work",
        fork: true,
      });
      assert.equal(forkOnly.isError, true);
      assert.match(forkOnly.content[0].text, /fork requires a session/);

      const missingDirectory = await extension.executeSubagent({
        agent: "worker",
        task: "work",
        session: "missing-id",
      });
      assert.equal(missingDirectory.isError, true);
      assert.match(missingDirectory.content[0].text, /child session directory not found/);

      const sessionDir = join(parentSessionDir(), "subagents");
      mkdirSync(sessionDir, { recursive: true });
      const unknown = await extension.executeSubagent({
        agent: "worker",
        task: "work",
        session: "missing-id",
      });
      assert.equal(unknown.isError, true);
      assert.match(unknown.content[0].text, /child session not found/);
      assert.equal(extension.children.length, 0);
    } finally {
      extension.restore();
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(temporaryAgentDir, { recursive: true, force: true });
    }
  });

  it("resumes an existing child session by ID and records the continuation reference", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "agents-resume-sessions-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = temporaryRoot;
    try {
      const sessionDir = join(parentSessionDir(), "subagents");
      mkdirSync(sessionDir, { recursive: true });
      const sessionFile = join(sessionDir, "2026-10-22T08-00-00-123Z_old-id.jsonl");
      writeFileSync(sessionFile, "");
      const extension = captureAgentsExtension();
      try {
        await extension.sessionStart();
        const execution = extension.executeSubagent({
          agent: "worker",
          task: "continue",
          session: "old-id",
        });
        const spawnCall = extension.spawnCalls[0]!;
        assert.equal(spawnCall.args[spawnCall.args.indexOf("--session") + 1], sessionFile);
        const child = extension.children[0]!;
        emitHeader(child);
        const start = extension.appendedEntries[0]!;
        assert.equal(start.data.mode, "resume");
        assert.equal(start.data.resumedFrom, sessionFile);
        succeedChild(child);
        const result = await execution;
        assert.equal(result.content[0].text, "done\n\nsession: child-id");
        const end = extension.appendedEntries[1]!;
        assert.equal(end.data.mode, "resume");
        assert.equal(end.data.resumedFrom, sessionFile);
      } finally {
        extension.restore();
      }
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("forks an existing child session by path and records the fork reference", async () => {
    const temporaryRoot = mkdtempSync(join(tmpdir(), "agents-fork-sessions-"));
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = temporaryRoot;
    try {
      const sessionDir = join(parentSessionDir(), "subagents");
      mkdirSync(sessionDir, { recursive: true });
      const sessionFile = join(sessionDir, "2026-10-22T08-00-00-123Z_old-id.jsonl");
      writeFileSync(sessionFile, "");
      const extension = captureAgentsExtension();
      try {
        await extension.sessionStart();
        const execution = extension.executeSubagent({
          agent: "worker",
          task: "branch",
          session: sessionFile,
          fork: true,
        });
        const spawnCall = extension.spawnCalls[0]!;
        assert.equal(spawnCall.args[spawnCall.args.indexOf("--fork") + 1], sessionFile);
        const child = extension.children[0]!;
        emitHeader(child);
        const start = extension.appendedEntries[0]!;
        assert.equal(start.data.mode, "fork");
        assert.equal(start.data.resumedFrom, sessionFile);
        succeedChild(child);
        await execution;
      } finally {
        extension.restore();
      }
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  });

  it("appends the session line to failed reports when the child ID is known", async () => {
    const extension = captureAgentsExtension();
    extension.respondToChild((child) => {
      emitHeader(child);
      child.emit("close", 2);
    });
    try {
      await extension.sessionStart();
      const result = await extension.executeSubagent({ agent: "worker", task: "work" });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /\nsession: child-id$/);
    } finally {
      extension.restore();
    }
  });

  it.each(["resume", "fork"])("uses the parent store for %s by session id", async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "agents-session-store-"));
    const extension = captureAgentsExtension();
    try {
      const parentDir = join(root, "sessions");
      extension.context.sessionManager.getSessionDir = () => parentDir;
      const sessionDir = join(parentDir, "subagents");
      const original = SessionManager.create(root, sessionDir);
      original.appendMessage({ role: "user", content: "original", timestamp: Date.now() });
      await extension.sessionStart();
      const execution = extension.executeSubagent({
        agent: "worker",
        task: "continue",
        session: original.getSessionId(),
        fork: mode === "fork",
      });
      const call = extension.spawnCalls[0]!;
      const source = call.args[call.args.indexOf(mode === "fork" ? "--fork" : "--session") + 1]!;
      const dir = call.args[call.args.indexOf("--session-dir") + 1]!;
      assert.equal(dir, sessionDir);
      assert.equal(source, original.getSessionFile());
      const manager =
        mode === "fork"
          ? SessionManager.forkFrom(source, call.cwd!, dir)
          : SessionManager.open(source, dir);
      assert.equal(manager.getCwd(), mode === "fork" ? call.cwd : root);
      const child = extension.children[0]!;
      child.stdout.emit("data", Buffer.from(`${JSON.stringify(manager.getHeader())}\n`));
      succeedChild(child);
      await execution;
      const end = extension.appendedEntries.at(-1)!.data;
      assert.equal(end.sessionDir, sessionDir);
      assert.equal(end.sessionFile, manager.getSessionFile());
      assert.equal(end.resumedFrom, source);
      assert.equal(end.sessionFileExists, true);
    } finally {
      extension.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("shares the top-level store with a grandchild", async () => {
    const previousDir = process.env.PI_SUBAGENT_SESSION_DIR;
    const parent = captureAgentsExtension();
    parent.respondToChild(succeedChild);
    try {
      await parent.sessionStart();
      await parent.executeSubagent({ agent: "worker", task: "work" });
      const spawn = parent.spawnCalls[0]!;
      const dir = spawn.args[spawn.args.indexOf("--session-dir") + 1]!;
      assert.equal(dir, join(parentSessionDir(), "subagents"));
      assert.equal(spawn.env?.PI_SUBAGENT_SESSION_DIR, dir);
      process.env.PI_SUBAGENT_SESSION_DIR = dir;
      const child = captureAgentsExtension({ config }, { flags: { agent: "worker" } });
      child.context.cwd = spawn.cwd!;
      child.context.sessionManager.getSessionDir = () => dir;
      child.respondToChild(succeedChild);
      try {
        await child.sessionStart();
        await child.executeSubagent({ agent: "chat", task: "nested" });
        const grandchild = child.spawnCalls[0]!;
        assert.equal(grandchild.args[grandchild.args.indexOf("--session-dir") + 1], dir);
        assert.equal(grandchild.env?.PI_SUBAGENT_SESSION_DIR, dir);
        assert.equal(child.appendedEntries.at(-1)!.data.sessionDir, dir);
      } finally {
        child.restore();
      }
    } finally {
      parent.restore();
      if (previousDir === undefined) delete process.env.PI_SUBAGENT_SESSION_DIR;
      else process.env.PI_SUBAGENT_SESSION_DIR = previousDir;
    }
  });

  it("uses the parent's default store when the parent is in memory", async () => {
    const extension = captureAgentsExtension();
    extension.context.sessionManager.getSessionDir = () => "";
    extension.respondToChild(succeedChild);
    try {
      await extension.sessionStart();
      await extension.executeSubagent({ agent: "worker", task: "work" });
      const { args } = extension.spawnCalls[0]!;
      const parentDir = SessionManager.create(extension.context.cwd).getSessionDir();
      assert.equal(args[args.indexOf("--session-dir") + 1], join(parentDir, "subagents"));
    } finally {
      extension.restore();
    }
  });
});

describe("class change events", () => {
  const configWithMain: AgentConfig = {
    ...config,
    defaultMode: "standard",
    modes: {
      standard: {
        ...config.modes.standard!,
        high: [{ provider: "commandcode", model: "gpt-5.6-luna" }],
      },
    },
    agents: {
      ...config.agents,
      main: {
        class: "middle",
        tools: ["*", "!handoff_session"],
        subagents: ["worker", "reviewer"],
        systemPrompt: ["main prompt"],
      },
    },
  };

  it("shows manual command selection without disabling class routing", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      assert.match(extension.agentStatus()!, /class: middle \(auto\)/);
      await extension.runClassCommand("high");
      assert.match(extension.agentStatus()!, /class: high \(manual\)/);
      await extension.input("continue");
      assert.equal(extension.context.model!.id, "gpt-5.6-luna");
      assert.match(extension.agentStatus()!, /class: high \(manual\)/);
      await extension.runCommand("worker");
      assert.match(extension.agentStatus()!, /class: low \(manual\)/);
    } finally {
      extension.restore();
    }
  });

  it("keeps agent attribution during reevaluation and rate-limit fallback", async () => {
    const extension = captureAgentsExtension(
      {
        config: {
          ...configWithMain,
          defaultMode: "standard",
          modes: {
            standard: {
              ...configWithMain.modes.standard!,
              high: [
                { provider: "commandcode", model: "gpt-5.6-luna" },
                { provider: "zai", model: "glm-5.2" },
              ],
            },
          },
        },
      },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      await extension.requestClassChange("high");
      assert.match(extension.agentStatus()!, /class: high \(agent\)/);
      await extension.input("continue");
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "commandcode",
        model: "gpt-5.6-luna",
        errorMessage: "insufficient_quota",
      });
      assert.equal(extension.context.model!.id, "glm-5.2");
      assert.match(extension.agentStatus()!, /class: high \(agent\)/);
    } finally {
      extension.restore();
    }
  });

  it("does not change attribution for ignored or unchanged requests", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      await extension.runClassCommand("high");
      assert.equal(await extension.requestClassChange("high"), "unchanged");
      assert.equal(await extension.requestClassChange("unknown"), "ignored");
      assert.match(extension.agentStatus()!, /class: high \(manual\)/);
      await extension.modelSelect("set");
      assert.equal(await extension.requestClassChange("low"), "ignored");
      assert.match(extension.agentStatus()!, /class: high \(manual\)/);
    } finally {
      extension.restore();
    }
  });

  for (const source of ["auto", "manual", "agent"] as const) {
    it(`preserves ${source} attribution across extension reload`, async () => {
      const before = captureAgentsExtension(
        { config: configWithMain },
        { flags: { agent: "main" } },
      );
      let after: ReturnType<typeof captureAgentsExtension> | undefined;
      try {
        await before.sessionStart("startup");
        if (source === "manual") await before.runClassCommand("high");
        if (source === "agent") await before.requestClassChange("high");
        await before.sessionShutdown();
        after = captureAgentsExtension({ config: configWithMain }, { flags: { agent: "main" } });
        await after.sessionStart("reload");
        assert.ok(after.agentStatus()!.endsWith(`(${source})`));
        assert.equal(after.selectedModels.length, 0);
      } finally {
        after?.restore();
        before.restore();
      }
    });
  }

  for (const reason of ["new", "resume", "fork"]) {
    it(`resets agent attribution to auto on ${reason}`, async () => {
      const extension = captureAgentsExtension(
        { config: configWithMain },
        { flags: { agent: "main" } },
      );
      try {
        await extension.sessionStart("startup");
        await extension.requestClassChange("high");
        await extension.sessionStart(reason);
        assert.match(extension.agentStatus()!, /class: middle \(auto\)/);
      } finally {
        extension.restore();
      }
    });
  }

  it("routes both class commands and agent defaults through the same event", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      await extension.runClassCommand("low");
      await extension.runCommand("worker");
      assert.deepEqual(
        extension.classChangeRequests.map((request: any) => request.class),
        ["low", undefined],
      );
      assert.match(extension.agentStatus()!, /class: low/);
    } finally {
      extension.restore();
    }
  });

  for (const command of ["class", "agent"] as const) {
    it(`awaits model application before completing the ${command} command`, async () => {
      let blockModel = false;
      const started = Promise.withResolvers<void>();
      const completion = Promise.withResolvers<void>();
      const extension = captureAgentsExtension(
        { config: configWithMain },
        {
          flags: { agent: "main" },
          beforeSetModel: async () => {
            if (!blockModel) return;
            started.resolve();
            await completion.promise;
          },
        },
      );
      try {
        await extension.sessionStart();
        blockModel = true;
        let finished = false;
        const change = (
          command === "class"
            ? extension.runClassCommand("low")
            : extension.runCommand("worker", "continue")
        ).then(() => {
          finished = true;
        });
        await started.promise;
        assert.equal(finished, false);
        assert.deepEqual(extension.sentMessages, []);
        completion.resolve();
        await change;
        if (command === "agent")
          assert.deepEqual(extension.sentMessages, [{ content: "continue" }]);
      } finally {
        completion.resolve();
        extension.restore();
      }
    });
  }

  it("continues handling class requests after a registry exception", async () => {
    let failLookup = false;
    const extension = captureAgentsExtension(
      { config: configWithMain },
      {
        flags: { agent: "main" },
        findModel(provider, id) {
          if (failLookup) throw new Error("model registry failed");
          return { provider, id };
        },
      },
    );
    try {
      await extension.sessionStart();
      failLookup = true;
      await assert.rejects(extension.runClassCommand("low"), /model registry failed/);
      failLookup = false;
      await extension.runClassCommand("high");
      assert.match(extension.agentStatus()!, /class: high/);
    } finally {
      extension.restore();
    }
  });

  it("applies the requested model before the request completes", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      const startupModel = { provider: "zai", id: "glm-5.2" };
      assert.deepEqual(extension.selectedModels, [startupModel]);

      await extension.requestClassChange("high");
      assert.deepEqual(extension.selectedModels, [
        startupModel,
        { provider: "commandcode", id: "gpt-5.6-luna" },
      ]);
    } finally {
      extension.restore();
    }
  });

  it("1つの指定は1つのターンだけで適用される", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      await extension.requestClassChange("high");
      const applied = extension.selectedModels.length;
      await extension.turnStart();
      assert.equal(extension.selectedModels.length, applied);
    } finally {
      extension.restore();
    }
  });

  it("手動選択中は適用せず warning を出す", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main" } },
    );
    try {
      await extension.sessionStart();
      await extension.modelSelect("set");
      const applied = extension.selectedModels.length;
      await extension.requestClassChange("high");
      assert.equal(extension.selectedModels.length, applied);
      assert.match(
        extension.notifications.at(-1)!,
        /class change to high ignored: manual model selection is active/,
      );
    } finally {
      extension.restore();
    }
  });

  it("main 以外の agent では適用しない", async () => {
    const extension = captureAgentsExtension({ config: configWithMain });
    try {
      await extension.sessionStart();
      const startupAttempts = extension.selectedModels.length;
      await extension.requestClassChange("high");
      assert.equal(extension.selectedModels.length, startupAttempts);
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.2" });
    } finally {
      extension.restore();
    }
  });

  it("現在と同じクラス・未定義のクラス名ではモデルを切り替えない", async () => {
    const extension = captureAgentsExtension(
      { config: configWithMain },
      { flags: { agent: "main", class: "high" } },
    );
    try {
      await extension.sessionStart();
      const startupAttempts = extension.selectedModels.length;
      await extension.requestClassChange("high");
      await extension.requestClassChange("ultra");
      assert.equal(extension.selectedModels.length, startupAttempts);
      assert.deepEqual(extension.context.model, { provider: "commandcode", id: "gpt-5.6-luna" });
    } finally {
      extension.restore();
    }
  });
});

describe("CEL score configuration", () => {
  it("loads candidate settings without routing configuration", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2}]
      reviewer: [{model: zai/glm-5.3-flash}]
agents:
  manager:
    class: middle
    tools: []
    subagents: []
    systemPrompt: []
  reviewer:
    class: reviewer
    tools: []
    subagents: []
    systemPrompt: []`);
    assert.equal(result.error, undefined);
    assert.ok(result.config);
    assert.equal(result.config.settings, undefined);
  });

  it("loads provider and model as the model candidate settings", () => {
    const result = parseAgentConfig(`default: manager
settings:
  zai:
    score: urgency
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle:
        - {model: zai/glm-5.2}
        - {model: commandcode/flash}
      reviewer: [{model: zai/glm-5.3-flash}]
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}
  reviewer: {class: reviewer, tools: [], subagents: [], systemPrompt: []}`);
    assert.equal(result.error, undefined);
    assert.ok(result.config);
    assert.deepEqual(result.config.modes.standard!.middle, [
      { provider: "zai", model: "glm-5.2" },
      { provider: "commandcode", model: "flash" },
    ]);
  });

  it("rejects weight as an unknown candidate key", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
modes:
  standard:
      middle: [{model: zai/glm-5.2, weight: 1}]
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.match(result.error ?? "", /candidate has an unknown key: weight/);
  });

  it("keeps unreferenced providers and lets a candidate replace the provider score", () => {
    const result = parseAgentConfig(`default: manager
defaultMode: standard
fallbackModel: ${unavailableFallbackReference}
settings:
  a.b:
    score: 'cron("* 1-3 * * 1-5") ? 0.0 : 1.0'
  zai:
    score: "0.0"
modes:
  standard:
    middle:
      - model: zai/a
      - model: zai/b
        settings: { score: 'providers["a.b"].urgency' }
agents:
  manager: {class: middle, tools: [], subagents: [], systemPrompt: []}`);
    assert.equal(result.error, undefined);
    assert.ok(result.config?.settings);
    assert.equal(typeof result.config.settings["a.b"]?.score, "function");
    const candidates = result.config.modes.standard!.middle!;
    const ranked = scoreCandidates(candidates, new Map(), result.config.settings, new Date());
    assert.deepEqual(ranked, [candidates[1]]);
  });

  it.each([
    { score: "urgency +", reason: /invalid/ },
    { score: "unknown", reason: /unknown variable/i },
    { score: "weight", reason: /unknown variable: weight/i },
    { score: "now", reason: /unknown variable/i },
    { score: "unknown(urgency)", reason: /unknown/i },
    { score: "urgency / 2", reason: /double \/ int/ },
    { score: "urgency > 1", reason: /expected double, got bool/ },
    { score: "1", reason: /expected double, got int/ },
    { score: 'cron("@daily") ? 1.0 : 0.0', reason: /cron/ },
    { score: 'cron("* * * JAN *") ? urgency : 0.0', reason: /cron/ },
    { score: 'cron("* * * * SUN") ? urgency : 0.0', reason: /cron/ },
    { score: 'cron("* * * " + "* *") ? urgency : 0.0', reason: /string literal/ },
    { score: '["* * * * *"].exists(x, cron(x)) ? urgency : 0.0', reason: /string literal/ },
    { score: '"* * * * *".cron() ? urgency : 0.0', reason: /cron/ },
    { score: "cron(urgency) ? urgency : 0.0", reason: /cron/ },
    { score: 1, reason: /must be a string/ },
  ])("rejects invalid provider and candidate score $score at load time", ({ score, reason }) => {
    const document = {
      default: "manager",
      defaultMode: "standard",
      fallbackModel: unavailableFallbackReference,
      agents: { manager: { class: "middle", tools: [], subagents: [], systemPrompt: [] } },
    };
    const provider = parseAgentConfig(
      stringifyYaml({
        ...document,
        settings: { unused: { score } },
        modes: { standard: { middle: [] } },
      }),
    );
    assert.match(provider.error ?? "", /settings\.unused\.score/);
    assert.match(provider.error ?? "", reason);
    const candidate = parseAgentConfig(
      stringifyYaml({
        ...document,
        modes: { standard: { middle: [{ model: "zai/m", settings: { score } }] } },
      }),
    );
    assert.match(candidate.error ?? "", /mode standard class middle candidate settings\.score/);
    assert.match(candidate.error ?? "", reason);
  });

  it("rejects invalid settings shapes and unknown keys", () => {
    const cases: Array<{ settings?: unknown; candidateSettings?: unknown; expected: RegExp }> = [
      { settings: { zai: 123 }, expected: /settings\.zai must be an object/ },
      { settings: { zai: { scoreRules: [] } }, expected: /unknown key: scoreRules/ },
      { settings: 123, expected: /settings must be an object/ },
      { candidateSettings: [], expected: /candidate settings must be an object/ },
      { candidateSettings: {}, expected: /settings\.score must be a string/ },
      {
        candidateSettings: { score: "1.0", concurrencyLimit: 1 },
        expected: /unknown key: concurrencyLimit/,
      },
    ];
    for (const { settings, candidateSettings, expected } of cases) {
      const result = parseAgentConfig(
        stringifyYaml({
          default: "manager",
          defaultMode: "standard",
          fallbackModel: unavailableFallbackReference,
          settings,
          modes: {
            standard: {
              middle: [{ model: "zai/glm-5.2", settings: candidateSettings }],
              reviewer: [],
            },
          },
          agents: {
            manager: { class: "middle", tools: [], subagents: [], systemPrompt: [] },
            reviewer: { class: "reviewer", tools: [], subagents: [], systemPrompt: [] },
          },
        }),
      );
      assert.match(result.error ?? "", expected);
    }
  });
});

describe("parseRoutingUsage", () => {
  const nowMs = Date.parse("2026-06-17T00:00:00Z");

  it("keeps exact provider names and calculates urgency with exponent 2.5", () => {
    const stdout = usageFixture(
      [
        { provider: "command-code", long: 50, remainingFraction: 0.5 },
        { provider: "commandcode", long: 50, remainingFraction: 1 },
        { provider: "zai", long: 0, remainingFraction: 0.5 },
        { provider: "openai-codex", long: 100, remainingFraction: 0.5 },
        { provider: "other", long: 100, remainingFraction: 0.25 },
      ],
      nowMs,
    );
    assert.deepEqual(
      parseRoutingUsage(stdout, nowMs)?.urgencies,
      new Map([
        ["command-code", 2.82842712474619],
        ["commandcode", 0.5],
        ["zai", 0],
        ["openai-codex", 5.65685424949238],
        ["other", 32],
      ]),
    );
  });

  it.each([
    { long: null, longResetsAt: "2026-06-17T12:00:00Z", longWindowMinutes: 300 },
    { long: 50, longResetsAt: null, longWindowMinutes: 300 },
    { long: 50, longResetsAt: "2026-06-17T12:00:00Z", longWindowMinutes: null },
    { long: 50, longResetsAt: "2026-06-17T00:00:00Z", longWindowMinutes: 300 },
    { long: 1e308, longResetsAt: "2026-06-17T01:00:00Z", longWindowMinutes: 1e6 },
  ])("keeps unavailable urgency unknown for %j", (facts) => {
    const stdout = JSON.stringify([{ provider: "zai", ...facts }]);
    assert.deepEqual(parseRoutingUsage(stdout, nowMs)?.urgencies, new Map([["zai", null]]));
  });

  it("keeps absent provider facts unknown", () => {
    assert.deepEqual(parseRoutingUsage("[]", nowMs)?.urgencies, new Map());
  });

  it.each([
    "not json",
    "null",
    "{}",
    "[null]",
    "[[]]",
    '[{"provider":"zai"}]',
    '[{"provider":"zai","long":50,"longResetsAt":"badZ","longWindowMinutes":300}]',
    '[{"provider":"zai","long":50,"longResetsAt":null,"longWindowMinutes":0}]',
  ])("rejects malformed provider JSON: %s", (stdout) => {
    assert.equal(parseRoutingUsage(stdout, nowMs), null);
  });
});

describe("urgencyOfFact", () => {
  const nowMs = Date.parse("2026-06-17T00:00:00Z");
  const minuteMs = 60_000;
  const resetAt = new Date(nowMs + 150 * minuteMs).toISOString();
  const facts = { long: 50, longResetsAt: resetAt, longWindowMinutes: 300 };

  it.each([
    { long: 50, remainingMinutes: 150, expected: 2.82842712474619 },
    { long: 90, remainingMinutes: 150, expected: 5.091168824543142 },
    { long: 50, remainingMinutes: 75, expected: 16 },
    { long: 50, remainingMinutes: 300, expected: 0.5 },
    { long: 0, remainingMinutes: 150, expected: 0 },
  ])(
    "returns $expected for $long percent and $remainingMinutes remaining minutes",
    ({ long, remainingMinutes, expected }) => {
      const longResetsAt = new Date(nowMs + remainingMinutes * minuteMs).toISOString();
      assert.equal(urgencyOfFact({ ...facts, long, longResetsAt }, nowMs), expected);
    },
  );

  it.each([300, 10080, 43200])("uses the supplied %s-minute window", (longWindowMinutes) => {
    const longResetsAt = new Date(nowMs + (longWindowMinutes / 2) * minuteMs).toISOString();
    assert.equal(
      urgencyOfFact({ ...facts, longResetsAt, longWindowMinutes }, nowMs),
      2.82842712474619,
    );
  });

  it.each([1, 6, 59, 60])("clamps %s remaining minutes to one hour", (minutes) => {
    const longResetsAt = new Date(nowMs + minutes * minuteMs).toISOString();
    assert.equal(urgencyOfFact({ ...facts, longResetsAt, longWindowMinutes: 240 }, nowMs), 16);
  });

  it("allows a reset rate above one for a window shorter than one hour", () => {
    const longResetsAt = new Date(nowMs + minuteMs).toISOString();
    assert.equal(
      urgencyOfFact({ ...facts, longResetsAt, longWindowMinutes: 30 }, nowMs),
      0.08838834764831843,
    );
  });

  it("uses only the supplied scoring clock", () => {
    const clock = spyOn(Date, "now").mockImplementation(() => {
      throw new Error("Unexpected clock read");
    });
    try {
      assert.equal(urgencyOfFact(facts, nowMs), 2.82842712474619);
      assert.equal(urgencyOfFact(facts, nowMs + 75 * minuteMs), 16);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([0, -1])("returns unknown for a reset %s ms from scoring", (deltaMs) => {
    const longResetsAt = new Date(nowMs + deltaMs).toISOString();
    assert.equal(urgencyOfFact({ ...facts, longResetsAt }, nowMs), null);
  });

  it.each([
    { long: null },
    { longResetsAt: null },
    { longResetsAt: "badZ" },
    { long: NaN },
    { long: Infinity },
  ])("returns unknown for invalid facts %j", (overrides) => {
    assert.equal(urgencyOfFact({ ...facts, ...overrides }, nowMs), null);
  });

  it.each([null, 0, -1, NaN, Infinity, -Infinity])(
    "returns unknown for duration %s",
    (longWindowMinutes) => {
      assert.equal(urgencyOfFact({ ...facts, longWindowMinutes }, nowMs), null);
    },
  );

  it.each([NaN, Infinity, -Infinity])("returns unknown for clock %s", (clock) => {
    assert.equal(urgencyOfFact(facts, clock), null);
  });

  it.each([Number.MIN_VALUE, Number.MAX_VALUE])(
    "returns unknown for a non-finite computation at duration %s",
    (longWindowMinutes) => {
      assert.equal(urgencyOfFact({ ...facts, longWindowMinutes }, nowMs), null);
    },
  );
});

describe("usage scoring and ordering", () => {
  const baseCandidates: ModelCandidate[] = ["a", "u", "b", "d"].map((provider) => ({
    provider,
    model: "m",
    settings: { score: compileScore("urgency") },
  }));
  const routedConfig: AgentConfig = {
    ...config,
    defaultMode: "standard",
    modes: { standard: { ...config.modes.standard!, middle: baseCandidates } },
  };

  function routeOutput(urgencies: Array<number | null>): string {
    return usageFixture(
      baseCandidates.map((candidate, index) => {
        const urgency = urgencies[index] ?? null;
        return {
          provider: candidate.provider,
          model: candidate.model,
          long: urgency === null ? null : Math.round(urgency * 100),
          remainingFraction: urgency === null ? null : 1,
          usageState: null,
        };
      }),
    );
  }

  it("ranks zai above codex for the supplied remaining-quota snapshot", () => {
    const nowMs = Date.parse("2026-06-17T00:00:00Z");
    const snapshot = [
      { provider: "openai-codex", long: 79, remainingMinutes: 5239, longWindowMinutes: 10080 },
      { provider: "zai", long: 7, remainingMinutes: 1621, longWindowMinutes: 10080 },
      { provider: "commandcode", long: 68, remainingMinutes: 14524, longWindowMinutes: 43200 },
    ];
    const stdout = JSON.stringify(
      snapshot.map(({ remainingMinutes, ...facts }) => ({
        ...facts,
        longResetsAt: new Date(nowMs + remainingMinutes * 60_000).toISOString(),
      })),
    );
    const urgencies = parseRoutingUsage(stdout, nowMs)?.urgencies;
    assert.ok(urgencies);
    assert.equal(urgencies.get("openai-codex"), 4.056555530493307);
    assert.equal(urgencies.get("zai"), 6.74981443092305);

    const candidates = snapshot.map(({ provider }) => ({ provider, model: "m" }));
    const ranked = scoreCandidates(
      candidates,
      urgencies,
      {
        "openai-codex": { score: compileScore("urgency") },
        zai: { score: compileScore("urgency") },
        commandcode: { score: compileScore("urgency * 0.1") },
      },
      new Date(nowMs),
    );
    assert.deepEqual(
      ranked.map(({ provider }) => provider),
      ["zai", "openai-codex", "commandcode"],
    );
  });

  it("takes the scoring clock after the CLI has finished", async () => {
    let nowMs = Date.parse("2026-06-17T00:00:00Z");
    const clock = spyOn(Date, "now").mockImplementation(() => nowMs);
    const extension = captureAgentsExtension(
      { config: routedConfig },
      {
        async executeUsage() {
          const stdout = usageFixture(
            [
              { provider: "a", long: 50, remainingFraction: 60 / 10080 },
              { provider: "u", long: 100, remainingFraction: 0.5 },
              { provider: "b", long: 0, remainingFraction: 1 },
              { provider: "d", long: 0, remainingFraction: 1 },
            ],
            nowMs,
          );
          nowMs += 120 * 60_000;
          return { exitCode: 0, stdout };
        },
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [{ provider: "u", id: "m" }]);
    } finally {
      clock.mockRestore();
      extension.restore();
    }
  });

  it("orders by score from CLI facts, not by the CLI output order, and keeps the applied model after a failure", async () => {
    let calls = 0;
    const extension = captureAgentsExtension(
      { config: routedConfig },
      {
        setModelSucceeds: [true, false, true],
        async executeUsage() {
          calls++;
          return {
            exitCode: 0,
            stdout:
              calls === 2 ? routeOutput([0.1, 0.4, 0.3, 0.2]) : routeOutput([0.9, 0.2, 0.1, 0.3]),
          };
        },
      },
    );
    const startupModel = { provider: "a", id: "m" };
    const fallbackModel = { provider: "b", id: "m" };
    const expectedAttempts = [startupModel, { provider: "u", id: "m" }, fallbackModel];
    try {
      await extension.sessionStart();
      assert.equal(calls, 1);
      assert.deepEqual(extension.selectedModels, [startupModel]);

      await extension.input("next");
      assert.equal(calls, 2);
      assert.deepEqual(extension.selectedModels, expectedAttempts);
      const recordedAtMs = Date.now();
      extension.setRoutingHistory(recordedAtMs - 1, [routingResponse(fallbackModel, recordedAtMs)]);

      await extension.input("next");
      assert.equal(calls, 3);
      assert.deepEqual(extension.selectedModels, expectedAttempts);
      assert.deepEqual(extension.context.model, fallbackModel);
    } finally {
      extension.restore();
    }
  });

  it("queries the CLI only once per resolution even when all model applications fail", async () => {
    let calls = 0;
    const extension = captureAgentsExtension(
      { config: routedConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          calls++;
          return { exitCode: 0, stdout: routeOutput([0.1, 0.4, 0.3, 0.2]) };
        },
      },
    );
    const expectedOrder = ["u", "b", "d", "a"].map((provider) => ({ provider, id: "m" }));
    try {
      await extension.sessionStart();
      assert.equal(calls, 1);
      assert.deepEqual(extension.selectedModels, expectedOrder);

      assert.deepEqual(await extension.input("start"), { action: "handled" });
      assert.equal(calls, 2);
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it("keeps equal scores in configuration order", async () => {
    const extension = captureAgentsExtension(
      { config: routedConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return { exitCode: 0, stdout: routeOutput([1, 1, 1, 1]) };
        },
      },
    );
    const expectedOrder = ["a", "u", "b", "d"].map((provider) => ({ provider, id: "m" }));
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it("treats unknown urgency as 1.0", async () => {
    const extension = captureAgentsExtension(
      { config: routedConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return { exitCode: 0, stdout: routeOutput([null, null, null, null]) };
        },
      },
    );
    const expectedOrder = ["a", "u", "b", "d"].map((provider) => ({ provider, id: "m" }));
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it("keeps duplicate provider/model candidates with separate score expressions", async () => {
    const duplicates: ModelCandidate[] = [
      {
        provider: "zai",
        model: "flash",
        settings: { score: compileScore('2.0 * providers["zai"].urgency') },
      },
      {
        provider: "zai",
        model: "flash",
        settings: { score: compileScore('0.5 * providers["zai"].urgency') },
      },
      {
        provider: "codex",
        model: "luna",
        settings: { score: compileScore('providers["codex"].urgency') },
      },
    ];
    const duplicateConfig: AgentConfig = {
      ...config,
      defaultMode: "standard",
      modes: { standard: { ...config.modes.standard!, middle: duplicates } },
    };
    const extension = captureAgentsExtension(
      { config: duplicateConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture(
              duplicates.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                long: 100,
                remainingFraction: 1,
                usageState: null,
              })),
            ),
          };
        },
      },
    );
    const flash = { provider: "zai", id: "flash" };
    const expectedOrder = [flash, { provider: "codex", id: "luna" }, flash];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);
      extension.context.model = undefined;

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it("excludes zero scores and evaluates cron and provider references against CLI facts", async () => {
    const scheduled: ModelCandidate[] = [
      {
        provider: "zai",
        model: "glm-5.3",
        settings: { score: compileScore('cron("* * * * *") ? 0.0 : urgency') },
      },
      {
        provider: "codex",
        model: "luna",
        settings: { score: compileScore('providers["commandcode"].urgency * 0.75') },
      },
      {
        provider: "cmd",
        model: "flash",
        settings: { score: compileScore('providers["cmd"].urgency') },
      },
      {
        provider: "zai",
        model: "glm-5.2",
        settings: { score: compileScore('cron("0 0 31 2 *") ? 0.0 : urgency') },
      },
    ];
    const scheduledConfig: AgentConfig = {
      ...config,
      settings: { commandcode: {} },
      defaultMode: "standard",
      modes: { standard: { ...config.modes.standard!, middle: scheduled } },
    };
    const extension = captureAgentsExtension(
      { config: scheduledConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture(
              scheduled.map((candidate, index) => ({
                provider: candidate.provider,
                model: candidate.model,
                long: index === 2 ? 50 : 100,
                remainingFraction: index === 2 ? 0.5 : 1,
                usageState: null,
              })),
            ),
          };
        },
      },
    );
    const expectedOrder = [
      { provider: "cmd", id: "flash" },
      { provider: "zai", id: "glm-5.2" },
      { provider: "codex", id: "luna" },
    ];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it("warns about a failing score and selects the next candidate", async () => {
    const middle = [
      {
        provider: "a",
        model: "bad",
        settings: { score: compileScore('providers["unknown"].urgency') },
      },
      { provider: "b", model: "good" },
    ];
    const extension = captureAgentsExtension(
      {
        config: { ...config, modes: { standard: { ...config.modes.standard!, middle } } },
      },
      {
        async executeUsage() {
          return { exitCode: 0, stdout: "[]" };
        },
      },
    );
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [{ provider: "b", id: "good" }]);
      const warnings = extension.notificationEvents.filter(({ level }) => level === "warning");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!.message, /a\/bad.*unknown/);
    } finally {
      extension.restore();
    }
  });

  it("replaces provider settings with candidate settings instead of merging", async () => {
    const replacementConfig: AgentConfig = {
      ...config,
      settings: { zai: { score: compileScore("0.0") } },
      defaultMode: "standard",
      modes: {
        standard: {
          ...config.modes.standard!,
          middle: [
            { provider: "zai", model: "b" },
            { provider: "zai", model: "a", settings: { score: compileScore("2.0") } },
          ],
        },
      },
    };
    const extension = captureAgentsExtension(
      { config: replacementConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture(
              replacementConfig.modes.standard!.middle!.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                long: 100,
                remainingFraction: 1,
                usageState: null,
              })),
            ),
          };
        },
      },
    );
    const candidate = { provider: "zai", id: "a" };
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [candidate]);
      extension.context.model = undefined;

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [candidate, candidate]);
    } finally {
      extension.restore();
    }
  });

  it("lets a candidate use a constant instead of the provider score", async () => {
    const constantScoreConfig: AgentConfig = {
      ...config,
      settings: { zai: { score: compileScore('providers["zai"].urgency') } },
      defaultMode: "standard",
      modes: {
        standard: {
          ...config.modes.standard!,
          middle: [
            { provider: "zai", model: "a", settings: { score: compileScore("1.0") } },
            { provider: "zai", model: "b" },
          ],
        },
      },
    };
    const extension = captureAgentsExtension(
      { config: constantScoreConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture(
              constantScoreConfig.modes.standard!.middle!.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                long: 100,
                remainingFraction: 0.5,
                usageState: null,
              })),
            ),
          };
        },
      },
    );
    const expectedOrder = [
      { provider: "zai", id: "b" },
      { provider: "zai", id: "a" },
    ];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it("resolves urgency references across providers from CLI facts", async () => {
    const crossProvider: ModelCandidate[] = [
      {
        provider: "codex",
        model: "luna",
        settings: { score: compileScore('providers["zai"].urgency') },
      },
      {
        provider: "zai",
        model: "flash",
        settings: { score: compileScore('0.5 * providers["zai"].urgency') },
      },
      {
        provider: "cmd",
        model: "flash",
        settings: { score: compileScore('providers["missing"].urgency') },
      },
    ];
    const crossProviderConfig: AgentConfig = {
      ...config,
      settings: { missing: {} },
      defaultMode: "standard",
      modes: { standard: { ...config.modes.standard!, middle: crossProvider } },
    };
    const extension = captureAgentsExtension(
      { config: crossProviderConfig },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture(
              crossProvider.map((candidate) => ({
                provider: candidate.provider,
                model: candidate.model,
                long: candidate.provider === "zai" ? 75 : 100,
                remainingFraction: candidate.provider === "zai" ? 0.5 : 1,
                usageState: null,
              })),
            ),
          };
        },
      },
    );
    const expectedOrder = [
      { provider: "codex", id: "luna" },
      { provider: "zai", id: "flash" },
      { provider: "cmd", id: "flash" },
    ];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it.each([
    { name: "missing CLI", exitCode: 127, stdout: "" },
    { name: "missing executable", exitCode: 127, stdout: "", spawnError: "ENOENT" },
    { name: "malformed output", exitCode: 0, stdout: "not json" },
  ])(
    "disables only routing after $name and preserves the configured fallback",
    async ({ exitCode, stdout, spawnError }) => {
      let calls = 0;
      const extension = captureAgentsExtension(
        { config: routedConfig },
        {
          async executeUsage() {
            calls++;
            if (spawnError) throw Object.assign(new Error("spawn failed"), { code: spawnError });
            return { exitCode, stdout };
          },
        },
      );
      try {
        await extension.sessionStart();
        await extension.input("next");
        assert.equal(calls, 1);
        assert.deepEqual(extension.selectedModels, [{ provider: "a", id: "m" }]);
      } finally {
        extension.restore();
      }
    },
  );

  it.each([
    { name: "missing CLI", exitCode: 127, stdout: "" },
    { name: "malformed output", exitCode: 0, stdout: "not json" },
  ])("resumes routing in a new session after $name", async ({ exitCode, stdout }) => {
    let calls = 0;
    const extension = captureAgentsExtension(
      { config: routedConfig },
      {
        async executeUsage() {
          calls++;
          return calls === 1
            ? { exitCode, stdout }
            : { exitCode: 0, stdout: routeOutput([0.1, 0.2, 0.3, 0.4]) };
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      await extension.input("same session");
      assert.equal(calls, 1);
      assert.deepEqual(extension.selectedModels, [{ provider: "a", id: "m" }]);

      await extension.sessionStart("new");
      assert.equal(calls, 2);
      const expectedSelections = [
        { provider: "a", id: "m" },
        { provider: "d", id: "m" },
      ];
      assert.deepEqual(extension.selectedModels, expectedSelections);

      await extension.input("new session");
      assert.equal(calls, 3);
      assert.deepEqual(extension.selectedModels, expectedSelections);
    } finally {
      extension.restore();
    }
  });

  it.each(["nonzero exit", "timeout"])(
    "queries usage again on the next input after a transient %s and keeps the applied fallback",
    async (failure) => {
      let calls = 0;
      const extension = captureAgentsExtension(
        { config: routedConfig },
        {
          async executeUsage() {
            calls++;
            if (calls === 2) {
              if (failure === "timeout") throw new Error("timed out");
              return { exitCode: 2, stdout: "" };
            }
            return { exitCode: 0, stdout: routeOutput([0.1, 0.2, 0.3, 0.4]) };
          },
        },
      );
      const startupModel = { provider: "d", id: "m" };
      const fallbackModel = { provider: "a", id: "m" };
      try {
        await extension.sessionStart();
        assert.equal(calls, 1);
        assert.deepEqual(extension.selectedModels, [startupModel]);

        await extension.input("next");
        assert.equal(calls, 2);
        assert.deepEqual(extension.selectedModels, [startupModel, fallbackModel]);
        const recordedAtMs = Date.now();
        extension.setRoutingHistory(recordedAtMs - 1, [
          routingResponse(fallbackModel, recordedAtMs),
        ]);

        await extension.input("next");
        assert.equal(calls, 3);
        assert.deepEqual(extension.selectedModels, [startupModel, fallbackModel]);
        assert.deepEqual(extension.context.model, fallbackModel);
      } finally {
        extension.restore();
      }
    },
  );
});

describe("セッション中のモデル維持", () => {
  const minute = 60_000;
  const start = Date.UTC(2026, 9, 30, 5, 59);
  const candidates: ModelCandidate[] = [
    {
      provider: "a",
      model: "m",
      settings: { score: compileScore('providers["a"].urgency') },
    },
    {
      provider: "b",
      model: "m",
      settings: { score: compileScore('providers["b"].urgency') },
    },
  ];
  const policy: AgentConfig = {
    ...config,
    modes: {
      ...config.modes,
      [config.defaultMode]: { ...config.modes[config.defaultMode]!, middle: candidates },
    },
  };

  function rankedUsage(preferB: boolean): string {
    return usageFixture([
      { provider: "a", long: preferB ? 100 : 50, remainingFraction: preferB ? 1 : 0.5 },
      { provider: "b", long: preferB ? 50 : 100, remainingFraction: preferB ? 0.5 : 1 },
    ]);
  }

  it.each([
    { idleMinutes: 59, expectedProvider: "a" },
    { idleMinutes: 60, expectedProvider: "a" },
    { idleMinutes: 61, expectedProvider: "b" },
  ])(
    "selects $expectedProvider on the next turn after $idleMinutes idle minutes",
    async ({ idleMinutes, expectedProvider }) => {
      let now = start;
      let preferB = false;
      const clock = spyOn(Date, "now").mockImplementation(() => now);
      const extension = captureAgentsExtension(
        { config: policy },
        {
          async executeUsage() {
            return { exitCode: 0, stdout: rankedUsage(preferB) };
          },
        },
      );
      const firstModel = { provider: "a", id: "m" };
      try {
        await extension.sessionStart();
        const sessionId = extension.context.sessionManager.getSessionId();
        await extension.input("first");
        assert.deepEqual(extension.context.model, firstModel);
        extension.setRoutingHistory(start - minute, [routingResponse(firstModel, start)]);

        preferB = true;
        now += idleMinutes * minute;
        assert.deepEqual(extension.context.model, firstModel);
        await extension.input("next");
        assert.equal(extension.context.sessionManager.getSessionId(), sessionId);
        assert.deepEqual(extension.context.model, { provider: expectedProvider, id: "m" });
      } finally {
        clock.mockRestore();
        extension.restore();
      }
    },
  );

  it("switches to the next candidate when the current model's score becomes 0", async () => {
    let now = start;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const peakPolicy: AgentConfig = {
      ...policy,
      modes: {
        ...policy.modes,
        [policy.defaultMode]: {
          ...policy.modes[policy.defaultMode]!,
          middle: [
            {
              provider: "a",
              model: "m",
              settings: { score: compileScore('cron("* 6 * * *") ? 0.0 : 2.0') },
            },
            { provider: "b", model: "m" },
          ],
        },
      },
    };
    const extension = captureAgentsExtension({ config: peakPolicy });
    try {
      await extension.sessionStart();
      await extension.input("first");
      const historyModel = { provider: "a", id: "m" };
      assert.deepEqual(extension.context.model, historyModel);
      extension.setRoutingHistory(start - minute, [routingResponse(historyModel, start)]);
      now += minute;
      await extension.input("peak");
      assert.equal(extension.context.model?.provider, "b");
      assert.deepEqual(extension.selectedModels, [
        { provider: "a", id: "m" },
        { provider: "b", id: "m" },
      ]);
    } finally {
      clock.mockRestore();
      extension.restore();
    }
  });

  it("switches to the next candidate when the current model's short quota becomes 0", async () => {
    let shortA: number | null = null;
    const extension = captureAgentsExtension(
      { config: policy },
      {
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture([
              { provider: "a", short: shortA, long: 50, remainingFraction: 0.5 },
              { provider: "b", short: 100, long: 100, remainingFraction: 1 },
            ]),
          };
        },
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("first");
      const historyModel = { provider: "a", id: "m" };
      assert.deepEqual(extension.context.model, historyModel);
      const recordedAtMs = Date.now();
      extension.setRoutingHistory(recordedAtMs - 1, [routingResponse(historyModel, recordedAtMs)]);
      shortA = 0;
      await extension.input("next");
      assert.equal(extension.context.model?.provider, "b");
    } finally {
      extension.restore();
    }
  });

  it("switches to the next candidate when the current model is cooling down", async () => {
    let shortB: number | null = 0;
    const extension = captureAgentsExtension(
      { config: policy },
      {
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture([
              { provider: "a", short: 100, long: 50, remainingFraction: 0.5 },
              { provider: "b", short: shortB, long: 100, remainingFraction: 1 },
            ]),
          };
        },
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("first");
      const historyModel = { provider: "a", id: "m" };
      assert.deepEqual(extension.context.model, historyModel);
      const recordedAtMs = Date.now();
      extension.setRoutingHistory(recordedAtMs - 1, [routingResponse(historyModel, recordedAtMs)]);
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "a",
        model: "m",
        errorMessage: "insufficient_quota",
      });
      assert.equal(extension.context.model?.provider, "a");
      shortB = 100;
      await extension.input("next");
      assert.equal(extension.context.model?.provider, "b");
    } finally {
      extension.restore();
    }
  });

  it("does not send and notifies an error when the current model is unavailable and no candidate is left", async () => {
    let shortA: number | null = null;
    const singlePolicy: AgentConfig = {
      ...policy,
      modes: {
        ...policy.modes,
        [policy.defaultMode]: {
          ...policy.modes[policy.defaultMode]!,
          middle: [{ provider: "a", model: "m" }],
        },
      },
    };
    const extension = captureAgentsExtension(
      { config: singlePolicy },
      {
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture([
              { provider: "a", short: shortA, long: 50, remainingFraction: 0.5 },
            ]),
          };
        },
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("first");
      shortA = 0;
      assert.deepEqual(await extension.input("next"), { action: "handled" });
      assert.deepEqual(extension.context.model, { provider: "a", id: "m" });
      assert.deepEqual(extension.notificationEvents.at(-1), {
        message: `no available model for agent manager: class middle; ${fallbackNotRegistered}`,
        level: "error",
      });
    } finally {
      extension.restore();
    }
  });

  it("keeps the current model when its usage is unknown", async () => {
    const extension = captureAgentsExtension(
      { config: policy },
      {
        async executeUsage() {
          return { exitCode: 1, stdout: "[]" };
        },
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("first");
      await extension.input("next");
      assert.deepEqual(extension.context.model, { provider: "a", id: "m" });
      assert.deepEqual(extension.selectedModels, [{ provider: "a", id: "m" }]);
    } finally {
      extension.restore();
    }
  });

  it.each(["class", "agent", "quota"])("does not prevent an explicit %s change", async (change) => {
    const clock = spyOn(Date, "now").mockReturnValue(start);
    const extension = captureAgentsExtension();
    try {
      await extension.sessionStart();
      await extension.input("hello");
      if (change === "class") await extension.runClassCommand("low");
      if (change === "agent") await extension.runCommand("worker");
      if (change === "quota")
        await extension.messageEnd({
          role: "assistant",
          provider: "zai",
          model: "glm-5.2",
          stopReason: "error",
          errorMessage: "insufficient_quota",
        });
      assert.equal(extension.context.model?.provider, "commandcode");
    } finally {
      clock.mockRestore();
      extension.restore();
    }
  });

  it("uses the current branch's success after moving within the session", async () => {
    const extension = captureAgentsExtension(
      { config: policy },
      {
        async executeUsage() {
          return { exitCode: 0, stdout: rankedUsage(false) };
        },
      },
    );
    const oldBranchModel = { provider: "a", id: "m" };
    const newBranchModel = { provider: "b", id: "m" };
    try {
      const recordedAtMs = Date.now();
      extension.setRoutingHistory(recordedAtMs - minute, [
        routingResponse(oldBranchModel, recordedAtMs),
      ]);
      await extension.sessionStart();
      await extension.input("first");
      assert.deepEqual(extension.context.model, oldBranchModel);

      await extension.sessionTree([routingResponse(newBranchModel, recordedAtMs - 1)]);
      await extension.input("after navigation");
      assert.deepEqual(extension.selectedModels, [oldBranchModel, newBranchModel]);
    } finally {
      extension.restore();
    }
  });

  it("switches to the recent successful model only when the next turn starts after /reload", async () => {
    let preferB = false;
    const executeUsage: typeof runUsage = async () => ({
      exitCode: 0,
      stdout: rankedUsage(preferB),
    });
    const before = captureAgentsExtension({ config: policy }, { executeUsage });
    const historyModel = { provider: "a", id: "m" };
    const normalModel = { provider: "b", id: "m" };
    let after: ReturnType<typeof captureAgentsExtension> | undefined;
    try {
      await before.sessionStart("startup");
      await before.input("first");
      assert.deepEqual(before.context.model, historyModel);
      const recordedAtMs = Date.now();
      await before.sessionShutdown();
      preferB = true;
      after = captureAgentsExtension({ config: policy }, { executeUsage });
      after.context.model = normalModel;
      after.setRoutingHistory(recordedAtMs - 1, [routingResponse(historyModel, recordedAtMs)]);

      await after.sessionStart("reload");
      assert.deepEqual(after.context.model, normalModel);
      assert.deepEqual(after.selectedModels, []);
      await after.input("next");
      assert.deepEqual(after.selectedModels, [historyModel]);
      assert.deepEqual(after.context.model, historyModel);
    } finally {
      after?.restore();
      before.restore();
    }
  });
});

describe("zero-score input gates", () => {
  it.each(["missing", "invalid", "nonzero", "timeout", "providers failed"])(
    "keeps known zero candidates excluded after %s usage failure",
    async (failure) => {
      const policy: AgentConfig = {
        ...config,
        modes: {
          ...config.modes,
          [config.defaultMode]: {
            ...config.modes[config.defaultMode],
            middle: [
              {
                provider: "a",
                model: "numeric",
                settings: { score: compileScore("0.0") },
              },
              {
                provider: "a",
                model: "scheduled",
                settings: { score: compileScore('cron("* * * * *") ? 0.0 : 1.0') },
              },
            ],
          },
        },
      };
      let calls = 0;
      const extension = captureAgentsExtension(
        { config: policy },
        {
          async executeUsage() {
            calls++;
            if (failure === "timeout") throw new Error("timeout");
            return {
              exitCode:
                failure === "missing"
                  ? 127
                  : failure === "invalid"
                    ? 0
                    : failure === "providers failed"
                      ? 1
                      : 2,
              stdout: "invalid",
            };
          },
        },
      );
      try {
        await extension.sessionStart();
        assert.equal(calls, 1);
        const usageDisabled = failure === "missing" || failure === "invalid";
        extension.context.model = { provider: "a", id: "numeric" };
        assert.deepEqual(await extension.input("next"), { action: "handled" });
        assert.equal(calls, usageDisabled ? 1 : 2);
        assert.deepEqual(await extension.input("again"), { action: "handled" });
        assert.deepEqual(extension.selectedModels, []);
        assert.equal(calls, usageDisabled ? 1 : 3);
      } finally {
        extension.restore();
      }
    },
  );

  it.each(["interactive", "extension", "image"])(
    "blocks a single zero-score candidate for %s even with unknown usage",
    async (source) => {
      const policy: AgentConfig = {
        ...config,
        modes: {
          ...config.modes,
          [config.defaultMode]: {
            ...config.modes[config.defaultMode],
            middle: [{ provider: "a", model: "m", settings: { score: compileScore("0.0") } }],
          },
        },
      };
      let calls = 0;
      const extension = captureAgentsExtension(
        { config: policy },
        {
          async executeUsage() {
            calls++;
            return { exitCode: 0, stdout: "[]" };
          },
        },
      );
      try {
        await extension.sessionStart();
        assert.equal(calls, 1);
        extension.context.model = {
          provider: "a",
          id: "m",
          input: ["image"],
        } as typeof extension.context.model;
        const result = await extension.input(
          "next",
          source === "extension" ? "extension" : "interactive",
          source === "image" ? [{ type: "image", data: "AA==", mimeType: "image/png" }] : undefined,
        );
        assert.deepEqual(result, { action: "handled" });
        assert.deepEqual(extension.selectedModels, []);
        assert.equal(calls, 2);
      } finally {
        extension.restore();
      }
    },
  );
});

describe("short quota routing", () => {
  it.each([
    { short: 0, selected: "fallback" },
    { short: 1, selected: "preferred" },
    { short: null, selected: "preferred" },
  ])(
    "resolves to $selected when the preferred provider has short=$short",
    async ({ short, selected }) => {
      const extension = captureAgentsExtension(
        {
          config: {
            ...config,
            modes: {
              standard: {
                ...config.modes.standard!,
                middle: [
                  {
                    provider: "other",
                    model: "fallback",
                    settings: { score: compileScore('providers["other"].urgency') },
                  },
                  {
                    provider: "commandcode",
                    model: "preferred",
                    settings: { score: compileScore('providers["long-budget"].urgency') },
                  },
                ],
              },
            },
          },
        },
        {
          async executeUsage() {
            return {
              exitCode: 0,
              stdout: usageFixture([
                { provider: "commandcode", short, long: 80, remainingFraction: 1 },
                { provider: "long-budget", short: 0, long: 80, remainingFraction: 1 },
                { provider: "other", short: 100, long: 20, remainingFraction: 1 },
              ]),
            };
          },
        },
      );
      try {
        await extension.sessionStart();
        await extension.input("start");
        assert.equal(extension.context.model?.id, selected);
      } finally {
        extension.restore();
      }
    },
  );

  it.each(["automatic", "manual"])(
    "checks short for a single candidate in %s selection",
    async (selection) => {
      let short: number | null = null;
      let queries = 0;
      const extension = captureAgentsExtension(
        { config },
        {
          flags: { agent: "worker" },
          async executeUsage() {
            queries++;
            return {
              exitCode: 0,
              stdout: usageFixture([
                { provider: "commandcode", short, long: 80, remainingFraction: 1 },
              ]),
            };
          },
        },
      );
      try {
        await extension.sessionStart();
        await extension.input("first");
        assert.equal(extension.context.model?.provider, "commandcode");
        if (selection === "manual") await extension.modelSelect("set");
        const before = queries;
        short = 0;
        const result = await extension.input("next");
        if (selection === "automatic") {
          assert.deepEqual(result, { action: "handled" });
          assert.equal(queries, before + 1);
        } else {
          assert.notDeepEqual(result, { action: "handled" });
          assert.equal(queries, before);
        }
      } finally {
        extension.restore();
      }
    },
  );
});

describe("provider urgency routing boundaries", () => {
  it("keeps usage-only providers without warnings when all queries fail with exit code 1", async () => {
    const middle = [
      {
        provider: "a",
        model: "first",
        settings: { score: compileScore('providers["commandcode"].urgency * 2.0') },
      },
      { provider: "b", model: "second" },
    ];
    const extension = captureAgentsExtension(
      { config: { ...config, modes: { standard: { ...config.modes.standard!, middle } } } },
      {
        async executeUsage() {
          return {
            exitCode: 1,
            stdout: JSON.stringify([
              {
                provider: "commandcode",
                short: null,
                shortResetsAt: null,
                long: null,
                longResetsAt: null,
                longWindowMinutes: null,
              },
            ]),
          };
        },
      },
    );
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, [{ provider: "a", id: "first" }]);
      assert.deepEqual(
        extension.notificationEvents.filter(({ level }) => level === "warning"),
        [],
      );
    } finally {
      extension.restore();
    }
  });

  it("uses one for null or missing references and excludes zero", async () => {
    const candidates: ModelCandidate[] = [
      {
        provider: "a",
        model: "zero",
        settings: { score: compileScore('100.0 * providers["zero"].urgency') },
      },
      {
        provider: "a",
        model: "null",
        settings: { score: compileScore('3.0 * providers["unknown"].urgency') },
      },
      {
        provider: "a",
        model: "missing",
        settings: { score: compileScore('2.0 * providers["absent"].urgency') },
      },
      { provider: "a", model: "plain" },
    ];
    const policy: AgentConfig = {
      ...config,
      settings: { absent: {} },
      defaultMode: "standard",
      modes: { standard: { ...config.modes.standard!, middle: candidates } },
    };
    const extension = captureAgentsExtension(
      { config: policy },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture([
              { provider: "zero", long: 0, remainingFraction: 1 },
              { provider: "unknown", long: 50, remainingFraction: null },
              { provider: "Absent", long: 100, remainingFraction: 1 },
            ]),
          };
        },
      },
    );
    const expectedOrder = [
      { provider: "a", id: "null" },
      { provider: "a", id: "missing" },
      { provider: "a", id: "plain" },
    ];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });

  it.each([0, 1])(
    "keeps numeric multipliers active with unknown facts at exit %s",
    async (exitCode) => {
      const policy: AgentConfig = {
        ...config,
        defaultMode: "standard",
        modes: {
          standard: {
            ...config.modes.standard!,
            middle: [
              {
                provider: "a",
                model: "m",
                settings: { score: compileScore("1.5 * urgency") },
              },
              {
                provider: "b",
                model: "m",
                settings: { score: compileScore("2.0") },
              },
            ],
          },
        },
      };
      let calls = 0;
      const extension = captureAgentsExtension(
        { config: policy },
        {
          setModelSucceeds: false,
          async executeUsage() {
            calls++;
            return {
              exitCode,
              stdout:
                exitCode === 1
                  ? "not json"
                  : usageFixture([{ provider: "a", long: 50, remainingFraction: null }]),
            };
          },
        },
      );
      const expectedOrder = [
        { provider: "b", id: "m" },
        { provider: "a", id: "m" },
      ];
      try {
        await extension.sessionStart();
        assert.equal(calls, 1);
        assert.deepEqual(extension.selectedModels, expectedOrder);

        await extension.input("next");
        assert.equal(calls, 2);
        assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);

        await extension.input("next");
        assert.equal(calls, 3);
        assert.deepEqual(extension.selectedModels, [
          ...expectedOrder,
          ...expectedOrder,
          ...expectedOrder,
        ]);
      } finally {
        extension.restore();
      }
    },
  );
  it("applies explicit urgency once with exact names and noncandidate provider references", async () => {
    const policy: AgentConfig = {
      ...config,
      defaultMode: "standard",
      modes: {
        standard: {
          ...config.modes.standard!,
          middle: [
            {
              provider: "commandcode",
              model: "m",
              settings: { score: compileScore('providers["commandcode"].urgency') },
            },
            { provider: "zai", model: "plain", settings: { score: compileScore("3.0") } },
            {
              provider: "zai",
              model: "outside",
              settings: { score: compileScore('2.0 * providers["other"].urgency') },
            },
            {
              provider: "zai",
              model: "canonical",
              settings: { score: compileScore('1.5 * providers["command-code"].urgency') },
            },
          ],
        },
      },
    };
    const extension = captureAgentsExtension(
      { config: policy },
      {
        setModelSucceeds: false,
        async executeUsage() {
          return {
            exitCode: 0,
            stdout: usageFixture([
              { provider: "command-code", long: 60, remainingFraction: 0.5 },
              { provider: "zai", long: 40, remainingFraction: 1 },
              { provider: "other", long: 50, remainingFraction: 0.5 },
            ]),
          };
        },
      },
    );
    const expectedOrder = [
      { provider: "zai", id: "outside" },
      { provider: "zai", id: "canonical" },
      { provider: "zai", id: "plain" },
      { provider: "commandcode", id: "m" },
    ];
    try {
      await extension.sessionStart();
      assert.deepEqual(extension.selectedModels, expectedOrder);

      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [...expectedOrder, ...expectedOrder]);
    } finally {
      extension.restore();
    }
  });
});

describe("<LATEST> モデルの解決", () => {
  const latestBase: AgentConfig = {
    ...config,
    defaultMode: "standard",
    modes: {
      standard: {
        ...config.modes.standard!,
        middle: [
          { provider: "zai", model: "glm-<LATEST>" },
          { provider: "commandcode", model: "gpt-5.6-luna" },
        ],
      },
    },
  };

  it("レジストリの最高版を採用する", async () => {
    const extension = captureAgentsExtension(
      { config: latestBase },
      {
        models: [
          { provider: "zai", id: "glm-5.2" },
          { provider: "zai", id: "glm-5.3" },
        ],
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("start");
      assert.deepEqual(extension.selectedModels, [{ provider: "zai", id: "glm-5.3" }]);
    } finally {
      extension.restore();
    }
  });

  it("維持状態の送信前確認では <LATEST> を1回だけ解決する", async () => {
    const extension = captureAgentsExtension(
      { config: latestBase },
      {
        models: [
          { provider: "zai", id: "glm-5.2" },
          { provider: "zai", id: "glm-5.3" },
        ],
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("first");
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.3" });
      const queriesBefore = extension.modelQueries.length;
      await extension.input("next");
      assert.deepEqual(extension.modelQueries.slice(queriesBefore), ["zai"]);
      assert.deepEqual(extension.context.model, { provider: "zai", id: "glm-5.3" });
    } finally {
      extension.restore();
    }
  });

  it("一致する版がなければその解決から除外し、次の解決で再試行する", async () => {
    const registry: Array<{ provider: string; id: string }> = [
      { provider: "commandcode", id: "gpt-5.6-luna" },
    ];
    const extension = captureAgentsExtension({ config: latestBase }, { models: registry });
    try {
      await extension.sessionStart();
      await extension.input("first");
      assert.deepEqual(extension.selectedModels, [{ provider: "commandcode", id: "gpt-5.6-luna" }]);
      registry.push({ provider: "zai", id: "glm-5.4" });
      await extension.sessionStart("new");
      await extension.input("next");
      assert.deepEqual(extension.selectedModels.at(-1), { provider: "zai", id: "glm-5.4" });
    } finally {
      extension.restore();
    }
  });
});

describe("shipped agents.yaml through the shared usage entry", () => {
  it("preserves the complete standard candidate table and configures the max roles", () => {
    const source = readFileSync(
      new URL("../../../../../.agents/config.exact/agents.yaml", import.meta.url),
      "utf8",
    );
    const result = parseAgentConfig(source);
    assert.equal(result.error, undefined);
    assert.ok(result.config);
    const shipped = result.config;
    const flash = { provider: "zai", model: "glm-<LATEST>-flash" };
    const sol = { provider: "openai-codex", model: "gpt-<LATEST>-sol" };
    const luna = { provider: "openai-codex", model: "gpt-<LATEST>-luna" };
    const commandcode = { provider: "commandcode", model: "z-ai/glm-<LATEST>-flash" };
    const flagship = { provider: "zai", model: "glm-<LATEST>" };
    const astra = { provider: "openai-codex", model: "gpt-<LATEST>-astra" };
    const terra = { provider: "openai-codex", model: "gpt-<LATEST>-terra" };
    assert.equal(shipped.defaultMode, "standard");
    assert.deepEqual(shipped.fallbackModel, luna);
    assert.deepEqual(shipped.modes.standard, {
      high: [flagship, sol, commandcode, flash],
      middle: [flagship, sol, commandcode],
      low: [luna, flash, commandcode],
    });
    assert.deepEqual(shipped.modes.max, {
      high: [astra, flagship],
      middle: [astra, flagship],
      low: [terra, flagship],
    });
    assert.deepEqual(
      Object.fromEntries(
        Object.entries(shipped.agents).map(([name, agent]) => [name, agent.class]),
      ),
      {
        main: "middle",
        senior: "high",
        junior: "low",
        chat: "middle",
      },
    );
    assert.deepEqual(shipped.agents.main?.subagents, ["senior", "junior"]);
    assert.deepEqual(shipped.agents.senior?.subagents, ["junior"]);
  });

  it.each([
    { agent: "main", model: "gpt-6.2-astra" },
    { agent: "senior", model: "gpt-6.2-astra" },
    { agent: "junior", model: "gpt-6.2-terra" },
    { agent: "chat", model: "gpt-6.2-astra" },
  ])("routes shipped max $agent to $model with unknown usage", async ({ agent, model }) => {
    const result = parseAgentConfig(
      readFileSync(
        new URL("../../../../../.agents/config.exact/agents.yaml", import.meta.url),
        "utf8",
      ),
    );
    assert.ok(result.config);
    let queries = 0;
    const extension = captureAgentsExtension(
      { config: result.config },
      {
        flags: { agent, max: true },
        models: ["gpt-6.1-astra", "gpt-6.2-astra", "gpt-6.1-terra", "gpt-6.2-terra"].map((id) => ({
          provider: "openai-codex",
          id,
        })),
        async executeUsage() {
          queries++;
          return { exitCode: 0, stdout: "[]" };
        },
      },
    );
    const expectedModel = { provider: "openai-codex", id: model };
    try {
      await extension.sessionStart("startup");
      assert.equal(queries, 1);
      assert.deepEqual(extension.context.model, expectedModel);
      assert.deepEqual(extension.selectedModels, [expectedModel]);

      await extension.input("start");
      assert.deepEqual(extension.context.model, expectedModel);
      assert.deepEqual(extension.selectedModels, [expectedModel]);
      assert.equal(queries, 2);
    } finally {
      extension.restore();
    }
  });

  it("parses the shipped configuration, resolves <LATEST>, and orders candidates by the observed policy", async () => {
    const shippedPath = fileURLToPath(
      new URL("../../../../../.agents/config.exact/agents.yaml", import.meta.url),
    );
    const parsed = parseAgentConfig(readFileSync(shippedPath, "utf8"));
    assert.equal(parsed.error, undefined);
    assert.ok(parsed.config);
    const variables = { urgency: 0.5, providers: new Map() };
    const peak = new Date("2026-06-17T06:00:00Z");
    assert.equal(parsed.config.settings?.zai?.score?.(variables, peak), 0);
    assert.equal(parsed.config.settings?.deepseek?.score?.(variables, peak), 0);
    assert.equal(
      parsed.config.settings?.deepseek?.score?.(variables, new Date("2026-06-17T02:00:00Z")),
      0,
    );
    assert.equal(parsed.config.settings?.commandcode?.score?.(variables, peak), 0.05);
    assert.equal(parsed.config.settings?.["openai-codex"]?.score?.(variables, peak), 0.5);
    assert.deepEqual(parsed.config.providerConcurrencyLimits, { zai: 5 });

    const nowMs = Date.parse("2026-06-17T12:00:00Z");
    const usageJson = usageFixture(
      [
        { provider: "zai", long: 2, remainingFraction: 1 },
        { provider: "openai-codex", long: 50, remainingFraction: 1 },
        { provider: "commandcode", long: 30, remainingFraction: 1 },
      ],
      nowMs,
    );
    let usageCalls = 0;
    const extension = captureAgentsExtension(
      { config: parsed.config },
      {
        setModelSucceeds: false,
        models: [
          { provider: "zai", id: "glm-5.2" },
          { provider: "zai", id: "glm-5.3" },
          { provider: "zai", id: "glm-5.3-flash" },
          { provider: "openai-codex", id: "gpt-6.0-sol" },
          { provider: "openai-codex", id: "gpt-6.1-sol" },
          { provider: "openai-codex", id: "gpt-6-luna" },
          { provider: "commandcode", id: "z-ai/glm-5.3-flash" },
        ],
        executeUsage: runUsageThroughMockExec,
        usageExec: async () => {
          usageCalls++;
          return { code: 0, stdout: usageJson, stderr: "", killed: false, truncated: false };
        },
      },
    );
    function appliedModelKeys() {
      return extension.selectedModels.map((model) => {
        const { provider, id } = model as { provider: string; id: string };
        return `${provider}/${id}`;
      });
    }
    const expectedMiddleOrder = [
      "openai-codex/gpt-6.1-sol",
      "commandcode/z-ai/glm-5.3-flash",
      "zai/glm-5.3",
    ];
    const expectedFinal = "openai-codex/gpt-6-luna";
    const expectedMiddleAttempts = [...expectedMiddleOrder, expectedFinal];
    const clock = spyOn(Date, "now").mockReturnValue(nowMs);
    try {
      await extension.sessionStart();
      assert.equal(usageCalls, 1);
      assert.deepEqual(appliedModelKeys(), expectedMiddleAttempts);

      await extension.input("start");
      assert.equal(usageCalls, 2);
      const beforeClassChange = appliedModelKeys();
      assert.deepEqual(beforeClassChange, [...expectedMiddleAttempts, ...expectedMiddleAttempts]);

      extension.context.model = { provider: "external", id: "x" };
      await extension.runClassCommand("high");
      assert.equal(usageCalls, 3);
      const highApplied = appliedModelKeys().slice(beforeClassChange.length);
      assert.equal(highApplied[0], "openai-codex/gpt-6.1-sol");
      assert.equal(highApplied[1], "commandcode/z-ai/glm-5.3-flash");
      assert.deepEqual(highApplied.slice(2, -1).sort(), ["zai/glm-5.3", "zai/glm-5.3-flash"]);
      assert.equal(highApplied.at(-1), expectedFinal);
    } finally {
      clock.mockRestore();
      extension.restore();
    }
  });
});

describe("titles through the agents owner resolver", () => {
  it("resolves low in the current mode without changing manual selection or parent model", async () => {
    const extension = captureAgentsExtension({ config: modeConfig });
    try {
      await extension.sessionStart("startup");
      await extension.runModeCommand("max");
      await extension.modelSelect("set");
      const before = [...extension.selectedModels];
      const resolved = await extension.retitle();
      assert.equal(resolved?.id, "sol");
      assert.deepEqual(extension.selectedModels, before);
      await extension.input("Manual selection remains active");
      assert.deepEqual(extension.selectedModels, before);
    } finally {
      extension.restore();
    }
  });

  it("keeps the mode captured before asynchronous authentication", async () => {
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    const authenticating = new Promise<void>((resolve) => {
      started = resolve;
    });
    const extension = captureAgentsExtension(
      { config: modeConfig },
      {
        async resolveAuth() {
          started();
          await waiting;
          return { ok: true };
        },
      },
    );
    try {
      await extension.sessionStart("startup");
      const resolving = extension.retitle();
      await authenticating;
      await extension.runModeCommand("max");
      release();
      const resolved = await resolving;
      assert.equal(resolved?.provider, "commandcode");
      assert.equal((await extension.retitle())?.id, "sol");
    } finally {
      release();
      extension.restore();
    }
  });

  it("uses scored candidates and skips unconfigured or failed authentication", async () => {
    const candidates = ["unconfigured", "invalid", "valid"].map((model, index) => ({
      provider: "test",
      model,
      settings: { score: compileScore(`${3 - index}.0`) },
    }));
    const injected = {
      ...config,
      modes: { standard: { ...config.modes.standard!, low: candidates } },
    };
    const extension = captureAgentsExtension(
      { config: injected },
      {
        executeUsage: runUsageThroughMockExec,
        hasConfiguredAuth: (model) => model.id !== "unconfigured",
        resolveAuth: async (model) =>
          model.id === "invalid" ? { ok: false, error: "expired" } : { ok: true },
        usageExec: async () => ({
          code: 0,
          stdout: "[]",
          stderr: "",
          killed: false,
          truncated: false,
        }),
      },
    );
    try {
      const resolved = await extension.retitle();
      assert.equal(resolved?.id, "valid");
    } finally {
      extension.restore();
    }
  });

  it("uses the ordinary unknown-urgency scoring when usage returns a nonzero exit code", async () => {
    const injected = {
      ...config,
      modes: { standard: { ...config.modes.standard!, low: config.modes.standard!.middle! } },
    };
    const extension = captureAgentsExtension(
      { config: injected },
      {
        executeUsage: runUsageThroughMockExec,
        usageExec: async () => ({
          code: 127,
          stdout: "",
          stderr: "not found",
          killed: false,
          truncated: false,
        }),
      },
    );
    try {
      const resolved = await extension.retitle();
      assert.equal(resolved?.provider, injected.modes.standard.low![0]!.provider);
    } finally {
      extension.restore();
    }
  });

  it("does not retain the parent model when a different candidate has a higher score", async () => {
    const candidates = [
      { provider: "test", model: "preferred", settings: { score: compileScore("2.0") } },
      { provider: "test", model: "parent" },
    ];
    const injected = {
      ...config,
      modes: { standard: { ...config.modes.standard!, low: candidates } },
    };
    const extension = captureAgentsExtension(
      { config: injected },
      {
        executeUsage: runUsageThroughMockExec,
        usageExec: async () => ({
          code: 0,
          stdout: "[]",
          stderr: "",
          killed: false,
          truncated: false,
        }),
      },
    );
    try {
      extension.context.model = { provider: "test", id: "parent" };
      const resolved = await extension.retitle();
      assert.equal(resolved?.id, "preferred");
      assert.deepEqual(extension.context.model, { provider: "test", id: "parent" });
      assert.equal(extension.selectedModels.length, 0);
    } finally {
      extension.restore();
    }
  });
});

describe("shared owner candidate selection for titles", () => {
  it("uses one usage entrance for ordinary routing and titles after a failed query", async () => {
    const candidates = [
      { provider: "test", model: "preferred", settings: { score: compileScore("2.0") } },
      { provider: "test", model: "other" },
    ];
    const extension = captureAgentsExtension(
      {
        config: {
          ...config,
          modes: { standard: { ...config.modes.standard!, middle: candidates, low: candidates } },
        },
      },
      {
        executeUsage: runUsageThroughMockExec,
        usageExec: async () => ({
          code: 1,
          stdout: "[]",
          stderr: "provider unavailable",
          killed: false,
          truncated: false,
        }),
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("start");
      assert.equal(extension.context.model?.id, "preferred");
      const before = [...extension.selectedModels];
      assert.equal((await extension.retitle())?.id, "preferred");
      assert.deepEqual(extension.selectedModels, before);
    } finally {
      extension.restore();
    }
  });

  it("resolves latest and filters missing models and cooldowns before one scoring pass", async () => {
    const models = ["version-1.2", "version-1.10", "cooling", "preferred"];
    const candidates = [
      { provider: "test", model: "version-<LATEST>" },
      { provider: "test", model: "missing", settings: { score: compileScore("20.0") } },
      { provider: "test", model: "cooling", settings: { score: compileScore("10.0") } },
      { provider: "test", model: "preferred", settings: { score: compileScore("2.0") } },
      { provider: "test", model: "unresolved-<LATEST>" },
    ];
    let queries = 0;
    const extension = captureAgentsExtension(
      {
        config: {
          ...config,
          modes: { standard: { ...config.modes.standard!, middle: candidates, low: candidates } },
        },
      },
      {
        models: models.map((id) => ({ provider: "test", id })),
        findModel(provider, id) {
          return models.includes(id) ? { provider, id } : undefined;
        },
        async executeUsage() {
          queries++;
          return { exitCode: 0, stdout: "[]" };
        },
      },
    );
    try {
      await extension.sessionStart();
      await extension.input("start");
      assert.equal(extension.context.model?.id, "cooling");
      await extension.messageEnd({
        role: "assistant",
        stopReason: "error",
        provider: "test",
        model: "cooling",
        errorMessage: "insufficient_quota",
      });
      assert.equal(extension.context.model?.id, "preferred");
      const before = queries;
      const resolved = await extension.retitle();
      assert.equal(resolved?.id, "preferred");
      assert.equal(queries, before + 1);
      assert.equal(extension.context.model?.id, "preferred");
    } finally {
      extension.restore();
    }
  });

  it.each(["score", "short quota"])(
    "excludes a single title candidate with zero %s",
    async (zero) => {
      let queries = 0;
      const extension = captureAgentsExtension(
        {
          config: {
            ...config,
            modes: {
              standard: {
                ...config.modes.standard!,
                low: [
                  {
                    provider: "test",
                    model: "zero",
                    settings: { score: compileScore(zero === "score" ? "0.0" : "1.0") },
                  },
                ],
              },
            },
          },
        },
        {
          async executeUsage() {
            queries++;
            const stdout =
              zero === "score"
                ? "[]"
                : usageFixture([{ provider: "test", short: 0, long: 80, remainingFraction: 1 }]);
            return { exitCode: 0, stdout };
          },
        },
      );
      try {
        assert.equal(await extension.retitle(), undefined);
        assert.match(extension.notifications.at(-1)!, /No available model for class low/);
        assert.equal(queries, 1);
      } finally {
        extension.restore();
      }
    },
  );
});

describe("provider-usage compatibility", () => {
  it("accepts six CLI fields without changing widget fields", () => {
    const entries = parseUsageJson(
      JSON.stringify([
        {
          provider: "zai",
          short: 20,
          shortResetsAt: null,
          long: 50,
          longResetsAt: "2026-11-01T00:00:00Z",
          longWindowMinutes: 10080,
        },
      ]),
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.long, 50);
    assert.equal(entries[0]?.short, 20);
  });
});
