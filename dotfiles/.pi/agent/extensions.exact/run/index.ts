import { randomUUID } from "node:crypto";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBoundaryDraft,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import {
  getRunRestartMarker,
  onBlockedRunInput,
  RUN_RESTART_EVENT,
  RUN_RESTART_MARKER,
  type RunRestartRequest,
} from "./restart.ts";
import { createRetryPolicy, type RestartSkipReason, type RetryPlan } from "./retry.ts";
import { modelKey } from "./routing.ts";

interface Restart {
  token: string;
  sessionId: string;
  destination: string;
  latestPrompt: boolean;
  isOnBranch(context: ExtensionContext): boolean;
  isRouteCurrent?(): boolean;
}

type Transition =
  | { phase: "turn_wait"; restart: Restart; wait: AbortController }
  | { phase: "stopping"; restart: Restart; attempt: number; settledRetry?: RetryPlan }
  | { phase: "settled_wait"; restart: Restart; wait: AbortController }
  | { phase: "dispatching" | "starting"; restart: Restart; attempt: number };

export default function runExtension(pi: ExtensionAPI): void {
  const retry = createRetryPolicy(pi);
  let transition: Transition | undefined;
  let startedMarker: string | undefined;
  let removeEscapeHandler: (() => void) | undefined;

  function cancelRestart(): void {
    const previous = transition;
    transition = undefined;
    if (previous && "wait" in previous) previous.wait.abort();
  }

  function stopForRestart(
    ctx: ExtensionContext,
    restart: Restart,
    attempt: number,
    settledRetry?: RetryPlan,
  ): void {
    transition = { phase: "stopping", restart, attempt, settledRetry };
    ctx.abort();
  }

  function dispatch(restart: Restart, attempt: number): void {
    transition = { phase: "dispatching", restart, attempt };
    pi.sendMessage(
      {
        customType: RUN_RESTART_MARKER,
        content: [],
        display: false,
        details: { token: restart.token, latestPrompt: restart.latestPrompt },
      },
      { triggerTurn: true },
    );
  }

  pi.events.on(RUN_RESTART_EVENT, (payload) => {
    const request = payload as RunRestartRequest;
    const ctx = request.context;
    const destination = modelKey(ctx.model);
    if (transition || !destination || ctx.signal?.aborted || ctx.isIdle()) return;
    const restart: Restart = {
      token: randomUUID(),
      sessionId: ctx.sessionManager.getSessionId(),
      destination,
      latestPrompt: true,
      isOnBranch: request.isCommitted,
    };
    stopForRestart(ctx, restart, 0);
    request.accepted = true;
  });

  onBlockedRunInput(pi.events, () => transition !== undefined);
  pi.on("input", (event, ctx) => {
    if (!transition) return;
    const notice = "Input was not submitted. Wait for the conversation to restart.";
    if (ctx.hasUI) {
      if (event.source === "interactive" && event.text && !event.images?.length) {
        ctx.ui.pasteToEditor(event.text);
      }
      ctx.ui.notify(notice, "warning");
    } else {
      process.stderr.write(`${notice}\n`);
    }
    return { action: "handled" };
  });
  pi.on("session_start", cancelRestart);
  pi.on("session_before_switch", cancelRestart);
  pi.on("session_before_fork", cancelRestart);
  pi.on("session_before_tree", cancelRestart);
  pi.on("session_before_compact", () => {
    if (transition?.phase !== "dispatching") cancelRestart();
  });
  pi.on("session_shutdown", () => {
    cancelRestart();
    removeEscapeHandler?.();
    removeEscapeHandler = undefined;
  });
  pi.on("model_select", (_event, ctx) => {
    if (!transition || hasExpectedModel(transition.restart, ctx)) return;
    const starting = transition.phase === "starting";
    cancelRestart();
    if (starting) ctx.abort();
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (ctx.mode === "tui" && !removeEscapeHandler) {
      removeEscapeHandler = ctx.ui.onTerminalInput((data) => {
        if (!transition || !matchesKey(data, "escape")) return;
        retry.resetConcurrency();
        cancelRestart();
        if (ctx.isIdle()) return { consume: true };
      });
    }
    const marker = event.messageType === "custom" ? getRunRestartMarker(event.message) : undefined;
    startedMarker = marker?.token;
    if (!marker) {
      cancelRestart();
      retry.startRun();
      return;
    }
    const launch = transition;
    if (
      launch?.phase !== "dispatching" ||
      launch.restart.token !== marker.token ||
      invalidRestart(launch.restart, ctx)
    ) {
      cancelRestart();
      ctx.abort();
      return;
    }
    transition = { ...launch, phase: "starting" };
    retry.startRun(launch.attempt);
  });
  pi.on("agent_start", (_event, ctx) => {
    const launch = transition;
    if (launch?.phase !== "starting") return;
    transition = undefined;
    if (invalidRestart(launch.restart, ctx)) ctx.abort();
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (!startedMarker || message.role !== "system" || !ctx.signal?.aborted) return;
    return { message: { role: "system", content: "", timestamp: message.timestamp } };
  });
  pi.on("context", (event) => ({
    messages: event.messages.filter((message) => !getRunRestartMarker(message)),
  }));

  pi.on("turn_end", async (event, ctx) => {
    const plan = retry.plan(event, ctx);
    const markerOmission = startedMarker && omitRestartMarker(ctx, startedMarker);
    startedMarker = undefined;
    const entries = markerOmission ? [...event.entries, markerOmission] : event.entries;
    if (!plan || transition) return { entries };
    const restart = createRetryRestart(event, ctx, plan);
    if (!restart || invalidRestart(restart, ctx)) {
      ctx.abort();
      return { entries };
    }
    if (!plan.concurrency && plan.delayMs === undefined) {
      ctx.abort();
      return { entries };
    }

    const wait = new AbortController();
    const waiting: Transition = { phase: "turn_wait", restart, wait };
    transition = waiting;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, wait.signal]) : wait.signal;
    let completed: boolean;
    try {
      completed = await retry.waitForTurn(plan, ctx, signal);
    } finally {
      if (transition === waiting) transition = undefined;
    }
    if (!completed || signal.aborted || invalidRestart(restart, ctx)) {
      if (ctx.signal?.aborted) retry.resetConcurrency();
      else ctx.abort();
      return { entries };
    }
    if (plan.delayMs === undefined) stopForRestart(ctx, restart, 0, plan);
    else stopForRestart(ctx, restart, plan.attempt);
    return {
      entries: [
        ...entries,
        ...[event.messageEntryId, ...event.toolResultEntryIds].map(
          (targetId): SessionBoundaryDraft => ({
            type: "context_edit",
            targetId,
            replacement: null,
          }),
        ),
      ],
    };
  });

  pi.on("agent_settled", (event, ctx) => {
    startedMarker = undefined;
    const stopped = transition;
    if (stopped?.phase !== "stopping") return;
    if (!event.aborted) {
      cancelRestart();
      return;
    }
    const { restart, attempt, settledRetry } = stopped;
    if (!settledRetry) {
      if (invalidRestart(restart, ctx)) cancelRestart();
      else dispatch(restart, attempt);
      return;
    }
    const resume = waitAfterSettlement(ctx, restart, settledRetry).catch(() => {
      const notice = "Could not wait for a concurrency retry.";
      if (ctx.hasUI) ctx.ui.notify(notice, "error");
      else process.stderr.write(`${notice}\n`);
    });
    if (!ctx.hasUI) return resume;
  });

  async function waitAfterSettlement(
    ctx: ExtensionContext,
    restart: Restart,
    plan: RetryPlan,
  ): Promise<void> {
    const initialReason = invalidRestart(restart, ctx) ?? (ctx.isIdle() ? undefined : "busy");
    if (initialReason) {
      cancelRestart();
      retry.recordSettledRetry(plan, initialReason);
      return;
    }
    const wait = new AbortController();
    const waiting: Transition = { phase: "settled_wait", restart, wait };
    transition = waiting;
    let completed: boolean;
    try {
      completed = await retry.waitForConcurrency(plan, ctx, "agent_settled", wait.signal);
    } finally {
      if (transition === waiting) transition = undefined;
    }
    const reason = invalidRestart(restart, ctx) ?? (ctx.isIdle() ? undefined : "busy");
    if (reason || (completed && !wait.signal.aborted)) retry.recordSettledRetry(plan, reason);
    if (completed && !wait.signal.aborted && !reason) dispatch(restart, 0);
  }
}

function createRetryRestart(
  event: TurnEndEvent,
  ctx: ExtensionContext,
  plan: RetryPlan,
): Restart | undefined {
  if (!plan.destination) return;
  const lastTurnEntries = [event.messageEntryId, ...event.toolResultEntryIds];
  return {
    token: randomUUID(),
    sessionId: ctx.sessionManager.getSessionId(),
    destination: plan.destination,
    latestPrompt: plan.latestPrompt,
    isRouteCurrent: plan.route?.isCurrent,
    isOnBranch({ sessionManager }) {
      const lastConversation = sessionManager.getBranch().findLast((entry) => {
        if (entry.type === "custom_message") {
          return !getRunRestartMarker({ ...entry, role: "custom" });
        }
        return entry.type === "message" && entry.message.role !== "system";
      });
      return lastConversation !== undefined && lastTurnEntries.includes(lastConversation.id);
    },
  };
}

function hasExpectedModel(restart: Restart, ctx: ExtensionContext): boolean {
  return modelKey(ctx.model) === restart.destination && restart.isRouteCurrent?.() !== false;
}

function invalidRestart(restart: Restart, ctx: ExtensionContext): RestartSkipReason | undefined {
  if (ctx.sessionManager.getSessionId() !== restart.sessionId) return "session_changed";
  if (!hasExpectedModel(restart, ctx)) return "model_changed";
  if (!restart.isOnBranch(ctx)) return "turn_changed";
}

function omitRestartMarker(ctx: ExtensionContext, token: string): SessionBoundaryDraft | undefined {
  const marker = ctx.sessionManager
    .getBranch()
    .findLast(
      (entry) =>
        entry.type === "custom_message" &&
        getRunRestartMarker({ ...entry, role: "custom" })?.token === token,
    );
  if (marker) return { type: "context_edit", targetId: marker.id, replacement: null };
}
