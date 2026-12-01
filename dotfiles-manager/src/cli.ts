// Internal command entry point for the dotfiles manager.
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ApplyHookLog, writeOutcome, writeTimedRow } from "./apply-log.ts";
import { resolveWsl, type WslConnection } from "./wsl.ts";

const usage = "usage: bun dotfiles-manager <apply [--ask | --dry-run] [--yes] | diff | managed>";
const applyFlags = ["--ask", "--dry-run", "--yes"];
const commandStartEnv = "DOTFILES_MANAGER_COMMAND_STARTED_AT";

export async function main(
  args: readonly string[],
  root = resolve(import.meta.dir, "../.."),
  homeRoot = homedir(),
): Promise<number> {
  const flags = args.filter((argument) => applyFlags.includes(argument));
  const [command, ...extraArgs] = args.filter((argument) => !applyFlags.includes(argument));
  const isKnownCommand = command === "apply" || command === "diff" || command === "managed";
  const hasMisplacedFlags = flags.length > 0 && command !== "apply";
  const shouldAsk = flags.includes("--ask");
  const isDryRun = flags.includes("--dry-run");
  const hasConflictingFlags = shouldAsk && isDryRun;
  if (!isKnownCommand || extraArgs.length > 0 || hasMisplacedFlags || hasConflictingFlags) {
    throw new Error(usage);
  }

  const started = commandStartTime();
  let confirmationWaitMs = 0;
  if (import.meta.main) {
    try {
      if (await installDependenciesIfNeeded()) {
        return await Bun.spawn([process.execPath, import.meta.path, ...args], {
          env: {
            ...process.env,
            [commandStartEnv]: `${process.pid}:${performance.timeOrigin + started}`,
          },
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        }).exited;
      }
    } catch (error) {
      logCommandOutcome(false);
      throw error;
    }
  }
  const [{ confirmApplyStdin, main: apply }, { main: diff }] = await Promise.all([
    import("./apply.ts"),
    import("./diff.ts"),
  ]);

  const stage = isDryRun ? "diff" : command;
  const distRoot = join(root, "dist");
  const hookLog = command === "apply" ? new ApplyHookLog(distRoot) : undefined;

  // Resolved once here and shared with build, externals and the GitAlias hook
  // (spec: §Windows の WSL 接続); Linux/macOS resolve no connection.
  const connection = await resolveWsl(root);
  try {
    const generatedLinks = await logBuild(root, homeRoot, connection, hookLog);

    const code = await logStage(
      stage,
      () => {
        if (stage === "apply") {
          const applyArgs = shouldAsk ? [distRoot, homeRoot] : [distRoot, homeRoot, "--yes"];
          return apply(applyArgs, confirmApply, hookLog, generatedLinks);
        }
        return diff(
          stage === "managed" ? ["--managed", distRoot, homeRoot] : [distRoot, homeRoot],
          generatedLinks,
        );
      },
      elapsedWithoutConfirmation,
    );
    logCommandOutcome(code === 0);
    return code;
  } catch (error) {
    logCommandOutcome(false);
    throw error;
  }

  function logCommandOutcome(succeeded: boolean): void {
    const seconds = elapsedWithoutConfirmation(started);
    if (command === "apply") {
      console.log();
      writeOutcome(succeeded ? "Done" : "Failed", succeeded, seconds);
    } else {
      logElapsed(`command ${command}`, succeeded ? "success" : "failure", seconds);
    }
  }

  async function confirmApply(): Promise<boolean> {
    const waitStarted = performance.now();
    try {
      return await confirmApplyStdin();
    } finally {
      confirmationWaitMs = performance.now() - waitStarted;
      if (!process.stdin.isTTY || !process.stdout.isTTY) console.log();
    }
  }

  function elapsedWithoutConfirmation(started: number): string {
    return elapsedSeconds(started, confirmationWaitMs);
  }
}

function commandStartTime(): number {
  const now = performance.now();
  if (!import.meta.main) return now;

  const relaunchTiming = process.env[commandStartEnv];
  delete process.env[commandStartEnv];
  if (!relaunchTiming) return now;

  const [parentPid, startedAt] = relaunchTiming.split(":");
  const previousStart = Number(startedAt);
  if (Number(parentPid) !== process.ppid || !Number.isFinite(previousStart) || previousStart <= 0) {
    return now;
  }
  return Math.min(now, previousStart - performance.timeOrigin);
}

async function installDependenciesIfNeeded(): Promise<boolean> {
  const managerRoot = resolve(import.meta.dir, "..");
  const nodeModules = join(managerRoot, "node_modules");
  const stampPath = join(nodeModules, ".bun-install-stamp");
  const [manifest, lockfile] = await Promise.all([
    readFile(join(managerRoot, "package.json")),
    readFile(join(managerRoot, "bun.lock")),
  ]);
  const fingerprint = createHash("sha256")
    .update(manifest)
    .update("\0")
    .update(lockfile)
    .digest("hex");

  const modulesStat = lstatSync(nodeModules, { throwIfNoEntry: false });
  if (modulesStat?.isDirectory()) {
    if ((await readInstallStamp(stampPath)) === fingerprint) return false;
    await rm(stampPath, { force: true });
  } else if (modulesStat && !modulesStat.isSymbolicLink()) {
    throw new Error(`Expected a dependency directory: ${nodeModules}`);
  }

  await rm(nodeModules, { recursive: true, force: true });
  const installer = Bun.spawn([process.execPath, "install", "--frozen-lockfile", "--silent"], {
    cwd: managerRoot,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "inherit",
  });
  const exitCode = await installer.exited;
  if (exitCode !== 0) {
    throw new Error(`bun install --frozen-lockfile failed in ${managerRoot} (exit ${exitCode})`);
  }
  await writeFile(stampPath, fingerprint);
  return true;
}

async function readInstallStamp(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function logBuild(
  root: string,
  homeRoot: string,
  wsl: WslConnection | undefined,
  hookLog?: ApplyHookLog,
): Promise<ReadonlySet<string>> {
  const { main: build } = await import("./build.ts");
  const started = performance.now();
  console.log(hookLog ? "Build\n  Steps" : "[build] Started");
  try {
    const generatedLinks = await build(root, undefined, homeRoot, {
      hookLog,
      gitTraceNotices: hookLog ? "hide" : "show",
      onHookEvent: hookLog
        ? undefined
        : (path, status, seconds) => {
            if (status === "start") {
              console.log(`  [${path}] Started`);
              return;
            }
            const outcome = status === "success" ? "✓ Complete" : "✗ Failed";
            console.log(`  [${path}] ${outcome} (${seconds.toFixed(2)}s)`);
          },
      onPhase: (phase, seconds) => {
        if (hookLog) writeTimedRow(phase, seconds.toFixed(2));
        else console.log(`  [build] ${phase} (${seconds.toFixed(2)}s)`);
      },
      connection: wsl,
    });
    report(true);
    return generatedLinks;
  } catch (error) {
    report(false);
    throw error;
  }

  function report(succeeded: boolean): void {
    const seconds = elapsedSeconds(started);
    if (hookLog) writeOutcome(succeeded ? "Build complete" : "Build failed", succeeded, seconds);
    else console.log(`[build] ${succeeded ? "Complete" : "Failed"} (${seconds}s)`);
  }
}

async function logStage(
  name: string,
  action: () => Promise<number>,
  elapsedSince: (started: number) => string,
): Promise<number> {
  const started = performance.now();
  console.log(name === "apply" ? "\nApply" : `stage ${name} start`);
  try {
    const code = await action();
    logStageOutcome(name, code === 0 ? "success" : "failure", elapsedSince(started));
    return code;
  } catch (error) {
    logStageOutcome(name, "failure", elapsedSince(started));
    throw error;
  }
}

function logStageOutcome(name: string, status: "success" | "failure", seconds: string): void {
  if (name === "apply") {
    writeOutcome(
      status === "success" ? "Apply complete" : "Apply failed",
      status === "success",
      seconds,
    );
    return;
  }
  logElapsed(`stage ${name}`, status, seconds);
}

function logElapsed(label: string, status: "success" | "failure", seconds: string): void {
  console.log(`${label} ${status} (${seconds}s)`);
}

function elapsedSeconds(started: number, excludedMs = 0): string {
  return ((performance.now() - started - excludedMs) / 1000).toFixed(2);
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
