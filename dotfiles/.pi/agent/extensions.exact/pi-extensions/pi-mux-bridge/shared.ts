import { randomUUID } from "node:crypto";
import { isAbsolute, win32 } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { quote } from "shell-quote";
import { resolvePiMuxExecutable } from "./executable.ts";

export interface TmuxPaths {
  socketPath: string;
  configPath: string;
}
export type Execute = ExtensionAPI["exec"];
export type TmuxPathsSource = Pick<ExtensionAPI, "exec">;
export type TmuxPathsResolution = { paths: TmuxPaths } | { failure: string };
export const PARENT_PI_ENV_KEYS = [
  "PI_TMUX_SESSION_ID",
  "PI_TMUX_STARTUP_COMMAND",
  "PI_TMUX_STARTUP_MODE",
  "PI_TMUX_LAUNCH_TOKEN",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
];
const INSPECT_PATHS_COMMAND = "pi-mux inspect --paths";
const TMUX_TIMEOUT_MS = 5_000;

export function launchToken(env: NodeJS.ProcessEnv = process.env): string {
  const existing = env.PI_TMUX_LAUNCH_TOKEN;
  if (existing !== undefined && existing !== "") return existing;
  const token = randomUUID();
  env.PI_TMUX_LAUNCH_TOKEN = token;
  return token;
}

export async function inspectTmuxPaths(execute: Execute): Promise<TmuxPathsResolution> {
  const command = INSPECT_PATHS_COMMAND;
  let result: Awaited<ReturnType<Execute>>;
  try {
    result = await execute(resolvePiMuxExecutable(), ["inspect", "--paths"], {
      timeout: TMUX_TIMEOUT_MS,
    });
  } catch (error) {
    return {
      failure: `${command} could not run: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (result.killed) return { failure: `${command} was interrupted or timed out` };
  if ("truncated" in result && result.truncated === true)
    return { failure: `${command} output was truncated` };
  if (result.code !== 0) {
    const reason = result.stderr.trim() || result.stdout.trim();
    return {
      failure: `${command} exited with code ${result.code}${reason ? `: ${reason}` : ""}`,
    };
  }
  return parseTmuxPaths(result.stdout);
}

function parseTmuxPaths(stdout: string): TmuxPathsResolution {
  const command = INSPECT_PATHS_COMMAND;
  let value: unknown;
  try {
    value = JSON.parse(stdout.trimEnd());
  } catch {
    return { failure: `${command} did not return JSON` };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value))
    return { failure: `${command} did not return a JSON object` };
  const { socket, config } = value as { socket?: unknown; config?: unknown };
  if (
    typeof socket !== "string" ||
    !isAbsolute(socket) ||
    typeof config !== "string" ||
    !isAbsolute(config)
  )
    return { failure: `${command} did not return absolute socket and config paths` };
  return { paths: { socketPath: socket, configPath: config } };
}

interface TmuxPathsCache {
  resolution?: TmuxPathsResolution;
  promise: Promise<TmuxPathsResolution>;
}
const tmuxPathsCaches = new WeakMap<TmuxPathsSource, TmuxPathsCache>();

function createTmuxPathsCache(pi: TmuxPathsSource): TmuxPathsCache {
  const cache: TmuxPathsCache = {
    promise: inspectTmuxPaths((file, args, options) => pi.exec(file, args, options)),
  };
  void cache.promise.then((resolution) => {
    cache.resolution = resolution;
  });
  return cache;
}

export function resolveTmuxPaths(pi: TmuxPathsSource): Promise<TmuxPathsResolution> {
  let cache = tmuxPathsCaches.get(pi);
  if (!cache) tmuxPathsCaches.set(pi, (cache = createTmuxPathsCache(pi)));
  return cache.promise;
}

export function resolvedTmuxPaths(pi: TmuxPathsSource): TmuxPaths | undefined {
  const resolution = tmuxPathsCaches.get(pi)?.resolution;
  return resolution && "paths" in resolution ? resolution.paths : undefined;
}

export function tmuxArgs(paths: TmuxPaths, args: string[]): string[] {
  return ["-S", paths.socketPath, "-f", paths.configPath, ...args];
}

export function attachCommand(target: { socketPath: string; tmuxSessionId: string }): string {
  return quote(["tmux", "-S", target.socketPath, "attach-session", "-t", target.tmuxSessionId]);
}

export type ManagedPaneIdentity = { pane: string; pid: number; serverPid: number };

export async function inspectManagedPane(
  execute: Execute,
  paths: TmuxPaths,
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): Promise<ManagedPaneIdentity | undefined> {
  const [socket] = (env.TMUX ?? "").split(",");
  if (socket !== paths.socketPath || !env.TMUX_PANE) return undefined;
  const result = await execute(
    "tmux",
    tmuxArgs(paths, [
      "display-message",
      "-p",
      "-t",
      env.TMUX_PANE,
      "#{socket_path}\t#{pid}\t#{pane_id}\t#{@pi-mux-launch}\t#{pane_pid}",
    ]),
    { timeout: TMUX_TIMEOUT_MS },
  );
  if (result.code !== 0 || result.killed || ("truncated" in result && result.truncated))
    throw new Error(`Cannot verify pi-mux pane: ${result.stderr.trim()}`);
  const [actualSocket, serverPid, pane, launch, pid] = result.stdout.trimEnd().split("\t");
  const recorded = launchRecordToken(launch);
  const verified =
    (actualSocket === paths.socketPath ||
      (platform === "win32" &&
        actualSocket !== undefined &&
        win32.normalize(actualSocket).toLowerCase() ===
          win32.normalize(paths.socketPath).toLowerCase())) &&
    pane === env.TMUX_PANE &&
    (recorded === undefined || recorded === env.PI_TMUX_LAUNCH_TOKEN);
  return verified && pane ? { pane, pid: Number(pid), serverPid: Number(serverPid) } : undefined;
}

function launchRecordToken(launch: string | undefined): string | undefined {
  if (!launch) return undefined;
  let record: unknown;
  try {
    record = JSON.parse(launch);
  } catch {
    return undefined;
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) return undefined;
  const token = (record as { token?: unknown }).token;
  return typeof token === "string" ? token : undefined;
}
