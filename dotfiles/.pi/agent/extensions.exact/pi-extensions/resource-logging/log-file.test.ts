import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, it } from "bun:test";
import {
  PREVIOUS_RESOURCE_LOG_FILE,
  RESOURCE_LOG_FILE,
  RESOURCE_LOG_LOCK_FILE,
  RESOURCE_SUMMARY_FILE_PREFIX,
  RESOURCE_SUMMARY_LOCK_FILE,
  RESOURCE_SUMMARY_SUFFIX,
  ResourceLogFile,
  ResourceSummaryLogFile,
} from "./log-file.ts";

const LINE_BYTES = 11;
const MAX_BYTES = LINE_BYTES * 3;
const LINES_PER_FILE = 30;
const PARALLEL_MAX_BYTES = LINE_BYTES * LINES_PER_FILE;
const WRITER_LABELS = ["a", "b", "c"];
const LINES_PER_WRITER = 10;
const PREFILL_LINES = 28;
const SHORT_LOCK_WAIT_MS = 60;
const HOLDER_RELEASE_MS = 100;
const CHILD_TIMEOUT_MS = 15_000;
const SIZE_SAMPLE_INTERVAL_MS = 5;
const FIXTURE_PATH = fileURLToPath(new URL("./log-file.fixture.ts", import.meta.url));
const ALL_FILES = [RESOURCE_LOG_FILE, RESOURCE_LOG_LOCK_FILE, PREVIOUS_RESOURCE_LOG_FILE];

let logsDir: string;

beforeEach(async () => {
  logsDir = await mkdtemp(join(tmpdir(), "pi-resource-log-"));
});

afterEach(async () => {
  await rm(logsDir, { recursive: true, force: true });
});

describe("ResourceLogFile", () => {
  it("creates logs/resources.jsonl on the first append with one line per record", async () => {
    const logFile = new ResourceLogFile(logsDir);

    await logFile.append(['{"pid":1}', '{"pid":2}']);

    assert.equal(
      await readFile(join(logsDir, RESOURCE_LOG_FILE), "utf8"),
      '{"pid":1}\n{"pid":2}\n',
    );
    assert.deepEqual(await sortedEntries(), [RESOURCE_LOG_FILE, RESOURCE_LOG_LOCK_FILE]);
  });

  it("does not create any file for an empty batch", async () => {
    const logFile = new ResourceLogFile(logsDir);

    await logFile.append([]);

    assert.deepEqual(await sortedEntries(), []);
  });

  it("rotates to resources.previous.jsonl before exceeding the limit and keeps only the last one", async () => {
    const logFile = new ResourceLogFile(logsDir, MAX_BYTES);
    const lines = ["a".repeat(10), "b".repeat(10), "c".repeat(10)];

    for (const line of lines) await logFile.append([line]);
    await logFile.append(["d".repeat(10)]);

    assert.equal(
      await readFile(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE), "utf8"),
      `${lines.join("\n")}\n`,
    );
    assert.equal(await readFile(join(logsDir, RESOURCE_LOG_FILE), "utf8"), `${"d".repeat(10)}\n`);

    for (const line of ["e".repeat(10), "f".repeat(10)]) await logFile.append([line]);
    await logFile.append(["g".repeat(10)]);

    assert.equal(
      await readFile(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE), "utf8"),
      `${["d", "e", "f"].map((char) => char.repeat(10)).join("\n")}\n`,
    );
    assert.equal(await readFile(join(logsDir, RESOURCE_LOG_FILE), "utf8"), `${"g".repeat(10)}\n`);
    assert.deepEqual(await sortedEntries(), ALL_FILES);
  });

  it("never lets the current file exceed the limit", async () => {
    const logFile = new ResourceLogFile(logsDir, MAX_BYTES);

    for (let index = 0; index < 20; index++) await logFile.append([`${index}`.padEnd(10, ".")]);

    await assertLogSizesWithin(MAX_BYTES);
  });

  it("rejects a batch that alone exceeds the limit without writing or rotating", async () => {
    const logFile = new ResourceLogFile(logsDir, MAX_BYTES);
    await logFile.append(["a".repeat(10)]);

    await assert.rejects(logFile.append(["b".repeat(MAX_BYTES)]), {
      message: `a sample of ${MAX_BYTES + 1} bytes exceeds the ${MAX_BYTES} byte limit of ${RESOURCE_LOG_FILE}`,
    });

    assert.deepEqual(await readLines(join(logsDir, RESOURCE_LOG_FILE)), ["a".repeat(10)]);
    assert.deepEqual(await sortedEntries(), [RESOURCE_LOG_FILE, RESOURCE_LOG_LOCK_FILE]);
  });

  it("rejects the sample and keeps both logs when the previous log cannot be replaced", async () => {
    const logFile = new ResourceLogFile(logsDir, MAX_BYTES);
    const earlier = ["a".repeat(10), "b".repeat(10), "c".repeat(10)];
    for (const line of earlier) await logFile.append([line]);
    await mkdir(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE));

    await assert.rejects(
      logFile.append(["d".repeat(10)]),
      /cannot keep resources\.previous\.jsonl: .*(EISDIR|EPERM|EACCES|ENOTEMPTY|EEXIST)/,
    );

    assert.equal(
      await readFile(join(logsDir, RESOURCE_LOG_FILE), "utf8"),
      `${earlier.join("\n")}\n`,
    );
    assert.deepEqual(await readdir(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE)), []);
    assert.deepEqual(await sortedEntries(), ALL_FILES);
  });

  it("keeps the limit and every line when two writers in one process append at the same time", async () => {
    const limitBytes = LINE_BYTES * 11;
    const writerA = new ResourceLogFile(logsDir, limitBytes);
    const writerB = new ResourceLogFile(logsDir, limitBytes);
    const linesA = linesOf("a", 10);
    const linesB = linesOf("b", 10);

    await Promise.all([appendOneByOne(writerA, linesA), appendOneByOne(writerB, linesB)]);

    const previous = await readLines(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE));
    const current = await readLines(join(logsDir, RESOURCE_LOG_FILE));
    assert.deepEqual([...previous, ...current].sort(), [...linesA, ...linesB].sort());
    assert.equal(previous.length, 11);
    assert.equal(current.length, 9);
    await assertLogSizesWithin(limitBytes);
    assert.deepEqual(await sortedEntries(), ALL_FILES);
  });

  it("waits for a lock held by another connection and appends after it is released", async () => {
    const holder = holdLockInProcess();
    const logFile = new ResourceLogFile(logsDir, MAX_BYTES);
    const releaseTimer = setTimeout(() => holder.exec("ROLLBACK"), HOLDER_RELEASE_MS);
    const startedAtMs = performance.now();

    try {
      await logFile.append(["a".repeat(10)]);

      assert.ok(performance.now() - startedAtMs >= HOLDER_RELEASE_MS);
      assert.deepEqual(await readLines(join(logsDir, RESOURCE_LOG_FILE)), ["a".repeat(10)]);
    } finally {
      clearTimeout(releaseTimer);
      holder.close();
    }
  });

  it("rejects the sample without writing when the lock stays held longer than the wait", async () => {
    const holder = holdLockInProcess();
    const logFile = new ResourceLogFile(logsDir, MAX_BYTES, SHORT_LOCK_WAIT_MS);

    try {
      await assert.rejects(logFile.append(["a".repeat(10)]), {
        message: `${join(logsDir, RESOURCE_LOG_LOCK_FILE)} is still held by another writer after ${SHORT_LOCK_WAIT_MS} ms`,
      });
    } finally {
      holder.close();
    }

    assert.deepEqual(await sortedEntries(), [RESOURCE_LOG_LOCK_FILE]);
  });
});

describe("ResourceSummaryLogFile", () => {
  it("creates logs/resources-summary-<date>.jsonl on the first append and adds later lines to the same file", async () => {
    const logFile = new ResourceSummaryLogFile(logsDir);

    await logFile.append("2026-01-01", ['{"minute":"2026-01-01T00:00"}']);
    await logFile.append("2026-01-01", ['{"minute":"2026-01-01T00:01"}']);
    await logFile.append("2026-01-02", ['{"minute":"2026-01-02T00:00"}']);

    assert.equal(
      await readFile(summaryPath("2026-01-01"), "utf8"),
      '{"minute":"2026-01-01T00:00"}\n{"minute":"2026-01-01T00:01"}\n',
    );
    assert.equal(
      await readFile(summaryPath("2026-01-02"), "utf8"),
      '{"minute":"2026-01-02T00:00"}\n',
    );
    assert.deepEqual(await sortedEntries(), [
      RESOURCE_SUMMARY_FILE_PREFIX + "2026-01-01" + RESOURCE_SUMMARY_SUFFIX,
      RESOURCE_SUMMARY_FILE_PREFIX + "2026-01-02" + RESOURCE_SUMMARY_SUFFIX,
      RESOURCE_SUMMARY_LOCK_FILE,
    ]);
  });

  it("does not create any file for an empty batch", async () => {
    const logFile = new ResourceSummaryLogFile(logsDir);

    await logFile.append("2026-01-01", []);

    assert.deepEqual(await sortedEntries(), []);
  });

  it("deletes the files older than the 7 days before the date when the date is first written", async () => {
    const dates = ["2025-12-20", "2025-12-24", "2025-12-25", "2025-12-31"];
    for (const date of dates) await writeFile(summaryPath(date), "old\n");
    await writeFile(join(logsDir, RESOURCE_LOG_FILE), "raw\n");
    await writeFile(summaryPath("2025-02-30"), "not a date\n");
    const logFile = new ResourceSummaryLogFile(logsDir);

    await logFile.append("2026-01-01", ['{"minute":"2026-01-01T00:00"}']);

    assert.deepEqual(await sortedEntries(), [
      RESOURCE_SUMMARY_FILE_PREFIX + "2025-02-30" + RESOURCE_SUMMARY_SUFFIX,
      RESOURCE_SUMMARY_FILE_PREFIX + "2025-12-25" + RESOURCE_SUMMARY_SUFFIX,
      RESOURCE_SUMMARY_FILE_PREFIX + "2025-12-31" + RESOURCE_SUMMARY_SUFFIX,
      RESOURCE_SUMMARY_FILE_PREFIX + "2026-01-01" + RESOURCE_SUMMARY_SUFFIX,
      RESOURCE_SUMMARY_LOCK_FILE,
      RESOURCE_LOG_FILE,
    ]);
  });

  it("does not delete older files again when the date already has its file", async () => {
    const logFile = new ResourceSummaryLogFile(logsDir);
    await logFile.append("2026-01-01", ['{"minute":"2026-01-01T00:00"}']);
    await writeFile(summaryPath("2025-12-20"), "old\n");

    await logFile.append("2026-01-01", ['{"minute":"2026-01-01T00:01"}']);

    assert.equal(await readFile(summaryPath("2025-12-20"), "utf8"), "old\n");
  });

  it("does not restore an expired date when another writer delivers a delayed batch", async () => {
    const delayedWriter = new ResourceSummaryLogFile(logsDir);
    const currentWriter = new ResourceSummaryLogFile(logsDir);
    const expiredDate = "2026-01-01";
    const expiredLine = JSON.stringify({ minute: "2026-01-01T23:59" });
    await delayedWriter.append(expiredDate, [expiredLine]);
    await currentWriter.append("2026-01-09", [JSON.stringify({ minute: "2026-01-09T00:00" })]);

    await delayedWriter.append(expiredDate, [expiredLine]);

    await assert.rejects(readFile(summaryPath(expiredDate)), { code: "ENOENT" });
  });

  it("discards a partial trailing line before appending a new batch", async () => {
    const writer = new ResourceSummaryLogFile(logsDir);
    const date = "2026-01-01";
    const first = JSON.stringify({ minute: "2026-01-01T00:00" });
    const next = JSON.stringify({ minute: "2026-01-01T00:02" });
    await writeFile(summaryPath(date), `${first}\n{"image":"${"a".repeat(5000)}`);

    await writer.append(date, [next]);

    assert.deepEqual(await readLines(summaryPath(date)), [first, next]);
  });

  it("keeps both batches when writers open the same new day together", async () => {
    const firstWriter = new ResourceSummaryLogFile(logsDir);
    const secondWriter = new ResourceSummaryLogFile(logsDir);
    const first = JSON.stringify({ minute: "2026-01-01T00:00", sessionId: "s1" });
    const second = JSON.stringify({ minute: "2026-01-01T00:00", sessionId: "s2" });

    await Promise.all([
      firstWriter.append("2026-01-01", [first]),
      secondWriter.append("2026-01-01", [second]),
    ]);

    assert.deepEqual((await readLines(summaryPath("2026-01-01"))).sort(), [first, second]);
  });
});

describe("ResourceLogFile across processes", () => {
  const nodeRuntime = systemNode();
  for (const runtime of [{ name: "Bun", command: process.execPath }, nodeRuntime]) {
    const writersTitle = `keeps every line, the limit, and one rotation when three ${runtime.name} writers start together just below the limit`;
    const holderTitle = `appends again after a ${runtime.name} lock holder is killed`;
    if ("skipReason" in runtime) {
      it.skip(`${writersTitle} (${runtime.skipReason})`, () => {});
      it.skip(`${holderTitle} (${runtime.skipReason})`, () => {});
      continue;
    }
    it(
      writersTitle,
      async () => {
        const prefill = linesOf("p", PREFILL_LINES);
        const logFile = new ResourceLogFile(logsDir, PARALLEL_MAX_BYTES);
        await logFile.append(prefill);
        const writers = WRITER_LABELS.map((label) =>
          launchWriter(runtime.command, label, LINES_PER_WRITER),
        );
        try {
          assert.deepEqual(
            await Promise.all(writers.map((writer) => writer.readLine())),
            WRITER_LABELS.map(() => "ready"),
          );
          for (const writer of writers) writer.send("start");

          const reports = writers.map((writer) => writer.readLines(LINES_PER_WRITER + 1));
          let isFinished = false;
          const allReports = Promise.all(reports).finally(() => {
            isFinished = true;
          });
          void allReports.catch(() => undefined);
          let maxObservedBytes = 0;
          while (!isFinished) {
            maxObservedBytes = Math.max(maxObservedBytes, ...(await logSizes()));
            await delay(SIZE_SAMPLE_INTERVAL_MS);
          }
          const written = (await allReports)
            .flat()
            .filter((line) => line.startsWith("wrote "))
            .map((line) => line.slice("wrote ".length));

          const previous = await readLines(join(logsDir, PREVIOUS_RESOURCE_LOG_FILE));
          const current = await readLines(join(logsDir, RESOURCE_LOG_FILE));
          assert.deepEqual([...previous, ...current].sort(), [...prefill, ...written].sort());
          assert.deepEqual(previous.slice(0, prefill.length), prefill);
          assert.equal(previous.length, LINES_PER_FILE);
          assert.equal(
            current.length,
            PREFILL_LINES + LINES_PER_WRITER * WRITER_LABELS.length - LINES_PER_FILE,
          );
          assert.ok(
            maxObservedBytes <= PARALLEL_MAX_BYTES,
            `largest observed: ${maxObservedBytes}`,
          );
          await assertLogSizesWithin(PARALLEL_MAX_BYTES);
          assert.deepEqual(await sortedEntries(), ALL_FILES);

          const trailing = linesOf("z", 2);
          await logFile.append(trailing);
          const afterExit = await readLines(join(logsDir, RESOURCE_LOG_FILE));
          assert.deepEqual(afterExit.slice(-trailing.length), trailing);
        } finally {
          await Promise.all(writers.map((writer) => writer.stop()));
        }
      },
      CHILD_TIMEOUT_MS,
    );
    it(
      holderTitle,
      async () => {
        const logFile = new ResourceLogFile(logsDir, MAX_BYTES);
        const holder = launchHolder(runtime.command);
        try {
          assert.equal(await holder.readLine(), "holding");
          await assert.rejects(
            new ResourceLogFile(logsDir, MAX_BYTES, SHORT_LOCK_WAIT_MS).append(["a".repeat(10)]),
            /is still held by another writer after 60 ms/,
          );

          await holder.stop();

          await logFile.append(["b".repeat(10)]);
          assert.deepEqual(await readLines(join(logsDir, RESOURCE_LOG_FILE)), ["b".repeat(10)]);
        } finally {
          await holder.stop();
        }
      },
      CHILD_TIMEOUT_MS,
    );
  }
});

interface FixtureChild {
  readLine(): Promise<string>;
  readLines(count: number): Promise<string[]>;
  send(message: string): void;
  stop(): Promise<void>;
}

function launchWriter(command: string, label: string, lineCount: number): FixtureChild {
  return launchFixture(command, [
    "write",
    logsDir,
    String(PARALLEL_MAX_BYTES),
    label,
    String(lineCount),
  ]);
}

function launchHolder(command: string): FixtureChild {
  return launchFixture(command, ["hold", logsDir]);
}

function launchFixture(command: string, args: readonly string[]): FixtureChild {
  const child = spawn(command, [FIXTURE_PATH, ...args], {
    stdio: ["pipe", "pipe", "inherit"],
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  const exited = once(child, "close");
  void exited.catch(() => undefined);
  assert.ok(child.stdin);
  assert.ok(child.stdout);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

  async function readLine(): Promise<string> {
    const line = await lines.next();
    if (line.done) {
      const [code, signal] = await exited;
      throw new Error(`fixture ${args[0]} exited before its next message (${code ?? signal})`);
    }
    return line.value;
  }

  return {
    readLine,
    async readLines(count: number): Promise<string[]> {
      const read: string[] = [];
      for (let index = 0; index < count; index++) read.push(await readLine());
      return read;
    },
    send(message: string): void {
      assert.ok(child.stdin);
      child.stdin.end(`${message}\n`);
    },
    async stop(): Promise<void> {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
}

function systemNode(): { name: string; command: string } | { name: string; skipReason: string } {
  const name = "Node";
  const probe = spawnSync("node", ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.error !== undefined) return { name, skipReason: probe.error.message };
  if (probe.status !== 0) return { name, skipReason: `node --version exited with ${probe.status}` };
  const version = probe.stdout.trim();
  const [major, minor] = version.slice(1).split(".").map(Number);
  const supportsTypeScript =
    major !== undefined &&
    minor !== undefined &&
    (major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18));
  if (!supportsTypeScript)
    return { name, skipReason: `${version} does not strip .ts types by default` };
  return { name, command: "node" };
}

function holdLockInProcess(): DatabaseSync {
  const holder = new DatabaseSync(join(logsDir, RESOURCE_LOG_LOCK_FILE), { timeout: 0 });
  holder.exec("PRAGMA journal_mode = MEMORY");
  holder.exec("BEGIN IMMEDIATE");
  return holder;
}

function linesOf(label: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) => `${label}${index}`.padEnd(10, "."));
}

async function appendOneByOne(logFile: ResourceLogFile, lines: readonly string[]): Promise<void> {
  for (const line of lines) await logFile.append([line]);
}

async function readLines(path: string): Promise<string[]> {
  return (await readFile(path, "utf8")).split("\n").filter((line) => line !== "");
}

async function sortedEntries(): Promise<string[]> {
  return (await readdir(logsDir)).sort();
}

function summaryPath(date: string): string {
  return join(logsDir, `${RESOURCE_SUMMARY_FILE_PREFIX}${date}${RESOURCE_SUMMARY_SUFFIX}`);
}

async function assertLogSizesWithin(limitBytes: number): Promise<void> {
  for (const name of [RESOURCE_LOG_FILE, PREVIOUS_RESOURCE_LOG_FILE]) {
    const { size } = await stat(join(logsDir, name));
    assert.ok(size <= limitBytes, `${name}: ${size}`);
  }
}

async function logSizes(): Promise<number[]> {
  return Promise.all(
    [RESOURCE_LOG_FILE, PREVIOUS_RESOURCE_LOG_FILE].map(async (name) => {
      try {
        return (await stat(join(logsDir, name))).size;
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
        throw error;
      }
    }),
  );
}
