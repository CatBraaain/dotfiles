import { lstatSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type PruneRecord = { source: string; publishedAtMs: number };

export type TrackedRelease = {
  id: string;
  directory: string;
  record: PruneRecord;
};

function recordPath(directory: string): string {
  return `${directory}.prune.json`;
}

export function recordLinkedRelease(directory: string, record: PruneRecord): void {
  writeFileSync(recordPath(directory), JSON.stringify(record), { flag: "wx" });
}

export function protectUnlinkedRelease(directory: string): void {
  if (!readRecord(directory)) return;
  try {
    unlinkSync(recordPath(directory));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function readRecord(directory: string): PruneRecord | undefined {
  const path = recordPath(directory);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return;
    throw error;
  }
  if (
    raw &&
    typeof raw === "object" &&
    "source" in raw &&
    typeof raw.source === "string" &&
    "publishedAtMs" in raw &&
    typeof raw.publishedAtMs === "number" &&
    Number.isFinite(raw.publishedAtMs)
  ) {
    return { source: raw.source, publishedAtMs: raw.publishedAtMs };
  }
}

export function trackedReleases(store: string, repo: string): TrackedRelease[] {
  const [owner, name] = repo.split("/");
  if (!owner || !name) return [];
  const ownerDirectory = join(store, owner);
  const repoDirectory = join(ownerDirectory, name);
  if (
    ![store, ownerDirectory, repoDirectory].every((path) =>
      lstatSync(path, { throwIfNoEntry: false })?.isDirectory(),
    )
  ) {
    return [];
  }
  const tracked: TrackedRelease[] = [];
  for (const tag of readdirSync(repoDirectory, { withFileTypes: true })) {
    if (!tag.isDirectory()) continue;
    const tagDirectory = join(repoDirectory, tag.name);
    for (const asset of readdirSync(tagDirectory, { withFileTypes: true })) {
      if (!asset.isDirectory() || !/\.(?:exe|zip)$/i.test(asset.name)) continue;
      const directory = join(tagDirectory, asset.name);
      const record = readRecord(directory);
      if (record) tracked.push({ id: `${repo}/${tag.name}/${asset.name}`, directory, record });
    }
  }
  return tracked;
}

export function hasOnlyUnlinkedFiles(directory: string): boolean {
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return false;
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return false;
    if (stat.isDirectory()) {
      if (!hasOnlyUnlinkedFiles(path)) return false;
    } else if (!stat.isFile() || stat.nlink !== 1) {
      return false;
    }
  }
  return true;
}

export function deleteTrackedRelease(store: string, repo: string, selected: TrackedRelease): void {
  const entry = trackedReleases(store, repo).find(({ id }) => id === selected.id);
  if (
    !entry ||
    entry.record.source !== selected.record.source ||
    entry.record.publishedAtMs !== selected.record.publishedAtMs ||
    !hasOnlyUnlinkedFiles(entry.directory)
  ) {
    throw new Error(`GitHub cache entry is no longer eligible for pruning: ${selected.id}`);
  }
  rmSync(entry.directory, { recursive: true });
  unlinkSync(recordPath(entry.directory));
}
