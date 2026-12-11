import { mock, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import { endianness, homedir } from "node:os";
import { LOCK_CONFLICT_EXIT_CODE } from "../config";
import * as display from "../display";
import * as linuxProcess from "../linux-process";
import { basename, delimiter, join } from "node:path";
import * as util from "../util";
import { writeCamoufoxBrowserFixture } from "./camoufox-fetch";
import { writeNpmPlaywrightFixture } from "./npm-playwright";

const lockedFetchScenario = process.env.BROWSE_FIXTURE_LOCKED_FETCH;
const scenario = lockedFetchScenario ?? process.argv[2]!;
const isFetchScenario = scenario.startsWith("fetch-");
const hasFetchLock = scenario.startsWith("fetch-lock-");
const nativeSpawnSync = childProcess.spawnSync;
const withLockPath = join(homedir(), ".agents", "cli", "with-lock");
const isNativeWindows = process.platform === "win32";
const isInternal = scenario.startsWith("internal") || scenario.startsWith("windows-internal");
const isServerGroup = scenario.startsWith("group-");
if (
  scenario.startsWith("windows-") ||
  scenario === "openserp-windows-missing" ||
  scenario === "group-windows-stop"
) {
  Object.defineProperty(process, "platform", { value: "win32" });
}
const events: unknown[][] = [];
const signals: { deadline: number; controller: AbortController }[] = [];
const port = "9378";
let now = 0;
let probes = 0;
let httpProbes = 0;
let openedTarget = false;
const liveTargets = [
  "start-port-in-use",
  "restart",
  "term-exit",
  "stop-hung",
  "stop-reused",
  "stop-raced",
  "stop-other-executable",
  "recover-cooldown",
  "group-stop",
  "group-stop-hung-camoufox",
  "group-stop-foreign",
  "group-stop-no-openserp",
  "group-restart",
  "group-restart-hung-camoufox",
  "group-windows-stop",
].includes(scenario);
const alive = new Set(liveTargets ? [41001] : []);
if (scenario === "stop-duplicate" || scenario === "start-duplicate") {
  alive.add(41001);
  alive.add(41002);
}

// Helper processes (spec: server 群) visible through the /proc fixture.
const XVFB_PID = 41004;
const OPENSERP_PID = 41005;
const X11VNC_PID = 41006;
const OPEN_SERP_PORT = "7000";
const littleEndian = endianness() === "LE";
const loopback4 = littleEndian ? "0100007F" : "7F000001";
const loopback6 = littleEndian
  ? "00000000000000000000000001000000"
  : "00000000000000000000000000000001";
const helperScenarios = [
  "group-stop",
  "group-stop-hung-camoufox",
  "group-stop-foreign",
  "group-stop-no-openserp",
  "group-restart",
  "group-restart-hung-camoufox",
  "group-windows-stop",
];
const foreign = scenario === "group-stop-foreign";
const helpers = new Map<number, { comm: string; args: string[]; fds: Map<string, string> }>();
if (helperScenarios.includes(scenario)) {
  helpers.set(XVFB_PID, {
    comm: "Xvfb",
    args: ["Xvfb", foreign ? ":100" : ":99", "-screen", "0", "1920x1080x24"],
    fds: new Map(),
  });
  helpers.set(OPENSERP_PID, {
    comm: "openserp",
    args: ["openserp", "serve", "-a", "127.0.0.1", "-p", OPEN_SERP_PORT],
    fds: new Map([[`/proc/${OPENSERP_PID}/fd/3`, "socket:[201]"]]),
  });
  helpers.set(X11VNC_PID, {
    comm: "x11vnc",
    args: ["x11vnc", "-display", ":99", "-localhost", "-rfbport", "5900"],
    fds: new Map([
      [`/proc/${X11VNC_PID}/fd/3`, "socket:[301]"],
      [`/proc/${X11VNC_PID}/fd/4`, "socket:[302]"],
    ]),
  });
  alive.add(XVFB_PID);
  alive.add(OPENSERP_PID);
  alive.add(X11VNC_PID);
}
const openserpPortHex = foreign ? "1B59" : Number(OPEN_SERP_PORT).toString(16).toUpperCase();
const vncPortHex = foreign ? "170D" : "170C";
const tcpTable =
  `header\n 0: ${loopback4}:${openserpPortHex} 00000000:0000 0A 0:0 0:0 0 100 0 201\n` +
  ` 1: ${loopback4}:${vncPortHex} 00000000:0000 0A 0:0 0:0 0 100 0 301\n`;
const tcp6Table = `header\n 0: ${loopback6}:${vncPortHex} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 100 0 302\n`;
const nativeRead = fs.readFileSync;
const nativeReadlink = fs.readlinkSync;
const nativeReadDir = fs.readdirSync;
const nativeStat = fs.statSync;
const nativeExistsSync = fs.existsSync;
const nativeSetTimeout = setTimeout;
if (scenario === "websocket-timeout") {
  globalThis.setTimeout = ((callback: () => void, ms: number) => {
    events.push(["timer", ms]);
    now += ms;
    return nativeSetTimeout(callback, 0);
  }) as typeof setTimeout;
}
const nativeWhich = Bun.which.bind(Bun);
const nativeRequire = nodeModule.createRequire(import.meta.url);
let playwrightShim: string | undefined;
if (isInternal && process.platform === "win32") {
  const prefix = join(process.cwd(), "npm prefix");
  playwrightShim = writeNpmPlaywrightFixture(
    prefix,
    "",
    `
    module.exports.firefox = {
      launchServer: (options) => globalThis.fixtureLaunchServer(options),
    };
  `,
  ).shim;
  if (isNativeWindows) process.env.PATH = prefix + delimiter + process.env.PATH;
}
const simulatedShims = new Map<string, string>();
if (!isNativeWindows && process.platform === "win32") {
  const bunxExe = join(process.cwd(), "bin", "bunx.exe");
  if (fs.existsSync(bunxExe)) simulatedShims.set("bunx.exe", bunxExe);
  if (playwrightShim) simulatedShims.set("playwright-cli.cmd", playwrightShim);
}
const openserpMissing = ["group-stop-no-openserp", "group-start-no-openserp"].includes(scenario);
spyOn(Bun, "which").mockImplementation((command, options) => {
  if (isInternal) events.push(["which", command]);
  const simulatedShim = simulatedShims.get(command);
  if (simulatedShim) return simulatedShim;
  if (isInternal && command === "playwright-cli") return process.execPath;
  if (isInternal && !isNativeWindows) return null;
  if (command === "openserp") return openserpMissing ? null : "/fixture/openserp";
  return nativeWhich(command, options);
});

spyOn(Date, "now").mockImplementation(() => now);
spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
  events.push(["timeout", ms]);
  const controller = new AbortController();
  signals.push({ controller, deadline: now + ms });
  return controller.signal;
});
spyOn(process, "kill").mockImplementation((pid, signal) => {
  events.push(["kill", pid, signal, now]);
  if (!alive.has(pid)) throw Object.assign(new Error("gone"), { code: "ESRCH" });
  const hungCamoufox =
    pid === 41001 && (scenario === "stop-hung" || scenario.includes("hung-camoufox"));
  const exitsOnTerm =
    helpers.has(pid) || (pid === 41001 && (scenario === "term-exit" || isServerGroup));
  if (!hungCamoufox && (signal === "SIGKILL" || (signal === "SIGTERM" && exitsOnTerm))) {
    alive.delete(pid);
  }
  return true;
});
if (lockedFetchScenario === undefined) {
  spyOn(process, "exit").mockImplementation(((code: number) => {
    events.push(["exit", code]);
  }) as never);
} else {
  process.on("exit", () => console.log(JSON.stringify(events)));
}

mock.module("../windows-process", () => ({
  findWindowsServerProcesses: () => {
    if (scenario.startsWith("windows-stop-")) return [{ pid: 41001, identity: "fixture" }];
    if (scenario === "windows-recover-cooldown") {
      return [{ pid: 41001, identity: "fixture", startedAtMs: now }];
    }
    return [...alive]
      .filter((pid) => !helpers.has(pid))
      .map((pid) => ({ pid, identity: "fixture" }));
  },
  findWindowsPortListeners: (imageName: string, port: string) => {
    events.push(["find-windows-port-listeners", imageName, port]);
    return scenario === "group-windows-stop" ? [{ pid: OPENSERP_PID, identity: "fixture" }] : [];
  },
  stopWindowsProcess: (pid: number) => {
    if (scenario === "windows-stop-failed") {
      throw new Error("Cannot terminate the Windows Camoufox server");
    }
    if (scenario === "windows-stop-timeout") {
      throw new Error("Could not confirm the Windows Camoufox server exited");
    }
    if (scenario !== "group-windows-stop") {
      throw new Error("Unexpected Windows process stop in this fixture");
    }
    events.push(["stop-windows-process", pid]);
  },
}));
mock.module("../linux-process", () => ({
  ...linuxProcess,
  openLinuxProcess: (pid: number): ReturnType<typeof linuxProcess.openLinuxProcess> => {
    openedTarget = true;
    return {
      send(signal) {
        process.kill(pid, signal);
      },
      hasExited() {
        if (scenario === "stop-reused" && now >= 100 && pid === 41001) return true;
        return !alive.has(pid);
      },
      close() {},
    };
  },
}));
mock.module("../util", () => ({
  ...util,
  delay: async (ms: number) => {
    events.push(["delay", ms]);
    now += ms;
    for (const { deadline, controller } of signals) if (now >= deadline) controller.abort();
  },
}));
mock.module("node:fs", () => ({
  ...fs,
  existsSync: (path: fs.PathLike) =>
    path === withLockPath && !isFetchScenario
      ? scenario !== "recover-no-lock"
      : nativeExistsSync(path),
  statSync: (path: string, options?: fs.StatOptions) =>
    path.startsWith("/proc/") ? { uid: process.geteuid?.() } : nativeStat(path, options),
  readdirSync: (path: string, options?: unknown) => {
    if (path === "/proc") return ["self", String(process.pid), ...alive, "41003"];
    const helper = helpers.get(Number(path.split("/")[2]));
    if (path.endsWith("/fd") && helper) {
      return [...helper.fds.keys()].map((fd) => basename(fd));
    }
    if (path.startsWith("/proc/")) return [];
    return nativeReadDir(path, options as never);
  },
  readlinkSync: (path: string) => {
    if (!path.startsWith("/proc/")) return nativeReadlink(path);
    for (const helper of helpers.values()) {
      const target = helper.fds.get(path);
      if (target !== undefined) return target;
    }
    if (helpers.has(Number(path.split("/")[2]))) {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    }
    return scenario === "stop-other-executable"
      ? "/usr/bin/tail"
      : fs.realpathSync(process.execPath);
  },
  readFileSync: (path: fs.PathOrFileDescriptor, options?: unknown) => {
    const pathText = String(path);
    if (pathText === "/proc/net/tcp") return tcpTable;
    if (pathText === "/proc/net/tcp6") return tcp6Table;
    if (pathText.startsWith("/proc/")) {
      const [, , pidText, ...rest] = pathText.split("/");
      const pid = Number(pidText);
      if (pid !== 41003 && !alive.has(pid)) {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      const helper = helpers.get(pid);
      if (rest.join("/") === "comm" && helper) return helper.comm + "\n";
      if (rest.join("/") === "cmdline" && helper) return helper.args.join("\0") + "\0";
      if (rest.join("/") === "net/tcp") return tcpTable;
      if (rest.join("/") === "net/tcp6") return tcp6Table;
      const reused =
        (scenario === "stop-reused" && now >= 100) || (scenario === "stop-raced" && openedTarget);
      if (rest.join("/") === "stat") {
        const fields = ["S", ...Array(18).fill("0"), reused ? "1235" : "1234"];
        return pid + " (browse) " + fields.join(" ");
      }
      return (
        ["bun", util.selfRunPath, pid === 41003 ? "search" : "__server", port].join("\0") + "\0"
      );
    }
    return nativeRead(path, options as never);
  },
}));
mock.module("node:child_process", () => ({
  ...childProcess,
  spawn: (command: string, args: string[], options: unknown) => {
    events.push(["spawn", command, args, options, now]);
    if (args.at(-1)?.startsWith("official/")) return camoufoxFetchChild();
    alive.add(42000);
    return {
      pid: 42000,
      exitCode: null,
      on: (event: string, listener: (...args: unknown[]) => void) => {
        if (event === "message" && scenario !== "restart-no-ready") listener("camoufox-ready");
        if (
          event === "error" &&
          (scenario === "openserp-missing" || scenario === "openserp-missing-but-ready")
        ) {
          queueMicrotask(() => listener(new Error("spawn openserp ENOENT")));
        }
        if (event === "exit" && scenario === "openserp-windows-missing") {
          queueMicrotask(() => listener(1, null));
        }
        if (event === "exit" && scenario === "openserp-signalled") {
          queueMicrotask(() => listener(null, "SIGTERM"));
        }
      },
      unref: () => {
        events.push(["unref"]);
      },
    };
  },
  spawnSync: (command: string, args: string[], options?: childProcess.SpawnSyncOptions) => {
    events.push(["spawnSync", command, args]);
    if (command === withLockPath && (hasFetchLock || lockedFetchScenario !== undefined)) {
      events.push(["fetch-lock-cache", options?.env?.XDG_CACHE_HOME]);
      if (lockedFetchScenario !== undefined || scenario === "fetch-lock-busy") {
        return { status: LOCK_CONFLICT_EXIT_CODE };
      }
      if (scenario === "fetch-lock-enoent") {
        return { error: Object.assign(new Error("spawn with-lock ENOENT"), { code: "ENOENT" }) };
      }
      if (scenario === "fetch-lock-error") return { status: 2 };
      const cmdIndex = args.indexOf(process.execPath);
      const result = nativeSpawnSync(
        command,
        [
          ...args.slice(0, cmdIndex + 1),
          "--preload",
          import.meta.path,
          ...args.slice(cmdIndex + 1),
        ],
        {
          env: { ...options?.env, BROWSE_FIXTURE_LOCKED_FETCH: scenario },
          encoding: "utf8",
        },
      );
      if (result.error !== undefined) throw result.error;
      events.push(...JSON.parse(result.stdout.trim()));
      return result;
    }
    if (command === withLockPath && scenario === "recover-lost") return { status: 192 };
    if (command === withLockPath && scenario === "recover-failed") return { status: 1 };
    if (command === withLockPath && scenario === "recover-lock-enoent") {
      return { error: Object.assign(new Error("spawn with-lock ENOENT"), { code: "ENOENT" }) };
    }
    if (command === "pgrep" && scenario === "stop-pgrep-error") {
      return { status: 2, stderr: "invalid pattern" };
    }
    if (command === "pgrep") {
      return { status: 0, stdout: [...alive, 41003, process.pid].join("\n") };
    }
    if (command === "ps" && scenario === "recover-cooldown") return { status: 0, stdout: "1\n" };
    return { status: 0, stdout: "" };
  },
}));

class FixtureWebSocket extends EventTarget {
  constructor(_url: string) {
    super();
    probes++;
    events.push(["probe", now]);
    const healthy = scenario === "ready" || isInternal || (scenario !== "timeout" && probes >= 3);
    if (scenario === "websocket-timeout") return;
    queueMicrotask(() => this.dispatchEvent(new Event(healthy ? "open" : "error")));
  }
  close() {
    events.push(["socket-close"]);
  }
}
globalThis.WebSocket = FixtureWebSocket as unknown as typeof WebSocket;

mock.module("../display", () => ({
  ...display,
  ensureDisplay: async () => {
    events.push(["display"]);
  },
  ensureX11vnc: async () => {
    events.push(["vnc"]);
  },
}));
async function fixtureLaunchServer(options: unknown) {
  events.push(["launchServer", options]);
  if (scenario === "internal-collision") throw new Error("EADDRINUSE");
  return {
    close: async () => {
      events.push(["closeServer"]);
    },
  };
}
Object.assign(globalThis, { fixtureLaunchServer, fixtureEvents: events });

function fixtureBrowserInstallDir(): string {
  return process.platform === "win32"
    ? join(process.env.LOCALAPPDATA!, "camoufox", "camoufox", "Cache")
    : join(process.env.XDG_CACHE_HOME!, "camoufox");
}

function camoufoxFetchChild() {
  const installsBrowser = [
    "fetch-missing",
    "windows-fetch-missing",
    "fetch-empty-cache",
    "fetch-flagged-cache",
    "fetch-lock-flagged-cache",
    "fetch-lock-enoent",
    "fetch-lock-error",
    "fetch-lock-symlink-missing-parent",
  ].includes(scenario);
  const child = Object.assign(new EventEmitter(), {
    pid: 42001,
    kill: (signal: NodeJS.Signals) => {
      events.push(["fetch-child-signal", signal]);
      setImmediate(() => {
        events.push(["fetch-child-exit", signal]);
        child.emit("exit", null, signal);
        child.emit("close", null, signal);
      });
      return true;
    },
  });
  queueMicrotask(() => {
    if (scenario === "fetch-sigterm" || scenario === "fetch-sigint") {
      const signal = scenario === "fetch-sigterm" ? "SIGTERM" : "SIGINT";
      process.emit(signal, signal);
      return;
    }
    now += 120_000;
    if (installsBrowser) writeCamoufoxBrowserFixture(fixtureBrowserInstallDir());
    const code = scenario === "fetch-failed" ? 1 : 0;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

function fixtureRequire(path: string) {
  events.push(["require", path]);
  if (path === process.env.CAMOUFOX_PLAYWRIGHT_CORE || path === "playwright-core") {
    return { firefox: { launchServer: fixtureLaunchServer } };
  }
  return nativeRequire(path);
}
const nativeCreateRequire = nodeModule.createRequire;
mock.module("node:module", () => ({
  ...nodeModule,
  createRequire: (path: string) =>
    path.endsWith("fixture.cjs") ? nativeCreateRequire(path) : fixtureRequire,
}));

if (import.meta.main) {
  const {
    startCamoufoxServer,
    stopCamoufoxServer,
    ensureCamoufoxServer,
    ensureOpenserpServer,
    recoverCamoufoxServer,
    camoufoxServerHealthy,
    restartCamoufoxServer,
    restartServers,
    runCamoufoxServer,
    startServers,
    stopServers,
  } = await import("../server");
  let error: string | undefined;
  let healthy: boolean | undefined;
  const fetchSignals = ["SIGTERM", "SIGINT"] as const;
  const signalListenerCounts = () => fetchSignals.map((signal) => process.listenerCount(signal));
  const beforeFetch = signalListenerCounts();
  if (scenario.startsWith("openserp") || isServerGroup) {
    globalThis.fetch = (async (input: unknown) => {
      events.push(["http-probe", String(input), now]);
      probes++;
      httpProbes++;
      const ready =
        scenario === "openserp-existing" ||
        (["openserp", "openserp-missing-but-ready", "group-start", "group-restart"].includes(
          scenario,
        ) &&
          httpProbes >= 3);
      return new Response("", { status: ready ? 200 : 503 });
    }) as typeof fetch;
  }
  try {
    if (isInternal) {
      await runCamoufoxServer();
      process.emit(process.env.FIXTURE_SIGNAL === "SIGINT" ? "SIGINT" : "SIGTERM");
      await Promise.resolve();
    } else if (scenario === "websocket-timeout") {
      healthy = await camoufoxServerHealthy("ws://fixture.invalid/", AbortSignal.timeout(15000));
    } else if (scenario.startsWith("openserp")) {
      await ensureOpenserpServer(AbortSignal.timeout(15000));
    } else if (scenario.startsWith("group-restart")) {
      await restartServers();
    } else if (scenario.startsWith("group-start")) {
      await startServers();
    } else if (scenario.startsWith("group-")) {
      await stopServers();
    } else if (scenario.startsWith("recover-") || scenario.startsWith("windows-recover-")) {
      await recoverCamoufoxServer();
    } else if (scenario.startsWith("stop-")) {
      await stopCamoufoxServer();
    } else if (scenario.startsWith("fetch-") || scenario.startsWith("windows-fetch-")) {
      await startCamoufoxServer();
    } else if (
      scenario.startsWith("windows-") ||
      ["restart", "none", "term-exit", "recycled", "restart-no-ready"].includes(scenario)
    ) {
      await restartCamoufoxServer();
    } else if (scenario === "ensure") {
      await ensureCamoufoxServer(AbortSignal.timeout(15000));
    } else {
      await startCamoufoxServer();
    }
  } catch (failure) {
    error = String(failure);
  }
  if (scenario === "fetch-sigterm" || scenario === "fetch-sigint") {
    events.push(["fetch-signal-listeners", beforeFetch, signalListenerCounts()]);
  }
  console.log(
    JSON.stringify({
      events,
      error,
      healthy,
      now,
      probes,
      pid: process.pid,
    }),
  );
}
