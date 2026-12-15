// Runs as the resident Tools worker (`bun run-tools.ts --worker`): reads JSON
// Lines requests from stdin and writes response envelopes to stdout.
//
// The pi package cannot be imported by its bare specifier here (no jiti
// virtualModules outside the pi process), so the extension passes the pi
// package directory via GUARDRAIL_PI_PACKAGE_DIR and we import its entry
// dynamically. Type-only imports are erased at runtime and stay safe.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type {
  AgentToolResult,
  BashOperations,
  BashToolInput,
  ShellConfig,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  ToolName,
  ToolRequest,
  ToolSession,
  WorkerRequestMessage,
  WorkerToExtensionMessage,
} from "../guardrails/config.ts";
import { executeRead } from "./read.ts";

type PiTools = typeof import("@earendil-works/pi-coding-agent");
type ToolError = string;
type ShellSdk = Pick<PiTools, "getShellConfig" | "SHELL_COMMAND_ENV_VAR">;
type PathExists = (path: string) => boolean;

const TOOL_NAMES: readonly ToolName[] = ["read", "write", "edit", "grep", "find", "ls", "bash"];
const NAMESPACE_PROBE_TIMEOUT_MS = 5000;
const SHUTDOWN_GRACE_MS = 2000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const EXIT_STDIO_GRACE_MS = 100;
export const MAX_STDERR_LINE_BYTES = 64 * 1024;
const NEWLINE_BYTE = 0x0a;

let piTools: Promise<PiTools> | undefined;

function importPiTools(): Promise<PiTools> {
  return (piTools ??= loadPiTools());
}

async function loadPiTools(): Promise<PiTools> {
  const packageDir = process.env.GUARDRAIL_PI_PACKAGE_DIR;
  if (packageDir === "") return import("@earendil-works/pi-coding-agent");
  if (!packageDir) throw new Error("GUARDRAIL_PI_PACKAGE_DIR is not set");
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as {
    main?: string;
  };
  const entryPath = join(packageDir, manifest.main ?? "dist/index.js");
  return import(pathToFileURL(entryPath).href) as Promise<
    typeof import("@earendil-works/pi-coding-agent")
  >;
}

// Only the bash definition reads the context (PI_* env vars); other definitions
// must receive undefined because a partial fake model would break them.
function buildBashContext(session: ToolSession | undefined) {
  if (!session) return undefined;
  return {
    sessionManager: {
      getSessionId: () => session.sessionId ?? "",
      getSessionFile: () => session.sessionFile,
    },
    model: session.provider ? { provider: session.provider, id: session.modelId } : undefined,
    thinkingLevel: session.reasoningLevel,
  };
}

let namespaceProbed = false;
let namespaceFailure: ToolError | undefined;

/**
 * Linux runs every bash request inside its own nested user and PID namespace,
 * so processes that escape the shell's process group (`setsid`, daemons) die
 * with the request. Returns the reason when that isolation is unavailable.
 */
function namespaceSupportFailure(): ToolError | undefined {
  if (!namespaceProbed) {
    namespaceProbed = true;
    namespaceFailure = probeNamespaceSupport();
  }
  return namespaceFailure;
}

function probeNamespaceSupport(): ToolError | undefined {
  if (process.platform !== "linux") return undefined;
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (uid === undefined || gid === undefined) return "cannot determine the worker uid or gid";
  const probe = spawnSync(
    "unshare",
    [
      "--user",
      `--map-user=${uid}`,
      `--map-group=${gid}`,
      "--mount",
      "--pid",
      "--fork",
      "--mount-proc",
      "true",
    ],
    { encoding: "utf8", timeout: NAMESPACE_PROBE_TIMEOUT_MS },
  );
  if (probe.error) return `unshare is unavailable: ${probe.error.message}`;
  if (probe.status !== 0)
    return `unshare cannot create user and PID namespaces: ${probe.stderr.trim() || `exit ${probe.status}`}`;
  return undefined;
}

const FS_DEFINITIONS: Record<
  Exclude<ToolName, "read" | "bash">,
  (pi: PiTools, cwd: string) => ToolDefinition<any, any, any>
> = {
  write: (pi, cwd) => pi.createWriteToolDefinition(cwd),
  edit: (pi, cwd) => pi.createEditToolDefinition(cwd),
  grep: (pi, cwd) => pi.createGrepToolDefinition(cwd),
  find: (pi, cwd) => pi.createFindToolDefinition(cwd),
  ls: (pi, cwd) => pi.createLsToolDefinition(cwd),
};

export async function executeToolRequest(
  tool: ToolName,
  request: ToolRequest,
  signal: AbortSignal,
  onStderrLine: (line: string) => void = () => {},
): Promise<AgentToolResult<any>> {
  signal.throwIfAborted();
  const pi = await importPiTools();
  const cwd = request.cwd ?? process.cwd();
  if (tool === "read") return executeRead(request, pi, cwd, signal);
  if (tool === "bash") return executeBash(pi, request, cwd, signal, onStderrLine);
  return FS_DEFINITIONS[tool](pi, cwd).execute(
    request.toolCallId ?? "cli",
    request.params,
    signal,
    undefined,
    // Only the bash definition reads the context (see buildBashContext); the
    // other definitions never touch it, so the required parameter stays
    // undefined at runtime.
    undefined as never,
  );
}

async function executeBash(
  pi: PiTools,
  request: ToolRequest,
  cwd: string,
  signal: AbortSignal,
  onStderrLine: (line: string) => void,
): Promise<AgentToolResult<any>> {
  const failure = namespaceSupportFailure();
  if (failure) throw new Error(`Bash requires per-request process isolation: ${failure}`);
  const definition = pi.createBashToolDefinition(cwd, {
    operations: createWorkerBashOperations(pi, onStderrLine),
  });
  return definition.execute(
    request.toolCallId ?? "cli",
    // JSON boundary: the bash definition validates its own params at runtime.
    request.params as BashToolInput,
    signal,
    undefined,
    buildBashContext(request.session) as never,
  );
}

export function createWorkerBashOperations(
  sdk: ShellSdk,
  onStderrLine: (line: string) => void,
): BashOperations {
  return {
    async exec(command, cwd, { onData, signal, timeout, env }) {
      const timeoutMs = resolveTimeoutMs(timeout);
      if (signal?.aborted) throw new Error("aborted");
      await assertWorkingDirectoryExists(cwd);
      if (signal?.aborted) throw new Error("aborted");

      const splitter = new StderrLineSplitter(onStderrLine);
      let child: ChildProcess | undefined;
      let timedOut = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      function killShellTree(): void {
        if (child?.pid) killProcessTree(child);
      }
      try {
        child = spawnShell(sdk, command, cwd, env ?? process.env);
        if (timeoutMs !== undefined) {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            killShellTree();
          }, timeoutMs);
        }
        child.stdout?.on("data", onData);
        child.stderr?.on("data", (chunk: Buffer) => {
          onData(chunk);
          splitter.push(chunk);
        });
        if (signal?.aborted) killShellTree();
        else signal?.addEventListener("abort", killShellTree, { once: true });
        const exitCode = await waitForChildProcess(
          child,
          () => timedOut || signal?.aborted === true,
        );
        if (signal?.aborted) throw new Error("aborted");
        const resolvedExitCode =
          exitCode ?? (child.signalCode ? 128 + (osConstants.signals[child.signalCode] ?? 0) : 1);
        if (timedOut) throw new Error(`timeout:${timeout}`);
        return { exitCode: resolvedExitCode };
      } catch (error) {
        if (hasErrnoCode(error, "ENOENT")) forgetBashShell();
        throw error;
      } finally {
        clearTimeout(timeoutHandle);
        signal?.removeEventListener("abort", killShellTree);
      }
    },
  };
}

function resolveTimeoutMs(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const timeoutMs = timeout * 1000;
  if (timeoutMs > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
  }
  return timeoutMs;
}

async function assertWorkingDirectoryExists(cwd: string): Promise<void> {
  try {
    await access(cwd, constants.F_OK);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
  }
}

function hasErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function spawnShell(
  sdk: ShellSdk,
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): ChildProcess {
  const shell = resolveBashShell(sdk.getShellConfig, env);
  const spawnEnv = composeSpawnEnv(env, shell);
  if (process.platform === "linux") {
    const uid = process.getuid?.();
    const gid = process.getgid?.();
    // bash execs the last command of `bash -c` (also after `;`, `&&`, `||`), making it a PID 1 that never reaps orphans; an exit trap disables that exec: https://git.savannah.gnu.org/cgit/bash.git/tree/execute_cmd.c ("We can't optimize away forks if ... sets an exit trap")
    const script = `trap ':' EXIT; ${command}`;
    return spawn(
      "unshare",
      [
        "--user",
        `--map-user=${uid}`,
        `--map-group=${gid}`,
        "--mount",
        "--pid",
        "--fork",
        "--mount-proc",
        shell.shell,
        ...shell.args,
        script,
      ],
      { cwd, detached: true, env: spawnEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
  }
  const commandFromStdin = shell.commandTransport === "stdin";
  const child = spawn(
    shell.shell,
    shell.commandTransport === "argv" ? [...shell.args, command] : shell.args,
    {
      cwd,
      detached: process.platform !== "win32",
      env: shell.commandTransport === "env" ? withCommandEnv(spawnEnv, sdk, command) : spawnEnv,
      stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (commandFromStdin) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(command);
  }
  return child;
}

export function withCommandEnv(
  env: NodeJS.ProcessEnv,
  sdk: ShellSdk,
  command: string,
): NodeJS.ProcessEnv {
  const commandEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (key !== sdk.SHELL_COMMAND_ENV_VAR && key.toUpperCase() !== sdk.SHELL_COMMAND_ENV_VAR)
      commandEnv[key] = value;
  }
  commandEnv[sdk.SHELL_COMMAND_ENV_VAR] = command;
  return commandEnv;
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    function killShell(): void {
      try {
        child.kill();
      } catch {}
    }
    try {
      const taskkill = spawn(
        join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
        ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", detached: true, windowsHide: true },
      );
      taskkill.once("error", killShell);
      taskkill.once("close", (code) => {
        if (code !== 0) killShell();
      });
      taskkill.unref();
    } catch {
      killShell();
    }
    return;
  }
  // macOS signals group members individually after releasing the group lock, so a killed child can let the shell start the next command during cancellation: https://github.com/earendil-works/pi/issues/11252
  if (process.platform === "darwin") {
    try {
      process.kill(-pid, "SIGSTOP");
    } catch {}
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export function waitForChildProcess(
  child: ChildProcess,
  shouldBoundDrain: () => boolean,
): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let boundedDrain = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;

    function cleanup(): void {
      clearTimeout(idleTimer);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      child.removeListener("close", onClose);
      child.stdout?.removeListener("end", onStdoutEnd);
      child.stderr?.removeListener("end", onStderrEnd);
      child.stdout?.removeListener("data", onData);
      child.stderr?.removeListener("data", onData);
    }

    function finalize(code: number | null): void {
      if (settled) return;
      settled = true;
      cleanup();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    }

    function maybeFinalizeAfterExit(): void {
      if (exited && stdoutEnded && stderrEnded) finalize(exitCode);
    }

    function armIdleTimer(): void {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => finalize(exitCode), EXIT_STDIO_GRACE_MS);
    }

    // Keep the normal-exit drain behavior for short-lived descendants, but bound output draining after termination: https://github.com/earendil-works/pi/issues/5303
    function onData(): void {
      if (!exited || boundedDrain) return;
      if (shouldBoundDrain()) {
        boundedDrain = true;
        return;
      }
      armIdleTimer();
    }

    function onStdoutEnd(): void {
      stdoutEnded = true;
      maybeFinalizeAfterExit();
    }

    function onStderrEnd(): void {
      stderrEnded = true;
      maybeFinalizeAfterExit();
    }

    function onError(error: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    function onExit(code: number | null): void {
      exited = true;
      exitCode = code;
      boundedDrain = shouldBoundDrain();
      maybeFinalizeAfterExit();
      if (!settled) armIdleTimer();
    }

    function onClose(code: number | null): void {
      finalize(code);
    }

    child.stdout?.once("end", onStdoutEnd);
    child.stderr?.once("end", onStderrEnd);
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    child.once("close", onClose);
  });
}

export class StderrLineSplitter {
  private readonly onLine: (line: string) => void;
  private pending: Buffer = Buffer.alloc(0);
  private isDiscarding = false;

  constructor(onLine: (line: string) => void) {
    this.onLine = onLine;
  }

  push(chunk: Buffer): void {
    let remaining = chunk;
    if (this.isDiscarding) {
      const newlineAt = remaining.indexOf(NEWLINE_BYTE);
      if (newlineAt === -1) return;
      this.isDiscarding = false;
      remaining = remaining.subarray(newlineAt + 1);
    }
    if (remaining.length === 0) return;

    if (remaining.indexOf(NEWLINE_BYTE) === -1) {
      if (this.pending.length + remaining.length > MAX_STDERR_LINE_BYTES) {
        this.isDiscarding = true;
        this.pending = Buffer.alloc(0);
        return;
      }
      this.pending = Buffer.concat([this.pending, remaining]);
      return;
    }

    this.pending = Buffer.concat([this.pending, remaining]);
    this.emitCompleteLines();
  }

  private emitCompleteLines(): void {
    let lineStart = 0;
    let newlineAt = this.pending.indexOf(NEWLINE_BYTE, lineStart);
    while (newlineAt !== -1) {
      if (newlineAt - lineStart <= MAX_STDERR_LINE_BYTES) {
        const line = this.pending
          .subarray(lineStart, newlineAt)
          .toString("utf8")
          .replace(/\r$/, "");
        if (line !== "") this.onLine(line);
      }
      lineStart = newlineAt + 1;
      newlineAt = this.pending.indexOf(NEWLINE_BYTE, lineStart);
    }
    const trailingLength = this.pending.length - lineStart;
    if (trailingLength === 0) {
      this.pending = Buffer.alloc(0);
      return;
    }
    if (trailingLength > MAX_STDERR_LINE_BYTES) {
      this.isDiscarding = true;
      this.pending = Buffer.alloc(0);
      return;
    }
    this.pending = Buffer.from(this.pending.subarray(lineStart));
  }
}

export type ResolvedBashShell = {
  shell: string;
  args: readonly string[];
  commandTransport: "argv" | "stdin" | "env";
  prependPathDirs: readonly string[];
  defaultEnv: Readonly<Record<string, string>>;
  deriveHomeFromWindowsProfile: boolean;
};

const GIT_BASH_LAUNCHER_SUFFIX = "\\bin\\bash.exe";
const GIT_BASH_LAUNCHER_PATTERN = /\\bin\\bash\.exe$/i;
const DRIVE_ROOT_PATTERN = /^[a-z]:$/i;
const GIT_BASH_ARCHITECTURE_DIRS = [
  "ucrt64",
  "clang64",
  "mingw64",
  "clangarm64",
  "mingw32",
] as const;
const GIT_BASH_COMMON_DIRS = ["usr\\bin"] as const;

let bashShellCache: { key: string; shell: ResolvedBashShell } | undefined;

export function resolveBashShell(
  getShellConfig: () => ShellConfig,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): ResolvedBashShell {
  const key = JSON.stringify([
    platform,
    envValueOf(env, "ProgramFiles", platform) ?? "",
    envValueOf(env, "ProgramFiles(x86)", platform) ?? "",
    envValueOf(env, "PATH", platform) ?? "",
  ]);
  if (bashShellCache?.key === key) return bashShellCache.shell;
  const shellConfig = getShellConfig();
  const shell =
    platform === "win32"
      ? resolveGitBashDirectLaunch(shellConfig, pathExists)
      : plainBashShell(shellConfig);
  bashShellCache = { key, shell };
  return shell;
}

export function forgetBashShell(): void {
  bashShellCache = undefined;
}

function plainBashShell(shellConfig: ShellConfig): ResolvedBashShell {
  return {
    shell: shellConfig.shell,
    args: shellConfig.args,
    commandTransport: shellConfig.commandTransport ?? "argv",
    prependPathDirs: [],
    defaultEnv: {},
    deriveHomeFromWindowsProfile: false,
  };
}

export function resolveGitBashDirectLaunch(
  shellConfig: ShellConfig,
  exists: PathExists,
): ResolvedBashShell {
  const asIs = plainBashShell(shellConfig);
  const launcher = win32.normalize(shellConfig.shell);
  if (!GIT_BASH_LAUNCHER_PATTERN.test(launcher)) return asIs;
  const rawGitRoot = launcher.slice(0, -GIT_BASH_LAUNCHER_SUFFIX.length);
  if (rawGitRoot === "") return asIs;
  const gitRoot = DRIVE_ROOT_PATTERN.test(rawGitRoot) ? `${rawGitRoot}\\` : rawGitRoot;
  const directBash = win32.join(gitRoot, "usr", "bin", "bash.exe");
  if (!exists(directBash)) return asIs;
  return {
    shell: directBash,
    args: shellConfig.args,
    commandTransport: asIs.commandTransport,
    prependPathDirs: buildPrependPathDirs(gitRoot, exists),
    defaultEnv: gitBashDefaultEnv(gitRoot, exists),
    deriveHomeFromWindowsProfile: true,
  };
}

export function buildPrependPathDirs(gitRoot: string, exists: PathExists): readonly string[] {
  const architecture = selectGitBashArchitecture(gitRoot, exists);
  const candidates = [
    ...(architecture === undefined ? [] : [win32.join(gitRoot, architecture, "bin")]),
    ...GIT_BASH_COMMON_DIRS.map((directory) => win32.join(gitRoot, directory)),
  ];
  return candidates.filter(exists);
}

function selectGitBashArchitecture(gitRoot: string, exists: PathExists): string | undefined {
  const withGit = GIT_BASH_ARCHITECTURE_DIRS.find((directory) =>
    exists(win32.join(gitRoot, directory, "bin", "git.exe")),
  );
  if (withGit !== undefined) return withGit;
  return GIT_BASH_ARCHITECTURE_DIRS.find((directory) =>
    exists(win32.join(gitRoot, directory, "bin")),
  );
}

function gitBashDefaultEnv(gitRoot: string, exists: PathExists): Record<string, string> {
  const architecture = selectGitBashArchitecture(gitRoot, exists);
  const defaultEnv: Record<string, string> = { EXEPATH: win32.join(gitRoot, "bin") };
  if (architecture !== undefined) defaultEnv.MSYSTEM = architecture.toUpperCase();
  return defaultEnv;
}

export function composeSpawnEnv(
  env: NodeJS.ProcessEnv,
  shell: ResolvedBashShell,
  platform: NodeJS.Platform = process.platform,
  exists: PathExists = pathExists,
): NodeJS.ProcessEnv {
  const composed: NodeJS.ProcessEnv = { ...env };
  for (const [name, value] of Object.entries(shell.defaultEnv)) {
    setDefaultEnv(composed, name, value, platform);
  }
  if (shell.deriveHomeFromWindowsProfile && envValueOf(composed, "HOME", platform) === undefined) {
    const fallbackHome = deriveWindowsHome(composed, platform, exists);
    if (fallbackHome !== "") setDefaultEnv(composed, "HOME", fallbackHome, platform);
  }
  const homeValue = envValueOf(composed, "HOME", platform);
  const home = homeValue === undefined ? undefined : windowsPathFromHome(homeValue);
  const homeBin =
    shell.deriveHomeFromWindowsProfile && home && isAbsoluteWindowsPath(home)
      ? win32.join(home, "bin")
      : undefined;
  const prependDirs = homeBin ? [...shell.prependPathDirs, homeBin] : shell.prependPathDirs;
  if (prependDirs.length === 0) return composed;
  const pathKey = envKeyOf(composed, "PATH", platform) ?? "PATH";
  composed[pathKey] = prependPathDirs(composed[pathKey] ?? "", prependDirs);
  return composed;
}

function setDefaultEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  value: string,
  platform: NodeJS.Platform,
): void {
  const existingKey = envKeyOf(env, name, platform);
  if (existingKey !== undefined) {
    if (env[existingKey] !== undefined) return;
    delete env[existingKey];
  }
  env[name] = value;
}

function deriveWindowsHome(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: PathExists,
): string {
  const homeDrive = envValueOf(env, "HOMEDRIVE", platform) ?? "";
  const homePath = envValueOf(env, "HOMEPATH", platform) ?? "";
  if (homeDrive !== "" && homePath !== "") {
    const windowsHome = `${homeDrive}${homePath}`;
    if (exists(windowsHome)) return windowsHome;
  }
  return envValueOf(env, "USERPROFILE", platform) ?? "";
}

function isAbsoluteWindowsPath(path: string): boolean {
  return /^[a-z]:[\\/]/i.test(path) || /^(?:\\\\|\/\/)[^/\\]+[\\/][^/\\]+/.test(path);
}

function windowsPathFromHome(home: string): string {
  const msysRootedPath = /^\/([a-z])(?:\/(.*))?$/i.exec(home);
  if (msysRootedPath === null) return home;
  const [, drive, remainder] = msysRootedPath;
  return `${drive!.toUpperCase()}:\\${(remainder ?? "").replaceAll("/", "\\")}`;
}

function prependPathDirs(currentPath: string, dirs: readonly string[]): string {
  const prepended = new Set(dirs.map(normalizePathEntry));
  const kept = currentPath
    .split(win32.delimiter)
    .filter((entry) => entry !== "" && !prepended.has(normalizePathEntry(entry)));
  return [...dirs, ...kept].join(win32.delimiter);
}

function normalizePathEntry(entry: string): string {
  return win32.normalize(entry).toLowerCase().replace(/\\+$/, "");
}

function envKeyOf(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return Object.hasOwn(env, name) ? name : undefined;
  const lowered = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lowered);
}

function envValueOf(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const key = envKeyOf(env, name, platform);
  return key === undefined ? undefined : env[key];
}

function pathExists(path: string): boolean {
  try {
    accessSync(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isToolName(value: unknown): value is ToolName {
  return typeof value === "string" && (TOOL_NAMES as readonly string[]).includes(value);
}

function requestError(request: unknown): ToolError | undefined {
  if (!isRecord(request) || !isRecord(request.params)) return "Invalid tool request";
  if (request.toolCallId !== undefined && typeof request.toolCallId !== "string")
    return "Invalid tool call ID";
  if (request.cwd !== undefined && (typeof request.cwd !== "string" || !isAbsolute(request.cwd)))
    return "Invalid tool request cwd";
  if (request.executorData !== undefined && !isRecord(request.executorData))
    return "Invalid executor data";
  if (request.session === undefined) return undefined;
  if (!isRecord(request.session)) return "Invalid tool session";
  for (const key of ["sessionId", "sessionFile", "provider", "modelId", "reasoningLevel"]) {
    if (key in request.session && typeof request.session[key] !== "string")
      return `Invalid tool session field: ${key}`;
  }
  return undefined;
}

type ParsedMessage =
  | { id: number; cancel: true }
  | { id: number; tool: ToolName; request: ToolRequest }
  | { id?: number; error: ToolError };

function parseMessage(line: string): ParsedMessage {
  let message: unknown;
  try {
    message = JSON.parse(line);
  } catch (error) {
    return { error: `Invalid worker message: ${errorMessage(error)}` };
  }
  if (!isRecord(message)) return { error: "Invalid worker message" };
  const { id, tool, request, cancel } = message;
  if (typeof id !== "number" || !Number.isInteger(id))
    return { error: "Invalid worker message id" };
  if (cancel === true) return { id, cancel: true };
  if (!isToolName(tool)) return { id, error: `Unknown tool: ${String(tool)}` };
  const error = requestError(request);
  if (error) return { id, error };
  return { id, tool, request: request as ToolRequest };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function send(message: WorkerToExtensionMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function runRequest(
  message: WorkerRequestMessage,
  active: Map<number, AbortController>,
): Promise<void> {
  const controller = new AbortController();
  active.set(message.id, controller);
  try {
    const result = await executeToolRequest(
      message.tool,
      message.request,
      controller.signal,
      (stderr) => send({ id: message.id, stderr }),
    );
    send({ id: message.id, ok: true, result });
  } catch (error) {
    send({ id: message.id, ok: false, error: errorMessage(error) });
  } finally {
    active.delete(message.id);
  }
}

async function runWorker(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  const active = new Map<number, AbortController>();
  const requests = new Set<Promise<void>>();
  for await (const line of lines) {
    const message = parseMessage(line);
    if ("error" in message) {
      if (message.id === undefined) process.stderr.write(`${message.error}\n`);
      else send({ id: message.id, ok: false, error: message.error });
      continue;
    }
    if ("cancel" in message) {
      active.get(message.id)?.abort();
      continue;
    }
    if (active.has(message.id)) {
      send({ id: message.id, ok: false, error: `Request id ${message.id} is already active` });
      continue;
    }
    const request = runRequest(message, active);
    requests.add(request);
    void request.finally(() => requests.delete(request));
  }
  for (const controller of active.values()) controller.abort();
  const pending = [...requests];
  if (pending.length === 0) return;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  const graceExpired = new Promise<false>((resolveExpired) => {
    graceTimer = setTimeout(() => resolveExpired(false), SHUTDOWN_GRACE_MS);
  });
  const settled = await Promise.race([Promise.allSettled(pending).then(() => true), graceExpired]);
  clearTimeout(graceTimer);
  if (!settled) process.exit(1);
}

if (import.meta.main && process.argv[2] === "--worker") await runWorker();
