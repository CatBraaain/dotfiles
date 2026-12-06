import { readFileSync } from "node:fs";
import { UUID } from "./session-model";

const PROC_START_TICKS_INDEX = 19;

export function dispatchInstanceId(
  platform: "linux" | "windows",
  generation: string,
  incarnation: string,
  sessionId: string,
): string {
  return Buffer.from(JSON.stringify([platform, generation, incarnation, sessionId])).toString(
    "base64url",
  );
}

export function linuxDispatchServerIncarnation(pid: string): string {
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const nameEnd = stat.lastIndexOf(")");
  const fields = stat.slice(nameEnd + 2).split(" ");
  const [state] = fields;
  const startTicks = fields[PROC_START_TICKS_INDEX];
  if (
    !UUID.test(bootId) ||
    !stat.startsWith(`${pid} (`) ||
    nameEnd < 0 ||
    !state ||
    ["Z", "X", "x"].includes(state) ||
    !/^\d+$/.test(startTicks ?? "")
  )
    throw new Error(`Cannot identify Linux tmux process ${pid}`);
  return `process:${bootId}:${startTicks}`;
}
