import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Operation } from "./cli-arguments";
import { type Config, prepareDirectory, type TmuxConfig } from "./configuration";
import { windowsClaimLock, withLock } from "./locks";
import {
  hasDrainedStartupInput,
  initializingPanes,
  livePanes,
  managedSessions,
  launchMatchesManagedSession,
  PANE_FORMAT,
  parseLivePaneRows,
} from "./pane-inventory";
import { parseSessionState, WAITING_USER_FORMAT } from "./pane-state";
import { type BusyPi, type RestartReadiness, RestartWaitStatus } from "./restart-wait-status";
import { platform } from "./platform";
import { setRestoringSessions, snapshotSessions, startAndRestore } from "./restoration";
import { readSnapshot, uniqueCandidates, writeSnapshot } from "./restore-state";
import { confirmedMissingSessionIds } from "./saved-sessions";
import {
  errorMessage,
  type ManagedSession,
  type Pane,
  POLL_INTERVAL_MS,
  SESSION_ID_PATTERN,
  STARTUP_TIMEOUT_MS,
} from "./session-model";
import {
  serverLifetime,
  tmux,
  tmuxArguments,
  tmuxQueries,
  verifyServerLifetime,
  windowsManagement,
} from "./mux";
import {
  type WindowsLaunchRights,
  launchBasisStillLive,
  type WindowsManagementBasis,
} from "./windows/windows-launch-rights";
import {
  auditWindowsLifecycle,
  type WindowsLifecycleAudit,
  windowsRestartReadiness,
} from "./windows/windows-lifecycle-audit";
import {
  captureWindowsProcesses,
  stopWindowsPeers,
  waitForWindowsExit,
} from "./windows/windows-lifecycle";
import type { WindowsManagement } from "./windows/windows-management";

const STOP_DEFERRED = "PI_MUX_STOP_CHECKED";
const GLOBAL_RESTART_VETO_FORMAT =
  "#{O/gs:#{?#{==:#{option_name},@pi-mux-restart-veto},#{option_value},}}";
const SESSION_CONVERSATION_ID_FORMAT =
  "#{V/s:#{?#{==:#{environ_name},PI_TMUX_SESSION_ID},#{environ_value},}}";

function paneWaitReason(
  pane: Pane,
  blocked: boolean | undefined,
  encodedState: string | undefined,
): BusyPi | undefined {
  if (blocked) return { id: pane.id, state: "blocked" };
  if (pane.startup === "accepted" && !hasDrainedStartupInput(pane))
    return { id: pane.id, state: "startup" };
  const phase = parseSessionState(encodedState, pane.id);
  if (phase === "waiting-user" && blocked === false) return;
  const publishedBusyPhase =
    phase === "running" || phase === "compacting" || phase === "waiting-approval";
  return { id: pane.id, state: publishedBusyPhase ? phase : "unpublished" };
}

const UNPUBLISHED_PANE_FORMAT =
  "#{pane_dead}\t#{?@pi-tmux-session,1,0}\t#{pane_pid}\t#{!=:#{@pi-mux-pending-restart-blocker},}\t#{@pi-mux-launch}";

function guardedWaitReadiness(output: string, rowPrefix: string): RestartReadiness {
  const busy: BusyPi[] = [];
  const panes: Pane[] = [];
  const managed = new Map<string, { id: string; rows: string[][] }>();
  for (const row of output.trimEnd().split(`\n${rowPrefix}\t`).slice(1)) {
    const [inventory, managedId, attributes, waitingUserMatch, state] = row.split(rowPrefix);
    const [pane] = parseLivePaneRows(inventory!, "list");
    const fields = attributes!.split("\t");
    if (managedId) {
      const session = inventory!.split("\t")[1]!;
      if (!SESSION_ID_PATTERN.test(managedId))
        throw new Error(`Invalid conversation ID in tmux session ${session}`);
      const entry = managed.get(session) ?? { id: managedId, rows: [] };
      entry.rows.push(fields);
      managed.set(session, entry);
    }
    if (!pane) continue;
    panes.push(pane);
    const reason = paneWaitReason(pane, fields[3] === "1", state);
    if (reason) busy.push(reason);
    else if (waitingUserMatch !== "1") busy.push({ id: pane.id, state: "unpublished" });
  }
  const missing = [...managed].filter(
    ([session, { id }]) => !panes.some((pane) => pane.session === session && pane.id === id),
  );
  for (const [, { id, rows }] of missing) busy.push({ id, state: unpublishedWaitState(id, rows) });
  return { busy, total: panes.length + missing.length };
}

function waitingUserStopChain(panes: string[], action: string, wait: string): string {
  let branch = action;
  for (const pane of panes) {
    branch = tmuxArguments([
      "if-shell",
      "-t",
      pane,
      "-F",
      `#{&&:#{==:#{pane_id},${pane}},${WAITING_USER_FORMAT}}`,
      branch,
      wait,
    ]);
  }
  return branch;
}

async function unpublishedManagedState(
  config: TmuxConfig,
  session: ManagedSession,
): Promise<BusyPi["state"]> {
  const listed = await tmux(
    config,
    ["list-panes", "-s", "-t", session.session, "-F", UNPUBLISHED_PANE_FORMAT],
    true,
  );
  if (listed.exitCode !== 0) return "unpublished";
  return unpublishedWaitState(
    session.id,
    listed.stdout
      .trimEnd()
      .split("\n")
      .map((row) => row.split("\t")),
  );
}

function unpublishedWaitState(id: string, rows: string[][]): BusyPi["state"] {
  const live = rows.filter(([dead, published]) => dead === "0" && published === "0");
  const starting = live.filter(
    ([, , pid, , launch]) => launch && launchMatchesManagedSession(launch, { id }, pid),
  );
  if (starting.length === 1) return starting[0]![3] === "1" ? "blocked" : "startup";
  return live.length === 1 && live[0]![3] === "1" ? "blocked" : "unpublished";
}

async function restartReadiness(config: TmuxConfig): Promise<RestartReadiness> {
  const panes = await livePanes(config, "list");
  const managed = await managedSessions(config);
  const missing = managed.filter(
    (session) => !panes.some((pane) => pane.session === session.session && pane.id === session.id),
  );
  const missingPi: BusyPi[] = [];
  for (const session of missing) {
    const state = await unpublishedManagedState(config, session).catch(
      () => "unpublished" as const,
    );
    missingPi.push({ id: session.id, state });
  }
  const total = panes.length + missing.length;
  const states = await tmuxQueries(
    config,
    panes.flatMap((pane) => [
      ["show-options", "-pqv", "-t", pane.pane, "@pi_session_state"],
      ["show-options", "-pqv", "-t", pane.pane, "@pi-mux-pending-restart-blocker"],
    ]),
  ).catch((error) => {
    if (!missing.length) throw error;
    return undefined;
  });
  const busy: BusyPi[] = [];
  for (const [index, pane] of panes.entries()) {
    if (!states) {
      if (pane.startup === "accepted") busy.push({ id: pane.id, state: "startup" });
      continue;
    }
    const result = states[index * 2]!;
    let pending = states[index * 2 + 1]!;
    if (busy.length === 0 && missing.length === 0) {
      if (pending.exitCode !== 0)
        throw new Error(`Cannot inspect pending restart state: ${pane.id}`);
      if (!pending.stdout.trim() && result.exitCode !== 0)
        throw new Error(`Cannot inspect restart state: ${pane.id}`);
    } else if (pending.exitCode !== 0) {
      pending = await tmux(
        config,
        ["show-options", "-pqv", "-t", pane.pane, "@pi-mux-pending-restart-blocker"],
        true,
      ).catch(() => pending);
    }
    const blocked = pending.exitCode === 0 ? Boolean(pending.stdout.trim()) : undefined;
    const reason = paneWaitReason(pane, blocked, result.exitCode === 0 ? result.stdout : undefined);
    if (reason) busy.push(reason);
  }
  return { busy: [...busy, ...missingPi], total };
}

function reportBusyWindowsPanes(
  config: Config,
  audit: WindowsLifecycleAudit,
  rights: WindowsLaunchRights,
  status: RestartWaitStatus,
  kind: ServerOperation["kind"],
): boolean {
  const readiness = windowsRestartReadiness(config, audit);
  if (!readiness.busy.length) return false;
  let live;
  try {
    live = rights.inspectLiveLaunches();
  } catch {
    return status.report(readiness);
  }
  const outside = live.filter(({ basis, token, child }) => {
    if (audit.pids.includes(child.pid)) return false;
    return (
      kind === "restart" ||
      basis.instance === audit.basis.instance ||
      audit.entries.some(({ right }) => right === token)
    );
  });
  return status.report(
    outside.length ? windowsRestartReadiness(config, audit, outside) : readiness,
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

async function windowsServerLifecycle(
  config: Config,
  operation: ServerOperation,
  status: RestartWaitStatus,
): Promise<number> {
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
        operation,
        status,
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
  { kind, force }: ServerOperation,
  status: RestartWaitStatus,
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
    if (!force && reportBusyWindowsPanes(config, audit, rights, status, kind)) return undefined;

    const panes = captureWindowsProcesses(audit.pids);
    const activeLaunches =
      kind === "stop"
        ? await rights.fenceForStop({
            instance: audit.basis.instance,
            paneTokens: new Set(audit.entries.flatMap(({ right }) => (right ? [right] : []))),
            paneProcesses: panes,
          })
        : await rights.fenceForRestart(true);
    if (!force) {
      const outside = activeLaunches.filter(
        ({ child }) =>
          !panes.some(
            ({ pid, creationTime }) => pid === child.pid && creationTime === child.creationTime,
          ),
      );
      if (outside.length && status.report(windowsRestartReadiness(config, audit, outside)))
        return undefined;
      if (panes.length !== new Set(audit.pids).size) {
        status.pause();
        return undefined;
      }
    }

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
        const inventoryChanged =
          windowsStopInventory(final) !== windowsStopInventory(audit) ||
          JSON.stringify(captureWindowsProcesses(final.pids)) !== JSON.stringify(panes);
        if (reportBusyWindowsPanes(config, final, rights, status, kind))
          throw WINDOWS_RESTART_RECHECK;
        if (inventoryChanged) {
          status.pause();
          throw WINDOWS_RESTART_RECHECK;
        }
        saveSnapshot();
        status.done();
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
  const status = new RestartWaitStatus(operation.kind);
  try {
    return platform.windows
      ? await windowsServerLifecycle(config, operation, status)
      : await linuxServerLifecycle(config, operation, status);
  } finally {
    status.done();
  }
}

async function linuxServerLifecycle(
  config: Config,
  operation: ServerOperation,
  status: RestartWaitStatus,
): Promise<number> {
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
      if (!force && status.report(await restartReadiness(config))) return undefined;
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
      if (!force && status.report(await restartReadiness(config))) return undefined;
      const rowPrefix = randomUUID();
      const wait = [
        ["display-message", "-p", STOP_DEFERRED],
        [
          "list-panes",
          "-a",
          "-F",
          `${rowPrefix}\t` +
            [
              PANE_FORMAT,
              SESSION_CONVERSATION_ID_FORMAT,
              UNPUBLISHED_PANE_FORMAT,
              WAITING_USER_FORMAT,
              "#{@pi_session_state}",
            ].join(rowPrefix),
        ],
      ]
        .map(tmuxArguments)
        .join(" ; ");
      const stopScript = [
        tmuxArguments([
          "if-shell",
          "-F",
          `#{==:#{@pi-mux-generation},${original.generation}}`,
          force
            ? tmuxArguments(["kill-server"])
            : [
                tmuxArguments([
                  "if-shell",
                  "-F",
                  `#{==:${GLOBAL_RESTART_VETO_FORMAT},}`,
                  waitingUserStopChain(
                    panes.map((pane) => pane.pane),
                    "kill-server",
                    "set-option -g @pi-mux-restart-veto 1",
                  ),
                ]),
                tmuxArguments(["if-shell", "-F", `#{!=:${GLOBAL_RESTART_VETO_FORMAT},}`, wait]),
              ].join(" ; "),
          tmuxArguments(["display-message", "-p", "PI_MUX_RESTART_SERVER_CHANGED"]),
        ]),
      ].join("\n");
      const stopped = await tmux(config, ["source-file", "-"], false, `${stopScript}\n`);
      if (stopped.stdout.includes(STOP_DEFERRED)) {
        status.report(guardedWaitReadiness(stopped.stdout, rowPrefix));
        return undefined;
      }
      if (stopped.stdout.includes("PI_MUX_RESTART_SERVER_CHANGED"))
        throw new Error(
          operation.kind === "stop"
            ? "Dedicated server changed before stop"
            : "Dedicated server changed before restart stop",
        );
      status.done();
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
      while (targets.some((target) => platform.processIsRunning(target.pid))) {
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
