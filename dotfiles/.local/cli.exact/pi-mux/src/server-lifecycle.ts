import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Operation } from "./cli-arguments";
import { type Config, prepareDirectory, type TmuxConfig } from "./configuration";
import { windowsClaimLock, withLock } from "./locks";
import { initializingPanes, livePanes, managedSessions } from "./pane-inventory";
import { parseSessionState } from "./pane-state";
import { platform } from "./platform";
import { setRestoringSessions, snapshotSessions, startAndRestore } from "./restoration";
import { readSnapshot, uniqueCandidates, writeSnapshot } from "./restore-state";
import { confirmedMissingSessionIds } from "./saved-sessions";
import { errorMessage, type Pane, POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS } from "./session-model";
import {
  serverLifetime,
  tmux,
  tmuxArguments,
  tmuxQueries,
  verifyServerLifetime,
  windowsManagement,
} from "./mux";
import {
  conversationLaunchKey,
  launchBasisStillLive,
  type WindowsManagementBasis,
} from "./windows/windows-launch-rights";
import {
  auditWindowsLifecycle,
  type WindowsLifecycleAudit,
  windowsPaneIsWaiting,
} from "./windows/windows-lifecycle-audit";
import {
  captureWindowsProcesses,
  stopWindowsPeers,
  waitForWindowsExit,
} from "./windows/windows-lifecycle";
import type { WindowsManagement } from "./windows/windows-management";

function waitingUserStopChain(panes: string[], action: string, waitMarker: string): string {
  const wait = tmuxArguments(["display-message", "-p", waitMarker]);
  let branch = action;
  for (const pane of panes) {
    branch = tmuxArguments([
      "if-shell",
      "-t",
      pane,
      "-F",
      `#{&&:#{==:#{pane_id},${pane}},#{m:*"state":"waiting-user"*,#{@pi_session_state}}}`,
      branch,
      wait,
    ]);
  }
  return branch;
}

async function restartIsWaiting(config: TmuxConfig): Promise<boolean> {
  const panes = await livePanes(config, "list");
  const managed = await managedSessions(config);
  for (const session of managed)
    if (!panes.some((pane) => pane.session === session.session && pane.id === session.id))
      return false;
  const states = await tmuxQueries(
    config,
    panes.flatMap((pane) => [
      ["show-options", "-pqv", "-t", pane.pane, "@pi_session_state"],
      ["show-options", "-pqv", "-t", pane.pane, "@pi-mux-pending-restart-blocker"],
    ]),
  );
  return panes.every((pane, index) => {
    const result = states[index * 2]!;
    const pending = states[index * 2 + 1]!;
    if (pending.exitCode !== 0) throw new Error(`Cannot inspect pending restart state: ${pane.id}`);
    if (pending.stdout.trim()) return false;
    if (result.exitCode !== 0) throw new Error(`Cannot inspect restart state: ${pane.id}`);
    const state = parseSessionState(result.stdout.trimEnd(), pane.id);
    return pane.startup !== "accepted" && state === "waiting-user";
  });
}

function windowsRestartIsWaiting(config: TmuxConfig, audit: WindowsLifecycleAudit): boolean {
  return audit.entries.every((entry) =>
    entry.pi
      ? windowsPaneIsWaiting(config, entry)
      : !entry.unresolved && !entry.launch && !entry.right,
  );
}

function windowsStopInventory(audit: WindowsLifecycleAudit): string {
  const identities = audit.entries.map(({ peer, paneId, panePid, pi, launch, right }) =>
    JSON.stringify([peer.identity, paneId, panePid, pi?.id, pi?.pid, pi?.metadata, launch, right]),
  );
  return JSON.stringify([audit.basis.witnesses, identities.sort(), audit.managed]);
}

const WINDOWS_RESTART_RECHECK = Symbol("Windows restart needs a new readiness check");

type ServerOperation = Extract<Operation, { kind: "stop" | "restart" }>;

async function windowsServerLifecycle(config: Config, operation: ServerOperation): Promise<number> {
  const management = windowsManagement(config);
  const original = await withLock(config, () => management.currentBasis());
  while (true) {
    const result = await withLock(config, async () => {
      if (!original && operation.kind === "stop") {
        if (await management.currentBasis())
          throw new Error("Dedicated psmux generation changed during stop");
        return 0;
      }
      const stoppedPanes = await tryStopWindowsServer(
        config,
        management,
        original,
        operation.force,
      );
      if (!stoppedPanes) return undefined;
      if (operation.kind === "stop") {
        await stopMachineServers(config);
        if (original) await pruneStoppedEmptySessions(config, original.instance, stoppedPanes);
        return 0;
      }
      prepareDirectory(config.directory);
      if (!original)
        return (await startAndRestore(config, true, undefined, "fresh")).failures > 0 ? 2 : 0;
      return await restoreAfterMachineServerStop(config, () =>
        startAndRestore(config, true, undefined, "fresh"),
      );
    });
    if (result !== undefined) return result;
    await Bun.sleep(POLL_INTERVAL_MS);
  }
}

async function tryStopWindowsServer(
  config: Config,
  management: WindowsManagement,
  original: WindowsManagementBasis | undefined,
  force: boolean,
): Promise<Pane[] | undefined> {
  const previous = readSnapshot(config);
  const rights = management.createLaunchRights(windowsClaimLock(management));
  let stoppedPanes: Pane[] = [];
  if (original) {
    const audit = await auditWindowsLifecycle(management);
    if (!launchBasisStillLive(original, audit.basis))
      throw new Error("Dedicated psmux generation changed during restart");
    if (previous?.generation && previous.generation !== original.instance)
      throw new Error("Snapshot belongs to another psmux generation");
    if (!force && !windowsRestartIsWaiting(config, audit)) return undefined;

    const panes = captureWindowsProcesses(audit.pids);
    const activeLaunches = await rights.fenceForRestart(true);
    const hasUnmatchedLaunch = activeLaunches.some(({ child, token, basis, completed, keys }) => {
      if (
        panes.some(
          ({ pid, creationTime }) => pid === child.pid && creationTime === child.creationTime,
        )
      )
        return false;
      if (!completed || basis.instance !== audit.basis.instance) return true;
      const matchingPanes = audit.entries.filter((entry) => entry.right === token);
      const pi = matchingPanes[0]?.pi;
      return matchingPanes.length !== 1 || !pi || !keys.includes(conversationLaunchKey(pi.id));
    });
    if (!force && (panes.length !== new Set(audit.pids).size || hasUnmatchedLaunch))
      return undefined;

    await management.assertLive(audit.basis);
    const excluded = new Set(
      audit.managed.filter(({ temporary }) => temporary).map(({ id }) => id.toLowerCase()),
    );
    const restoring = new Set(audit.startup.restoring);
    const candidates = uniqueCandidates([
      ...(previous?.sessions ?? []).filter(
        ({ id }) => restoring.has(id.toLowerCase()) && !excluded.has(id.toLowerCase()),
      ),
      ...audit.managed.filter(({ temporary }) => !temporary).map(({ id, cwd }) => ({ id, cwd })),
    ]);
    function saveSnapshot() {
      writeSnapshot(config, {
        version: 1,
        generation: audit.basis.instance,
        cwds: previous?.cwds ?? [],
        sessions: candidates,
      });
    }
    try {
      const peers = await stopWindowsPeers(management.scope, audit, undefined, async () => {
        if (force) {
          const current = await management.currentBasis();
          if (
            current?.instance !== audit.basis.instance ||
            JSON.stringify(current.witnesses) !== JSON.stringify(audit.basis.witnesses)
          )
            throw new Error("Dedicated psmux peers changed before restart stop");
          await management.prepareStartup(
            audit.basis,
            candidates.map(({ id }) => id),
            windowsClaimLock(management),
            saveSnapshot,
          );
          return;
        }
        const final = await auditWindowsLifecycle(management);
        if (!launchBasisStillLive(audit.basis, final.basis))
          throw new Error("Dedicated psmux generation changed before restart stop");
        if (
          windowsStopInventory(final) !== windowsStopInventory(audit) ||
          JSON.stringify(captureWindowsProcesses(final.pids)) !== JSON.stringify(panes) ||
          !windowsRestartIsWaiting(config, final)
        )
          throw WINDOWS_RESTART_RECHECK;
        saveSnapshot();
      });
      await waitForWindowsExit([...panes, ...activeLaunches.map(({ child }) => child), ...peers], {
        timeoutMs: STARTUP_TIMEOUT_MS,
        pollMs: POLL_INTERVAL_MS,
      });
    } catch (error) {
      if (error === WINDOWS_RESTART_RECHECK) return undefined;
      throw error;
    }
    stoppedPanes = audit.entries.flatMap(({ pi, observedId }) =>
      pi && pi.id === observedId ? [pi] : [],
    );
  } else {
    if (await management.currentBasis())
      throw new Error("Dedicated psmux generation changed during restart");
    await rights.fenceForRestart(false);
  }
  if (await management.currentBasis())
    throw new Error("Dedicated psmux did not remain stopped during restart");
  return stoppedPanes;
}

async function pruneStoppedEmptySessions(config: TmuxConfig, generation: string, panes: Pane[]) {
  const ready = new Map(
    panes.filter((pane) => pane.startup === "ready").map((pane) => [pane.id, pane]),
  );
  if (ready.size === 0) return;
  const snapshot = readSnapshot(config);
  if (!snapshot || snapshot.generation !== generation) return;
  const stoppedCandidates = snapshot.sessions.flatMap(({ id, cwd }) => {
    const pane = ready.get(id);
    return pane?.cwd === cwd ? [pane] : [];
  });
  const missing = await confirmedMissingSessionIds(config, stoppedCandidates).catch(
    () => new Set<string>(),
  );
  if (missing.size === 0) return;
  const sessions = snapshot.sessions.filter(({ id }) => !missing.has(id));
  writeSnapshot(config, { ...snapshot, sessions });
}

async function stopMachineServers(config: Config): Promise<void> {
  const piServers = join(
    homedir(),
    ".agents",
    "cli",
    platform.windows ? "pi-servers.exe" : "pi-servers",
  );
  if (!existsSync(piServers)) return;
  const child = Bun.spawn([piServers, "stop"], {
    env: config.env,
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) throw new Error(`pi-servers stop failed with exit code ${exitCode}`);
}

async function restoreAfterMachineServerStop(
  config: Config,
  restore: () => Promise<{ failures: number }>,
): Promise<number> {
  let machineServersStopped = true;
  try {
    await stopMachineServers(config);
  } catch (error) {
    machineServersStopped = false;
    console.error(`pi-mux: ${errorMessage(error)}`);
  }
  if ((await restore()).failures > 0) return 2;
  return machineServersStopped ? 0 : 1;
}

export async function serverLifecycle(config: Config, operation: ServerOperation): Promise<number> {
  if (platform.windows) return await windowsServerLifecycle(config, operation);
  const original = await withLock(config, () => serverLifetime(config));
  const { force } = operation;
  while (true) {
    const result = await withLock(config, async () => {
      if (!original) {
        if (await serverLifetime(config))
          throw new Error(`Dedicated server changed during ${operation.kind}`);
        if (operation.kind === "stop") return 0;
        prepareDirectory(config.directory);
        return (await startAndRestore(config, true)).failures > 0 ? 2 : 0;
      }
      await verifyServerLifetime(config, original, operation.kind);
      readSnapshot(config);
      if (!force && !(await restartIsWaiting(config))) return undefined;
      const panes = await livePanes(config, "list");
      const initializing = await initializingPanes(config, await managedSessions(config), panes);
      uniqueCandidates(panes);
      if (new Set(panes.map((pane) => pane.id)).size !== panes.length)
        throw new Error("Multiple pi processes match a restart conversation ID");
      if (!original.generation)
        throw new Error("Dedicated server has not been initialized by pi-mux");
      await tmux(config, ["set-option", "-g", "@pi-mux-restart-veto", ""]);
      await snapshotSessions(config, original.generation, "repair");
      const saved = readSnapshot(config);
      if (!saved || saved.generation !== original.generation)
        throw new Error("Cannot confirm restart snapshot");
      await setRestoringSessions(config, saved.sessions);
      await verifyServerLifetime(config, original, operation.kind);
      if (!force && !(await restartIsWaiting(config))) return undefined;
      const stopScript = [
        tmuxArguments([
          "if-shell",
          "-F",
          `#{==:#{@pi-mux-generation},${original.generation}}`,
          force
            ? tmuxArguments(["kill-server"])
            : tmuxArguments([
                "if-shell",
                "-F",
                "#{==:#{@pi-mux-restart-veto},}",
                waitingUserStopChain(
                  panes.map((pane) => pane.pane),
                  "kill-server",
                  "PI_MUX_STOP_CHECKED",
                ),
                tmuxArguments(["display-message", "-p", "PI_MUX_STOP_CHECKED"]),
              ]),
          tmuxArguments(["display-message", "-p", "PI_MUX_RESTART_SERVER_CHANGED"]),
        ]),
      ].join("\n");
      const stopped = await tmux(config, ["source-file", "-"], false, `${stopScript}\n`);
      if (stopped.stdout.includes("PI_MUX_RESTART_SERVER_CHANGED"))
        throw new Error(
          operation.kind === "stop"
            ? "Dedicated server changed before stop"
            : "Dedicated server changed before restart stop",
        );
      if (stopped.stdout.includes("PI_MUX_STOP_CHECKED")) return undefined;
      const targets = [...panes, ...initializing].map((pane) => ({ pid: pane.pid }));
      for (const target of targets) {
        if (!platform.processIsAlive(target.pid)) continue;
        try {
          process.kill(target.pid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      const deadline = Date.now() + STARTUP_TIMEOUT_MS;
      while (targets.some((target) => platform.processIsAlive(target.pid))) {
        if (Date.now() >= deadline)
          throw new Error(`Timed out waiting for pi to exit during ${operation.kind}`);
        await Bun.sleep(POLL_INTERVAL_MS);
      }
      if (await serverLifetime(config))
        throw new Error(`Dedicated server did not remain stopped during ${operation.kind}`);
      if (operation.kind === "stop") {
        await stopMachineServers(config);
        await pruneStoppedEmptySessions(config, original.generation, panes);
        return 0;
      }
      prepareDirectory(config.directory);
      return await restoreAfterMachineServerStop(config, () => startAndRestore(config, true));
    });
    if (result !== undefined) return result;
    await Bun.sleep(POLL_INTERVAL_MS);
  }
}
