import { retryDelayMs, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { classifyFailure, nextRetryDelayMs, parseRetryAfterMs } from "./classification.ts";
import { modelKey, QUOTA_ROUTED_EVENT, type QuotaRoute } from "./routing.ts";

const STATUS_KEY = "retry";
const RECORD_TYPE = "provider-error-retry-event";
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_BASE_DELAY_MS = 2_000;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export const __sleep = { current: sleepMs };
export const __random = { current: Math.random };

export type RestartSkipReason = "busy" | "session_changed" | "model_changed" | "turn_changed";

export interface RetryPlan {
  message: AssistantMessage;
  destination: string | undefined;
  route?: QuotaRoute;
  latestPrompt: boolean;
  delayMs: number | undefined;
  concurrency: boolean;
  retryAfterMs: number | null;
  attempt: number;
}

export function createRetryPolicy(pi: ExtensionAPI) {
  let boundedAttempts = 0;
  let consecutiveConcurrencyErrors = 0;
  let providerRequest: { key: string; retryAfterMs: number | null } | undefined;
  let quotaRoute: QuotaRoute | undefined;

  pi.events.on(QUOTA_ROUTED_EVENT, (route) => {
    quotaRoute = route as QuotaRoute;
  });
  pi.on("turn_start", () => {
    providerRequest = undefined;
    quotaRoute = undefined;
  });
  pi.on("before_provider_request", (_event, ctx) => {
    const key = modelKey(ctx.model);
    providerRequest = key === undefined ? undefined : { key, retryAfterMs: null };
  });
  pi.on("after_provider_response", (event, ctx) => {
    if (providerRequest && providerRequest.key === modelKey(ctx.model)) {
      providerRequest.retryAfterMs =
        event.status === 429 ? parseRetryAfterMs(event.headers["retry-after"]) : null;
    }
  });
  pi.on("session_start", () => {
    boundedAttempts = 0;
    consecutiveConcurrencyErrors = 0;
  });

  function record(observation: Record<string, unknown>): void {
    try {
      pi.appendEntry(RECORD_TYPE, observation);
    } catch {
      return;
    }
  }

  function plan(event: TurnEndEvent, ctx: ExtensionContext): RetryPlan | undefined {
    const request = providerRequest;
    providerRequest = undefined;
    const route = quotaRoute?.failedMessage === event.message ? quotaRoute : undefined;
    quotaRoute = undefined;
    const message = event.message;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") {
      boundedAttempts = 0;
      consecutiveConcurrencyErrors = 0;
    }
    if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
    record({
      event: "assistant_failure",
      phase: "turn_end",
      messageEntryId: event.messageEntryId,
      stopReason: message.stopReason,
    });
    const window =
      ctx.modelRegistry.find(message.provider, message.model)?.contextWindow ??
      ctx.model?.contextWindow ??
      0;
    const kind = classifyFailure(message, window);
    if (!kind || ctx.signal?.aborted) return;

    const selected = modelKey(ctx.model);
    const failed = `${message.provider}/${message.model}`;
    const sameSelection =
      selected === failed || (ctx.model?.api === "pi-virtual" && request?.key === selected);
    const destination = kind === "quota" ? route?.modelKey : sameSelection ? selected : undefined;
    const settings = pi.getSettings().retry;
    const attempt = boundedAttempts + 1;
    const canRetry =
      (settings?.enabled ?? true) && attempt <= (settings?.maxRetries ?? DEFAULT_MAX_RETRIES);
    return {
      message,
      destination,
      route,
      latestPrompt: kind === "quota" || ctx.model?.api === "pi-virtual",
      delayMs: canRetry
        ? retryDelayMs(
            {
              baseDelayMs: settings?.baseDelayMs ?? DEFAULT_BASE_DELAY_MS,
              maxAgentDelayMs: settings?.maxAgentDelayMs,
            },
            attempt,
          )
        : undefined,
      concurrency: kind === "concurrency",
      retryAfterMs: request?.key === selected ? (request?.retryAfterMs ?? null) : null,
      attempt,
    };
  }

  async function waitForTurn(
    retry: RetryPlan,
    ctx: ExtensionContext,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (retry.concurrency && !(await waitForConcurrency(retry, ctx, "turn_end", signal))) {
      return false;
    }
    return (
      retry.delayMs === undefined ||
      retry.delayMs <= 0 ||
      (await __sleep.current(retry.delayMs, signal))
    );
  }

  async function waitForConcurrency(
    retry: RetryPlan,
    ctx: ExtensionContext,
    phase: "turn_end" | "agent_settled",
    signal: AbortSignal,
  ): Promise<boolean> {
    const retryAfterMs = phase === "turn_end" ? retry.retryAfterMs : null;
    const concurrencyCount = ++consecutiveConcurrencyErrors;
    const delayMs = nextRetryDelayMs(concurrencyCount, retryAfterMs, __random.current);
    const { provider, model } = retry.message;
    const observation = {
      phase,
      provider,
      model,
      concurrencyCount,
      delayMs,
      delaySource: retryAfterMs === null ? "backoff" : "retry_after",
    };
    const notice = `${provider} concurrency limit; retrying in ${Math.ceil(delayMs / 1000)}s (attempt ${concurrencyCount})`;
    record({ ...observation, event: "concurrency_wait_start" });
    if (ctx.hasUI && phase === "turn_end")
      ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("dim", notice));
    if (ctx.hasUI && phase === "agent_settled") ctx.ui.notify(notice, "info");
    let completed = false;
    try {
      completed = await __sleep.current(delayMs, signal);
      return completed;
    } finally {
      record({
        ...observation,
        event: "concurrency_wait_end",
        outcome: completed ? "completed" : "interrupted",
      });
      if (ctx.hasUI && phase === "turn_end") ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  }

  function recordSettledRetry(retry: RetryPlan, reason?: RestartSkipReason): void {
    const { provider, model } = retry.message;
    record({
      provider,
      model,
      phase: "agent_settled",
      ...(reason
        ? { event: "resend_skipped", reason }
        : { event: "resend_requested", concurrencyCount: consecutiveConcurrencyErrors }),
    });
  }

  function startRun(attempt = 0): void {
    boundedAttempts = attempt;
  }

  function resetConcurrency(): void {
    consecutiveConcurrencyErrors = 0;
  }

  return { plan, waitForTurn, waitForConcurrency, recordSettledRetry, startRun, resetConcurrency };
}

async function sleepMs(ms: number, signal: AbortSignal): Promise<boolean> {
  let remainingMs = ms;
  while (remainingMs > 0 && !signal.aborted) {
    const delayMs = Math.min(remainingMs, MAX_TIMER_DELAY_MS);
    const completed = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve(true);
      }, delayMs);
      function abort(): void {
        clearTimeout(timer);
        resolve(false);
      }
      signal.addEventListener("abort", abort, { once: true });
    });
    if (!completed) return false;
    remainingMs -= delayMs;
  }
  return !signal.aborted;
}
