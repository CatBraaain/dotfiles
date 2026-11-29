import { readdirSync } from "node:fs";
import { join, win32 } from "node:path";
import { isDrivePath, WindowsPathLookup } from "./windows-path-identity.ts";

export type UncertainGlobBranch = {
  directory: string;
  prefixDepth: number;
  maxDepth: number;
  asciiCaseMatcher?: RegExp;
};

export type PathSnapshot = { paths: string[]; uncertainSubtrees?: UncertainGlobBranch[] };
export type GlobCache = Map<string, PathSnapshot>;

export function globCacheKey(resolvedPattern: string, name: string): string {
  return JSON.stringify([resolvedPattern, name]);
}

export type StartupGlobPlan = { name: string; patterns: string[] };

export function expandBraces(pattern: string): string[] {
  const braceStart = pattern.indexOf("{");
  if (braceStart === -1) return [pattern];
  const braceEnd = pattern.indexOf("}", braceStart);
  if (braceEnd === -1) return [pattern];
  const choices = pattern.slice(braceStart + 1, braceEnd).split(",");
  return choices.flatMap((choice) =>
    expandBraces(`${pattern.slice(0, braceStart)}${choice}${pattern.slice(braceEnd + 1)}`),
  );
}

export function globToRegExp(pattern: string, name: string): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern.charAt(index);
    const literalToken = /^\0(?:repo|[0-9a-f]+);/.exec(pattern.slice(index));
    if (literalToken) {
      source += restoreRepositoryName(literalToken[0], name).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      index += literalToken[0].length - 1;
    } else if (character === "*") {
      if (pattern[index + 1] === "*") {
        const hasFollowingSlash = pattern[index + 2] === "/";
        source += hasFollowingSlash ? "(?:.*/)?" : ".*";
        index += hasFollowingSlash ? 2 : 1;
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else if (character === "[") {
      const end = pattern.indexOf("]", index + 1);
      if (end === -1) source += "\\[";
      else {
        const characterClass = pattern.slice(index, end + 1);
        source += characterClass.replace(
          /(\\*)\0(?:repo|[0-9a-f]+);/g,
          (token, backslashes: string) => {
            const literal = restoreRepositoryName(token.slice(backslashes.length), name);
            const escaped = literal
              .split("")
              .map((character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`)
              .join("");
            return backslashes.slice(0, backslashes.length - (backslashes.length % 2)) + escaped;
          },
        );
        index = end;
      }
    } else {
      source += character.replace(/[\\^$+.()|{}]/g, "\\$&");
    }
  }
  return new RegExp(`${source}$`);
}

export function hasGlob(pattern: string): boolean {
  return /[*?[]/.test(pattern);
}

export function restoreRepositoryName(pattern: string, name: string): string {
  return pattern.replace(/\0(repo|[0-9a-f]+);/g, (_, token: string) =>
    token === "repo" ? name : String.fromCodePoint(Number.parseInt(token, 16)),
  );
}

function isWindowsDriveGlob(absolutePattern: string): boolean {
  return process.platform === "win32" && isDrivePath(absolutePattern);
}

export function expandGlobPattern(absolutePattern: string, name: string): PathSnapshot {
  return runGlobScan(expandGlob(absolutePattern, name));
}

function* expandGlob(absolutePattern: string, name: string): GlobScan<PathSnapshot> {
  if (isWindowsDriveGlob(absolutePattern))
    return yield* scanWindowsDriveGlob(absolutePattern, name, new WindowsPathLookup());
  const match = createLegacyGlobMatch(absolutePattern, name);
  yield* scanGlob(legacyGlobPrefix(absolutePattern, name), [match]);
  return { paths: match.paths };
}

type GlobMatch = { matchesPath(path: string): boolean; paths: string[] };
type GlobEntry = { name: string; isDirectory(): boolean; isSymbolicLink(): boolean };
type GlobScan<Result> = Generator<string, Result, GlobEntry[] | undefined>;

function createLegacyGlobMatch(absolutePattern: string, name: string): GlobMatch {
  const regexes = expandBraces(absolutePattern).map((pattern) => globToRegExp(pattern, name));
  return { matchesPath: (path) => regexes.some((regex) => regex.test(path)), paths: [] };
}

export function expandWindowsDriveGlob(
  pattern: string,
  name: string,
  lookup = new WindowsPathLookup(),
  listDirectory?: (path: string) => GlobEntry[],
): PathSnapshot {
  return runGlobScan(scanWindowsDriveGlob(pattern, name, lookup), listDirectory);
}

function* scanWindowsDriveGlob(
  pattern: string,
  name: string,
  lookup: WindowsPathLookup,
): GlobScan<PathSnapshot> {
  const glob = windowsDriveGlob(pattern, name);
  const prefix = lookup.inspect(glob.prefix);
  const suffix = globToRegExp(glob.suffixPattern, name);
  const maxDepth = maxGlobDepth(glob.suffixPattern, name);
  const uncertainty = {
    prefixDepth: drivePathDepth(prefix.spelling),
    maxDepth,
    asciiCaseMatcher:
      !glob.suffixPattern.includes("[^") && isAscii(restoreRepositoryName(glob.suffixPattern, name))
        ? new RegExp(suffix.source, "i")
        : undefined,
  };
  if (prefix.state === "unverified")
    return { paths: [], uncertainSubtrees: [{ ...uncertainty, directory: prefix.spelling }] };
  if (prefix.state === "missing" || !prefix.directory) return { paths: [] };
  const paths: string[] = [];
  const { uncertainSubtrees } = yield* scanGlob(
    prefix.spelling,
    [
      {
        paths,
        matchesPath: (path) =>
          suffix.test(relativeToGlobPrefix(path.replaceAll("\\", "/"), prefix.spelling)),
      },
    ],
    uncertainty,
  );
  return uncertainSubtrees.length === 0 ? { paths } : { paths, uncertainSubtrees };
}

function* scanGlob(
  root: string,
  matches: GlobMatch[],
  windows?: Omit<UncertainGlobBranch, "directory">,
): GlobScan<{ uncertainSubtrees: UncertainGlobBranch[]; hadReadError: boolean }> {
  const uncertainSubtrees: UncertainGlobBranch[] = [];
  let hadReadError = false;
  yield* walk(root, 0);
  return { uncertainSubtrees, hadReadError };

  function* walk(directory: string, depth: number): GlobScan<void> {
    if (windows && depth >= windows.maxDepth) return;
    const entries = yield directory;
    if (entries === undefined) {
      hadReadError = true;
      if (windows) uncertainSubtrees.push({ ...windows, directory });
      return;
    }
    for (const entry of entries) {
      if (windows && entry.isSymbolicLink()) continue;
      const path = windows ? win32.join(directory, entry.name) : join(directory, entry.name);
      for (const match of matches) {
        if (match.matchesPath(path)) match.paths.push(path);
      }
      if (entry.isDirectory()) yield* walk(path, depth + 1);
    }
  }
}

function runGlobScan<Result>(
  scan: GlobScan<Result>,
  listDirectory = (path: string): GlobEntry[] => readdirSync(path, { withFileTypes: true }),
): Result {
  let step = scan.next();
  while (!step.done) {
    let entries: GlobEntry[] | undefined;
    try {
      entries = listDirectory(step.value);
    } catch {
      entries = undefined;
    }
    step = scan.next(entries);
  }
  return step.value;
}

function legacyGlobPrefix(absolutePattern: string, name: string): string {
  let staticPrefix = "";
  for (const segment of absolutePattern.split("/")) {
    if (hasGlob(segment) || segment.includes("{")) break;
    staticPrefix = staticPrefix ? join(staticPrefix, segment) : segment || "/";
  }
  return restoreRepositoryName(staticPrefix, name);
}

export function windowsDriveGlob(absolutePattern: string, name: string) {
  const pattern = absolutePattern.replaceAll("\\", "/");
  const segments = pattern.split("/");
  const firstGlob = segments.findIndex(hasGlob);
  const prefix = restoreRepositoryName(`${segments.slice(0, firstGlob).join("/")}/`, name);
  const suffixPattern = segments.slice(firstGlob).join("/");
  return { prefix, suffixPattern };
}

function maxGlobDepth(pattern: string, name: string): number {
  let depth = 1;
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === "*" && pattern[index + 1] === "*") return Infinity;
    if (character === "/") depth++;
    if (character !== "[") continue;
    const end = pattern.indexOf("]", index + 1);
    if (end === -1) continue;
    if (globToRegExp(pattern.slice(index, end + 1), name).test("/")) depth++;
    index = end;
  }
  return depth;
}

export function drivePathDepth(path: string): number {
  return path.split(/[/\\]/).filter(Boolean).length;
}

export function isAscii(value: string): boolean {
  return /^[ -~]*$/.test(value);
}

export function relativeToGlobPrefix(path: string, prefix: string): string {
  return path.slice(prefix.length + (prefix.endsWith("/") ? 0 : 1));
}

export function scanStartupGlobs(plan: StartupGlobPlan): GlobCache {
  return runGlobScan(collectStartupGlobs(plan));
}

function* collectStartupGlobs({ name, patterns }: StartupGlobPlan): GlobScan<GlobCache> {
  const globCache: GlobCache = new Map();
  const matchesByRoot = new Map<string, GlobMatch[]>();
  for (const pattern of patterns) {
    const key = globCacheKey(pattern, name);
    if (process.platform === "win32") {
      globCache.set(key, yield* expandGlob(pattern, name));
      continue;
    }
    const root = legacyGlobPrefix(pattern, name);
    const match = createLegacyGlobMatch(pattern, name);
    globCache.set(key, { paths: match.paths });
    const matches = matchesByRoot.get(root);
    if (matches) matches.push(match);
    else matchesByRoot.set(root, [match]);
  }
  for (const [root, matches] of matchesByRoot) {
    const { hadReadError } = yield* scanGlob(root, matches);
    if (!hadReadError) continue;
    for (const match of matches.slice(1)) {
      match.paths.length = 0;
      yield* scanGlob(root, [match]);
    }
  }
  return globCache;
}
