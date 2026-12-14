import { mkdtemp, open, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, resolve, win32 } from "node:path";

export type WslConnection = {
  distro: string;
  user: string;
  home: string;
  bun: string;
  guest: string;
};
export type ProcessResult = { ok: boolean; stdout: string; stderr: string };
export type GitTraceNotice = { tracePath?: string; traceWarning?: string };
type WslListCommand = { executable: string; arguments: string[] };
type WslDetectionOptions = { command?: WslListCommand; timeoutMs?: number };
type WslProcessResult = ProcessResult & GitTraceNotice;

const wslLoginShell = "bash";
export const externalCopyAction = "copy-external";
// wsl.exe lists Docker Desktop's internal docker-desktop* distros, which are not for user consumption (https://github.com/microsoft/terminal/pull/4156).
const dockerDesktopDistroPattern = /^docker-desktop(?:-|$)/i;
const wslListCommand: WslListCommand = { executable: "wsl.exe", arguments: ["--list", "--quiet"] };
const defaultWslTimeoutMs = 5_000;

export async function resolveWsl(sourceRoot: string): Promise<WslConnection | undefined> {
  if (process.platform !== "win32") return undefined;
  const sourceDistro = uncDistro(win32.resolve(sourceRoot));
  const selection = sourceDistro ? ["--distribution", sourceDistro] : [];
  let probe: ProcessResult;
  try {
    probe = await runProcess([
      "wsl.exe",
      ...selection,
      "--exec",
      wslLoginShell,
      "-lc",
      'printf "%s\\n%s\\n%s\\n%s\\n" "$WSL_DISTRO_NAME" "$(id -un)" "$HOME" "$(command -v bun)"',
    ]);
  } catch (error) {
    // An unresolvable wsl.exe means WSL is absent on this Windows machine and
    // callers fall back to Windows-local mirrors (spec: §Windows の WSL 接続).
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (!probe.ok) {
    if (await hasWslDistro()) throw new Error(`WSL resolution failed: ${probe.stderr}`);
    return undefined;
  }
  const [distro, user, home, bun] = probe.stdout.split(/\r?\n/);
  if (!distro || !user || !home?.startsWith("/") || !bun?.startsWith("/"))
    throw new Error(
      "WSL resolution failed: distro, default user, HOME or existing Bun unavailable",
    );
  const guestWindowsPath = join(import.meta.dir, "wsl-guest.ts");
  const guest = await resolveGuestPath({ distro, user }, guestWindowsPath);
  const connection: WslConnection = { distro, user, home, bun, guest };
  const ready = await runWsl(connection, [bun, "--version"]);
  if (!ready.ok) throw new Error(`WSL Bun unavailable: ${ready.stderr}`);
  return connection;
}

export async function hasWslDistro({
  command = wslListCommand,
  timeoutMs = defaultWslTimeoutMs,
}: WslDetectionOptions = {}): Promise<boolean> {
  const child = spawnWslListCommand(command);
  if (!child) return false;

  const completed = Promise.allSettled([
    child.exited,
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutError = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (!child.killed) child.kill("SIGKILL");
      child.unref();
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms while running "${command.executable} ${command.arguments.join(" ")}"`,
        ),
      );
    }, timeoutMs);
  });

  try {
    const [exitResult, stdoutResult, stderrResult] = await Promise.race([completed, timeoutError]);
    if (exitResult.status === "rejected") throw exitResult.reason;
    if (stdoutResult.status === "rejected") throw stdoutResult.reason;
    if (stderrResult.status === "rejected") throw stderrResult.reason;
    if (exitResult.value !== 0) return false;
    return parseWslDistros(new Uint8Array(stdoutResult.value)).length > 0;
  } finally {
    clearTimeout(timer);
  }
}

function spawnWslListCommand({ executable, arguments: args }: WslListCommand) {
  try {
    return Bun.spawn([executable, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, WSL_UTF8: "1" },
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function parseWslDistros(stdoutBytes: Uint8Array): string[] {
  const encoding = stdoutBytes.includes(0) ? "utf16le" : "utf8";
  const decoded = Buffer.from(stdoutBytes)
    .toString(encoding)
    .replace(/[\uFEFF\0]/g, "");
  return decoded
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !dockerDesktopDistroPattern.test(line));
}

export function mirrorRoot(connection: WslConnection): string {
  return win32.join(
    `\\\\wsl.localhost\\${connection.distro}`,
    ...posix.join(connection.home, "mirrors", "github.com").split("/"),
  );
}

export function guestMirrorPath(connection: WslConnection, hostPath: string): string {
  const root = mirrorRoot(connection);
  const relativePath = win32.relative(root, hostPath);
  if (relativePath.startsWith("..") || win32.isAbsolute(relativePath))
    throw new Error(`WSL mirror path outside selected HOME: ${hostPath}`);
  return posix.join(connection.home, "mirrors", "github.com", ...relativePath.split("\\"));
}

export async function runWsl(
  connection: WslConnection,
  argv: string[],
  cwd?: string,
  traceGitPull?: boolean,
): Promise<WslProcessResult> {
  const response = await runProcess(guestCommand(connection, { argv, cwd, traceGitPull }));
  if (!response.ok) throw new Error(`WSL command bridge failed: ${response.stderr}`);
  let result: WslProcessResult;
  try {
    result = JSON.parse(response.stdout);
  } catch {
    throw new Error(`WSL command bridge returned invalid response: ${response.stdout}`);
  }
  if (
    typeof result.ok !== "boolean" ||
    typeof result.stdout !== "string" ||
    typeof result.stderr !== "string" ||
    (result.tracePath !== undefined && typeof result.tracePath !== "string") ||
    (result.traceWarning !== undefined && typeof result.traceWarning !== "string")
  )
    throw new Error("WSL command bridge returned invalid result");
  if (result.tracePath === undefined) return result;
  return { ...result, ...(await readWslTracePath(connection, result.tracePath)) };
}

export async function runWslExternalCopy(
  connection: WslConnection,
  requestFile: string,
): Promise<ProcessResult> {
  return runProcess([
    ...wslExecCommand(connection),
    connection.bun,
    connection.guest,
    externalCopyAction,
    requestFile,
  ]);
}

async function readWslTracePath(
  connection: WslConnection,
  guestPath: string,
): Promise<GitTraceNotice> {
  if (
    posix.isAbsolute(guestPath) &&
    posix.normalize(guestPath) === guestPath &&
    !guestPath.includes("\\")
  ) {
    const path = win32.join(`\\\\wsl.localhost\\${connection.distro}`, ...guestPath.split("/"));
    try {
      const file = await open(path, "r");
      await file.close();
      return { tracePath: path };
    } catch {}
  }
  return {
    tracePath: undefined,
    traceWarning: "the log was saved in WSL, but its Windows UNC path is unavailable",
  };
}

export async function resolveGuestPath(
  connection: Pick<WslConnection, "distro" | "user">,
  guestWindowsPath: string,
): Promise<string> {
  const guestDistro = uncDistro(guestWindowsPath);
  if (guestDistro && guestDistro.toLowerCase() !== connection.distro.toLowerCase())
    throw new Error("WSL helper and source workspace belong to different distributions");
  if (guestDistro) return uncGuestPath(guestWindowsPath);
  const path = await runProcess([
    ...wslCommand(connection),
    "wslpath",
    "-a",
    "-u",
    guestWindowsPath,
  ]);
  if (!path.ok || !path.stdout.startsWith("/"))
    throw new Error(`WSL helper path resolution failed: ${path.stderr}`);
  return path.stdout;
}

function guestCommand(connection: WslConnection, payload: unknown): string[] {
  return [
    ...wslCommand(connection),
    connection.bun,
    connection.guest,
    Buffer.from(JSON.stringify(payload)).toString("base64"),
  ];
}

function wslCommand(connection: Pick<WslConnection, "distro" | "user">): string[] {
  return [...wslExecCommand(connection), wslLoginShell, "-lc", 'exec "$@"', wslLoginShell];
}

function wslExecCommand(connection: Pick<WslConnection, "distro" | "user">): string[] {
  return ["wsl.exe", "--distribution", connection.distro, "--user", connection.user, "--exec"];
}

export function uncDistro(path: string): string | undefined {
  return /^\\\\(?:wsl\.localhost|wsl\$)\\([^\\]+)(?:\\|$)/i.exec(path)?.[1];
}

function uncGuestPath(path: string): string {
  return "/" + path.split("\\").slice(4).join("/");
}

export async function prepareGitTrace(): Promise<GitTraceNotice & { env?: NodeJS.ProcessEnv }> {
  if (process.env.GIT_TRACE2_PERF !== undefined) return { env: { ...process.env } };

  try {
    const traceDir = await mkdtemp(resolve(tmpdir(), "dotfiles-git-trace2-"));
    const tracePath = join(traceDir, "perf.log");
    await writeFile(tracePath, "", { flag: "wx", mode: 0o600 });
    return { tracePath, env: { ...process.env, GIT_TRACE2_PERF: tracePath } };
  } catch (error) {
    return { traceWarning: `could not prepare a log file: ${String(error)}` };
  }
}

export async function runProcess(
  argv: string[],
  cwd?: string,
  env?: NodeJS.ProcessEnv,
): Promise<ProcessResult> {
  const proc = Bun.spawn(argv, {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const results = await Promise.allSettled([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const [stdout, stderr, code] = results;
  for (const result of results) if (result.status === "rejected") throw result.reason;
  if (stdout.status !== "fulfilled" || stderr.status !== "fulfilled" || code.status !== "fulfilled")
    throw new Error("Child process did not settle");
  return {
    ok: code.value === 0,
    stdout: stdout.value.trim(),
    stderr: stderr.value.trim(),
  };
}
