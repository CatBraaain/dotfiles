import { statSync } from "node:fs";
import type { ScheduledAgentRun } from "./scheduled-agents";
import type { Config } from "./configuration";
import { readSessionLastRun } from "./history-summary";
import { findMux } from "./mux-client";
import type { StartedSession } from "./launch-session";
import { startDetachedSession } from "./session-start";

type ScheduledSession = StartedSession & { generation: string };

const OBSERVATION_INTERVAL_MS = 1_000;

type InitialRequestOutcome =
  | "settled"
  | "input drained"
  | "aborted"
  | "entity ended"
  | "unfinished"
  | "stopped";

export async function runScheduledAgent(
  config: Config,
  job: ScheduledAgentRun,
  signal: AbortSignal,
  canLaunch: () => boolean = () => true,
): Promise<void> {
  if (signal.aborted || !canLaunch()) return;
  const launchedAtMs = Date.now();
  const target = await launchScheduledSession(config, job, signal, canLaunch);
  if (target === undefined || signal.aborted) return;
  await holdExecutionFrame(config, target, launchedAtMs, signal);
}

async function launchScheduledSession(
  config: Config,
  job: ScheduledAgentRun,
  signal: AbortSignal,
  canLaunch: () => boolean,
): Promise<ScheduledSession | undefined> {
  if (!hasWorkspaceDirectory(job.cwd))
    throw new Error("The scheduled agent workspace is missing, inaccessible, or not a directory");
  try {
    return await startDetachedSession(config, {
      cwd: job.cwd,
      request: job.prompt,
      signal,
      canLaunch,
    });
  } catch {
    throw new Error("Cannot start the scheduled agent session");
  }
}

function hasWorkspaceDirectory(cwd: string): boolean {
  try {
    return statSync(cwd).isDirectory();
  } catch {
    return false;
  }
}

async function holdExecutionFrame(
  config: Config,
  target: ScheduledSession,
  launchedAtMs: number,
  signal: AbortSignal,
): Promise<void> {
  const outcome = await waitForInitialRequestOutcome(config, target, launchedAtMs, signal);
  switch (outcome) {
    case "settled":
    case "input drained":
    case "stopped":
      return;
    case "aborted":
      throw new Error("The scheduled agent initial request was interrupted");
    case "entity ended":
      throw new Error("The scheduled agent session ended before the initial request settled");
  }
}

async function waitForInitialRequestOutcome(
  config: Config,
  target: ScheduledSession,
  launchedAtMs: number,
  signal: AbortSignal,
): Promise<InitialRequestOutcome> {
  while (!signal.aborted) {
    let outcome: InitialRequestOutcome;
    try {
      outcome = await observeInitialRequest(config, target, launchedAtMs);
    } catch {
      outcome = "unfinished";
    }
    if (signal.aborted) return "stopped";
    if (outcome !== "unfinished") return outcome;
    await sleepUnlessAborted(OBSERVATION_INTERVAL_MS, signal);
  }
  return "stopped";
}

async function observeInitialRequest(
  config: Config,
  target: ScheduledSession,
  launchedAtMs: number,
): Promise<InitialRequestOutcome> {
  using client = await findMux(config.socket);
  const current =
    client?.generation === target.generation
      ? (await client.call({ op: "inventory" })).sessions.find(
          (s) => s.id === target.id && s.token === target.token,
        )
      : undefined;
  const lastRun = readSessionLastRun(target.metadata.file, target.id);
  if (lastRun !== undefined && lastRun.atMs >= launchedAtMs) {
    return lastRun.aborted ? "aborted" : "settled";
  }
  if (!current) return "entity ended";
  if (current.metadata?.reloadReadiness === "drained" && current.state === "waiting-user")
    return "input drained";
  return "unfinished";
}

function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
    if (signal.aborted) finish();

    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
  });
}
