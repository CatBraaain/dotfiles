import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type { ExecResult } from "@earendil-works/pi-coding-agent";

export type SessionState = "running" | "compacting" | "waiting-approval" | "waiting-user";

export const SESSION_STATE_EVENT = "pi-mux-bridge:session-state";

export interface SessionStateStatus {
  sessionId: string;
  state: SessionState;
  managed: boolean;
}

export const PANE_OPTION_NAME = "@pi_session_state";
export const OPTION_VALUE_VERSION = 1;

export interface ManagedPaneBinding {
  socketPath: string;
  serverPid: number;
  paneId: string;
  token: string;
  pid: number;
}

export type CommandRunner = (file: string, args: string[]) => Promise<ExecResult>;

export type ManagedPaneDetection =
  | { status: "managed"; binding: ManagedPaneBinding }
  | { status: "unmanaged" }
  | { status: "retry"; message: string }
  | { status: "failed"; message: string };

export type PublicationOutcome =
  | { status: "published" }
  | { status: "busy" }
  | { status: "failed"; message: string };

export function launchToken(env: NodeJS.ProcessEnv = process.env): string {
  const existing = env.PI_TMUX_LAUNCH_TOKEN;
  if (existing !== undefined && existing !== "") return existing;
  const token = randomUUID();
  env.PI_TMUX_LAUNCH_TOKEN = token;
  return token;
}

export function stateOptionValue(
  sessionId: string,
  state: SessionState,
  title: string | null = null,
): string {
  return JSON.stringify({ version: OPTION_VALUE_VERSION, sessionId, state, title });
}

export function tmuxCommandArgs(socketPath: string, args: string[]): string[] {
  if (!isAbsolute(socketPath)) throw new Error("tmux socket path must be absolute");
  return ["-S", socketPath, ...args];
}

export function stateCommandArgs(
  binding: ManagedPaneBinding,
  sessionId: string,
  args: string[],
  settledMessageId?: string,
): string[] {
  const source = {
    socket: binding.socketPath,
    serverPid: binding.serverPid,
    pane: binding.paneId,
    pid: binding.pid,
    token: binding.token,
    settledMessageId,
  };
  return ["state", sessionId, ...args, "--source", JSON.stringify(source)];
}

export async function detectManagedPane(
  run: CommandRunner,
  socketPath: string,
  env: NodeJS.ProcessEnv = process.env,
  selfPid: number = process.pid,
  platform: NodeJS.Platform | string = process.platform,
): Promise<ManagedPaneDetection> {
  if (!env.TMUX) return { status: "unmanaged" };
  const [tmuxSocket] = env.TMUX.split(",");
  const paneId = env.TMUX_PANE;
  if (tmuxSocket !== socketPath) return { status: "unmanaged" };
  if (!paneId || !/^%\d+$/.test(paneId)) return { status: "unmanaged" };
  try {
    if (platform !== "win32" && !statSync(socketPath, { throwIfNoEntry: false })?.isSocket())
      return { status: "unmanaged" };
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }

  try {
    const inspectFormat = "#{socket_path}\t#{pid}\t#{pane_id}\t#{@pi-mux-launch}\t#{pane_pid}";
    const outcome = await run(
      "tmux",
      tmuxCommandArgs(socketPath, ["display-message", "-p", "-t", paneId, inspectFormat]),
    );
    const failure = processFailure(outcome);
    if (failure !== undefined) {
      const permanent =
        !outcome.killed && !outcome.truncated && isMissingTmuxTarget(outcome.stderr, socketPath);
      return { status: permanent ? "failed" : "retry", message: failure };
    }
    const fields = outcome.stdout.split("\t");
    const expectedFields = 5;
    if (fields.length !== expectedFields)
      return {
        status: "retry",
        message: `Expected ${expectedFields} tmux fields, got ${fields.length}`,
      };
    const [actualSocket, actualServerPid, actualPaneId, launch] = fields;
    const recorded = launchRecordToken(launch);
    const isVerified =
      actualSocket === socketPath &&
      /^[1-9]\d*$/.test(actualServerPid ?? "") &&
      actualPaneId === paneId &&
      (recorded === undefined || recorded === env.PI_TMUX_LAUNCH_TOKEN);
    if (!isVerified) return { status: "unmanaged" };
    return {
      status: "managed",
      binding: {
        socketPath,
        serverPid: Number(actualServerPid),
        paneId,
        token: launchToken(env),
        pid: selfPid,
      },
    };
  } catch (error) {
    return { status: "retry", message: errorMessage(error) };
  }
}

function isMissingTmuxTarget(stderr: string, socketPath: string): boolean {
  const reason = stderr.trim().replace(/^(?:tmux|psmux|ERROR):[ \t]*/, "");
  return (
    /^no server running(?: on [^\r\n]+)?$/.test(reason) ||
    reason === `error connecting to ${socketPath} (No such file or directory)` ||
    /^(?:no such server|can't find pane|no such pane)(?::[^\r\n]*)?$/.test(reason) ||
    reason === "no sessions" ||
    reason === "no current target"
  );
}

export async function publishState(
  run: CommandRunner,
  binding: ManagedPaneBinding,
  sessionId: string,
  state: SessionState,
  title: string | null = null,
  settledMessageId?: string,
): Promise<PublicationOutcome> {
  try {
    const result = await run(
      "pi-mux",
      stateCommandArgs(
        binding,
        sessionId,
        [state, "--title", JSON.stringify(title)],
        settledMessageId,
      ),
    );
    return executionFailure(result) ?? { status: "published" };
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }
}

export async function unsetStateOption(
  run: CommandRunner,
  binding: ManagedPaneBinding,
  sessionId: string,
): Promise<PublicationOutcome> {
  try {
    const result = await run("pi-mux", stateCommandArgs(binding, sessionId, ["--clear"]));
    return executionFailure(result) ?? { status: "published" };
  } catch (error) {
    return { status: "failed", message: errorMessage(error) };
  }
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

function executionFailure(result: ExecResult): PublicationOutcome | undefined {
  if (!result.killed && !("truncated" in result && result.truncated === true) && result.code === 75)
    return { status: "busy" };
  const failure = processFailure(result);
  return failure === undefined ? undefined : { status: "failed", message: failure };
}

function processFailure(result: ExecResult): string | undefined {
  if (result.killed) return "Process was interrupted or timed out";
  if ("truncated" in result && result.truncated === true) return "Process output was truncated";
  if (result.code !== 0)
    return result.stderr || result.stdout || `Process exited with code ${result.code}`;
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
