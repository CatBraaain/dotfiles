import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { planArchive } from "./archive-content";
import { type Config } from "./configuration";
import { withLock } from "./locks";
import { HistorySummaryCache } from "./history-summary";
import { readSnapshot } from "./restore-state";
import { type ListedWorkspace, listWorkspaces } from "./session-list";
import { errorMessage } from "./session-model";
import {
  archivedFiles,
  configuredSessionRoot,
  type HistoryEntry,
  historySessions,
  registeredArchives,
} from "./saved-sessions";

const KEEP_COUNT = 50;

export type ArchiveMove = { from: string; to: string };
type ArchiveResult = { moved: ArchiveMove[]; failed: { file: string; error: string }[] };

export function selectArchiveTargets<T extends Pick<HistoryEntry, "id" | "file">>(
  listed: readonly T[],
  activeSessionIds: ReadonlySet<string>,
  excludes: ReadonlySet<string>,
  defaultGroups: ReadonlySet<string>,
): T[] {
  const listedByGroup = new Map<string, number>();
  const targets: T[] = [];
  for (const entry of listed) {
    const group = dirname(entry.file);
    if (!defaultGroups.has(group)) return [];
    const precedingCount = listedByGroup.get(group) ?? 0;
    listedByGroup.set(group, precedingCount + 1);
    const isKeptByCount = precedingCount < KEEP_COUNT;
    if (isKeptByCount || activeSessionIds.has(entry.id) || excludes.has(entry.id)) continue;
    targets.push(entry);
  }
  return targets;
}

export function activeSessionIds(workspaces: readonly ListedWorkspace[]): Set<string> {
  return new Set(
    workspaces.flatMap(({ sessions, empty }) => [...sessions, ...empty].map(({ id }) => id)),
  );
}

async function protectedSessionIds(config: Config, summaries: HistorySummaryCache) {
  const workspaces = await listWorkspaces(config, summaries, "include-reload", "read");
  const ids = activeSessionIds(workspaces);
  for (const { id } of readSnapshot(config)?.sessions ?? []) ids.add(id);
  return ids;
}

export async function archiveStaleSessions(
  config: Config,
  excludes: readonly string[],
): Promise<ArchiveResult> {
  if ((await configuredSessionRoot(config)) !== undefined) return { moved: [], failed: [] };
  const summaries = new HistorySummaryCache();
  const activeIds = await protectedSessionIds(config, summaries);
  const { entries, defaultGroups } = await historySessions(config, summaries, { scope: "gc" });
  const targets = selectArchiveTargets(
    entries,
    activeIds,
    new Set(excludes),
    new Set(defaultGroups),
  );
  const result = moveToArchive(targets);
  summaries.flush();
  return result;
}

function moveToArchive(targets: readonly Pick<HistoryEntry, "file">[]): ArchiveResult {
  const result: ArchiveResult = { moved: [], failed: [] };
  for (const { file } of targets) {
    const to = join(dirname(file), "archive", basename(file));
    try {
      moveFile(file, to);
      result.moved.push({ from: file, to });
    } catch (error) {
      if (isMissingFile(file)) continue;
      const reason = errorMessage(error);
      result.failed.push({ file, error: reason });
      console.error(`pi-mux: gc: cannot archive ${file}: ${reason}`);
    }
  }
  return result;
}

function moveFile(from: string, to: string): void {
  if (!lstatSync(dirname(from)).isDirectory() || !lstatSync(from).isFile())
    throw new Error("Unsafe session path");
  mkdirSync(dirname(to), { recursive: true });
  if (!lstatSync(dirname(to)).isDirectory()) throw new Error("Unsafe archive directory");
  if (lstatSync(to, { throwIfNoEntry: false }) !== undefined)
    throw new Error(`archive/ already has a file with the same name: ${to}`);
  renameSync(from, to);
}

export async function compactArchives(
  config: Config,
  dryRun: boolean,
  moved?: readonly ArchiveMove[],
) {
  const totals = { files: 0, images: 0, references: 0, savedBytes: 0, failed: 0 };
  if (moved?.length === 0) return totals;
  const summaries = new HistorySummaryCache();
  const protectedIds = moved ? new Set<string>() : await protectedSessionIds(config, summaries);
  if (!moved && (await configuredSessionRoot(config)) !== undefined) return totals;
  const files = moved ? moved.map(({ to }) => to) : await archivedFiles(config);
  for (const file of files) {
    try {
      const original = readArchive(file);
      const plan = planArchive(file, original, protectedIds);
      if (!plan) continue;
      for (const [reason, count] of plan.skipped)
        console.error(`pi-mux: ${file}: skipped ${count}: ${reason}`);
      const { output, id, images, references } = plan;
      if (!output) continue;
      if (!dryRun && !(await replaceArchive(config, summaries, file, id, original, output)))
        continue;
      totals.files++;
      totals.images += images;
      totals.references += references;
      totals.savedBytes += original.length - output.length;
    } catch (error) {
      totals.failed++;
      console.error(`pi-mux: cannot compact ${file}: ${errorMessage(error)}`);
    }
  }
  return totals;
}

function readArchive(file: string): Buffer {
  if (
    !lstatSync(dirname(dirname(file))).isDirectory() ||
    !lstatSync(dirname(file)).isDirectory() ||
    !lstatSync(file).isFile()
  )
    throw new Error("Unsafe archive path");
  return readFileSync(file);
}

async function replaceArchive(
  config: Config,
  summaries: HistorySummaryCache,
  file: string,
  id: string,
  original: Buffer,
  output: Buffer,
) {
  const temp = join(dirname(file), `.${randomUUID()}.tmp`);
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, output);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (!readFileSync(temp).equals(output)) throw new Error("Archive verification failed");
    return await withLock(config, async () => {
      if (
        (await protectedSessionIds(config, summaries)).has(id) ||
        (await configuredSessionRoot(config)) !== undefined ||
        !registeredArchives(config).includes(dirname(file))
      )
        return false;
      if (!readArchive(file).equals(original)) throw new Error("Archive changed during compaction");
      renameSync(temp, file);
      return true;
    });
  } finally {
    rmSync(temp, { force: true });
  }
}

function isMissingFile(file: string): boolean {
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
