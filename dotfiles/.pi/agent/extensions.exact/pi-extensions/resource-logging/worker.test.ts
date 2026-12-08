import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "bun:test";
import {
  LinuxProcessApi,
  parseIoCounters,
  parseStatLine,
  readProcfsUnits,
} from "./linux-process.ts";
import type { WorkerSample } from "./samples.ts";
import {
  buildSample,
  createProcessApi,
  fileTimeToIso,
  SAMPLE_INTERVAL_MS,
  selectSubtree,
  type ProcessTableEntry,
} from "./worker.ts";

const ROOT_PID = 10;
const SHELL_PID = 20;
const CHILD_PI_PID = 30;
const BASH_PID = 40;
const UNRELATED_PID = 50;

const FILETIME_EPOCH_OFFSET = 11_644_473_600_000_000_0n;
const FILETIME_TICKS_PER_MILLISECOND = 10_000n;

function entry(pid: number, parentPid: number, image = "node.exe"): ProcessTableEntry {
  return { pid, parentPid, image };
}

function creationTimes(table: Record<number, string>): (pid: number) => bigint | null {
  return (pid) => {
    const ticks = table[pid];
    return ticks === undefined ? null : BigInt(ticks);
  };
}

function fileTime(iso: string): string {
  return (
    BigInt(Date.parse(iso)) * FILETIME_TICKS_PER_MILLISECOND +
    FILETIME_EPOCH_OFFSET
  ).toString();
}

describe("selectSubtree", () => {
  it("returns nothing when the root process is absent", () => {
    const subtree = selectSubtree([entry(SHELL_PID, 1)], ROOT_PID, creationTimes({}));

    assert.deepEqual(subtree, []);
  });

  it("selects the root and every descendant confirmed by the parent PID", () => {
    const table = [
      entry(SHELL_PID, 1),
      entry(ROOT_PID, SHELL_PID),
      entry(CHILD_PI_PID, ROOT_PID),
      entry(BASH_PID, CHILD_PI_PID),
      entry(UNRELATED_PID, SHELL_PID),
    ];
    const created = creationTimes({
      [SHELL_PID]: "100",
      [ROOT_PID]: "200",
      [CHILD_PI_PID]: "300",
      [BASH_PID]: "400",
      [UNRELATED_PID]: "500",
    });

    const subtree = selectSubtree(table, ROOT_PID, created);

    assert.deepEqual(
      subtree.map((process) => process.pid),
      [ROOT_PID, CHILD_PI_PID, BASH_PID],
    );
  });

  it("drops a process that was created before the parent its PID points to", () => {
    const table = [entry(ROOT_PID, SHELL_PID), entry(BASH_PID, ROOT_PID)];
    const created = creationTimes({ [ROOT_PID]: "300", [BASH_PID]: "200" });

    const subtree = selectSubtree(table, ROOT_PID, created);

    assert.deepEqual(
      subtree.map((process) => process.pid),
      [ROOT_PID],
    );
  });

  it("keeps a descendant whose creation time cannot be read", () => {
    const table = [entry(ROOT_PID, SHELL_PID), entry(BASH_PID, ROOT_PID)];
    const created = creationTimes({ [ROOT_PID]: "300" });

    const subtree = selectSubtree(table, ROOT_PID, created);

    assert.deepEqual(
      subtree.map((process) => process.pid),
      [ROOT_PID, BASH_PID],
    );
  });

  it("drops a process whose PID was reused between the table and the metrics reads, with the path below it", () => {
    const table = [
      entry(ROOT_PID, SHELL_PID),
      { ...entry(CHILD_PI_PID, ROOT_PID), creationTime: 300n },
      entry(BASH_PID, CHILD_PI_PID),
    ];
    const created = creationTimes({
      [ROOT_PID]: "200",
      [CHILD_PI_PID]: "350",
      [BASH_PID]: "400",
    });

    const subtree = selectSubtree(table, ROOT_PID, created);

    assert.deepEqual(
      subtree.map((process) => process.pid),
      [ROOT_PID],
    );
  });

  it("returns nothing when the root PID was reused between the table and the metrics reads", () => {
    const table = [{ ...entry(ROOT_PID, SHELL_PID), creationTime: 200n }];

    const subtree = selectSubtree(table, ROOT_PID, creationTimes({ [ROOT_PID]: "250" }));

    assert.deepEqual(subtree, []);
  });

  it("keeps a process that exited after the table read and records its metrics as null", () => {
    const table = [
      entry(ROOT_PID, SHELL_PID),
      { ...entry(BASH_PID, ROOT_PID), creationTime: 400n },
    ];
    const created = creationTimes({ [ROOT_PID]: "200" });
    const metricsOf = (pid: number) =>
      pid === ROOT_PID
        ? {
            creationTime: 200n,
            startedAt: null,
            cpuMs: 1,
            workingSetBytes: null,
            readBytes: null,
            writeBytes: null,
          }
        : null;

    const sample = buildSample(
      "2026-01-01T00:00:00.000Z",
      selectSubtree(table, ROOT_PID, created),
      metricsOf,
    );

    assert.deepEqual(
      sample.processes.map((process) => [process.pid, process.creationTime, process.cpuMs]),
      [
        [ROOT_PID, "200", 1],
        [BASH_PID, null, null],
      ],
    );
  });

  it("does not loop on a cyclic parent reference", () => {
    const table = [entry(ROOT_PID, BASH_PID), entry(BASH_PID, ROOT_PID)];
    const created = creationTimes({ [ROOT_PID]: "300", [BASH_PID]: "400" });

    const subtree = selectSubtree(table, ROOT_PID, created);

    assert.deepEqual(
      subtree.map((process) => process.pid),
      [ROOT_PID, BASH_PID],
    );
  });
});

describe("buildSample", () => {
  it("converts the metrics of each process into a row with nulls for unreadable values", () => {
    const created =
      BigInt(Date.parse("2026-01-01T00:00:00.000Z")) * FILETIME_TICKS_PER_MILLISECOND +
      FILETIME_EPOCH_OFFSET;

    const sample = buildSample(
      "2026-01-01T00:00:05.000Z",
      [entry(ROOT_PID, SHELL_PID, "pi.exe"), entry(BASH_PID, ROOT_PID, "bash.exe")],
      (pid) =>
        pid === ROOT_PID
          ? {
              creationTime: created,
              startedAt: "2026-01-01T00:00:00.000Z",
              cpuMs: 1500,
              workingSetBytes: null,
              readBytes: 1024,
              writeBytes: 0,
            }
          : null,
    );

    assert.equal(sample.at, "2026-01-01T00:00:05.000Z");
    assert.deepEqual(sample.processes, [
      {
        pid: ROOT_PID,
        parentPid: SHELL_PID,
        image: "pi.exe",
        startedAt: "2026-01-01T00:00:00.000Z",
        creationTime: created.toString(),
        cpuMs: 1500,
        workingSetBytes: null,
        readBytes: 1024,
        writeBytes: 0,
      },
      {
        pid: BASH_PID,
        parentPid: ROOT_PID,
        image: "bash.exe",
        startedAt: null,
        creationTime: null,
        cpuMs: null,
        workingSetBytes: null,
        readBytes: null,
        writeBytes: null,
      },
    ]);
  });
});

describe("fileTimeToIso", () => {
  it("converts a FILETIME into an ISO 8601 UTC time in milliseconds", () => {
    assert.equal(
      fileTimeToIso(BigInt(fileTime("2026-01-01T00:00:00.000Z"))),
      "2026-01-01T00:00:00.000Z",
    );
  });

  it("returns null for a zero time", () => {
    assert.equal(fileTimeToIso(0n), null);
  });
});

describe("createProcessApi", () => {
  it("returns no API on a platform other than Windows and Linux", () => {
    assert.equal(createProcessApi("darwin"), null);
  });

  it.skipIf(process.platform !== "linux")("reads procfs on Linux", () => {
    assert.ok(createProcessApi("linux") instanceof LinuxProcessApi);
  });
});

const WORKER_PATH = fileURLToPath(new URL("./worker.ts", import.meta.url));
const WAIT_FOR_LINE_MS = 5_000;
const WORKLOAD_DURATION_MS = 4_000;
const WORKLOAD_ANNOUNCE_AFTER_MS = 300;
const WORKLOAD_RSS_BYTES = 64 * 1024 * 1024;
const WORKLOAD_MIN_CPU_MS = 50;
const WORKLOAD_MIN_IO_BYTES = 1024 * 1024;
const ROLE_COUNT = 3;
const ARGV_SECRET = "ARGV_SECRET_7f3a";
const ENV_SECRET = "ENV_SECRET_9c1d";
const PROCESS_ROW_KEYS = [
  "pid",
  "parentPid",
  "image",
  "startedAt",
  "creationTime",
  "cpuMs",
  "workingSetBytes",
  "readBytes",
  "writeBytes",
];

const WORKLOAD_SOURCE = `
import { spawn } from "node:child_process";
import { openSync, readSync, writeSync } from "node:fs";

const [role, durationMsText] = process.argv.slice(2);
const durationMs = Number(durationMsText);
const script = process.argv[1];
const stdio = ["ignore", "inherit", "inherit"];
if (role === "root") spawn(process.execPath, [script, "child", durationMsText], { stdio });
if (role === "child") {
  spawn(process.execPath, [script, "grandchild", durationMsText, "--secret=${ARGV_SECRET}"], {
    stdio,
    env: { ...process.env, RESOURCE_LOG_SECRET: "${ENV_SECRET}" },
  });
}
const buffer = Buffer.alloc(${WORKLOAD_RSS_BYTES});
buffer.fill(1);
const devnull = openSync("/dev/null", "w");
const devzero = openSync("/dev/zero", "r");
const chunk = Buffer.alloc(64 * 1024);
const deadline = Date.now() + durationMs;
const announceAt = Date.now() + ${WORKLOAD_ANNOUNCE_AFTER_MS};
let announced = false;
while (Date.now() < deadline) {
  for (let i = 0; i < 16; i++) {
    readSync(devzero, chunk, 0, chunk.length, null);
    writeSync(devnull, chunk, 0, chunk.length);
  }
  for (let i = 0; i < buffer.length; i += 4096) buffer[i] = i;
  const burnUntil = Date.now() + 10;
  while (Date.now() < burnUntil) {}
  if (!announced && Date.now() >= announceAt) {
    announced = true;
    console.log(JSON.stringify({ role, pid: process.pid, parentPid: process.ppid }));
  }
}
`;

interface WorkloadRole {
  role: string;
  pid: number;
  parentPid: number;
}

class WorkerRun {
  readonly lines: string[] = [];
  stderr = "";
  readonly child: ChildProcess;

  constructor(rootPid: number) {
    this.child = spawn(process.execPath, [WORKER_PATH, String(rootPid)], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    createInterface({ input: this.child.stdout!, crlfDelay: Infinity }).on("line", (line) =>
      this.lines.push(line),
    );
    this.child.stderr!.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString();
    });
  }

  get isRunning(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  async firstLine(): Promise<string> {
    await this.waitFor(() => this.lines.length > 0 || !this.isRunning);
    assert.notEqual(
      this.lines[0],
      undefined,
      `the worker produced no line (${describeExit(this.child)}): ${this.stderr}`,
    );
    return this.lines[0]!;
  }

  async exitedWithin(
    timeoutMs: number,
  ): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    await this.waitFor(() => !this.isRunning, timeoutMs);
    assert.equal(
      this.isRunning,
      false,
      `the worker kept running for ${timeoutMs} ms: ${this.stderr}`,
    );
    return { code: this.child.exitCode, signal: this.child.signalCode };
  }

  private async waitFor(isDone: () => boolean, timeoutMs = WAIT_FOR_LINE_MS): Promise<void> {
    const deadline = performance.now() + timeoutMs;
    while (!isDone() && performance.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
  }

  kill(): void {
    if (this.isRunning) this.child.kill("SIGKILL");
  }
}

function collectRoles(child: ChildProcess): Promise<WorkloadRole[]> {
  return new Promise((resolve, reject) => {
    const roles: WorkloadRole[] = [];
    const timer = setTimeout(
      () => reject(new Error(`timeout waiting for the workload roles: ${JSON.stringify(roles)}`)),
      WAIT_FOR_LINE_MS,
    );
    createInterface({ input: child.stdout!, crlfDelay: Infinity }).on("line", (line) => {
      roles.push(JSON.parse(line) as WorkloadRole);
      if (roles.length === ROLE_COUNT) {
        clearTimeout(timer);
        resolve(roles);
      }
    });
  });
}

function describeExit(child: ChildProcess): string {
  return child.signalCode ?? `code ${child.exitCode ?? "unknown"}`;
}

function killQuietly(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!isMissingProcessError(error)) throw error;
  }
}

function isMissingProcessError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ESRCH";
}

describe.skipIf(process.platform !== "linux")("worker on Linux", () => {
  let workloadPath: string;
  let workloadDir: string;

  beforeAll(async () => {
    workloadDir = await mkdtemp(join(tmpdir(), "resource-log-worker-"));
    workloadPath = join(workloadDir, "workload.ts");
    await writeFile(workloadPath, WORKLOAD_SOURCE);
  });

  afterAll(async () => {
    await rm(workloadDir, { recursive: true, force: true });
  });

  it("samples the root with its child and grandchild from /proc, excluding exited and unrelated processes, without leaking argv or env", async () => {
    const root = spawn(process.execPath, [workloadPath, "root", String(WORKLOAD_DURATION_MS)], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    const roles = await collectRoles(root);
    const exitedPid = spawnSync(process.execPath, ["-e", "0"]).pid!;
    const worker = new WorkerRun(root.pid!);
    try {
      const line = await worker.firstLine();
      const sample = JSON.parse(line) as WorkerSample;
      const rowsByPid = new Map(sample.processes.map((row) => [row.pid, row]));
      const units = readProcfsUnits()!;

      assert.deepEqual([...rowsByPid.keys()].sort(), roles.map((role) => role.pid).sort(), line);
      assert.equal(rowsByPid.has(exitedPid), false, line);
      for (const role of roles) {
        const row = rowsByPid.get(role.pid)!;
        const stat = parseStatLine(readFileSync(`/proc/${role.pid}/stat`, "utf8"))!;
        const ioText = readFileSync(`/proc/${role.pid}/io`, "utf8");
        const io = parseIoCounters(ioText)!;
        const directCpuMs = Number(
          ((stat.userTicks + stat.systemTicks) * 1000n) / BigInt(units.clockTicksPerSecond),
        );
        const storageReadBytes = Number(/^read_bytes: (\d+)$/m.exec(ioText)![1]);
        const context = `pid ${role.pid}: ${JSON.stringify(row)}`;

        assert.equal(row.parentPid, role.parentPid, context);
        assert.equal(row.image, "bun", context);
        assert.ok(row.creationTime !== null && /^\d+$/.test(row.creationTime), context);
        assert.ok(
          row.startedAt !== null && Date.parse(row.startedAt) <= Date.parse(sample.at),
          context,
        );
        assert.ok(
          WORKLOAD_MIN_CPU_MS <= row.cpuMs! && row.cpuMs! <= directCpuMs,
          `${context}, /proc CPU ${directCpuMs} ms`,
        );
        assert.ok(row.workingSetBytes! >= WORKLOAD_RSS_BYTES, context);
        assert.ok(
          WORKLOAD_MIN_IO_BYTES <= row.readBytes! && row.readBytes! <= Number(io.readChars),
          `${context}, /proc rchar ${io.readChars}`,
        );
        assert.ok(
          WORKLOAD_MIN_IO_BYTES <= row.writeBytes! && row.writeBytes! <= Number(io.writeChars),
          `${context}, /proc wchar ${io.writeChars}`,
        );
        assert.ok(
          row.readBytes! > storageReadBytes,
          `${context}, /proc read_bytes ${storageReadBytes}`,
        );
      }
      assert.equal(line.includes(ARGV_SECRET) || line.includes(ENV_SECRET), false, line);
      assert.deepEqual(Object.keys(sample.processes[0]!).sort(), PROCESS_ROW_KEYS.toSorted());
    } finally {
      worker.kill();
      for (const role of roles) killQuietly(role.pid);
    }
  });

  it("exits when its stdin closes", async () => {
    const worker = new WorkerRun(process.pid);
    try {
      await worker.firstLine();
      worker.child.stdin!.end();

      assert.deepEqual(await worker.exitedWithin(WAIT_FOR_LINE_MS), {
        code: 0,
        signal: null,
      });
    } finally {
      worker.kill();
    }
  });

  it("exits after the root process exits", async () => {
    const root = spawn(process.execPath, [workloadPath, "leaf", "300"], { stdio: "ignore" });
    const worker = new WorkerRun(root.pid!);
    try {
      await worker.firstLine();

      assert.deepEqual(await worker.exitedWithin(SAMPLE_INTERVAL_MS + WAIT_FOR_LINE_MS), {
        code: 0,
        signal: null,
      });
    } finally {
      worker.kill();
      root.kill("SIGKILL");
    }
  }, 15_000);
});
