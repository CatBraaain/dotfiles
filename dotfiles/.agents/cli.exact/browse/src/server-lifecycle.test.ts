import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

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
}

function runServer(
  scenario: string,
  env: Record<string, string> = {},
  runtimeDir: "absolute" | "relative" | "empty" | "unset" = "absolute",
  windowsMetadata = JSON.stringify({ version: "135.0", release: "beta.24" }),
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
      "CAMOUFOX_INSTALL_DIR",
      "CAMOUFOX_EXECUTABLE_PATH",
      "CAMOUFOX_PLAYWRIGHT_CORE",
      "XDG_RUNTIME_DIR",
      "DISPLAY",
      "MOZ_ENABLE_WAYLAND",
    ])
      delete childEnv[name];
    const isInternal = scenario.startsWith("internal") || scenario.startsWith("windows-internal");
    if (isInternal) {
      childEnv.HOME = root;
      childEnv.USERPROFILE = root;
    }
    const usesWindowsInstall =
      scenario.startsWith("windows-internal") || (process.platform === "win32" && isInternal);
    if (usesWindowsInstall) {
      const defaultInstallDir = join(childEnv.LOCALAPPDATA!, "Programs", "Camoufox");
      const installDir = resolve(root, env.CAMOUFOX_INSTALL_DIR || defaultInstallDir);
      mkdirSync(installDir, { recursive: true });
      if (scenario !== "windows-internal-no-metadata") {
        writeFileSync(join(installDir, "version.json"), windowsMetadata);
      }
      if (scenario !== "windows-internal-no-executable") {
        const executable = resolve(
          root,
          env.CAMOUFOX_EXECUTABLE_PATH ?? join(installDir, "camoufox.exe"),
        );
        mkdirSync(dirname(executable), { recursive: true });
        writeFileSync(executable, "");
      }
    }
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
    return { ...JSON.parse(lastLine), root, stdout };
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
    "launches the default executable through playwright-cli's protocol library without pi or npm dependencies",
    () => {
      const report = runServer("internal-headless", {}, "unset");
      assert.equal(report.error, undefined);
      assert.equal(existsSync(join(report.root, ".pi")), false);
      assert.equal(existsSync(join(report.root, ".agents")), false);
      const launch = report.events.find(([name]) => name === "launchServer")?.[1];
      assert.equal(launch.headless, true);
      assert.equal(launch.executablePath, join(report.root, ".cache", "camoufox", "camoufox-bin"));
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

  it("validates the default Windows install before launching with the npm CLI's protocol library", () => {
    const report = runServer("windows-internal");
    const installDir = join(report.root, "Local AppData", "Programs", "Camoufox");
    assert.equal(report.error, undefined);
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(launch.headless, true);
    assert.equal(launch.executablePath, join(installDir, "camoufox.exe"));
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

  it("uses the Windows install override to resolve both metadata and the default executable", () => {
    const installDirOverride = "custom install";
    const report = runServer("windows-internal", { CAMOUFOX_INSTALL_DIR: installDirOverride });
    assert.equal(report.error, undefined);
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(launch.executablePath, join(report.root, installDirOverride, "camoufox.exe"));
  });

  it("keeps the Windows executable override separate from the metadata directory and resolves it to an absolute path", () => {
    const executablePathOverride = "custom-camoufox.exe";
    const report = runServer("windows-internal", {
      CAMOUFOX_INSTALL_DIR: "custom install",
      CAMOUFOX_EXECUTABLE_PATH: executablePathOverride,
    });
    assert.equal(report.error, undefined);
    const launch = report.events.find(([name]) => name === "launchServer")?.[1];
    assert.equal(launch.executablePath, join(report.root, executablePathOverride));
  });

  for (const [scenario, error] of [
    ["windows-internal-no-metadata", /version\.json/],
    ["windows-internal-no-executable", /Camoufox executable not found at .*camoufox\.exe/],
  ] as const) {
    it(`does not resolve Playwright or launch for ${scenario}`, () => {
      const report = runServer(scenario);
      assert.match(report.error!, error);
      assert.ok(!report.events.some(([name]) => name === "require" || name === "launchServer"));
    });
  }

  for (const [name, metadata, error] of [
    ["malformed JSON", "{", /Invalid Camoufox installation/],
    ["missing version", '{"release":"beta.24"}', /Invalid version in .*version\.json/],
    ["empty version", '{"version":"","release":"beta.24"}', /Invalid version in .*version\.json/],
    [
      "malformed release",
      '{"version":"135.0","release":"invalid"}',
      /Invalid release in .*version\.json/,
    ],
    [
      "minimum release bound",
      '{"version":"135.0","release":"alpha.1.0"}',
      /Unsupported Camoufox release alpha\.1\.0/,
    ],
    [
      "maximum release bound",
      '{"version":"135.0","release":"1"}',
      /Unsupported Camoufox release 1/,
    ],
  ] as const) {
    it(`rejects Windows metadata with ${name} before resolving Playwright`, () => {
      const report = runServer("windows-internal", {}, "absolute", metadata);
      assert.match(report.error!, error);
      assert.ok(!report.events.some(([name]) => name === "require" || name === "launchServer"));
    });
  }

  it("launches on Windows with a release just above the lower bound", () => {
    const metadata = JSON.stringify({ version: "135.0", release: "alpha.1.1" });
    const report = runServer("windows-internal", {}, "absolute", metadata);
    assert.equal(report.error, undefined);
    assert.ok(report.events.some(([name]) => name === "launchServer"));
  });

  it("launches on Windows with a version suffix when the release is supported", () => {
    const metadata = JSON.stringify({ version: "135.0a1", release: "beta.24" });
    const report = runServer("windows-internal", {}, "absolute", metadata);
    assert.equal(report.error, undefined);
    assert.ok(report.events.some(([name]) => name === "launchServer"));
  });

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
