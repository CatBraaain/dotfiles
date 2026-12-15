import {
  accessSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  lstatSync,
  realpathSync,
  statSync,
  type Stats,
} from "node:fs";
import { dirname, join, posix, resolve, win32 } from "node:path";

const MAX_GIT_FILE_BYTES = 64 * 1024;
const GITDIR_PREFIX = "gitdir: ";
const HEAD_REF_PREFIX = "ref: ";
const DETACHED_HEAD_HEX_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
type GitMainWorktreeResolution =
  | { status: "resolved"; mainWorktreePath: string; bareCandidate: boolean; ownerMismatch: boolean }
  | { status: "fallback" };
const WINDOWS_UNC_PATH_PATTERN = /^(?:\/\/|\\\\)[^/\\]+[/\\][^/\\]+/;
const GIT_OVERRIDE_ENV_VARS = [
  "GIT_DIR",
  "GIT_COMMON_DIR",
  "GIT_WORK_TREE",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_TEST_ASSUME_DIFFERENT_OWNER",
] as const;

type StatOutcome = { status: "ok"; stats: Stats } | { status: "missing" } | { status: "error" };

type DotGitInspection =
  | { status: "found"; gitDirectory: string; workTreeDirectory: string; ownerMismatch: boolean }
  | { status: "invalid" }
  | { status: "continue" }
  | { status: "missing" };
type GitDirectorySearch =
  | {
      status: "found";
      path: string;
      bareCandidate: boolean;
      workTreeDirectory: string;
      ownerMismatch: boolean;
    }
  | { status: "fallback" };

const CORE_BOOLEAN_CONFIG_KEYS = new Set([
  "bare",
  "filemode",
  "ignorecase",
  "logallrefupdates",
  "precomposeunicode",
  "protecthfs",
  "protectntfs",
  "symlinks",
  "trustctime",
]);
const GIT_BOOLEAN_VALUES = new Set(["false", "no", "off", "0", "true", "yes", "on", "1"]);

export function hasGitOverrideEnvironment(env: NodeJS.ProcessEnv = process.env): boolean {
  return Object.entries(env).some(([name, value]) => {
    const normalizedName = name.toUpperCase();
    return (
      value !== undefined &&
      (GIT_OVERRIDE_ENV_VARS.includes(normalizedName as (typeof GIT_OVERRIDE_ENV_VARS)[number]) ||
        normalizedName.startsWith("GIT_CONFIG_") ||
        normalizedName.startsWith("GIT_TEST_"))
    );
  });
}

export function hasGitExecutableInPath(cwd: string, pathValue = process.env.PATH): boolean {
  if (pathValue === undefined) return false;
  const absoluteCwd = resolve(cwd);
  return pathValue.split(posix.delimiter).some((entry) => {
    const pathEntry =
      entry === "" ? absoluteCwd : entry.startsWith("/") ? entry : `${absoluteCwd}/${entry}`;
    const executablePath = `${pathEntry.replace(/\/+$/, "")}/git`;
    try {
      if (!statSync(executablePath).isFile()) return false;
      accessSync(executablePath, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export function resolveGitMainWorktreeFromFs(cwd: string): string | undefined {
  const resolution = resolveGitMainWorktreeFromFsWithDetails(cwd);
  return resolution?.status === "resolved" ? resolution.mainWorktreePath : undefined;
}

export function resolveGitMainWorktreeFromFsWithDetails(
  cwd: string,
): GitMainWorktreeResolution | undefined {
  try {
    const startDirectory = resolveStartDirectory(cwd);
    if (startDirectory === undefined) return undefined;

    const gitDirectory = findGitDirectory(startDirectory);
    if (gitDirectory === undefined) return undefined;
    if (gitDirectory.status === "fallback") return { status: "fallback" };

    const commonDirectory = resolveCommonGitDirectory(gitDirectory.path);
    if (commonDirectory === undefined) return { status: "fallback" };
    if (!hasSupportedRepositoryFormat(commonDirectory)) return { status: "fallback" };

    const mainWorktree = mainWorktreePathForCommonDir(commonDirectory);
    const mainWorktreePath =
      mainWorktree === commonDirectory ? commonDirectory : canonicalPath(mainWorktree);
    return {
      status: "resolved",
      mainWorktreePath,
      bareCandidate: gitDirectory.bareCandidate,
      ownerMismatch:
        process.geteuid !== undefined &&
        (gitDirectory.ownerMismatch ||
          !isOwnedByGitUser(mainWorktreePath) ||
          !isOwnedByGitUser(gitDirectory.path) ||
          !isOwnedByGitUser(gitDirectory.workTreeDirectory)),
    };
  } catch {
    return undefined;
  }
}

export function parseGitFileTarget(
  content: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const singleLine = parseSingleLineWithoutNul(content);
  if (singleLine === undefined || !singleLine.startsWith(GITDIR_PREFIX)) return undefined;

  const rawTarget = singleLine.slice(GITDIR_PREFIX.length);
  if (rawTarget.length === 0 || isWindowsRootedWithoutDriveOrUnc(rawTarget, platform)) {
    return undefined;
  }
  return rawTarget;
}

export function parseCommonDirTarget(
  content: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const singleLine = parseSingleLineWithoutNul(content);
  if (
    singleLine === undefined ||
    singleLine.length === 0 ||
    isWindowsRootedWithoutDriveOrUnc(singleLine, platform)
  ) {
    return undefined;
  }
  return singleLine;
}

export function resolveGitReferencePath(
  baseDirectory: string,
  rawTarget: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (
    rawTarget.length === 0 ||
    rawTarget.includes("\0") ||
    isWindowsRootedWithoutDriveOrUnc(rawTarget, platform)
  ) {
    return undefined;
  }
  return pathModuleForPlatform(platform).resolve(baseDirectory, rawTarget);
}

export function mainWorktreePathForCommonDir(
  commonDirectory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathApi = pathModuleForPlatform(platform);
  const directoryName = pathApi.basename(commonDirectory);
  const isDotGitDirectory =
    platform === "win32" ? directoryName.toLowerCase() === ".git" : directoryName === ".git";
  return isDotGitDirectory ? pathApi.dirname(commonDirectory) : commonDirectory;
}

export function isValidHeadContent(content: string): boolean {
  if (content.includes("\0")) return false;
  const firstLine = content.split(/\r\n|\n|\r/, 1)[0]!;
  if (firstLine.startsWith(HEAD_REF_PREFIX)) {
    const reference = firstLine.slice(HEAD_REF_PREFIX.length);
    return isPlausibleGitReference(reference);
  }
  return DETACHED_HEAD_HEX_PATTERN.test(firstLine);
}

function isPlausibleGitReference(reference: string): boolean {
  if (!reference.startsWith("refs/")) return false;
  if (reference.includes("..") || reference.includes("@{") || reference.endsWith(".")) return false;
  const forbiddenCharacters = new Set(["~", "^", ":", "?", "*", "[", "\\"]);
  return reference.split("/").every((component) => {
    return (
      component.length > 0 &&
      !component.startsWith(".") &&
      !component.endsWith(".lock") &&
      ![...component].some(
        (character) => character.charCodeAt(0) <= 0x20 || forbiddenCharacters.has(character),
      )
    );
  });
}

function resolveStartDirectory(cwd: string): string | undefined {
  let realPath: string;
  try {
    realPath = realpathSync.native(resolve(cwd));
  } catch {
    return undefined;
  }
  return isExistingDirectory(realPath) ? realPath : undefined;
}

function findGitDirectory(startDirectory: string): GitDirectorySearch | undefined {
  let current = startDirectory;
  for (;;) {
    const inspection = inspectDotGitEntry(join(current, ".git"), current);
    switch (inspection.status) {
      case "found":
        return {
          status: "found",
          path: inspection.gitDirectory,
          bareCandidate: false,
          workTreeDirectory: inspection.workTreeDirectory,
          ownerMismatch: inspection.ownerMismatch,
        };
      case "invalid":
        return { status: "fallback" };
      case "missing":
        if (isValidGitDirectory(current)) {
          return {
            status: "found",
            path: canonicalPath(current),
            bareCandidate: true,
            workTreeDirectory: current,
            ownerMismatch: !isOwnedByGitUser(current),
          };
        }
        if (hasGitObjectStore(current) && isExistingFile(join(current, "HEAD")))
          return { status: "fallback" };
        break;
      case "continue":
        break;
      default: {
        const exhaustive: never = inspection;
        return exhaustive;
      }
    }

    const parent = dirname(current);
    if (parent === current) return undefined;
    // Git stops at a filesystem boundary unless GIT_DISCOVERY_ACROSS_FILESYSTEM is set: https://git-scm.com/docs/git#Documentation/git.txt-GITDISCOVERYACROSSFILESYSTEM
    if (isFilesystemBoundaryBetween(current, parent)) return undefined;
    current = parent;
  }
}

function inspectDotGitEntry(dotGitPath: string, workTreeDirectory: string): DotGitInspection {
  const outcome = statPath(dotGitPath);
  if (outcome.status === "missing") return { status: "missing" };
  if (outcome.status === "error") return { status: "invalid" };

  if (outcome.stats.isDirectory()) {
    if (isValidGitDirectory(dotGitPath)) {
      return {
        status: "found",
        gitDirectory: canonicalPath(dotGitPath),
        workTreeDirectory,
        ownerMismatch: hasGitOwnerMismatch(outcome.stats.uid),
      };
    }
    return isExistingFile(join(dotGitPath, "HEAD"))
      ? { status: "invalid" }
      : { status: "continue" };
  }
  if (outcome.stats.isFile()) {
    const gitDirectory = resolveGitDirectoryFromFile(dotGitPath, workTreeDirectory);
    return gitDirectory === undefined
      ? { status: "invalid" }
      : {
          status: "found",
          gitDirectory,
          workTreeDirectory,
          ownerMismatch: hasGitOwnerMismatch(outcome.stats.uid),
        };
  }
  return { status: "invalid" };
}

function resolveGitDirectoryFromFile(
  dotGitPath: string,
  workTreeDirectory: string,
): string | undefined {
  const content = readUtf8FileWithLimit(dotGitPath);
  if (content === undefined) return undefined;

  const rawTarget = parseGitFileTarget(content);
  if (rawTarget === undefined) return undefined;

  const resolvedGitDirectory = resolveGitReferencePath(workTreeDirectory, rawTarget);
  if (resolvedGitDirectory === undefined || !isValidGitDirectory(resolvedGitDirectory)) {
    return undefined;
  }
  return canonicalPath(resolvedGitDirectory);
}

function resolveCommonGitDirectory(gitDirectory: string): string | undefined {
  const commonDirFilePath = join(gitDirectory, "commondir");
  const outcome = statPath(commonDirFilePath);
  if (outcome.status === "missing") return gitDirectory;
  if (outcome.status === "error" || !outcome.stats.isFile()) return undefined;

  const content = readUtf8FileWithLimit(commonDirFilePath);
  if (content === undefined) return undefined;

  const rawTarget = parseCommonDirTarget(content);
  if (rawTarget === undefined) return undefined;

  const resolvedCommonDirectory = resolveGitReferencePath(gitDirectory, rawTarget);
  if (resolvedCommonDirectory === undefined) return undefined;

  const canonicalCommonDirectory = canonicalPath(resolvedCommonDirectory);
  return isValidCommonGitDirectory(canonicalCommonDirectory) ? canonicalCommonDirectory : undefined;
}

function isValidGitDirectory(directory: string): boolean {
  if (!hasValidHeadFile(directory)) return false;
  return isExistingFile(join(directory, "commondir")) || hasGitObjectStore(directory);
}

function isValidCommonGitDirectory(directory: string): boolean {
  return hasValidHeadFile(directory) && hasGitObjectStore(directory);
}

function hasSupportedRepositoryFormat(directory: string): boolean {
  const configPath = join(directory, "config");
  const configOutcome = statPath(configPath);
  if (configOutcome.status === "missing") return true;
  if (configOutcome.status === "error" || !configOutcome.stats.isFile()) return false;

  const content = readUtf8FileWithLimit(configPath);
  if (content === undefined) return false;

  let inCoreSection = false;
  let repositoryFormatVersion: number | undefined;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;

    const section = /^\[([A-Za-z][A-Za-z0-9.-]*(?:\s+"(?:[^"\\]|\\.)*")?)\]\s*(?:[#;].*)?$/.exec(
      trimmed,
    );
    if (section !== null) {
      const sectionName = section[1]!.trim().toLowerCase();
      if (sectionName.includes(".") || /\s/.test(sectionName)) return false;
      if (sectionName === "extensions" || sectionName === "include" || sectionName === "includeif")
        return false;
      inCoreSection = sectionName === "core";
      continue;
    }
    if (trimmed.startsWith("[")) return false;

    const setting = /^([A-Za-z][A-Za-z0-9-]*)(?:\s*=\s*(.*))?$/.exec(trimmed);
    if (setting === null || setting[2]?.includes('"') || setting[2]?.includes("\\")) return false;
    if (!inCoreSection) continue;

    const key = setting[1]!.toLowerCase();
    const value = setting[2]?.replace(/\s+[;#].*$/, "").trim();
    if (inCoreSection && key === "worktree") return false;
    if (inCoreSection && CORE_BOOLEAN_CONFIG_KEYS.has(key)) {
      if (value !== undefined && !GIT_BOOLEAN_VALUES.has(value.toLowerCase())) return false;
      continue;
    }
    if (!inCoreSection || key !== "repositoryformatversion") continue;
    if (value === undefined || !/^\d+$/.test(value)) return false;
    repositoryFormatVersion = Number(value);
  }

  return repositoryFormatVersion === undefined || repositoryFormatVersion <= 1;
}

function hasValidHeadFile(directory: string): boolean {
  const headPath = join(directory, "HEAD");
  try {
    if (!lstatSync(headPath).isFile()) return false;
  } catch {
    return false;
  }
  const headContent = readUtf8FileWithLimit(headPath);
  return headContent !== undefined && isValidHeadContent(headContent);
}

function hasGitObjectStore(directory: string): boolean {
  if (!isExistingDirectory(join(directory, "objects"))) return false;
  return (
    isExistingDirectory(join(directory, "refs")) || isExistingDirectory(join(directory, "reftable"))
  );
}

function readUtf8FileWithLimit(
  filePath: string,
  maxBytes = MAX_GIT_FILE_BYTES,
): string | undefined {
  if (!isExistingFile(filePath)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > maxBytes) return undefined;

    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead <= maxBytes) {
      const bytesRead = readSync(fd, buffer, totalRead, maxBytes + 1 - totalRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > maxBytes) return undefined;
    return buffer.subarray(0, totalRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      closeFileDescriptorQuietly(fd);
    }
  }
}

function closeFileDescriptorQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    return;
  }
}

function statPath(filePath: string): StatOutcome {
  try {
    return { status: "ok", stats: statSync(filePath) };
  } catch (error) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { status: "missing" };
    }
    return { status: "error" };
  }
}

function isExistingDirectory(filePath: string): boolean {
  const outcome = statPath(filePath);
  return outcome.status === "ok" && outcome.stats.isDirectory();
}

function isExistingFile(filePath: string): boolean {
  const outcome = statPath(filePath);
  return outcome.status === "ok" && outcome.stats.isFile();
}

function isOwnedByGitUser(filePath: string): boolean {
  try {
    return !hasGitOwnerMismatch(statSync(filePath).uid);
  } catch {
    return false;
  }
}

function hasGitOwnerMismatch(ownerUid: number): boolean {
  const effectiveUid = process.geteuid?.();
  if (effectiveUid === undefined) return false;
  if (ownerUid === effectiveUid) return false;
  const sudoUid = effectiveUid === 0 ? Number(process.env.SUDO_UID) : Number.NaN;
  return !Number.isInteger(sudoUid) || ownerUid !== sudoUid;
}

export function isFilesystemBoundaryBetween(left: string, right: string): boolean {
  try {
    return haveDifferentFilesystemDevices(statSync(left).dev, statSync(right).dev);
  } catch {
    return true;
  }
}

export function haveDifferentFilesystemDevices(leftDevice: number, rightDevice: number): boolean {
  return leftDevice !== rightDevice;
}

function canonicalPath(filePath: string): string {
  try {
    return realpathSync.native(filePath);
  } catch {
    return resolve(filePath);
  }
}

function parseSingleLineWithoutNul(content: string): string | undefined {
  if (content.includes("\0")) return undefined;
  const withoutTrailingNewline = content.replace(/(?:\r\n|\n|\r)$/, "");
  if (withoutTrailingNewline.includes("\n") || withoutTrailingNewline.includes("\r")) {
    return undefined;
  }
  return withoutTrailingNewline;
}

function isWindowsRootedWithoutDriveOrUnc(rawPath: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") return false;
  const startsWithSeparator = rawPath.startsWith("/") || rawPath.startsWith("\\");
  return startsWithSeparator && !WINDOWS_UNC_PATH_PATTERN.test(rawPath);
}

function pathModuleForPlatform(platform: NodeJS.Platform): typeof posix | typeof win32 {
  return platform === "win32" ? win32 : posix;
}

function getErrnoCode(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}
