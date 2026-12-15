import { mock, spyOn } from "bun:test";
import * as childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync } from "node:fs";
import * as fs from "node:fs";
import net from "node:net";
import { basename } from "node:path";
import * as camoufox from "../camoufox";
import type { RenderFollowUp } from "../camoufox";
import { withLockCli } from "../config";
import * as linuxProcess from "../linux-process";
import * as server from "../server";
import * as util from "../util";
import { vncProcFixture } from "./vnc-listener";

const scenario = process.env.BROWSE_FIXTURE_SCENARIO ?? "success";
const fixturePlatform = process.env.BROWSE_FIXTURE_PLATFORM;
if (fixturePlatform) Object.defineProperty(process, "platform", { value: fixturePlatform });
const nativeWhich = Bun.which.bind(Bun);
spyOn(Bun, "which").mockImplementation((command, options) =>
  command === "openserp"
    ? scenario === "openserp-on-path"
      ? "/fixture/openserp.exe"
      : null
    : nativeWhich(command, options),
);

if (scenario === "display-control") {
  const { fdDir, fds, files } = vncProcFixture(scenario);
  const nativeExists = fs.existsSync;
  const nativeRead = fs.readFileSync;
  const nativeReadDir = fs.readdirSync;
  const nativeReadlink = fs.readlinkSync;
  mock.module("node:fs", () => ({
    ...fs,
    existsSync: (path: string) => files.has(path) || nativeExists(path),
    readFileSync: (path: string, options?: unknown) =>
      files.get(path) ?? nativeRead(path, options as never),
    readdirSync: (path: string, options?: unknown) =>
      path === fdDir
        ? [...fds.keys()].map((fd) => basename(fd))
        : nativeReadDir(path, options as never),
    readlinkSync: (path: string, options?: unknown) =>
      fds.get(path) ?? nativeReadlink(path, options as never),
  }));
  spyOn(net, "connect").mockImplementation((() => {
    const socket = Object.assign(new EventEmitter(), { destroy() {} });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  }) as never);
}

const nativeSpawnSync = childProcess.spawnSync;
function trace(event: Record<string, unknown>): void {
  if (process.env.BROWSE_FIXTURE_TRACE)
    appendFileSync(
      process.env.BROWSE_FIXTURE_TRACE,
      JSON.stringify({ pid: process.pid, ...event }) + "\n",
    );
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

mock.module("node:child_process", () => ({
  ...childProcess,
  spawnSync: (command: string, args: string[], options: childProcess.SpawnSyncOptions = {}) => {
    trace({ event: "spawnSync", command, args });
    if (command === "x11vnc" && scenario === "display-control") {
      return nativeSpawnSync(command, args, options);
    }
    // The real `server stop` sweeps for a local Camoufox server with pgrep;
    // a CLI test must never match the host's own server.
    if (command === "pgrep") {
      return scenario === "stop-failed" ? { status: 2, stderr: "search failed" } : { status: 1 };
    }
    if (process.platform !== "linux" || command !== withLockCli()) {
      throw new Error(`unexpected process: ${command}`);
    }
    if (scenario === "lock-spawn-enoent") {
      return { error: Object.assign(new Error("spawn with-lock ENOENT"), { code: "ENOENT" }) };
    }
    if (scenario === "restart-lock-held" && args.at(-1) === "true") {
      return { status: Number(args[2]) };
    }
    if (options.input !== undefined && args[3]?.endsWith("/browse-slot-0.lock")) {
      const error = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
      if (scenario === "busy-slot-with-closed-input") {
        return { status: Number(args[2]), pid: 41001, error };
      }
      if (scenario === "failed-slot-with-closed-input") {
        return { status: null, pid: 41001, error };
      }
    }
    const executableIndex = args.indexOf(process.execPath);
    const childArgs =
      executableIndex < 0
        ? args
        : [
            ...args.slice(0, executableIndex + 1),
            "--preload",
            import.meta.path,
            ...args.slice(executableIndex + 1),
          ];
    return nativeSpawnSync(command, childArgs, options);
  },
}));
// The Linux helper scan behind `server stop` (x11vnc, Xvfb :99, openserp) must
// never match the host's own processes from a CLI test.
mock.module("../linux-process", () => ({ ...linuxProcess, linuxSameUserPids: () => [] }));
if (fixturePlatform === "win32") {
  mock.module("../windows-process", () => ({
    findWindowsServerProcesses: (_argv: readonly string[], _mode: string, port: string) => {
      trace({ event: "find-windows-server", port });
      return scenario === "stop-none" ? [] : [{ pid: 41001, identity: "fixture", startedAtMs: 1 }];
    },
    findWindowsPortListeners: (imageName: string, port: string) => {
      trace({ event: "find-windows-port-listener", imageName, port });
      return scenario === "openserp-on-path"
        ? [{ pid: 41005, identity: "openserp-fixture", startedAtMs: 1 }]
        : [];
    },
    stopWindowsProcess: (pid: number, identity: string) => {
      trace({ event: "stop-windows-process", targetPid: pid, identity });
      if (scenario === "stop-failed") {
        throw new Error("Could not confirm the Windows Camoufox server exited");
      }
    },
  }));
}
mock.module("../server", () => ({
  ...server,
  ensureCamoufoxServer: async () => {
    trace({ event: "ensure-camoufox-server" });
    throw new Error("unexpected Camoufox server access");
  },
  ensureOpenserpServer: async () => {
    trace({ event: "ensure-openserp" });
  },
  startCamoufoxServer: async () => {
    trace({ event: "start" });
    if (scenario === "start-timeout") throw new Error("camoufox server not ready at fixture");
  },
  restartCamoufoxServer: async () => {
    trace({ event: "restart" });
  },
}));
mock.module("../camoufox", () => ({
  ...camoufox,
  camoufoxRender: async <T>(url: string, session: string, followUp?: RenderFollowUp<T>) => {
    trace({ event: "begin", url, session, slot: process.env.BROWSE_SLOT });
    if (process.env.BROWSE_FIXTURE_GATE) {
      const deadline = Date.now() + 4000;
      while (!existsSync(process.env.BROWSE_FIXTURE_GATE)) {
        if (Date.now() > deadline) throw new Error("fixture gate timeout");
        await sleep(10);
      }
    }
    trace({ event: "end", url, session });
    if (scenario === "multiline-failure") {
      throw new Error(
        "render: unavailable\r\ncall log\nfirst frame\rsecond frame\u2028third frame\u2029last frame",
      );
    }
    if (scenario === "abort") throw new Error("render: aborted\ncall log");
    const html = "<html>Fixture</html>";
    return followUp ? followUp(html, { redirectLocation: async () => undefined }) : html;
  },
  recoverCamoufoxBeforeRetry: async () => ({ shouldRetry: true, consumesRecoveryBudget: true }),
}));
mock.module("../util", () => ({
  ...util,
  runWithStdin: async (command: string, args: string[], html: string) => {
    trace({ event: "convert", command, args, html });
    return "# Article\n\nBody";
  },
}));
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  trace({ event: "fetch", url });
  if (url.includes("/parse?")) {
    if (scenario === "failure") return new Response("", { status: 503 });
    return Response.json({
      results: [{ rank: 1, title: "Found", url: "https://example.com/", snippet: "Summary" }],
    });
  }
  if (url.includes("reddit.com"))
    return scenario === "failure-fetch"
      ? new Response("", { status: 403 })
      : Response.json({ title: "Reddit fixture" });
  if (url === "https://api.github.com/graphql") {
    return Response.json({ errors: [{ message: "Fixture error \ud800" }] });
  }
  if (url.startsWith("https://api.github.com/repos/fixture/repo")) {
    if (scenario !== "direct-fetch-success" || url.endsWith("/readme")) {
      return new Response("", { status: 503, statusText: "Service Unavailable" });
    }
    return Response.json({ full_name: "fixture/repo" });
  }
  if (url === "https://example.com/feed.xml" && scenario === "direct-fetch-success") {
    return new Response(
      '<rss version="2.0"><channel><title>Fixture feed</title><item><title>Fixture item</title><link>https://example.com/story</link></item></channel></rss>',
    );
  }
  return new Response("<html>not a feed</html>");
}) as typeof fetch;
