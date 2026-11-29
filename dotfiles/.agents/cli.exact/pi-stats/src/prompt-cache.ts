import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
} from "node:fs";
import { dirname } from "node:path";
import { loadEntries } from "./scan";
import {
  buildPromptTimeline,
  PROJECT_CONTEXT_CHANGE,
  type AssistantCandidate,
  type PromptTimeline,
} from "./stats";

const TIMELINE_VERSION = 1;
const MAX_DATE_EPOCH_MS = 8_640_000_000_000_000;
const PRIVATE_DB_MODE = 0o600;
const NON_OWNER_PERMISSION_BITS = 0o077;

export interface PromptFile {
  path: string;
  project: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

export class PromptCache {
  private readonly db: Database;
  private readonly timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    if (process.platform !== "win32") preparePrivateDatabase(path);
    this.db = new Database(path);
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS prompt_timelines (
          path TEXT PRIMARY KEY,
          mtime_ms REAL NOT NULL,
          ctime_ms REAL NOT NULL,
          size INTEGER NOT NULL,
          time_zone TEXT NOT NULL,
          timeline TEXT NOT NULL
        )
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  loadOrIndex(file: PromptFile): PromptTimeline | null {
    const { path, mtimeMs, ctimeMs, size } = file;
    const cached = this.db
      .query<{ timeline: string }, [string, number, number, number, string]>(
        `SELECT timeline FROM prompt_timelines
         WHERE path = ? AND mtime_ms = ? AND ctime_ms = ? AND size = ? AND time_zone = ?`,
      )
      .get(path, mtimeMs, ctimeMs, size, this.timeZone);
    if (cached !== null) {
      const timeline = parseCachedTimeline(cached.timeline);
      if (timeline !== null) return timeline;
    }

    const entries = loadEntries(path);
    if (entries === null) {
      this.db.query("DELETE FROM prompt_timelines WHERE path = ?").run(path);
      return null;
    }
    const timeline = buildPromptTimeline(entries);
    this.db
      .query(
        `INSERT INTO prompt_timelines (path, mtime_ms, ctime_ms, size, time_zone, timeline)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(path) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           ctime_ms = excluded.ctime_ms,
           size = excluded.size,
           time_zone = excluded.time_zone,
           timeline = excluded.timeline`,
      )
      .run(
        path,
        mtimeMs,
        ctimeMs,
        size,
        this.timeZone,
        JSON.stringify({ version: TIMELINE_VERSION, entries: timeline }),
      );
    return timeline;
  }
}

function preparePrivateDatabase(path: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = `${path}${suffix}`;
    const file = lstatSync(sidecar, { throwIfNoEntry: false });
    if (file === undefined) continue;
    if (!file.isFile() || file.nlink !== 1 || (file.mode & NON_OWNER_PERMISSION_BITS) !== 0) {
      throw new Error(`unsafe prompt cache sidecar: ${sidecar}`);
    }
  }

  const flags = constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(path, flags, PRIVATE_DB_MODE);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.nlink !== 1) {
      throw new Error(`unsafe prompt cache database: ${path}`);
    }
    if ((file.mode & NON_OWNER_PERMISSION_BITS) !== 0) {
      fchmodSync(fd, PRIVATE_DB_MODE);
    }
  } finally {
    closeSync(fd);
  }
}

function parseCachedTimeline(payload: string): PromptTimeline | null {
  try {
    const parsed: unknown = JSON.parse(payload);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("version" in parsed) ||
      parsed.version !== TIMELINE_VERSION ||
      !("entries" in parsed) ||
      !Array.isArray(parsed.entries)
    ) {
      return null;
    }
    return parsed.entries.every(
      (entry) => entry === null || entry === PROJECT_CONTEXT_CHANGE || isAssistantCandidate(entry),
    )
      ? parsed.entries
      : null;
  } catch {
    return null;
  }
}

function isAssistantCandidate(entry: unknown): entry is AssistantCandidate {
  if (typeof entry !== "object" || entry === null) return false;
  const { epochMs, provider, model, inputTokens, cacheReadTokens, totalTokens } =
    entry as Partial<AssistantCandidate>;
  return (
    typeof epochMs === "number" &&
    Number.isInteger(epochMs) &&
    Math.abs(epochMs) <= MAX_DATE_EPOCH_MS &&
    typeof provider === "string" &&
    provider.length > 0 &&
    typeof model === "string" &&
    model.length > 0 &&
    Number.isFinite(inputTokens) &&
    Number.isFinite(cacheReadTokens) &&
    Number.isFinite(totalTokens)
  );
}
