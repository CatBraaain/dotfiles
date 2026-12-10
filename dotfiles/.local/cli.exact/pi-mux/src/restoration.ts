import { randomUUID } from "node:crypto";
import { cliInvocation, type Config, type TmuxConfig } from "./configuration";
import { prepareResolvedSession, resolveSaved } from "./launch-session";
import { windowsClaimLock } from "./locks";
import {
  launchRecordToken,
  managedSessions,
  matchesLaunch,
  PANE_FORMAT,
  parseLivePaneRows,
} from "./pane-inventory";
import { platform } from "./platform";
import { readSnapshot, type RestoreState, uniqueCandidates, writeSnapshot } from "./restore-state";
import {
  type Candidate,
  errorMessage,
  type Pane,
  POLL_INTERVAL_MS,
  STARTUP_TIMEOUT_MS,
} from "./session-model";
import {
  type ServerLifetime,
  initializeLinuxServer,
  serverOption,
  tmux,
  tmuxQueries,
  verifyServerLifetime,
  windowsManagement,
} from "./mux";
import { launchBasisStillLive, type WindowsManagementBasis } from "./windows/windows-launch-rights";
import { configureWindowsPeer, WINDOWS_BOOTSTRAP_PROOF } from "./windows/windows-lifecycle";

export type WindowsBootstrap = "start" | "fresh" | WindowsManagementBasis;

export const RELOAD_MANAGED_OPTION = "@pi-mux-reload-managed";
export const RELOAD_MANAGED_FLAG = "@pi-mux-has-reload-managed-panes";

type ReloadSnapshot = { lifetime: ServerLifetime; target: Candidate & { temporary: boolean } };

const MAX_RESTORE_READY_WAITS = 2;

type RestoreWaitResult = { candidate: Candidate } & ({ pane: Pane } | { error: unknown });

export type RestorePlanEntry =
  | { id: string; cwd: string; action: "keep"; state: "running" | "starting" }
  | { id: string; cwd: string; action: "start"; file: string }
  | { id: string; cwd: string; action: "remove"; reason: string }
  | { id: string; cwd: string; action: "fail"; reason: string };

function confirmStartupReady(pane: Pane): void {
  if (pane.startup !== "ready")
    throw new Error("Running pi has not confirmed initialization completion");
}

export async function planRestore(config: TmuxConfig): Promise<RestorePlanEntry[]> {
  const previous = readSnapshot(config);
  const temporaryIds = new Set(
    (await managedSessions(config)).filter(({ temporary }) => temporary).map(({ id }) => id),
  );
  const entries: RestorePlanEntry[] = [];
  for (const { id, cwd } of uniqueCandidates(previous?.sessions ?? [])) {
    const entry = { id, cwd };
    if (temporaryIds.has(id)) {
      entries.push({ ...entry, action: "remove", reason: "temporary session" });
      continue;
    }
    try {
      const { running, managed, saved } = await resolveSaved(config, id, cwd);
      if (!saved)
        entries.push({ ...entry, action: "remove", reason: "saved conversation not found" });
      else if (running) {
        confirmStartupReady(running);
        entries.push({ ...entry, action: "keep", state: "running" });
      } else if (managed) entries.push({ ...entry, action: "keep", state: "starting" });
      else entries.push({ ...entry, action: "start", file: saved.file });
    } catch (error) {
      entries.push({ ...entry, action: "fail", reason: errorMessage(error) });
    }
  }
  return entries;
}

export function restorePlanJson(entries: RestorePlanEntry[]) {
  return entries.map((entry) =>
    entry.action === "keep" ? { id: entry.id, cwd: entry.cwd, action: entry.action } : entry,
  );
}

export async function bootstrapServer(
  config: Config,
  mode: WindowsBootstrap | "existing" = "start",
): Promise<{ generation: string; basis?: WindowsManagementBasis }> {
  if (platform.windows) {
    const hookCommand = platform.hookCommand([...cliInvocation(), "snapshot"], {
      PI_CODING_AGENT_DIR: config.agentDir,
      PI_TMUX_SOCKET: config.socket,
    });
    const management = windowsManagement(config);
    const existing = typeof mode === "object" ? mode : await management.currentBasis();
    let proof: string | undefined;
    if (existing) {
      if (mode === "fresh")
        throw new Error("A different psmux generation appeared before fresh bootstrap");
    } else if (mode !== "existing") {
      proof = randomUUID();
      await tmux({ ...config, env: { ...config.env, [WINDOWS_BOOTSTRAP_PROOF]: proof } }, [
        "start-server",
      ]);
      const deadline = Date.now() + STARTUP_TIMEOUT_MS;
      while (!(await management.currentBasis()) && Date.now() < deadline) {
        await Bun.sleep(POLL_INTERVAL_MS);
      }
    }
    const audit = await management.audit("#{pane_id}", { requireRestored: false });
    if (existing && !launchBasisStillLive(existing, audit.basis))
      throw new Error("The dedicated psmux management generation changed during startup");
    await configureWindowsPeer(management.scope, audit, {
      configFile: config.tmuxConfig,
      hookCommand,
      proof,
    });
    await management.assertLive(audit.basis);
    return { generation: audit.basis.instance, basis: audit.basis };
  }
  if (mode !== "existing") await tmux(config, ["start-server"]);
  return await initializeLinuxServer(config);
}

export async function startAndRestore(
  config: Config,
  restoreRequested: boolean,
  temporaryTarget?: string,
  bootstrap: WindowsBootstrap = "start",
): Promise<{ failures: number; basis?: WindowsManagementBasis }> {
  const { generation, basis } = await bootstrapServer(config, bootstrap);
  const management = basis ? windowsManagement(config) : undefined;
  if (management && basis) {
    await management.assertLive(basis);
    if (!restoreRequested && management.startupState(basis)?.restored)
      return { failures: 0, basis };
    const restoring = (readSnapshot(config)?.sessions ?? [])
      .filter(({ id }) => id !== temporaryTarget)
      .map(({ id }) => id);
    await management.prepareStartup(basis, restoring, windowsClaimLock(management));
  }
  const restored = platform.windows ? "" : await serverOption(config, "@pi-mux-restored");
  if (!restoreRequested && restored === generation) return { failures: 0 };
  let failures = 0;
  try {
    failures = await restoreSessions(config, generation, temporaryTarget, basis);
  } catch (error) {
    console.error(`pi-mux: restore failed: ${errorMessage(error)}`);
    failures++;
  }
  if (management && basis) {
    await management.markRestored(basis, windowsClaimLock(management));
    await management.assertLive(basis);
  } else await tmux(config, ["set-option", "-g", "@pi-mux-restored", generation]);
  return { failures, basis };
}

async function restoreSessions(
  config: Config,
  generation: string,
  temporaryTarget?: string,
  windowsBasis?: WindowsManagementBasis,
): Promise<number> {
  const management = windowsBasis ? windowsManagement(config) : undefined;
  const previous = readSnapshot(config);
  const temporaryIds = new Set(
    (await managedSessions(config)).filter((entry) => entry.temporary).map((entry) => entry.id),
  );
  if (management && windowsBasis) await management.assertLive(windowsBasis);
  if (temporaryTarget) temporaryIds.add(temporaryTarget);
  const candidates = uniqueCandidates(previous?.sessions ?? []).filter(
    (entry) => !temporaryIds.has(entry.id),
  );
  let state: RestoreState = {
    ...previous,
    version: 1,
    generation,
    cwds: previous?.cwds ?? [],
    sessions: candidates,
  };
  await setRestoringSessions(config, candidates);
  writeSnapshot(config, state);
  let failures = 0;
  const readinessWaits = new Map<Candidate, Promise<RestoreWaitResult>>();
  for (const candidate of candidates) {
    if (readinessWaits.size >= MAX_RESTORE_READY_WAITS) await finishNextWait();
    try {
      const resolution = await resolveSaved(config, candidate.id, candidate.cwd, windowsBasis);
      if (!resolution.saved) {
        await finishCandidate(candidate);
        continue;
      }
      const prepared = await prepareResolvedSession(
        config,
        candidate.id,
        resolution,
        "normal",
        windowsBasis,
      );
      if ("pane" in prepared) {
        await finishCandidate(candidate, prepared.pane);
        continue;
      }
      readinessWaits.set(
        candidate,
        prepared.waitForReady().then(
          (pane) => ({ candidate, pane }),
          (error: unknown) => ({ candidate, error }),
        ),
      );
    } catch (error) {
      reportFailure(candidate, error);
    }
  }
  while (readinessWaits.size > 0) await finishNextWait();
  await snapshotSessions(config, generation);
  return failures;

  async function finishNextWait(): Promise<void> {
    const finished = await Promise.race(readinessWaits.values());
    readinessWaits.delete(finished.candidate);
    if ("error" in finished) {
      reportFailure(finished.candidate, finished.error);
      return;
    }
    try {
      await finishCandidate(finished.candidate, finished.pane);
    } catch (error) {
      reportFailure(finished.candidate, error);
    }
  }

  async function finishCandidate(candidate: Candidate, pane?: Pane): Promise<void> {
    if (pane) confirmStartupReady(pane);
    if (!pane) {
      console.error(`pi-mux: restore ${candidate.id}: saved conversation not found; removed`);
      state = { ...state, sessions: state.sessions.filter((entry) => entry.id !== candidate.id) };
    }
    if (management && windowsBasis) await management.assertLive(windowsBasis);
    writeSnapshot(config, state);
    if (management && windowsBasis) {
      await management.clearRestoring(windowsBasis, candidate.id, windowsClaimLock(management));
    } else await tmux(config, ["set-option", "-gu", `@pi-mux-restoring-${candidate.id}`]);
  }

  function reportFailure(candidate: Candidate, error: unknown): void {
    failures++;
    console.error(`pi-mux: restore ${candidate.id}: ${errorMessage(error)}`);
  }
}

export async function snapshotSessions(
  config: TmuxConfig,
  expectedGeneration?: string,
  mode: "existing" | "repair" = "existing",
): Promise<void> {
  await saveSnapshot(config, expectedGeneration, mode);
}

export async function snapshotReloadTarget(
  config: TmuxConfig,
  lifetime: ServerLifetime,
  target: ReloadSnapshot["target"],
): Promise<boolean> {
  await verifyServerLifetime(config, lifetime, "reload");
  return await saveSnapshot(config, lifetime.generation, "repair", { lifetime, target });
}

async function saveSnapshot(
  config: TmuxConfig,
  expectedGeneration: string | undefined,
  mode: "existing" | "repair",
  reload?: ReloadSnapshot,
): Promise<boolean> {
  const management = platform.windows ? windowsManagement(config) : undefined;
  const basis = await management?.currentBasis();
  const generation = management
    ? basis?.instance
    : await serverOption(config, "@pi-mux-generation");
  if (!generation) throw new Error("Dedicated server has not been initialized by pi-mux");
  if (expectedGeneration !== undefined && generation !== expectedGeneration) {
    if (reload) throw new Error("Dedicated server changed during reload snapshot");
    return false;
  }
  const previous = readSnapshot(config);
  if (previous && previous.generation !== "" && previous.generation !== generation) {
    if (mode === "repair") throw new Error("Snapshot belongs to another server generation");
    return false;
  }
  if (!previous && mode === "existing") return false;
  const managed = await managedSessions(config);
  const temporaryIds = new Set(managed.filter(({ temporary }) => temporary).map(({ id }) => id));
  if (reload?.target.temporary) temporaryIds.add(reload.target.id);
  const previouslyEligible = (previous?.sessions ?? []).filter(({ id }) => !temporaryIds.has(id));
  const restoringIds =
    management && basis && previouslyEligible.length > 0
      ? new Set(management.startupState(basis)?.restoring)
      : undefined;
  const markerState = restoringIds
    ? {
        restoring: previouslyEligible.filter(({ id }) => restoringIds.has(id.toLowerCase())),
        hasEnrolledPanes: false,
      }
    : await readTmuxRestoreMarkers(config, previouslyEligible);
  const enrolled = markerState.hasEnrolledPanes ? await readReloadManagedCandidates(config) : [];
  for (const { id, temporary } of enrolled) if (temporary) temporaryIds.add(id);
  const restoring = markerState.restoring.filter(({ id }) => !temporaryIds.has(id));
  const observed = [...managed, ...enrolled];
  const active = observed.filter(({ temporary }) => !temporary).map(({ id, cwd }) => ({ id, cwd }));
  const previousCandidates = previous?.sessions ?? [];
  if (reload) {
    const { id, cwd, temporary } = reload.target;
    const contradictsTarget = observed.some(
      (entry) => entry.id === id && (entry.cwd !== cwd || entry.temporary !== temporary),
    );
    if (
      contradictsTarget ||
      previousCandidates.some((entry) => entry.id === id && entry.cwd !== cwd)
    )
      return false;
    if (!temporary) active.push({ id, cwd });
  }
  const eligible = [...restoring, ...active];
  const sessions = reload
    ? preserveAmbiguousCandidates(eligible, previousCandidates, observed)
    : uniqueCandidates(eligible);
  if (reload) await verifyServerLifetime(config, reload.lifetime, "reload snapshot");
  else if ((await serverOption(config, "@pi-mux-generation")) !== generation)
    throw new Error("Dedicated server changed during snapshot");
  writeSnapshot(config, {
    ...previous,
    version: 1,
    generation,
    cwds: previous?.cwds ?? [],
    sessions,
  });
  return true;
}

function preserveAmbiguousCandidates(
  active: Candidate[],
  previous: Candidate[],
  observed: (Candidate & { temporary: boolean })[],
): Candidate[] {
  const candidates = new Map<string, Candidate>();
  const previousById = new Map(previous.map((entry) => [entry.id, entry]));
  const conflicting = new Set<string>();
  const observedById = new Map<string, (typeof observed)[number]>();
  for (const entry of observed) {
    const known = observedById.get(entry.id);
    if (known && (known.cwd !== entry.cwd || known.temporary !== entry.temporary))
      conflicting.add(entry.id);
    observedById.set(entry.id, entry);
  }
  for (const candidate of active) {
    const known = candidates.get(candidate.id) ?? previousById.get(candidate.id);
    if (known && known.cwd !== candidate.cwd) conflicting.add(candidate.id);
    candidates.set(candidate.id, candidate);
  }
  for (const id of conflicting) {
    const prior = previousById.get(id);
    if (prior) candidates.set(id, prior);
    else candidates.delete(id);
  }
  return [...candidates.values()];
}

async function readReloadManagedCandidates(
  config: TmuxConfig,
): Promise<(Candidate & { temporary: boolean })[]> {
  const format = `${PANE_FORMAT}\t#{${RELOAD_MANAGED_OPTION}}\t#{@pi-mux-launch}\t#{PI_TMUX_TEMPORARY}`;
  const result = await tmux(config, ["list-panes", "-a", "-F", format], true);
  if (result.exitCode !== 0) {
    if (/^(no sessions|no current target)$/.test(result.stderr.trim())) return [];
    throw new Error(`Cannot inspect reload restore candidates: ${result.stderr.trim()}`);
  }
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const fields = line.split("\t");
      const [id, launch, temporary] = fields.slice(8);
      if (!id || !launch || !fields[3] || fields[5] !== "0") return [];
      const [pane] = parseLivePaneRows(fields.slice(0, 8).join("\t"), "list");
      if (!pane || pane.id !== id || pane.pid !== pane.panePid) return [];
      const token = JSON.parse(Buffer.from(pane.metadata, "base64").toString("utf8")).token;
      if (launchRecordToken(launch) !== token || !matchesLaunch(launch, id, pane.panePid, token))
        return [];
      return [{ id, cwd: pane.cwd, temporary: temporary === id }];
    });
}

async function readTmuxRestoreMarkers(config: TmuxConfig, candidates: Candidate[]) {
  const commands = candidates.map(({ id }) => ["show-options", "-gqv", `@pi-mux-restoring-${id}`]);
  if (!platform.windows) commands.push(["show-options", "-gqv", RELOAD_MANAGED_FLAG]);
  const markers = (await tmuxQueries(config, commands)).map((result) => {
    if (result.exitCode !== 0) throw new Error(`tmux show-options failed: ${result.stderr.trim()}`);
    const marker = result.stdout.trim();
    if (marker && marker !== "1") throw new Error("Invalid in-memory restore state");
    return marker === "1";
  });
  return {
    restoring: candidates.filter((_, index) => markers[index]),
    hasEnrolledPanes: !platform.windows && markers[candidates.length] === true,
  };
}

export async function setRestoringSessions(config: Config, candidates: Candidate[]): Promise<void> {
  if (platform.windows) return;
  for (const { id } of candidates)
    await tmux(config, ["set-option", "-g", `@pi-mux-restoring-${id}`, "1"]);
}
