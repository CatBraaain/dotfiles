import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { cliInvocation, type Config } from "./configuration";
import { canonicalSocketPath, lockPath, tryAcquireLock, withLock, withLockKey } from "./locks";
import { prepareMuxDirectory } from "./mux-endpoint";
import { platform } from "./platform";
import { runScheduledAgent } from "./scheduled-agent-run";
import { runScheduledAgents } from "./scheduled-agents";
import { errorMessage, POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS, UUID } from "./session-model";

export const SCHEDULER_WORKER_COMMAND = "--scheduler-worker";

const WORKER_START_TIMEOUT_MS = 2_000;
const STOP_CHECK_INTERVAL_MS = 100;

type SchedulerControl = {
  resource: string;
  workerAddress: string;
  tokenFile: string;
  logFile: string;
};

export async function ensureScheduler(config: Config): Promise<void> {
  try {
    const control = schedulerControl(config);
    await withLockKey(control.resource, Date.now() + WORKER_START_TIMEOUT_MS, "wait", async () => {
      if (await workerIsPresent(control)) return;
      prepareMuxDirectory(config.socket);
      await spawnScheduler(config, control);
    });
  } catch (error) {
    console.error(`pi-mux: cannot start the scheduler: ${errorMessage(error)}`);
  }
}

export async function stopSchedulerThen<T>(
  config: Config,
  stopServer: () => Promise<T>,
): Promise<T> {
  const control = schedulerControl(config);
  return await withLockKey(control.resource, Date.now() + STARTUP_TIMEOUT_MS, "wait", async () => {
    await withLock(config, async () => {
      rmSync(control.tokenFile, { force: true });
    });
    const deadline = Date.now() + STARTUP_TIMEOUT_MS;
    while (await workerIsPresent(control)) {
      if (Date.now() >= deadline) throw new Error("Timed out waiting for the scheduler to stop");
      await Bun.sleep(POLL_INTERVAL_MS);
    }
    return await stopServer();
  });
}

export async function runSchedulerWorker(config: Config, token: string): Promise<void> {
  if (!UUID.test(token)) throw new Error("Invalid scheduler token");
  const control = schedulerControl(config);
  if (readToken(control) !== token) return;
  if (typeof Bun.cron?.parse !== "function") throw new Error("Bun.cron.parse is unavailable");
  const release = await tryAcquireLock(control.workerAddress);
  if (!release) return;

  const controller = new AbortController();
  function isEnabled(): boolean {
    return !controller.signal.aborted && readToken(control) === token;
  }
  function checkStop(): void {
    try {
      if (!isEnabled()) controller.abort();
    } catch (error) {
      console.error(`pi-mux: cannot read scheduler state: ${errorMessage(error)}`);
      controller.abort();
    }
  }
  const timer = setInterval(checkStop, STOP_CHECK_INTERVAL_MS);
  try {
    if (!isEnabled()) return;
    await runScheduledAgents({
      directory: join(homedir(), ".agents", "scheduled-agents"),
      signal: controller.signal,
      run: (job, signal) => runScheduledAgent(config, job, signal, isEnabled),
      report: (message) => console.error(JSON.stringify({ at: new Date().toISOString(), message })),
    });
  } finally {
    clearInterval(timer);
    await release();
  }
}

function schedulerControl(config: Config): SchedulerControl {
  const management = lockPath(config.socket);
  const directory = dirname(canonicalSocketPath(config.socket));
  const resource = JSON.stringify(["scheduler", management]);
  const key = createHash("sha256").update(resource).digest("hex");
  return {
    resource,
    workerAddress: platform.lockAddress(`scheduler-${key}`),
    tokenFile: join(directory, `scheduler-${key}.token`),
    logFile: join(directory, `scheduler-${key}.log`),
  };
}

function workerIsPresent(control: SchedulerControl): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const connection = createConnection(control.workerAddress);
    connection.once("connect", () => {
      connection.destroy();
      resolve(true);
    });
    connection.once("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ECONNRESET") resolve(true);
      else if (error.code === "ENOENT" || error.code === "ECONNREFUSED") resolve(false);
      else reject(error);
    });
    connection.setTimeout(WORKER_START_TIMEOUT_MS, () => {
      connection.destroy(new Error("Timed out contacting the scheduler"));
    });
  });
}

function readToken(control: SchedulerControl): string | undefined {
  try {
    const stat = lstatSync(control.tokenFile);
    if (!stat.isFile() || !platform.ownedFileEntry(stat))
      throw new Error("Unsafe scheduler token file");
    return readFileSync(control.tokenFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function spawnScheduler(config: Config, control: SchedulerControl): Promise<void> {
  const token = randomUUID();
  rmSync(control.tokenFile, { force: true });
  writeFileSync(control.tokenFile, token, { flag: "wx", mode: 0o600 });
  try {
    const log = openSync(control.logFile, "a", 0o600);
    let exited = false;
    let spawnError: Error | undefined;
    try {
      const [command, ...args] = cliInvocation();
      const child = spawn(command!, [...args, SCHEDULER_WORKER_COMMAND, token], {
        detached: true,
        windowsHide: true,
        cwd: dirname(control.tokenFile),
        env: { ...config.env, PI_TMUX_SOCKET: config.socket, PI_CODING_AGENT_DIR: config.agentDir },
        stdio: ["ignore", "ignore", log],
      });
      child.once("error", (error) => {
        spawnError = error;
      });
      child.once("exit", () => {
        exited = true;
      });
      child.unref();
    } finally {
      closeSync(log);
    }
    const deadline = Date.now() + WORKER_START_TIMEOUT_MS;
    while (Date.now() < deadline && !exited) {
      if (spawnError) throw spawnError;
      if (await workerIsPresent(control)) return;
      await Bun.sleep(POLL_INTERVAL_MS);
    }
    throw new Error(`Worker did not start; see ${control.logFile}`);
  } catch (error) {
    rmSync(control.tokenFile, { force: true });
    throw error;
  }
}
