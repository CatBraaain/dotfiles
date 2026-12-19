import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export default function startupExtension(pi: ExtensionAPI, spawnProcess: SpawnFn = spawn): void {
  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup" || !ctx.hasUI) return;
    try {
      const { command, args } = updateCommand(process.platform, tmpdir());
      const child = spawnProcess(command, args, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.on("error", () => {});
      child.unref();
    } catch {
      return;
    }
  });
}

export function updateCommand(platform: NodeJS.Platform, tmpdir: string) {
  const isWindows = platform === "win32";
  return {
    command: isWindows ? "flock.exe" : "flock",
    args: ["-n", join(tmpdir, "pi-update.lock"), isWindows ? "pi.exe" : "pi", "update", "--all"],
  };
}
