import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

type GitHubPackage = {
  repo: string;
  asset: string;
  tag?: string;
  tag_regex?: string;
  extract?: string;
  to?: string;
  alias?: string;
};

type Release = { tag: string; assets: unknown[]; prerelease: boolean; publishedAtMs: number };
type Asset = { name: string; downloadUrl: string; size: number; digest?: string };

const entryKeys = ["repo", "asset", "tag", "tag_regex", "extract", "to", "alias"] as const;
const repoPattern = /^[a-z\d][a-z\d-]*\/[a-z\d_.-]+$/i;
const assetPatternVariable = /\{\{([A-Z_]+)\}\}/g;
const tagPatternVariable = /\{\{(LATEST_[^{}]*|[A-Z_]+)\}\}/g;
const latestTagVariable =
  /^LATEST(?:_MAJOR(\d+)(?:_MINOR(\d+)(?:_PATCH(\d+))?)?)?_(STABLE|UNSTABLE)$/;
const numericVersionPattern = /^\d+(?:\.\d+)*(?=[+-]|$)/;
const metadataTimeoutMs = 30_000;
const installTimeoutMs = 120_000;

export function parseGitHubPackage(raw: unknown, label: string): GitHubPackage {
  if (!isRecord(raw)) throw new Error(`${label} must be a map`);
  for (const [key, value] of Object.entries(raw)) {
    if (!entryKeys.some((entryKey) => entryKey === key)) {
      throw new Error(`${label} has an unknown field: ${key}`);
    }
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`${label}.${key} must be a nonempty string`);
    }
  }

  const { repo, asset, tag, tag_regex, extract, to } = raw;
  if (typeof repo !== "string" || !repoPattern.test(repo) || /\/(\.|\.\.)$/.test(repo)) {
    throw new Error(`${label}.repo must be a GitHub owner/repo`);
  }
  if (typeof asset !== "string") throw new Error(`${label}.asset is required`);
  if (tag !== undefined && tag_regex !== undefined) {
    throw new Error(`${label}.tag and ${label}.tag_regex cannot be combined`);
  }
  if (extract !== undefined && to === undefined) {
    throw new Error(`${label}.to is required when extract selects a ZIP member`);
  }
  const config = raw as GitHubPackage;
  compileVersionPattern(asset, `${label}.asset`, "2.0.0");
  if (config.tag_regex) compileTagPattern(config.tag_regex, `${label}.tag_regex`);
  if (config.extract) {
    validateArchiveMember(config.extract, `${label}.extract`);
    compileVersionPattern(config.extract, `${label}.extract`, "2.0.0");
  }
  return config;
}

export async function installGitHubPackage(config: GitHubPackage, userHome: string): Promise<void> {
  const link = resolveDestination(userHome, config.to ?? defaultDestination(config.repo));
  const alias = config.alias && resolveDestination(userHome, config.alias);
  if (alias) assertAliasReplaceable(alias, link);
  const release = await resolveRelease(config);
  const asset = selectAsset(config, release);
  const executable = await storeExecutable(config, release.tag, asset, basename(link), userHome);
  linkExecutable(link, executable);
  if (alias) linkExecutable(alias, executable);
  removeOtherReleases(config.repo, release.tag, userHome);
}

function defaultDestination(repo: string): string {
  return `.local/bin/${repo.split("/")[1]}.exe`;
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

function assertAliasReplaceable(alias: string, link: string): void {
  if (pathKey(alias) === pathKey(link)) {
    throw new Error(`Alias must differ from the executable: ${alias}`);
  }
  const aliasStat = lstatSync(alias, { throwIfNoEntry: false });
  if (!aliasStat || aliasStat.isSymbolicLink() || sameFile(alias, link)) return;
  throw new Error(`Alias already exists and is not a link: ${alias}`);
}

async function storeExecutable(
  config: GitHubPackage,
  tag: string,
  asset: Asset,
  name: string,
  userHome: string,
): Promise<string> {
  assertDirectoryName(tag, "release tag");
  const directory = join(repositoryDirectory(userHome, config.repo), tag);
  const executable = join(directory, name);
  if (existsSync(executable)) return executable;
  mkdirSync(directory, { recursive: true });
  const stagingDirectory = await mkdtemp(join(directory, ".staging-"));
  try {
    const download = join(stagingDirectory, config.extract ? "release.zip" : "executable.exe");
    await downloadAsset(asset, download);
    const staged = config.extract
      ? extractExecutable(download, expandVersion(config.extract, versionOf(tag)), stagingDirectory)
      : download;
    assertWindowsExecutable(staged, asset.name);
    renameSync(staged, executable);
  } finally {
    removeWhenNotInUse(stagingDirectory);
  }
  return executable;
}

function linkExecutable(link: string, executable: string): void {
  if (sameFile(link, executable)) return;
  mkdirSync(dirname(link), { recursive: true });
  const staged = `${link}.${process.pid}.staging`;
  removeWhenNotInUse(staged);
  linkSync(executable, staged);
  try {
    renameSync(staged, link);
  } catch (error) {
    removeWhenNotInUse(staged);
    throw error;
  }
}

function removeOtherReleases(repo: string, keep: string, userHome: string): void {
  const repoDirectory = repositoryDirectory(userHome, repo);
  if (!existsSync(repoDirectory)) return;
  for (const entry of readdirSync(repoDirectory, { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name !== keep) {
      removeWhenNotInUse(join(repoDirectory, entry.name));
    }
  }
}

function repositoryDirectory(userHome: string, repo: string): string {
  return join(userHome, ".local", "opt", "github", ...repo.split("/"));
}

function removeWhenNotInUse(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
    // A running Windows executable can be renamed but not deleted; the copy goes away on the next run (https://learn.microsoft.com/windows/win32/api/winbase/nf-winbase-movefileexw).
  }
}

function assertDirectoryName(name: string, label: string): void {
  if (name === "." || name === ".." || /[. ]$|[\\:*?"<>|[\]\p{Cc}]/u.test(name)) {
    throw new Error(`Unsupported ${label}: ${name}`);
  }
}

function validateArchiveMember(path: string, label: string): void {
  const parts = path.split("/");
  const isInvalid = parts.some(
    (part) =>
      !part ||
      part === "." ||
      part === ".." ||
      /[. ]$|[\\:*?"<>|[\]\p{Cc}]/u.test(part) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:[. ]|$)/i.test(part),
  );
  if (isInvalid || !/\.exe$/i.test(path)) {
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
  return pattern.replace(assetPatternVariable, () => version);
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

async function resolveRelease(config: GitHubPackage): Promise<Release> {
  const releasesUrl = `https://api.github.com/repos/${config.repo}/releases`;
  const { tag, tag_regex: tagRegex } = config;
  if (tag === undefined && tagRegex === undefined) {
    const response = await fetchReleaseFile(`${releasesUrl}/latest`, metadataTimeoutMs);
    const release = publishedRelease(await response.json());
    if (!release || release.prerelease)
      throw new Error(`No stable release found for ${config.repo}`);
    return release;
  }

  const releases = await listPublishedReleases(releasesUrl, config.repo);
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

async function listPublishedReleases(releasesUrl: string, repo: string): Promise<Release[]> {
  const releases: Release[] = [];
  for (let page = 1; ; page += 1) {
    const response = await fetchReleaseFile(
      `${releasesUrl}?per_page=100&page=${page}`,
      metadataTimeoutMs,
    );
    const pageReleases: unknown = await response.json();
    if (!Array.isArray(pageReleases)) throw new Error(`Invalid release list for ${repo}`);
    for (const raw of pageReleases) {
      const release = publishedRelease(raw);
      if (release) releases.push(release);
    }
    if (!response.headers.get("link")?.includes('rel="next"')) return releases;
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
  const extension = config.extract ? /\.zip$/i : /\.exe$/i;
  const matches = release.assets.filter(
    (asset) =>
      isRecord(asset) &&
      typeof asset.name === "string" &&
      extension.test(asset.name) &&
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

async function fetchReleaseFile(url: string, timeout: number): Promise<Response> {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!response.ok)
    throw new Error(`GitHub release request failed: HTTP ${response.status} (${url})`);
  return response;
}

async function downloadAsset(asset: Asset, path: string): Promise<void> {
  const response = await fetchReleaseFile(asset.downloadUrl, installTimeoutMs);
  if ((await Bun.write(path, response)) !== asset.size)
    throw new Error(`Incomplete download: ${asset.name}`);
  if (asset.digest && asset.digest !== `sha256:${await hashFile(path)}`) {
    throw new Error(`Digest does not match: ${asset.name}`);
  }
}

function extractExecutable(archive: string, member: string, stagingDir: string): string {
  const extracted = join(stagingDir, "executable.exe");
  const fd = openSync(extracted, "wx");
  try {
    const result = Bun.spawnSync(["tar.exe", "-xOf", archive, "--", member], {
      stdin: "ignore",
      stdout: fd,
      stderr: "pipe",
      timeout: installTimeoutMs,
    });
    if (result.exitCode !== 0)
      throw new Error(`Could not extract ${member}: ${result.stderr.toString().trim()}`);
  } finally {
    closeSync(fd);
  }
  if (lstatSync(extracted).size === 0) throw new Error(`No executable content found in ${member}`);
  return extracted;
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
  await installGitHubPackage(parseGitHubPackage(raw, "github"), userHome);
}
