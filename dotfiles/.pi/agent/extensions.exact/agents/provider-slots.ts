import {
  createAssistantMessageEventStream,
  type Api,
  type ApiStreamOptions,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type Provider,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { types as nodeTypes } from "node:util";
import { registerProviderDispatchLayer } from "../recontext/provider-gate.ts";
import {
  openProviderSlotStore,
  type ConcurrencySlot,
  type ProviderSlotStore,
} from "./provider-concurrency.ts";

export const SLOT_STATUS_KEY = "agents-provider-slot";

export type ProviderConcurrencyLimits = Readonly<Record<string, number>>;

interface SlotRequestOptions {
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

interface SlotEnvironment {
  readonly storeScope: string;
  limitFor(providerId: string): number | undefined;
  sessionId(): string;
  setStatus(text: string | undefined): void;
  notifyWarning(text: string): void;
}

export interface ProviderSlotRuntime {
  activate(ctx: ExtensionContext): void;
  deactivate(): void;
  ensure(): void;
}

type Registry = ExtensionContext["modelRegistry"];

const SLOT_WAIT_STATUS_DELAY_MS = 200;

const SHARED_STATE_KEY = Symbol.for("dotfiles.agents.provider-slots.v1");
const WRAPPER_TAG = Symbol.for("dotfiles.agents.provider-slots.wrapper");
const RECONTEXT_LOADED_KEY = Symbol.for("dotfiles.recontext.loaded.v1");

interface RegistryFallback {
  readonly native: Provider | undefined;
  readonly legacy: ProviderConfig | undefined;
}

interface SharedSlotState {
  environment: SlotEnvironment | undefined;
  readonly registryFallbacks: WeakMap<Provider, RegistryFallback>;
  readonly stores: Map<string, ProviderSlotStore>;
  readonly warnedProviders: Set<string>;
}

const sharedRecontext = globalThis as typeof globalThis & { [RECONTEXT_LOADED_KEY]?: boolean };

function isRecontextLoaded(): boolean {
  return sharedRecontext[RECONTEXT_LOADED_KEY] === true;
}

export const __slotStore: { open: (scope: string) => ProviderSlotStore } = {
  open: openProviderSlotStore,
};

export const __statusTimer: {
  set: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clear: (timer: ReturnType<typeof setTimeout> | undefined) => void;
} = {
  set: (callback, delayMs) => setTimeout(callback, delayMs),
  clear: (timer) => clearTimeout(timer),
};

export function __resetSlotState(): void {
  const state = sharedSlotState();
  state.environment = undefined;
  state.stores.clear();
  state.warnedProviders.clear();
}

function sharedSlotState(): SharedSlotState {
  const shared = globalThis as typeof globalThis & { [SHARED_STATE_KEY]?: SharedSlotState };
  return (shared[SHARED_STATE_KEY] ??= {
    environment: undefined,
    registryFallbacks: new WeakMap(),
    stores: new Map(),
    warnedProviders: new Set(),
  });
}

export function installProviderSlots(
  limits: () => ProviderConcurrencyLimits | undefined,
  scope: () => string,
): ProviderSlotRuntime {
  const unregisterDispatchLayer = registerSlotDispatchLayer();
  let registry: Registry | undefined;
  let environment: SlotEnvironment | undefined;

  function ensure(): void {
    if (registry === undefined || isRecontextLoaded()) return;
    for (const [providerId, limit] of Object.entries(limits() ?? {})) {
      wrapAndRegister(registry, providerId, limit);
    }
  }

  return {
    activate(ctx) {
      registry = ctx.modelRegistry;
      environment = {
        storeScope: scope(),
        limitFor: (providerId) => limits()?.[providerId],
        sessionId: () => ctx.sessionManager.getSessionId(),
        setStatus: (text) => {
          if (ctx.hasUI) ctx.ui.setStatus(SLOT_STATUS_KEY, text);
        },
        notifyWarning: (text) => {
          if (ctx.hasUI) ctx.ui.notify(text, "warning");
        },
      };
      sharedSlotState().environment = environment;
      if (isRecontextLoaded()) restoreRegistryFallbacks(registry);
      else ensure();
    },
    deactivate() {
      unregisterDispatchLayer();
      const state = sharedSlotState();
      if (state.environment === environment) state.environment = undefined;
      environment = undefined;
      registry = undefined;
    },
    ensure,
  };
}

function registerSlotDispatchLayer(): () => void {
  return registerProviderDispatchLayer(
    {
      name: "agents provider concurrency",
      appliesTo(providerId, options) {
        return conversationSlotLimit(providerId, options) !== undefined;
      },
      wrap(model, options, next) {
        return dispatchWithSlot(model.provider, model, options, next);
      },
    },
    { replaceExisting: true },
  );
}

export async function providersWithFreeSlotFirst<M extends { provider: string }>(
  models: readonly M[],
  limits: ProviderConcurrencyLimits | undefined,
): Promise<M[]> {
  const checks = new Map<string, Promise<boolean>>();
  const hasFreeSlot = (provider: string): Promise<boolean> => {
    let check = checks.get(provider);
    if (check === undefined) {
      const limit = limits?.[provider];
      check = limit === undefined ? Promise.resolve(true) : hasFreeSlotInStore(provider, limit);
      checks.set(provider, check);
    }
    return check;
  };
  const isFree = await Promise.all(models.map((model) => hasFreeSlot(model.provider)));
  const free = models.filter((_, index) => isFree[index]);
  const full = models.filter((_, index) => !isFree[index]);
  return [...free, ...full];
}

function hasFreeSlotInStore(provider: string, limit: number): Promise<boolean> {
  return Promise.resolve()
    .then(() => storeFor(provider).hasFreeSlot(provider, limit))
    .catch(() => false);
}

function wrapAndRegister(registry: Registry, providerId: string, limit: number | undefined): void {
  if (limit === undefined) return;
  const native = registry.getRegisteredNativeProvider(providerId);
  const base = native ?? registry.getProvider(providerId);
  if (!base || isSlotWrapper(base)) return;
  if (nodeTypes.isProxy(base)) {
    warnUnwrappedProvider(providerId);
    return;
  }
  const wrapper = wrapProviderWithSlot(base);
  const legacy = registry.getRegisteredProviderConfig(providerId);
  sharedSlotState().registryFallbacks.set(wrapper, { native, legacy });
  registry.registerProvider(wrapper);
}

function restoreRegistryFallbacks(registry: Registry): void {
  const { registryFallbacks } = sharedSlotState();
  for (const providerId of registry.getRegisteredProviderIds()) {
    const current = registry.getRegisteredNativeProvider(providerId);
    if (!current) continue;
    const fallback = registryFallbacks.get(current);
    if (!fallback) continue;
    if (fallback.native) registry.registerProvider(fallback.native);
    else {
      registry.unregisterProvider(providerId);
      if (fallback.legacy) registry.registerProvider(providerId, fallback.legacy);
    }
    registryFallbacks.delete(current);
  }
}

function warnUnwrappedProvider(providerId: string): void {
  const state = sharedSlotState();
  if (state.warnedProviders.has(providerId)) return;
  state.warnedProviders.add(providerId);
  state.environment?.notifyWarning(
    `could not install the registry slot wrapper for ${providerId}: another extension wrapped the provider first`,
  );
}

function isSlotWrapper(provider: Provider | undefined): boolean {
  if (provider === undefined) return false;
  try {
    return Reflect.get(provider, WRAPPER_TAG) === true;
  } catch {
    return false;
  }
}

function wrapProviderWithSlot(base: Provider): Provider {
  function dispatch(
    model: Model<Api>,
    options: SlotRequestOptions | undefined,
    send: () => AssistantMessageEventStream,
  ): AssistantMessageEventStream {
    if (isRecontextLoaded()) return send();
    return dispatchWithSlot(base.id, model, options, send);
  }

  function stream<T extends Api>(
    model: Model<T>,
    context: TranscriptContext,
    options?: ApiStreamOptions<T>,
  ): AssistantMessageEventStream {
    return dispatch(model, options, () => base.stream(model, context, options));
  }
  function streamSimple(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    return dispatch(model, options, () => base.streamSimple(model, context, options));
  }
  return new Proxy(base, {
    get(target, key) {
      if (key === WRAPPER_TAG) return true;
      if (key === "stream") return stream;
      if (key === "streamSimple") return streamSimple;
      const member = Reflect.get(target, key, target);
      return typeof member === "function" ? member.bind(target) : member;
    },
  });
}

function dispatchWithSlot(
  providerId: string,
  model: Model<Api>,
  options: SlotRequestOptions | undefined,
  send: () => AssistantMessageEventStream,
): AssistantMessageEventStream {
  const limit = conversationSlotLimit(providerId, options);
  if (limit === undefined) return send();
  const output = createAssistantMessageEventStream();
  void runWithSlot(providerId, model, limit, options, output, send);
  return output;
}

function conversationSlotLimit(
  providerId: string,
  options: SlotRequestOptions | undefined,
): number | undefined {
  const environment = sharedSlotState().environment;
  if (environment === undefined) return undefined;
  const limit = environment.limitFor(providerId);
  if (limit === undefined) return undefined;
  const sessionId = options?.sessionId;
  return sessionId !== undefined && sessionId === environment.sessionId() ? limit : undefined;
}

async function runWithSlot(
  providerId: string,
  model: Model<Api>,
  limit: number,
  options: SlotRequestOptions | undefined,
  output: AssistantMessageEventStream,
  send: () => AssistantMessageEventStream,
): Promise<void> {
  const environment = sharedSlotState().environment!;
  let slot: ConcurrencySlot | undefined;
  let statusShown = false;
  const showStatus = () => {
    statusShown = true;
    environment.setStatus(`waiting for a free ${providerId} concurrency slot`);
  };
  let statusTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const store = storeFor(providerId);
    statusTimer = __statusTimer.set(showStatus, SLOT_WAIT_STATUS_DELAY_MS);
    slot = await store.acquire(providerId, limit, options?.signal);
  } catch (error) {
    const stopReason = options?.signal?.aborted === true ? "aborted" : "error";
    pushFailure(
      output,
      model,
      stopReason,
      `agents extension: could not reserve a ${providerId} concurrency slot: ${describeError(error)}`,
    );
    return;
  } finally {
    __statusTimer.clear(statusTimer);
    if (statusShown) environment.setStatus(undefined);
  }
  try {
    for await (const event of send()) output.push(event);
    output.end();
  } catch (error) {
    pushFailure(output, model, "error", describeError(error));
  } finally {
    releaseSlot(slot);
  }
}

function releaseSlot(slot: ConcurrencySlot | undefined): void {
  try {
    slot?.release();
  } catch {
    return;
  }
}

function storeFor(providerId: string): ProviderSlotStore {
  const state = sharedSlotState();
  const scope = state.environment?.storeScope;
  if (scope === undefined) throw new Error(`no slot store is configured for ${providerId}`);
  let store = state.stores.get(scope);
  if (store === undefined) {
    store = __slotStore.open(scope);
    state.stores.set(scope, store);
  }
  return store;
}

function pushFailure(
  output: AssistantMessageEventStream,
  model: Model<Api>,
  stopReason: "error" | "aborted",
  errorMessage: string,
): void {
  const message: AssistantMessage = {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    timestamp: Date.now(),
    stopReason,
    errorMessage,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
  output.push({ type: "error", reason: stopReason, error: message });
  output.end();
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
