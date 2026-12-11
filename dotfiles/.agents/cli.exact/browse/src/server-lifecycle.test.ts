import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { LOCK_CONFLICT_EXIT_CODE } from "./config";
import {
  CAMOUFOX_FETCH_ARGS,
  CAMOUFOX_PAIRED_BUILD,
  camoufoxBrowserExecutable,
  writeCamoufoxBrowserFixture,
  writeBunxFixture,
} from "./fixtures/camoufox-fetch";
import { createWithLockHome } from "./fixtures/with-lock";

const withLockPath = join(homedir(), ".agents", "cli", "with-lock");

interface Report {
  events: any[][];
  error?: string;
  healthy?: boolean;
  now: number;
  probes: number;
  pid: number;
  root: string;
  stdout: string;
  installDir: string;
  browserExecutable: string;
  bunxName: "bunx" | "bunx.exe";
  bunxPath: string;
}

function runServer(
  scenario: string,
  env: Record<string, string> = {},
  runtimeDir: "absolute" | "relative" | "empty" | "unset" = "absolute",
): Report {
  const root = mkdtempSync(join(tmpdir(), "browse-server-contract-"));
  try {
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      XDG_CACHE_HOME: root,
      LOCALAPPDATA: join(root, "Local AppData"),
      CAMOUFOX_HEADLESS: "1",
      CAMOUFOX_BASE_URL: "ws://127.0.0.1:9378/camoufox",
    };
    for (const name of [
      "CAMOUFOX_EXECUTABLE_PATH",
      "CAMOUFOX_PLAYWRIGHT_CORE",
      "XDG_RUNTIME_DIR",
      "DISPLAY",
      "MOZ_ENABLE_WAYLAND",
    ])
      delete childEnv[name];
    const platform: NodeJS.Platform =
      scenario.startsWith("windows-") || process.platform === "win32" ? "win32" : "linux";
    const isInternal = scenario.startsWith("internal") || scenario.startsWith("windows-internal");
    const isFetch = scenario.startsWith("fetch-") || scenario.startsWith("windows-fetch-");
    if (isInternal || isFetch) {
      childEnv.HOME = root;
      childEnv.USERPROFILE = root;
    }
    if (scenario.endsWith("no-bunx")) {
      const pathWithoutBunx = join(root, "empty-path");
      mkdirSync(pathWithoutBunx);
      childEnv.PATH = pathWithoutBunx;
    } else {
      childEnv.PATH = `${writeBunxFixture(root)}${delimiter}${process.env.PATH ?? ""}`;
    }
    if (scenario.startsWith("fetch-lock-")) createWithLockHome(root);
    if (scenario === "fetch-lock-busy") childEnv.XDG_CACHE_HOME = "";
    let cacheHome = childEnv.XDG_CACHE_HOME || join(root, ".cache");
    if (scenario.startsWith("fetch-lock-symlink-")) {
      const cacheParent = join(realpathSync(root), "cache");
      const alias = join(root, "cache-alias");
      mkdirSync(cacheParent);
      symlinkSync(cacheParent, alias, "dir");
      const subdirs = scenario.endsWith("-missing-parent") ? ["not-created", "nested"] : [];
      cacheHome = join(cacheParent, ...subdirs);
      childEnv.XDG_CACHE_HOME = join(alias, ...subdirs);
    }
    const installDir =
      platform === "win32"
        ? join(childEnv.LOCALAPPDATA!, "camoufox", "camoufox", "Cache")
        : join(cacheHome, "camoufox");
    const hasBrowser =
      (!isFetch || scenario.endsWith("installed") || scenario === "fetch-lock-busy") &&
      !scenario.endsWith("no-browser");
    if (hasBrowser) writeCamoufoxBrowserFixture(installDir, platform);
    if (scenario.endsWith("-flagged-cache")) {
      mkdirSync(installDir);
      writeFileSync(join(installDir, ".0.5_FLAG"), "");
    }
    if (scenario === "fetch-empty-cache") mkdirSync(installDir);
    const runtimeHome = join(root, "runtime-dir");
    if (runtimeDir === "absolute") childEnv.XDG_RUNTIME_DIR = runtimeHome;
    if (runtimeDir === "relative") childEnv.XDG_RUNTIME_DIR = "relative-runtime-dir";
    if (runtimeDir === "empty") childEnv.XDG_RUNTIME_DIR = "";
    if (scenario === "internal-headed") childEnv.DISPLAY = ":0";
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "fixtures/server-lifecycle.ts"), scenario],
      {
        cwd: root,
        env: { ...childEnv, ...env },
        timeout: 5000,
      },
    );
    assert.equal(child.exitCode, 0, child.stderr.toString());
    const stdout = child.stdout.toString();
    const lastLine = stdout.trim().split("\n").at(-1)!;
    return {
      ...JSON.parse(lastLine),
      root,
      stdout,
      installDir,
      browserExecutable: camoufoxBrowserExecutable(installDir, platform),
      bunxName: platform === "win32" ? "bunx.exe" : "bunx",
      bunxPath: join(root, "bin", platform === "win32" ? "bunx.exe" : "bunx"),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("server startup contract", () => {
  it("returns immediately without spawning when websocket health succeeds", () => {
    const report = runServer("ready");
    assert.equal(report.error, undefined);
    assert.equal(report.probes, 1);
    assert.deepEqual(
      report.events.filter(([name]) => name === "spawn"),
      [],
    );
  });

  it("spawns __server detached with append logging and polls every 250ms until ready", () => {
    const report = runServer("start");
    assert.equal(report.error, undefined);
    assert.deepEqual(
      report.events.filter(([name]) => name === "probe").map((event) => event[1]),
      [0, 250, 500],
    );
    const launches = report.events.filter(([name]) => name === "spawn");
    assert.equal(launches.length, 1);
    assert.equal(launches[0]?.[2].at(-2), "__server");
    assert.equal(launches[0]?.[2].at(-1), "9378");
    assert.equal(launches[0]?.[3].detached, true);
    assert.equal(launches[0]?.[3].windowsHide, true);
    assert.equal(launches[0]?.[3].stdio[0], "ignore");
    assert.equal(typeof launches[0]?.[3].stdio[1], "number");
    assert.equal(launches[0]?.[3].stdio[1], launches[0]?.[3].stdio[2]);
    assert.equal(report.events.filter(([name]) => name === "unref").length, 1);
  });

  it("waits for the configured endpoint without starting a second process on the port", () => {
    const report = runServer("start-port-in-use");
    assert.equal(report.error, undefined);
    assert.equal(report.probes, 3);
    assert.equal(
      report.events.some(([name]) => name === "spawn"),
      false,
    );
  });

  it("fails without spawning when two local servers match the port", () => {
    const report = runServer("start-duplicate");
    assert.match(report.error!, /Multiple local Camoufox servers/);
    assert.equal(
      report.events.some(([name]) => name === "spawn"),
      false,
    );
  });

  it("rejects port zero before probing", () => {
    const report = runServer("start", { CAMOUFOX_BASE_URL: "ws://127.0.0.1:0/camoufox" });
    assert.match(report.error!, /nonzero port/);
    assert.equal(report.probes, 0);
  });

  it("abandons startup at 15 seconds rather than waiting forever", () => {
    const report = runServer("timeout");
    assert.match(report.error!, /camoufox server not ready/);
    assert.equal(report.now, 15000);
    assert.ok(report.events.some(([name, timeout]) => name === "timeout" && timeout === 15000));
  });

  it("uses detached __locked server start when a render needs an unconnected server", () => {
    const report = runServer("ensure");
    assert.equal(report.error, undefined);
    const launch = report.events.find(([name]) => name === "spawn")!;
    assert.deepEqual(launch[2].slice(-3), ["__locked", "server", "start"]);
    assert.equal(launch[3].detached, true);
    assert.equal(report.probes, 3);
  });
});

describe.skipIf(process.platform === "win32")("server restart contract", () => {
  it("stops the matching process, escalates after ten seconds, then restarts", () => {
    const report = runServer("restart");
    assert.equal(report.error, undefined);
    const stops = report.events.filter(([name, , signal]) => name === "kill" && signal !== 0);
    assert.deepEqual(stops, [
      ["kill", 41001, "SIGTERM", 0],
      ["kill", 41001, "SIGKILL", 10000],
    ]);
    assert.ok(
      report.events.findIndex(([name]) => name === "spawn") >
        report.events.findLastIndex(([name, , signal]) => name === "kill" && signal === "SIGKILL"),
    );
    assert.equal(report.events.find(([name]) => name === "spawn")?.[2].at(-2), "__server");
  });

  it("does not accept a websocket response without readiness from its child", () => {
    const report = runServer("restart-no-ready");
    assert.match(report.error!, /camoufox server not ready/);
    assert.equal(report.probes, 1);
  });

  it("does not escalate processes that terminate after SIGTERM", () => {
    const report = runServer("term-exit");
    assert.equal(report.error, undefined);
    assert.equal(
      report.events.filter(([name, , signal]) => name === "kill" && signal === "SIGKILL").length,
      0,
    );
    assert.equal(report.now, 500);
  });

  for (const scenario of ["none", "recycled"]) {
    it(`skips stopping ${scenario === "none" ? "absent servers" : "a recycled non-server PID"} and starts a server`, () => {
      const report = runServer(scenario);
      assert.equal(report.error, undefined);
      assert.deepEqual(
        report.events.filter(([name]) => name === "kill"),
        [],
      );
      assert.equal(report.events.filter(([name]) => name === "spawn").length, 1);
    });
  }
});

describe.skipIf(process.platform !== "linux")("server group stop contract", () => {
  const XVFB_PID = 41004;
  const OPENSERP_PID = 41005;
  const X11VNC_PID = 41006;
  const kills = (report: Report) =>
    report.events.filter(([name]) => name === "kill").map((event) => event.slice(0, 3));

  it("stops every server in reverse dependency order after a SIGTERM each", () => {
    const report = runServer("group-stop");
    assert.equal(report.error, undefined);
    assert.deepEqual(kills(report), [
      ["kill", X11VNC_PID, "SIGTERM"],
      ["kill", 41001, "SIGTERM"],
      ["kill", XVFB_PID, "SIGTERM"],
      ["kill", OPENSERP_PID, "SIGTERM"],
    ]);
  });

  it("identifies openserp by its listening port and Xvfb by :99, ignoring other ports and displays", () => {
    const report = runServer("group-stop-foreign");
    assert.equal(report.error, undefined);
    assert.deepEqual(kills(report), [["kill", 41001, "SIGTERM"]]);
  });

  it("excludes openserp from the targets when it is not on PATH", () => {
    const report = runServer("group-stop-no-openserp");
    assert.equal(report.error, undefined);
    assert.deepEqual(kills(report), [
      ["kill", X11VNC_PID, "SIGTERM"],
      ["kill", 41001, "SIGTERM"],
      ["kill", XVFB_PID, "SIGTERM"],
    ]);
  });

  it("still stops the remaining servers and reports a hung camoufox server as the reason", () => {
    const report = runServer("group-stop-hung-camoufox");
    assert.equal(
      report.error,
      "Error: server stop failed: camoufox server: Camoufox server did not stop",
    );
    assert.deepEqual(kills(report), [
      ["kill", X11VNC_PID, "SIGTERM"],
      ["kill", 41001, "SIGTERM"],
      ["kill", 41001, "SIGKILL"],
      ["kill", XVFB_PID, "SIGTERM"],
      ["kill", OPENSERP_PID, "SIGTERM"],
    ]);
    assert.deepEqual(
      report.events
        .filter(([name, , , at]) => name === "kill" && at > 0)
        .map((event) => event.slice(0, 4)),
      [
        ["kill", 41001, "SIGKILL", 10000],
        ["kill", XVFB_PID, "SIGTERM", 12000],
        ["kill", OPENSERP_PID, "SIGTERM", 12000],
      ],
    );
  });

  it("succeeds without signaling when no server is running", () => {
    const report = runServer("group-stop-none");
    assert.equal(report.error, undefined);
    assert.deepEqual(kills(report), []);
  });

  it("stops the Windows server and the openserp port listener only, never Xvfb or x11vnc", () => {
    const report = runServer("group-windows-stop");
    assert.equal(report.error, undefined);
    assert.deepEqual(kills(report), []);
    assert.deepEqual(
      report.events.filter(([name]) => name === "find-windows-port-listeners"),
      [["find-windows-port-listeners", "openserp", "7000"]],
    );
    assert.deepEqual(
      report.events.filter(([name]) => name === "stop-windows-process").map((event) => event[1]),
      [41001, OPENSERP_PID],
    );
    assert.ok(
      !report.events.some(([name, command]) => name === "spawnSync" && command === "pgrep"),
    );
  });
});

describe("server group start contract", () => {
  const spawns = (report: Report) => report.events.filter(([name]) => name === "spawn");

  it("ensures camoufox first and then openserp when it is on PATH", () => {
    const report = runServer("group-start");
    assert.equal(report.error, undefined);
    const launches = spawns(report);
    assert.equal(launches.length, 2);
    assert.deepEqual(launches[0]?.[2].slice(-2), ["__server", "9378"]);
    assert.equal(launches[1]?.[1], "openserp");
    assert.equal(launches[0]?.[3].windowsHide, true);
    assert.equal(launches[1]?.[3].windowsHide, true);
    assert.deepEqual(launches[1]?.[2], [
      "serve",
      "-a",
      "127.0.0.1",
      "-p",
      "7000",
      "--quiet",
      "--log_level",
      "error",
    ]);
    const probes = report.events.filter(([name]) => name === "probe" || name === "http-probe");
    assert.deepEqual(
      probes.map(([name]) => name),
      ["probe", "probe", "probe", "http-probe", "http-probe", "http-probe"],
    );
    assert.deepEqual(
      report.events.filter(([name]) => name === "timeout"),
      [
        ["timeout", 15000],
        ["timeout", 15000],
        ["timeout", 15000],
      ],
    );
  });

  it("skips openserp when it is not on PATH", () => {
    const report = runServer("group-start-no-openserp");
    assert.equal(report.error, undefined);
    const launches = spawns(report);
    assert.equal(launches.length, 1);
    assert.equal(launches[0]?.[2].at(-2), "__server");
    assert.ok(!report.events.some(([name]) => name === "http-probe"));
  });
});

describe.skipIf(process.platform !== "linux")("server group restart contract", () => {
  it("stops every server before starting camoufox and openserp", () => {
    const report = runServer("group-restart");
    assert.equal(report.error, undefined);
    const names = report.events.map(([name]) => name);
    const lastKill = names.findLastIndex((name) => name === "kill");
    const firstSpawn = names.findIndex((name) => name === "spawn");
    assert.equal(report.events.filter(([name]) => name === "kill").length, 4);
    assert.ok(lastKill >= 0 && firstSpawn > lastKill);
    assert.deepEqual(
      report.events.filter(([name]) => name === "spawn").map((event) => event[1]),
      [process.execPath, "openserp"],
    );
  });

  it("does not start any server when the stop fails", () => {
    const report = runServer("group-restart-hung-camoufox");
    assert.equal(
      report.error,
      "Error: server stop failed: camoufox server: Camoufox server did not stop",
    );
    assert.ok(!report.events.some(([name]) => name === "spawn" || name === "http-probe"));
  });
});

describe("Windows restart failures", () => {
  for (const [scenario, error] of [
    ["windows-stop-failed", /Cannot terminate the Windows Camoufox server/],
    ["windows-stop-timeout", /Could not confirm the Windows Camoufox server exited/],
  ] as const) {
    it(`does not launch another server after ${scenario}`, () => {
      const report = runServer(scenario);
      assert.match(report.error!, error);
      assert.equal(report.probes, 0);
      assert.equal(
        report.events.some(([name]) => name === "spawn"),
        false,
      );
    });
  }
});

describe.skipIf(process.platform !== "linux")("server stop contract", () => {
  it("refuses to stop any process when two match the same port", () => {
    const report = runServer("stop-duplicate");
    assert.match(report.error!, /Multiple local Camoufox servers/);
    assert.equal(
      report.events.some(([name]) => name === "kill"),
      false,
    );
  });

  it("succeeds without starting a server when no local server exists", () => {
    const report = runServer("stop-none");
    assert.equal(report.error, undefined);
    assert.equal(
      report.events.some(([name]) => name === "spawn" || name === "kill"),
      false,
    );
  });

  it("reports a pgrep failure instead of treating it as no match", () => {
    const report = runServer("stop-pgrep-error");
    assert.match(report.error!, /pgrep: invalid pattern/);
    assert.equal(
      report.events.some(([name]) => name === "kill"),
      false,
    );
  });

  it("reports a server that does not exit after SIGKILL", () => {
    const report = runServer("stop-hung");
    const escalations = report.events.filter(
      ([name, , signal]) => name === "kill" && signal === "SIGKILL",
    );
    assert.deepEqual(escalations, [["kill", 41001, "SIGKILL", 10000]]);
    assert.match(report.error!, /Camoufox server did not stop/);
  });

  it("ignores matching arguments from an executable other than browse or Bun", () => {
    const report = runServer("stop-other-executable");
    assert.equal(report.error, undefined);
    assert.equal(
      report.events.some(([name]) => name === "kill"),
      false,
    );
  });

  it("fails without signaling if the selected identity changes before signaling", () => {
    const report = runServer("stop-raced");
    assert.match(report.error!, /Cannot confirm the Linux Camoufox server process identity/);
    assert.equal(
      report.events.some(([name]) => name === "kill"),
      false,
    );
  });

  it("does not send SIGKILL to a PID reused by a different command", () => {
    const report = runServer("stop-reused");
    assert.equal(report.error, undefined);
    assert.equal(
      report.events.some(([name, , signal]) => name === "kill" && signal === "SIGKILL"),
      false,
    );
  });
});

describe("internal server contract", () => {
  it.skipIf(process.platform === "win32")(
    "launches the paired build through playwright-cli's protocol library without pi or npm dependencies",
    () => {
      const report = runServer("internal-headless", {}, "unset");
      assert.equal(report.error, undefined);
      assert.equal(existsSync(join(report.root, ".pi")), false);
      assert.equal(existsSync(join(report.root, ".agents")), false);
      const launch = report.events.find(([name]) => name === "launchServer")?.[1];
      assert.equal(launch.headless, true);
      assert.equal(launch.executablePath, report.browserExecutable);
      assert.equal("DISPLAY" in launch.env, false);
      assert.equal("MOZ_ENABLE_WAYLAND" in launch.env, false);
      assert.ok(!Object.keys(launch.env).some((name) => name.startsWith("MOZ_DISABLE_")));
      assert.equal(launch.env.XDG_RUNTIME_DIR, `/run/user/${process.getuid?.() ?? 1000}`);
      assert.ok(
        report.events.some(([name, command]) => name === "which" && command === "playwright-cli"),
      );
      assert.ok(
        report.events.some(([name, module]) => name === "require" && module === "playwright-core"),
      );
    },
  );

  it("launches the paired build from the Windows cache with the npm CLI's protocol library", () => {
    const report = runServer("windows-internal");
    assert.equal(report.error, undefined);
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(launch.headless, true);
    assert.equal(launch.executablePath, report.browserExecutable);
    assert.equal(launch.port, 9378);
    assert.doesNotMatch(report.stdout, /headed mode is not supported/);
    assert.ok(
      !report.events.some(([name, path]) => name === "require" && path === "playwright-core"),
    );
  });

  it("logs the Windows headed fallback and launches headless without display helpers", () => {
    const report = runServer("windows-internal", { CAMOUFOX_HEADLESS: "0" });
    assert.equal(report.error, undefined);
    assert.match(report.stdout, /headed mode is not supported on Windows; using headless mode/);
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(launch.headless, true);
    assert.equal("DISPLAY" in launch.env, false);
    assert.ok(!report.events.some(([name]) => name === "display" || name === "vnc"));
  });

  it("uses the executable override on Windows", () => {
    const report = runServer("windows-internal", {
      CAMOUFOX_EXECUTABLE_PATH: "custom-camoufox.exe",
    });
    assert.equal(report.error, undefined);
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(launch.executablePath, join(report.root, "custom-camoufox.exe"));
  });

  for (const scenario of ["internal-no-browser", "windows-internal-no-browser"]) {
    it(`does not resolve Playwright or launch for ${scenario}`, () => {
      const report = runServer(scenario);
      assert.match(
        report.error!,
        new RegExp(
          `Camoufox ${CAMOUFOX_PAIRED_BUILD} is not installed under .*camoufox.*Run .browse server start.`,
        ),
      );
      assert.ok(!report.events.some(([name]) => name === "require" || name === "launchServer"));
    });
  }

  for (const signal of ["SIGINT", "SIGTERM"]) {
    it(`closes the browser and exits on ${signal}`, () => {
      const report = runServer("internal-headless", { FIXTURE_SIGNAL: signal });
      assert.equal(report.error, undefined);
      assert.deepEqual(
        report.events.find(([name]) => name === "closeServer"),
        ["closeServer"],
      );
      assert.deepEqual(report.events.at(-1), ["exit", 0]);
    });
  }

  it("reports when a different server already owns the port", () => {
    const report = runServer("internal-collision");
    assert.match(report.error!, /EADDRINUSE/);
    assert.equal(
      report.events.some(([name]) => name === "closeServer"),
      false,
    );
  });

  it("honors executable and playwright overrides, binds the configured endpoint, and keeps headless helpers off", () => {
    const report = runServer(
      "internal-headless",
      {
        CAMOUFOX_EXECUTABLE_PATH: "custom-camoufox",
        CAMOUFOX_PLAYWRIGHT_CORE: "/fixture/playwright",
        CAMOUFOX_BASE_URL: "ws://127.0.0.2:9991/custom",
      },
      "absolute",
    );
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(report.error, undefined);
    assert.equal(launch.executablePath, join(report.root, "custom-camoufox"));
    assert.equal(launch.headless, true);
    assert.equal(launch.host, "127.0.0.2");
    assert.equal(launch.port, 9991);
    assert.equal(launch.wsPath, "/custom");
    assert.equal(launch.env.XDG_RUNTIME_DIR.endsWith("runtime-dir"), true);
    assert.equal(report.events.filter(([name]) => name === "display" || name === "vnc").length, 0);
    assert.ok(
      report.events.some(([name, path]) => name === "require" && path === "/fixture/playwright"),
    );
    assert.ok(!Object.keys(launch.env).some((name) => name.startsWith("MOZ_DISABLE_")));
  });

  it.skipIf(process.platform === "win32")(
    "prepares Xvfb before headed launch and defers VNC startup on Linux",
    () => {
      const report = runServer("internal-headed", {
        CAMOUFOX_HEADLESS: "0",
        WAYLAND_DISPLAY: "wayland-0",
      });
      assert.equal(report.error, undefined);
      const startup = report.events
        .map(([name]) => name)
        .filter((name) => ["display", "vnc", "launchServer"].includes(name));
      assert.deepEqual(
        startup,
        process.platform === "linux"
          ? ["display", "launchServer"]
          : ["display", "vnc", "launchServer"],
      );
      const launch = report.events.find(([name]) => name === "launchServer")?.[1];
      assert.equal(launch.headless, false);
      assert.equal(launch.env.DISPLAY, ":99");
      assert.equal(launch.env.MOZ_ENABLE_WAYLAND, "0");
      assert.ok(!Object.keys(launch.env).some((name) => name.startsWith("MOZ_DISABLE_")));
    },
  );
});

describe("camoufox browser provisioning contract", () => {
  const fetchSpawns = (report: Report) =>
    report.events.filter(
      ([name, , args]) => name === "spawn" && args?.at(-1)?.startsWith("official/"),
    );
  const serverSpawns = (report: Report) =>
    report.events.filter(([name, , args]) => name === "spawn" && args?.at(-2) === "__server");

  it("launches the installed paired build without fetching", () => {
    const report = runServer("fetch-installed");
    assert.equal(report.error, undefined);
    assert.deepEqual(fetchSpawns(report), []);
    assert.equal(serverSpawns(report).length, 1);
  });

  for (const scenario of ["fetch-missing", "windows-fetch-missing"]) {
    it(`fetches the paired build through bunx before launching: ${scenario}`, () => {
      const report = runServer(scenario);
      assert.equal(report.error, undefined);
      const [fetch] = fetchSpawns(report);
      const [launch] = serverSpawns(report);
      assert.ok(fetch && launch);
      assert.equal(fetch[1], report.bunxPath);
      assert.deepEqual(fetch[2], CAMOUFOX_FETCH_ARGS);
      assert.equal(fetch[3].stdio, "inherit");
      assert.equal(fetch[3].windowsHide, true);
      assert.equal(launch[2].at(-2), "__server");
      assert.ok(report.events.indexOf(fetch) < report.events.indexOf(launch));
      assert.deepEqual(fetchLockSpawns(report), []);
    });
  }

  for (const scenario of ["fetch-empty-cache", "fetch-flagged-cache"]) {
    it(`fetches and starts with a compatible cache: ${scenario}`, () => {
      const report = runServer(scenario);
      assert.equal(report.error, undefined);
      assert.equal(fetchSpawns(report).length, 1);
      assert.equal(serverSpawns(report).length, 1);
    });
  }

  const fetchLockSpawns = (report: Report) =>
    report.events.filter(
      ([event, command]) =>
        event === "spawnSync" && command === join(report.root, ".agents", "cli", "with-lock"),
    );

  function checkFetchLockInvocation(report: Report): void {
    assert.deepEqual(fetchLockSpawns(report), [
      [
        "spawnSync",
        join(report.root, ".agents", "cli", "with-lock"),
        [
          "-w",
          "15",
          "-E",
          String(LOCK_CONFLICT_EXIT_CODE),
          `camoufox-fetch:${report.installDir}`,
          process.execPath,
          join(import.meta.dir, ".."),
          "__locked",
          "__fetch-camoufox",
        ],
      ],
    ]);
  }

  it.skipIf(process.platform !== "linux")("locks even when the paired build is installed", () => {
    const report = runServer("fetch-lock-installed");
    checkFetchLockInvocation(report);
    assert.equal(report.error, undefined);
    assert.deepEqual(fetchSpawns(report), []);
    assert.equal(serverSpawns(report).length, 1);
  });

  for (const scenario of ["fetch-lock-symlink-installed", "fetch-lock-symlink-missing-parent"]) {
    it.skipIf(process.platform !== "linux")(
      `keys the lock by the real cache path: ${scenario}`,
      () => {
        const report = runServer(scenario);
        checkFetchLockInvocation(report);
        assert.deepEqual(
          report.events.find(([event]) => event === "fetch-lock-cache"),
          ["fetch-lock-cache", dirname(report.installDir)],
        );
        assert.equal(report.error, undefined);
        assert.equal(fetchSpawns(report).length, scenario.endsWith("-installed") ? 0 : 1);
        assert.equal(serverSpawns(report).length, 1);
      },
    );
  }

  it.skipIf(process.platform !== "linux")(
    "runs fetch under the lock before starting the server",
    () => {
      const report = runServer("fetch-lock-flagged-cache");
      checkFetchLockInvocation(report);
      assert.equal(report.error, undefined);
      const [fetch] = fetchSpawns(report);
      const [launch] = serverSpawns(report);
      assert.ok(fetch && launch);
      assert.deepEqual(fetch[2], CAMOUFOX_FETCH_ARGS);
      assert.ok(report.events.indexOf(fetch) < report.events.indexOf(launch));
    },
  );

  it.skipIf(process.platform !== "linux")(
    "does not launch on lock timeout even if the executable is visible",
    () => {
      const report = runServer("fetch-lock-busy");
      checkFetchLockInvocation(report);
      assert.deepEqual(
        report.events.find(([event]) => event === "fetch-lock-cache"),
        ["fetch-lock-cache", dirname(report.installDir)],
      );
      assert.match(report.error!, /Another browse is fetching Camoufox.*after 15 seconds/);
      assert.deepEqual(fetchSpawns(report), []);
      assert.deepEqual(serverSpawns(report), []);
    },
  );

  for (const [scenario, failure] of [
    ["fetch-lock-enoent", "ENOENT"],
    ["fetch-lock-error", "exit code 2"],
  ] as const) {
    it.skipIf(process.platform !== "linux")(
      `fetches in process after with-lock fails with ${failure}`,
      () => {
        const report = runServer(scenario);
        checkFetchLockInvocation(report);
        assert.equal(report.error, undefined);
        assert.equal(fetchSpawns(report).length, 1);
        assert.equal(serverSpawns(report).length, 1);
      },
    );
  }

  it("launches the installed paired build on Windows without fetching", () => {
    const report = runServer("windows-fetch-installed");
    assert.equal(report.error, undefined);
    assert.deepEqual(fetchSpawns(report), []);
    assert.equal(serverSpawns(report).length, 1);
  });

  it("does not launch when the fetch exits with a nonzero code", () => {
    const report = runServer("fetch-failed");
    assert.equal(report.error, `Error: bunx ${CAMOUFOX_FETCH_ARGS.join(" ")} exited with code 1`);
    assert.equal(fetchSpawns(report).length, 1);
    assert.deepEqual(serverSpawns(report), []);
  });

  it("does not launch when the paired build is still missing after the fetch", () => {
    const report = runServer("fetch-still-missing");
    assert.match(
      report.error!,
      new RegExp(
        `Camoufox ${CAMOUFOX_PAIRED_BUILD} is still not installed under .*camoufox after camoufox fetch`,
      ),
    );
    assert.equal(fetchSpawns(report).length, 1);
    assert.deepEqual(serverSpawns(report), []);
  });

  for (const scenario of ["fetch-no-bunx", "windows-fetch-no-bunx"]) {
    it(`fails without fetching when bunx is not on PATH: ${scenario}`, () => {
      const report = runServer(scenario);
      assert.equal(report.error, `Error: ${report.bunxName} not found on PATH`);
      assert.deepEqual(
        report.events.filter(([name]) => name === "spawn"),
        [],
      );
    });
  }

  it("uses CAMOUFOX_EXECUTABLE_PATH without fetching", () => {
    const report = runServer("fetch-missing", { CAMOUFOX_EXECUTABLE_PATH: "custom-camoufox" });
    assert.equal(report.error, undefined);
    assert.deepEqual(fetchSpawns(report), []);
    assert.equal(serverSpawns(report).length, 1);
  });

  it.skipIf(process.platform !== "linux")(
    "skips with-lock and fetch with an executable override",
    () => {
      const report = runServer("fetch-lock-override", {
        CAMOUFOX_EXECUTABLE_PATH: "custom-camoufox",
      });
      assert.equal(report.error, undefined);
      assert.deepEqual(fetchLockSpawns(report), []);
      assert.deepEqual(fetchSpawns(report), []);
      assert.equal(serverSpawns(report).length, 1);
    },
  );

  for (const signal of ["SIGTERM", "SIGINT"]) {
    it(`forwards ${signal}, waits for the fetch child, and removes its signal listeners`, () => {
      const report = runServer(`fetch-${signal.toLowerCase()}`);
      assert.equal(
        report.error,
        `Error: bunx ${CAMOUFOX_FETCH_ARGS.join(" ")} was killed by signal ${signal}`,
      );
      assert.deepEqual(
        report.events.filter(([event]) => event.startsWith("fetch-child-")),
        [
          ["fetch-child-signal", signal],
          ["fetch-child-exit", signal],
        ],
      );
      const [, before, after] = report.events.find(
        ([event]) => event === "fetch-signal-listeners",
      )!;
      assert.deepEqual(after, before);
      assert.deepEqual(serverSpawns(report), []);
    });
  }

  it("starts the server even when the fetch outlasts the server wait timeout", () => {
    const report = runServer("fetch-missing");
    assert.equal(report.error, undefined);
    assert.equal(report.now, 120_500);
    assert.equal(report.probes, 3);
    assert.equal(serverSpawns(report).length, 1);
  });
});

describe("bootstrap and recovery timing", () => {
  it("cuts a half-open websocket health probe off after one second", () => {
    const report = runServer("websocket-timeout");
    assert.equal(report.error, undefined);
    assert.equal(report.healthy, false);
    assert.deepEqual(
      report.events.filter(([name]) => name === "timer"),
      [["timer", 1000]],
    );
    assert.equal(report.now, 1000);
  });

  for (const scenario of ["openserp", "openserp-timeout"]) {
    it(`starts openserp detached and polls /ready with a 15-second ceiling: ${scenario}`, () => {
      const report = runServer(scenario, { OPENSERP_BASE_URL: "http://127.0.0.1:7070" });
      const launch = report.events.find(([name]) => name === "spawn")!;
      assert.equal(launch[1], "openserp");
      assert.deepEqual(launch[2], [
        "serve",
        "-a",
        "127.0.0.1",
        "-p",
        "7070",
        "--quiet",
        "--log_level",
        "error",
      ]);
      assert.equal(launch[3].detached, true);
      assert.equal(launch[3].stdio, "ignore");
      const probes = report.events.filter(([name]) => name === "http-probe");
      assert.deepEqual(
        probes.slice(0, 3).map((event) => event.slice(1)),
        [
          ["http://127.0.0.1:7070/ready", 0],
          ["http://127.0.0.1:7070/ready", 250],
          ["http://127.0.0.1:7070/ready", 500],
        ],
      );
      if (scenario === "openserp-timeout") {
        assert.match(report.error!, /openserp server not ready .*timed out/);
        assert.equal(report.now, 15000);
      } else assert.equal(report.error, undefined);
    });
  }

  it("reuses a ready OpenSERP server without spawning", () => {
    const report = runServer("openserp-existing", { OPENSERP_BASE_URL: "http://127.0.0.1:7070" });
    assert.equal(report.error, undefined);
    assert.equal(report.probes, 1);
    assert.ok(!report.events.some(([name]) => name === "spawn"));
  });

  it("accepts a server that becomes ready despite a local OpenSERP startup error", () => {
    const report = runServer("openserp-missing-but-ready", {
      OPENSERP_BASE_URL: "http://127.0.0.1:7070",
    });
    assert.equal(report.error, undefined);
    assert.equal(report.now, 500);
  });

  for (const [scenario, reason] of [
    ["openserp-missing", "spawn openserp ENOENT"],
    ["openserp-windows-missing", "process exited with code 1"],
    ["openserp-signalled", "process exited with signal SIGTERM"],
  ] as const) {
    it(`reports the OpenSERP startup failure if readiness never succeeds: ${scenario}`, () => {
      const baseUrl = "http://127.0.0.1:7070";
      const report = runServer(scenario, { OPENSERP_BASE_URL: baseUrl });
      assert.equal(report.error, `Error: openserp startup failed at ${baseUrl}: ${reason}`);
      assert.equal(report.now, 15000);
      if (scenario === "openserp-windows-missing") {
        const launch = report.events.find(([name]) => name === "spawn")!;
        assert.equal(launch[3].shell, true);
      }
    });
  }

  it.skipIf(process.platform !== "linux")(
    "arbitrates recovery with the restart lock and drains every slot except its own",
    () => {
      const report = runServer("recover-won", { BROWSE_SLOT: "2" });
      assert.equal(report.error, undefined);
      const lock = report.events.find(
        ([name, command]) => name === "spawnSync" && command === withLockPath,
      )!;
      assert.deepEqual(lock[2].slice(0, 3), ["-n", "-E", "192"]);
      assert.ok(lock[2][3].endsWith("browse-restart.lock"));
      const slotFiles = (lock[2] as string[])
        .filter((arg) => /browse-slot-/.test(arg))
        .map((arg) => basename(arg));
      assert.deepEqual(slotFiles, [
        "browse-slot-0.lock",
        "browse-slot-1.lock",
        "browse-slot-3.lock",
      ]);
      assert.deepEqual(lock[2].slice(-2), ["__locked", "__restart-camoufox"]);
      assert.equal(report.events.filter(([name]) => name === "probe").length, 0);
    },
  );

  for (const scenario of ["recover-lost", "recover-cooldown"]) {
    it.skipIf(process.platform !== "linux")(
      `waits for healthy without submitting another restart: ${scenario}`,
      () => {
        const report = runServer(scenario, {}, "absolute");
        assert.equal(report.error, undefined);
        assert.equal(report.probes, 3);
        assert.equal(report.events.filter(([name]) => name === "spawn").length, 0);
        const lockCalls = report.events.filter(
          ([name, command]) => name === "spawnSync" && command === withLockPath,
        );
        assert.equal(lockCalls.length, scenario === "recover-lost" ? 1 : 0);
        assert.deepEqual(
          report.events.filter(([name]) => name === "timeout"),
          [["timeout", 15000]],
        );
      },
    );
  }

  it.skipIf(process.platform !== "linux")(
    "reports a failed restart instead of treating it as a lock win",
    () => {
      const report = runServer("recover-failed");
      assert.match(report.error!, /Camoufox recovery restart failed: 1/);
      assert.equal(
        report.events.some(([name]) => name === "spawn"),
        false,
      );
    },
  );

  it("recovers on Windows by restarting directly without with-lock", () => {
    const report = runServer("windows-recover-direct");
    assert.equal(report.error, undefined);
    assert.equal(report.events.filter(([name]) => name === "spawn").length, 1);
    assert.equal(report.probes, 3);
    assert.ok(
      !report.events.some(([name, command]) => name === "spawnSync" && command === withLockPath),
    );
  });

  it("keeps the Windows recovery cooldown without with-lock", () => {
    const report = runServer("windows-recover-cooldown");
    assert.equal(report.error, undefined);
    assert.equal(report.probes, 3);
    assert.ok(!report.events.some(([name]) => name === "spawn" || name === "spawnSync"));
  });

  for (const scenario of ["recover-no-lock", "recover-lock-enoent"]) {
    it.skipIf(process.platform !== "linux")(
      `restarts directly when with-lock is unavailable: ${scenario}`,
      () => {
        const report = runServer(scenario);
        assert.equal(report.error, undefined);
        assert.equal(report.events.filter(([name]) => name === "spawn").length, 1);
        assert.equal(report.probes, 3);
        const lockCalls = report.events.filter(
          ([name, command]) => name === "spawnSync" && command === withLockPath,
        );
        assert.equal(lockCalls.length, scenario === "recover-lock-enoent" ? 1 : 0);
      },
    );
  }
});
