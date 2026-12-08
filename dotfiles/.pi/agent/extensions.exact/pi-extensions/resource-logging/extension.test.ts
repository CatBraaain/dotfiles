import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it, spyOn, type Mock } from "bun:test";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ChildLaunch } from "../agents/child-launch.ts";
import { CHILD_LAUNCHED_EVENT } from "../agents/child-launch.ts";
import {
  SESSION_STATE_EVENT,
  type SessionStateStatus,
} from "../pi-mux-bridge/session-state-tmux.ts";
import resourceLoggingExtension, {
  __resetResourceLoggingState,
  isResourceLoggingActive,
  type ResourceLoggingDependencies,
} from "./extension.ts";
import {
  PREVIOUS_RESOURCE_LOG_FILE,
  RESOURCE_LOG_FILE,
  RESOURCE_SUMMARY_FILE_PREFIX,
  RESOURCE_SUMMARY_SUFFIX,
  ResourceLogFile,
  ResourceSummaryLogFile,
} from "./log-file.ts";
import type { ProcessRow } from "./samples.ts";

const ROOT_PID = 4242;
const CHILD_PID = 200;
const BASH_PID = 300;
const WAIT_TIMEOUT_MS = 5_000;
const SAMPLE_AT = "2026-01-01T00:00:10.000Z";

class FakeWorker extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;

  kill(): boolean {
    this.killed = true;
    return true;
  }

  emitSample(processes: ProcessRow[], at = SAMPLE_AT): void {
    this.stdout.write(`${JSON.stringify({ at, processes })}\n`);
  }
}

type EventHandler = (event: any, ctx: ExtensionContext) => unknown;

interface Harness {
  readonly workers: FakeWorker[];
  readonly launches: Array<[string, number]>;
  readonly logPath: string;
  sessionStart(mode: ExtensionContext["mode"]): Promise<void>;
  sessionShutdown(reason: SessionShutdownReason): Promise<void>;
  sessionState(status: SessionStateStatus): void;
  childLaunch(launch: ChildLaunch): void;
  waitForLines(count: number): Promise<string[]>;
  summaryPath(date: string): string;
  waitForSummaryLines(date: string, count: number): Promise<string[]>;
  close(): Promise<void>;
}

type SessionShutdownReason = "quit" | "reload" | "new" | "resume" | "fork";

let errorSpy: Mock<(message?: unknown, ...args: unknown[]) => void>;

beforeEach(() => {
  __resetResourceLoggingState();
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
  __resetResourceLoggingState();
});

async function createHarness(
  options: {
    platform?: NodeJS.Platform;
    logsDir?: string;
    logFile?: ResourceLogFile;
    summaryFile?: ResourceSummaryLogFile;
  } = {},
): Promise<Harness> {
  const logsDir = options.logsDir ?? (await mkdtemp(join(tmpdir(), "resource-log-ext-")));
  const logFile = options.logFile ?? new ResourceLogFile(logsDir);
  const summaryFile = options.summaryFile ?? new ResourceSummaryLogFile(logsDir);
  const workers: FakeWorker[] = [];
  const launches: Array<[string, number]> = [];
  const handlers = new Map<string, EventHandler[]>();
  const events = createEventBus();
  const pi = {
    on(type: string, handler: EventHandler) {
      handlers.set(type, [...(handlers.get(type) ?? []), handler]);
    },
    events,
  } as unknown as ExtensionAPI;
  const deps: ResourceLoggingDependencies = {
    platform: options.platform ?? "win32",
    workerPath: "/ext/resource-logging/worker.ts",
    rootPid: ROOT_PID,
    logFile,
    summaryFile,
    launchWorker(workerPath, rootPid) {
      launches.push([workerPath, rootPid]);
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as ChildProcess;
    },
  };
  resourceLoggingExtension(pi, deps);
  const logPath = join(logsDir, RESOURCE_LOG_FILE);
  function summaryPath(date: string): string {
    return join(logsDir, `${RESOURCE_SUMMARY_FILE_PREFIX}${date}${RESOURCE_SUMMARY_SUFFIX}`);
  }
  return {
    workers,
    launches,
    logPath,
    async sessionStart(mode) {
      for (const handler of handlers.get("session_start") ?? [])
        await handler({ reason: "startup" }, { mode } as ExtensionContext);
    },
    async sessionShutdown(reason) {
      for (const handler of handlers.get("session_shutdown") ?? [])
        await handler({ reason }, { mode: "tui" } as ExtensionContext);
    },
    sessionState(status) {
      events.emit(SESSION_STATE_EVENT, status);
    },
    childLaunch(launch) {
      events.emit(CHILD_LAUNCHED_EVENT, launch);
    },
    async waitForLines(count) {
      return waitForFileLines(logPath, count);
    },
    summaryPath,
    waitForSummaryLines(date, count) {
      return waitForFileLines(summaryPath(date), count);
    },
    async close() {
      await rm(logsDir, { recursive: true, force: true });
    },
  };
}

async function waitForFileLines(path: string, count: number): Promise<string[]> {
  const deadline = performance.now() + WAIT_TIMEOUT_MS;
  for (;;) {
    const lines = await readLines(path);
    if (lines.length >= count) return lines;
    if (performance.now() > deadline) assert.fail(`timeout waiting for ${count} log lines`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function readLines(path: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return [];
  }
  return text.split("\n").filter((line) => line !== "");
}

function processRow(
  pid: number,
  parentPid: number | null,
  startedAt: string | null = null,
  extra: Partial<ProcessRow> = {},
): ProcessRow {
  return {
    pid,
    parentPid,
    image: pid === ROOT_PID ? "pi.exe" : "node.exe",
    startedAt,
    creationTime: startedAt === null ? null : String(Date.parse(startedAt)),
    cpuMs: 10,
    workingSetBytes: 1000,
    readBytes: 1,
    writeBytes: 2,
    ...extra,
  };
}

function childLaunch(
  childPid: number,
  invocationId: string,
  launchedAt = Date.parse("2026-01-01T00:00:05.000Z"),
): ChildLaunch {
  return { toolName: "subagent", invocationId, launcherPid: ROOT_PID, childPid, launchedAt };
}

describe("resource logging extension", () => {
  it("starts one worker for the pi process when a managed TUI session is confirmed on Windows or Linux", async () => {
    for (const platform of ["win32", "linux"] as const) {
      __resetResourceLoggingState();
      const harness = await createHarness({ platform });
      try {
        await harness.sessionStart("tui");
        await harness.sessionStart("tui");
        harness.sessionState({ sessionId: "s1", state: "waiting-user", managed: true });

        assert.deepEqual(
          harness.launches,
          [["/ext/resource-logging/worker.ts", ROOT_PID]],
          platform,
        );
      } finally {
        await harness.close();
      }
    }
  });

  it("does not start for a JSON-mode session, an unmanaged session, or outside Windows and Linux", async () => {
    const windows = await createHarness();
    const other = await createHarness({ platform: "darwin" });
    try {
      await windows.sessionStart("json");
      windows.sessionState({ sessionId: "s1", state: "waiting-user", managed: true });
      await windows.sessionStart("tui");
      windows.sessionState({ sessionId: "s2", state: "running", managed: false });
      await other.sessionStart("tui");
      other.sessionState({ sessionId: "s3", state: "running", managed: true });

      assert.deepEqual(windows.launches, []);
      assert.deepEqual(other.launches, []);
    } finally {
      await windows.close();
      await other.close();
    }
  });

  it("does not start a second worker on reload and keeps the worker across a session switch", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "waiting-user", managed: true });
      await harness.sessionShutdown("reload");
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "waiting-user", managed: true });
      await harness.sessionShutdown("new");
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s2", state: "waiting-user", managed: true });

      assert.equal(harness.launches.length, 1);
      assert.equal(harness.workers[0]!.killed, false);
    } finally {
      await harness.close();
    }
  });

  it("stops the worker when the session quits", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "waiting-user", managed: true });

      await harness.sessionShutdown("quit");

      assert.equal(harness.workers[0]!.killed, true);
    } finally {
      await harness.close();
    }
  });

  it("reports monitoring as active only while the worker runs", async () => {
    const harness = await createHarness();
    try {
      const beforeStart = isResourceLoggingActive();
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      const whileRunning = isResourceLoggingActive();
      await harness.sessionShutdown("quit");
      harness.workers[0]!.emit("exit", null, "SIGTERM");
      const afterExit = isResourceLoggingActive();

      assert.deepEqual(
        { beforeStart, whileRunning, afterExit },
        { beforeStart: false, whileRunning: true, afterExit: false },
      );
    } finally {
      await harness.close();
    }
  });

  it("writes one line per process with the last observed session ID and phase", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.workers[0]!.emitSample([
        processRow(ROOT_PID, 1, "2025-12-31T00:00:00.000Z"),
        processRow(BASH_PID, ROOT_PID),
      ]);
      const first = await harness.waitForLines(2);
      harness.sessionState({ sessionId: "s1", state: "waiting-user", managed: true });
      harness.workers[0]!.emitSample([processRow(BASH_PID, ROOT_PID)]);
      const second = await harness.waitForLines(3);

      assert.deepEqual(JSON.parse(first[0]!), {
        at: "2026-01-01T00:00:10.000Z",
        sessionId: "s1",
        phase: "running",
        pid: ROOT_PID,
        startedAt: "2025-12-31T00:00:00.000Z",
        image: "pi.exe",
        parentPid: 1,
        cpuMs: 10,
        workingSetBytes: 1000,
        readBytes: 1,
        writeBytes: 2,
        tool: null,
        invocationId: null,
      });
      assert.deepEqual(
        [first[1], second[2]].map((line) => {
          const record = JSON.parse(line!);
          return [record.pid, record.phase, record.startedAt];
        }),
        [
          [BASH_PID, "running", null],
          [BASH_PID, "waiting-user", null],
        ],
      );
      assert.equal(errorSpy.mock.calls.length, 0);
    } finally {
      await harness.close();
    }
  });

  it("tags the launched child pi and its descendants after a child launch notification", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.childLaunch(childLaunch(CHILD_PID, "call-1"));
      harness.workers[0]!.emitSample([
        processRow(ROOT_PID, 1, "2025-12-31T00:00:00.000Z"),
        processRow(CHILD_PID, ROOT_PID, "2026-01-01T00:00:04.000Z"),
        processRow(BASH_PID, CHILD_PID, "2026-01-01T00:00:06.000Z"),
      ]);
      const lines = await harness.waitForLines(3);

      assert.deepEqual(
        lines.map((line) => {
          const record = JSON.parse(line);
          return [record.pid, record.tool, record.invocationId];
        }),
        [
          [ROOT_PID, null, null],
          [CHILD_PID, "subagent", "call-1"],
          [BASH_PID, "subagent", "call-1"],
        ],
      );
    } finally {
      await harness.close();
    }
  });

  it("ignores child launches that arrive while no worker is running", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.childLaunch(childLaunch(CHILD_PID, "call-1"));
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.workers[0]!.emitSample([processRow(CHILD_PID, ROOT_PID, "2026-01-01T00:00:04.000Z")]);
      const lines = await harness.waitForLines(1);

      assert.equal(JSON.parse(lines[0]!).invocationId, null);
    } finally {
      await harness.close();
    }
  });

  it("ignores an event that does not carry a valid child launch", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.childLaunch({
        toolName: "subagent",
        invocationId: "call-1",
        launcherPid: ROOT_PID,
        childPid: String(CHILD_PID),
        launchedAt: Date.now(),
      } as unknown as ChildLaunch);
      harness.workers[0]!.emitSample([processRow(CHILD_PID, ROOT_PID, "2026-01-01T00:00:04.000Z")]);
      const lines = await harness.waitForLines(1);

      assert.equal(JSON.parse(lines[0]!).invocationId, null);
    } finally {
      await harness.close();
    }
  });

  it("reports a worker that cannot start and does not try again", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      harness.workers[0]!.emit("error", new Error("spawn bun ENOENT"));
      await harness.sessionShutdown("new");
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s2", state: "running", managed: true });

      assert.equal(harness.launches.length, 1);
      assert.equal(errorSpy.mock.calls.length, 1);
      assert.match(String(errorSpy.mock.calls[0]![0]), /worker failed to start: spawn bun ENOENT/);
    } finally {
      await harness.close();
    }
  });

  it("reports a spawn failure only once even when an exit event follows", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.workers[0]!.emit("error", new Error("spawn bun ENOENT"));
      harness.workers[0]!.emit("exit", 1, null);

      assert.equal(errorSpy.mock.calls.length, 1);
      assert.match(String(errorSpy.mock.calls[0]![0]), /worker failed to start: spawn bun ENOENT/);
    } finally {
      await harness.close();
    }
  });

  it("ignores a partial line that arrives after the worker is stopped", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      await harness.sessionShutdown("quit");

      harness.workers[0]!.stdout.write('{"at":"2026-01-01T00:00:10.000Z","processes":[{"pid":');
      harness.workers[0]!.stdout.end();
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(errorSpy.mock.calls.length, 0);
      assert.deepEqual(await readLines(harness.logPath), []);
    } finally {
      await harness.close();
    }
  });

  it("restarts the worker on the next managed confirmation after an unexpected exit", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      harness.workers[0]!.stderr.write("fatal: boom");
      harness.workers[0]!.emit("exit", 1, null);
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      assert.equal(harness.launches.length, 2);
      assert.equal(errorSpy.mock.calls.length, 1);
      assert.match(
        String(errorSpy.mock.calls[0]![0]),
        /worker exited unexpectedly \(code 1\): fatal: boom/,
      );
    } finally {
      await harness.close();
    }
  });

  it("keeps the session running when the log file cannot be written", async () => {
    const blocker = await mkdtemp(join(tmpdir(), "resource-log-blocker-"));
    const filePath = join(blocker, "file");
    await writeFile(filePath, "not a directory");
    const harness = await createHarness({
      logsDir: blocker,
      logFile: new ResourceLogFile(join(filePath, "logs")),
    });
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1)]);
      const deadline = performance.now() + WAIT_TIMEOUT_MS;
      while (errorSpy.mock.calls.length === 0 && performance.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(errorSpy.mock.calls.length, 1);
      assert.match(String(errorSpy.mock.calls[0]![0]), /cannot append a sample: .*mkdir/);
      assert.equal(harness.workers[0]!.killed, false);
    } finally {
      await harness.close();
    }
  });

  it("skips the sample when rotation fails and keeps the worker running", async () => {
    const maxBytes = 1_000;
    const previousRecord = JSON.stringify("x".repeat(maxBytes - 3));
    const logsDir = await mkdtemp(join(tmpdir(), "resource-log-rotation-"));
    await writeFile(join(logsDir, RESOURCE_LOG_FILE), `${previousRecord}\n`);
    await mkdir(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE));
    const harness = await createHarness({
      logsDir,
      logFile: new ResourceLogFile(logsDir, maxBytes),
    });
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1)]);
      const deadline = performance.now() + WAIT_TIMEOUT_MS;
      while (errorSpy.mock.calls.length === 0 && performance.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));

      assert.deepEqual(await readLines(harness.logPath), [previousRecord]);
      assert.equal(errorSpy.mock.calls.length, 1);
      assert.match(
        String(errorSpy.mock.calls[0]![0]),
        /cannot append a sample: cannot keep resources\.previous\.jsonl/,
      );
      assert.equal(harness.workers[0]!.killed, false);
    } finally {
      await harness.close();
    }
  });

  it("summarizes the previous minute into the daily summary file when a sample falls in the next minute", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      const startedAt = "2025-12-31T00:00:00.000Z";
      harness.workers[0]!.emitSample(
        [processRow(ROOT_PID, 1, startedAt, { cpuMs: 10, readBytes: 1, writeBytes: 2 })],
        "2026-01-01T00:00:10.000Z",
      );
      harness.workers[0]!.emitSample(
        [
          processRow(ROOT_PID, 1, startedAt, {
            cpuMs: 15,
            readBytes: 4,
            writeBytes: 2,
            workingSetBytes: 2000,
          }),
        ],
        "2026-01-01T00:00:15.000Z",
      );
      assert.deepEqual(await readLines(harness.summaryPath("2026-01-01")), []);
      harness.workers[0]!.emitSample(
        [processRow(ROOT_PID, 1, startedAt, { cpuMs: 25 })],
        "2026-01-01T00:01:10.000Z",
      );
      const lines = await harness.waitForSummaryLines("2026-01-01", 1);
      await harness.waitForLines(3);

      assert.deepEqual(JSON.parse(lines[0]!), {
        minute: "2026-01-01T00:00",
        sessionId: "s1",
        phase: "running",
        image: "pi.exe",
        tool: null,
        cpuMs: 5,
        maxWorkingSetBytes: 2000,
        readBytes: 3,
        writeBytes: 0,
      });
      assert.equal(errorSpy.mock.calls.length, 0);
    } finally {
      await harness.close();
    }
  });

  it("summarizes the current minute when the session quits", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1, "2025-12-31T00:00:00.000Z")]);
      await harness.waitForLines(1);

      await harness.sessionShutdown("quit");

      const lines = await readLines(harness.summaryPath("2026-01-01"));
      assert.deepEqual(
        lines.map((line) => {
          const row = JSON.parse(line);
          return [row.minute, row.cpuMs, row.maxWorkingSetBytes];
        }),
        [["2026-01-01T00:00", null, 1000]],
      );
    } finally {
      await harness.close();
    }
  });

  it("continues a pending minute across an extension reload that keeps the worker", async () => {
    const harness = await createHarness();
    try {
      const status = { sessionId: "s1", state: "running", managed: true } as const;
      const startedAt = "2025-12-31T00:00:00.000Z";
      await harness.sessionStart("tui");
      harness.sessionState(status);
      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1, startedAt)]);
      await harness.waitForLines(1);

      await harness.sessionShutdown("reload");
      await harness.sessionStart("tui");
      harness.sessionState(status);
      harness.workers[0]!.emitSample(
        [processRow(ROOT_PID, 1, startedAt, { cpuMs: 15 })],
        "2026-01-01T00:00:15.000Z",
      );
      await harness.waitForLines(2);
      await harness.sessionShutdown("quit");

      const lines = await readLines(harness.summaryPath("2026-01-01"));
      assert.deepEqual(
        lines.map((line) => JSON.parse(line).cpuMs),
        [5],
      );
    } finally {
      await harness.close();
    }
  });

  it("finishes quitting without waiting indefinitely for a stalled summary writer", async () => {
    const logsDir = await mkdtemp(join(tmpdir(), "resource-log-stalled-"));
    const summaryFile = new ResourceSummaryLogFile(logsDir);
    const append = spyOn(summaryFile, "append").mockImplementation(() => new Promise(() => {}));
    const harness = await createHarness({ logsDir, summaryFile });
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1)]);
      await harness.waitForLines(1);

      await harness.sessionShutdown("quit");

      assert.equal(append.mock.calls.length, 1);
      assert.match(String(errorSpy.mock.calls[0]?.[0]), /gave up waiting for summary writes/);
    } finally {
      append.mockRestore();
      await harness.close();
    }
  });

  it("writes no summary when the session quits before any sample", async () => {
    const harness = await createHarness();
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });

      await harness.sessionShutdown("quit");

      assert.deepEqual(await readLines(harness.summaryPath("2026-01-01")), []);
      assert.equal(errorSpy.mock.calls.length, 0);
    } finally {
      await harness.close();
    }
  });

  it("summarizes samples that the raw log could not save", async () => {
    const blocker = await mkdtemp(join(tmpdir(), "resource-log-blocker-"));
    await writeFile(join(blocker, "file"), "not a directory");
    const harness = await createHarness({
      logsDir: blocker,
      logFile: new ResourceLogFile(join(blocker, "file", "logs")),
    });
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1)]);
      const deadline = performance.now() + WAIT_TIMEOUT_MS;
      while (errorSpy.mock.calls.length === 0 && performance.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));

      await harness.sessionShutdown("quit");

      assert.match(String(errorSpy.mock.calls[0]![0]), /cannot append a sample/);
      assert.equal(errorSpy.mock.calls.length, 1);
      assert.deepEqual(await readLines(harness.logPath), []);
      const lines = await readLines(harness.summaryPath("2026-01-01"));
      assert.deepEqual(
        lines.map((line) => {
          const row = JSON.parse(line);
          return [row.minute, row.sessionId, row.maxWorkingSetBytes];
        }),
        [["2026-01-01T00:00", "s1", 1000]],
      );
    } finally {
      await harness.close();
    }
  });

  it("keeps the session running when the summary file cannot be written", async () => {
    const blocker = await mkdtemp(join(tmpdir(), "resource-log-blocker-"));
    await writeFile(join(blocker, "file"), "not a directory");
    const harness = await createHarness({
      logsDir: blocker,
      summaryFile: new ResourceSummaryLogFile(join(blocker, "file", "logs")),
    });
    try {
      await harness.sessionStart("tui");
      harness.sessionState({ sessionId: "s1", state: "running", managed: true });
      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1)]);
      harness.workers[0]!.emitSample([processRow(ROOT_PID, 1)], "2026-01-01T00:01:10.000Z");
      const deadline = performance.now() + WAIT_TIMEOUT_MS;
      while (errorSpy.mock.calls.length === 0 && performance.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));

      assert.equal(errorSpy.mock.calls.length, 1);
      assert.match(String(errorSpy.mock.calls[0]![0]), /cannot write a summary: .*mkdir/);
      assert.equal(harness.workers[0]!.killed, false);
      await harness.waitForLines(2);
    } finally {
      await harness.close();
    }
  });
});
