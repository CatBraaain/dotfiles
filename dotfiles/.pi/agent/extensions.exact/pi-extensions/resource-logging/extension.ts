import { type ChildProcess, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CHILD_LAUNCHED_EVENT, parseChildLaunch } from "../agents/child-launch.ts";
import {
  SESSION_STATE_EVENT,
  type SessionState,
  type SessionStateStatus,
} from "../pi-mux-bridge/session-state-tmux.ts";
import { LOCK_WAIT_MAX_MS, ResourceLogFile, ResourceSummaryLogFile } from "./log-file.ts";
import {
  buildRecords,
  parseWorkerSample,
  type InvocationAssignments,
  type ObservedSession,
  type ResourceRecord,
  type WorkerSample,
} from "./samples.ts";
import {
  addSample,
  emptySummary,
  pendingRows,
  type MinuteSummary,
  type SummaryRow,
} from "./summary.ts";

const STATE_KEY = Symbol.for("pi-extensions.resource-logging");
const WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "worker.ts");
const STDERR_TAIL_BYTES = 512;
const STDERR_PREFIX = "[resource-log]";
const SUMMARY_SHUTDOWN_WAIT_MS = LOCK_WAIT_MAX_MS;
const SUPPORTED_PLATFORMS: readonly NodeJS.Platform[] = ["win32", "linux"];

const SESSION_STATES: readonly SessionState[] = [
  "running",
  "compacting",
  "waiting-approval",
  "waiting-user",
];

export interface ResourceLoggingDependencies {
  readonly platform: NodeJS.Platform;
  readonly workerPath: string;
  readonly rootPid: number;
  readonly logFile: ResourceLogFile;
  readonly summaryFile: ResourceSummaryLogFile;
  readonly launchWorker: (workerPath: string, rootPid: number) => ChildProcess;
}

interface WorkerHandle {
  readonly child: ChildProcess;
  exited: boolean;
  stopped: boolean;
  stderrTail: Buffer;
}

interface LoggingState {
  isTui: boolean;
  session: ObservedSession | undefined;
  worker: WorkerHandle | undefined;
  spawnFailed: boolean;
  reportedInvalidLine: boolean;
  assignments: InvocationAssignments;
  summary: MinuteSummary;
  writes: Promise<void>;
  summaryWrites: Promise<void>;
}

type SharedGlobal = typeof globalThis & { [STATE_KEY]?: LoggingState };

export default function resourceLoggingExtension(
  pi: ExtensionAPI,
  deps: ResourceLoggingDependencies = defaultDependencies(),
): void {
  const state = loggingState();
  pi.on("session_start", (_event, ctx) => {
    state.isTui = ctx.mode === "tui";
  });
  pi.events.on(SESSION_STATE_EVENT, (data) => {
    const status = parseSessionStateStatus(data);
    if (status === null) return;
    state.session = { sessionId: status.sessionId, phase: status.state };
    if (status.managed && state.isTui) ensureWorker(state, deps);
  });
  pi.events.on(CHILD_LAUNCHED_EVENT, (data) => {
    const launch = parseChildLaunch(data);
    if (launch !== null && isWorkerRunning(state))
      state.assignments = {
        ...state.assignments,
        launches: [...state.assignments.launches, launch],
      };
  });
  pi.on("session_shutdown", async (event) => {
    if (event?.reason !== "quit") return;
    stopWorker(state);
    writeSummary(state, deps, pendingRows(state.summary));
    state.summary = emptySummary();
    await waitForSummaryWrites(state.summaryWrites);
  });
}

export function __resetResourceLoggingState(): void {
  delete (globalThis as SharedGlobal)[STATE_KEY];
}

export function isResourceLoggingActive(): boolean {
  return isWorkerRunning(loggingState());
}

function defaultDependencies(): ResourceLoggingDependencies {
  const logsDir = join(getAgentDir(), "logs");
  return {
    platform: process.platform,
    workerPath: WORKER_PATH,
    rootPid: process.pid,
    logFile: new ResourceLogFile(logsDir),
    summaryFile: new ResourceSummaryLogFile(logsDir),
    launchWorker: (workerPath, rootPid) =>
      spawn("bun", [workerPath, String(rootPid)], {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }),
  };
}

function loggingState(): LoggingState {
  const shared = globalThis as SharedGlobal;
  return (shared[STATE_KEY] ??= {
    isTui: false,
    session: undefined,
    worker: undefined,
    spawnFailed: false,
    reportedInvalidLine: false,
    assignments: { launches: [], invocations: new Map() },
    summary: emptySummary(),
    writes: Promise.resolve(),
    summaryWrites: Promise.resolve(),
  });
}

function ensureWorker(state: LoggingState, deps: ResourceLoggingDependencies): void {
  if (!SUPPORTED_PLATFORMS.includes(deps.platform) || state.spawnFailed || isWorkerRunning(state))
    return;
  const child = deps.launchWorker(deps.workerPath, deps.rootPid);
  const worker: WorkerHandle = {
    child,
    exited: false,
    stopped: false,
    stderrTail: Buffer.alloc(0),
  };
  state.worker = worker;
  child.once("error", (error) => {
    if (worker.exited) return;
    worker.exited = true;
    state.spawnFailed = true;
    report(`worker failed to start: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    if (worker.exited) return;
    worker.exited = true;
    if (worker.stopped) return;
    const detail = worker.stderrTail.toString("utf8").trim();
    report(
      `worker exited unexpectedly (${signal ?? `code ${code ?? "unknown"}`})${detail ? `: ${detail}` : ""}`,
    );
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    worker.stderrTail = Buffer.concat([worker.stderrTail, chunk]).subarray(-STDERR_TAIL_BYTES);
  });
  if (child.stdout) {
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) =>
      receiveSample(state, deps, worker, line),
    );
  }
}

function isWorkerRunning(state: LoggingState): boolean {
  return state.worker !== undefined && !state.worker.exited;
}

function stopWorker(state: LoggingState): void {
  const worker = state.worker;
  if (worker === undefined || worker.exited) return;
  worker.stopped = true;
  worker.child.kill();
}

function receiveSample(
  state: LoggingState,
  deps: ResourceLoggingDependencies,
  worker: WorkerHandle,
  line: string,
): void {
  if (worker.stopped) return;
  const sample = parseWorkerSample(line);
  if (sample === null) {
    if (!state.reportedInvalidLine) report("ignored an invalid worker line");
    state.reportedInvalidLine = true;
    return;
  }
  const session = state.session;
  if (session === undefined) return;
  const outcome = buildRecords(sample, session, state.assignments);
  state.assignments = outcome.assignments;
  state.writes = state.writes
    .then(() => deps.logFile.append(outcome.records.map((record) => JSON.stringify(record))))
    .catch((error: unknown) => report(`cannot append a sample: ${describeError(error)}`));
  summarizeSample(state, deps, sample, outcome.records);
}

function summarizeSample(
  state: LoggingState,
  deps: ResourceLoggingDependencies,
  sample: WorkerSample,
  records: readonly ResourceRecord[],
): void {
  try {
    const { summary, flushed } = addSample(state.summary, sample, records);
    state.summary = summary;
    writeSummary(state, deps, flushed);
  } catch (error: unknown) {
    state.summary = { ...state.summary, previous: new Map() };
    report(`cannot summarize a sample: ${describeError(error)}`);
  }
}

function writeSummary(
  state: LoggingState,
  deps: ResourceLoggingDependencies,
  rows: readonly SummaryRow[],
): void {
  if (rows.length === 0) return;
  const date = rows[0]!.minute.slice(0, 10);
  state.summaryWrites = state.summaryWrites
    .then(() =>
      deps.summaryFile.append(
        date,
        rows.map((row) => JSON.stringify(row)),
      ),
    )
    .catch((error: unknown) => report(`cannot write a summary: ${describeError(error)}`));
}

async function waitForSummaryWrites(writes: Promise<void>): Promise<void> {
  const timeout = new AbortController();
  try {
    const finished = await Promise.race([
      writes.then(() => true),
      delay(SUMMARY_SHUTDOWN_WAIT_MS, false, { signal: timeout.signal }),
    ]);
    if (!finished)
      report(`gave up waiting for summary writes after ${SUMMARY_SHUTDOWN_WAIT_MS} ms`);
  } finally {
    timeout.abort();
  }
}

function parseSessionStateStatus(data: unknown): SessionStateStatus | null {
  if (!isRecord(data)) return null;
  const { sessionId, state, managed } = data;
  if (typeof sessionId !== "string" || !isSessionState(state) || typeof managed !== "boolean")
    return null;
  return { sessionId, state, managed };
}

function isSessionState(value: unknown): value is SessionState {
  return (SESSION_STATES as readonly unknown[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function report(message: string): void {
  console.error(`${STDERR_PREFIX} ${message}`);
}
