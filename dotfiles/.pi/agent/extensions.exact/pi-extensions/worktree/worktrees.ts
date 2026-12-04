import { isAbsolute } from "node:path";
import {
  isPathWord,
  type WorktreeMutation,
  type WorktreeSnapshotRequest,
} from "../guardrails/git-worktree-command.ts";

export class WorktreeDirectoryUnavailable extends Error {
  constructor(
    readonly reason: "missing" | "not-repository",
    readonly directory: string,
    readonly paths: string[],
  ) {
    super(`Worktree directory ${reason}: ${directory}`);
  }
}
export interface Worktree {
  path: string;
  identity: string;
}
export interface WorktreeSnapshot {
  cwd: string;
  worktrees: Worktree[];
  paths: string[];
}
export interface WorkspaceChanges {
  added: string[];
  moved: { from: string; to: string }[];
  removed: string[];
}
export type SnapshotQuery = (request: WorktreeSnapshotRequest) => Promise<WorktreeSnapshot>;

export function parseWorktreeSnapshot(output: string, pathCount: number): WorktreeSnapshot {
  const parsed: unknown = JSON.parse(output);
  if (typeof parsed === "object" && parsed !== null) {
    const { cwd, worktrees, paths } = parsed as Record<string, unknown>;
    if (
      isAbsolutePath(cwd) &&
      Array.isArray(worktrees) &&
      worktrees.every(isWorktree) &&
      new Set(worktrees.map(({ path }) => path)).size === worktrees.length &&
      new Set(worktrees.map(({ identity }) => identity)).size === worktrees.length &&
      isResolvedPathList(paths, pathCount)
    )
      return { cwd, worktrees, paths };
  }
  throw new Error("Invalid pi-mux worktree snapshot");
}

export function parseUnavailableDirectory(stderr: string, pathCount: number) {
  const prefix = "pi-mux: Worktree directory unavailable: ";
  if (!stderr.startsWith(prefix)) return undefined;
  const parsed: unknown = JSON.parse(stderr.slice(prefix.length));
  if (typeof parsed === "object" && parsed !== null) {
    const { reason, directory, paths } = parsed as Record<string, unknown>;
    if (
      (reason === "missing" || reason === "not-repository") &&
      isAbsolutePath(directory) &&
      isResolvedPathList(paths, pathCount)
    )
      return new WorktreeDirectoryUnavailable(reason, directory, paths);
  }
  throw new Error("Invalid pi-mux worktree directory error");
}

function isResolvedPathList(paths: unknown, count: number): paths is string[] {
  return Array.isArray(paths) && paths.length === count && paths.every(isAbsolutePath);
}

function isWorktree(value: unknown): value is Worktree {
  if (typeof value !== "object" || value === null) return false;
  const { path, identity } = value as Record<string, unknown>;
  return isAbsolutePath(path) && isPathWord(identity);
}

function isAbsolutePath(path: unknown): path is string {
  return isPathWord(path) && isAbsolute(path);
}

export function resolveMutationPaths(
  mutations: WorktreeMutation<number>[],
  paths: string[],
): WorktreeMutation<string>[] {
  return mutations.map((mutation) =>
    mutation.action === "move"
      ? {
          action: "move",
          from: mutation.from === undefined ? undefined : paths[mutation.from],
          to: mutation.to === undefined ? undefined : paths[mutation.to],
        }
      : { action: mutation.action, path: paths[mutation.path]! },
  );
}

export function detectWorkspaceChanges(
  before: WorktreeSnapshot,
  after: WorktreeSnapshot,
  mutations: WorktreeMutation<string>[],
): WorkspaceChanges {
  const oldByIdentity = new Map(
    before.worktrees.map((worktree) => [worktree.identity, worktree.path]),
  );
  const newByIdentity = new Map(
    after.worktrees.map((worktree) => [worktree.identity, worktree.path]),
  );
  const livePaths = new Set(newByIdentity.values());
  const addPaths = new Set<string>();
  const movePaths = new Set<string>();
  for (const mutation of mutations) {
    if (mutation.action === "add") addPaths.add(mutation.path);
    if (mutation.action !== "move" || !mutation.from || !mutation.to) continue;
    movePaths.add(mutation.from);
    movePaths.add(mutation.to);
    if (addPaths.has(mutation.from) && !livePaths.has(mutation.from)) addPaths.add(mutation.to);
  }
  return {
    added: after.worktrees
      .filter(({ path, identity }) => addPaths.has(path) && !oldByIdentity.has(identity))
      .map(({ path }) => path),
    moved: before.worktrees.flatMap((worktree) => {
      const target = newByIdentity.get(worktree.identity);
      const isTargeted =
        movePaths.has(worktree.path) || (target !== undefined && movePaths.has(target));
      return target && target !== worktree.path && isTargeted
        ? [{ from: worktree.path, to: target }]
        : [];
    }),
    removed: before.worktrees
      .filter((worktree) => !newByIdentity.has(worktree.identity))
      .map((worktree) => worktree.path),
  };
}

export function applyWorkspaceChanges(workspaces: string[], changes: WorkspaceChanges): string[] {
  const moved = new Map(changes.moved.map(({ from, to }) => [from, to]));
  const remaining = workspaces
    .filter((path) => !changes.removed.includes(path))
    .map((path) => moved.get(path) ?? path);
  return [...new Set([...remaining, ...changes.added])];
}

export async function retainLiveWorkspaces(
  workspaces: string[],
  query: SnapshotQuery,
  snapshots: WorktreeSnapshot[] = [],
): Promise<string[]> {
  const live = new Set(
    snapshots.flatMap((snapshot) => snapshot.worktrees.map((worktree) => worktree.path)),
  );
  const retained: string[] = [];
  for (const path of workspaces) {
    if (live.has(path)) {
      retained.push(path);
      continue;
    }
    try {
      const snapshot = await query({
        shellDirectories: [],
        gitDirectories: [path],
        paths: [path],
      });
      snapshot.worktrees.forEach((worktree) => live.add(worktree.path));
      const canonical = snapshot.paths[0]!;
      if (live.has(canonical)) retained.push(canonical);
    } catch (error) {
      if (!(error instanceof WorktreeDirectoryUnavailable)) throw error;
    }
  }
  return [...new Set(retained)];
}
