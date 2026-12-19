import assert from "node:assert/strict";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  InMemoryModelsStore,
  type Api,
  type Credential,
  type Model,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { type SessionEntry, type CustomEntry } from "@earendil-works/pi-coding-agent";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, onTestFinished } from "bun:test";
import { Type } from "typebox";
import {
  SessionManager,
  convertToLlm,
  createAgentSession,
  createEventBus,
  DefaultResourceLoader,
  initTheme,
  ModelRuntime,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  BoundaryResult,
  ExtensionContext,
  ExtensionAPI,
  ExtensionHandler,
  InputEvent,
  SessionShutdownEvent,
  ToolDefinition,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import agentsExtension from "../agents/extension.ts";
import runExtension from "../run/extension.ts";
import { onBlockedRunInput } from "../run/restart.ts";
import { KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import recontextExtension, { isRecontextPayload } from "./extension.ts";
import { projectPendingMessages } from "./projection.ts";
import { renderersOf } from "../chat-renderer/extension.ts";

function isHandoffEntry(entry: SessionEntry): entry is CustomEntry<{ count: 1 }> & {
  data: { count: 1 };
} {
  return (
    entry.type === "custom" &&
    entry.customType === "handoff-session-counter" &&
    (entry.data as { count?: unknown } | undefined)?.count === 1
  );
}

function harness(manager = SessionManager.inMemory()) {
  let tool: ToolDefinition;
  let input: (event: InputEvent) => void;
  let turn: (event: TurnEndEvent, ctx: ExtensionContext) => BoundaryResult | undefined;
  const sent: string[] = [];
  const notices: string[] = [];
  const selections: string[] = [];
  const controller = new AbortController();
  const ctx = {
    sessionManager: manager,
    model: { provider: "anthropic", id: "test" },
    abort: () => controller.abort(),
    signal: controller.signal,
    mode: "rpc" as ExtensionContext["mode"],
    hasUI: true,
    ui: {
      select: async (title: string) => {
        selections.push(title);
      },
      notify: (message: string) => {
        notices.push(message);
      },
    },
  };
  const events = createEventBus();
  const run = { blocked: false };
  onBlockedRunInput(events, () => run.blocked);
  recontextExtension({
    on(name: string, handler: never) {
      if (name === "input") input = handler;
      if (name === "turn_end") turn = handler;
      if (name === "session_shutdown") {
        const shutdown: ExtensionHandler<SessionShutdownEvent> = handler;
        onTestFinished(() => shutdown({ type: "session_shutdown", reason: "quit" }, ctx as never));
      }
    },
    registerTool(definition: ToolDefinition) {
      tool = definition;
    },
    appendEntry(customType: string, data: unknown) {
      manager.appendCustomEntry(customType, data);
    },
    sendUserMessage(text: string) {
      sent.push(text);
    },
    events,
  } as never);

  async function request(
    params: Record<string, unknown> = { context: "next phase" },
    toolCallId = "call",
  ) {
    return tool.execute(toolCallId, params, undefined, undefined, ctx as never);
  }
  async function boundary(
    options: Partial<TurnEndEvent> = {},
    requestParams?: Record<string, unknown>,
    beforeTurnEnd?: () => void,
  ) {
    if (manager.getEntries().length === 0)
      manager.appendMessage({ role: "user", content: "initial phase", timestamp: Date.now() });
    const result = await request(requestParams);
    const toolCallId = "call";
    const toolResult = {
      role: "toolResult" as const,
      toolName: "recontext",
      toolCallId,
      content: result.content,
      details: result.details as TurnEndEvent["toolResults"][number]["details"],
      isError: result.isError ?? false,
      timestamp: Date.now(),
    };
    const message = {
      role: "assistant" as const,
      content: [{ type: "toolCall" as const, id: toolCallId, name: "recontext", arguments: {} }],
      api: "anthropic-messages" as const,
      provider: "anthropic",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse" as const,
      timestamp: Date.now(),
    };
    const messageEntryId = manager.appendMessage(message);
    const toolResults = options.toolResults ?? [toolResult];
    const toolResultEntryIds = toolResults.map((result) => manager.appendMessage(result));
    const event: TurnEndEvent = {
      type: "turn_end",
      turnIndex: 0,
      message,
      toolResults,
      messageEntryId,
      toolResultEntryIds,
      entries: [],
      continue: false,
      outcome: "completed",
      context: {
        contextEntries: [],
        contextMessages: [],
        llmMessages: [],
        pendingMessages: [],
        canContinue: true,
      },
      ...options,
    };
    beforeTurnEnd?.();
    return turn(event, ctx as unknown as ExtensionContext);
  }
  function commit(result: BoundaryResult | undefined) {
    for (const entry of result?.entries ?? []) {
      if (entry.type === "compaction")
        manager.appendCompaction(entry.summary, entry.firstKeptEntryId, 0, entry.details, true);
      if (entry.type === "custom") manager.appendCustomEntry(entry.customType, entry.data);
      if (entry.type === "custom_message")
        manager.appendCustomMessageEntry(
          entry.customType,
          entry.content,
          entry.display,
          entry.details,
        );
      if (entry.type === "context_edit")
        manager.appendContextEdit(entry.targetId, entry.replacement);
    }
  }
  function user(source: InputEvent["source"] = "interactive") {
    input({ type: "input", source, text: "continue" });
  }
  return {
    manager,
    ctx,
    sent,
    selections,
    notices,
    controller,
    run,
    request,
    boundary,
    commit,
    user,
    tool: () => tool,
  };
}

interface ProviderRequest {
  model: string;
  messages: unknown[];
  system?: unknown;
  tools?: { name: string }[];
}

async function runtimeHarness(withAgents = false) {
  const directory = mkdtempSync(join(tmpdir(), "handoff-runtime-"));
  mkdirSync(join(directory, ".git"));
  const requests: ProviderRequest[] = [];
  const runStarts: string[] = [];
  const inputs: InputEvent[] = [];
  const selections: string[] = [];
  const notices: string[] = [];
  const errors: unknown[] = [];
  const hooks: {
    duringTool?: (pi: ExtensionAPI) => Promise<void>;
  } = {};
  let nextArguments: ToolCall["arguments"] | undefined;
  function fakeStream(model: Model<Api>, context: TranscriptContext) {
    const system = getCurrentSystemPrompt(context.messages);
    const isConversationRequest = system.includes("Keep this system marker.");
    if (isConversationRequest)
      requests.push({
        model: model.id,
        messages: context.messages,
        system,
        tools: getCurrentTools(context.messages),
      });
    const handoff = isConversationRequest && nextArguments;
    if (isConversationRequest) nextArguments = undefined;
    const output = createAssistantMessageEventStream();
    const message = {
      role: "assistant" as const,
      api: model.api,
      provider: model.provider,
      model: model.id,
      content: handoff
        ? [
            {
              type: "toolCall" as const,
              id: `handoff-${requests.length}`,
              name: "recontext",
              arguments: handoff,
            },
          ]
        : [{ type: "text" as const, text: "fake final response" }],
      stopReason: handoff ? ("toolUse" as const) : ("stop" as const),
      timestamp: Date.now(),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    queueMicrotask(() => {
      output.push({ type: "start", partial: message });
      output.push({ type: "done", reason: handoff ? "toolUse" : "stop", message });
      output.end();
    });
    return output;
  }
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const modelRuntime = await ModelRuntime.create({
    credentials: memoryCredentials(),
    modelsStore: new InMemoryModelsStore(),
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  modelRuntime.registerNativeProvider({
    id: "handoff-test",
    name: "Memory fake",
    baseUrl: "https://fake.invalid",
    auth: {
      apiKey: {
        name: "Fake",
        async check() {
          return { type: "api_key", source: "test" };
        },
        async resolve() {
          return { auth: { apiKey: "fake-key" }, source: "test" };
        },
      },
    },
    stream: fakeStream,
    streamSimple: fakeStream,
    getModels() {
      return [
        "fake-model",
        "high-model",
        "low-model",
        "max-middle-model",
        "max-high-model",
        "max-low-model",
      ].map((id) => ({
        id,
        provider: "handoff-test",
        api: "anthropic-messages",
        baseUrl: "https://fake.invalid",
        name: id,
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 1024,
      }));
    },
  });
  await modelRuntime.refresh({ allowNetwork: false });
  const resourceLoader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "Keep this system marker.",
    extensionFactories: [
      ...(withAgents
        ? [
            (pi: ExtensionAPI) =>
              agentsExtension(
                pi,
                {
                  config: {
                    default: "main",
                    defaultMode: "standard",
                    fallbackModel: { provider: "handoff-test", model: "low-model" },
                    modes: {
                      standard: {
                        middle: [{ provider: "handoff-test", model: "fake-model" }],
                        high: [{ provider: "handoff-test", model: "high-model" }],
                        low: [{ provider: "handoff-test", model: "low-model" }],
                      },
                      max: {
                        middle: [{ provider: "handoff-test", model: "max-middle-model" }],
                        high: [{ provider: "handoff-test", model: "max-high-model" }],
                        low: [{ provider: "handoff-test", model: "max-low-model" }],
                      },
                    },
                    agents: {
                      main: {
                        class: "middle",
                        tools: ["recontext"],
                        subagents: [],
                        systemPrompt: [],
                      },
                    },
                  },
                },
                async () => ({ exitCode: 0, stdout: "[]" }),
              ),
          ]
        : []),
      recontextExtension,
      ...(withAgents ? [runExtension] : []),
      (pi) => {
        pi.on("before_agent_start", (event) => {
          runStarts.push(event.messageType);
        });
        pi.on("input", (event) => {
          inputs.push(event);
        });
        pi.on("tool_result", async (event) => {
          if (event.toolName === "recontext") await hooks.duringTool?.(pi);
        });
      },
    ],
  });
  await resourceLoader.reload();
  const manager = SessionManager.inMemory(directory);
  const model = modelRuntime.getModel("handoff-test", "fake-model");
  assert.ok(model);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    modelRuntime,
    model,
    thinkingLevel: "off",
    settingsManager,
    sessionManager: manager,
    resourceLoader,
    tools: ["recontext"],
  });
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      async select(title) {
        selections.push(title);
        return undefined;
      },
      notify(message) {
        notices.push(message);
      },
    },
    onError(error) {
      errors.push(error);
    },
  });
  async function handoff(args: ToolCall["arguments"] = { context: "new phase marker" }) {
    nextArguments = args;
    await session.prompt("request the phase transition", { source: "extension" });
    await session.waitForIdle();
  }
  async function dispose() {
    try {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    } finally {
      session.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return {
    session,
    manager,
    requests,
    runStarts,
    inputs,
    selections,
    notices,
    errors,
    hooks,
    handoff,
    dispose,
  };
}

describe("real AgentSession delivery with a memory fake provider", () => {
  for (const selection of ["standard", "max", "manual"] as const) {
    it(`preserves the active ${selection} selection and continues in the same run`, async () => {
      const h = await runtimeHarness(true);
      try {
        await h.session.prompt("old user marker");
        if (selection === "max") await h.session.prompt("/mode:max");
        await h.session.prompt("/class:high");
        if (selection === "manual") {
          await h.session.setModel(h.session.modelRuntime.getModel("handoff-test", "low-model")!);
        }
        const expected = { standard: "high-model", max: "max-high-model", manual: "low-model" }[
          selection
        ];
        assert.equal(h.session.model?.id, expected);
        const before = h.requests.length;
        const startsBefore = h.runStarts.length;
        await h.handoff();
        assert.deepEqual(
          h.requests.slice(before).map((request) => request.model),
          [expected, expected],
        );
        assert.deepEqual(h.runStarts.slice(startsBefore), ["user"]);
        const committed = h.manager.getEntries().filter(isHandoffEntry);
        assert.equal(committed.length, 1);
        assert.equal(committed[0]!.data.count, 1);
        assert.ok(h.manager.getEntries().some((entry) => entry.type === "context_edit"));
        const continuation = JSON.stringify(h.requests.at(-1)!.messages);
        assert.doesNotMatch(continuation, /old user marker/);
        assert.match(continuation, /new phase marker/);
        await h.session.prompt("a later phase");
        assert.equal(h.requests.at(-1)!.model, expected);
        assert.deepEqual(h.selections, []);
        assert.deepEqual(h.errors, []);
      } finally {
        await h.dispose();
      }
    });
  }

  for (const delivery of ["steer", "followUp"] as const) {
    for (const source of ["interactive", "rpc", "extension"] as const) {
      it(`keeps actual ${delivery} input from ${source} after the handoff boundary`, async () => {
        const h = await runtimeHarness();
        try {
          await h.session.prompt("old user marker");
          const start = h.requests.length;
          const queuedText = `queued ${delivery} ${source} marker`;
          h.hooks.duringTool = async (pi) => {
            h.hooks.duringTool = undefined;
            if (source === "extension") {
              const queued = Promise.withResolvers<void>();
              const unsubscribe = h.session.subscribe((event) => {
                if (
                  event.type === "queue_update" &&
                  [...event.steering, ...event.followUp].includes(queuedText)
                )
                  queued.resolve();
              });
              try {
                pi.sendUserMessage(queuedText, { deliverAs: delivery });
                await queued.promise;
              } finally {
                unsubscribe();
              }
            } else {
              assert.equal(await h.session[delivery](queuedText, undefined, { source }), "queued");
            }
          };
          await h.handoff();
          const turnRequests = h.requests.slice(start);
          assert.equal(turnRequests.length, delivery === "steer" ? 2 : 3);
          assert.match(JSON.stringify(turnRequests[0]!.messages), /old user marker/);
          for (const request of turnRequests.slice(1)) {
            const messages = JSON.stringify(request.messages);
            assert.match(messages, /new phase marker/);
            assert.doesNotMatch(
              messages,
              /old user marker|request the phase transition|Context replacement requested|tool_result|tool_use/,
            );
            assert.match(JSON.stringify(request.system), /Keep this system marker/);
            assert.ok(request.tools?.some((tool) => tool.name === "recontext"));
          }
          assert.ok(
            turnRequests
              .slice(1)
              .some((request) => JSON.stringify(request.messages).includes(queuedText)),
          );
          assert.deepEqual(h.session.getSteeringMessages(), []);
          assert.deepEqual(h.session.getFollowUpMessages(), []);
          assert.equal(h.inputs.find((event) => event.text === queuedText)?.source, source);
          assert.deepEqual(h.selections, []);
          const replacements = h.manager.getEntries().filter(isHandoffEntry);
          assert.equal(replacements.length, 1);
          assert.equal(replacements[0]!.data.count, 1);
          const raw = JSON.stringify(h.manager.getEntries());
          assert.match(raw, /old user marker/);
          assert.match(raw, /Context replacement requested/);
          assert.deepEqual(h.errors, []);
          assert.deepEqual(h.notices, []);
        } finally {
          await h.dispose();
        }
      });
    }
  }

  it("returns a tool error on repeats without replacing the active context until real input", async () => {
    const h = await runtimeHarness();
    try {
      await h.session.prompt("old user marker");
      await h.handoff();
      for (const context of ["blocked phase", "another blocked phase"]) {
        await h.handoff({ context });
        const result = h.manager
          .getEntries()
          .filter((entry) => entry.type === "message" && entry.message.role === "toolResult")
          .at(-1);
        assert.ok(result?.type === "message" && result.message.role === "toolResult");
        assert.equal(result.message.isError, true);
        assert.match(JSON.stringify(result.message.content), /next user input/);
        assert.match(JSON.stringify(h.requests.at(-1)!.messages), /new phase marker/);
        assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 1);
      }
      await h.session.prompt("continue", { source: "rpc" });
      await h.handoff({ context: "allowed phase" });
      const continuation = JSON.stringify(h.requests.at(-1)!.messages);
      assert.match(continuation, /allowed phase/);
      assert.doesNotMatch(continuation, /new phase marker/);
      assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 2);
      assert.deepEqual(h.selections, []);
      assert.deepEqual(h.errors, []);
      assert.deepEqual(h.notices, []);
    } finally {
      await h.dispose();
    }
  });

  it("rejects non-string context before pi can coerce it", async () => {
    const h = await runtimeHarness();
    try {
      await h.handoff({ context: 42 });
      assert.match(JSON.stringify(h.requests.at(-1)!.messages), /non-empty string/);
      assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 0);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });
});

describe("recontext input", () => {
  it("declares context as its only required argument", () => {
    const { parameters } = harness().tool();
    assert.ok(Type.IsObject(parameters));
    assert.deepEqual(Object.keys(parameters.properties), ["context"]);
    assert.deepEqual(parameters.required, ["context"]);
    assert.ok("additionalProperties" in parameters);
    assert.equal(parameters.additionalProperties, false);
  });
  for (const params of [
    {},
    { reason: "x", handoff: "y" },
    { context: 1 },
    { context: null },
    { context: " \n" },
    { context: "next", mode: "max" },
    { context: "next", class: "high" },
    { context: "next", reason: "x" },
  ]) {
    it(`rejects invalid input ${JSON.stringify(params)}`, async () => {
      const h = harness();
      assert.equal(isRecontextPayload(params), false);
      assert.equal((await h.request(params)).isError, true);
      assert.deepEqual(h.sent, []);
    });
  }
  it("trims only outer whitespace without queuing a synthetic user message", async () => {
    const h = harness();
    const result = await h.request({ context: " next  phase\n\n- item \n" });
    assert.deepEqual(result.details, { context: "next  phase\n\n- item" });
    assert.ok(isRecontextPayload(result.details));
    assert.deepEqual(h.sent, []);
  });
});

describe("recontext limit", () => {
  for (const source of ["interactive", "rpc"] as const) {
    it(`resets on ${source} input`, async () => {
      const h = harness();
      h.commit(await h.boundary());
      assert.equal((await h.request()).isError, true);
      assert.equal(await h.boundary(), undefined);
      h.user(source);
      h.commit(await h.boundary());
      assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 2);
      assert.deepEqual(h.selections, []);
    });
  }
  it("does not reset the counter for input blocked by run", async () => {
    const h = harness();
    h.commit(await h.boundary());
    h.run.blocked = true;
    const leafBeforeInput = h.manager.getLeafId();
    h.user("rpc");
    assert.equal(h.manager.getLeafId(), leafBeforeInput);
    assert.equal((await h.request()).isError, true);
  });
  it("does not reset on synthetic extension input or extension reload", async () => {
    const h = harness();
    h.commit(await h.boundary());
    h.user("extension");
    assert.equal((await h.request()).isError, true);
    const reloaded = harness(h.manager);
    assert.equal((await reloaded.request()).isError, true);
    assert.deepEqual(reloaded.selections, []);
  });
  it("uses the counter of the active branch after tree navigation", async () => {
    const h = harness();
    const root = h.manager.appendCustomEntry("root", {});
    h.commit(await h.boundary());
    const committed = h.manager.getLeafId()!;
    h.manager.branch(root);
    assert.equal((await h.boundary())?.continue, true);
    h.manager.branch(committed);
    assert.equal((await h.request()).isError, true);
  });
  for (const state of [
    null,
    { type: "handoff-session-counter", version: 9, count: 0 },
    { type: "handoff-session-counter", version: 1, count: -1 },
    { type: "handoff-session-counter", version: 1, count: 2 },
    { type: "handoff-session-counter", version: 1, count: "0" },
  ]) {
    it(`blocks invalid persisted counter ${JSON.stringify(state)} until user input`, async () => {
      const h = harness();
      h.manager.appendCustomEntry("handoff-session-counter", state);
      assert.equal((await h.request()).isError, true);
      assert.equal(await h.boundary(), undefined);
      assert.deepEqual(h.selections, []);
      h.user();
      assert.equal((await h.boundary())?.continue, true);
    });
  }
  it("keeps the original context and allowance without an interactive UI", async () => {
    const h = harness();
    h.ctx.hasUI = false;
    assert.equal(await h.boundary(), undefined);
    assert.match(h.notices[0]!, /UI is unavailable/);
    assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 0);
    h.ctx.hasUI = true;
    assert.equal((await h.boundary())?.continue, true);
  });
});

describe("handoff boundaries", () => {
  it("applies a successful handoff called through a nested tool", async () => {
    const h = harness();
    const result = await h.boundary({
      toolResults: [
        {
          role: "toolResult",
          toolName: "codemode",
          toolCallId: "outer",
          content: [],
          isError: false,
          timestamp: 1,
          nestedCalls: {
            complete: true,
            calls: [{ id: "call", name: "recontext", status: "ok", durationMs: 1 }],
          },
        },
      ],
    });
    assert.equal(result?.continue, true);
    h.commit(result);
    assert.match(JSON.stringify(h.manager.buildSessionContext().messages), /next phase/);
  });
  it("preserves prior drafts and projects messages appended after the boundary", async () => {
    const h = harness();
    const pending = { role: "user" as const, content: "do not lose this", timestamp: 1 };
    const result = await h.boundary({
      entries: [{ type: "custom", customType: "other-extension", data: 1 }],
      context: {
        contextEntries: [],
        contextMessages: [],
        llmMessages: [],
        pendingMessages: [pending],
        canContinue: true,
      },
    });
    assert.equal(result?.entries?.[0]?.type, "custom");
    h.commit(result);
    h.manager.appendMessage(pending);
    assert.match(
      JSON.stringify(convertToLlm(h.manager.buildSessionContext().messages)),
      /do not lose this/,
    );
  });
  for (const outcome of ["aborted", "error"] as const) {
    it(`does not switch or count a turn with outcome ${outcome}`, async () => {
      const h = harness();
      assert.equal(await h.boundary({ outcome }), undefined);
      assert.equal((await h.boundary())?.continue, true);
      assert.equal(h.selections.length, 0);
    });
  }
  it("does not switch or count without a persisted tool result", async () => {
    const h = harness();
    assert.equal(await h.boundary({ toolResultEntryIds: [] }), undefined);
    assert.match(h.notices[0]!, /session changed/);
    assert.equal((await h.boundary())?.continue, true);
  });
  it("does not switch or ask for approval if already aborted", async () => {
    const h = harness();
    h.controller.abort();
    assert.equal(await h.boundary(), undefined);
    assert.deepEqual(h.selections, []);
  });
  it("accepts session names and context-neutral extension metadata after tool persistence", async () => {
    const h = harness();
    const result = await h.boundary({}, undefined, () => {
      h.manager.appendSessionInfo("New name");
      h.manager.appendCustomEntry("example-extension-state", { ready: true });
    });
    assert.equal(result?.continue, true);
    h.commit(result);
    assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 1);
    assert.deepEqual(h.notices, []);
  });
  for (const change of ["leaf", "session", "input", "model", "abort"] as const) {
    it(`does not replace or count after a change to ${change} before turn end`, async () => {
      const h = harness();
      const root = h.manager.appendMessage({ role: "user", content: "root", timestamp: 1 });
      const result = await h.boundary({}, undefined, () => {
        if (change === "leaf") h.manager.branch(root);
        if (change === "session") h.manager.newSession();
        if (change === "input") {
          h.user();
          h.manager.appendMessage({ role: "user", content: "new decision", timestamp: 2 });
        }
        if (change === "model") h.manager.appendModelChange("provider", "another-model");
        if (change === "abort") h.controller.abort();
      });
      assert.equal(result, undefined);
      assert.equal(h.manager.getEntries().filter(isHandoffEntry).length, 0);
      assert.deepEqual(h.sent, []);
      if (change === "input")
        assert.match(JSON.stringify(h.manager.buildSessionContext().messages), /new decision/);
      if (change !== "abort") {
        assert.match(h.notices[0]!, /session changed/);
        assert.equal((await h.boundary())?.continue, true);
      }
    });
  }
  it("rejects multiple handoffs and failed sibling tools without advancing the counter", async () => {
    const h = harness();
    const result = await h.request();
    const request = {
      role: "toolResult" as const,
      toolName: "recontext",
      toolCallId: "call",
      content: result.content,
      details: result.details as TurnEndEvent["toolResults"][number]["details"],
      isError: false,
      timestamp: 1,
    };
    assert.equal(
      await h.boundary({ toolResults: [request, { ...request, toolCallId: "y" }] }),
      undefined,
    );
    assert.equal(
      await h.boundary({
        toolResults: [request, { ...request, toolCallId: "y", toolName: "bash", isError: true }],
      }),
      undefined,
    );
    assert.equal((await h.boundary())?.continue, true);
    assert.equal(h.selections.length, 0);
  });
});

describe("nested handoff safety", () => {
  for (const condition of [
    "incomplete",
    "error",
    "unfinished",
    "multiple",
    "direct-and-nested",
  ] as const) {
    it(`keeps context and counter for ${condition} nested calls`, async () => {
      const h = harness();
      const before = h.manager.getEntries().filter(isHandoffEntry);
      if (condition === "multiple") await h.request(undefined, "second");
      const nested: TurnEndEvent["toolResults"][number] = {
        role: "toolResult",
        toolName: "outer",
        toolCallId: "outer",
        content: [],
        isError: false,
        timestamp: 1,
        nestedCalls: {
          complete: condition !== "incomplete",
          calls: [
            {
              id: "call",
              name: "recontext",
              status: condition === "error" || condition === "unfinished" ? condition : "ok",
              durationMs: 1,
            },
          ],
        },
      };
      if (condition === "multiple")
        nested.nestedCalls!.calls.push({
          id: "second",
          name: "recontext",
          status: "ok",
          durationMs: 1,
        });
      const results = [nested];
      if (condition === "direct-and-nested")
        results.push({
          ...nested,
          toolName: "recontext",
          toolCallId: "direct",
          nestedCalls: undefined,
          details: { context: "other phase" },
        });
      assert.equal(await h.boundary({ toolResults: results }), undefined);
      assert.deepEqual(h.manager.getEntries().filter(isHandoffEntry), before);
      assert.deepEqual(h.sent, []);
      const next = await h.boundary();
      const compaction = next?.entries?.find(
        (entry) => entry.type === "custom" && entry.customType === "handoff-session-counter",
      );
      assert.ok(compaction?.type === "custom");
      assert.equal((compaction.data as { count: number }).count, 1);
      assert.deepEqual(h.selections, []);
    });
  }
});

describe("persisted session context", () => {
  it("replaces a prior immutable summary without a raw user anchor or a new compaction", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({ role: "system", content: "KEEP SYSTEM", timestamp: 1 });
    manager.appendMessage({ role: "user", content: "old raw text", timestamp: 2 });
    const legacyId = manager.appendCompaction("LEGACY SUMMARY", null, 1);
    const legacy = structuredClone(manager.getEntry(legacyId));
    const h = harness(manager);
    const boundary = await h.boundary({}, { context: "  EXACT HANDOFF  " });
    assert.equal(boundary?.continue, true);
    h.commit(boundary);
    const model = convertToLlm(
      projectPendingMessages(manager.buildSessionProjection().messages, manager),
    );
    assert.match(JSON.stringify(model), /EXACT HANDOFF/);
    assert.doesNotMatch(
      JSON.stringify(model),
      /LEGACY SUMMARY|old raw text|Context replacement requested/,
    );
    assert.match(JSON.stringify(model), /KEEP SYSTEM/);
    assert.deepEqual(manager.getEntry(legacyId), legacy);
    assert.equal(manager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
    assert.equal(
      manager.getBranch().filter((entry) => entry.type === "custom_message" && !entry.display)
        .length,
      1,
    );
    assert.deepEqual(h.notices, []);
  });

  it("keeps raw history and system/tools, excludes old messages, and preserves the counter on resume", async () => {
    const directory = mkdtempSync(join(tmpdir(), "recontext-"));
    try {
      const manager = SessionManager.create(directory, directory);
      manager.appendMessage({
        role: "system",
        content: "keep these instructions",
        toolsAdded: [{ name: "read", description: "read files", parameters: {} }],
        timestamp: 1,
      });
      manager.appendMessage({ role: "user", content: "old user history", timestamp: 2 });
      const h = harness(manager);
      const file = manager.getSessionFile()!;
      const sessionId = manager.getSessionId();
      h.commit(await h.boundary());
      const raw = readFileSync(file, "utf8");
      assert.match(raw, /old user history/);
      assert.match(raw, /toolResult/);
      const llm = JSON.stringify(convertToLlm(manager.buildSessionContext().messages));
      assert.doesNotMatch(llm, /old user history|Context replacement requested|toolResult/);
      assert.match(llm, /next phase/);
      assert.match(llm, /keep these instructions/);
      assert.match(llm, /read files/);
      const resumed = harness(SessionManager.open(file));
      assert.equal(resumed.manager.getSessionId(), sessionId);
      assert.equal(resumed.manager.getSessionFile(), file);
      assert.equal((await resumed.request()).isError, true);
      assert.equal(await resumed.boundary(), undefined);
      assert.deepEqual(resumed.selections, []);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("tool rendering", () => {
  initTheme("dark", false);
  setKeybindings(
    new KeybindingsManager({
      ...TUI_KEYBINDINGS,
      "app.tools.expand": { defaultKeys: "ctrl+o" },
    }),
  );

  const plainTheme = {
    bg: (_key: string, text: string) => text,
    fg: (_key: string, text: string) => text,
  };

  function renderContext(state: Record<string, unknown>, overrides: Record<string, unknown> = {}) {
    return {
      args: {},
      toolCallId: "call",
      invalidate: () => {},
      lastComponent: undefined,
      state,
      cwd: "/tmp",
      executionStarted: true,
      argsComplete: true,
      isPartial: false,
      expanded: false,
      showImages: false,
      isError: false,
      ...overrides,
    } as never;
  }

  function okResult() {
    return {
      content: [
        { type: "text" as const, text: "Context replacement requested for the end of this turn." },
      ],
      details: { context: "next phase" },
    } as never;
  }

  function renderedText(component: { render(width: number): readonly string[] }): string {
    return component.render(80).join("\n");
  }

  function toolBlock(h: ReturnType<typeof harness>, state: Record<string, unknown>) {
    return renderersOf("recontext")!.renderCall!({}, plainTheme as never, renderContext(state));
  }

  function renderers() {
    return renderersOf("recontext")!;
  }

  it("renders the label and a requesting line while the call is pending", () => {
    const h = harness();
    const pending = renderedText(toolBlock(h, {}));
    assert.match(pending, /\[compaction\]/);
    assert.match(pending, /Requesting context replacement\.\.\./);
  });

  it("renders the collapsed one-line result in the same block as the label", () => {
    const h = harness();
    const state = {};
    const block = toolBlock(h, state);
    const result = renderers().renderResult!(
      okResult(),
      { expanded: false, isPartial: false },
      plainTheme as never,
      renderContext(state),
    );
    const combined = `${renderedText(block)}\n${renderedText(result)}`;
    assert.match(combined, /Context will be replaced at end of turn \(ctrl\+o to expand\)/);
  });

  it("renders the label once across the call and result components", () => {
    const h = harness();
    const state = {};
    const block = toolBlock(h, state);
    const result = renderers().renderResult!(
      okResult(),
      { expanded: false, isPartial: false },
      plainTheme as never,
      renderContext(state),
    );
    const combined = `${renderedText(block)}\n${renderedText(result)}`;
    assert.equal(combined.split("[compaction]").length - 1, 1);
  });

  it("renders the context below the status when expanded", () => {
    const h = harness();
    const state = {};
    const block = toolBlock(h, state);
    renderers().renderResult!(
      okResult(),
      { expanded: true, isPartial: false },
      plainTheme as never,
      renderContext(state),
    );
    const expanded = renderedText(block);
    assert.match(expanded, /Context will be replaced at end of turn/);
    assert.doesNotMatch(expanded, /Reason|Handoff/);
    assert.match(expanded, /next phase/);
  });

  it("renders the tool error message on error results", () => {
    const h = harness();
    const state = {};
    const block = toolBlock(h, state);
    renderers().renderResult!(
      {
        content: [{ type: "text" as const, text: "Provide only context, a non-empty string." }],
        details: undefined,
      } as never,
      { expanded: false, isPartial: false },
      plainTheme as never,
      renderContext(state, { isError: true }),
    );
    assert.match(renderedText(block), /Provide only context, a non-empty string\./);
  });
});

function memoryCredentials() {
  const values = new Map<string, Credential>();
  return {
    async read(id: string) {
      return values.get(id);
    },
    async list() {
      return [...values].map(([providerId, credential]) => ({ providerId, type: credential.type }));
    },
    async modify(
      id: string,
      update: (
        value: Credential | undefined,
      ) => Credential | undefined | Promise<Credential | undefined>,
    ) {
      const value = await update(values.get(id));
      if (value) values.set(id, value);
      else values.delete(id);
      return value;
    },
    async delete(id: string) {
      values.delete(id);
    },
  };
}
