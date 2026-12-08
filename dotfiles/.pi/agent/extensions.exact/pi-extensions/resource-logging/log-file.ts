import {
  appendFile,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export const RESOURCE_LOG_FILE = "resources.jsonl";
export const PREVIOUS_RESOURCE_LOG_FILE = "resources.previous.jsonl";
export const RESOURCE_LOG_LOCK_FILE = "resources.lock.sqlite3";
export const MAX_RESOURCE_LOG_BYTES = 8 * 1024 * 1024;
export const RESOURCE_SUMMARY_FILE_PREFIX = "resources-summary-";
export const RESOURCE_SUMMARY_SUFFIX = ".jsonl";
export const RESOURCE_SUMMARY_LOCK_FILE = "resources-summary.lock.sqlite3";
export const LOCK_WAIT_MAX_MS = 2_000;

const SUMMARY_RETENTION_DAYS = 7;
const UTC_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SUMMARY_RETENTION_MS = SUMMARY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const TAIL_SCAN_BYTES = 4096;
const LINE_FEED_BYTE = "\n".charCodeAt(0);
const LOCK_RETRY_DELAY_MS = 25;
const SQLITE_BUSY = 5;

export class ResourceLogFile {
  readonly logsDir: string;
  readonly maxBytes: number;
  readonly lockWaitMaxMs: number;
  private readonly currentPath: string;
  private readonly previousPath: string;
  private readonly lockPath: string;

  constructor(
    logsDir: string,
    maxBytes = MAX_RESOURCE_LOG_BYTES,
    lockWaitMaxMs = LOCK_WAIT_MAX_MS,
  ) {
    this.logsDir = logsDir;
    this.maxBytes = maxBytes;
    this.lockWaitMaxMs = lockWaitMaxMs;
    this.currentPath = join(logsDir, RESOURCE_LOG_FILE);
    this.previousPath = join(logsDir, PREVIOUS_RESOURCE_LOG_FILE);
    this.lockPath = join(logsDir, RESOURCE_LOG_LOCK_FILE);
  }

  async append(lines: readonly string[]): Promise<void> {
    if (lines.length === 0) return;
    const chunk = `${lines.join("\n")}\n`;
    const chunkBytes = Buffer.byteLength(chunk);
    if (chunkBytes > this.maxBytes) {
      throw new Error(
        `a sample of ${chunkBytes} bytes exceeds the ${this.maxBytes} byte limit of ${RESOURCE_LOG_FILE}`,
      );
    }
    await mkdir(this.logsDir, { recursive: true });
    await withExclusiveLock(this.lockPath, this.lockWaitMaxMs, async () => {
      const currentBytes = await currentSize(this.currentPath);
      if (currentBytes + chunkBytes > this.maxBytes) await this.rotate();
      await appendFile(this.currentPath, chunk);
    });
  }

  private async rotate(): Promise<void> {
    try {
      await rename(this.currentPath, this.previousPath);
    } catch (error) {
      throw new Error(`cannot keep ${PREVIOUS_RESOURCE_LOG_FILE}: ${describeError(error)}`);
    }
  }
}

export class ResourceSummaryLogFile {
  readonly logsDir: string;
  readonly lockWaitMaxMs: number;
  private readonly lockPath: string;

  constructor(logsDir: string, lockWaitMaxMs = LOCK_WAIT_MAX_MS) {
    this.logsDir = logsDir;
    this.lockWaitMaxMs = lockWaitMaxMs;
    this.lockPath = join(logsDir, RESOURCE_SUMMARY_LOCK_FILE);
  }

  async append(date: string, lines: readonly string[]): Promise<void> {
    if (lines.length === 0) return;
    const dateMs = parseUtcDate(date);
    if (dateMs === null) throw new Error(`invalid UTC summary date: ${date}`);
    await mkdir(this.logsDir, { recursive: true });
    await withExclusiveLock(this.lockPath, this.lockWaitMaxMs, async () => {
      const path = join(
        this.logsDir,
        `${RESOURCE_SUMMARY_FILE_PREFIX}${date}${RESOURCE_SUMMARY_SUFFIX}`,
      );
      const sizeBytes = await currentSize(path);
      if (sizeBytes > 0) {
        await removePartialLine(path, sizeBytes);
      } else if (!(await this.prepareDate(dateMs))) {
        return;
      }
      await appendFile(path, `${lines.join("\n")}\n`);
    });
  }

  private async prepareDate(dateMs: number): Promise<boolean> {
    const dailyFiles = await readDailyFiles(this.logsDir);
    const latestDateMs = dailyFiles.reduce((latest, file) => Math.max(latest, file.dateMs), dateMs);
    const oldestKeptMs = latestDateMs - SUMMARY_RETENTION_MS;
    if (dateMs < oldestKeptMs) return false;

    for (const file of dailyFiles) {
      if (file.dateMs >= oldestKeptMs) continue;
      try {
        await rm(join(this.logsDir, file.name), { force: true });
      } catch (error) {
        console.error(
          `[resource-log] cannot remove expired summary ${file.name}: ${describeError(error)}`,
        );
      }
    }
    return true;
  }
}

async function removePartialLine(path: string, sizeBytes: number): Promise<void> {
  const file = await open(path, "r+");
  try {
    const completeBytes = await completeLineBytes(file, sizeBytes);
    if (completeBytes < sizeBytes) await file.truncate(completeBytes);
  } finally {
    await file.close();
  }
}

async function completeLineBytes(file: FileHandle, sizeBytes: number): Promise<number> {
  const buffer = Buffer.alloc(Math.min(TAIL_SCAN_BYTES, sizeBytes));
  for (let end = sizeBytes; end > 0;) {
    const start = Math.max(0, end - buffer.length);
    const length = end - start;
    const { bytesRead } = await file.read(buffer, 0, length, start);
    if (bytesRead !== length) throw new Error("incomplete read of the summary file tail");
    const lastLineFeed = buffer.subarray(0, length).lastIndexOf(LINE_FEED_BYTE);
    if (lastLineFeed !== -1) return start + lastLineFeed + 1;
    end = start;
  }
  return 0;
}

async function readDailyFiles(logsDir: string): Promise<Array<{ name: string; dateMs: number }>> {
  const entries = await readdir(logsDir, { withFileTypes: true });
  return entries.flatMap((entry) => {
    if (!entry.isFile()) return [];
    const dateMs = summaryDateMs(entry.name);
    return dateMs === null ? [] : [{ name: entry.name, dateMs }];
  });
}

function summaryDateMs(name: string): number | null {
  if (!name.startsWith(RESOURCE_SUMMARY_FILE_PREFIX) || !name.endsWith(RESOURCE_SUMMARY_SUFFIX))
    return null;
  return parseUtcDate(
    name.slice(RESOURCE_SUMMARY_FILE_PREFIX.length, -RESOURCE_SUMMARY_SUFFIX.length),
  );
}

function parseUtcDate(date: string): number | null {
  if (!UTC_DATE_PATTERN.test(date)) return null;
  const dateMs = Date.parse(date);
  if (!Number.isFinite(dateMs) || new Date(dateMs).toISOString() !== `${date}T00:00:00.000Z`)
    return null;
  return dateMs;
}

async function withExclusiveLock<T>(
  lockPath: string,
  waitMaxMs: number,
  criticalSection: () => Promise<T>,
): Promise<T> {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(lockPath, { timeout: 0 });
  try {
    // BEGIN IMMEDIATE on an empty database creates a rollback journal file that a killed holder would leave behind, so the journal stays in memory: https://www.sqlite.org/pragma.html#pragma_journal_mode
    database.exec("PRAGMA journal_mode = MEMORY");
    await acquireImmediately(database, waitMaxMs, lockPath);
    try {
      return await criticalSection();
    } finally {
      database.exec("ROLLBACK");
    }
  } finally {
    database.close();
  }
}

async function acquireImmediately(
  database: DatabaseSync,
  waitMaxMs: number,
  lockPath: string,
): Promise<void> {
  const deadlineMs = performance.now() + waitMaxMs;
  for (;;) {
    try {
      database.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
    }
    if (performance.now() >= deadlineMs) {
      throw new Error(`${lockPath} is still held by another writer after ${waitMaxMs} ms`);
    }
    await delay(LOCK_RETRY_DELAY_MS);
  }
}

async function currentSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch (error) {
    if (isMissingFileError(error)) return 0;
    throw error;
  }
}

function isSqliteBusy(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && error.errcode === SQLITE_BUSY;
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
