#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const UPDATE_TASK_ARG = "update";
const UPDATE_LOCK_PIPE = "\\\\.\\pipe\\pi-update";
const PI_UPDATE_ARGS = ["update", "--all"];
const SELF_RUN_ARGV: readonly [string, ...string[]] = Bun.isStandaloneExecutable
  ? [process.execPath]
  : [process.execPath, import.meta.path];

const requestedArgs = process.argv.slice(2);
const requestedTask = requestedArgs[0];

if (requestedTask === UPDATE_TASK_ARG) {
  await updatePiUnderLock();
  process.exit(0);
}

if (requestedTask === "stop") {
  if (requestedArgs.length !== 1) exitWithUsage();
  process.exit(await stopBrowseServers());
}

if ((requestedTask !== undefined && requestedTask !== "start") || requestedArgs.length > 1) {
  exitWithUsage();
}

await Promise.allSettled([updatePi(), startBrowseServers()]);
process.exit(0);

async function updatePi() {
  if (process.platform === "win32") {
    if (Bun.which("pi.exe")) {
      startDetached(SELF_RUN_ARGV[0], [...SELF_RUN_ARGV.slice(1), UPDATE_TASK_ARG]);
    }
    return;
  }

  const pi = Bun.which("pi");
  if (!pi) return;
  const withLock = withLockCliPath();
  if (!(await Bun.file(withLock).exists())) return;
  const lockName = `${process.env.TMPDIR || "/tmp"}/pi-update.lock`;
  startDetached(withLock, ["-n", lockName, pi, ...PI_UPDATE_ARGS]);
}

async function updatePiUnderLock() {
  if (process.platform !== "win32") return;
  const pi = Bun.which("pi.exe");
  if (!pi) return;

  const lock = createServer((socket) => socket.destroy());
  const isAcquired = await new Promise<boolean>((resolve) => {
    lock.once("error", () => resolve(false));
    lock.listen(UPDATE_LOCK_PIPE, () => resolve(true));
  });
  if (!isAcquired) return;

  const updateProcess = Bun.spawn([pi, ...PI_UPDATE_ARGS], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  await updateProcess.exited;
}

function withLockCliPath(): string {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return join(homedir(), ".agents", "cli", `with-lock${suffix}`);
}

function browseCliPath(): string {
  const suffix = process.platform === "win32" ? ".exe" : "";
  return join(homedir(), ".agents", "cli", `browse${suffix}`);
}

async function stopBrowseServers(): Promise<number> {
  const cli = browseCliPath();
  if (!(await Bun.file(cli).exists())) return 0;

  const child = Bun.spawn([cli, "server", "stop"], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  return await child.exited;
}

function exitWithUsage(): never {
  console.error("usage: pi-servers [start | stop]");
  process.exit(1);
}

async function startBrowseServers() {
  const cli = browseCliPath();
  if (!(await Bun.file(cli).exists())) return;

  const cacheDir = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  const logDir = join(cacheDir, "pi", "web-search");
  await mkdir(logDir, { recursive: true });
  let log: number | "ignore" = "ignore";
  try {
    log = openSync(join(logDir, "camoufox-server.log"), "a");
  } catch {}
  startDetached(cli, ["server", "start"], log);
  if (log !== "ignore") closeSync(log);
}

function startDetached(command: string, args: string[], output: number | "ignore" = "ignore") {
  const child = spawn(command, args, {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", output, output],
  });
  child.on("error", () => {});
  child.unref();
}
