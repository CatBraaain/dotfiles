import * as childProcess from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";

const REWRITE_TIMEOUT_MS = 2000;
const STOP_GRACE_MS = 250;
export const MAX_REWRITE_OUTPUT_BYTES = 64 * 1024;
const ADOPTABLE_EXIT_CODES = new Set([0, 3]);

export type SpawnRewriteProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export type RewriteBashOptions = {
  spawn?: SpawnRewriteProcess;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
};

type MissingExecutableCache = {
  path: string | undefined;
};

type RewriteProcessRequest = {
  command: string;
  executable: string;
  signal: AbortSignal | undefined;
  currentPath: string | undefined;
  spawnProcess: SpawnRewriteProcess;
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
};

let cachedMissingPath: MissingExecutableCache | undefined;

export async function rewriteBashCommand(
  command: string,
  signal?: AbortSignal,
  options: RewriteBashOptions = {},
): Promise<string> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  if (shouldSkipRewrite(command, env, signal)) return command;

  const currentPath = readPathValue(env, platform);
  if (cachedMissingPath !== undefined) {
    if (cachedMissingPath.path === currentPath) return command;
    cachedMissingPath = undefined;
  }
  const executable = platform === "win32" ? "rtk.exe" : "rtk";
  return runRtkRewrite({
    command,
    executable,
    signal,
    currentPath,
    spawnProcess: options.spawn ?? childProcess.spawn,
    timeoutMs: options.timeoutMs ?? REWRITE_TIMEOUT_MS,
    env,
    platform,
  });
}

export function resetRtkAvailabilityCache(): void {
  cachedMissingPath = undefined;
}

function shouldSkipRewrite(command: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): boolean {
  return (
    command.trim() === "" ||
    command.startsWith("rtk ") ||
    command.includes("\0") ||
    env.RTK_DISABLED === "1" ||
    signal?.aborted === true
  );
}

function readPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return env.PATH;
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === "path" && value !== undefined) return value;
  }
  return undefined;
}

function runRtkRewrite({
  command,
  executable,
  signal,
  currentPath,
  spawnProcess,
  timeoutMs,
  env,
  platform,
}: RewriteProcessRequest): Promise<string> {
  let child: ChildProcess;
  try {
    child = spawnProcess(executable, ["rewrite", command], {
      shell: false,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      env,
    });
  } catch (error) {
    handleSpawnError(error, currentPath);
    return Promise.resolve(command);
  }

  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    let stopTimer: ReturnType<typeof setTimeout> | undefined;

    function finish(result: string): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    }

    function stopAndFinish(): void {
      stopChild(child, platform);
      stopTimer ??= setTimeout(() => finish(command), STOP_GRACE_MS);
    }

    function onTimeout(): void {
      timedOut = true;
      stopAndFinish();
    }

    function onAbort(): void {
      stopAndFinish();
    }

    const timer = setTimeout(onTimeout, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | Uint8Array | string) => {
      if (settled || timedOut || truncated || signal?.aborted) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > MAX_REWRITE_OUTPUT_BYTES) {
        truncated = true;
        chunks.length = 0;
        stopAndFinish();
        return;
      }
      chunks.push(buffer);
    });

    child.stdout?.on("error", () => {
      truncated = true;
      chunks.length = 0;
      stopAndFinish();
    });

    child.on("error", (error: unknown) => {
      if (settled) return;
      handleSpawnError(error, currentPath);
      finish(command);
    });

    child.on("close", (code: number | null, signalCode: NodeJS.Signals | null) => {
      const isCancelledOrIncomplete = timedOut || truncated || signal?.aborted === true;
      if (isCancelledOrIncomplete) {
        finish(command);
        return;
      }
      const isAdoptable = signalCode === null && code !== null && ADOPTABLE_EXIT_CODES.has(code);
      if (!isAdoptable) {
        finish(command);
        return;
      }
      const rewritten = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
      finish(rewritten || command);
    });

    if (signal?.aborted) {
      stopAndFinish();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function handleSpawnError(error: unknown, currentPath: string | undefined): void {
  if (isErrnoException(error) && error.code === "ENOENT") {
    cachedMissingPath = { path: currentPath };
    return;
  }
  console.warn("[rtk] rewrite failed; passing through command", error);
}

function stopChild(child: ChildProcess, platform: NodeJS.Platform): void {
  child.stdout?.destroy();
  if (child.killed || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (platform === "win32") child.kill();
    else child.kill("SIGKILL");
  } catch {}
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null && "code" in error;
}
