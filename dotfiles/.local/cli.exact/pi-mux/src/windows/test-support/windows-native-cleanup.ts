import { onTestFinished } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const MUX_STOP_TIMEOUT_MS = 30_000;
const PSMUX_KILL_TIMEOUT_MS = 5_000;
const CLEANUP_TIMEOUT_MS = 45_000;

export function fixturePathWithUvx(root: string, originalPath: string): string {
  const source = join(root, "uvx.ts");
  const bin = join(root, "uvx-bin");
  mkdirSync(bin);
  const exe = join(bin, "uvx.exe");
  writeFileSync(source, "process.exit(0);\n");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", source, "--outfile", exe], {
    windowsHide: true,
  });
  assert.equal(built.exitCode, 0, built.stderr.toString());
  const path = `${bin};${originalPath}`;
  assert.equal(Bun.which("uvx", { PATH: path }), exe);
  return path;
}

export function registerWindowsNativeCleanup({
  root,
  muxCommand,
  psmuxCommand,
  env,
  retryDelayMs = 50,
}: {
  root: string;
  muxCommand: [string, ...string[]];
  psmuxCommand: readonly [string, ...string[]];
  env: NodeJS.ProcessEnv;
  retryDelayMs?: number;
}): void {
  async function run(command: string[], timeoutMs: number) {
    const child = Bun.spawn(command, {
      cwd: root,
      env,
      timeout: timeoutMs,
      stdout: "ignore",
      stderr: "pipe",
      windowsHide: true,
    });
    const [exitCode, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    return { exitCode, stderr: stderr.trim() };
  }

  onTestFinished(
    async () => {
      const failures: unknown[] = [];
      if (existsSync(muxCommand[0])) {
        try {
          const stopped = await run([...muxCommand, "stop", "--force"], MUX_STOP_TIMEOUT_MS);
          if (stopped.exitCode !== 0)
            throw new Error(`pi-mux stop --force exited ${stopped.exitCode}: ${stopped.stderr}`);
        } catch (error) {
          failures.push(error);
          try {
            const killed = await run([...psmuxCommand, "kill-server"], PSMUX_KILL_TIMEOUT_MS);
            const serverAbsent =
              killed.exitCode === 1 && /^psmux: no server running on /m.test(killed.stderr);
            if (killed.exitCode !== 0 && !serverAbsent)
              throw new Error(`psmux kill-server exited ${killed.exitCode}: ${killed.stderr}`);
          } catch (error) {
            failures.push(error);
          }
        }
      }
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: retryDelayMs });
      } catch (error) {
        failures.push(error);
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length > 1) throw new AggregateError(failures, `Cannot clean up ${root}`);
    },
    { timeout: CLEANUP_TIMEOUT_MS },
  );
}
