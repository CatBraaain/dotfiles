import { createReadStream, readdirSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";
import { messageText, parseEntryLine, type SessionEntry } from "./entry";
import { toSingleLine } from "./render";

export type SessionFilters = {
  project?: string;
  since?: string;
  until?: string;
};

export type SessionFile = {
  project: string;
  sessionId: string;
  startedAt: string;
  path: string;
  archived: boolean;
};

export type SessionStat = SessionFile & {
  updatedAt: Date;
  sizeBytes: number;
};

export type SessionResolution =
  | { status: "unique"; file: SessionFile }
  | { status: "notFound" }
  | { status: "ambiguous"; candidates: SessionFile[] };

const SESSION_FILE_PATTERN =
  /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const ARCHIVE_DIR_NAME = "archive";

export function sessionsRootDir(homeDir: string = homedir()): string {
  return join(homeDir, ".pi", "agent", "sessions");
}

export function cwdToProjectDir(cwd: string): string {
  const dashedPath = cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-");
  return `--${dashedPath}--`;
}

export function parseSessionFileName(
  fileName: string,
): { startedAt: string; sessionId: string } | null {
  const match = SESSION_FILE_PATTERN.exec(fileName);
  if (match === null) return null;
  const [, day, hour, minute, second, millisecond] = match;
  const sessionId = match[6]!;
  return { startedAt: `${day}T${hour}:${minute}:${second}.${millisecond}Z`, sessionId };
}

export function isWithinDateRange(
  day: string,
  since: string | undefined,
  until: string | undefined,
): boolean {
  if (since !== undefined && day < since) return false;
  if (until !== undefined && day > until) return false;
  return true;
}

export function listSessionFiles(root: string, filters: SessionFilters = {}): SessionFile[] {
  const sessionFiles: SessionFile[] = [];
  for (const projectDir of listProjectDirs(root, filters.project)) {
    const liveDir = join(root, projectDir);
    const archiveDir = join(liveDir, ARCHIVE_DIR_NAME);
    sessionFiles.push(
      ...listSessionFilesIn(liveDir, { project: projectDir, archived: false, filters }),
    );
    if (isDirectory(archiveDir)) {
      sessionFiles.push(
        ...listSessionFilesIn(archiveDir, { project: projectDir, archived: true, filters }),
      );
    }
  }
  return sessionFiles.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

type SessionFileSource = {
  project: string;
  archived: boolean;
  filters: SessionFilters;
};

function listSessionFilesIn(
  dir: string,
  { project, archived, filters }: SessionFileSource,
): SessionFile[] {
  const sessionFiles: SessionFile[] = [];
  for (const fileName of readdirSync(dir)) {
    const parsed = parseSessionFileName(fileName);
    if (parsed === null) continue;
    const day = parsed.startedAt.slice(0, 10);
    if (!isWithinDateRange(day, filters.since, filters.until)) continue;
    sessionFiles.push({
      project,
      sessionId: parsed.sessionId,
      startedAt: parsed.startedAt,
      path: join(dir, fileName),
      archived,
    });
  }
  return sessionFiles;
}

function isDirectory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function listProjectDirs(root: string, projectPattern: string | undefined): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => projectPattern === undefined || name.includes(projectPattern))
    .sort();
}

export function resolveSessionById(files: SessionFile[], idPrefix: string): SessionResolution {
  const matching = files.filter((file) => file.sessionId.startsWith(idPrefix));
  const candidates = withoutArchivedDuplicates(matching);
  if (candidates.length === 0) return { status: "notFound" };
  if (candidates.length === 1) return { status: "unique", file: candidates[0]! };
  return { status: "ambiguous", candidates };
}

function withoutArchivedDuplicates(files: SessionFile[]): SessionFile[] {
  const liveSessionIds = new Set(
    files.filter((file) => !file.archived).map((file) => file.sessionId),
  );
  return files.filter((file) => !isArchivedDuplicate(file, liveSessionIds));
}

function isArchivedDuplicate(file: SessionFile, liveSessionIds: Set<string>): boolean {
  return file.archived && liveSessionIds.has(file.sessionId);
}

export function statSessionFile(file: SessionFile): SessionStat {
  const stats = statSync(file.path);
  return { ...file, updatedAt: stats.mtime, sizeBytes: stats.size };
}

export async function readSessionTitle(path: string): Promise<string> {
  for await (const entry of iterateEntries(path)) {
    const message = entry.message;
    if (message === undefined || message.role !== "user") continue;
    const text = toSingleLine(messageText(message.content));
    if (text !== "") return text;
  }
  return "";
}

async function* iterateEntries(path: string): AsyncGenerator<SessionEntry> {
  const stream = createReadStream(path, { encoding: "utf8" });
  const lines = createInterface({ input: stream });
  for await (const line of lines) {
    const entry = parseEntryLine(line);
    if (entry !== null) yield entry;
  }
}
