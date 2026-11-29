import { $ } from "bun";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import net from "node:net";
import { endianness } from "node:os";
import { dirname, join } from "node:path";
import { stateDir } from "./config";
import { delay } from "./util";

export const DISPLAY_NUMBER = 99;
const VNC_PORT = 5900;
const VNC_START_TIMEOUT_MS = 5_000;
const VNC_START_POLL_MS = 100;
const VNC_REQUEST_TIMEOUT_MS = 2_000;
const LINUX_TCP_LISTEN_STATE = "0A";
const XVFB_SCREEN = "1920x1080x24";

export function resolveHeadless(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform === "win32" || env.CAMOUFOX_HEADLESS === "1";
}

// Readiness probe for the display: Xvfb creates this unix socket on startup.
function displaySocketPath(displayNumber: number = DISPLAY_NUMBER): string {
  return `/tmp/.X11-unix/X${displayNumber}`;
}

function xvfbArgs(displayNumber: number = DISPLAY_NUMBER, screen: string = XVFB_SCREEN): string[] {
  return [`:${displayNumber}`, "-screen", "0", screen];
}

function x11vncArgs(displayNumber: number = DISPLAY_NUMBER, port: number = VNC_PORT): string[] {
  return [
    "-display",
    `:${displayNumber}`,
    "-localhost",
    "-rfbport",
    String(port),
    "-forever",
    "-nopw",
    "-deny_all",
  ];
}

export async function showVnc(hasHeadedBrowser: () => boolean): Promise<void> {
  if (process.platform === "linux") {
    let pid: string;
    if (await portIsOpen(VNC_PORT)) {
      pid = queryVncPid();
    } else {
      if (!xvfbIsUp() || !hasHeadedBrowser()) {
        throw new Error("No local headed Camoufox browser on the virtual display");
      }
      pid = await startVncForHandoff();
    }
    if (!hasLocalVncListeners(pid)) {
      throw new Error(`x11vnc is not listening on localhost:${VNC_PORT} only`);
    }
  }
  sendVncRequest("nodeny");
}

export function hideVnc(): void {
  sendVncRequest("deny");
  sendVncRequest("disconnect:all");
}

function queryVncPid(): string {
  const response = runX11vnc(["-Q", "pid"]).trim();
  const pid = /^aro=pid:([1-9]\d*)$/.exec(response)?.[1];
  if (!pid) throw new Error("Cannot identify the x11vnc process");
  return pid;
}

function hasLocalVncListeners(pid: string): boolean {
  const proc = `/proc/${pid}`;
  if (readFileSync(`${proc}/comm`, "utf8").trim() !== "x11vnc") return false;
  const inodes = linuxSocketInodes(`${proc}/fd`);
  const portHex = VNC_PORT.toString(16).toUpperCase();
  const littleEndian = endianness() === "LE";
  const loopback4 = littleEndian ? "0100007F" : "7F000001";
  const loopback6 = littleEndian
    ? "00000000000000000000000001000000"
    : "00000000000000000000000000000001";
  const expected4 = `${loopback4}:${portHex}`;
  const expected6 = `${loopback6}:${portHex}`;
  const listeners4 = readLinuxListeners(`${proc}/net/tcp`, inodes);
  const listeners6 = readLinuxListeners(`${proc}/net/tcp6`, inodes, { allowMissing: true });
  return (
    listeners4.length > 0 &&
    listeners4.every((address) => address === expected4) &&
    listeners6.every((address) => address === expected6)
  );
}

function linuxSocketInodes(fdDir: string): Set<string> {
  const inodes = new Set<string>();
  for (const fd of readdirSync(fdDir)) {
    try {
      const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(fdDir, fd)))?.[1];
      if (inode) inodes.add(inode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return inodes;
}

function readLinuxListeners(
  table: string,
  inodes: Set<string>,
  options: { allowMissing?: boolean } = {},
): string[] {
  let contents: string;
  try {
    contents = readFileSync(table, "utf8");
  } catch (error) {
    if (options.allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return contents
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      const localAddress = fields[1];
      const state = fields[3];
      const inode = fields[9];
      return localAddress && state === LINUX_TCP_LISTEN_STATE && inode && inodes.has(inode)
        ? [localAddress]
        : [];
    });
}

function sendVncRequest(request: string): void {
  const sync = process.platform === "linux" ? ["-sync"] : [];
  runX11vnc([...sync, "-R", request]);
}

function x11vncEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.WAYLAND_DISPLAY;
  return env;
}

function runX11vnc(args: string[]): string {
  const result = spawnSync("x11vnc", ["-display", `:${DISPLAY_NUMBER}`, ...args], {
    env: x11vncEnv(),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(process.platform === "linux" ? { timeout: VNC_REQUEST_TIMEOUT_MS } : {}),
  });
  if (result.status === 0) return result.stdout;
  throw new Error(
    result.error?.message || result.stderr?.trim() || `exit status ${result.status ?? "unknown"}`,
  );
}

async function startVncForHandoff(): Promise<string> {
  const executable = Bun.which("x11vnc", { PATH: process.env.PATH });
  if (!executable) throw new Error("x11vnc not on PATH");
  const child = spawnX11vnc(executable);
  let launchError: Error | undefined;
  let controlError: unknown;
  child.once("error", (error) => {
    launchError = error;
  });
  const deadline = Date.now() + VNC_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await portIsOpen(VNC_PORT)) {
      try {
        return queryVncPid();
      } catch (error) {
        controlError = error;
      }
    }
    if (launchError) throw launchError;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error("x11vnc exited before it could start; see x11vnc.log");
    }
    await delay(VNC_START_POLL_MS);
  }
  if (controlError) throw controlError;
  throw new Error("x11vnc did not start listening; see x11vnc.log");
}

function spawnX11vnc(executable: string): ChildProcess {
  return spawnDetachedLog(executable, x11vncArgs(), join(stateDir(), "x11vnc.log"), x11vncEnv());
}

function spawnDetachedLog(
  command: string,
  args: readonly string[],
  logPath: string,
  env?: NodeJS.ProcessEnv,
): ChildProcess {
  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, "a");
  try {
    const child = spawn(command, args, { env, detached: true, stdio: ["ignore", logFd, logFd] });
    child.unref();
    return child;
  } finally {
    closeSync(logFd);
  }
}

function portIsOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

// Xvfb readiness: the socket may be a filesystem socket or — when
// /tmp/.X11-unix is owned by another non-root user (e.g. WSLg) and X refuses
// to create a socket there — a Linux abstract socket that never appears on
// the filesystem. Probe both so the wait does not time out on such hosts.
function displayIsUp(socketPath: string): boolean {
  if (existsSync(socketPath)) return true;
  if (process.platform === "linux") {
    try {
      return readFileSync("/proc/net/unix", "utf8").includes(`@${socketPath}`);
    } catch {
      return false;
    }
  }
  return false;
}

function xvfbIsUp(): boolean {
  if (!displayIsUp(displaySocketPath())) return false;
  try {
    const pid = readFileSync(`/tmp/.X${DISPLAY_NUMBER}-lock`, "utf8").trim();
    if (!/^[1-9]\d*$/.test(pid)) return false;
    if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() !== "Xvfb") return false;
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(`:${DISPLAY_NUMBER}`);
  } catch {
    return false;
  }
}

// Headed 起動では Xvfb がソケットを作るまで待ってから Firefox を出す。
export async function ensureDisplay(): Promise<void> {
  const socketPath = displaySocketPath();
  if (displayIsUp(socketPath)) return;
  console.log("[camoufox-server] starting Xvfb on :99");
  spawnDetachedLog("Xvfb", xvfbArgs(), join(stateDir(), "xvfb.log"));
  const deadline = Date.now() + 10_000;
  while (!displayIsUp(socketPath)) {
    if (Date.now() > deadline) {
      throw new Error(`Xvfb socket ${socketPath} did not appear within 10s`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function ensureX11vnc(): Promise<void> {
  const { exitCode } = await $`which x11vnc`.quiet().nothrow();
  if (exitCode !== 0) {
    console.error(
      "[camoufox-server] x11vnc not on PATH: human handoff disabled (bootstrap: apt x11vnc)",
    );
    return;
  }
  if (await portIsOpen(VNC_PORT)) return; // already serving; another instance would just die on the port
  console.log("[camoufox-server] starting x11vnc (connection denied until -R nodeny)");
  spawnX11vnc("x11vnc");
}
