import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { win32 } from "node:path";
import { errorMessage, isRecord } from "../session-model";
import { fileIdentity, fingerprint, readCacheableNpmEnvironment } from "./windows-npm-environment";

const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const NPM_QUERY_TIMEOUT_MS = 5_000;
const CACHE_VERSION = 1;
const MAX_CACHE_BYTES = 64 * 1024;

type NpmEnvironment = NonNullable<ReturnType<typeof readCacheableNpmEnvironment>>;
type PiInstallation = ReturnType<typeof readPiInstallation>;
type CachedPiCommand = {
  version: number;
  environment: string;
  entry: string;
  packageIdentity: string;
};

export function isUncPath(path: string): boolean {
  const normalized = win32.normalize(path);
  const root = win32.parse(normalized).root;
  if (/^\\\\\?\\unc\\/i.test(normalized)) return true;
  if (root.startsWith("\\\\?\\")) return false;
  return root.startsWith("\\\\") && root !== "\\\\.\\";
}

export function windowsNpmPiCommand(): string[] {
  try {
    const node = Bun.which("node.exe");
    if (!node) throw new Error("Cannot find node.exe on PATH");
    const npmShim = Bun.which("npm.cmd");
    if (!npmShim) throw new Error("Cannot locate the npm installation on PATH");
    const npmDirectory = win32.dirname(npmShim);
    const npm = win32.join(npmDirectory, "node_modules", "npm", "bin", "npm-cli.js");
    if (!statSync(npm, { throwIfNoEntry: false })?.isFile())
      throw new Error(`Cannot find the npm CLI: ${npm}`);
    const environment = readCacheableNpmEnvironment(node, npmShim, npm);
    const cachedEntry = environment && readCachedEntry(environment);
    if (cachedEntry) return [node, cachedEntry];

    const npmRoot = queryNpmRoot(node, npm, npmDirectory);
    const installation = readPiInstallation(npmRoot);
    if (environment && win32.normalize(npmRoot) === environment.npmRoot) {
      const current = readCacheableNpmEnvironment(node, npmShim, npm);
      if (current?.identity === environment.identity) saveCachedEntry(current, installation);
    }
    return [node, installation.canonicalEntry];
  } catch (error) {
    throw new Error(
      `Cannot resolve npm-installed Windows pi (${PI_PACKAGE}): ${errorMessage(error)}`,
      { cause: error },
    );
  }
}

function queryNpmRoot(node: string, npm: string, cwd: string): string {
  const result = Bun.spawnSync([node, npm, "root", "--global"], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: NPM_QUERY_TIMEOUT_MS,
    windowsHide: true,
  });
  if (result.exitCode !== 0)
    throw new Error(`npm root --global failed: ${result.stderr.toString().trim()}`);
  const npmRoot = result.stdout.toString().trimEnd();
  if (!win32.isAbsolute(npmRoot) || /[\r\n\0]/.test(npmRoot))
    throw new Error("npm root --global did not return an absolute directory");
  return npmRoot;
}

function readPiInstallation(npmRoot: string) {
  const packageRoot = win32.join(npmRoot, PI_PACKAGE);
  const manifestPath = win32.join(packageRoot, "package.json");
  const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (!isRecord(manifest) || manifest.name !== PI_PACKAGE || !isRecord(manifest.bin))
    throw new Error("Invalid pi package manifest");
  const bin = manifest.bin.pi;
  if (typeof bin !== "string" || win32.isAbsolute(bin) || !/^[\w./-]+\.js$/.test(bin))
    throw new Error("Invalid pi package entry point");
  const entryPoint = win32.resolve(packageRoot, bin);
  if (!isInside(packageRoot, entryPoint)) throw new Error("Pi entry point is outside its package");
  const canonicalEntry = realpathSync(entryPoint);
  const canonicalRoot = realpathSync(packageRoot);
  if (!isInside(canonicalRoot, canonicalEntry))
    throw new Error("Pi entry point resolves outside its package");
  if (!statSync(canonicalEntry).isFile())
    throw new Error(`Pi entry point is not a file: ${entryPoint}`);
  return { manifestPath, entryPoint, canonicalEntry, canonicalRoot };
}

function isInside(directory: string, path: string): boolean {
  const relative = win32.relative(directory, path);
  return (
    relative !== "" &&
    relative !== ".." &&
    !relative.startsWith("..\\") &&
    !win32.isAbsolute(relative)
  );
}

function packageIdentity(installation: PiInstallation): string {
  return fingerprint([
    installation.canonicalRoot,
    installation.entryPoint,
    fileIdentity(installation.manifestPath),
    fileIdentity(installation.canonicalEntry),
  ]);
}

function readCachedEntry(environment: NpmEnvironment): string | undefined {
  try {
    const stat = statSync(environment.cachePath);
    if (!stat.isFile() || stat.size > MAX_CACHE_BYTES) return;
    const cached: unknown = JSON.parse(readFileSync(environment.cachePath, "utf8"));
    if (
      !isRecord(cached) ||
      cached.version !== CACHE_VERSION ||
      cached.environment !== environment.identity
    )
      return;
    const installation = readPiInstallation(environment.npmRoot);
    if (
      cached.entry === installation.canonicalEntry &&
      cached.packageIdentity === packageIdentity(installation)
    )
      return installation.canonicalEntry;
  } catch {
    return undefined;
  }
}

function saveCachedEntry(environment: NpmEnvironment, installation: PiInstallation): void {
  const temporary = `${environment.cachePath}.${randomUUID()}.tmp`;
  try {
    const cached: CachedPiCommand = {
      version: CACHE_VERSION,
      environment: environment.identity,
      entry: installation.canonicalEntry,
      packageIdentity: packageIdentity(installation),
    };
    mkdirSync(win32.dirname(environment.cachePath), { recursive: true });
    writeFileSync(temporary, JSON.stringify(cached), { flag: "wx", mode: 0o600 });
    renameSync(temporary, environment.cachePath);
  } catch {
    try {
      rmSync(temporary, { force: true });
    } catch {
      return;
    }
  }
}

export function assertWindowsPiWorkingDirectory(expected: string, actual: string): void {
  if (expected === actual) return;
  if (
    (isUncPath(expected) && !isUncPath(actual)) ||
    realpathSync(expected) !== realpathSync(actual)
  )
    throw new Error(
      `Windows pi working directory differs from the requested directory: expected ${expected}; got ${actual}`,
    );
}
