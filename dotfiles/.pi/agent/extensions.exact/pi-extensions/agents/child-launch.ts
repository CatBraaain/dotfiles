import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseStatLine } from "../resource-logging/linux-process.ts";

export const CHILD_LAUNCHED_EVENT = "agents:child-launched";

export interface ChildLaunch {
  toolName: "subagent";
  invocationId: string;
  launcherPid: number;
  childPid: number;
  launchedAt: number;
  creationTime?: string;
}

export interface ParentIpcChannel {
  send(message: unknown, callback: (error: Error | null) => void): boolean;
}

export interface ChildLaunchReporter {
  readonly events: Pick<ExtensionAPI["events"], "emit">;
  readonly parentIpc: ParentIpcChannel | undefined;
}

export type SubagentIpcRuntime = Pick<NodeJS.Process, "env"> & {
  send: NonNullable<NodeJS.Process["send"]>;
};

export function isUnderSubagentIpc(
  runtime: Pick<NodeJS.Process, "send" | "env"> = process,
): runtime is SubagentIpcRuntime {
  return typeof runtime.send === "function" && runtime.env.PI_AGENT_MODE !== undefined;
}

export function parentIpcChannel(
  runtime: Pick<NodeJS.Process, "send" | "env"> = process,
): ParentIpcChannel | undefined {
  if (!isUnderSubagentIpc(runtime)) return undefined;
  return { send: runtime.send.bind(runtime) };
}

export function launchedChild(
  invocationId: string,
  childPid: number,
  platform: NodeJS.Platform = process.platform,
): ChildLaunch | null {
  const launch: ChildLaunch = {
    toolName: "subagent",
    invocationId,
    launcherPid: process.pid,
    childPid,
    launchedAt: Date.now(),
  };
  if (platform !== "linux") return launch;
  const creationTime = linuxStartTicks(childPid);
  return creationTime === undefined ? null : { ...launch, creationTime };
}

export function reportChildLaunched(reporter: ChildLaunchReporter, launch: ChildLaunch): void {
  try {
    reporter.events.emit(CHILD_LAUNCHED_EVENT, launch);
  } catch (error) {
    console.error(`[agents] child launch notification failed: ${describeError(error)}`);
  }
  if (reporter.parentIpc !== undefined) sendLaunchToParent(reporter.parentIpc, launch);
}

export function parseChildLaunchMessage(message: unknown): ChildLaunch | null {
  if (!isRecord(message) || message.type !== CHILD_LAUNCHED_EVENT) return null;
  return parseChildLaunch(message.launch);
}

export function parseChildLaunch(data: unknown): ChildLaunch | null {
  if (!isRecord(data)) return null;
  const { toolName, invocationId, launcherPid, childPid, launchedAt, creationTime } = data;
  if (
    toolName !== "subagent" ||
    typeof invocationId !== "string" ||
    !isPid(launcherPid) ||
    !isPid(childPid) ||
    typeof launchedAt !== "number" ||
    (creationTime !== undefined && typeof creationTime !== "string")
  )
    return null;
  return {
    toolName,
    invocationId,
    launcherPid,
    childPid,
    launchedAt,
    ...(creationTime === undefined ? {} : { creationTime }),
  };
}

function sendLaunchToParent(channel: ParentIpcChannel, launch: ChildLaunch): void {
  try {
    channel.send({ type: CHILD_LAUNCHED_EVENT, launch }, (error) => {
      if (error !== null) reportSendFailure(error);
    });
  } catch (error) {
    reportSendFailure(error);
  }
}

function reportSendFailure(error: unknown): void {
  console.error(`[agents] child launch report to the parent failed: ${describeError(error)}`);
}

function linuxStartTicks(pid: number): string | undefined {
  try {
    const stat = parseStatLine(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return stat === null ? undefined : stat.startTicks.toString();
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPid(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
