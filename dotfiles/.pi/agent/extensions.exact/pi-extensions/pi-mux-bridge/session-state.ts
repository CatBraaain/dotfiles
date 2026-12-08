import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
  ExecResult,
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import { subagentSessionDir } from "../agents/session-path.ts";
import { SEND_DELAY_STATUS_EVENT } from "../send-delay/status.ts";
import { resolvePiMuxExecutable } from "./executable.ts";
import {
  agentMessageOptionName,
  followUpInbox,
  settledMessageId,
  settleRunMessages,
} from "./messages.ts";
import { resolveTmuxPaths, resolvedTmuxPaths } from "./shared.ts";
import {
  detectManagedPane,
  launchToken,
  publishState,
  SESSION_STATE_EVENT,
  stateCommandArgs,
  unsetStateOption,
  type CommandRunner,
  type ManagedPaneBinding,
  type SessionState,
  type SessionStateStatus,
} from "./session-state-tmux.ts";

const TMUX_COMMAND_TIMEOUT_MS = 1_000;
const INITIAL_RECOVERY_RETRY_INTERVAL_MS = 1_000;
const WINDOWS_MAX_RECOVERY_RETRY_INTERVAL_MS = 30_000;
const SEND_DELAY_HOLD_MS = 5_000;
const PUBLICATION_PROCESS_KEY = Symbol.for("pi.session-state.publication-process");
const LAST_RUN_ENTRY_TYPE = "pi-mux-last-run";

interface ExecutionBoundary {
  settled: boolean;
  promise: Promise<void>;
}

interface PublicationProcess {
  queue: Promise<void>;
  sendDelayQueue?: Promise<void>;
  execution?: ExecutionBoundary;
  controller?: AbortController;
}

const shared = globalThis as typeof globalThis & {
  [PUBLICATION_PROCESS_KEY]?: PublicationProcess;
};
const publicationProcess = (shared[PUBLICATION_PROCESS_KEY] ??= { queue: Promise.resolve() });

export type { SessionState } from "./session-state-tmux.ts";

interface SettledRun {
  atMs: number;
  aborted: boolean;
}

interface StateSnapshot {
  state: SessionState;
  title: string | null;
  runRevision?: number;
  settledMessageId?: string;
}

interface PublicationGeneration {
  controller: AbortController;
  initializationStarted: boolean;
  binding?: ManagedPaneBinding;
  isAgentRunActive: boolean;
  isManualCompactionActive: boolean;
  isWaitingForApproval: boolean;
  runRevision: number;
  settlementsBeforeBinding?: SettledRun[];
  lastPublished?: StateSnapshot;
  sendDelayDeadline?: number | null;
  pending: number;
  recoveryRetryIntervalMs: number;
  title: string | null;
  sessionId: string;
  run: CommandRunner;
  lastFailure: () => unknown;
  environment: Pick<NodeJS.ProcessEnv, "TMUX" | "TMUX_PANE">;
}

export function registerSessionState(pi: ExtensionAPI): (ctx: ExtensionContext) => void {
  let generation: PublicationGeneration | undefined;
  function currentGeneration(ctx: ExtensionContext): PublicationGeneration | undefined {
    if (!generation || generation.controller.signal.aborted) return undefined;
    return generation.sessionId === ctx.sessionManager.getSessionId() ? generation : undefined;
  }

  function enqueuePublication(task: () => Promise<void>): void {
    publicationProcess.queue = publicationProcess.queue.then(task).catch(() => {});
  }

  function publishSendDelay(gen: PublicationGeneration, deadlineMs: number | null): void {
    const binding = gen.binding;
    if (!binding) return;
    publicationProcess.sendDelayQueue = (publicationProcess.sendDelayQueue ?? Promise.resolve())
      .then(async () => {
        if (
          deadlineMs !== null &&
          (gen.controller.signal.aborted ||
            gen.sendDelayDeadline !== deadlineMs ||
            deadlineMs <= Date.now())
        )
          return;
        const args = stateCommandArgs(binding, gen.sessionId, [
          "--send-delay",
          JSON.stringify(deadlineMs),
        ]);
        await pi.exec(resolvePiMuxExecutable(), args, { timeout: TMUX_COMMAND_TIMEOUT_MS });
      })
      .catch(() => {});
  }

  function clearSendDelay(gen: PublicationGeneration): void {
    gen.sendDelayDeadline = null;
    publishSendDelay(gen, null);
  }

  function scheduleStatePublication(gen: PublicationGeneration): void {
    announceSessionState(pi, gen);
    if (
      !gen.initializationStarted ||
      gen.pending > 0 ||
      sameSnapshot(gen.lastPublished, stateSnapshot(gen))
    )
      return;
    const sessionId = gen.sessionId;
    gen.pending++;
    enqueuePublication(async () => {
      try {
        let needsRetry = false;
        while (!gen.controller.signal.aborted && gen.binding) {
          if (!(await waitForPriorExecution(gen))) return;
          const snapshot = stateSnapshot(gen);
          if (!needsRetry && sameSnapshot(gen.lastPublished, snapshot)) return;
          const outcome = await publishState(
            gen.run,
            gen.binding,
            sessionId,
            snapshot.state,
            snapshot.title,
            snapshot.settledMessageId,
          );
          if (gen.controller.signal.aborted) return;
          needsRetry = outcome.status !== "published";
          const recovery = await recoveryRetry(gen, needsRetry);
          if (recovery === "aborted") return;
          if (recovery === "retry") continue;
          gen.lastPublished = snapshot;
          if (gen.sendDelayDeadline != null && clearsSendDelay(snapshot.state)) clearSendDelay(gen);
        }
      } finally {
        gen.pending--;
      }
    });
  }

  pi.events.on(SEND_DELAY_STATUS_EVENT, (event) => {
    const gen = generation;
    if (
      !gen ||
      gen.controller.signal.aborted ||
      typeof event !== "object" ||
      event === null ||
      !("sessionId" in event) ||
      event.sessionId !== gen.sessionId ||
      !("deadlineMs" in event)
    )
      return;
    const { deadlineMs } = event;
    if (deadlineMs === null) {
      const outcome = "outcome" in event ? event.outcome : undefined;
      const publishedState = gen.lastPublished?.state;
      if (outcome !== "send" || clearsSendDelay(publishedState)) clearSendDelay(gen);
      return;
    }
    if (
      typeof deadlineMs !== "number" ||
      !Number.isSafeInteger(deadlineMs) ||
      deadlineMs <= Date.now() ||
      deadlineMs > Number.MAX_SAFE_INTEGER - SEND_DELAY_HOLD_MS
    )
      return;
    gen.sendDelayDeadline = deadlineMs + SEND_DELAY_HOLD_MS;
    publishSendDelay(gen, gen.sendDelayDeadline);
  });

  pi.on("session_start", async (_event, ctx) => {
    publicationProcess.controller?.abort();
    if (generation?.sendDelayDeadline != null) publishSendDelay(generation, null);
    generation = undefined;
    if (isSubagentSession(ctx)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    const controller = new AbortController();
    publicationProcess.controller = controller;
    const environment = { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE };
    const runner = makeProcessRunner(pi);
    generation = {
      controller,
      initializationStarted: false,
      isAgentRunActive: false,
      isManualCompactionActive: false,
      isWaitingForApproval: false,
      pending: 0,
      recoveryRetryIntervalMs: INITIAL_RECOVERY_RETRY_INTERVAL_MS,
      sessionId,
      title: ctx.sessionManager.getSessionName() ?? null,
      runRevision: 0,
      settlementsBeforeBinding: [],
      run: runner.run,
      lastFailure: runner.lastFailure,
      environment,
    };
    if (process.env.TMUX) await resolveTmuxPaths(pi);
  });

  pi.on("resources_discover", (_event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen || gen.initializationStarted) return;
    gen.initializationStarted = true;
    const socketPath = resolvedTmuxPaths(pi)?.socketPath;
    if (!socketPath) {
      gen.settlementsBeforeBinding = undefined;
      return;
    }
    enqueuePublication(async () => {
      while (!gen.controller.signal.aborted) {
        if (!(await waitForPriorExecution(gen))) return;
        const detection = await detectManagedPane(gen.run, socketPath, {
          ...gen.environment,
          PI_TMUX_LAUNCH_TOKEN: launchToken(),
        });
        if (gen.controller.signal.aborted) return;
        const recovery = await recoveryRetry(gen, gen.lastFailure() !== undefined);
        if (recovery === "aborted") return;
        if (recovery === "retry") continue;
        if (detection.status === "managed") {
          gen.binding = detection.binding;
          announceSessionState(pi, gen);
          if (gen.sendDelayDeadline != null) publishSendDelay(gen, gen.sendDelayDeadline);
          for (const settlement of gen.settlementsBeforeBinding ?? []) {
            recordSettlement(pi, gen, settlement);
          }
        }
        gen.settlementsBeforeBinding = undefined;
        return;
      }
    });
    scheduleStatePublication(gen);
  });

  pi.on("session_info_changed", (event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen) return;
    gen.title = event.name ?? null;
    scheduleStatePublication(gen);
  });

  pi.on("before_agent_start", (event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen || event.messageType !== "custom") return;
    const optionName = agentMessageOptionName(event.message);
    if (optionName === undefined) return;
    const inbox = followUpInbox(gen.sessionId);
    if (inbox.messages.get(optionName) === "queued") inbox.messages.set(optionName, "current-run");
  });

  pi.on("agent_start", (_event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen) return;
    gen.isAgentRunActive = true;
    scheduleStatePublication(gen);
  });

  function onCompaction(
    event: SessionBeforeCompactEvent | SessionCompactEvent | SessionCompactFailedEvent,
    ctx: ExtensionContext,
  ): void {
    if (event.reason !== "manual") return;
    const gen = currentGeneration(ctx);
    if (!gen) return;
    const active = event.type === "session_before_compact";
    if (gen.isManualCompactionActive === active) return;
    gen.isManualCompactionActive = active;
    scheduleStatePublication(gen);
  }
  pi.on("session_before_compact", onCompaction);
  pi.on("session_compact", onCompaction);
  pi.on("session_compact_failed", onCompaction);

  pi.on("ui_prompt_start", (_event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen) return;
    gen.isWaitingForApproval = true;
    scheduleStatePublication(gen);
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen) return;
    gen.isWaitingForApproval = false;
    scheduleStatePublication(gen);
  });
  pi.on("message_end", ({ message }, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen || message.role !== "custom") return;
    const optionName = agentMessageOptionName(message);
    if (optionName === undefined) return;
    const inbox = followUpInbox(gen.sessionId);
    const tracked = inbox.messages.get(optionName);
    if (tracked === "queued" || tracked === "current-run")
      inbox.messages.set(optionName, "included");
  });
  pi.on("agent_settled", (event, ctx) => {
    const gen = currentGeneration(ctx);
    if (!gen) return;
    settleRunMessages(followUpInbox(gen.sessionId));
    const settlement = { atMs: Date.now(), aborted: event.aborted };
    gen.isAgentRunActive = false;
    if (gen.binding) recordSettlement(pi, gen, settlement);
    else gen.settlementsBeforeBinding?.push(settlement);
    scheduleStatePublication(gen);
  });
  pi.on("session_shutdown", async () => {
    const gen = generation;
    generation = undefined;
    if (!gen) return;
    gen.controller.abort();
    if (gen.sendDelayDeadline != null) publishSendDelay(gen, null);
    enqueuePublication(async () => {
      if (!gen.binding) return;
      if (publicationProcess.execution && !publicationProcess.execution.settled) return;
      await unsetStateOption(gen.run, gen.binding, gen.sessionId);
    });
    await publicationProcess.queue;
  });

  return function onFollowUpProgress(ctx): void {
    const gen = currentGeneration(ctx);
    if (gen) scheduleStatePublication(gen);
  };
}

function announceSessionState(pi: Pick<ExtensionAPI, "events">, gen: PublicationGeneration): void {
  pi.events.emit(SESSION_STATE_EVENT, {
    sessionId: gen.sessionId,
    state: currentPhase(gen),
    managed: gen.binding !== undefined,
  } satisfies SessionStateStatus);
}

function clearsSendDelay(state: SessionState | undefined): boolean {
  return state === "running" || state === "waiting-approval";
}

function currentPhase(gen: PublicationGeneration): SessionState {
  if (gen.isWaitingForApproval) return "waiting-approval";
  if (gen.isManualCompactionActive) return "compacting";
  return gen.isAgentRunActive ? "running" : "waiting-user";
}

function stateSnapshot(gen: PublicationGeneration): StateSnapshot {
  const state = currentPhase(gen);
  return {
    state,
    title: gen.title,
    runRevision: state === "waiting-user" ? gen.runRevision : undefined,
    settledMessageId:
      state === "waiting-user" ? settledMessageId(followUpInbox(gen.sessionId)) : undefined,
  };
}

function sameSnapshot(published: StateSnapshot | undefined, snapshot: StateSnapshot): boolean {
  return (
    published?.state === snapshot.state &&
    published.title === snapshot.title &&
    published.runRevision === snapshot.runRevision &&
    published.settledMessageId === snapshot.settledMessageId
  );
}

function recordSettlement(
  pi: ExtensionAPI,
  generation: PublicationGeneration,
  settlement: SettledRun,
): void {
  const { sessionId } = generation;
  const maxAttempts = 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      pi.appendEntry(LAST_RUN_ENTRY_TYPE, { sessionId, ...settlement });
      generation.runRevision++;
      return;
    } catch {
      continue;
    }
  }
}

async function recoveryRetry(
  gen: PublicationGeneration,
  autoRecovery: boolean,
): Promise<"proceed" | "retry" | "aborted"> {
  if (!autoRecovery) {
    gen.recoveryRetryIntervalMs = INITIAL_RECOVERY_RETRY_INTERVAL_MS;
    return "proceed";
  }
  if (!(await waitForPriorExecution(gen))) return "aborted";
  const retryIntervalMs = gen.recoveryRetryIntervalMs;
  if (process.platform === "win32") {
    gen.recoveryRetryIntervalMs = Math.min(
      retryIntervalMs * 2,
      WINDOWS_MAX_RECOVERY_RETRY_INTERVAL_MS,
    );
  }
  return (await waitToRetry(gen, retryIntervalMs)) ? "retry" : "aborted";
}

async function waitToRetry(gen: PublicationGeneration, milliseconds: number): Promise<boolean> {
  try {
    await delay(milliseconds, undefined, { signal: gen.controller.signal });
    return true;
  } catch (error) {
    if (!gen.controller.signal.aborted) throw error;
    return false;
  }
}

async function waitForPriorExecution(gen: PublicationGeneration): Promise<boolean> {
  const execution = publicationProcess.execution;
  if (execution && !execution.settled) {
    return executionSettledOrAborted(gen, execution.promise);
  }
  return !gen.controller.signal.aborted;
}

function executionSettledOrAborted(
  gen: PublicationGeneration,
  executionSettled: Promise<void>,
): Promise<boolean> {
  const signal = gen.controller.signal;
  if (signal.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    function onAbort(): void {
      resolve(false);
    }
    signal.addEventListener("abort", onAbort, { once: true });
    executionSettled.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(!signal.aborted);
    });
  });
}

function makeProcessRunner(pi: Pick<ExtensionAPI, "exec">): {
  run: CommandRunner;
  lastFailure: () => unknown;
} {
  let failure: unknown;
  async function run(file: string, args: string[]): Promise<ExecResult> {
    const completion = Promise.withResolvers<void>();
    const execution: ExecutionBoundary = { settled: false, promise: completion.promise };
    publicationProcess.execution = execution;
    failure = undefined;
    try {
      const executable = file === "pi-mux" ? resolvePiMuxExecutable() : file;
      const result = await pi.exec(executable, args, { timeout: TMUX_COMMAND_TIMEOUT_MS });
      if (result.killed || ("truncated" in result && result.truncated === true))
        failure = new Error(
          result.killed ? "Process interrupted or timed out" : "Process output truncated",
        );
      return result;
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      execution.settled = true;
      completion.resolve();
    }
  }
  function lastFailure(): unknown {
    return failure;
  }
  return { run, lastFailure };
}

function isSubagentSession(ctx: ExtensionContext): boolean {
  return (
    resolve(ctx.sessionManager.getSessionDir()) ===
    resolve(subagentSessionDir(ctx.sessionManager.getCwd()))
  );
}
