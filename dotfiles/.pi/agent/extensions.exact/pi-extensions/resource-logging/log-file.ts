import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

export const RESOURCE_LOG_FILE = "resources.jsonl";
export const PREVIOUS_RESOURCE_LOG_FILE = "resources.previous.jsonl";
export const RESOURCE_LOG_LOCK_FILE = "resources.lock.sqlite3";
export const MAX_RESOURCE_LOG_BYTES = 8 * 1024 * 1024;
export const LOCK_WAIT_MAX_MS = 2_000;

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
