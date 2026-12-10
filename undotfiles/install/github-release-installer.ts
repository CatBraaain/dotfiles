import {
  closeSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  deleteTrackedRelease,
  hasOnlyUnlinkedFiles,
  protectUnlinkedRelease,
  recordLinkedRelease,
  trackedReleases,
  type TrackedRelease,
} from "./github-release-prune.ts";

type GitHubPackage = {
  repo: string;
  asset: string;
  tag?: string;
  tag_regex?: string;
  hardlinks?: Record<string, string>;
};

type Release = { tag: string; assets: unknown[]; prerelease: boolean; publishedAtMs: number };
type ReleaseQuery = "latest" | "list";
type Asset = { name: string; downloadUrl: string; size: number; digest?: string };
type Hardlink = { destination: string; member: string };

const entryKeys = ["repo", "asset", "tag", "tag_regex", "hardlinks"] as const;
const repoPattern = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const assetPatternVariable = /\{\{([A-Z_]+)\}\}/g;
const tagPatternVariable = /\{\{(LATEST_[^{}]*|[A-Z_]+)\}\}/g;
const latestTagVariable =
  /^LATEST(?:_MAJOR(\d+)(?:_MINOR(\d+)(?:_PATCH(\d+))?)?)?_(STABLE|UNSTABLE)$/;
const numericVersionPattern = /^\d+(?:\.\d+)*(?=[+-]|$)/;
const metadataTimeoutMs = 30_000;
const metadataLifetimeMs = 60 * 60 * 1000;
const installTimeoutMs = 120_000;
const millisecondsPerSecond = 1000;

export function parseGitHubPackage(raw: unknown, label: string): GitHubPackage {
  if (!isRecord(raw)) throw new Error(`${label} must be a map`);
  for (const [key, value] of Object.entries(raw)) {
    if (!entryKeys.some((entryKey) => entryKey === key)) {
      throw new Error(`${label} has an unknown field: ${key}`);
    }
    if (key !== "hardlinks" && (typeof value !== "string" || !value.trim())) {
      throw new Error(`${label}.${key} must be a nonempty string`);
    }
  }

  const { repo, asset, tag, tag_regex, hardlinks } = raw;
  if (typeof repo !== "string" || !repoPattern.test(repo) || /\/(\.|\.\.)$/.test(repo)) {
    throw new Error(`${label}.repo must be a GitHub owner/repo`);
  }
  if (typeof asset !== "string") throw new Error(`${label}.asset is required`);
  if (tag !== undefined && tag_regex !== undefined) {
    throw new Error(`${label}.tag and ${label}.tag_regex cannot be combined`);
  }
  compileVersionPattern(asset, `${label}.asset`, "2.0.0");
  if (typeof tag_regex === "string") compileTagPattern(tag_regex, `${label}.tag_regex`);
  if (hardlinks !== undefined) validateHardlinks(hardlinks, `${label}.hardlinks`);
  return raw as GitHubPackage;
}

export async function installGitHubPackage(
  config: GitHubPackage,
  userHome: string,
  { cacheMetadata = false }: { cacheMetadata?: boolean } = {},
): Promise<void> {
  const store = githubStore(userHome);
  const metadataCache = cacheMetadata
    ? join(userHome, ".cache", "dotfiles", "github-releases")
    : undefined;
  const { release, asset, repoDirectory, directory } = await resolvePackage(
    config,
    store,
    metadataCache,
  );
  const links = resolveHardlinks(config, asset, release.tag, userHome);
  assertLinkDestinations(links, store);
  const stored = await storeAsset(asset, directory);
  if (!links.length) {
    protectUnlinkedRelease(directory);
    return;
  }
  assertLinkDestinations(links, store);
  publishHardlinks(links, directory, repoDirectory);
  if (stored) {
    recordLinkedRelease(directory, {
      source: packageSource(config),
      publishedAtMs: release.publishedAtMs,
    });
  }
}

export async function pruneGitHubPackages(
  configs: readonly GitHubPackage[],
  userHome: string,
  deleteId?: string,
): Promise<string[]> {
  const store = githubStore(userHome);
  const candidates = new Map<string, { repo: string; entry: TrackedRelease }>();
  for (const repoConfigs of Map.groupBy(configs, (config) => pathKey(config.repo)).values()) {
    const { repo } = repoConfigs[0]!;
    const sources = new Set(repoConfigs.map(packageSource));
    const tracked = trackedReleases(store, repo).filter(
      (entry) =>
        (deleteId === undefined || entry.id === deleteId) && sources.has(entry.record.source),
    );
    if (!tracked.length) continue;

    const currentDirectories = new Set<string>();
    const installedReleases = new Map<string, number>();
    for (const config of repoConfigs) {
      const { release, asset, directory } = await resolvePackage(config, store);
      currentDirectories.add(pathKey(directory));
      if (
        lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() &&
        resolveHardlinks(config, asset, release.tag, userHome).length
      ) {
        installedReleases.set(packageSource(config), release.publishedAtMs);
      }
    }
    for (const entry of tracked) {
      const installed = installedReleases.get(entry.record.source);
      if (
        installed !== undefined &&
        entry.record.publishedAtMs < installed &&
        !currentDirectories.has(pathKey(entry.directory)) &&
        hasOnlyUnlinkedFiles(entry.directory)
      ) {
        candidates.set(entry.id, { repo, entry });
      }
    }
  }

  if (deleteId === undefined) return [...candidates.keys()].sort();
  const selected = candidates.get(deleteId);
  if (!selected) throw new Error(`GitHub cache entry is not eligible for pruning: ${deleteId}`);
  deleteTrackedRelease(store, selected.repo, selected.entry);
  return [deleteId];
}

function githubStore(userHome: string): string {
  return join(userHome, ".local", "opt", "github");
}

function packageSource(config: GitHubPackage): string {
  return JSON.stringify([config.asset, config.tag ?? null, config.tag_regex ?? null]);
}

async function resolvePackage(config: GitHubPackage, store: string, metadataCache?: string) {
  const release = await resolveRelease(config, metadataCache);
  const asset = selectAsset(config, release);
  const releaseDirectory = release.tag.replaceAll("%", "%25").replaceAll("/", "%2F");
  assertDirectoryName(releaseDirectory, "release tag");
  assertDirectoryName(asset.name, "asset name");
  const repoDirectory = join(store, ...config.repo.split("/"));
  const directory = join(repoDirectory, releaseDirectory, asset.name);
  return { release, asset, repoDirectory, directory };
}

function validateHardlinks(hardlinks: unknown, label: string): void {
  if (!isRecord(hardlinks)) throw new Error(`${label} must be a map`);
  for (const [destination, member] of Object.entries(hardlinks)) {
    if (!destination.trim() || destination.includes("\0"))
      throw new Error(`${label} has an invalid destination`);
    if (typeof member !== "string") throw new Error(`${label}.${destination} must be a string`);
    validateArchiveMember(expandVersion(member, "2.0.0"), `${label}.${destination}`);
  }
}

function resolveHardlinks(
  config: GitHubPackage,
  asset: Asset,
  tag: string,
  userHome: string,
): Hardlink[] {
  const defaults = /\.exe$/i.test(asset.name) ? { [`.local/bin/${asset.name}`]: asset.name } : {};
  return Object.entries(config.hardlinks ?? defaults).map(([destination, member]) => {
    const expandedMember = config.hardlinks ? expandVersion(member, versionOf(tag)) : member;
    validateArchiveMember(expandedMember, `hardlinks.${destination}`);
    return { destination: resolveDestination(userHome, destination), member: expandedMember };
  });
}

function resolveDestination(userHome: string, path: string): string {
  if (process.platform === "win32" && /^[a-z]:/i.test(path) && !isAbsolute(path)) {
    return resolve(path);
  }
  return resolve(userHome, path.replace(/^~(?=[/\\])/, "."));
}

function sameFile(left: string, right: string): boolean {
  const leftStat = lstatSync(left, { bigint: true, throwIfNoEntry: false });
  const rightStat = lstatSync(right, { bigint: true, throwIfNoEntry: false });
  return (
    !!leftStat?.isFile() &&
    !!rightStat?.isFile() &&
    leftStat.ino !== 0n &&
    leftStat.ino === rightStat.ino &&
    leftStat.dev === rightStat.dev
  );
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.replace(/[. ]+$/, "").toLowerCase() : path;
}

function directoryLocation(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(directoryLocation(dirname(path)), basename(path));
  }
}

function assertLinkDestinations(links: Hardlink[], store: string): void {
  const storeKeys = [pathKey(store), pathKey(directoryLocation(store))];
  const destinations = new Set<string>();
  for (const { destination } of links) {
    const resolved = join(directoryLocation(dirname(destination)), basename(destination));
    const destinationKey = pathKey(resolved);
    if (
      storeKeys.some((key) => destinationKey === key || destinationKey.startsWith(`${key}${sep}`))
    ) {
      throw new Error(`Hardlink destination is inside the GitHub store: ${destination}`);
    }
    if (destinations.has(destinationKey)) throw new Error(`Duplicate hardlink: ${destination}`);
    destinations.add(destinationKey);
  }
}

function publishHardlinks(links: Hardlink[], directory: string, repoDirectory: string): void {
  const failures: string[] = [];
  const byMember = Map.groupBy(links, ({ member }) => pathKey(member));
  for (const memberLinks of byMember.values()) {
    const { member } = memberLinks[0]!;
    try {
      const executable = validateExecutable(directory, member);
      for (const { destination } of memberLinks)
        assertLinkReplaceable(destination, executable, repoDirectory);
      for (const { destination } of memberLinks) linkExecutable(destination, executable);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length) throw new Error(failures.join("; "));
}

function assertLinkReplaceable(path: string, executable: string, repoDirectory: string): void {
  const existing = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!existing || existing.isSymbolicLink() || sameFile(path, executable)) return;
  if (existing.isFile() && existing.nlink > 1n) {
    const repoFiles = readdirSync(repoDirectory, { withFileTypes: true, recursive: true });
    if (
      repoFiles.some(
        (entry) =>
          entry.isFile() &&
          /\.exe$/i.test(entry.name) &&
          sameFile(path, join(entry.parentPath, entry.name)),
      )
    )
      return;
  }
  throw new Error(`Hardlink destination is not managed by this GitHub package: ${path}`);
}

async function storeAsset(asset: Asset, directory: string): Promise<boolean> {
  const isZip = /\.zip$/i.test(asset.name);
  const existing = lstatSync(directory, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`Invalid package directory: ${directory}`);
    if (!isZip) validateExecutable(directory, asset.name);
    return false;
  }

  const releaseDirectory = dirname(directory);
  mkdirSync(releaseDirectory, { recursive: true });
  const stagingDirectory = await mkdtemp(join(releaseDirectory, ".staging-"));
  try {
    const payload = join(stagingDirectory, "payload");
    mkdirSync(payload);
    const download = isZip ? join(stagingDirectory, "release.zip") : join(payload, asset.name);
    await downloadAsset(asset, download);
    if (isZip) extractZip(download, payload);
    else validateExecutable(payload, asset.name);
    if (lstatSync(directory, { throwIfNoEntry: false })) {
      throw new Error(`Package directory already exists: ${directory}`);
    }
    renameSync(payload, directory);
    return true;
  } finally {
    rmSync(stagingDirectory, { recursive: true, force: true });
  }
}

function validateExecutable(directory: string, member: string): string {
  const segments = member.split("/");
  const executableName = segments.pop()!;
  let parent = directory;
  for (const segment of segments) {
    parent = join(parent, segment);
    if (!lstatSync(parent, { throwIfNoEntry: false })?.isDirectory()) {
      throw new Error(`Invalid executable path in package: ${join(directory, member)}`);
    }
  }
  const executable = join(parent, executableName);
  if (!lstatSync(executable, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing executable in package: ${executable}`);
  }
  assertWindowsExecutable(executable, executable);
  return executable;
}

function linkExecutable(link: string, executable: string): void {
  if (sameFile(link, executable)) return;
  const parent = dirname(link);
  mkdirSync(parent, { recursive: true });
  const stagingDirectory = mkdtempSync(join(parent, ".github-link-"));
  try {
    const staged = join(stagingDirectory, basename(link));
    linkSync(executable, staged);
    renameSync(staged, link);
  } finally {
    rmSync(stagingDirectory, { recursive: true, force: true });
  }
}

function assertDirectoryName(name: string, label: string): void {
  if (isInvalidPathSegment(name)) throw new Error(`Unsupported ${label}: ${name}`);
}

const invalidPathSegment =
  /[. ]$|[/\\:*?"<>|\p{Cc}]|^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:[. ]|$)/iu;

function isInvalidPathSegment(name: string): boolean {
  return !name || invalidPathSegment.test(name);
}

function validateArchiveMember(path: string, label: string): void {
  if (path.split("/").some(isInvalidPathSegment) || !/\.exe$/i.test(path)) {
    throw new Error(`${label} must be a relative .exe path with forward slashes`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compilePattern(
  pattern: string,
  label: string,
  variablePattern: RegExp,
  resolveVariable: (name: string) => string,
): RegExp {
  const expanded = pattern.replace(variablePattern, (_, name: string) =>
    RegExp.escape(resolveVariable(name)),
  );
  try {
    return new RegExp(expanded);
  } catch (error) {
    throw new Error(`${label} is not a valid regular expression`, { cause: error });
  }
}

function compileVersionPattern(pattern: string, label: string, version: string): RegExp {
  return compilePattern(pattern, label, assetPatternVariable, (name) => {
    if (name !== "VERSION") throw new Error(`${label} has an unknown variable: ${name}`);
    return version;
  });
}

function expandVersion(pattern: string, version: string): string {
  return pattern.replace(assetPatternVariable, (_, name: string) => {
    if (name !== "VERSION") throw new Error(`Unknown hardlinks variable: ${name}`);
    return version;
  });
}

function compileTagPattern(pattern: string, label: string, releases?: readonly Release[]): RegExp {
  return compilePattern(pattern, label, tagPatternVariable, (name) => {
    const variable = latestTagVariable.exec(name);
    if (!variable) throw new Error(`${label} has an unknown variable: ${name}`);
    if (!releases) return "v0.0.0";

    const [, major, minor, patch, stability] = variable;
    const versionPrefix = [major, minor, patch].filter((part) => part !== undefined).map(BigInt);
    const prerelease = stability === "UNSTABLE";
    const release = releases.find(
      (release) =>
        release.prerelease === prerelease && matchesVersionPrefix(release.tag, versionPrefix),
    );
    if (!release) throw new Error(`${label} could not resolve ${name}`);
    return release.tag;
  });
}

function matchesVersionPrefix(tag: string, prefix: readonly bigint[]): boolean {
  if (!prefix.length) return true;
  const parts = numericVersionPattern.exec(versionOf(tag))?.[0].split(".");
  return prefix.every((expected, index) => {
    const part = parts?.[index];
    return part !== undefined && BigInt(part) === expected;
  });
}

function versionOf(tag: string): string {
  return tag.replace(/^v/, "");
}

async function resolveRelease(config: GitHubPackage, metadataCache?: string): Promise<Release> {
  const { repo, tag, tag_regex: tagRegex } = config;
  const query = tag === undefined && tagRegex === undefined ? "latest" : "list";
  const releases = await loadPublishedReleases(repo, query, metadataCache);
  if (query === "latest") return releases[0]!;
  releases.sort((left, right) => right.publishedAtMs - left.publishedAtMs);
  if (tagRegex === undefined) {
    const release = releases.find((release) => release.tag === tag);
    if (release) return release;
    throw new Error(`No published release matches tag ${tag} for ${config.repo}`);
  }
  const pattern = compileTagPattern(tagRegex, "tag_regex", releases);
  const release = releases.find(({ tag }) => pattern.test(tag));
  if (release) return release;
  throw new Error(`No published release matches tag_regex ${tagRegex} for ${config.repo}`);
}

async function loadPublishedReleases(
  repo: string,
  query: ReleaseQuery,
  metadataCache?: string,
): Promise<Release[]> {
  const cachePath =
    metadataCache && join(metadataCache, `${repo.toLowerCase().replace("/", "+")}.${query}.json`);
  if (cachePath) {
    const cached = parseReleaseMetadata(readReleaseMetadata(cachePath), query);
    if (cached) return cached;
  }

  const releasesUrl = `https://api.github.com/repos/${repo}/releases`;
  const raw =
    query === "latest"
      ? [await (await fetchReleaseFile(`${releasesUrl}/latest`, metadataTimeoutMs)).json()]
      : await fetchReleaseList(releasesUrl, repo);
  const releases = parseReleaseMetadata(raw, query);
  if (!releases) throw new Error(`No stable release found for ${repo}`);
  if (cachePath) saveReleaseMetadata(cachePath, raw);
  return releases;
}

function parseReleaseMetadata(raw: unknown, query: ReleaseQuery): Release[] | undefined {
  if (!Array.isArray(raw)) return;
  if (query === "latest") {
    const release = publishedRelease(raw[0]);
    return raw.length === 1 && release && !release.prerelease ? [release] : undefined;
  }
  const releases: Release[] = [];
  for (const entry of raw) {
    const release = publishedRelease(entry);
    if (!release) return;
    releases.push(release);
  }
  return releases;
}

async function fetchReleaseList(releasesUrl: string, repo: string): Promise<unknown[]> {
  const releases: unknown[] = [];
  for (let page = 1; ; page += 1) {
    const response = await fetchReleaseFile(
      `${releasesUrl}?per_page=100&page=${page}`,
      metadataTimeoutMs,
    );
    const pageReleases: unknown = await response.json();
    if (!Array.isArray(pageReleases)) throw new Error(`Invalid release list for ${repo}`);
    releases.push(...pageReleases.filter(publishedRelease));
    if (!response.headers.get("link")?.includes('rel="next"')) return releases;
  }
}

function readReleaseMetadata(cachePath: string): unknown {
  try {
    const stat = lstatSync(cachePath, { throwIfNoEntry: false });
    if (!stat?.isFile()) return;
    const ageMs = Date.now() - Math.floor(stat.mtimeMs);
    if (ageMs >= 0 && ageMs < metadataLifetimeMs) {
      return JSON.parse(readFileSync(cachePath, "utf8"));
    }
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    console.warn(`Could not read GitHub release metadata cache ${cachePath}: ${error}`);
  }
}

function saveReleaseMetadata(cachePath: string, releases: unknown[]): void {
  try {
    const directory = dirname(cachePath);
    mkdirSync(directory, { recursive: true });
    const stagingDirectory = mkdtempSync(join(directory, ".metadata-"));
    try {
      const staged = join(stagingDirectory, "releases.json");
      writeFileSync(staged, JSON.stringify(releases));
      renameSync(staged, cachePath);
    } finally {
      rmSync(stagingDirectory, { recursive: true, force: true });
    }
  } catch (error) {
    console.warn(`Could not save GitHub release metadata cache ${cachePath}: ${error}`);
  }
}

function publishedRelease(value: unknown): Release | undefined {
  if (
    !isRecord(value) ||
    value.draft !== false ||
    typeof value.prerelease !== "boolean" ||
    typeof value.tag_name !== "string" ||
    !value.tag_name ||
    !Array.isArray(value.assets) ||
    typeof value.published_at !== "string"
  )
    return;
  const publishedAtMs = Date.parse(value.published_at);
  if (!Number.isFinite(publishedAtMs)) return;
  return { tag: value.tag_name, assets: value.assets, prerelease: value.prerelease, publishedAtMs };
}

function selectAsset(config: GitHubPackage, release: Release): Asset {
  const pattern = compileVersionPattern(config.asset, "asset", versionOf(release.tag));
  const matches = release.assets.filter(
    (asset) =>
      isRecord(asset) &&
      typeof asset.name === "string" &&
      /\.(?:exe|zip)$/i.test(asset.name) &&
      pattern.test(asset.name),
  );
  const [asset] = matches;
  if (matches.length !== 1 || !isRecord(asset)) {
    throw new Error(
      `Expected one matching asset for ${config.repo}@${release.tag}, found ${matches.length}`,
    );
  }
  if (
    typeof asset.name !== "string" ||
    typeof asset.browser_download_url !== "string" ||
    typeof asset.size !== "number" ||
    !Number.isSafeInteger(asset.size) ||
    asset.size <= 0
  ) {
    throw new Error(`Invalid asset metadata for ${config.repo}@${release.tag}`);
  }
  const url = new URL(asset.browser_download_url);
  const releasePath = `/${config.repo}/releases/download/`.toLowerCase();
  if (
    url.origin !== "https://github.com" ||
    url.username ||
    url.password ||
    !url.pathname.toLowerCase().startsWith(releasePath)
  ) {
    throw new Error(`Invalid asset download URL for ${config.repo}@${release.tag}`);
  }
  return {
    name: asset.name,
    downloadUrl: url.href,
    size: asset.size,
    digest: typeof asset.digest === "string" ? asset.digest : undefined,
  };
}

async function hashFile(file: string): Promise<string> {
  return Bun.SHA256.hash(await Bun.file(file).arrayBuffer(), "hex");
}

async function fetchReleaseFile(url: string, timeoutMs: number): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (response.ok) return response;
  const failure = `GitHub release request failed: HTTP ${response.status} (${url})`;
  const retry =
    new URL(url).hostname === "api.github.com" ? await rateLimitRetry(response) : undefined;
  throw new Error(retry ? `${failure}: GitHub API rate limit reached. ${retry}` : failure);
}

async function rateLimitRetry(response: Response): Promise<string | undefined> {
  const { status, headers } = response;
  if (status !== 403 && status !== 429) return;
  const retryAfter = headers.get("retry-after");
  const quotaExhausted = headers.get("x-ratelimit-remaining") === "0";
  if (status === 403 && retryAfter === null && !quotaExhausted) {
    const body: unknown = await response.json().catch(() => undefined);
    const message = isRecord(body) ? body.message : undefined;
    if (typeof message !== "string" || !message.toLowerCase().includes("secondary rate limit"))
      return;
  }
  const retryAfterMs = Number(retryAfter) * millisecondsPerSecond;
  const resetMs = quotaExhausted
    ? Number(headers.get("x-ratelimit-reset")) * millisecondsPerSecond
    : 0;
  const retryAt = new Date(retryAfterMs > 0 ? Date.now() + retryAfterMs : resetMs);
  if (retryAt.getTime() > 0) {
    return `Retry after ${retryAt.toLocaleString(undefined, { timeZoneName: "short" })}.`;
  }
  return "Wait at least one minute before retrying.";
}

async function downloadAsset(asset: Asset, path: string): Promise<void> {
  const response = await fetchReleaseFile(asset.downloadUrl, installTimeoutMs);
  if ((await Bun.write(path, response)) !== asset.size)
    throw new Error(`Incomplete download: ${asset.name}`);
  if (asset.digest && asset.digest !== `sha256:${await hashFile(path)}`) {
    throw new Error(`Digest does not match: ${asset.name}`);
  }
}

const expandZipScript = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$payload = [Convert]::FromBase64String([Console]::In.ReadToEnd())
$paths = [Text.Encoding]::UTF8.GetString($payload) | ConvertFrom-Json
$zip = [IO.Compression.ZipFile]::OpenRead($paths.archive)
try {
    foreach ($entry in $zip.Entries) {
        foreach ($segment in $entry.FullName.TrimEnd('/').Split('/')) {
            if (!$segment -or $segment -match '${invalidPathSegment.source}') {
                throw "Invalid ZIP path: $($entry.FullName)"
            }
        }
    }
} finally {
    $zip.Dispose()
}
[IO.Compression.ZipFile]::ExtractToDirectory($paths.archive, $paths.directory)
`,
  "utf16le",
).toString("base64");

function extractZip(archive: string, directory: string): void {
  const powershell = process.platform === "win32" ? "powershell" : "pwsh";
  const result = Bun.spawnSync(
    [powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", expandZipScript],
    {
      stdin: Buffer.from(Buffer.from(JSON.stringify({ archive, directory })).toString("base64")),
      stdout: "ignore",
      stderr: "pipe",
      timeout: installTimeoutMs,
    },
  );
  if (result.exitCode !== 0) {
    throw new Error(`Could not extract ZIP: ${result.stderr.toString().trim()}`);
  }
}

function assertWindowsExecutable(path: string, assetName: string): void {
  const dosHeaderSize = 64;
  const peHeaderPointer = 60;
  const peSectionCountOffset = 6;
  const peOptionalSizeOffset = 20;
  const peCharacteristicsOffset = 22;
  const peOptionalMagicOffset = 24;
  const pe32OptionalHeaderMinimum = 96;
  const pe32PlusOptionalHeaderMinimum = 112;
  const peSectionHeaderSize = 40;
  const peExecutableImage = 0x0002;
  const peDynamicLibrary = 0x2000;
  const dosSignature = 0x5a4d;
  const peSignature = 0x00004550;
  const pe32Magic = 0x10b;
  const pe32PlusMagic = 0x20b;
  const invalidFormat = new Error(`Not a Windows executable: ${assetName}`);

  const fd = openSync(path, "r");
  try {
    const dos = Buffer.alloc(dosHeaderSize);
    if (
      readSync(fd, dos, 0, dos.length, 0) !== dos.length ||
      dos.readUInt16LE(0) !== dosSignature
    ) {
      throw invalidFormat;
    }
    const peOffset = dos.readUInt32LE(peHeaderPointer);
    const pe = Buffer.alloc(peOptionalMagicOffset + 2);
    if (
      peOffset < dosHeaderSize ||
      readSync(fd, pe, 0, pe.length, peOffset) !== pe.length ||
      pe.readUInt32LE(0) !== peSignature
    )
      throw invalidFormat;
    const characteristics = pe.readUInt16LE(peCharacteristicsOffset);
    const magic = pe.readUInt16LE(peOptionalMagicOffset);
    if (
      (characteristics & peExecutableImage) === 0 ||
      (characteristics & peDynamicLibrary) !== 0 ||
      (magic !== pe32Magic && magic !== pe32PlusMagic)
    )
      throw invalidFormat;

    const optionalSize = pe.readUInt16LE(peOptionalSizeOffset);
    const minimumSize =
      magic === pe32Magic ? pe32OptionalHeaderMinimum : pe32PlusOptionalHeaderMinimum;
    const sectionCount = pe.readUInt16LE(peSectionCountOffset);
    const sectionsEnd =
      peOffset + peOptionalMagicOffset + optionalSize + sectionCount * peSectionHeaderSize;
    if (optionalSize < minimumSize || sectionCount === 0 || sectionsEnd > fstatSync(fd).size) {
      throw invalidFormat;
    }
  } finally {
    closeSync(fd);
  }
}

if (import.meta.main) {
  const payload = process.argv[2];
  if (!payload) throw new Error("Expected an encoded GitHub package definition");
  const userHome = process.env.USERPROFILE;
  if (!userHome || !isAbsolute(userHome)) {
    throw new Error("environment variable USERPROFILE must be an absolute path");
  }
  const raw: unknown = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  await installGitHubPackage(parseGitHubPackage(raw, "github"), userHome, { cacheMetadata: true });
}
