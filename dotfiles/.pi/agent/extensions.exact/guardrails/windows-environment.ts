import { execFileSync } from "node:child_process";
import { posix } from "node:path";

const WSL_PATH = "/usr/bin/wslpath";
const WINDOWS_POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
const PROBE_TIMEOUT_MS = 3_000;
const READ_ENVIRONMENT = Buffer.from(
  `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$values = @{}
foreach ($name in (ConvertFrom-Json -InputObject ([Console]::In.ReadToEnd()))) {
    $values[$name] = [Environment]::GetEnvironmentVariable($name)
}
[Console]::Write((ConvertTo-Json -InputObject $values -Compress))
`,
  "utf16le",
).toString("base64");

const PATH_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type WindowsPath =
  | { status: "resolved"; path: string }
  | { status: "missing" }
  | { status: "failed" | "invalid"; reason: string };
export type WindowsPathCache = (names: readonly string[]) => ReadonlyMap<string, WindowsPath>;

const PARENT_CACHE_KEY = Symbol.for("dotfiles.guardrails.windows-path-cache");
const parent = globalThis as typeof globalThis & { [PARENT_CACHE_KEY]?: WindowsPathCache };

export function cachedWindowsPaths(names: readonly string[]): ReadonlyMap<string, WindowsPath> {
  const cache = (parent[PARENT_CACHE_KEY] ??= createWindowsPathCache());
  return cache(names);
}

export function createWindowsPathCache(probe = readWslWindowsEnvironment): WindowsPathCache {
  let startupPaths: ReadonlyMap<string, WindowsPath> | undefined;
  return (names) => {
    const requested = [...new Set(names.map((name) => name.toUpperCase()))];
    startupPaths ??= requested.length === 0 ? new Map() : probe(requested);
    const snapshot = startupPaths;
    return new Map(
      requested.map((name) => [
        name,
        snapshot.get(name) ?? {
          status: "failed",
          reason: "not requested at startup; start a new pi process",
        },
      ]),
    );
  };
}

function readWslWindowsEnvironment(names: readonly string[]): ReadonlyMap<string, WindowsPath> {
  let response: Record<string, unknown>;
  try {
    if (!names.every((name) => PATH_VARIABLE_NAME.test(name)))
      throw new Error("Invalid variable name");
    response = parseProbeResponse(
      execFileSync(
        toWslPath(WINDOWS_POWERSHELL),
        ["-NoProfile", "-NonInteractive", "-EncodedCommand", READ_ENVIRONMENT],
        {
          env: { ...process.env, WSLENV: "" },
          input: JSON.stringify(names),
          encoding: "utf8",
          stdio: ["pipe", "pipe", "ignore"],
          timeout: PROBE_TIMEOUT_MS,
        },
      ),
      names,
    );
  } catch {
    return new Map(
      names.map((name) => [
        name,
        { status: "failed", reason: "Windows environment acquisition failed" },
      ]),
    );
  }
  return new Map(names.map((name) => [name, resolveWindowsPath(response[name])]));
}

function parseProbeResponse(json: string, names: readonly string[]): Record<string, unknown> {
  const response: unknown = JSON.parse(json);
  if (
    typeof response !== "object" ||
    response === null ||
    Array.isArray(response) ||
    Object.keys(response).length !== names.length ||
    !names.every((name) => Object.hasOwn(response, name))
  ) {
    throw new Error("Invalid Windows environment response");
  }
  return response as Record<string, unknown>;
}

function resolveWindowsPath(value: unknown): WindowsPath {
  if (value === null || value === "") return { status: "missing" };
  if (typeof value !== "string" || !isWindowsAbsolutePath(value)) {
    return { status: "invalid", reason: "Windows environment value is not a valid absolute path" };
  }
  try {
    return { status: "resolved", path: toWslPath(value) };
  } catch {
    return {
      status: "invalid",
      reason: "cannot convert Windows environment value to a WSL absolute path",
    };
  }
}

function isWindowsAbsolutePath(path: string): boolean {
  const drivePath = /^[A-Za-z]:[\\/]/.test(path);
  const unc = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)/.exec(path);
  const uncPath = unc && ![".", "..", "?"].some((part) => part === unc[1] || part === unc[2]);
  const components = path.slice(drivePath ? 2 : 0);
  const hasControlCharacter = Array.from(components).some(
    (character) => character.charCodeAt(0) < 32,
  );
  return (
    (drivePath || Boolean(uncPath)) && !hasControlCharacter && !/[<>:"|?*\ufffd]/u.test(components)
  );
}

function toWslPath(windowsPath: string): string {
  const path = execFileSync(WSL_PATH, ["-a", "-u", windowsPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: PROBE_TIMEOUT_MS,
  }).replace(/\r?\n$/, "");
  if (!posix.isAbsolute(path) || /[\0\r\n\ufffd]/u.test(path)) {
    throw new Error("wslpath did not return a usable absolute path");
  }
  return path;
}
