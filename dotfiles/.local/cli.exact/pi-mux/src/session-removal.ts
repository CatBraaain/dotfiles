import { readFileSync } from "node:fs";
import type { TmuxConfig } from "./configuration";
import {
  initializingPanes,
  isTemporarySession,
  livePanes,
  managedSessions,
} from "./pane-inventory";
import { platform } from "./platform";
import { readSnapshot, writeSnapshot } from "./restore-state";
import { remainingWorktrees } from "./saved-sessions";
import {
  errorMessage,
  type ManagedSession,
  POLL_INTERVAL_MS,
  STARTUP_TIMEOUT_MS,
  type StopTarget,
} from "./session-model";
import { serverIsAbsent, tmux, tmuxArguments } from "./mux";
import { closeWindowsPane } from "./windows/windows-conversations";

export async function closeSession(
  config: TmuxConfig,
  id: string,
  ifTemporary = false,
  force = false,
): Promise<void> {
  try {
    if (!ifTemporary && !force) {
      const remaining = await remainingWorktrees(config, id);
      if (remaining.length > 0)
        throw new Error(`Worktrees remain: ${remaining.join(", ")} (use --force to close anyway)`);
    }
    if (platform.windows) {
      if (await closeWindowsPane(config, id, ifTemporary)) removeRestoreCandidate(config, id);
      return;
    }
    const panes = await livePanes(config, "list");
    const running = panes.filter((pane) => pane.id === id);
    const managed = (await managedSessions(config)).filter((session) => session.id === id);
    if (running.length > 1 || managed.length > 1)
      throw new Error("Multiple pi processes match the conversation ID");
    const initializing = await initializingPanes(config, managed, panes);
    const targets = [...running, ...initializing];
    if (targets.length > 1) throw new Error("Multiple pi processes match the conversation ID");
    if (ifTemporary && !(await isCloseTargetTemporary(config, running[0]?.session, managed, id)))
      return;
    readSnapshot(config);
    await stopAndWait(config, targets, "Timed out waiting for pi to exit", async (stopping) => {
      const current = await livePanes(stopping, "list");
      return current.some((pane) => pane.id === id);
    });
    for (const session of managed) {
      const result = await tmux(
        config,
        ["set-environment", "-u", "-t", session.session, "PI_TMUX_SESSION_ID"],
        true,
      );
      if (
        result.exitCode !== 0 &&
        !serverIsAbsent(config, result.stderr) &&
        !result.stderr.includes("can't find session:") &&
        !result.stderr.includes("no such session:")
      )
        throw new Error(`Cannot clear managed session ${session.session}: ${result.stderr.trim()}`);
    }
    const cleared = await tmux(config, ["set-option", "-gu", `@pi-mux-restoring-${id}`], true);
    if (cleared.exitCode !== 0 && !serverIsAbsent(config, cleared.stderr))
      throw new Error(`Cannot clear restore target: ${cleared.stderr.trim()}`);
    removeRestoreCandidate(config, id);
  } catch (error) {
    throw new Error(`Cannot close session ${id}: ${errorMessage(error)}`);
  }
}

function removeRestoreCandidate(config: TmuxConfig, id: string): void {
  const snapshot = readSnapshot(config);
  if (snapshot?.sessions.some((session) => session.id === id))
    writeSnapshot(config, {
      ...snapshot,
      sessions: snapshot.sessions.filter((session) => session.id !== id),
    });
}

async function isCloseTargetTemporary(
  config: TmuxConfig,
  runningSession: string | undefined,
  managed: ManagedSession[],
  id: string,
): Promise<boolean> {
  if (runningSession && (await isTemporarySession(config, runningSession, id))) return true;
  for (const { session } of managed) if (await isTemporarySession(config, session, id)) return true;
  return false;
}

const SIGTERM_GRACE_MS = 2_000;
const PROC_START_TIME_INDEX = 19;

type TrackedTarget = StopTarget & { started?: string };

async function stopAndWait(
  config: TmuxConfig,
  targets: StopTarget[],
  timeoutMessage: string,
  hasRemainingPanes: (config: TmuxConfig) => Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  function remainingMs() {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(timeoutMessage);
    return remaining;
  }
  const stopping = {
    ...config,
    get timeout() {
      return Math.min(config.timeout ?? STARTUP_TIMEOUT_MS, remainingMs());
    },
  };
  const tracked = targets.map(trackTarget);
  await terminatePanes(stopping, tracked, deadline);
  while (true) {
    const remaining = await hasRemainingPanes(stopping);
    const delay = Math.min(POLL_INTERVAL_MS, remainingMs());
    if (!remaining && !tracked.some(targetIsRunning)) return;
    await Bun.sleep(delay);
  }
}

function trackTarget(target: StopTarget): TrackedTarget {
  if (process.platform !== "linux" || target.pid !== target.panePid) return target;
  return { ...target, started: linuxStartTime(target.pid) };
}

function linuxStartTime(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const started = fields[PROC_START_TIME_INDEX];
    if (!started || !/^\d+$/.test(started))
      throw new Error(`Invalid process identity for pi ${pid}`);
    if (!["Z", "X", "x"].includes(fields[0]!)) return started;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ESRCH") throw error;
  }
}

function targetIsRunning(target: TrackedTarget): boolean {
  if (process.platform !== "linux" || target.pid !== target.panePid)
    return platform.processIsAlive(target.pid);
  return target.started !== undefined && linuxStartTime(target.pid) === target.started;
}

async function terminatePanes(
  config: TmuxConfig,
  targets: TrackedTarget[],
  deadline: number,
): Promise<void> {
  if (platform.windows) {
    for (const pane of targets) await terminatePane(pane);
    return;
  }
  const results = await Promise.allSettled(targets.map(terminatePane));
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }

  async function terminatePane(pane: TrackedTarget): Promise<void> {
    if (Date.now() >= deadline) return;
    if (pane.pid !== pane.panePid) {
      sendSigterm(pane.pid);
      return;
    }
    if (platform.windows) return killMatchingPane(config, pane);
    if (!(await paneMatches(config, pane)) || Date.now() >= deadline) return;
    if (!sendSigterm(pane.pid)) return;

    const graceDeadline = Math.min(deadline, Date.now() + SIGTERM_GRACE_MS);
    while (targetIsRunning(pane)) {
      const remaining = graceDeadline - Date.now();
      if (remaining <= 0) {
        if (Date.now() < deadline) await killMatchingPane(config, pane);
        return;
      }
      await Bun.sleep(Math.min(POLL_INTERVAL_MS, remaining));
    }
  }
}

function sendSigterm(pid: number): boolean {
  try {
    return process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function paneMatches(config: TmuxConfig, pane: TrackedTarget): Promise<boolean> {
  const result = await tmux(
    config,
    ["display-message", "-p", "-t", pane.pane, "#{pane_pid}"],
    true,
  );
  if (result.exitCode !== 0) {
    handleStopFailure(config, pane, result.stderr);
    return false;
  }
  const pid = result.stdout.trim();
  if (!targetIsRunning(pane)) return false;
  if (!/^[1-9]\d*$/.test(pid))
    throw new Error(`Cannot stop pi in pane ${pane.pane}: missing or invalid pane PID`);
  return pid === String(pane.panePid);
}

async function killMatchingPane(config: TmuxConfig, pane: TrackedTarget): Promise<void> {
  const result = await tmux(
    config,
    [
      "if-shell",
      "-F",
      "-t",
      pane.pane,
      `#{==:#{pane_pid},${pane.panePid}}`,
      tmuxArguments(["kill-pane", "-t", pane.pane]),
    ],
    true,
  );
  if (result.exitCode !== 0) handleStopFailure(config, pane, result.stderr);
}

function handleStopFailure(config: TmuxConfig, pane: TrackedTarget, stderr: string): void {
  const detail = stderr.trim();
  const absent =
    serverIsAbsent(config, stderr) ||
    detail === `can't find pane: ${pane.pane}` ||
    detail === `no such pane: ${pane.pane}` ||
    detail === "no current target" ||
    detail === "no sessions";
  if ((platform.windows || absent) && !targetIsRunning(pane)) return;
  throw new Error(`Cannot stop pi in pane ${pane.pane}: ${detail || "tmux command failed"}`);
}

export async function unregisterWorkspace(config: TmuxConfig, cwd: string): Promise<void> {
  readSnapshot(config);
  const panes = await livePanes(config, "list");
  const targets = [
    ...panes.filter((pane) => pane.cwd === cwd),
    ...(await initializingPanes(
      config,
      (await managedSessions(config)).filter((session) => session.cwd === cwd),
      panes,
    )),
  ];
  await stopAndWait(config, targets, `Timed out stopping workspace: ${cwd}`, async (stopping) => {
    const current = await livePanes(stopping, "list");
    const initializing = await initializingPanes(
      stopping,
      (await managedSessions(stopping, "unregister-exit")).filter((session) => session.cwd === cwd),
      current,
      "unregister-exit",
    );
    return current.some((pane) => pane.cwd === cwd) || initializing.length > 0;
  });
  const snapshot = readSnapshot(config);
  if (snapshot) {
    for (const candidate of snapshot.sessions.filter((session) => session.cwd === cwd)) {
      const result = await tmux(
        config,
        ["set-option", "-gu", `@pi-mux-restoring-${candidate.id}`],
        true,
      );
      if (result.exitCode !== 0 && !serverIsAbsent(config, result.stderr))
        throw new Error(`Cannot clear restore target ${candidate.id}: ${result.stderr.trim()}`);
    }
    writeSnapshot(config, {
      ...snapshot,
      cwds: snapshot.cwds.filter((registered) => registered !== cwd),
      sessions: snapshot.sessions.filter((session) => session.cwd !== cwd),
    });
  }
}
