import { spawn } from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { homedir } from "node:os";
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
      const { command, args } = updateCommand(homedir(), process.platform, process.env.TMPDIR);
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

export function updateCommand(home: string, platform: NodeJS.Platform, tmpdir: string | undefined) {
  const isWindows = platform === "win32";
  const lockName = isWindows ? "pi-update" : `${tmpdir || "/tmp"}/pi-update.lock`;
  return {
    command: join(home, ".agents", "cli", isWindows ? "with-lock.exe" : "with-lock"),
    args: ["-n", lockName, isWindows ? "pi.exe" : "pi", "update", "--all"],
  };
}
