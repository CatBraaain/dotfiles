import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync, type BigIntStats } from "node:fs";
import { win32 } from "node:path";
import { isRecord } from "../session-model";

const BUNDLED_WINDOWS_PREFIX = "prefix=${APPDATA}\\npm";
const MAX_NPMRC_BYTES = 64 * 1024;

export function readCacheableNpmEnvironment(node: string, npmShim: string, npm: string) {
  try {
    const { APPDATA, LOCALAPPDATA, USERPROFILE, NODE_UNC_HOST_ALLOWLIST } = process.env;
    if (!isLocalPath(LOCALAPPDATA) || !isLocalPath(USERPROFILE)) return;

    const explicitPrefix = readNpmPrefixOverride(process.env);
    const npmDirectory = win32.dirname(win32.dirname(npm));
    const canonicalNpmDirectory = realpathSync(npmDirectory);
    if (realpathSync(npm) !== win32.join(canonicalNpmDirectory, "bin", "npm-cli.js")) return;
    const manifestPath = win32.join(canonicalNpmDirectory, "package.json");
    const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (!isRecord(manifest) || manifest.name !== "npm" || typeof manifest.version !== "string")
      return;
    if (!/^11\.\d+\.\d+$/.test(manifest.version)) return;

    const builtin = readNpmrc(win32.join(canonicalNpmDirectory, "npmrc"));
    const hasBuiltinPrefix = builtin.lines.includes(BUNDLED_WINDOWS_PREFIX);
    const defaultPrefix =
      hasBuiltinPrefix && isLocalPath(APPDATA) ? win32.join(APPDATA, "npm") : undefined;
    if (hasBuiltinPrefix && !defaultPrefix) return;
    if (
      !builtin.lines.filter((line) => line !== BUNDLED_WINDOWS_PREFIX).every(isRegistryConfigLine)
    )
      return;
    const prefix = explicitPrefix ?? defaultPrefix;
    if (!prefix) return;
    const user = readNpmrc(win32.join(USERPROFILE, ".npmrc"));
    const global = readNpmrc(win32.join(prefix, "etc", "npmrc"));
    if (!user.lines.every(isRegistryConfigLine) || !global.lines.every(isRegistryConfigLine))
      return;

    const npmConfigLib = win32.join(
      canonicalNpmDirectory,
      "node_modules",
      "@npmcli",
      "config",
      "lib",
    );
    const identity = fingerprint([
      NODE_UNC_HOST_ALLOWLIST,
      USERPROFILE,
      APPDATA,
      LOCALAPPDATA,
      explicitPrefix,
      prefix,
      node,
      fileIdentity(node),
      npmShim,
      fileIdentity(npmShim),
      npm,
      fileIdentity(npm),
      fileIdentity(manifestPath),
      fileIdentity(win32.join(canonicalNpmDirectory, "lib", "npm.js")),
      fileIdentity(win32.join(npmConfigLib, "index.js")),
      fileIdentity(win32.join(npmConfigLib, "parse-field.js")),
      builtin.identity,
      user.identity,
      global.identity,
    ]);
    return {
      identity,
      npmRoot: win32.join(prefix, "node_modules"),
      cachePath: win32.join(LOCALAPPDATA, "pi-mux", "npm-pi-command.json"),
    };
  } catch {
    return undefined;
  }
}

export function fingerprint(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export function fileIdentity(path: string): string[] {
  const canonical = realpathSync(path);
  return [canonical, ...fileStamp(statSync(canonical, { bigint: true }))];
}

function fileStamp(stat: BigIntStats): string[] {
  if (!stat.isFile()) throw new Error("Expected a regular file");
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].map(String);
}

function isLocalPath(path: string | undefined): path is string {
  if (!path || path !== path.trim() || !/^[a-z]:[\\/]/i.test(path)) return false;
  if (/[:<>"|?*$]/.test(path.slice(2))) return false;
  for (const character of path) {
    if (character.charCodeAt(0) < 32) return false;
  }
  return true;
}

function readNpmrc(path: string): { lines: string[]; identity: string[] | null } {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { lines: [], identity: null };
  if (!stat.isFile() || stat.size > MAX_NPMRC_BYTES) throw new Error("Unsupported npmrc file");
  const contents = readFileSync(path, "utf8");
  const lines = contents
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line && !/^[;#]/.test(line));
  const identity = fileIdentity(path);
  if (identity.slice(1).join() !== fileStamp(stat).join())
    throw new Error("npmrc changed while reading");
  return { lines, identity };
}

function readNpmPrefixOverride(env: NodeJS.ProcessEnv): string | undefined {
  const npmEnvPrefix = "npm_config_";
  const seenKeys = new Set<string>();
  let prefix: string | undefined;
  for (const [name, value] of Object.entries(env)) {
    if (/^(HOME$|PREFIX$|NODE_(?!UNC_HOST_ALLOWLIST$))/i.test(name))
      throw new Error("Unsupported Node or npm environment");
    if (!name.toLowerCase().startsWith(npmEnvPrefix) || value === undefined || value === "")
      continue;
    const suffix = name.slice(npmEnvPrefix.length);
    const key = suffix.startsWith("//") ? suffix : suffix.replace(/(?!^)_/g, "-").toLowerCase();
    if (seenKeys.has(key)) throw new Error("Ambiguous npm environment setting");
    seenKeys.add(key);
    if (key === "prefix" && isLocalPath(value)) prefix = value;
    else if (!isRegistrySetting(key, value.trim()))
      throw new Error("Unsupported npm environment setting");
  }
  return prefix;
}

function isRegistryConfigLine(line: string): boolean {
  const equals = line.indexOf("=");
  if (equals < 0) return false;
  return isRegistrySetting(line.slice(0, equals).trim(), line.slice(equals + 1).trim());
}

function isRegistrySetting(key: string, setting: string): boolean {
  if (!setting || setting.includes("\0") || /[\s\\"';#]|\$\{/.test(setting)) return false;
  if (/^(?:@[\w-]+:)?registry$/.test(key))
    return /^https?:\/\/[^/]/.test(setting) && URL.canParse(setting);
  return /^\/\/[\w.:%~/-]+\/:(?:_authToken|_auth|_password|username|email)$/.test(key);
}
