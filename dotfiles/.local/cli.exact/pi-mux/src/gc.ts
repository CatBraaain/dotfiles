import { lstatSync, mkdirSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { type TmuxConfig } from "./configuration";
import { HistorySummaryCache } from "./history-summary";
import { readSnapshot } from "./restore-state";
import { type ListedWorkspace, listWorkspaces } from "./session-list";
import { errorMessage } from "./session-model";
import { configuredSessionRoot, type HistoryEntry, historySessions } from "./saved-sessions";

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

export async function archiveStaleSessions(
  config: TmuxConfig,
  excludes: readonly string[],
): Promise<ArchiveResult> {
  if ((await configuredSessionRoot(config)) !== undefined) return { moved: [], failed: [] };
  const summaries = new HistorySummaryCache();
  const workspaces = await listWorkspaces(config, summaries, "include-reload", "read");
  const { entries, defaultGroups } = await historySessions(config, summaries, { scope: "gc" });
  const activeIds = activeSessionIds(workspaces);
  for (const { id } of readSnapshot(config)?.sessions ?? []) activeIds.add(id);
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
  mkdirSync(dirname(to), { recursive: true });
  if (lstatSync(to, { throwIfNoEntry: false }) !== undefined)
    throw new Error(`archive/ already has a file with the same name: ${to}`);
  renameSync(from, to);
}

function isMissingFile(file: string): boolean {
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}
