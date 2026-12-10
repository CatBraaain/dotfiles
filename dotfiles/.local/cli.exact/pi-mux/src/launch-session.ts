import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import type { DispatchTicketOperation } from "./cli-arguments";
import {
  cliInvocation,
  type Config,
  executable,
  GENERATED_ENV_KEYS,
  PARENT_ENV_KEYS,
  prepareDirectory,
  type TmuxConfig,
} from "./configuration";
import { dispatchInstanceId, linuxDispatchServerIncarnation } from "./dispatch-instance";
import {
  dispatchSessionNameExists,
  ensureLinuxDispatchServer,
  readLinuxDispatchSessions,
} from "./dispatch-lifecycle";
import { InitialRequestFiles } from "./initial-request-files";
import { LockBusyError, windowsClaimLock, withLock } from "./locks";
import {
  findFirstInput,
  hasSession,
  initializingPanes,
  livePanes,
  managedSessions,
  matchesLaunch,
  PANE_FORMAT,
  sessionName,
  waitForSession,
} from "./pane-inventory";
import { platform } from "./platform";
import { registerWorkspaces } from "./restore-state";
import { findExactSaved, findSaved } from "./saved-sessions";
import {
  type Candidate,
  errorMessage,
  type ManagedSession,
  type Pane,
  type Session,
} from "./session-model";
import {
  createNamedSession,
  DuplicateSessionError,
  excludedGlobalEnvironment,
  serverLifetime,
  type ServerLifetime,
  serverOption,
  tmux,
  verifyServerLifetime,
  windowsManagement,
} from "./mux";
import { findWindowsWarmPane } from "./windows/windows-conversations";
import {
  auditWindowsDispatchInventory,
  inspectWindowsBeforeOpen,
  inspectWindowsRunningSession,
  startWindowsLaunch,
} from "./windows/windows-launch";
import { windowsNpmPiCommand } from "./windows/windows-pi-command";
import {
  conversationLaunchKey,
  ticketLaunchKey,
  type WindowsManagementBasis,
} from "./windows/windows-launch-rights";

export type SessionTarget = Pick<Pane, "session" | "name">;

export async function createNew(
  config: Config,
  request: string | undefined,
  {
    windowsBasis,
    onCreated,
    max,
    groupId,
  }: {
    groupId?: string;
    windowsBasis?: WindowsManagementBasis;
    onCreated?: (target: SessionTarget) => void;
    max?: true;
  },
): Promise<Pane> {
  const cwd = process.cwd();
  if (request === undefined && windowsBasis) {
    const existing = await findWindowsWarmPane(config, cwd, windowsBasis);
    if (existing) return existing;
  } else if (request === undefined && !platform.windows) {
    const candidates = (await livePanes(config, "list")).filter(
      (pane) => pane.warm && pane.cwd === cwd && pane.startup === "ready" && !existsSync(pane.file),
    );
    const managed = candidates.length > 0 ? await managedSessions(config) : [];
    for (const pane of candidates) {
      if (
        !managed.some(
          (session) =>
            session.session === pane.session && session.id === pane.id && session.cwd === cwd,
        )
      )
        continue;
      const launch = await tmux(config, [
        "show-options",
        "-pqv",
        "-t",
        pane.pane,
        "@pi-mux-launch",
      ]);
      const metadata = JSON.parse(Buffer.from(pane.metadata, "base64").toString("utf8"));
      if (matchesLaunch(launch.stdout, pane.id, pane.panePid, metadata.token)) return pane;
    }
  }
  const id = randomUUID();
  const name = sessionName(id);
  const handoff =
    request !== undefined && process.platform === "linux"
      ? { files: InitialRequestFiles.open(config, true), token: randomUUID() }
      : undefined;
  try {
    const created = await createSession(
      config,
      {
        id,
        cwd,
        ...(request === undefined ? { warm: true } : { request }),
        groupId,
        ...(max ? { max: true } : {}),
        handoff,
        onCreated,
      },
      name,
      windowsBasis,
    );
    return await waitForSession(
      config,
      created ?? name,
      id,
      request === undefined ? "ready" : "accepted",
      cwd,
    );
  } finally {
    handoff?.files.cancel(handoff.token);
  }
}

type SavedSessionResolution = {
  windowsBasis?: WindowsManagementBasis;
  running?: Pane;
  managed?: ManagedSession;
  saved?: Session;
  recovery?: Candidate;
};

export async function resolveSaved(
  config: TmuxConfig,
  id: string,
  restoreCwd?: string,
  expected?: WindowsManagementBasis,
): Promise<SavedSessionResolution> {
  const inspection = await (
    platform.windows
      ? inspectWindowsBeforeOpen(
          config,
          id,
          expected,
          restoreCwd === undefined ? "open" : "restore",
        )
      : inspectRunningSession(config, id, restoreCwd === undefined ? "normal" : "restore").then(
          (result) => ({ ...result, basis: undefined }),
        )
  ).catch((error: unknown) => {
    if (restoreCwd === undefined) throw error;
    return { error };
  });
  const saved = await findSaved(config, id, restoreCwd === undefined ? "open" : "restore");
  if (restoreCwd !== undefined) {
    if (!saved) return {};
    if (saved.cwd !== restoreCwd)
      throw new Error(`Saved working directory differs from snapshot: ${saved.cwd}`);
  }
  if ("error" in inspection) throw inspection.error;

  const { running, managed } = inspection;
  const recovery = !saved && !running && !managed ? findFirstInput(config, id) : undefined;
  if (!running && !managed) {
    const candidate = saved ?? recovery;
    if (!candidate) throw new Error(`Session not found (use the complete ID): ${id}`);
    if (!existsSync(candidate.cwd) || !statSync(candidate.cwd).isDirectory())
      throw new Error(`Session working directory does not exist: ${candidate.cwd}`);
  }
  return {
    running,
    managed,
    saved,
    recovery,
    windowsBasis: inspection.basis,
  };
}

type SessionInspection = { state: "present" } | { state: "absent"; file: string | null };

type DispatchTicketLaunch =
  | { state: "present" | "collision" }
  | { state: "launched"; instanceId: string };

async function withSessionAudit<T>(
  config: TmuxConfig,
  inspect: (lifetime: ServerLifetime) => Promise<T>,
  mode: "existing" | "dispatch-open" = "existing",
): Promise<T> {
  if (mode === "dispatch-open") prepareDirectory(config.stateDirectory);
  else platform.assertDirectorySafety(lstatSync(config.stateDirectory), config.stateDirectory);
  return await withLock(
    config,
    async () => {
      const existing = await serverLifetime(config);
      const lifetime =
        mode === "dispatch-open" ? await ensureLinuxDispatchServer(config, existing) : existing;
      if (!lifetime) throw new Error("The dedicated tmux server is not running");
      if (!lifetime.generation)
        throw new Error("Dedicated server has not been initialized by pi-mux");
      return await inspect(lifetime);
    },
    "try",
  );
}

export async function inspectSession(config: TmuxConfig, id: string): Promise<SessionInspection> {
  try {
    if (platform.windows)
      return await withLock(
        config,
        async () => {
          const { running, managed, starting, restoring, basis } =
            await inspectWindowsRunningSession(config, id);
          const present = running || managed || starting || restoring;
          const saved = present ? undefined : await findSaved(config, id);
          await windowsManagement(config).assertLive(basis!);
          return present ? { state: "present" } : { state: "absent", file: saved?.file ?? null };
        },
        "try",
      );
    return await withSessionAudit<SessionInspection>(config, async (lifetime) => {
      const wasPresent = await auditSessionPresence(config, id);
      const saved = wasPresent ? undefined : await findSaved(config, id);
      const isPresent = wasPresent || (await auditSessionPresence(config, id));
      await verifyServerLifetime(config, lifetime, "inspect");
      return isPresent ? { state: "present" } : { state: "absent", file: saved?.file ?? null };
    });
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    throw new Error(`Cannot inspect session ${id}: ${errorMessage(error)}`);
  }
}

export async function launchDispatchedTicket(
  config: TmuxConfig,
  operation: DispatchTicketOperation,
): Promise<DispatchTicketLaunch> {
  if (!platform.windows && process.platform !== "linux")
    throw new Error("Ticket dispatch launch requires Linux or Windows");
  const { ownerId } = operation;
  if (operation.socket !== config.socket)
    throw new Error("Ticket dispatch socket does not match pi-mux");
  const cwd = realpathSync(operation.cwd);
  if (!statSync(cwd).isDirectory()) throw new Error(`Workspace is not a directory: ${cwd}`);
  if (platform.windows)
    return await withLock(
      config,
      async () => {
        const ticketKey = ticketLaunchKey(operation.project, operation.ticketId);
        const keys =
          ownerId === undefined ? [ticketKey] : [conversationLaunchKey(ownerId), ticketKey];
        const management = windowsManagement(config);
        const rights = management.createLaunchRights(windowsClaimLock(management));
        await rights.discardUnclaimed(keys);

        let basis: WindowsManagementBasis;
        let names: string[];
        if (ownerId === undefined) {
          const inventory = await auditWindowsDispatchInventory(config);
          if (
            inventory.sessions.some(
              ({ project, ticketId }) => ticketLaunchKey(project, ticketId) === ticketKey,
            )
          )
            return { state: "present" };
          ({ basis, names } = inventory);
        } else {
          const owner = await inspectWindowsRunningSession(config, ownerId);
          if (owner.running || owner.managed || owner.starting || owner.restoring)
            return { state: "present" };
          basis = owner.basis!;
          const audit = await management.audit(PANE_FORMAT);
          names = audit.panes.map(({ peer }) => peer.name);
        }
        if (names.includes(operation.sessionName)) {
          await management.assertLive(basis);
          return { state: "collision" };
        }
        const piCommand = windowsNpmPiCommand();
        prepareDirectory(config.stateDirectory);
        registerWorkspaces(config, [cwd]);
        try {
          const { instanceId } = await startWindowsLaunch(config, {
            keys,
            basis,
            name: operation.sessionName,
            cwd,
            ownerId,
            environment: { ...config.env, ...dispatchTicketEnvironment(config, operation) },
            command: [...piCommand, "--", operation.prompt],
          });
          return { state: "launched", instanceId };
        } catch (error) {
          if (!(error instanceof DuplicateSessionError)) throw error;
          await management.assertLive(basis);
          return { state: "collision" };
        }
      },
      "try",
    );
  return await withSessionAudit<DispatchTicketLaunch>(
    config,
    async (lifetime) => {
      const isPresent =
        ownerId === undefined
          ? (await readLinuxDispatchSessions(config, "launch")).some(
              ({ project, ticketId }) =>
                project === operation.project && ticketId === operation.ticketId,
            )
          : await auditSessionPresence(config, ownerId);
      const name = operation.sessionName;
      const occupied = !isPresent && (await dispatchSessionNameExists(config, name));
      await verifyServerLifetime(config, lifetime, "ticket dispatch launch");
      if (isPresent) return { state: "present" };
      if (occupied) return { state: "collision" };
      const args = dispatchTicketSessionArgs(config, operation, cwd);
      registerWorkspaces(config, [cwd]);
      try {
        const result = await createNamedSession(config, name, args, lifetime);
        const [, sessionId, generation, pid] =
          /^(\$\d+) (([1-9]\d*):\d+)$/.exec(result.stdout.trimEnd()) ?? [];
        if (!sessionId || !generation || pid !== String(lifetime.pid))
          throw new Error("Cannot identify the created ticket tmux session");
        const incarnation = linuxDispatchServerIncarnation(pid);
        await verifyServerLifetime(config, lifetime, "ticket dispatch launch");
        return {
          state: "launched",
          instanceId: dispatchInstanceId("linux", generation, incarnation, sessionId),
        };
      } catch (error) {
        if (!(error instanceof DuplicateSessionError)) throw error;
        await verifyServerLifetime(config, lifetime, "ticket dispatch launch");
        return { state: "collision" };
      }
    },
    ownerId === undefined ? "dispatch-open" : "existing",
  );
}

function dispatchTicketEnvironment(
  config: TmuxConfig,
  { project, ticketId }: DispatchTicketOperation,
): Record<string, string> {
  const desired: Record<string, string> = {
    PI_CODING_AGENT_DIR: config.agentDir,
    PI_TMUX_SOCKET: config.socket,
    TICKET_DISPATCH_ROLE: "pi",
    TICKET_DISPATCH_PROJECT: project,
    TICKET_DISPATCH_ID: ticketId,
  };
  const keys = ["HOME", "PATH", "PI_CODING_AGENT_SESSION_DIR"];
  if (platform.windows) keys.push("USERPROFILE", "PSMUX_DATA_DIR", "PSMUX_NO_WARM");
  for (const key of keys) {
    const value = config.env[key];
    if (value !== undefined) desired[key] = value;
  }
  return desired;
}

function dispatchTicketSessionArgs(
  config: TmuxConfig,
  operation: DispatchTicketOperation,
  cwd: string,
): string[] {
  const { sessionName, prompt } = operation;
  const desired = dispatchTicketEnvironment(config, operation);
  const unset = [...PARENT_ENV_KEYS].filter(
    (key) => !GENERATED_ENV_KEYS.has(key) && !Object.hasOwn(desired, key),
  );
  if (config.env.PI_CODING_AGENT_SESSION_DIR === undefined)
    unset.push("PI_CODING_AGENT_SESSION_DIR");
  const environment = Object.entries(desired).flatMap(([key, value]) => ["-e", `${key}=${value}`]);
  const command = platform.paneCommand([executable("pi"), "--", prompt], unset);
  return [
    "-d",
    "-P",
    "-F",
    "#{session_id} #{pid}:#{start_time}",
    "-s",
    sessionName,
    "-c",
    cwd.replaceAll("#", "##"),
    ...environment,
    "--",
    `exec ${command}`,
  ];
}

async function auditSessionPresence(config: TmuxConfig, id: string): Promise<boolean> {
  const marker = await serverOption(config, `@pi-mux-restoring-${id}`);
  if (marker !== "" && marker !== "1") throw new Error("Invalid in-memory restore state");
  const { running, managed } = await inspectRunningSession(config, id, "audit");
  return running !== undefined || managed !== undefined || marker === "1";
}

async function inspectRunningSession(
  config: TmuxConfig,
  id: string,
  mode: "normal" | "audit" | "restore" = "normal",
) {
  const isAudit = mode === "audit";
  const allManaged = await managedSessions(config, mode);
  const managed = allManaged.filter((session) => session.id === id);
  if (managed.length > 1) throw new Error(`Multiple pi processes are running for session ${id}`);
  const running = (await livePanes(config, "list", isAudit ? allManaged : undefined)).filter(
    (pane) => pane.id === id,
  );
  const [active] = running;
  const [target] = managed;
  if (running.length > 1 || (isAudit && active && target && active.session !== target.session))
    throw new Error(`Multiple pi processes are running for session ${id}`);
  if (isAudit && target && !active) {
    const initializing = await initializingPanes(config, [target], []);
    if (initializing.length !== 1)
      throw new Error(`Cannot identify a single starting pi for managed session ${id}`);
  }
  return { running: active, managed: target };
}

export async function openExactSession(config: Config, id: string, file: string): Promise<Pane> {
  if (platform.windows)
    return await withLock(
      config,
      async () => {
        const key = conversationLaunchKey(id);
        const management = windowsManagement(config);
        await management.createLaunchRights(windowsClaimLock(management)).discardUnclaimed([key]);
        const { running, managed, starting, restoring, basis } = await inspectWindowsRunningSession(
          config,
          id,
        );
        if (restoring)
          throw new Error(`Cannot confirm the exact file of a restoring session: ${id}`);
        const saved = await findExactSaved(config, id, file);
        if ((managed || starting) && !running)
          throw new Error(`Cannot confirm the exact file of a starting session: ${id}`);
        const pane = running ?? (await startExactSession(config, saved, basis));
        if (pane.file !== saved.file || pane.cwd !== saved.cwd || pane.startup !== "ready")
          throw new Error(`Running session does not match the expected file and cwd: ${id}`);
        await management.assertLive(basis!);
        return pane;
      },
      "try",
    );
  return await withSessionAudit(config, async (lifetime) => {
    if ((await serverOption(config, "@pi-mux-restored")) !== lifetime.generation)
      throw new Error("Dedicated server has not completed startup restore");
    if (await serverOption(config, `@pi-mux-restoring-${id}`))
      throw new Error(`Cannot confirm the exact file of a restoring session: ${id}`);
    const { running, managed } = await inspectRunningSession(config, id, "audit");
    const saved = await findExactSaved(config, id, file);
    if (managed && !running)
      throw new Error(`Cannot confirm the exact file of a starting session: ${id}`);
    await verifyServerLifetime(config, lifetime, "exact session reopen");
    const pane = running ?? (await startExactSession(config, saved));
    if (pane.file !== saved.file || pane.cwd !== saved.cwd || pane.startup !== "ready")
      throw new Error(`Running session does not match the expected file and cwd: ${id}`);
    await verifyServerLifetime(config, lifetime, "exact session reopen");
    return pane;
  });
}

async function startExactSession(
  config: Config,
  saved: Session,
  basis?: WindowsManagementBasis,
): Promise<Pane> {
  const target = await createSession(config, saved, sessionName(saved.id), basis);
  if (!target) throw new Error(`Cannot confirm the exact file of a competing session: ${saved.id}`);
  const pane = await waitForSession(config, target, saved.id, "ready", saved.cwd);
  if (pane.session !== target)
    throw new Error(`Cannot confirm the session created for the expected file: ${saved.id}`);
  return pane;
}

export async function openSaved(
  config: Config,
  id: string,
  mode: "normal" | "temporary" = "normal",
  expected?: WindowsManagementBasis,
): Promise<Pane> {
  if (platform.windows) {
    const management = windowsManagement(config);
    await management
      .createLaunchRights(windowsClaimLock(management))
      .discardUnclaimed([conversationLaunchKey(id)]);
  }
  const resolution = await resolveSaved(config, id, undefined, expected);
  return await openResolvedSession(config, id, resolution, mode);
}

export async function openResolvedSession(
  config: Config,
  id: string,
  resolution: SavedSessionResolution,
  mode: "normal" | "temporary" = "normal",
  restoringBasis?: WindowsManagementBasis,
): Promise<Pane> {
  const prepared = await prepareResolvedSession(config, id, resolution, mode, restoringBasis);
  if ("pane" in prepared) return prepared.pane;
  return await prepared.waitForReady();
}

type PreparedSession = { pane: Pane } | { waitForReady: () => Promise<Pane> };

export async function prepareResolvedSession(
  config: Config,
  id: string,
  { running, managed, saved, recovery, windowsBasis: resolutionBasis }: SavedSessionResolution,
  mode: "normal" | "temporary",
  restoringBasis?: WindowsManagementBasis,
): Promise<PreparedSession> {
  const basis = restoringBasis ?? resolutionBasis;
  if (basis) await windowsManagement(config).assertLive(basis);
  if (running) return { pane: running };
  if (managed) {
    return {
      waitForReady: () => waitForSession(config, managed.session, id),
    };
  }
  const candidate = saved ?? recovery;
  if (!candidate) throw new Error(`Session not found (use the complete ID): ${id}`);
  const name = sessionName(id);
  const created = await createSession(
    config,
    { id, cwd: candidate.cwd, file: saved?.file, temporary: mode === "temporary" },
    name,
    basis,
    restoringBasis === undefined,
  );
  return {
    waitForReady: () => waitForSession(config, created ?? name, id, "ready", candidate.cwd),
  };
}

async function createSession(
  config: Config,
  session: {
    groupId?: string;
    id: string;
    cwd: string;
    file?: string;
    request?: string;
    temporary?: boolean;
    warm?: boolean;
    max?: true;
    handoff?: { files: InitialRequestFiles; token: string };
    onCreated?: (target: SessionTarget) => void;
  },
  name: string,
  windowsBasis?: WindowsManagementBasis,
  requireRestored = true,
): Promise<string | undefined> {
  const startupCommand =
    session.request === undefined ? `pi-mux-startup-${randomUUID()}` : undefined;
  const launchToken = session.handoff?.token ?? randomUUID();
  const desired = {
    ...config.env,
    PI_TMUX_SESSION_ID: session.id,
    PI_TMUX_SOCKET: config.socket,
    PI_TMUX_LAUNCH_TOKEN: launchToken,
    ...(session.temporary ? { PI_TMUX_TEMPORARY: session.id } : {}),
    ...(startupCommand === undefined
      ? { PI_TMUX_STARTUP_MODE: "create" }
      : { PI_TMUX_STARTUP_COMMAND: startupCommand }),
    ...(session.warm ? { PI_TMUX_STARTUP_MODE: "warm" } : {}),
    ...(session.groupId === undefined ? {} : { PI_AGENT_GROUP_ID: session.groupId }),
  };
  const selection = session.file ? ["--session", session.file] : ["--session-id", session.id];
  const command = [
    ...config.piCommand(),
    ...selection,
    "-e",
    config.extension,
    ...(session.max ? ["--max"] : []),
    ...(session.request === undefined
      ? ["--", `/${startupCommand}`]
      : ["--agent", "main", "--", session.request]),
  ];
  if (platform.windows) {
    const management = windowsManagement(config);
    const basis = windowsBasis ?? (await management.audit(PANE_FORMAT, { requireRestored })).basis;
    const peerName = `${name}-${launchToken.slice(0, 12)}`;
    const { session: target } = await startWindowsLaunch(config, {
      keys: [conversationLaunchKey(session.id)],
      basis,
      name: peerName,
      cwd: session.cwd,
      environment: desired,
      command,
      requireRestored,
      allowDirectPane: session.warm,
      ...(session.request === undefined ? {} : { initialRequest: { id: session.id, launchToken } }),
    });
    session.onCreated?.({ session: target, name: peerName });
    return target;
  }
  const removed = await excludedGlobalEnvironment(config, desired);
  const handoff = session.handoff;
  if (handoff) {
    const lifetime = await serverLifetime({ ...config, noStart: true });
    if (!lifetime?.generation)
      throw new Error("Dedicated server has not been initialized by pi-mux");
    handoff.files.publish(launchToken, {
      socket: config.socket,
      session: name,
      generation: lifetime.generation,
      serverPid: lifetime.pid,
      id: session.id,
      launchToken,
      cwd: session.cwd,
      command,
    });
  }
  const launch = platform.newSessionLaunch(
    handoff ? [...cliInvocation(), "claim-initial-request", launchToken] : command,
    desired,
    removed,
  );
  const paneIdentityFormat = "#{session_id}\t#{pane_id}\t#{pane_pid}";
  const result = await tmux(
    config,
    [
      "new-session",
      "-d",
      "-P",
      "-F",
      paneIdentityFormat,
      "-s",
      name,
      "-n",
      "pi",
      "-c",
      session.cwd,
      "-x",
      String(process.stdout.columns || 80),
      "-y",
      String(process.stdout.rows || 24),
      ...launch.environmentArgs,
      "--",
      ...(handoff
        ? [`exec ${launch.paneCommand}`]
        : session.request === undefined
          ? platform.tmuxPaneCommand(launch.paneCommand)
          : [launch.paneCommand]),
    ],
    true,
  );
  if (result.exitCode === 0) {
    const [target, pane, pid] = result.stdout.trim().split("\t");
    if (
      !target ||
      !/^\$[0-9]+$/.test(target) ||
      !pane ||
      !/^%[0-9]+$/.test(pane) ||
      !pid ||
      !/^[1-9]\d*$/.test(pid)
    )
      throw new Error("Cannot identify the created tmux session and pane");
    if (launch.transportKey)
      await tmux(config, ["set-environment", "-u", "-t", target, launch.transportKey]);
    if (handoff) {
      const paneState = await tmux(config, [
        "display-message",
        "-p",
        "-t",
        pane,
        `${paneIdentityFormat}\t#{pane_dead}`,
      ]);
      const expectedPaneState = `${target}\t${pane}\t${pid}\t0`;
      if (paneState.stdout.trimEnd() !== expectedPaneState)
        throw new Error(`Cannot confirm live tmux pane for launch: ${session.id}`);
    } else if (!platform.processIsAlive(Number(pid))) {
      throw new Error(`pi exited before launch was recorded: ${session.id}`);
    }
    await tmux(config, [
      "set-option",
      "-p",
      "-t",
      pane,
      "@pi-mux-launch",
      JSON.stringify({
        id: session.id,
        pid: Number(pid),
        token: launchToken,
        ...(session.request === undefined ? {} : { request: true }),
      }),
    ]);
    session.onCreated?.({ session: target, name });
    return target;
  }
  if (await hasSession(config, name)) return undefined;
  throw new Error(`Cannot start pi session: ${result.stderr.trim()}`);
}
