import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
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
import type {
  ExtensionAPI,
  ExtensionContext,
  ProviderConfig,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import {
  compactionCandidates,
  COMPACTION_THRESHOLD_TOKENS,
  remainingTokens,
  requiredRemainingTokens,
} from "./auto-compaction.ts";
import {
  captureContextBranch,
  createReplacement,
  isCurrentContextBranch,
  isReplacementCurrent,
  matchMessageSources,
  pendingProjection,
  REPLACEMENT_STATE,
  replaceRequestMessages,
} from "./projection.ts";
import { PROVIDER_UPDATE_EVENT, type ProviderUpdate } from "./provider-update.ts";

export const AUTO_COMPACTION_REQUEST = "recontext-auto-compaction-request";

class RejectedSummary extends Error {}

export interface AutoCompactionRequest {
  version: 1;
  requestId: string;
  startedAt: string;
  finishedAt: string;
  provider: string;
  model: string;
  api: Api;
  sessionId: string;
  leafId: string | null;
  outcome: "success" | "error" | "aborted";
  reason: string;
  stopReason?: AssistantMessage["stopReason"];
  usage?: AssistantMessage["usage"];
}

interface Registration {
  wrapper: Provider;
  base: Provider;
  ready: boolean;
  native: Provider | undefined;
  legacy: ProviderConfig | undefined;
}

export interface ProviderGates {
  readonly signal: AbortSignal;
  ensure(): Promise<void>;
  close(reason?: SessionShutdownEvent["reason"]): void;
  isBusy(): boolean;
}

type DispatchOptions = { sessionId?: string; signal?: AbortSignal };
type Dispatch = () => AssistantMessageEventStream;

export interface ProviderDispatchLayer {
  readonly name: string;
  /** True when the layer must handle this request before it reaches the provider. */
  appliesTo(providerId: string, options: { sessionId?: string }): boolean;
  /** Wraps the dispatch of one request. `next` sends the request and returns its stream. */
  wrap(model: Model<Api>, options: DispatchOptions, next: Dispatch): AssistantMessageEventStream;
}

const DISPATCH_LAYERS_KEY = Symbol.for("dotfiles.recontext.provider-dispatch-layers.v1");
const sharedDispatchLayers = globalThis as typeof globalThis & {
  [DISPATCH_LAYERS_KEY]?: ProviderDispatchLayer[];
};

export function registerProviderDispatchLayer(
  layer: ProviderDispatchLayer,
  options?: { replaceExisting?: boolean },
): () => void {
  const layers = options?.replaceExisting ? [] : (sharedDispatchLayers[DISPATCH_LAYERS_KEY] ?? []);
  layers.push(layer);
  sharedDispatchLayers[DISPATCH_LAYERS_KEY] = layers;
  return () => {
    const index = layers.indexOf(layer);
    if (index !== -1) layers.splice(index, 1);
  };
}

function dispatchThroughLayers(
  model: Model<Api>,
  options: DispatchOptions,
  send: Dispatch,
): AssistantMessageEventStream {
  let dispatch = send;
  for (const layer of sharedDispatchLayers[DISPATCH_LAYERS_KEY] ?? []) {
    if (!layer.appliesTo(model.provider, options)) continue;
    const next = dispatch;
    dispatch = () => layer.wrap(model, options, next);
  }
  return dispatch();
}

interface SessionQueue {
  tail: Promise<void>;
  active: number;
  draining: number;
  owners: number;
}

const QUEUES_KEY = Symbol.for("dotfiles.recontext.session-queues.v1");
const shared = globalThis as typeof globalThis & { [QUEUES_KEY]?: Map<string, SessionQueue> };
const sessionQueues = (shared[QUEUES_KEY] ??= new Map<string, SessionQueue>());
const requestScope = new AsyncLocalStorage<SessionQueue>();
const SUMMARY_TIMEOUT_MS = 300_000;

export function installProviderGates(
  pi: ExtensionAPI,
  getContext: () => ExtensionContext,
): ProviderGates {
  const registry = getContext().modelRegistry;
  const registrations = new Map<string, Registration>();
  const lifetime = new AbortController();
  const sessionId = getContext().sessionManager.getSessionId();
  const queue = sessionQueues.get(sessionId) ?? {
    tail: Promise.resolve(),
    active: 0,
    draining: 0,
    owners: 0,
  };
  queue.owners++;
  sessionQueues.set(sessionId, queue);
  let closed = false;
  let interruptSummary: (() => void) | undefined;
  let active = false;
  let preparation: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let failure: { error: unknown } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const unsubscribe = pi.events.on(PROVIDER_UPDATE_EVENT, (value) => {
    const update = value as ProviderUpdate;
    if (closed || update.registry !== registry || update.handled) return;
    update.handled = true;
    try {
      if (!active) update.register();
      else {
        restore(update.providerId);
        try {
          update.register();
        } finally {
          install(update.providerId);
        }
      }
      failure = undefined;
    } catch (error) {
      failPreparation(error);
      update.error = error;
    }
  });

  function pendingProviders(): string[] {
    const providers = new Set([
      ...registry.getAll().map((model) => model.provider),
      ...registry.getRegisteredProviderIds(),
    ]);
    return [...providers].filter((providerId) => {
      const registration = registrations.get(providerId);
      const native = registry.getRegisteredNativeProvider(providerId);
      return (
        (!registration?.ready || native !== registration.wrapper) &&
        Boolean(native ?? registry.getProvider(providerId))
      );
    });
  }

  function ensure(): Promise<void> {
    if (closed) return Promise.reject(new Error("recontext extension has stopped"));
    if (failure) return Promise.reject(failure.error);
    if (preparation) return preparation.promise;
    let pending: string[] = [];
    if (active) {
      try {
        pending = pendingProviders();
      } catch (error) {
        failPreparation(error);
        return Promise.reject(error);
      }
      if (!pending.length) return Promise.resolve();
    }
    active = true;
    const completion = Promise.withResolvers<void>();
    preparation = completion;
    function step(): void {
      timer = undefined;
      if (closed) return;
      try {
        if (!pending.length) pending = pendingProviders();
        const providerId = pending.shift();
        if (providerId !== undefined) install(providerId);
        if (!pending.length) pending = pendingProviders();
        if (pending.length) timer = setTimeout(step, 0);
        else {
          preparation = undefined;
          completion.resolve();
        }
      } catch (error) {
        failPreparation(error);
      }
    }
    timer = setTimeout(step, 0);
    return completion.promise;
  }

  function failPreparation(error: unknown): void {
    failure = { error };
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    preparation?.reject(error);
    preparation = undefined;
  }

  function assertPreparationHealthy(): void {
    if (failure) throw failure.error;
  }

  function install(providerId: string): void {
    const previous = registrations.get(providerId);
    const current = registry.getRegisteredNativeProvider(providerId);
    if (previous?.ready && current === previous.wrapper) return;
    const isCurrentWrapper = previous !== undefined && current === previous.wrapper;
    const native = isCurrentWrapper ? previous.native : current;
    const base = isCurrentWrapper ? previous.base : (native ?? registry.getProvider(providerId));
    if (!base) return;
    const legacy = isCurrentWrapper
      ? previous.legacy
      : registry.getRegisteredProviderConfig(providerId);
    function stream<T extends Api>(
      model: Model<T>,
      context: TranscriptContext,
      options?: ApiStreamOptions<T>,
    ): AssistantMessageEventStream {
      return enqueue(base!, model, context, options ?? {}, false);
    }
    function streamSimple(
      model: Model<Api>,
      context: TranscriptContext,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream {
      return enqueue(base!, model, context, options ?? {}, true);
    }
    const wrapper: Provider = new Proxy(base, {
      get(target, key) {
        if (key === "stream") return stream;
        if (key === "streamSimple") return streamSimple;
        const member = Reflect.get(target, key, target);
        return typeof member === "function" ? member.bind(target) : member;
      },
    });
    const registration = { wrapper, base, native, legacy, ready: false };
    registrations.set(providerId, registration);
    registry.registerProvider(wrapper);
    registration.ready = true;
  }

  function restore(providerId: string): void {
    const registration = registrations.get(providerId);
    registrations.delete(providerId);
    if (!registration || registry.getRegisteredNativeProvider(providerId) !== registration.wrapper)
      return;
    if (registration.native) registry.registerProvider(registration.native);
    else {
      registry.unregisterProvider(providerId);
      if (registration.legacy) registry.registerProvider(providerId, registration.legacy);
    }
  }

  function enqueue(
    base: Provider,
    model: Model<Api>,
    context: TranscriptContext,
    options: ApiStreamOptions<Api> | SimpleStreamOptions,
    simple: boolean,
  ): AssistantMessageEventStream {
    const output = createAssistantMessageEventStream();
    if (requestScope.getStore() === queue || queue.draining > 0) {
      const message = failedMessage(
        model,
        new Error(
          requestScope.getStore() === queue
            ? "A reentrant provider request was blocked"
            : "A cancelled summary is still stopping; no request was sent",
        ),
        "aborted",
      );
      getContext().ui.notify(message.errorMessage!, "warning");
      output.push({ type: "error", reason: "aborted", error: message });
      output.end();
      return output;
    }
    queue.active++;
    const previous = queue.tail;
    const done = Promise.withResolvers<void>();
    queue.tail = previous.then(() => done.promise);
    const lease: { completion?: Promise<void> } = {};
    async function run(): Promise<void> {
      let delegated = false;
      try {
        await abortable(
          previous,
          AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : [])]),
        );
        if (closed || lifetime.signal.aborted || options.signal?.aborted)
          throw new Error("The request was cancelled before dispatch");
        assertPreparationHealthy();
        const prepared = await prepare(base, model, context, options, simple, lease);
        const normalOptions = {
          ...options,
          signal: AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : [])]),
        };
        function send(): AssistantMessageEventStream {
          assertPreparationHealthy();
          if (closed || normalOptions.signal.aborted || prepared.fallbackSignal?.aborted)
            throw new Error("The request was cancelled before normal dispatch");
          delegated = true;
          return dispatchToProvider(base, model, prepared.context, normalOptions, simple);
        }
        const stream = dispatchThroughLayers(model, normalOptions, send);
        for await (const event of stream) output.push(event);
        output.end();
      } catch (error) {
        const message = failedMessage(model, error, delegated ? "error" : "aborted");
        if (!delegated && !closed) {
          const detail = error instanceof RejectedSummary && error.cause ? `: ${error.cause}` : "";
          getContext().ui.notify(message.errorMessage! + detail, "warning");
        }
        output.push({ type: "error", reason: delegated ? "error" : "aborted", error: message });
        output.end();
      } finally {
        await lease.completion;
        queue.active--;
        done.resolve();
        releaseQueue();
      }
    }
    void requestScope.run(queue, run);
    return output;
  }

  async function prepare(
    base: Provider,
    model: Model<Api>,
    context: TranscriptContext,
    options: ApiStreamOptions<Api> | SimpleStreamOptions,
    simple: boolean,
    lease: { completion?: Promise<void> },
  ): Promise<{ context: TranscriptContext; fallbackSignal?: AbortSignal }> {
    const ctx = getContext();
    const manager = ctx.sessionManager;
    if (options.sessionId !== manager.getSessionId()) return { context };
    const branch = manager.getBranch();
    const projection = pendingProjection(manager).entries;
    const remaining = remainingTokens(model, context.messages, {
      sessionId: manager.getSessionId(),
      branch,
      entries: projection,
    });
    if (remaining >= COMPACTION_THRESHOLD_TOKENS) return { context };
    const baseline = captureContextBranch(manager);
    const { sessionId, leafId } = baseline;
    const candidates = compactionCandidates(manager, projection, model, context);
    const candidate = candidates[0];
    if (!candidate) {
      ctx.signal?.throwIfAborted();
      options.signal?.throwIfAborted();
      if (remaining > 0) return { context, fallbackSignal: ctx.signal };
      throw new Error(
        "Could not compact automatically within the current model’s context limit. The request was not sent. " +
          "Use /model to select a model with a larger context window and run /compact. " +
          "If compaction succeeds, use /model to switch back and retry.",
      );
    }
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs! > 0
        ? options.timeoutMs!
        : SUMMARY_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signals = [
      lifetime.signal,
      timeout,
      ...(options.signal ? [options.signal] : []),
      ...(ctx.signal ? [ctx.signal] : []),
    ];
    const signal = AbortSignal.any(signals);
    signal.throwIfAborted();
    const summaryOptions = { ...options, signal };
    delete summaryOptions.onPayload;
    delete summaryOptions.onResponse;
    delete summaryOptions.onProviderStreamEvent;
    delete summaryOptions.telemetry;
    const requestId = randomUUID();
    const startedAt = new Date().toISOString();
    let summary: AssistantMessage | undefined;
    let recorded = false;
    let outcome: AutoCompactionRequest["outcome"] = "error";
    let reason = "provider_throw";
    function record(result: AutoCompactionRequest["outcome"], resultReason: string): void {
      if (recorded) return;
      recorded = true;
      interruptSummary = undefined;
      if (closed || getContext().sessionManager !== manager || manager.getSessionId() !== sessionId)
        return;
      try {
        pi.appendEntry<AutoCompactionRequest>(AUTO_COMPACTION_REQUEST, {
          version: 1,
          requestId,
          startedAt,
          finishedAt: new Date().toISOString(),
          provider: model.provider,
          model: model.id,
          api: model.api,
          sessionId,
          leafId,
          outcome: result,
          reason: resultReason,
          ...(summary ? { stopReason: summary.stopReason, usage: requestUsage(summary) } : {}),
        });
      } catch {
        ctx.ui.notify("recontext: could not save the automatic compaction request log", "warning");
      }
    }
    function interrupt(): void {
      record("aborted", "owner_closed");
    }
    interruptSummary = interrupt;
    try {
      const summaryStream = dispatchThroughLayers(model, summaryOptions, () => {
        assertPreparationHealthy();
        if (closed || signal.aborted)
          throw new Error("The request was cancelled before summary dispatch");
        return dispatchToProvider(base, model, candidate.summaryContext, summaryOptions, simple);
      });
      const result = summaryStream.result();
      let settled = false;
      lease.completion = result.then(
        (message) => {
          summary = message;
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      reason = "stream_rejected";
      let response: AssistantMessage;
      try {
        response = await abortable(result, signal);
      } catch (error) {
        if (!settled) {
          queue.draining++;
          void lease.completion.then(() => {
            queue.draining--;
          });
        }
        throw error;
      }
      signal.throwIfAborted();
      const text = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("");
      if (
        response.stopReason !== "stop" ||
        !text.trim() ||
        response.content.some((block) => block.type === "toolCall")
      ) {
        reason = "summary_tool_call";
        if (!text.trim()) reason = "empty_summary";
        if (response.stopReason !== "stop") reason = `stop_${response.stopReason}`;
        if (response.stopReason === "aborted") outcome = "aborted";
        throw new RejectedSummary(`Summary was not accepted (${reason})`, {
          cause: response.errorMessage,
        });
      }
      reason = "branch_changed";
      if (!isCurrentContextBranch(manager, baseline))
        throw new Error("The session or branch changed during summarization");
      reason = "prefix_changed";
      const state = createReplacement(
        manager,
        projection,
        candidate.targetIds,
        text,
        candidate.toolRound,
      );
      if (!isReplacementCurrent(manager, pendingProjection(manager).entries, state))
        throw new Error("The summarized prefix changed before replacement");
      const compressed = {
        ...context,
        messages: replaceRequestMessages(
          context.messages,
          matchMessageSources(context.messages, projection),
          state,
        ),
      };
      reason = "summary_over_budget";
      if (remainingTokens(model, compressed.messages) < requiredRemainingTokens(model))
        throw new Error("The generated summary leaves no room for a reply");
      reason = "replacement_failed";
      pi.appendEntry(REPLACEMENT_STATE, state);
      outcome = "success";
      reason = "applied";
      return { context: compressed };
    } finally {
      if (signal.aborted) {
        outcome = "aborted";
        reason = timeout.aborted ? "timeout" : "aborted";
      }
      record(outcome, reason);
    }
  }

  function close(reason?: SessionShutdownEvent["reason"]): void {
    if (closed) return;
    interruptSummary?.();
    closed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    preparation?.reject(new Error("recontext extension has stopped"));
    preparation = undefined;
    lifetime.abort();
    unsubscribe();
    if (reason === "quit") registrations.clear();
    const errors: Error[] = [];
    try {
      for (const providerId of registrations.keys()) {
        try {
          restore(providerId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors.push(
            new Error(`Failed to restore provider "${providerId}": ${message}`, { cause: error }),
          );
        }
      }
    } finally {
      queue.owners--;
      releaseQueue();
    }
    if (errors.length)
      throw new AggregateError(errors, errors.map((error) => error.message).join("\n"));
  }

  function releaseQueue(): void {
    if (queue.owners === 0 && queue.active === 0 && sessionQueues.get(sessionId) === queue)
      sessionQueues.delete(sessionId);
  }

  function isBusy(): boolean {
    return queue.active > 0;
  }

  return { ensure, close, isBusy, signal: lifetime.signal };
}

function dispatchToProvider(
  base: Provider,
  model: Model<Api>,
  context: TranscriptContext,
  options: ApiStreamOptions<Api> | SimpleStreamOptions,
  simple: boolean,
): AssistantMessageEventStream {
  const dispatchContext = clearCrossModelAssistantUsage(model, context);
  return simple
    ? base.streamSimple(model, dispatchContext, options as SimpleStreamOptions)
    : base.stream(model, dispatchContext, options as ApiStreamOptions<Api>);
}

// pi-ai sizes max_output_tokens from the latest assistant usage regardless of its model: https://github.com/earendil-works/pi/blob/v1.10.0/packages/ai/src/utils/estimate.ts
function clearCrossModelAssistantUsage(
  model: Model<Api>,
  context: TranscriptContext,
): TranscriptContext {
  const hasCrossModelUsage = context.messages.some((message) =>
    isCrossModelAssistantWithUsage(message, model),
  );
  if (!hasCrossModelUsage) return context;
  const messages = context.messages.map((message) =>
    isCrossModelAssistantWithUsage(message, model) ? { ...message, usage: zeroUsage() } : message,
  );
  return { ...context, messages };
}

function isCrossModelAssistantWithUsage(
  message: TranscriptContext["messages"][number],
  model: Model<Api>,
): message is AssistantMessage {
  if (message.role !== "assistant") return false;
  if (message.provider === model.provider && message.model === model.id) return false;
  if (!message.usage) return false;
  const { input, output, cacheRead, cacheWrite, totalTokens } = message.usage;
  return input !== 0 || output !== 0 || cacheRead !== 0 || cacheWrite !== 0 || totalTokens !== 0;
}

function zeroUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function requestUsage(message: AssistantMessage): AssistantMessage["usage"] {
  const { input, output, cacheRead, cacheWrite, totalTokens, cost } = message.usage;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens,
    cost: {
      input: cost.input,
      output: cost.output,
      cacheRead: cost.cacheRead,
      cacheWrite: cost.cacheWrite,
      total: cost.total,
    },
  };
}

function failedMessage(
  model: Model<Api>,
  error: unknown,
  stopReason: "error" | "aborted",
): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    content: [],
    timestamp: Date.now(),
    stopReason,
    errorMessage: `recontext extension: ${error instanceof Error ? error.message : String(error)}`,
    usage: zeroUsage(),
  };
}

export function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    function onAbort() {
      reject(signal.reason);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}
