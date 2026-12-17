import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, mkdirSync } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Database, SQLiteError } from "bun:sqlite";
import dispatchPromptPath from "../dispatch-prompt.md" with { type: "file" };
import lockedPromptPath from "../dispatch-locked-prompt.md" with { type: "file" };
import { LockHistory, type LockHistoryOwner, type LockHistoryTarget } from "./lock-history";
import {
  isMissing,
  publishFile,
  readStoreFile,
  StoreDirectory,
  storeHome,
  storeRoot,
} from "./store";
import { runPiMuxInspection } from "./pi-mux";

const START_OPTIONS = ["--max", "--status", "--include", "--exclude"];
const DEFAULT_MAX = 5;
const INSPECT_TIMEOUT_MS = 8_000;
const MAX_LOCKED_LAUNCH_ATTEMPTS = 2;
const MAX_UNCONFIRMED_LAUNCH_ATTEMPTS = 2;
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
type DispatchStatus = "open" | "locked";
type OwnerInspection = "present" | "unknown" | "busy" | "absent";

function includesStatus(options: DispatchOptions, status: DispatchStatus): boolean {
  return (options.statuses ?? ["open"]).includes(status);
}

const SESSION_NAME_PREFIX = "handle_";

const DEFAULT_TICK_MS = 3_000;

export interface DispatchOptions {
  max: number;
  statuses?: DispatchStatus[];
  include?: string[];
  exclude?: string[];
}

export function includesProject(options: DispatchOptions, project: string): boolean {
  return (
    (!options.include?.length || options.include.includes(project)) &&
    !options.exclude?.includes(project)
  );
}

const START_USAGE =
  "[--include <project>]... [--exclude <project>]... [--max N] [--status <open|locked>]...";

export const DISPATCH_USAGE = `ticket dispatch status [--json]
       ticket dispatch ${START_USAGE}
       ticket dispatch start ${START_USAGE}
       ticket dispatch stop
       ticket dispatch one --project <project> <id>
       ticket dispatch --help`;

function tickMs(): number {
  const override = Number(process.env.TICKET_TEST_TICK_MS);
  return Number.isFinite(override) && override > 0 ? override : DEFAULT_TICK_MS;
}

export function sessionName(prefix: string, id: string, all = false): string {
  if (!all) return prefix + id.split(".").join("_");
  const [project, ticketId] = splitTicketKey(id);
  return `${prefix}${Buffer.from(project).toString("hex")}_${ticketId.split(".").join("_")}`;
}

function splitTicketKey(key: string): [string, string] {
  const separator = key.indexOf("/");
  return [key.slice(0, separator), key.slice(separator + 1)];
}

export function projectCwd(project: string): string {
  return join(homedir(), "projects", project);
}

async function validateCwds(
  tickets: TicketSnapshot[],
  isCandidate: (ticket: TicketSnapshot) => boolean,
  log: (line: string) => void,
): Promise<Set<string>> {
  const skipped = new Set<string>();
  const projects = new Set(
    tickets.filter(isCandidate).map((ticket) => splitTicketKey(ticket.id)[0]),
  );
  for (const project of projects) {
    const cwd = projectCwd(project);
    let entry;
    try {
      entry = await stat(cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        skipped.add(project);
        log(`skipped ${project}: cwd not found: ${cwd}`);
        continue;
      }
      throw error;
    }
    if (!entry.isDirectory()) throw new Error(`not a directory: ${cwd}`);
    await access(cwd, constants.X_OK);
  }
  return skipped;
}

export function buildPrompt(template: string, id: string): string {
  return template.split("{{ TICKET_ID }}").join(id);
}

export interface TicketSnapshot {
  id: string;
  status: string;
  actionable: boolean;
}

export type LoadSnapshot = () => Promise<TicketSnapshot[]>;
type LoadExcludedRunning = (
  keys: Iterable<string>,
  snapshot: TicketSnapshot[],
) => Promise<TicketSnapshot[]>;

export interface PlanInput {
  tickets: TicketSnapshot[];
  skipped?: ReadonlySet<string>;
  started: ReadonlySet<string>;
  running: ReadonlyMap<string, string>;
  max: number;
  hasSession(session: string): boolean;
}

export interface DoneEntry {
  id: string;
  session: string;
  status: string;
}

export interface IncompleteEntry {
  id: string;
  session: string;
  status: string | null;
}

export interface Plan {
  done: DoneEntry[];
  incomplete: IncompleteEntry[];
  launches: string[];
}

export function planTick(input: PlanInput): Plan {
  const done: DoneEntry[] = [];
  const incomplete: IncompleteEntry[] = [];
  const byId = new Map(input.tickets.map((ticket) => [ticket.id, ticket]));

  for (const [session, id] of input.running) {
    const status = byId.get(id)?.status ?? null;
    if (
      status === "closed" ||
      status === "cancelled" ||
      status === "blocked" ||
      status === "draft"
    ) {
      done.push({ id, session, status });
    } else if (!input.hasSession(session)) {
      incomplete.push({ id, session, status });
    }
  }

  const remainingRunning = input.running.size - done.length - incomplete.length;
  const runningIds = new Set(input.running.values());
  const candidates = input.tickets
    .filter(
      (ticket) => ticket.actionable && !input.started.has(ticket.id) && !runningIds.has(ticket.id),
    )
    .filter((ticket) => !input.skipped || !input.skipped.has(splitTicketKey(ticket.id)[0]));
  const launches = candidates
    .slice(0, Math.max(0, input.max - remainingRunning))
    .map((ticket) => ticket.id);

  return { done, incomplete, launches };
}

export function parseDispatchArgs(argv: string[]): {
  action?: "start" | "stop" | "status" | "one";
  statusFormat?: "text" | "json";
  project?: string;
  ticketId?: string;
  options?: DispatchOptions;
  error?: string;
} {
  const [subcommand] = argv;
  if (subcommand === "stop") {
    return argv.length === 1 ? { action: subcommand } : { error: `unknown option: ${argv[1]}` };
  }
  if (subcommand === "status") {
    const [formatFlag, extra] = argv.slice(1);
    if (formatFlag === undefined) return { action: "status", statusFormat: "text" };
    if (formatFlag !== "--json") return { error: `unknown option: ${formatFlag}` };
    if (extra !== undefined) return { error: `unknown option: ${extra}` };
    return { action: "status", statusFormat: "json" };
  }
  if (subcommand === "one") return parseDispatchOneArgs(argv.slice(1));
  if (subcommand === "start") argv = argv.slice(1);

  let max = DEFAULT_MAX;
  const statuses = new Set<DispatchStatus>();
  const include = new Set<string>();
  const exclude = new Set<string>();
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--" && index === argv.length - 1) break;
    const equals = arg.indexOf("=");
    const attachedFilter = arg.startsWith("--include=") || arg.startsWith("--exclude=");
    const flag = attachedFilter ? arg.slice(0, equals) : arg;
    if (!START_OPTIONS.includes(flag))
      return {
        error: arg.startsWith("-")
          ? `unknown option: ${arg}`
          : "positional arguments are not supported",
      };
    const value = attachedFilter ? arg.slice(equals + 1) : argv[++index];
    if (value === undefined || (!attachedFilter && value.startsWith("--")))
      return { error: `missing value for ${flag}` };
    switch (flag) {
      case "--include":
        include.add(value);
        break;
      case "--exclude":
        exclude.add(value);
        break;
      case "--status":
        if (value !== "open" && value !== "locked")
          return { error: "--status must be open or locked" };
        statuses.add(value);
        break;
      case "--max":
        max = Number(value);
        break;
    }
  }
  if (!Number.isInteger(max) || max < 1) return { error: "--max must be an integer >= 1" };
  return {
    action: "start",
    options: {
      max,
      ...(statuses.size && { statuses: [...statuses] }),
      ...(include.size && { include: [...include] }),
      ...(exclude.size && { exclude: [...exclude] }),
    },
  };
}

function parseDispatchOneArgs(argv: string[]): {
  action?: "one";
  project?: string;
  ticketId?: string;
  error?: string;
} {
  let project: string | undefined;
  let ticketId: string | undefined;
  let optionsEnded = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (!optionsEnded && arg === "--project") {
      if (project !== undefined) return { error: "duplicate --project" };
      project = argv[++index];
      if (project === undefined || project.startsWith("-"))
        return { error: "missing value for --project" };
    } else if (!optionsEnded && arg === "--") {
      optionsEnded = true;
    } else if (!optionsEnded && arg.startsWith("-")) {
      return { error: `unknown option: ${arg}` };
    } else if (ticketId === undefined) {
      ticketId = arg;
    } else return { error: "positional arguments are not supported" };
  }
  if (project === undefined || !ticketId)
    return { error: "one requires --project and a ticket ID" };
  return { action: "one", project, ticketId };
}

function timestamp(date = new Date()): string {
  function pad(value: number): string {
    return String(value).padStart(2, "0");
  }
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function inspectOwner(id: string, cwd: string): OwnerInspection {
  const result = spawnSync("pi-mux", ["inspect", id], {
    cwd,
    encoding: "utf8",
    timeout: INSPECT_TIMEOUT_MS,
  });
  if (result.status === 75 && !result.error) return "busy";
  if (result.status !== 0 || result.error) return "unknown";
  try {
    const value = JSON.parse(result.stdout);
    if (value?.state === "present") return "present";
    if (
      value?.state === "absent" &&
      (value.file === null ||
        (typeof value.file === "string" && isAbsolute(value.file) && !value.file.includes("\0")))
    )
      return "absent";
  } catch {
    return "unknown";
  }
  return "unknown";
}

function parseInspectionObject(stdout: string): Record<string, unknown> | undefined {
  const line = stdout.replace(/\r?\n$/, "");
  if (/[\r\n]/.test(line)) return undefined;
  try {
    const data: unknown = JSON.parse(line);
    if (data && typeof data === "object" && !Array.isArray(data))
      return data as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

export interface DispatchTarget {
  socket: string;
  lockRoot: string | null;
  lockKey: string;
}

async function dispatchTarget(): Promise<DispatchTarget> {
  const result = await runPiMuxInspection(["--dispatch-target"], INSPECT_TIMEOUT_MS);
  if (result.exitCode !== 0 || result.stderr.trim())
    throw new Error(
      `cannot resolve dispatch target: ${result.stderr.trim() || "pi-mux rejected target request"}`,
    );
  const target = parseInspectionObject(result.stdout);
  function validPath(path: unknown): path is string {
    return typeof path === "string" && isAbsolute(path) && !path.includes("\0");
  }
  if (!target || Object.keys(target).length !== 3)
    throw new Error("Malformed pi-mux dispatch target");

  const { socket, lockRoot, lockKey } = target;
  if (
    !validPath(socket) ||
    (lockRoot !== null && !validPath(lockRoot)) ||
    typeof lockKey !== "string" ||
    !/^(?:[0-9a-f]{2})+$/.test(lockKey) ||
    (lockRoot === null && lockKey.length !== 64)
  )
    throw new Error("Malformed pi-mux dispatch target");
  return { socket, lockRoot, lockKey };
}

export function dispatcherName(project: string | null): string {
  return project === null
    ? "ticket_dispatch_all"
    : `ticket_dispatch_${Buffer.from(project).toString("hex")}`;
}

export function workerCommand(entry: string, argv: string[], options: DispatchOptions): string[] {
  const windows = process.platform === "win32";
  const compiled =
    entry.startsWith("/$bunfs/") || (windows && /^[a-z]:[\\/]~bun[\\/]/i.test(entry));
  const executable = compiled ? [process.execPath] : [process.execPath, entry];
  const workerArgs = windows
    ? [Buffer.from(serializeSettings(options)).toString("base64url")]
    : ["", ...argv];
  return [...executable, "__ticket_dispatch_worker", ...workerArgs];
}

export function parseWindowsWorkerSettings(argv: string[]): DispatchOptions {
  const [encoded] = argv;
  if (argv.length !== 1 || !encoded || !/^[a-zA-Z0-9_-]+$/.test(encoded))
    throw new Error("Invalid Windows dispatcher worker arguments");
  return parseSettings(Buffer.from(encoded, "base64url").toString("utf8"));
}

const DISPATCH_LOCK_TIMEOUT_MS = 4_000;
const DISPATCH_LOCK_RETRY_MS = 10;

export class DispatchLockBusy extends Error {}

export async function withDispatcherLock<T>(
  { socket, lockRoot, lockKey }: DispatchTarget,
  operation: () => Promise<T>,
): Promise<T> {
  let path: string;
  if (lockRoot === null) {
    path = `/tmp/ticket-dispatch-${lockKey}.sqlite`;
  } else {
    const directory = join(lockRoot, "ticket-dispatch", lockKey);
    mkdirSync(directory, { recursive: true });
    path = join(directory, "lifecycle.sqlite");
  }
  const database = new Database(path);
  const deadline = Date.now() + DISPATCH_LOCK_TIMEOUT_MS;
  try {
    while (true) {
      try {
        database.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY") throw error;
        if (Date.now() >= deadline)
          throw new DispatchLockBusy(`timed out waiting for dispatcher lock: ${socket}`);
        await Bun.sleep(DISPATCH_LOCK_RETRY_MS);
      }
    }
    return await operation();
  } finally {
    database.close();
  }
}

const MAX_DIAGNOSTIC_ENTRIES = 200;
const DIAGNOSTIC_LOG_ID_HEX_LENGTH = 16;

export type DispatchDiagnosticReason =
  | "launched"
  | "existing-session"
  | "name-collision"
  | "launch-unconfirmed"
  | "launch-abandoned"
  | "session-ended-open";

export interface DispatchDiagnostic {
  time: string;
  run: string;
  project: string;
  ticketId: string;
  reason: DispatchDiagnosticReason;
  detail?: string;
}

export function dispatchDiagnosticLogName({ lockRoot, lockKey }: DispatchTarget): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([lockRoot, lockKey]))
    .digest("hex");
  return `.ticket-dispatch-${digest.slice(0, DIAGNOSTIC_LOG_ID_HEX_LENGTH)}.jsonl`;
}

interface DispatcherErrorDiagnostic {
  time: string;
  run: string;
  reason: "dispatcher-error";
  detail: string;
}

export function appendDispatchDiagnostic(
  target: DispatchTarget,
  entry: DispatchDiagnostic | DispatcherErrorDiagnostic,
): void {
  using home = StoreDirectory.trustedHome(storeHome());
  using agents = home.child(".agents", false);
  using root = agents.child("tickets", false);
  const name = dispatchDiagnosticLogName(target);
  let entries: string[] = [];
  let replace = true;
  try {
    entries = readStoreFile(root, name)
      .split("\n")
      .filter((line) => line !== "");
  } catch (error) {
    if (!isMissing(error)) throw error;
    replace = false;
  }
  const kept = [...entries, JSON.stringify(entry)].slice(-MAX_DIAGNOSTIC_ENTRIES);
  publishFile(root, name, kept.map((line) => `${line}\n`).join(""), replace);
}

function serializeSettings(options: DispatchOptions): string {
  return JSON.stringify({
    max: options.max,
    include: options.include ?? [],
    exclude: options.exclude ?? [],
    statuses: options.statuses ?? ["open"],
  });
}

type DispatcherSettings = Required<DispatchOptions>;

function parseSettings(serialized: string): DispatcherSettings {
  const value: Partial<DispatcherSettings> | null = JSON.parse(serialized);
  function projectNames(names: unknown): names is string[] {
    return (
      Array.isArray(names) &&
      names.every(
        (name) =>
          typeof name === "string" &&
          name.length > 0 &&
          !/[\\/\0]/.test(name) &&
          name !== "." &&
          name !== "..",
      )
    );
  }
  if (
    !value ||
    typeof value.max !== "number" ||
    !Number.isInteger(value.max) ||
    value.max < 1 ||
    !projectNames(value.include) ||
    !projectNames(value.exclude) ||
    !Array.isArray(value.statuses) ||
    value.statuses.length === 0 ||
    !value.statuses.every((status) => status === "open" || status === "locked")
  )
    throw new Error("Invalid running dispatcher settings");

  return {
    max: value.max,
    include: value.include,
    exclude: value.exclude,
    statuses: value.statuses,
  };
}

interface DispatchWorker {
  name: string;
  live: boolean;
  settings: string | null;
}

type DispatchWorkerLaunch = {
  generation: string;
  name: string;
  project: string | null;
  token: string;
  settings: string;
  locked: boolean;
};

export function parseDispatchWorkers(stdout: string): DispatchWorker[] {
  const data: unknown = JSON.parse(stdout);
  if (
    !data ||
    typeof data !== "object" ||
    !("dispatchers" in data) ||
    !Array.isArray(data.dispatchers)
  )
    throw new Error("Malformed pi-mux dispatcher status");
  const names = new Set<string>();
  return data.dispatchers.map((value: Partial<DispatchWorker> | null) => {
    if (
      !value ||
      typeof value.name !== "string" ||
      !/^[A-Za-z0-9_-]+$/.test(value.name) ||
      typeof value.live !== "boolean" ||
      !(value.settings === null || (typeof value.settings === "string" && value.settings !== "")) ||
      names.has(value.name)
    )
      throw new Error("Malformed or duplicate pi-mux dispatcher status entry");
    names.add(value.name);
    return { name: value.name, live: value.live, settings: value.settings };
  });
}

async function readDispatchWorkers(socket: string): Promise<DispatchWorker[]> {
  const result = await runPiMuxInspection(["--dispatch-status", socket], INSPECT_TIMEOUT_MS);
  if (result.exitCode !== 0 || result.stderr.trim())
    throw new Error(
      `cannot verify dispatcher sessions: ${result.stderr.trim() || "pi-mux rejected the status request"}`,
    );
  return parseDispatchWorkers(result.stdout);
}

async function stopDispatchers(socket: string): Promise<string[]> {
  const result = await runPiMuxInspection(["--stop-dispatch-worker", socket]);
  if (result.exitCode !== 0)
    throw new Error(
      `dispatcher stop failed: ${result.stderr.trim() || "pi-mux rejected the stop request"}`,
    );
  const stopped: unknown = JSON.parse(result.stdout).stopped;
  if (!Array.isArray(stopped) || !stopped.every((name) => typeof name === "string"))
    throw new Error("Malformed pi-mux dispatcher stop response");
  return stopped as string[];
}

async function createDispatchWorker(
  socket: string,
  launch: DispatchWorkerLaunch,
  command: string[],
): Promise<void> {
  const result = await runPiMuxInspection([
    "--create-dispatch-worker",
    socket,
    launch.generation,
    launch.name,
    launch.project ?? "",
    launch.token,
    launch.settings,
    launch.locked ? "1" : "0",
    process.cwd(),
    Buffer.from(JSON.stringify(command)).toString("base64"),
  ]);
  if (result.exitCode !== 0)
    throw new Error(`dispatcher start failed for ${launch.name}: ${result.stderr.trim()}`);
}

async function readLiveDispatcherSettings(socket: string): Promise<DispatcherSettings | undefined> {
  const live = (await readDispatchWorkers(socket)).filter(({ live }) => live);
  const [worker] = live;
  if (worker === undefined) return undefined;
  if (live.length !== 1 || worker.name !== dispatcherName(null) || worker.settings === null)
    throw new Error("Cannot verify running dispatcher settings");
  return parseSettings(worker.settings);
}

export async function readDispatcherSettings(): Promise<DispatcherSettings | undefined> {
  const target = await dispatchTarget();
  return await withDispatcherLock(target, () => readLiveDispatcherSettings(target.socket));
}

export async function readDispatcherOverview() {
  const target = await dispatchTarget();
  return await withDispatcherLock(target, async () => {
    const settings = await readLiveDispatcherSettings(target.socket);
    const { sessions } = await readDispatchInventory(target.socket);
    return { settings, sessions };
  });
}

interface StartDispatcherInput {
  loadSnapshot: LoadSnapshot;
  options?: DispatchOptions;
  command: string[];
}

export async function startDispatcher(input: StartDispatcherInput): Promise<void> {
  const target = await dispatchTarget();
  const { socket } = target;
  const name = dispatcherName(null);
  const options = input.options ?? { max: DEFAULT_MAX };
  await withDispatcherLock(target, async () => {
    const openEnabled = includesStatus(options, "open");
    const lockedEnabled = includesStatus(options, "locked");
    if (openEnabled) await Bun.file(dispatchPromptPath).text();
    if (lockedEnabled) await Bun.file(lockedPromptPath).text();
    const tickets = await input.loadSnapshot();
    const { generation, sessions } = await readDispatchInventory(socket);
    const started = new Set(
      sessions.map(({ project, ticketId }) => `${project}/${ticketId}`.toLowerCase()),
    );
    await validateCwds(
      tickets,
      (ticket) =>
        !started.has(ticket.id.toLowerCase()) &&
        ((openEnabled && ticket.actionable) ||
          (lockedEnabled && lockedTarget(ticket, null, process.cwd()) !== undefined)),
      console.log,
    );
    const restarted = (await stopDispatchers(socket)).length > 0;
    await createDispatchWorker(
      socket,
      {
        generation,
        name,
        project: null,
        token: randomUUID(),
        settings: serializeSettings(options),
        locked: lockedEnabled,
      },
      input.command,
    );
    console.log(`dispatcher ${restarted ? "restarted" : "started"}: ${name}`);
  });
}

export async function stopDispatcher(): Promise<void> {
  const target = await dispatchTarget();
  const { socket } = target;
  await withDispatcherLock(target, async () => {
    const stopped = (await stopDispatchers(socket)).length > 0;
    console.log(`dispatcher ${stopped ? "stopped" : "already stopped"}: ${dispatcherName(null)}`);
  });
}

type DispatchSession = {
  name: string;
  project: string;
  ticketId: string;
  created: number;
  instanceId: string;
};

function isInstanceId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

type DispatchInventory = { generation: string; sessions: DispatchSession[] };

export class DispatchInventoryUnavailable extends Error {}

export function parseDispatchInventory(stdout: string): DispatchInventory {
  const data: unknown = JSON.parse(stdout);
  if (
    !data ||
    typeof data !== "object" ||
    !("sessions" in data) ||
    !Array.isArray(data.sessions) ||
    !("generation" in data) ||
    typeof data.generation !== "string" ||
    /[\0\r\n]/.test(data.generation) ||
    (data.generation === "" && data.sessions.length > 0)
  )
    throw new Error("Malformed pi-mux dispatch inventory");
  const names = new Set<string>();
  const instanceIds = new Set<string>();
  const sessions = data.sessions.map((value: Partial<DispatchSession> | null) => {
    if (
      !value ||
      typeof value.name !== "string" ||
      !value.name ||
      /[\0\r\n\t]/.test(value.name) ||
      typeof value.project !== "string" ||
      !value.project ||
      /[\\/\0]/.test(value.project) ||
      value.project === "." ||
      value.project === ".." ||
      typeof value.ticketId !== "string" ||
      !value.ticketId ||
      typeof value.created !== "number" ||
      !Number.isSafeInteger(value.created) ||
      value.created <= 0 ||
      !isInstanceId(value.instanceId) ||
      names.has(value.name) ||
      instanceIds.has(value.instanceId)
    )
      throw new Error("Malformed or duplicate pi-mux dispatch inventory entry");
    const { name, project, ticketId, created, instanceId } = value;
    names.add(name);
    instanceIds.add(instanceId);
    return { name, project, ticketId, created, instanceId };
  });
  return { generation: data.generation, sessions };
}

async function readDispatchInventory(socket: string): Promise<DispatchInventory> {
  try {
    const result = await runPiMuxInspection(["--dispatch-inventory", socket], INSPECT_TIMEOUT_MS);
    if (result.exitCode !== 0 || result.stderr.trim())
      throw new Error(result.stderr.trim() || "pi-mux rejected inventory request");
    return parseDispatchInventory(result.stdout);
  } catch (error) {
    throw new DispatchInventoryUnavailable(
      "cannot verify dispatch inventory: " + (error as Error).message,
    );
  }
}

async function readDispatchSessions(socket: string, snapshot: TicketSnapshot[]) {
  const { sessions } = await readDispatchInventory(socket);
  const windowsStoreKeys =
    process.platform === "win32"
      ? new Map(snapshot.map(({ id }) => [id.toLowerCase(), id]))
      : undefined;
  return new Map(
    sessions.map(({ project, ticketId, instanceId }) => {
      const observedKey = `${project}/${ticketId}`;
      const key = windowsStoreKeys?.get(observedKey.toLowerCase()) ?? observedKey;
      return [instanceId, key];
    }),
  );
}

interface LockedAssignment {
  project: string;
  ticketId: string;
  ownerId: string;
}

function lockedTarget(
  ticket: TicketSnapshot,
  scope: string | null | undefined,
  cwd: string,
): LockHistoryTarget | undefined {
  if (ticket.status !== "locked") return undefined;
  const [project, ticketId] = scope === null ? splitTicketKey(ticket.id) : [scope, ticket.id];
  if (
    !project ||
    project.startsWith("-") ||
    !/^[0-9]{8}-[0-9]{6}(?:[-._][A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(ticketId)
  )
    return undefined;
  return { project, ticketId, cwd: scope === null ? projectCwd(project) : cwd };
}

async function readTicketRevision(target: LockHistoryTarget): Promise<string | undefined> {
  try {
    const path = join(storeRoot(), target.project, `${target.ticketId}.md`);
    const entry = await stat(path, { bigint: true });
    if (entry.isFile()) return `${entry.dev}:${entry.ino}:${entry.mtimeNs}:${entry.ctimeNs}`;
  } catch {
    return undefined;
  }
}

interface PreparedLock {
  target: LockHistoryTarget;
  revision: string;
  owner: LockHistoryOwner;
  inspection: OwnerInspection;
  isOwnerFileCurrent(): Promise<boolean>;
}

type OwnerProbe = PreparedLock | { skip: string; retry?: true };

async function waitForHistory<T>(history: Promise<T>, ms: number): Promise<T | undefined> {
  const { promise: deadline, resolve } = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => resolve(undefined), ms);
  try {
    return await Promise.race([history, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

type LockedDeps = {
  findOwners: LockHistory["findOwners"];
  readRevision(target: LockHistoryTarget): Promise<string | undefined>;
  inspect(id: string, cwd: string): OwnerInspection;
};

type InitialLookup = Awaited<ReturnType<LockedDeps["findOwners"]>>;
type CandidateRevision = { target: LockHistoryTarget; revision: string };
type OwnerScan = {
  probes: Map<string, OwnerProbe>;
  initial?: { lookup: InitialLookup; revisions: ReadonlyMap<string, CandidateRevision> };
};

type LaunchResult =
  | string
  | { present: true }
  | { collision: true }
  | { retry: string }
  | { unconfirmed: true; detail: string };

export interface RunDeps {
  options: DispatchOptions;
  runId?: string;
  all?: boolean;
  project?: string;
  loadSnapshot: LoadSnapshot;
  loadExcludedRunning?: LoadExcludedRunning;
  log(line: string): void;
  withTickLock?(tick: () => Promise<void>): Promise<void>;
  readPiSessions(
    snapshot: TicketSnapshot[],
  ): ReadonlyMap<string, string> | Promise<ReadonlyMap<string, string>>;
  locked?: LockedDeps;
  launch(
    id: string,
    name: string,
    prompt: string,
    assignment?: LockedAssignment,
  ): LaunchResult | Promise<LaunchResult>;
  recordDiagnostic?(entry: DispatchDiagnostic): void;
  sleepMs(ms: number): Promise<void>;
}

export async function run(deps: RunDeps): Promise<void> {
  const { options, runId = randomUUID() } = deps;
  const openTemplate = includesStatus(options, "open")
    ? await Bun.file(dispatchPromptPath).text()
    : undefined;
  const locked =
    includesStatus(options, "locked") && deps.locked
      ? { ...deps.locked, template: await Bun.file(lockedPromptPath).text() }
      : undefined;
  const running = new Map<string, string>();
  const unconfirmedLaunchAttempts = new Map<string, number>();
  const started = new Set<string>();
  const seenSessions = new Set<string>();
  const presentLaunches = new Set<string>();
  const lockedLaunchAttempts = new Map<string, number>();
  const busyProbes = new Map<string, { ownerId: string; revision: string; attempts: number }>();
  const skippedLockReasons = new Map<string, string>();
  function skipLock(id: string, reason: string): void {
    if (skippedLockReasons.get(id) !== reason) deps.log(`skipped ${id}: ${reason}`);
    skippedLockReasons.set(id, reason);
  }
  deps.log(`dispatcher start max=${options.max}`);

  const scope = deps.all ? null : deps.project;
  const cwd = process.cwd();
  function isPendingLocked(ticket: TicketSnapshot): boolean {
    return (
      locked !== undefined &&
      ticket.status === "locked" &&
      !started.has(ticket.id) &&
      (lockedLaunchAttempts.get(ticket.id) ?? 0) < MAX_LOCKED_LAUNCH_ATTEMPTS
    );
  }

  function retryLockedLaunch(id: string, reason: string): void {
    skipLock(id, reason);
    lockedLaunchAttempts.set(id, (lockedLaunchAttempts.get(id) ?? 0) + 1);
  }

  function recordDiagnostic(id: string, reason: DispatchDiagnosticReason, detail?: string): void {
    if (!deps.recordDiagnostic) return;
    const scoped: [string, string] = deps.all ? splitTicketKey(id) : [deps.project ?? "", id];
    const entry: DispatchDiagnostic = {
      time: new Date().toISOString(),
      run: runId,
      project: scoped[0],
      ticketId: scoped[1],
      reason,
      ...(detail !== undefined && { detail }),
    };
    try {
      deps.recordDiagnostic(entry);
    } catch (error) {
      deps.log(`cannot save dispatch diagnostic log: ${(error as Error).message}`);
    }
  }

  async function scanOwners(): Promise<OwnerScan> {
    const probes = new Map<string, OwnerProbe>();
    if (!locked) return { probes };

    const snapshot = await deps.loadSnapshot();
    const candidates = new Map<string, LockHistoryTarget>();
    for (const ticket of snapshot) {
      if (!isPendingLocked(ticket)) continue;
      const target = lockedTarget(ticket, scope, cwd);
      if (target) candidates.set(ticket.id, target);
    }
    if (candidates.size === 0) return { probes };

    const liveSessions = await deps.readPiSessions(snapshot);
    const newSessions = [...liveSessions].filter(([session]) => !seenSessions.has(session));
    const observedRunning = new Map([...running, ...newSessions]);
    const excluded = (await deps.loadExcludedRunning?.(observedRunning.values(), snapshot)) ?? [];
    const plan = planTick({
      tickets: [
        ...snapshot.map((ticket) => ({ ...ticket, actionable: candidates.has(ticket.id) })),
        ...excluded,
      ],
      started,
      running: observedRunning,
      max: options.max,
      hasSession: (session) => liveSessions.has(session),
    });
    if (plan.launches.length === 0) return { probes };

    const liveIds = new Set(liveSessions.values());
    const revisions = new Map<string, CandidateRevision>();
    for (const [key, target] of candidates) {
      if (liveIds.has(key)) continue;
      const revision = await locked.readRevision(target);
      if (revision === undefined) probes.set(key, { skip: "ticket revision unavailable" });
      else revisions.set(key, { target, revision });
    }
    if (revisions.size === 0) return { probes };

    const targets = [...revisions.values()].map(({ target }) => target);
    const lookup = await locked.findOwners(targets).catch(() => undefined);
    if (lookup) return { probes, initial: { lookup, revisions } };
    for (const key of revisions.keys())
      probes.set(key, { skip: "lock history lookup unavailable", retry: true });
    return { probes };
  }

  async function probeOwners({ probes, initial }: OwnerScan): Promise<Map<string, OwnerProbe>> {
    if (!locked || !initial) return probes;
    const { lookup, revisions } = initial;
    const inspected = new Map<string, Omit<PreparedLock, "isOwnerFileCurrent">>();
    const ownerInspections =
      process.platform === "win32" ? undefined : new Map<string, OwnerInspection>();
    for (const [key, { target, revision }] of revisions) {
      const owner = lookup.owners.get(`${target.project}/${target.ticketId}`);
      if (
        !owner ||
        !SESSION_ID_PATTERN.test(owner.ownerId) ||
        !isAbsolute(owner.file) ||
        owner.file.includes("\0")
      ) {
        probes.set(key, { skip: "lock owner unknown" });
        continue;
      }
      const busy = busyProbes.get(key);
      if (busy?.ownerId === owner.ownerId && busy.revision === revision && busy.attempts >= 2) {
        probes.set(key, { skip: "lock owner lookup busy" });
        continue;
      }
      const inspectionKey = ownerInspections && JSON.stringify([owner.ownerId, target.cwd]);
      const previousInspection = inspectionKey && ownerInspections?.get(inspectionKey);
      const inspection = previousInspection || locked.inspect(owner.ownerId, target.cwd);
      if (inspectionKey) ownerInspections?.set(inspectionKey, inspection);
      inspected.set(key, { target, revision, owner, inspection });
    }
    if (inspected.size === 0) return probes;

    const targets = [...revisions.values()].map(({ target }) => target);
    const refreshed = await locked.findOwners(targets).catch(() => undefined);
    for (const [key, probe] of inspected) {
      if (!refreshed) {
        probes.set(key, { skip: "lock history lookup unavailable", retry: true });
        continue;
      }
      const { target, owner } = probe;
      const current = refreshed.owners.get(`${target.project}/${target.ticketId}`);
      if (current?.ownerId !== owner.ownerId || current.file !== owner.file) {
        probes.set(key, { skip: "lock history changed since owner lookup", retry: true });
        continue;
      }
      probes.set(key, {
        ...probe,
        isOwnerFileCurrent: () => refreshed.isOwnerFileCurrent(current),
      });
    }
    return probes;
  }

  async function tick(probes: ReadonlyMap<string, OwnerProbe>): Promise<void> {
    const snapshot = await deps.loadSnapshot();
    const liveSessions = await deps.readPiSessions(snapshot);
    const openIds = new Set(
      snapshot.filter((ticket) => ticket.status === "open").map((ticket) => ticket.id),
    );
    for (const [session, id] of liveSessions) {
      if (seenSessions.has(session)) continue;
      seenSessions.add(session);
      started.add(id);
      running.set(session, id);
      if (presentLaunches.delete(id)) continue;
      if (!openIds.has(id)) continue;
      recordDiagnostic(id, "existing-session");
    }

    const skipped = deps.all
      ? await validateCwds(
          snapshot,
          (ticket) =>
            !started.has(ticket.id) &&
            ((openTemplate !== undefined && ticket.actionable) ||
              (isPendingLocked(ticket) && lockedTarget(ticket, scope, cwd) !== undefined)),
          deps.log,
        )
      : undefined;

    const readyLocks = new Map<string, PreparedLock>();
    function isLockedReady(ticket: TicketSnapshot): boolean {
      const { id } = ticket;
      if (skipped?.has(splitTicketKey(id)[0])) return false;
      if (!lockedTarget(ticket, scope, cwd)) {
        skipLock(id, "unsupported locked assignment");
        return false;
      }
      const probe = probes.get(id);
      if (!probe) return false;
      if ("skip" in probe) {
        if (probe.retry) retryLockedLaunch(id, probe.skip);
        else skipLock(id, probe.skip);
        return false;
      }
      const { owner, revision, inspection } = probe;
      if (inspection === "busy") {
        const previous = busyProbes.get(id);
        const isSameProbe = previous?.ownerId === owner.ownerId && previous.revision === revision;
        const attempts = isSameProbe ? previous.attempts + 1 : 1;
        busyProbes.set(id, { ownerId: owner.ownerId, revision, attempts });
        skipLock(id, "lock owner lookup busy");
        return false;
      }
      busyProbes.delete(id);
      if (inspection !== "absent") {
        skipLock(
          id,
          inspection === "present" ? "lock owner present" : "lock owner lookup unavailable",
        );
        return false;
      }
      readyLocks.set(id, probe);
      return true;
    }
    const tickets = snapshot.map((ticket) => ({
      ...ticket,
      actionable: isPendingLocked(ticket)
        ? isLockedReady(ticket)
        : openTemplate !== undefined && ticket.actionable,
    }));
    const excluded = (await deps.loadExcludedRunning?.(running.values(), snapshot)) ?? [];
    const plan = planTick({
      tickets: [...tickets, ...excluded],
      skipped,
      started,
      running,
      max: options.max,
      hasSession: (session) => liveSessions.has(session),
    });
    for (const entry of plan.done) {
      deps.log(`done ${entry.id} status=${entry.status}`);
      running.delete(entry.session);
    }
    for (const entry of plan.incomplete) {
      deps.log(
        `incomplete ${entry.id} status=${entry.status ?? "none"} session exited without close`,
      );
      running.delete(entry.session);
      if (entry.status === "open") recordDiagnostic(entry.id, "session-ended-open");
    }
    for (const id of plan.launches) {
      const name = sessionName(SESSION_NAME_PREFIX, id, deps.all);
      const promptId = deps.all ? splitTicketKey(id)[1] : id;
      const prepared = readyLocks.get(id);
      let prompt: string;
      let assignment: LockedAssignment | undefined;
      if (prepared && locked) {
        const { target, owner, revision } = prepared;
        assignment = { project: target.project, ticketId: target.ticketId, ownerId: owner.ownerId };
        prompt = locked.template.replace("{{ ASSIGNMENT }}", () =>
          JSON.stringify({ ...assignment, ownerSessionFile: owner.file }),
        );
        if ((await locked.readRevision(target)) !== revision) {
          retryLockedLaunch(id, "ticket changed since lock history lookup");
          continue;
        }
        if (!(await prepared.isOwnerFileCurrent())) {
          retryLockedLaunch(id, "lock history changed before launch");
          continue;
        }
      } else {
        prompt = buildPrompt(openTemplate!, promptId);
      }
      const isOpenTicket = assignment === undefined;
      const result = await deps.launch(id, name, prompt, assignment);
      if (typeof result === "string") {
        started.add(id);
        running.set(result, id);
        seenSessions.add(result);
        deps.log(`launched ${id} as ${name}`);
        if (isOpenTicket) recordDiagnostic(id, "launched");
        continue;
      }
      if ("retry" in result) {
        retryLockedLaunch(id, result.retry);
      } else if ("unconfirmed" in result) {
        const attempts = (unconfirmedLaunchAttempts.get(id) ?? 0) + 1;
        unconfirmedLaunchAttempts.set(id, attempts);
        const isRetryable = attempts < MAX_UNCONFIRMED_LAUNCH_ATTEMPTS;
        if (!isRetryable) started.add(id);
        if (isOpenTicket)
          recordDiagnostic(
            id,
            isRetryable ? "launch-unconfirmed" : "launch-abandoned",
            result.detail,
          );
      } else {
        started.add(id);
        if (!isOpenTicket) continue;
        if ("collision" in result) {
          recordDiagnostic(id, "name-collision");
        } else {
          presentLaunches.add(id);
          recordDiagnostic(id, "existing-session");
        }
      }
    }
  }

  let pendingScan: ReturnType<typeof scanOwners> | undefined;
  let lastLoggedError: string | undefined;
  while (true) {
    try {
      pendingScan ??= scanOwners();
      const scan =
        locked && openTemplate !== undefined
          ? await waitForHistory(pendingScan, tickMs())
          : await pendingScan;
      if (scan) pendingScan = undefined;
      const probes = scan ? await probeOwners(scan) : new Map<string, OwnerProbe>();
      if (deps.withTickLock) await deps.withTickLock(() => tick(probes));
      else await tick(probes);
      lastLoggedError = undefined;
      if (!pendingScan) await deps.sleepMs(tickMs());
    } catch (error) {
      const wasBusy = error instanceof DispatchLockBusy;
      if (!wasBusy && !(error instanceof DispatchInventoryUnavailable)) throw error;
      if (!wasBusy) pendingScan = undefined;
      const { message } = error as Error;
      if (lastLoggedError !== message) deps.log(message);
      lastLoggedError = message;
      await deps.sleepMs(tickMs());
    }
  }
}

type PiMuxLaunch =
  | { state: "launched"; instanceId: string }
  | { state: "present" }
  | { state: "collision" }
  | { state: "unknown"; detail: string };

async function startPiMuxSession(input: {
  socket: string;
  project: string;
  id: string;
  name: string;
  cwd: string;
  prompt: string;
  ownerId?: string;
}): Promise<PiMuxLaunch> {
  const { socket, project, id, name, cwd, prompt, ownerId } = input;
  const mode = ownerId === undefined ? ["--dispatch-open-ticket"] : ["--dispatch-ticket", ownerId];
  const args = [...mode, socket, project, id, name, cwd, prompt];
  try {
    const { exitCode, stdout, stderr } = await runPiMuxInspection(args);
    if (exitCode !== 0) {
      const stderrMessage = stderr.trim().replace(/\s*\r?\n\s*/g, " ");
      return {
        state: "unknown",
        detail: stderrMessage || `pi-mux exited with status ${exitCode}`,
      };
    }
    const value = parseInspectionObject(stdout);
    if (!value) return { state: "unknown", detail: "invalid pi-mux response" };
    const fields = Object.keys(value).length;
    if (fields === 1 && (value.state === "present" || value.state === "collision"))
      return { state: value.state };
    if (fields === 2 && value.state === "launched" && isInstanceId(value.instanceId))
      return { state: "launched", instanceId: value.instanceId };
  } catch (error) {
    return { state: "unknown", detail: String(error) };
  }
  return { state: "unknown", detail: "invalid pi-mux response" };
}

export async function dispatchOne(input: {
  project: string;
  id: string;
  validate: () => Promise<void>;
}): Promise<void> {
  const { project, id } = input;
  const target = await dispatchTarget();
  const { socket } = target;
  const template = await Bun.file(dispatchPromptPath).text();
  await withDispatcherLock(target, async () => {
    await input.validate();
    const name = sessionName(SESSION_NAME_PREFIX, `${project}/${id}`, true);
    const launch = {
      socket,
      project,
      id,
      name,
      cwd: process.cwd(),
      prompt: buildPrompt(template, id),
    };
    const result = await startPiMuxSession(launch);
    if (result.state === "present") throw new Error(`ticket already running: ${project}/${id}`);
    if (result.state !== "launched") {
      const detail = result.state === "unknown" ? result.detail : `duplicate session: ${name}`;
      throw new Error(`tmux new-session failed for ${name}: ${detail}`);
    }
  });
}

export async function dispatchWorker(
  options: DispatchOptions,
  loadSnapshot: LoadSnapshot,
  loadExcludedRunning: LoadExcludedRunning,
): Promise<void> {
  async function resolveTarget(): Promise<DispatchTarget> {
    try {
      return await dispatchTarget();
    } catch (error) {
      throw new DispatchInventoryUnavailable((error as Error).message);
    }
  }
  let resolvedTarget: DispatchTarget | undefined;
  async function getSocket(): Promise<string> {
    return (resolvedTarget ??= await resolveTarget()).socket;
  }
  function log(line: string): void {
    const stamped = `[${timestamp()}] ${line}`;
    console.log(stamped);
  }
  function reportSessionFailure(name: string, detail: string): void {
    const message = `tmux new-session failed for ${name}: ${detail}`;
    console.error(message);
    log(message);
  }
  async function launch(
    key: string,
    name: string,
    prompt: string,
    assignment?: LockedAssignment,
  ): Promise<LaunchResult> {
    const [owner, id] = splitTicketKey(key);
    const result = await startPiMuxSession({
      socket: await getSocket(),
      project: owner,
      id,
      name,
      cwd: projectCwd(owner),
      prompt,
      ownerId: assignment?.ownerId,
    });
    if (result.state === "launched") return result.instanceId;
    if (result.state === "present")
      return assignment ? { retry: "lock owner present" } : { present: true };
    if (result.state === "collision") {
      reportSessionFailure(name, `duplicate session: ${name}`);
      return { collision: true };
    }
    if (!assignment) {
      reportSessionFailure(name, result.detail);
      return { unconfirmed: true, detail: result.detail };
    }
    return { retry: `locked launch unavailable: ${result.detail}` };
  }
  const runId = randomUUID();
  try {
    const history = includesStatus(options, "locked") ? new LockHistory() : undefined;
    await run({
      options,
      runId,
      all: true,
      loadSnapshot,
      loadExcludedRunning,
      log,
      withTickLock: async (tick) => {
        const target = await resolveTarget();
        resolvedTarget = target;
        return withDispatcherLock(target, tick);
      },
      readPiSessions: async (snapshot) => readDispatchSessions(await getSocket(), snapshot),
      locked: history
        ? {
            findOwners: (targets) => history.findOwners(targets),
            inspect: inspectOwner,
            readRevision: readTicketRevision,
          }
        : undefined,
      launch,
      recordDiagnostic(entry) {
        if (resolvedTarget === undefined) throw new Error("dispatch target unresolved");
        appendDispatchDiagnostic(resolvedTarget, entry);
      },
      sleepMs: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(message);
    try {
      const target = resolvedTarget ?? (await dispatchTarget());
      appendDispatchDiagnostic(target, {
        time: new Date().toISOString(),
        run: runId,
        reason: "dispatcher-error",
        detail: message,
      });
    } catch (logError) {
      log(`cannot save dispatch diagnostic log: ${(logError as Error).message}`);
    }
    throw error;
  }
}
