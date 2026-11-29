import { mock, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import net from "node:net";
import { basename, join } from "node:path";
import { selfRunPath } from "../util";
import { VNC_PID, vncProcFixture } from "./vnc-listener";

const scenario = process.argv[2]!;
const vncProc = vncProcFixture(scenario);
const handoff = scenario.startsWith("handoff-");
const login = scenario.startsWith("handoff-login");
const bin = process.env.XDG_CACHE_HOME!;
process.env.PATH = bin;
process.env.CAMOUFOX_BASE_URL = "ws://127.0.0.1:9378/camoufox";
if (handoff) process.env.CAMOUFOX_HEADLESS = "1";
if (!scenario.endsWith("missing-vnc")) {
  const executable = process.platform === "win32" ? "x11vnc.exe" : "x11vnc";
  fs.writeFileSync(join(bin, executable), "", { mode: 0o755 });
}
const events: unknown[][] = [];
let socketReady = scenario === "existing" || handoff;
let now = 0;
spyOn(Date, "now").mockImplementation(() => now);
const nativeSetTimeout = setTimeout;
globalThis.setTimeout = ((callback: () => void, ms: number) => {
  now += ms;
  events.push(["wait", ms]);
  if (scenario !== "timeout") socketReady = true;
  return nativeSetTimeout(callback, 0);
}) as typeof setTimeout;
const nativeExistsSync = fs.existsSync;
const executable = fs.realpathSync(process.execPath);
mock.module("node:fs", () => ({
  ...fs,
  existsSync: (path: string) =>
    path === "/tmp/.X11-unix/X99" ? socketReady : vncProc.files.has(path) || nativeExistsSync(path),
  readFileSync: (path: string) => {
    const file = vncProc.files.get(path);
    if (file !== undefined) return file;
    switch (path) {
      case "/proc/net/unix":
        return scenario === "abstract" ? "@/tmp/.X11-unix/X99" : "";
      case "/tmp/.X99-lock":
        return " 41000\n";
      case "/proc/41000/comm":
        return scenario === "handoff-other-xserver" ? "Xorg\n" : "Xvfb\n";
      case "/proc/41000/cmdline":
        return "Xvfb\0:99\0";
      case "/proc/41001/cmdline":
        return ["bun", selfRunPath, "__server", "9378"].join("\0");
      case "/proc/41001/stat":
        return "41001 (browse) " + ["S", ...Array(18).fill("0"), "1234"].join(" ");
      case "/proc/41001/environ":
        return scenario === "handoff-endpoint-mismatch"
          ? "CAMOUFOX_BASE_URL=ws://127.0.0.2:9378/camoufox\0"
          : "";
      case "/proc/41002/cmdline":
        return scenario === "handoff-headless"
          ? "camoufox\0-headless\0-juggler-pipe"
          : "camoufox\0-juggler-pipe";
      case "/proc/41002/environ":
        return "DISPLAY=:99\0";
      default:
        throw new Error(`Unexpected file: ${path}`);
    }
  },
  statSync: () => ({ uid: process.geteuid?.() }),
  readdirSync: (path: string) =>
    [...vncProc.fds.keys()].filter((fd) => fd.startsWith(path + "/")).map((fd) => basename(fd)),
  readlinkSync: (path: string) => vncProc.fds.get(path) ?? executable,
}));
mock.module("node:child_process", () => ({
  ...childProcess,
  spawn: (command: string, args: string[], options: childProcess.SpawnOptions) => {
    const name = basename(command);
    const { env = process.env, ...spawnOptions } = options;
    events.push(["spawn", name, args, { ...spawnOptions, waylandDisplay: env.WAYLAND_DISPLAY }]);
    return {
      exitCode: scenario === "handoff-exited" ? 1 : null,
      signalCode: null,
      once() {},
      unref: () => {
        events.push(["unref", name]);
      },
    };
  },
  spawnSync: (command: string, args: string[]) => {
    events.push(["request", command, args]);
    if (command === "pgrep") {
      if (scenario === "handoff-orphan") return { status: 1, stdout: "" };
      return { status: 0, stdout: args.includes("-P") ? "41002" : "41001" };
    }
    if (scenario === "handoff-control-delayed" && now < 200) {
      return { status: 1, stderr: "VNC is not ready" };
    }
    return { status: 0, stdout: `aro=pid:${VNC_PID}` };
  },
}));
spyOn(net, "connect").mockImplementation((() => {
  const socket = new EventEmitter() as EventEmitter & { destroy(): void };
  socket.destroy = () => {
    events.push(["destroy"]);
  };
  const listenerAlreadyExists = [
    "existing",
    "handoff-nonlocal",
    "handoff-nonlocal-ipv6",
    "handoff-other-port",
  ].includes(scenario);
  const listenerStartsOnRequest = [
    "handoff-start",
    "handoff-control-delayed",
    "handoff-login",
  ].includes(scenario);
  const listening = listenerAlreadyExists || (listenerStartsOnRequest && now >= 100);
  queueMicrotask(() => socket.emit(listening ? "connect" : "error"));
  return socket;
}) as never);
const { ensureDisplay, ensureX11vnc } = await import("../display");
let error: string | undefined;
try {
  if (login) {
    const camoufox = await import("../camoufox");
    const server = await import("../server");
    mock.module("../server", () => ({ ...server, ensureCamoufoxServer: async () => {} }));
    mock.module("../camoufox", () => ({
      ...camoufox,
      syncPlaywrightCliConfig: () => {},
      runPlaywrightCli: async (_session: string, args: string[]) => {
        events.push(["playwright", args]);
        return '### Result\n{"cookies":[{"name":"auth_token","value":"fixture"}]}\n';
      },
    }));
    const { loginTwitter } = await import("../twitter-auth");
    await loginTwitter();
  } else if (handoff) {
    const { showCamoufoxDisplay } = await import("../server");
    await showCamoufoxDisplay();
  } else {
    await ensureDisplay();
    await ensureX11vnc();
  }
} catch (failure) {
  error = String(failure);
}
console.log(JSON.stringify({ events, now, error }));
