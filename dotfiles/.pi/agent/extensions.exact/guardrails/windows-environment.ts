import { execFile, execFileSync } from "node:child_process";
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
type WindowsPaths = ReadonlyMap<string, WindowsPath>;
export type WindowsPathCache = (names: readonly string[]) => WindowsPaths;
export type AsyncWindowsPathCache = (names: readonly string[]) => Promise<WindowsPaths>;

const PARENT_CACHE_KEY = Symbol.for("dotfiles.guardrails.windows-path-cache");
const parent = globalThis as typeof globalThis & {
  [PARENT_CACHE_KEY]?: { paths?: WindowsPaths; pending?: Promise<WindowsPaths> };
};

export function cachedWindowsPaths(names: readonly string[]): WindowsPaths {
  const cache = (parent[PARENT_CACHE_KEY] ??= {});
  if (cache.pending && !cache.paths)
    throw new Error("Windows environment acquisition is still in progress");
  const requested = uniqueNames(names);
  cache.paths ??= requested.length === 0 ? new Map() : readWslWindowsEnvironment(requested);
  return requestedPaths(requested, cache.paths);
}

export async function cachedWindowsPathsAsync(names: readonly string[]): Promise<WindowsPaths> {
  const cache = (parent[PARENT_CACHE_KEY] ??= {});
  const requested = uniqueNames(names);
  if (!cache.paths && !cache.pending) {
    if (requested.length === 0) {
      cache.paths = new Map();
    } else {
      cache.pending = readWslWindowsEnvironmentAsync(requested)
        .then((paths) => (cache.paths = paths))
        .finally(() => (cache.pending = undefined));
    }
  }
  return requestedPaths(requested, cache.paths ?? (await cache.pending!));
}

export function createWindowsPathCache(probe = readWslWindowsEnvironment): WindowsPathCache {
  let startupPaths: WindowsPaths | undefined;
  return (names) => {
    const requested = uniqueNames(names);
    startupPaths ??= requested.length === 0 ? new Map() : probe(requested);
    return requestedPaths(requested, startupPaths);
  };
}

function uniqueNames(names: readonly string[]): string[] {
  return [...new Set(names.map((name) => name.toUpperCase()))];
}

function requestedPaths(names: readonly string[], snapshot: WindowsPaths): WindowsPaths {
  return new Map(
    names.map((name) => [
      name,
      snapshot.get(name) ?? {
        status: "failed",
        reason: "not requested at startup; start a new pi process",
      },
    ]),
  );
}

type ProbeCommand = { file: string; args: string[]; input?: string; env?: NodeJS.ProcessEnv };
type Probe<Result> = Generator<ProbeCommand, Result, string | undefined>;
const probeOptions = { encoding: "utf8", timeout: PROBE_TIMEOUT_MS } as const;

function readWslWindowsEnvironment(names: readonly string[]): WindowsPaths {
  const probe = probeWindowsEnvironment(names);
  let step = probe.next();
  while (!step.done) {
    const { file, args, input, env } = step.value;
    let output: string | undefined;
    try {
      output = execFileSync(file, args, {
        ...probeOptions,
        env,
        input,
        stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"],
      });
    } catch {
      output = undefined;
    }
    step = probe.next(output);
  }
  return step.value;
}

async function readWslWindowsEnvironmentAsync(names: readonly string[]): Promise<WindowsPaths> {
  const probe = probeWindowsEnvironment(names);
  let step = probe.next();
  while (!step.done) {
    const output = await runProbeCommand(step.value).catch(() => undefined);
    step = probe.next(output);
  }
  return step.value;
}

function runProbeCommand({ file, args, input, env }: ProbeCommand): Promise<string> {
  return new Promise((resolve, reject) => {
    let inputError: Error | undefined;
    const child = execFile(file, args, { ...probeOptions, env }, (error, stdout) => {
      const failure = error ?? inputError;
      if (failure) reject(failure);
      else resolve(stdout);
    });
    child.stdin?.on("error", (error: Error) => {
      inputError = error;
    });
    child.stdin?.end(input);
  });
}

function* probeWindowsEnvironment(names: readonly string[]): Probe<WindowsPaths> {
  let response: Record<string, unknown>;
  try {
    if (!names.every((name) => PATH_VARIABLE_NAME.test(name)))
      throw new Error("Invalid variable name");
    const file = yield* convertToWslPath(WINDOWS_POWERSHELL);
    const output = yield {
      file,
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", READ_ENVIRONMENT],
      env: { ...process.env, WSLENV: "" },
      input: JSON.stringify(names),
    };
    if (output === undefined) throw new Error("PowerShell returned no Windows environment");
    response = parseProbeResponse(output, names);
  } catch {
    return new Map(
      names.map((name) => [
        name,
        { status: "failed", reason: "Windows environment acquisition failed" },
      ]),
    );
  }
  const paths = new Map<string, WindowsPath>();
  for (const name of names) paths.set(name, yield* resolveWindowsPath(response[name]));
  return paths;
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

function* resolveWindowsPath(value: unknown): Probe<WindowsPath> {
  if (value === null || value === "") return { status: "missing" };
  if (typeof value !== "string" || !isWindowsAbsolutePath(value)) {
    return { status: "invalid", reason: "Windows environment value is not a valid absolute path" };
  }
  try {
    return { status: "resolved", path: yield* convertToWslPath(value) };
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

function* convertToWslPath(windowsPath: string): Probe<string> {
  const output = yield { file: WSL_PATH, args: ["-a", "-u", windowsPath] };
  const path = output?.replace(/\r?\n$/, "");
  if (path === undefined || !posix.isAbsolute(path) || /[\0\r\n\ufffd]/u.test(path)) {
    throw new Error("wslpath did not return a usable absolute path");
  }
  return path;
}
