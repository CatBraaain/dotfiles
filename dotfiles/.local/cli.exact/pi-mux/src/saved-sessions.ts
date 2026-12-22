import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { type Config, expandPath } from "./configuration";
import { type HistorySummaryCache, readSessionHeader } from "./history-summary";
import { readSnapshot } from "./restore-state";
import {
  metadataFileRevision,
  SavedSessionNotFoundError,
  SessionMetadataCache,
  SessionPathChangedError,
  type UnresolvedFile,
  worktreePaths,
} from "./session-metadata";
import { type Session, SESSION_ID_PATTERN } from "./session-model";
import { getWorktreeSnapshot, WorktreeDirectoryUnavailableError } from "./worktree-snapshot";

export type HistoryEntry = {
  id: string;
  cwd: string;
  file: string;
  title: string | null;
  btime: number | null;
  mtime: number | null;
  size: number;
  groupId?: string;
};

export type LiveFileLookup = (
  session: Pick<Session, "id" | "file">,
) => { history?: HistoryEntry; groupId?: string } | undefined;

type HistorySelection =
  | { scope: "history"; cwd: string | undefined }
  | { scope: "list"; includeGroup: boolean }
  | { scope: "gc" };

type SavedSessionConfig = Pick<Config, "agentDir"> & {
  env: NodeJS.ProcessEnv;
};

function sessionGroupName(cwd: string): string {
  return `--${resolve(cwd)
    .replace(/^[/\\]/, "")
    .replace(/[/\\:]/g, "-")}--`;
}

function sessionGroups(config: Config, cwds: readonly string[]) {
  return [...new Set(cwds.map((cwd) => join(config.agentDir, "sessions", sessionGroupName(cwd))))];
}

export function registeredArchives(config: Config): string[] {
  const groups = sessionGroups(config, readSnapshot(config)?.cwds ?? []);
  return defaultSessionLayers(groups)[1].directories;
}

export async function archivedFiles(config: Config): Promise<string[]> {
  const files: string[] = [];
  for (const directory of registeredArchives(config)) {
    if (
      !lstatSync(dirname(directory), { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()
    )
      continue;
    files.push(...(await sessionFiles(directory)));
  }
  return files;
}

export async function historySessions(
  config: Config,
  summaries: HistorySummaryCache,
  selection: HistorySelection,
): Promise<{
  entries: HistoryEntry[];
  defaultGroups?: string[];
  resolveLiveFile?: LiveFileLookup;
}> {
  const includeGroup = selection.scope === "list" && selection.includeGroup;
  const registered = readSnapshot(config)?.cwds ?? [];
  const cwdFilter = selection.scope === "history" ? selection.cwd : undefined;
  const cwds = cwdFilter === undefined ? registered : registered.filter((cwd) => cwd === cwdFilter);
  if (cwds.length === 0) return { entries: [] };
  const targetCwds = new Set(cwds);
  const groups = sessionGroups(config, cwds);
  const { customRoot, layers } = await savedSessionLayers(config, groups);
  if (selection.scope === "gc" && customRoot !== undefined) return { entries: [] };
  const enumeratedLayers =
    selection.scope === "history" ? layers : layers.filter(({ archived }) => !archived);
  const listed = await Promise.all(
    enumeratedLayers.flatMap(({ directories, archived }) =>
      directories.map(async (directory) => ({
        directory,
        archived,
        files: await sessionFiles(directory),
      })),
    ),
  );
  const entries: HistoryEntry[] = [];
  const normalIds = new Set<string>();
  for (const { directory, files, archived } of listed) {
    const history = await summaries.resolveDirectoryHistory(
      files,
      (header) =>
        (!customRoot || targetCwds.has(header.cwd)) && !(archived && normalIds.has(header.id)),
      includeGroup,
    );
    for (const [index, file] of files.entries()) {
      const entry = historyEntry(file, history[index]);
      if (!entry) continue;
      if (!archived) normalIds.add(entry.id);
      entries.push(entry);
    }
    summaries.recordDiscoveredFiles(directory, files);
  }
  entries.sort(
    (a, b) =>
      (b.mtime ?? Number.NEGATIVE_INFINITY) - (a.mtime ?? Number.NEGATIVE_INFINITY) ||
      a.file.localeCompare(b.file),
  );

  if (selection.scope === "gc") return { entries, defaultGroups: groups };
  const archive = layers.find(({ archived }) => archived);
  return selection.scope === "list"
    ? {
        entries,
        resolveLiveFile: liveFileLookup(archive?.directories ?? [], summaries, includeGroup),
      }
    : { entries };
}

function historyEntry(
  file: string,
  summary: ReturnType<HistorySummaryCache["resolveHistory"]>,
): HistoryEntry | undefined {
  if (!summary?.header) return undefined;
  return {
    id: summary.header.id,
    cwd: summary.header.cwd,
    file,
    title: summary.title,
    btime: summary.btime,
    mtime: summary.mtime,
    size: summary.size,
    ...(summary.groupId ? { groupId: summary.groupId } : {}),
  };
}

function liveFileLookup(
  directories: string[],
  summaries: HistorySummaryCache,
  includeGroup: boolean,
): LiveFileLookup {
  const archiveDirectories = new Set(directories);
  const normalDirectories = new Set(directories.map(dirname));
  return ({ id, file }) => {
    const parent = dirname(file);
    function membershipOnly() {
      return includeGroup ? { groupId: summaries.resolveGroupId(file, id) } : undefined;
    }
    if (directories.length === 0 || normalDirectories.has(parent) || !file.endsWith(".jsonl"))
      return membershipOnly();
    try {
      const parentStat = statSync(parent, { bigint: true });
      if (!parentStat.isDirectory() || parentStat.ino === 0n) return undefined;
      const registered = archiveDirectories.has(parent)
        ? parent
        : directories.find((directory) => matchesDirectory(directory, parentStat));
      if (registered === undefined) return membershipOnly();
      const summary = summaries.resolveDirectHistory(
        file,
        id,
        () =>
          matchesDirectory(parent, parentStat) &&
          (registered === parent || matchesDirectory(registered, parentStat)),
        includeGroup,
      );
      return { history: historyEntry(file, summary), groupId: summary?.groupId };
    } catch {
      return undefined;
    }
  };
}

function matchesDirectory(path: string, expected: BigIntStats): boolean {
  try {
    const actual = statSync(path, { bigint: true, throwIfNoEntry: false });
    return (
      actual?.isDirectory() === true && actual.dev === expected.dev && actual.ino === expected.ino
    );
  } catch {
    return false;
  }
}

export async function configuredSessionRoot(
  config: SavedSessionConfig,
  cwd = process.cwd(),
): Promise<string | undefined> {
  const settingPaths = [join(config.agentDir, "settings.json"), join(cwd, ".pi", "settings.json")];
  const settings = await Promise.all(
    settingPaths.map(async (path) => {
      if (!existsSync(path)) return undefined;
      const parsed = Bun.JSONC.parse(await readFile(path, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw new Error(`Invalid settings in ${path}`);
      const sessionDir = "sessionDir" in parsed ? parsed.sessionDir : undefined;
      if (sessionDir === undefined) return undefined;
      if (typeof sessionDir !== "string") throw new Error(`Invalid sessionDir in ${path}`);
      return expandPath(sessionDir, cwd);
    }),
  );
  const override = config.env.PI_CODING_AGENT_SESSION_DIR;
  return override ? expandPath(override, cwd) : settings[1] || settings[0];
}

type SessionDirectoryLayer = { directories: string[]; archived: boolean };

type SavedSessionLayers = { customRoot: string | undefined; layers: SessionDirectoryLayer[] };

async function savedSessionLayers(
  config: SavedSessionConfig,
  groups?: string[],
): Promise<SavedSessionLayers> {
  const customRoot = await configuredSessionRoot(config);
  if (customRoot) return { customRoot, layers: [{ directories: [customRoot], archived: false }] };
  const directories = groups ?? (await cwdGroupDirectories(config));
  return { customRoot: undefined, layers: defaultSessionLayers(directories) };
}

function defaultSessionLayers(groups: string[]): [SessionDirectoryLayer, SessionDirectoryLayer] {
  return [
    { directories: groups, archived: false },
    { directories: groups.map((group) => join(group, "archive")), archived: true },
  ];
}

async function cwdGroupDirectories(config: SavedSessionConfig): Promise<string[]> {
  const root = join(config.agentDir, "sessions");
  return ((await sessionDirectoryEntries(root)) ?? [])
    .filter(
      (entry) => entry.isDirectory() && entry.name.startsWith("--") && entry.name.endsWith("--"),
    )
    .map((entry) => join(root, entry.name));
}

export async function findExactSaved(config: Config, id: string, file: string): Promise<Session> {
  const customRoot = await configuredSessionRoot(config);
  const roots = await cwdGroupDirectories(config);
  if (customRoot && existsSync(customRoot)) roots.push(customRoot);
  const allowed = roots.some((root) => {
    const directory = realpathSync(root);
    return dirname(file) === directory || dirname(file) === join(directory, "archive");
  });
  if (!allowed)
    throw new Error(`Expected file is outside the supported session directories: ${file}`);
  if (!existsSync(file) || !lstatSync(file).isFile() || realpathSync(file) !== file)
    throw new Error(`Expected session file is not a canonical regular file: ${file}`);
  const header = readHeader(file);
  if (
    header?.type !== "session" ||
    header.id !== id ||
    typeof header.cwd !== "string" ||
    !isAbsolute(header.cwd) ||
    header.cwd.includes("\0")
  )
    throw new Error(`Expected file has an invalid or mismatched session header: ${file}`);
  const cwd = realpathSync(header.cwd);
  if (!statSync(cwd).isDirectory())
    throw new Error(`Session working directory is not a directory: ${cwd}`);
  return { id, file, cwd };
}

export async function findSaved(
  config: Config,
  id: string,
  purpose: "open" | "restore" = "open",
): Promise<Session | undefined> {
  if (purpose === "restore") return createRestoreLookup(config, "plan")(id);
  const { layers } = await savedSessionLayers(config);
  return findSavedInLayers(layers, id);
}

type RestoreHeaders = Map<string, { revision: string; id: string }>;

export function createRestoreLookup(config: Config, mode: "plan" | "restore") {
  const headers: RestoreHeaders | undefined = mode === "restore" ? new Map() : undefined;
  const planned = new Map<boolean, Promise<Map<string, Session[]>>>();
  let source: Promise<SavedSessionLayers> | undefined;
  return async (id: string): Promise<Session | undefined> => {
    if (mode === "restore" || !source) source = savedSessionLayers(config);
    for (const { directories, archived } of (await source).layers) {
      const index = planned.get(archived) ?? indexRestoreLayer(directories, id, headers);
      if (mode === "plan") planned.set(archived, index);
      const match = uniqueSavedSession(id, (await index).get(id) ?? []);
      if (match) return match;
    }
  };
}

async function indexRestoreLayer(directories: string[], id: string, headers?: RestoreHeaders) {
  const sessions = new Map<string, Session>();
  for (const path of await layerFiles(directories)) {
    const cached = headers?.get(path);
    const revision = headers && metadataFileRevision(path);
    if (cached && cached.id !== id && cached.revision === revision) continue;
    const file = realpathSync(path);
    if (sessions.has(file)) continue;
    const header = readHeader(file);
    if (!isSavedSessionHeader(header)) throw new Error(`Invalid session header: ${file}`);
    if (revision) headers?.set(path, { revision, id: header.id });
    if (!headers || header.id === id) sessions.set(file, { id: header.id, file, cwd: header.cwd });
  }
  return Map.groupBy(sessions.values(), (session) => session.id);
}

export async function confirmedMissingSessionIds(
  config: Config,
  sessions: Session[],
): Promise<Set<string>> {
  const absentFiles = sessions.filter(({ file }) => {
    try {
      return lstatSync(file, { throwIfNoEntry: false }) === undefined;
    } catch {
      return false;
    }
  });
  if (absentFiles.length === 0) return new Set();
  const [customRoot, groups] = await Promise.all([
    configuredSessionRoot(config),
    cwdGroupDirectories(config),
  ]);
  const [normalLayer, archiveLayer] = defaultSessionLayers(groups);
  const normalDirs = new Set(normalLayer.directories);
  const archiveDirs = archiveLayer.directories;
  if (customRoot && !archiveDirs.includes(customRoot)) normalDirs.add(customRoot);
  const coveredDirs = new Set([...normalDirs, ...archiveDirs]);
  const missing = new Map(
    absentFiles
      .filter(({ file }) => coveredDirs.has(dirname(file)))
      .map(({ id, file }) => [id, dirname(file)]),
  );
  const listedDirectories = new Set<string>();
  for (const directories of [[...normalDirs], archiveDirs]) {
    if (missing.size === 0) break;
    const listed = await Promise.all(
      directories.map(async (directory) => ({
        directory,
        files: await listSessionFiles(directory),
      })),
    );
    for (const { directory, files } of listed) {
      if (!files) {
        if (archiveDirs.includes(directory) && lstatSync(directory, { throwIfNoEntry: false }))
          listedDirectories.delete(dirname(directory));
        continue;
      }
      listedDirectories.add(directory);
      for (const file of files) {
        const header = readHeader(realpathSync(file));
        if (!isSavedSessionHeader(header)) throw new Error(`Invalid session header: ${file}`);
        missing.delete(header.id);
      }
    }
  }
  return new Set(
    [...missing].filter(([, directory]) => listedDirectories.has(directory)).map(([id]) => id),
  );
}

export async function readSessionMetadata(config: SavedSessionConfig, id: string) {
  try {
    return await readSessionMetadataOnce(config, id);
  } catch (error) {
    if (!(error instanceof SessionPathChangedError)) throw error;
    return await readSessionMetadataOnce(config, id);
  }
}

export async function remainingWorktrees(
  config: SavedSessionConfig,
  id: string,
): Promise<string[]> {
  let recorded: string[];
  try {
    recorded = worktreePaths((await readSessionMetadata(config, id)).summary);
  } catch (error) {
    if (error instanceof SavedSessionNotFoundError) return [];
    throw error;
  }
  const remaining: string[] = [];
  for (const path of recorded) {
    try {
      const snapshot = getWorktreeSnapshot({
        shellDirectories: [],
        gitDirectories: [path],
        paths: [path],
      });
      const canonical = snapshot.paths[0];
      if (snapshot.worktrees.some((worktree) => worktree.path === canonical)) remaining.push(path);
    } catch (error) {
      if (!(error instanceof WorktreeDirectoryUnavailableError)) throw error;
    }
  }
  return remaining;
}

async function readSessionMetadataOnce(config: SavedSessionConfig, id: string) {
  const { customRoot, layers } = await savedSessionLayers(config);
  const scope = customRoot ?? join(config.agentDir, "sessions");
  const directories = layers.flatMap((layer) => layer.directories).sort();
  const directoryRevision = createHash("sha256")
    .update(
      JSON.stringify(
        directories.map((path) => {
          const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
          return [path, stat && [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(":")];
        }),
      ),
    )
    .digest("hex");
  return new SessionMetadataCache(id, scope, directoryRevision).read(
    async (unresolvedFiles) => (await findSavedInLayers(layers, id, unresolvedFiles))?.file,
  );
}

async function findSavedInLayers(
  layers: SessionDirectoryLayer[],
  id: string,
  unresolvedFiles?: UnresolvedFile[],
): Promise<Session | undefined> {
  for (const { directories } of layers) {
    const listed = await layerFiles(directories);
    const files = new Set(
      listed.flatMap((file) => {
        const canonical = unresolvedFiles
          ? ifPresent(() => realpathSync(file))
          : realpathSync(file);
        return canonical === undefined ? [] : [canonical];
      }),
    );
    const matches = [...files].flatMap((file) => {
      const revision = unresolvedFiles ? ifPresent(() => metadataFileRevision(file)) : undefined;
      const header = unresolvedFiles
        ? ifPresent(() => readHeader(file, "verified"))
        : readHeader(file);
      if (!isSavedSessionHeader(header)) {
        if (header?.id === id) throw new Error(`Invalid session header: ${file}`);
        if (revision !== undefined) unresolvedFiles?.push({ file, revision });
        return [];
      }
      if (header.id !== id) return [];
      return [{ id, file, cwd: header.cwd }];
    });
    const match = uniqueSavedSession(id, matches);
    if (match) return match;
  }
  return undefined;
}

async function layerFiles(directories: string[]) {
  return (await Promise.all(directories.map(sessionFiles))).flat();
}

function uniqueSavedSession(id: string, matches: Session[]) {
  if (matches.length > 1) throw new Error(`Ambiguous session ID: ${id} (${matches.length} files)`);
  return matches[0];
}

function isSavedSessionHeader(
  header: Record<string, unknown> | undefined,
): header is Record<string, unknown> & { id: string; cwd: string } {
  return (
    header?.type === "session" &&
    typeof header.id === "string" &&
    SESSION_ID_PATTERN.test(header.id) &&
    typeof header.cwd === "string" &&
    isAbsolute(header.cwd)
  );
}

function ifPresent<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return undefined;
    throw error;
  }
}

async function sessionFiles(directory: string): Promise<string[]> {
  return (await listSessionFiles(directory)) ?? [];
}

async function listSessionFiles(directory: string): Promise<string[] | undefined> {
  const entries = await sessionDirectoryEntries(directory);
  return entries
    ?.filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
    .map((entry) => join(directory, entry.name));
}

async function sessionDirectoryEntries(directory: string) {
  return await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

function readHeader(path: string, mode?: "verified"): Record<string, unknown> | undefined {
  const fd = openSync(
    path,
    mode === "verified" ? constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW : "r",
  );
  try {
    return mode === "verified" && !fstatSync(fd).isFile() ? undefined : readSessionHeader(fd);
  } finally {
    closeSync(fd);
  }
}
