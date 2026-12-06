import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import type { DispatchWorkerOperation } from "./cli-arguments";
import { prepareDirectory, type TmuxConfig } from "./configuration";
import { dispatchInstanceId, linuxDispatchServerIncarnation } from "./dispatch-instance";
import { canonicalSocketPath } from "./locks";
import {
  createNamedSession,
  initializeLinuxServer,
  type ServerLifetime,
  serverIsAbsent,
  serverLifetime,
  tmux,
  verifyServerLifetime,
  windowsManagement,
} from "./mux";
import { platform } from "./platform";
import { POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS, UUID } from "./session-model";
import { auditWindowsDispatchInventory } from "./windows/windows-launch";
import { stopWindowsPeerSession, waitForWindowsExit } from "./windows/windows-lifecycle";
import { windowsManagementScope } from "./windows/windows-management";

const ROLE_ENV = "TICKET_DISPATCH_ROLE";
const PROJECT_ENV = "TICKET_DISPATCH_PROJECT";
const ID_ENV = "TICKET_DISPATCH_ID";
const TOKEN_ENV = "TICKET_DISPATCH_WORKER_TOKEN";
const SETTINGS_ENV = "TICKET_DISPATCH_SETTINGS";
const DISPATCHER_NAME = /^ticket_dispatch_(?:all|[a-f0-9]+)$/;
const SESSION_ROW = /^(\$\d+)\t(\d*)\t(.+)$/;
const SERVER_IDENTITY = /^\d+:\d+$/;
const SESSION_GONE_TIMEOUT_MS = 8_000;
const SESSION_GONE_POLL_MS = 25;
const WINDOWS_WORKER_ENVIRONMENT = [
  "HOME",
  "USERPROFILE",
  "PATH",
  "PSMUX_DATA_DIR",
  "TICKET_TEST_TMUX_SOCKET",
  "TICKET_TEST_TICK_MS",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
] as const;
const TOKEN_REQUIRED_FOR_OWNERSHIP = platform.windows;

type DispatchSession = {
  name: string;
  project: string;
  ticketId: string;
  created: number;
  instanceId: string;
};
export type DispatchWorker = { name: string; live: boolean; settings: string | null };
export type DispatchInventory = { generation: string; sessions: DispatchSession[] };
export type CreateDispatchWorker = Extract<
  DispatchWorkerOperation,
  { kind: "inspect-create-dispatch-worker" }
>;

type SessionRef = { id: string; name: string };
type SessionRow = SessionRef & { created: number };
type LinuxDispatchServer = {
  generation: string;
  incarnation: string;
  managementGeneration: string;
};
type Dispatcher = { id: string; name: string; token: string; live: boolean };
type SessionEnvironment =
  | { state: "set"; value: string }
  | { state: "unset" }
  | { state: "failed"; detail: string };

class SessionUnavailable extends Error {}

export function resolveDispatchTarget(config: TmuxConfig) {
  const { socket } = config;
  if (platform.windows) {
    const { registryDirectory, namespace } = windowsManagementScope(config);
    const lockKey = Buffer.from(namespace.toLowerCase()).toString("hex");
    return { socket, lockRoot: registryDirectory, lockKey };
  }
  const lockKey = createHash("sha256").update(canonicalSocketPath(socket)).digest("hex");
  return { socket, lockRoot: null, lockKey };
}

export async function readDispatchInventory(config: TmuxConfig): Promise<DispatchInventory> {
  if (platform.windows) {
    const { sessions, basis } = await auditWindowsDispatchInventory(config);
    return { generation: basis.instance, sessions };
  }
  const server = await readLinuxDispatchServer(config);
  if (!server) return { generation: "", sessions: [] };
  const { generation, incarnation, managementGeneration } = server;
  const sessions = (await readLinuxDispatchSessions(config, "inventory")).map(({ id, ...row }) => ({
    ...row,
    instanceId: dispatchInstanceId("linux", generation, incarnation, id),
  }));
  const current = await readLinuxDispatchServer(config);
  if (
    current?.generation !== generation ||
    current.incarnation !== incarnation ||
    current.managementGeneration !== managementGeneration
  )
    throw new Error("Dedicated tmux server changed during dispatch inventory");
  return { generation, sessions };
}

export async function readLinuxDispatchSessions(
  config: TmuxConfig,
  purpose: "inventory" | "launch",
) {
  async function field(row: SessionRow, key: string) {
    const result = await readSessionEnvironment(config, row, key);
    if (result.state === "set") {
      if (purpose === "inventory" && key !== ROLE_ENV && result.value === "")
        throw new Error(`Cannot audit empty ${key} in ${row.name}`);
      return result.value;
    }
    if (result.state === "unset") return undefined;
    if (purpose === "inventory" && !serverIsAbsent(config, result.detail)) {
      const remaining = await listSessionRows(config, "running");
      if (!remaining.some((entry) => entry.id === row.id)) return undefined;
    }
    throw new Error(`Cannot audit ${key} in ${row.name}: ${result.detail}`);
  }
  const sessions: (SessionRow & { project: string; ticketId: string })[] = [];
  for (const row of await listSessionRows(config, "running")) {
    if ((await field(row, ROLE_ENV)) !== "pi") continue;
    const project = await field(row, PROJECT_ENV);
    if (purpose === "launch" && !project) continue;
    const ticketId = await field(row, ID_ENV);
    if (project && ticketId) sessions.push({ ...row, project, ticketId });
  }
  return sessions;
}

export async function readDispatchStatus(config: TmuxConfig): Promise<DispatchWorker[]> {
  const workers: DispatchWorker[] = [];
  for (const dispatcher of await discoverDispatchers(config)) {
    if (!dispatcher.live) {
      workers.push({ name: dispatcher.name, live: false, settings: null });
      continue;
    }
    const settings = await readWorkerSettings(config, dispatcher);
    if (settings !== undefined) workers.push({ name: dispatcher.name, live: true, settings });
  }
  return workers;
}

export async function stopDispatchWorkers(config: TmuxConfig): Promise<string[]> {
  const dispatchers = await discoverDispatchers(config);
  for (const dispatcher of dispatchers) {
    if (platform.windows) await stopWindowsDispatcher(config, dispatcher);
    else await stopLinuxDispatcher(config, dispatcher);
  }
  return dispatchers.map(({ name }) => name);
}

export async function createDispatchWorker(
  config: TmuxConfig,
  worker: CreateDispatchWorker,
): Promise<void> {
  const cwd = realpathSync(worker.cwd);
  if (!statSync(cwd).isDirectory()) throw new Error("Invalid dispatcher workspace");
  if (platform.windows) return await createWindowsDispatchWorker(config, worker, cwd);
  return await createLinuxDispatchWorker(config, worker, cwd);
}

export async function dispatchSessionNameExists(
  config: TmuxConfig,
  name: string,
): Promise<boolean> {
  return (await listSessionRows(config)).some((row) => row.name === name);
}

async function listSessionRows(
  config: TmuxConfig,
  server: "optional" | "running" = "optional",
): Promise<SessionRow[]> {
  const result = await tmux(
    config,
    ["list-sessions", "-F", "#{session_id}\t#{session_created}\t#{session_name}"],
    true,
  );
  if (result.exitCode !== 0) {
    if (server === "optional" && serverIsAbsent(config, result.stderr)) return [];
    throw new Error(`cannot list dispatcher sessions: ${result.stderr.trim()}`);
  }
  return result.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const match = SESSION_ROW.exec(line);
      if (!match) throw new Error("Invalid tmux session list");
      return { id: match[1]!, created: Number(match[2]), name: match[3]! };
    });
}

async function readSessionEnvironment(
  config: TmuxConfig,
  row: SessionRef,
  key: string,
): Promise<SessionEnvironment> {
  const result = await tmux(config, ["show-environment", "-t", row.id, key], true);
  if (result.exitCode === 0) {
    const line = result.stdout.replace(/\n$/, "");
    if (line.startsWith(`${key}=`)) return { state: "set", value: line.slice(key.length + 1) };
    if (line === `-${key}`) return { state: "unset" };
    if (!platform.windows && result.stdout === "" && result.stderr === "") {
      const hidden = await tmux(config, ["show-environment", "-h", "-t", row.id, key], true);
      if (
        hidden.exitCode === 0 &&
        hidden.stderr === "" &&
        hidden.stdout.endsWith("\n") &&
        (hidden.stdout.startsWith(`${key}=`) || hidden.stdout === `-${key}\n`)
      )
        return { state: "unset" };
      return { state: "failed", detail: `cannot confirm hidden ${key}` };
    }
    return { state: "failed", detail: `unexpected ${key}: ${line || "(empty)"}` };
  }
  const detail = result.stderr.trim();
  if (detail === `unknown variable: ${key}`) return { state: "unset" };
  return { state: "failed", detail: detail || `cannot read ${key}` };
}

async function failSessionQuery(
  config: TmuxConfig,
  row: SessionRef,
  message: string,
): Promise<never> {
  if (!(await listSessionRows(config)).some((entry) => entry.id === row.id))
    throw new SessionUnavailable(`dispatcher session ended: ${row.name}`);
  throw new Error(message);
}

async function requiredSessionEnvironment(
  config: TmuxConfig,
  row: SessionRef,
  key: string,
): Promise<string | undefined> {
  const read = await readSessionEnvironment(config, row, key);
  if (read.state === "set") return read.value;
  if (read.state === "unset") return undefined;
  return failSessionQuery(
    config,
    row,
    `cannot read ${key} from dispatcher session ${row.name}: ${read.detail}`,
  );
}

async function inspectDispatcher(
  config: TmuxConfig,
  row: SessionRef,
): Promise<Dispatcher | undefined> {
  const identity = await tmux(
    config,
    ["display-message", "-p", "-t", row.id, "#{session_id} #{session_name}"],
    true,
  );
  const observed = identity.stdout.trim();
  if (identity.exitCode !== 0 || observed !== `${row.id} ${row.name}`)
    await failSessionQuery(
      config,
      row,
      `cannot identify dispatcher session ${row.name}: ${identity.stderr.trim() || observed}`,
    );
  if ((await requiredSessionEnvironment(config, row, ROLE_ENV)) !== "dispatcher") return undefined;
  const owner = await requiredSessionEnvironment(config, row, PROJECT_ENV);
  if (owner === undefined || dispatcherName(owner) !== row.name) return undefined;
  const token = await requiredSessionEnvironment(config, row, TOKEN_ENV);
  const owned = token === undefined ? !TOKEN_REQUIRED_FOR_OWNERSHIP : UUID.test(token);
  if (!owned) return undefined;
  const panes = await tmux(config, ["list-panes", "-s", "-t", row.id, "-F", "#{pane_dead}"], true);
  if (panes.exitCode !== 0)
    await failSessionQuery(
      config,
      row,
      `cannot read the panes of dispatcher session ${row.name}: ${panes.stderr.trim()}`,
    );
  const paneStates = panes.stdout.split("\n").filter(Boolean);
  if (paneStates.some((state) => state !== "0" && state !== "1"))
    await failSessionQuery(config, row, `invalid pane list of dispatcher session ${row.name}`);
  return {
    id: row.id,
    name: row.name,
    token: token ?? "",
    live: paneStates.includes("0"),
  };
}

async function discoverDispatchers(config: TmuxConfig): Promise<Dispatcher[]> {
  const dispatchers: Dispatcher[] = [];
  for (const row of await listSessionRows(config)) {
    if (!DISPATCHER_NAME.test(row.name)) continue;
    try {
      const dispatcher = await inspectDispatcher(config, row);
      if (dispatcher) dispatchers.push(dispatcher);
    } catch (error) {
      if (!(error instanceof SessionUnavailable)) throw error;
    }
  }
  return dispatchers;
}

async function readWorkerSettings(
  config: TmuxConfig,
  row: SessionRef,
): Promise<string | null | undefined> {
  const read = await readSessionEnvironment(config, row, SETTINGS_ENV);
  if (read.state === "set") return read.value;
  if (!(await listSessionRows(config)).some((entry) => entry.id === row.id)) return undefined;
  if (read.state === "failed")
    throw new Error(
      `cannot read ${SETTINGS_ENV} from dispatcher session ${row.name}: ${read.detail}`,
    );
  return null;
}

async function confirmSessionGone(config: TmuxConfig, row: SessionRef): Promise<void> {
  const deadline = Date.now() + SESSION_GONE_TIMEOUT_MS;
  while ((await listSessionRows(config)).some((entry) => entry.id === row.id)) {
    if (Date.now() >= deadline)
      throw new Error(`cannot confirm dispatcher session is gone: ${row.name}`);
    await Bun.sleep(SESSION_GONE_POLL_MS);
  }
}

async function tolerateEndedSession(
  config: TmuxConfig,
  row: SessionRef,
  failure: Error,
): Promise<void> {
  if ((await listSessionRows(config)).some((entry) => entry.id === row.id)) throw failure;
}

function dispatcherName(project: string): string {
  return `ticket_dispatch_${project ? Buffer.from(project).toString("hex") : "all"}`;
}

async function serverIdentity(config: TmuxConfig): Promise<string> {
  const result = await tmux(config, ["display-message", "-p", "#{pid}:#{start_time}"], true);
  const identity = result.stdout.trim();
  if (result.exitCode === 0 && SERVER_IDENTITY.test(identity)) return identity;
  if (serverIsAbsent(config, result.stderr)) return "";
  throw new Error(`Cannot identify the dedicated tmux server: ${result.stderr.trim()}`);
}

async function readLinuxDispatchServer(
  config: TmuxConfig,
): Promise<LinuxDispatchServer | undefined> {
  const result = await tmux(
    config,
    [
      "display-message",
      "-p",
      "#{pid}:#{start_time}",
      ";",
      "show-options",
      "-gqv",
      "@pi-mux-generation",
    ],
    true,
  );
  if (result.exitCode !== 0 && serverIsAbsent(config, result.stderr)) return;
  const [generation, managementGeneration = "", ...extra] = result.stdout.trimEnd().split("\n");
  if (result.exitCode !== 0 || !generation || !SERVER_IDENTITY.test(generation) || extra.length > 0)
    throw new Error(`Cannot identify the dedicated tmux server: ${result.stderr.trim()}`);
  const pid = generation.split(":")[0]!;
  return { generation, incarnation: linuxDispatchServerIncarnation(pid), managementGeneration };
}

export async function ensureLinuxDispatchServer(
  config: TmuxConfig,
  existing: ServerLifetime | undefined,
): Promise<ServerLifetime> {
  if (existing?.generation) return existing;
  if (!existing) {
    prepareDirectory(config.directory);
    await tmux({ ...config, noStart: undefined }, ["start-server"]);
  }
  const lifetime = existing ?? (await serverLifetime(config));
  if (!lifetime) throw new Error("The dedicated tmux server is not running");
  const { generation } = await initializeLinuxServer(config, lifetime);
  const initialized = { pid: lifetime.pid, generation };
  await verifyServerLifetime(config, initialized, "dispatcher initialization");
  return initialized;
}

async function createLinuxDispatchWorker(
  config: TmuxConfig,
  worker: CreateDispatchWorker,
  cwd: string,
): Promise<void> {
  const existing = await serverLifetime(config);
  if (
    worker.generation !== "" &&
    (!existing || (await serverIdentity(config)) !== worker.generation)
  )
    throw new Error("Dedicated tmux server changed before dispatcher creation");
  const lifetime = await ensureLinuxDispatchServer(config, existing);
  if (await dispatchSessionNameExists(config, worker.name))
    throw new Error(`Dispatcher session already exists: ${worker.name}`);
  const entries = {
    HOME: process.env.HOME,
    PATH: process.env.PATH,
    TICKET_TEST_TMUX_SOCKET: process.env.TICKET_TEST_TMUX_SOCKET,
    TICKET_TEST_TICK_MS: process.env.TICKET_TEST_TICK_MS,
    PI_TMUX_SOCKET: config.socket,
    [PROJECT_ENV]: worker.project,
    [ROLE_ENV]: "dispatcher",
    [TOKEN_ENV]: worker.token,
    [SETTINGS_ENV]: worker.settings,
  };
  const environmentArgs = Object.entries(entries).flatMap(([key, value]) =>
    value === undefined ? [] : ["-e", `${key}=${value}`],
  );
  const lockedArgs = worker.locked
    ? [
        "-e",
        `XDG_RUNTIME_DIR=${process.env.XDG_RUNTIME_DIR ?? ""}`,
        "-e",
        `PI_CODING_AGENT_DIR=${process.env.PI_CODING_AGENT_DIR ?? ""}`,
      ]
    : [];
  await verifyServerLifetime(config, lifetime, "dispatcher creation");
  await createNamedSession(
    config,
    worker.name,
    [
      "-d",
      "-s",
      worker.name,
      "-c",
      cwd,
      ...environmentArgs,
      ...lockedArgs,
      "--",
      ...platform.dispatcherPaneCommand(worker.command, {
        windowsEnvironment: {},
        locked: worker.locked,
      }),
    ],
    lifetime,
  );
}

async function stopLinuxDispatcher(config: TmuxConfig, dispatcher: Dispatcher): Promise<void> {
  const { id, name } = dispatcher;
  const server = await tmux(
    config,
    ["display-message", "-p", "-t", id, "#{pid}:#{start_time}"],
    true,
  );
  const identity = server.stdout.trim();
  if (server.exitCode !== 0 || !SERVER_IDENTITY.test(identity)) {
    await tolerateEndedSession(
      config,
      dispatcher,
      new Error(`dispatcher stop failed for ${name}: ${server.stderr.trim()}`),
    );
    return;
  }
  const result = await tmux(
    config,
    [
      "if-shell",
      "-F",
      "-t",
      id,
      `#{==:#{pid}:#{start_time},${identity}}`,
      `kill-session -t '${id}'`,
      "display-message -p Dispatcher server changed",
    ],
    true,
  );
  if (result.stdout.trim() === "Dispatcher server changed")
    throw new Error(`dispatcher server changed before stopping ${name}`);
  if (result.exitCode !== 0) {
    await tolerateEndedSession(
      config,
      dispatcher,
      new Error(`dispatcher stop failed for ${name}: ${result.stderr.trim()}`),
    );
    return;
  }
  await confirmSessionGone(config, dispatcher);
}

async function createWindowsDispatchWorker(
  config: TmuxConfig,
  worker: CreateDispatchWorker,
  cwd: string,
): Promise<void> {
  const management = windowsManagement(config);
  const audit = await management.audit("#{session_id}");
  if (audit.basis.instance !== worker.generation)
    throw new Error("Windows pi-mux management changed before dispatcher creation");
  if (audit.panes.some(({ peer }) => peer.name === worker.name))
    throw new Error(`Dispatcher session already exists: ${worker.name}`);
  const windowsEnvironment = Object.fromEntries(
    WINDOWS_WORKER_ENVIRONMENT.map((key) => [key, process.env[key]]),
  );
  await tmux(config, [
    "new-session",
    "-d",
    "-s",
    worker.name,
    "-c",
    cwd.replaceAll("#", "##"),
    "-e",
    `${TOKEN_ENV}=${worker.token}`,
    "-e",
    `${ROLE_ENV}=dispatcher`,
    "-e",
    `${PROJECT_ENV}=${worker.project}`,
    "-e",
    `${SETTINGS_ENV}=${worker.settings}`,
    "-e",
    `PI_TMUX_SOCKET=${config.socket}`,
    "--",
    ...platform.dispatcherPaneCommand(worker.command, {
      windowsEnvironment,
      locked: worker.locked,
    }),
  ]);
  await management.assertLive(audit.basis);
}

async function stopWindowsDispatcher(config: TmuxConfig, dispatcher: Dispatcher): Promise<void> {
  try {
    const management = windowsManagement(config);
    const audit = await management.audit("#{session_id}");
    const peer = audit.panes.find(({ peer }) => peer.name === dispatcher.name)?.peer;
    if (peer) {
      const stopped = await stopWindowsPeerSession(management.scope, audit, peer, {
        sessionId: dispatcher.id,
        environment: [[TOKEN_ENV, dispatcher.token]],
      });
      await waitForWindowsExit([stopped], {
        timeoutMs: STARTUP_TIMEOUT_MS,
        pollMs: POLL_INTERVAL_MS,
      });
    }
  } catch (error) {
    await tolerateEndedSession(config, dispatcher, error as Error);
    return;
  }
  await confirmSessionGone(config, dispatcher);
}
