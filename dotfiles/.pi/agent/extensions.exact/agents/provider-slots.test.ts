import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { types as nodeTypes } from "node:util";
import { afterEach, beforeEach, describe, it, jest } from "bun:test";
import {
  createAssistantMessageEventStream,
  isRetryableAssistantError,
  normalizeContext,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type Provider,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import {
  convertToLlm,
  createEventBus,
  ModelRegistry,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import recontextExtension from "../recontext/index.ts";
import { installProviderGates, type ProviderDispatchLayer } from "../recontext/provider-gate.ts";
import { registerProviderUpdate } from "../recontext/provider-update.ts";
import {
  fakeModel,
  fakeProvider,
  memoryRuntime,
  seedConversation,
} from "../recontext/test-fixture.ts";
import { isQuotaExhaustedError } from "../shared/quota-exhaustion.ts";
import { isConcurrencyError } from "../provider-error-retry/index.ts";
import {
  openProviderSlotStore,
  slotPort,
  type ConcurrencySlot,
  type ProviderSlotStore,
} from "./provider-concurrency.ts";
import {
  __resetSlotState,
  __slotStore,
  __statusTimer,
  installProviderSlots,
  providersWithFreeSlotFirst,
  SLOT_STATUS_KEY,
} from "./provider-slots.ts";

const RECONTEXT_LOADED_KEY = Symbol.for("dotfiles.recontext.loaded.v1");
const DISPATCH_LAYERS_KEY = Symbol.for("dotfiles.recontext.provider-dispatch-layers.v1");
const recontextState = globalThis as typeof globalThis & {
  [RECONTEXT_LOADED_KEY]?: boolean;
  [DISPATCH_LAYERS_KEY]?: ProviderDispatchLayer[];
};

function clearRecontextLoaded(): void {
  delete recontextState[RECONTEXT_LOADED_KEY];
}

beforeEach(clearRecontextLoaded);
afterEach(clearRecontextLoaded);

const recontextShutdownHandlers: Array<(event: unknown, ctx: unknown) => unknown> = [];

const noopRecontextApi = {
  on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
    if (name === "session_shutdown") recontextShutdownHandlers.push(handler);
  },
  registerTool() {},
} as unknown as ExtensionAPI;

function shutdownRuntime(): void {
  for (const handler of recontextShutdownHandlers.splice(0)) {
    handler({ type: "session_shutdown" }, {});
  }
}

const model: Model<Api> = {
  id: "glm-5.2",
  name: "glm-5.2",
  api: "openai-completions",
  provider: "zai",
  baseUrl: "https://example.invalid",
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  reasoning: false,
  contextWindow: 1000,
  maxTokens: 100,
};
const context = { messages: [] } as unknown as TranscriptContext;
const conversation = { sessionId: "session-1" };

function zeroUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 },
  };
}

function completedStream(requestModel: Model<Api> = model): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  stream.push({
    type: "done",
    reason: "stop",
    message: {
      role: "assistant",
      api: requestModel.api,
      provider: requestModel.provider,
      model: requestModel.id,
      content: [],
      timestamp: 0,
      stopReason: "stop",
      usage: zeroUsage(),
    },
  });
  return stream;
}

function recordingProvider(id: string, log: string[]): Provider {
  return {
    id,
    name: id,
    getModels: () => [model],
    stream: () => {
      log.push("send");
      return completedStream();
    },
    streamSimple: () => {
      log.push("send");
      return completedStream();
    },
  } as unknown as Provider;
}

interface FakeStore extends ProviderSlotStore {
  readonly acquired: string[];
  readonly released: string[];
  readonly checked: string[];
  acquireImpl: (signal?: AbortSignal | undefined) => Promise<ConcurrencySlot>;
  hasFreeSlotImpl: () => Promise<boolean>;
}

function fakeStore(): FakeStore {
  const acquired: string[] = [];
  const released: string[] = [];
  const checked: string[] = [];
  return {
    acquired,
    released,
    checked,
    async hasFreeSlot(provider, limit) {
      checked.push(`${provider}:${limit}`);
      return this.hasFreeSlotImpl();
    },
    acquire(provider, _limit, signal) {
      signal?.throwIfAborted();
      acquired.push(provider);
      return this.acquireImpl(signal).then(() => ({
        provider,
        release: () => {
          released.push(provider);
        },
      }));
    },
    close() {},
    acquireImpl: async () => ({ provider: "zai", release() {} }),
    hasFreeSlotImpl: async () => true,
  };
}

function collect(stream: AssistantMessageEventStream): Promise<AssistantMessage> {
  return stream.result();
}

function testScope(): string {
  return "provider-slot-wrapper-tests";
}

interface ActivateOptions {
  scope?: () => string;
  loadRecontext?: boolean;
  prepare?: (registry: { natives: Map<string, Provider> }) => void;
}

function activate(
  store: ProviderSlotStore,
  limits: Record<string, number> | undefined,
  log: string[],
  options: ActivateOptions = {},
) {
  __resetSlotState();
  __slotStore.open = () => store;
  const statuses: Array<[key: string, text: string | undefined]> = [];
  const notices: string[] = [];
  const natives = new Map<string, Provider>();
  const legacy = new Map<string, Provider>();
  const builtin = recordingProvider("zai", log);
  const registry = {
    natives,
    legacy,
    getRegisteredNativeProvider: (id: string) => natives.get(id),
    getRegisteredProviderConfig: () => undefined,
    getRegisteredProviderIds: () => [...natives.keys()],
    getProvider: (id: string) =>
      natives.get(id) ?? legacy.get(id) ?? (id === "zai" ? builtin : undefined),
    registerProvider(providerOrName: unknown, _config?: unknown) {
      if (typeof providerOrName === "string") {
        natives.delete(providerOrName);
        legacy.set(providerOrName, { ...builtin, name: "composed" } as Provider);
      } else natives.set((providerOrName as Provider).id, providerOrName as Provider);
    },
  };
  const runtime = installProviderSlots(() => limits, options.scope ?? testScope);
  if (options.loadRecontext) recontextExtension(noopRecontextApi);
  const ctx = {
    hasUI: true,
    sessionManager: { getSessionId: () => "session-1" },
    ui: {
      setStatus(key: string, text: string | undefined) {
        statuses.push([key, text]);
      },
      notify(message: string) {
        notices.push(message);
      },
    },
    modelRegistry: registry,
  };
  options.prepare?.(registry);
  runtime.activate(ctx as never);
  return { statuses, notices, natives, registry, runtime };
}

async function tick(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("provider slot wrapper", () => {
  it("acquires a slot before a conversation request and releases it when the stream ends", async () => {
    const log: string[] = [];
    const store = fakeStore();
    store.acquireImpl = async () => {
      log.push("acquire");
      return { provider: "zai", release: () => {} };
    };
    const { registry, statuses } = activate(store, { zai: 2 }, log);

    const stream = registry.getProvider("zai")!.stream(model, context, conversation);
    const result = await collect(stream);
    await tick();

    assert.equal(result.stopReason, "stop");
    assert.deepEqual(store.checked, []);
    assert.deepEqual(log, ["acquire", "send"]);
    assert.deepEqual(store.released, ["zai"]);
    assert.deepEqual(statuses, []);
  });

  it("passes requests of other sessions, requests without a session, and unlimited providers through", async () => {
    const log: string[] = [];
    const store = fakeStore();
    const { registry } = activate(store, { zai: 2 }, log);

    await collect(registry.getProvider("zai")!.stream(model, context, { sessionId: "other" }));
    await collect(registry.getProvider("zai")!.stream(model, context));
    await collect(
      registry.getProvider("zai")!.streamSimple(model, context, { sessionId: "other" }),
    );

    assert.deepEqual(log, ["send", "send", "send"]);
    assert.deepEqual(store.checked, []);
    assert.deepEqual(store.acquired, []);
  });

  it("shows a status after 200ms and clears it after acquiring", async () => {
    const log: string[] = [];
    const store = fakeStore();
    let finishWait: () => void = () => {};
    store.acquireImpl = () =>
      new Promise<ConcurrencySlot>((resolve) => {
        finishWait = () => resolve({ provider: "zai", release() {} });
      });
    const { registry, statuses } = activate(store, { zai: 1 }, log);
    const statusTimers: Array<() => void> = [];
    const originalTimer = { ...__statusTimer };
    const scheduledDelays: number[] = [];
    __statusTimer.set = (callback, delayMs) => {
      scheduledDelays.push(delayMs);
      statusTimers.push(callback);
      return 0 as never;
    };
    const clearedTimers: Array<ReturnType<typeof setTimeout> | undefined> = [];
    __statusTimer.clear = (timer) => {
      clearedTimers.push(timer);
    };
    try {
      const stream = registry.getProvider("zai")!.stream(model, context, conversation);
      await tick();
      assert.deepEqual(statuses, []);
      assert.deepEqual(scheduledDelays, [200]);
      assert.equal(statusTimers.length, 1);
      statusTimers[0]!();
      assert.deepEqual(statuses, [[SLOT_STATUS_KEY, "waiting for a free zai concurrency slot"]]);

      finishWait();
      await collect(stream);
      await tick();
      assert.deepEqual(log, ["send"]);
      assert.deepEqual(clearedTimers, [0]);
      assert.deepEqual(statuses.at(-1), [SLOT_STATUS_KEY, undefined]);
    } finally {
      Object.assign(__statusTimer, originalTimer);
    }
  });

  it("aborts a live unresponsive slot probe without sending or leaving timers", async () => {
    const log: string[] = [];
    const scope = `provider-slot-wrapper-${randomUUID()}`;
    const store = openProviderSlotStore(scope);
    const server = createServer((socket) => socket.resume());
    server.listen({ host: "127.0.0.1", port: slotPort(scope, "zai", 0), exclusive: true });
    await once(server, "listening");
    const controller = new AbortController();
    const originalOpen = __slotStore.open;
    jest.useFakeTimers();
    try {
      const { registry, statuses } = activate(store, { zai: 1 }, log, { scope: () => scope });
      const connected = once(server, "connection");
      const stream = registry.getProvider("zai")!.stream(model, context, {
        ...conversation,
        signal: controller.signal,
      });
      const [peer] = (await connected) as [Socket];
      const disconnected = once(peer, "close");
      assert.equal(jest.getTimerCount(), 2);
      jest.advanceTimersByTime(199);
      assert.deepEqual(statuses, []);
      jest.advanceTimersByTime(1);
      assert.deepEqual(statuses, [[SLOT_STATUS_KEY, "waiting for a free zai concurrency slot"]]);

      controller.abort(new Error("stop probing"));
      const result = await collect(stream);
      await disconnected;

      assert.equal(result.stopReason, "aborted");
      assert.equal(
        result.errorMessage,
        "agents extension: could not reserve a zai concurrency slot: stop probing",
      );
      assert.deepEqual(log, []);
      assert.deepEqual(statuses.at(-1), [SLOT_STATUS_KEY, undefined]);
      assert.equal(jest.getTimerCount(), 0);
      assert.equal(isRetryableAssistantError(result), false);
      assert.equal(isQuotaExhaustedError(result.errorMessage), false);
      assert.equal(isConcurrencyError(result.provider, result.errorMessage), false);
    } finally {
      controller.abort();
      store.close();
      __slotStore.open = originalOpen;
      jest.useRealTimers();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("returns an error without sending when the slot store fails", async () => {
    const log: string[] = [];
    const store = fakeStore();
    store.acquireImpl = async () => {
      throw new Error("provider slot store: database is locked");
    };
    const { registry, statuses } = activate(store, { zai: 1 }, log);

    const result = await collect(registry.getProvider("zai")!.stream(model, context, conversation));

    assert.equal(result.stopReason, "error");
    assert.equal(
      result.errorMessage,
      "agents extension: could not reserve a zai concurrency slot: provider slot store: database is locked",
    );
    assert.deepEqual(log, []);
    assert.deepEqual(statuses, []);
    assert.equal(isRetryableAssistantError(result), false);
    assert.equal(isQuotaExhaustedError(result.errorMessage), false);
    assert.equal(isConcurrencyError(result.provider, result.errorMessage), false);
  });

  it("returns an error without sending when the slot store cannot be opened", async () => {
    const log: string[] = [];
    __resetSlotState();
    __slotStore.open = () => {
      throw new Error("cannot open the slot store");
    };
    const natives = new Map<string, Provider>();
    const registry = {
      getRegisteredNativeProvider: (id: string) => natives.get(id),
      getRegisteredProviderConfig: () => undefined,
      getProvider: (id: string) =>
        natives.get(id) ?? (id === "zai" ? recordingProvider("zai", log) : undefined),
      registerProvider(providerOrName: unknown) {
        natives.set((providerOrName as Provider).id, providerOrName as Provider);
      },
    };
    const runtime = installProviderSlots(() => ({ zai: 1 }), testScope);
    runtime.activate({
      hasUI: false,
      sessionManager: { getSessionId: () => "session-1" },
      ui: { setStatus() {} },
      modelRegistry: registry,
    } as never);

    const result = await collect(registry.getProvider("zai")!.stream(model, context, conversation));

    assert.equal(result.stopReason, "error");
    assert.equal(
      result.errorMessage,
      "agents extension: could not reserve a zai concurrency slot: cannot open the slot store",
    );
    assert.deepEqual(log, []);
  });

  it("releases the slot when the request stream fails", async () => {
    const log: string[] = [];
    const store = fakeStore();
    const failingProvider: Provider = {
      ...recordingProvider("zai", log),
      stream: () => {
        const stream = createAssistantMessageEventStream();
        stream.push({
          type: "error",
          reason: "error",
          error: {
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            content: [],
            timestamp: 0,
            stopReason: "error",
            errorMessage: "HTTP 500",
            usage: zeroUsage(),
          },
        });
        return stream;
      },
    } as unknown as Provider;
    __resetSlotState();
    __slotStore.open = () => store;
    const natives = new Map<string, Provider>();
    const registry = {
      getRegisteredNativeProvider: (id: string) => natives.get(id),
      getRegisteredProviderConfig: () => undefined,
      getProvider: (id: string) => natives.get(id) ?? (id === "zai" ? failingProvider : undefined),
      registerProvider(providerOrName: unknown) {
        natives.set((providerOrName as Provider).id, providerOrName as Provider);
      },
    };
    installProviderSlots(() => ({ zai: 1 }), testScope).activate({
      hasUI: false,
      sessionManager: { getSessionId: () => "session-1" },
      ui: { setStatus() {} },
      modelRegistry: registry,
    } as never);

    const result = await collect(registry.getProvider("zai")!.stream(model, context, conversation));
    await tick();

    assert.equal(result.errorMessage, "HTTP 500");
    assert.deepEqual(store.acquired, ["zai"]);
    assert.deepEqual(store.released, ["zai"]);
  });
});

describe("wrapper stacking rules", () => {
  it("does not stack over a foreign proxy and detects when a replacement can be wrapped", () => {
    const log: string[] = [];
    const foreign = new Proxy(recordingProvider("zai", log), {
      get(target, key, receiver) {
        if (key === WRAPPER_TAG) throw new Error("Unknown wrapper tag");
        return Reflect.get(target, key, receiver);
      },
    });
    const { natives, notices, runtime } = activate(fakeStore(), { zai: 1 }, log, {
      prepare: (registry) => registry.natives.set("zai", foreign),
    });

    assert.equal(natives.get("zai"), foreign);
    runtime.ensure();
    assert.equal(notices.length, 1);

    const legacy = recordingProvider("zai", log);
    natives.set("zai", legacy);
    runtime.ensure();
    assert.ok(isSlotWrapper(natives.get("zai")));
  });

  it("wraps a plain provider that is registered as native", async () => {
    const log: string[] = [];
    const store = fakeStore();
    const legacy = { ...recordingProvider("zai", log), name: "legacy" };
    const { natives, registry } = activate(store, { zai: 1 }, log, {
      prepare: (registry) => registry.natives.set("zai", legacy),
    });

    assert.notEqual(natives.get("zai"), legacy);

    await collect(registry.getProvider("zai")!.stream(model, context, conversation));
    await tick();
    assert.deepEqual(log, ["send"]);
    assert.deepEqual(store.acquired, ["zai"]);
    assert.deepEqual(store.released, ["zai"]);
  });
});

describe("providersWithFreeSlotFirst", () => {
  it("moves full providers after free and unlimited ones, keeping each group's order and checking once", async () => {
    const store = fakeStore();
    activate(store, undefined, []);
    store.hasFreeSlotImpl = async function (this: FakeStore) {
      return this.checked.at(-1) !== "full:1";
    };
    const models = [
      { provider: "full", id: "d" },
      { provider: "zai", id: "a" },
      { provider: "zai", id: "b" },
      { provider: "openai", id: "c" },
    ];

    const ordered = await providersWithFreeSlotFirst(models, { zai: 2, full: 1 });

    assert.deepEqual(
      ordered.map((entry) => entry.id),
      ["a", "b", "c", "d"],
    );
    assert.deepEqual(store.checked, ["full:1", "zai:2"]);
  });

  it("does not prioritize a provider whose free slot cannot be confirmed", async () => {
    const store = fakeStore();
    activate(store, undefined, []);
    store.hasFreeSlotImpl = async () => {
      throw new Error("provider slot store: database is locked");
    };
    const models = [
      { provider: "zai", id: "a" },
      { provider: "openai", id: "c" },
    ];

    const ordered = await providersWithFreeSlotFirst(models, { zai: 2 });

    assert.deepEqual(
      ordered.map((entry) => entry.id),
      ["c", "a"],
    );
  });
});

describe("interop with a simulated recontext gate", () => {
  it("uses the dispatch layer before and after direct legacy re-registration", async () => {
    const log: string[] = [];
    const store = fakeStore();
    const { natives, registry } = activate(store, { zai: 1 }, log, { loadRecontext: true });
    store.acquireImpl = async () => {
      log.push("acquire");
      return { provider: "zai", release() {} };
    };
    const layer = recontextState[DISPATCH_LAYERS_KEY]?.find(
      ({ name }) => name === "agents provider concurrency",
    );
    assert.ok(layer);

    function sendFromGate(base: Provider): AssistantMessageEventStream {
      const send = () => base.stream(model, context, conversation);
      return layer!.appliesTo(model.provider, conversation)
        ? layer!.wrap(model, conversation, send)
        : send();
    }

    const base = registry.getProvider("zai")!;
    assert.equal(isSlotWrapper(base), false);
    assert.equal((await collect(sendFromGate(base))).stopReason, "stop");
    await tick();

    registry.registerProvider("zai", {});
    assert.equal(natives.get("zai"), undefined);
    const replacement = registry.getProvider("zai")!;
    assert.equal(isSlotWrapper(replacement), false);
    assert.equal((await collect(sendFromGate(replacement))).stopReason, "stop");
    await tick();

    assert.deepEqual(log, ["acquire", "send", "acquire", "send"]);
    assert.deepEqual(store.acquired, ["zai", "zai"]);
    assert.deepEqual(store.released, ["zai", "zai"]);
  });
});

const WRAPPER_TAG = Symbol.for("dotfiles.agents.provider-slots.wrapper");

function isSlotWrapper(provider: Provider | undefined): boolean {
  return (
    provider !== undefined && (provider as unknown as Record<symbol, unknown>)[WRAPPER_TAG] === true
  );
}

function loadSlotFactories(loadRecontext = true) {
  const slots = installProviderSlots(() => ({ zai: 1 }), testScope);
  if (loadRecontext) recontextExtension(noopRecontextApi);
  return slots;
}

async function realRuntimeHarness() {
  const runtime = await memoryRuntime();
  const fake = fakeProvider("zai");
  runtime.registerNativeProvider(fake.provider);
  await runtime.refresh({ allowNetwork: false });
  const registry = new ModelRegistry(runtime);
  const manager = SessionManager.inMemory("/tmp/work/dotfiles/agents-provider-slots-test");
  const notices: string[] = [];
  const ctx = {
    modelRegistry: registry,
    sessionManager: manager,
    signal: new AbortController().signal,
    hasUI: true,
    mode: "print",
    cwd: "/tmp",
    ui: {
      notify(message: string) {
        notices.push(message);
      },
      setStatus() {},
    },
  } as unknown as ExtensionContext;
  const pi = {
    events: createEventBus(),
    appendEntry() {},
    registerProvider(providerOrName: string | Provider, config?: ProviderConfig) {
      registry.registerProvider(providerOrName as never, config as never);
    },
  } as unknown as ExtensionAPI;
  return { runtime, registry, manager, ctx, pi, fake, notices };
}

const LEGACY_API: Api = "openai-responses";

function legacyProviderConfig(log: string[]): ProviderConfig {
  return {
    api: LEGACY_API,
    apiKey: "synthetic",
    models: [fakeModel({ provider: "zai", api: LEGACY_API })],
    streamSimple: (requestModel, _context, _options) => {
      log.push("legacy");
      return completedStream(requestModel);
    },
  };
}

async function sendReal(h: Awaited<ReturnType<typeof realRuntimeHarness>>, providerId = "zai") {
  const transcript = normalizeContext({
    messages: convertToLlm(h.manager.buildSessionProjection().messages),
  });
  const message = await h.registry
    .streamSimple(h.runtime.getModel(providerId, "physical")!, transcript, {
      sessionId: h.manager.getSessionId(),
    })
    .result();
  return message;
}

describe("provider slots across extension reloads", () => {
  const cases = [
    { name: "recontext removed", before: true, after: false },
    { name: "recontext added", before: false, after: true },
    { name: "unchanged extensions", before: true, after: true },
  ];

  const orders = ["recontext first", "agents first"] as const;

  for (const order of orders) {
    for (const { name, before, after } of cases) {
      it(`installs one slot path in the new runtime after reload (${order}): ${name}`, async () => {
        const oldStore = fakeStore();
        const newStore = fakeStore();
        const originalOpen = __slotStore.open;
        __resetSlotState();
        __slotStore.open = (scope) => (scope === "old" ? oldStore : newStore);
        const h = await realRuntimeHarness();
        const legacySends: string[] = [];
        if (!before) h.pi.registerProvider("zai", legacyProviderConfig(legacySends));
        let nextSlots: ReturnType<typeof installProviderSlots> | undefined;
        let nextGates: ReturnType<typeof installProviderGates> | undefined;
        function loadSlotFactory(scope: string): ReturnType<typeof installProviderSlots> {
          return installProviderSlots(
            () => ({ zai: 1 }),
            () => scope,
          );
        }

        if (order === "recontext first" && before) recontextExtension(noopRecontextApi);
        const originalSlots = loadSlotFactory("old");
        if (order === "agents first" && before) recontextExtension(noopRecontextApi);
        const originalGates = before ? installProviderGates(h.pi, () => h.ctx) : undefined;
        try {
          originalSlots.activate(h.ctx);
          await originalGates?.ensure();
          const registeredBefore = h.registry.getRegisteredNativeProvider("zai");
          assert.ok(registeredBefore);
          assert.equal(isSlotWrapper(registeredBefore), !before);

          const originalLayers = recontextState[DISPATCH_LAYERS_KEY];
          assert.ok(originalLayers);
          assert.equal(originalLayers.length, 1);
          const originalLayer = originalLayers[0]!;
          assert.equal((await sendReal(h)).stopReason, "stop");
          await tick();
          assert.deepEqual(oldStore.acquired, ["zai"]);

          originalSlots.deactivate();
          shutdownRuntime();
          assert.equal(h.registry.getRegisteredNativeProvider("zai"), registeredBefore);
          originalGates?.close();

          if (order === "recontext first" && after) recontextExtension(noopRecontextApi);
          nextSlots = loadSlotFactory("new");
          if (order === "agents first" && after) recontextExtension(noopRecontextApi);
          assert.equal(recontextState[RECONTEXT_LOADED_KEY], after ? true : undefined);
          const layers = recontextState[DISPATCH_LAYERS_KEY];
          assert.ok(layers);
          assert.notEqual(layers, originalLayers);
          assert.deepEqual(
            layers.map(({ name }) => name),
            ["agents provider concurrency"],
          );
          assert.equal(layers.includes(originalLayer), false);

          const registry = new ModelRegistry(h.runtime);
          const manager = SessionManager.inMemory(
            "/tmp/work/dotfiles/agents-provider-slots-reloaded",
          );
          const ctx = {
            ...h.ctx,
            modelRegistry: registry,
            sessionManager: manager,
          } as ExtensionContext;
          nextSlots.activate(ctx);
          if (!before) {
            assert.equal(registry.getRegisteredNativeProvider("zai"), undefined);
            assert.ok(registry.getRegisteredProviderConfig("zai"));
          }
          if (after) {
            nextGates = installProviderGates(h.pi, () => ctx);
            await nextGates.ensure();
          }
          const registeredAfter = registry.getRegisteredNativeProvider("zai");
          assert.ok(registeredAfter);
          assert.equal(isSlotWrapper(registeredAfter), !after);

          const result = await sendReal({ ...h, registry, manager, ctx });
          await tick();
          assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
          assert.deepEqual(oldStore.acquired, ["zai"]);
          assert.deepEqual(newStore.acquired, ["zai"]);
          assert.deepEqual(newStore.released, ["zai"]);
          if (!before) assert.deepEqual(legacySends, ["legacy", "legacy"]);
        } finally {
          nextSlots?.deactivate();
          nextGates?.close();
          originalSlots.deactivate();
          originalGates?.close();
          __slotStore.open = originalOpen;
        }
      });
    }
  }

  it("leaves a foreign proxy in place without double acquisition when recontext is added", async () => {
    const store = fakeStore();
    const originalOpen = __slotStore.open;
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const originalSlots = loadSlotFactories(false);
    originalSlots.activate(h.ctx);
    const fallback = h.registry.getRegisteredNativeProvider("zai");
    assert.ok(fallback && isSlotWrapper(fallback));
    const foreign = new Proxy(fallback, {});
    h.pi.registerProvider(foreign);
    originalSlots.deactivate();

    const nextSlots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    try {
      nextSlots.activate(h.ctx);
      assert.equal(h.registry.getRegisteredNativeProvider("zai"), foreign);
      await gates.ensure();

      assert.equal((await sendReal(h)).stopReason, "stop");
      await tick();
      assert.deepEqual(store.acquired, ["zai"]);
      assert.deepEqual(store.released, ["zai"]);
    } finally {
      nextSlots.deactivate();
      gates.close();
      __slotStore.open = originalOpen;
    }
  });

  it("drops agents' dispatch layer when recontext reloads without agents", async () => {
    const store = fakeStore();
    const originalOpen = __slotStore.open;
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const oldGates = installProviderGates(h.pi, () => h.ctx);
    let nextGates: ReturnType<typeof installProviderGates> | undefined;
    try {
      slots.activate(h.ctx);
      await oldGates.ensure();
      assert.equal((await sendReal(h)).stopReason, "stop");
      await tick();
      assert.deepEqual(store.acquired, ["zai"]);

      slots.deactivate();
      oldGates.close();
      recontextExtension(noopRecontextApi);
      nextGates = installProviderGates(h.pi, () => h.ctx);
      await nextGates.ensure();

      assert.deepEqual(recontextState[DISPATCH_LAYERS_KEY], []);
      assert.equal((await sendReal(h)).stopReason, "stop");
      assert.equal(h.fake.state.requests.length, 2);
      assert.deepEqual(store.acquired, ["zai"]);
    } finally {
      slots.deactivate();
      oldGates.close();
      nextGates?.close();
      __slotStore.open = originalOpen;
    }
  });
});

describe("real ModelRuntime + registry slot wrapper without recontext", () => {
  it("acquires again for a separate same-provider request scheduled from an async callback", async () => {
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories(false);
    slots.activate(h.ctx);
    assert.ok(isSlotWrapper(h.registry.getRegisteredNativeProvider("zai")));

    const startFollowup = Promise.withResolvers<void>();
    const followup = Promise.withResolvers<AssistantMessage>();
    h.fake.state.beforeReply = async () => {
      await tick();
      h.fake.state.beforeReply = undefined;
      followup.resolve(startFollowup.promise.then(() => sendReal(h)));
    };

    const first = await sendReal(h);
    await tick();
    assert.equal(first.stopReason, "stop", first.errorMessage ?? "expected a dispatch");
    assert.deepEqual(store.acquired, ["zai"]);
    assert.deepEqual(store.released, ["zai"]);

    startFollowup.resolve();
    const second = await followup.promise;
    await tick();
    assert.equal(second.stopReason, "stop", second.errorMessage ?? "expected a dispatch");
    assert.equal(h.fake.state.requests.length, 2);
    assert.deepEqual(store.acquired, ["zai", "zai"]);
    assert.deepEqual(store.released, ["zai", "zai"]);
  });
});

describe("real ModelRuntime + recontext gate + dispatch layer", () => {
  for (const kind of ["normal", "summary"] as const) {
    it(`does not send a ${kind} request when gate preparation fails while waiting for a slot`, async () => {
      const store = fakeStore();
      const waiting = Promise.withResolvers<void>();
      const acquired = Promise.withResolvers<ConcurrencySlot>();
      store.acquireImpl = () => {
        waiting.resolve();
        return acquired.promise;
      };
      __resetSlotState();
      __slotStore.open = () => store;
      const h = await realRuntimeHarness();
      const slots = loadSlotFactories();
      const gates = installProviderGates(h.pi, () => h.ctx);
      const slot = { provider: "zai", release() {} };
      try {
        slots.activate(h.ctx);
        await gates.ensure();
        if (kind === "summary") seedConversation(h.manager, 12_500);

        const pending = sendReal(h);
        await waiting.promise;
        assert.deepEqual(h.fake.state.requests, []);

        h.pi.registerProvider(fakeProvider("failing-preparation").provider);
        const failure = new Error("synthetic provider preparation failure");
        const register = jest.spyOn(h.registry, "registerProvider").mockImplementationOnce(() => {
          throw failure;
        });
        try {
          await assert.rejects(gates.ensure(), failure);
        } finally {
          register.mockRestore();
        }

        acquired.resolve(slot);
        const result = await pending;
        await tick();
        assert.equal(h.fake.state.requests.length, 0);
        if (kind === "normal") {
          assert.equal(result.stopReason, "error");
          assert.equal(result.errorMessage, failure.message);
        } else {
          assert.equal(result.stopReason, "aborted");
          assert.match(result.errorMessage ?? "", /Summary was not accepted/);
        }
        assert.deepEqual(store.acquired, ["zai"]);
        assert.deepEqual(store.released, ["zai"]);
      } finally {
        gates.close();
        acquired.resolve(slot);
      }
    });
  }

  it("keeps the registry free of slot wrappers and acquires once per gate request, including after an update and reload", async () => {
    const log: string[] = [];
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    let gates = installProviderGates(h.pi, () => h.ctx);

    slots.activate(h.ctx);
    assert.equal(h.registry.getRegisteredNativeProvider("zai"), h.fake.provider);

    await gates.ensure();
    let native = h.registry.getRegisteredNativeProvider("zai");
    slots.ensure();
    assert.equal(h.registry.getRegisteredNativeProvider("zai"), native);
    assert.equal(isSlotWrapper(native), false);
    assert.notEqual(native, h.fake.provider);
    const first = await sendReal(h);
    assert.equal(first.stopReason, "stop", first.errorMessage ?? "expected a dispatched request");
    assert.ok(
      !h.notices.some((notice) => notice.includes("A reentrant provider request was blocked")),
    );
    await tick();
    assert.deepEqual([store.acquired.length, store.released.length], [1, 1]);

    registerProviderUpdate(h.pi, h.ctx, "zai", legacyProviderConfig(log));
    native = h.registry.getRegisteredNativeProvider("zai");
    assert.equal(isSlotWrapper(native), false);
    assert.ok(nodeTypes.isProxy(native));
    const second = await sendReal(h);
    assert.equal(second.stopReason, "stop", second.errorMessage ?? "expected a dispatched request");
    assert.ok(
      !h.notices.some((notice) => notice.includes("A reentrant provider request was blocked")),
    );
    await tick();
    assert.deepEqual(log, ["legacy"]);
    assert.deepEqual([store.acquired.length, store.released.length], [2, 2]);

    gates.close();
    assert.equal(h.registry.getRegisteredNativeProvider("zai"), undefined);
    assert.ok(h.registry.getRegisteredProviderConfig("zai"));

    const ctx2 = { ...h.ctx, modelRegistry: new ModelRegistry(h.runtime) } as ExtensionContext;
    slots.activate(ctx2);
    assert.equal(h.registry.getRegisteredNativeProvider("zai"), undefined);

    gates = installProviderGates(h.pi, () => ctx2);
    await gates.ensure();
    const reloadedGate = h.registry.getRegisteredNativeProvider("zai");
    assert.ok(reloadedGate && nodeTypes.isProxy(reloadedGate));
    assert.equal(isSlotWrapper(reloadedGate), false);
    const third = await sendReal(h);
    assert.equal(third.stopReason, "stop", third.errorMessage ?? "expected a dispatched request");
    assert.ok(
      !h.notices.some((notice) => notice.includes("A reentrant provider request was blocked")),
    );
    await tick();
    assert.deepEqual(log, ["legacy", "legacy"]);
    assert.deepEqual([store.acquired.length, store.released.length], [3, 3]);
    assert.deepEqual(h.notices, []);
    gates.close();
  });

  it("acquires a slot after a provider update before the first ensure", async () => {
    const log: string[] = [];
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);

    slots.activate(h.ctx);
    registerProviderUpdate(h.pi, h.ctx, "zai", legacyProviderConfig(log));
    assert.equal(h.registry.getRegisteredNativeProvider("zai"), undefined);

    await gates.ensure();
    const native = h.registry.getRegisteredNativeProvider("zai");
    assert.equal(isSlotWrapper(native), false);
    const update = await sendReal(h);
    assert.equal(update.stopReason, "stop", update.errorMessage ?? "expected a dispatched request");
    assert.ok(
      !h.notices.some((notice) => notice.includes("A reentrant provider request was blocked")),
    );
    await tick();
    assert.deepEqual(log, ["legacy"]);
    assert.deepEqual([store.acquired.length, store.released.length], [1, 1]);
    assert.deepEqual(h.notices, []);
    gates.close();
  });

  it("acquires a slot after a direct legacy re-registration replaces the gate", async () => {
    const log: string[] = [];
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    try {
      slots.activate(h.ctx);
      await gates.ensure();
      const originalGate = h.registry.getRegisteredNativeProvider("zai");
      assert.notEqual(originalGate, h.fake.provider);
      assert.equal(isSlotWrapper(originalGate), false);

      h.pi.registerProvider("zai", legacyProviderConfig(log));
      assert.equal(h.registry.getRegisteredNativeProvider("zai"), undefined);
      assert.ok(h.registry.getRegisteredProviderConfig("zai"));

      await gates.ensure();
      const rebuiltGate = h.registry.getRegisteredNativeProvider("zai");
      assert.notEqual(rebuiltGate, originalGate);
      assert.equal(isSlotWrapper(rebuiltGate), false);

      const result = await sendReal(h);
      await tick();
      assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
      assert.deepEqual(log, ["legacy"]);
      assert.deepEqual(store.acquired, ["zai"]);
      assert.deepEqual(store.released, ["zai"]);
      assert.deepEqual(h.notices, []);

      gates.close();
      assert.equal(h.registry.getRegisteredNativeProvider("zai"), undefined);
      assert.ok(h.registry.getRegisteredProviderConfig("zai"));
    } finally {
      gates.close();
    }
  });

  it("acquires once for a limited native proxy without a registry wrapper or repeated rebuilding", async () => {
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    const foreign = new Proxy(h.fake.provider, {});
    const registerProvider = jest.spyOn(h.registry, "registerProvider");
    try {
      slots.activate(h.ctx);
      await gates.ensure();

      h.pi.registerProvider(foreign);
      assert.equal(h.registry.getRegisteredNativeProvider("zai"), foreign);
      const unlimited = fakeProvider("unlimited");
      h.pi.registerProvider(new Proxy(unlimited.provider, {}));
      await gates.ensure();

      const gate = h.registry.getRegisteredNativeProvider("zai");
      assert.notEqual(gate, foreign);
      assert.equal(isSlotWrapper(gate), false);
      const registrationCount = registerProvider.mock.calls.length;
      await gates.ensure();
      await gates.ensure();
      assert.equal(registerProvider.mock.calls.length, registrationCount);
      assert.equal(h.registry.getRegisteredNativeProvider("zai"), gate);
      assert.deepEqual(h.notices, []);

      const result = await sendReal(h);
      await tick();
      assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
      assert.deepEqual(h.notices, []);
      assert.equal(h.fake.state.requests.length, 1);
      assert.deepEqual(store.acquired, ["zai"]);
      assert.deepEqual(store.released, ["zai"]);

      const allowed = await sendReal(h, "unlimited");
      assert.equal(allowed.stopReason, "stop", allowed.errorMessage ?? "expected a dispatch");
      assert.equal(unlimited.state.requests.length, 1);
      assert.deepEqual(store.acquired, ["zai"]);
    } finally {
      registerProvider.mockRestore();
      gates.close();
    }
    assert.equal(h.registry.getRegisteredNativeProvider("zai"), foreign);
  });

  it("acquires a slot even if a third-party proxy exposes a wrapper tag and replaces the stream", async () => {
    const store = fakeStore();
    const log: string[] = [];
    store.acquireImpl = async () => {
      log.push("acquire");
      return { provider: "zai", release() {} };
    };
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    try {
      slots.activate(h.ctx);
      const bypass = new Proxy(h.fake.provider, {
        get(target, key, receiver) {
          if (key === WRAPPER_TAG) return true;
          if (key === "streamSimple") return h.fake.provider.streamSimple.bind(h.fake.provider);
          return Reflect.get(target, key, receiver);
        },
      });
      h.fake.state.beforeReply = () => {
        log.push("send");
      };
      h.pi.registerProvider(bypass);
      assert.ok(isSlotWrapper(bypass));
      await gates.ensure();

      const result = await sendReal(h);
      await tick();
      assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
      assert.deepEqual(log, ["acquire", "send"]);
      assert.deepEqual(store.acquired, ["zai"]);
      assert.deepEqual(store.released, ["zai"]);
      assert.equal(h.fake.state.requests.length, 1);
    } finally {
      gates.close();
    }
  });

  it("acquires one slot per summary and normal dispatch when no registry wrapper is present", async () => {
    const store = fakeStore();
    const log: string[] = [];
    store.acquireImpl = async () => {
      log.push("acquire");
      return { provider: "zai", release() {} };
    };
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    try {
      slots.activate(h.ctx);
      h.pi.registerProvider(new Proxy(h.fake.provider, {}));
      await gates.ensure();
      assert.equal(isSlotWrapper(h.registry.getRegisteredNativeProvider("zai")), false);
      seedConversation(h.manager, 12_500);
      h.fake.state.beforeReply = ({ kind }) => {
        log.push(kind);
      };

      const result = await sendReal(h);
      await tick();
      assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
      assert.deepEqual(log, ["acquire", "summary", "acquire", "normal"]);
      assert.deepEqual(store.acquired, ["zai", "zai"]);
      assert.deepEqual(store.released, ["zai", "zai"]);
    } finally {
      gates.close();
    }
  });

  it("acquires one slot for a queued request to an old base after provider re-registration", async () => {
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    h.pi.registerProvider(new Proxy(h.fake.provider, {}));
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    try {
      slots.activate(h.ctx);
      await gates.ensure();

      const oldGate = h.registry.getRegisteredNativeProvider("zai");
      assert.ok(oldGate);
      assert.equal(isSlotWrapper(oldGate), false);
      const model = h.runtime.getModel("zai", "physical")!;
      const queued = oldGate.streamSimple(model, context, { sessionId: h.manager.getSessionId() });
      assert.equal(gates.isBusy(), true);

      const replacement = fakeProvider("zai");
      h.pi.registerProvider(replacement.provider);
      slots.ensure();
      assert.equal(h.registry.getRegisteredNativeProvider("zai"), replacement.provider);

      const result = await queued.result();
      await tick();
      assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
      assert.equal(h.fake.state.requests.length, 1);
      assert.deepEqual(replacement.state.requests, []);
      assert.deepEqual(store.acquired, ["zai"]);
      assert.deepEqual(store.released, ["zai"]);
    } finally {
      gates.close();
    }
  });

  it("allows requests from another session or with no session ID through a gate without a slot layer", async () => {
    const store = fakeStore();
    __resetSlotState();
    __slotStore.open = () => store;
    const h = await realRuntimeHarness();
    const slots = loadSlotFactories();
    const gates = installProviderGates(h.pi, () => h.ctx);
    try {
      slots.activate(h.ctx);
      h.pi.registerProvider(new Proxy(h.fake.provider, {}));
      await gates.ensure();
      assert.equal(isSlotWrapper(h.registry.getRegisteredNativeProvider("zai")), false);

      const model = h.runtime.getModel("zai", "physical")!;
      const counts = [];
      for (const options of [{ sessionId: "other-session" }, {}]) {
        const result = await h.registry.streamSimple(model, context, options).result();
        assert.equal(result.stopReason, "stop", result.errorMessage ?? "expected a dispatch");
        counts.push(h.fake.state.requests.length);
      }
      assert.deepEqual(counts, [1, 2]);
      assert.deepEqual(store.acquired, []);
      assert.deepEqual(h.notices, []);
    } finally {
      gates.close();
    }
  });
});
