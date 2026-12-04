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

// Shared priming executable deployed from
// dotfiles/.agents/cli.exact/pi-servers/src/main.ts (behavior contract:
// dotfiles/.agents/cli.exact/pi-servers/SPEC.md).
export function piServersExecutablePath(
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const suffix = platform === "win32" ? ".exe" : "";
  return join(home, ".agents", "cli", `pi-servers${suffix}`);
}

export default function startupExtension(pi: ExtensionAPI, spawnProcess: SpawnFn = spawn): void {
  pi.on("session_start", async (event, ctx) => {
    if (event.reason !== "startup" || !ctx.hasUI) return;
    try {
      const child = spawnProcess(piServersExecutablePath(), [], {
        detached: true,
        stdio: "ignore",
      });
      // Script absence arrives as an async "error" event: without a listener
      // it would crash pi, even though priming is optional here.
      child.on("error", () => {});
      child.unref();
    } catch {
      // priming is optional: never break the session over it
    }
  });
}
