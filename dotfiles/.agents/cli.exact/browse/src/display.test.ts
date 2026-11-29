import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveHeadless } from "./display";

function runDisplay(scenario: string, env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(join(tmpdir(), "browse-display-contract-"));
  try {
    const child = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "fixtures/display-lifecycle.ts"), scenario],
      {
        env: { ...process.env, ...env, XDG_CACHE_HOME: root },
        timeout: 5000,
      },
    );
    assert.equal(child.exitCode, 0, child.stderr.toString());
    return {
      ...JSON.parse(child.stdout.toString().trim().split("\n").at(-1)!),
      stderr: child.stderr.toString(),
    } as {
      events: any[][];
      error?: string;
      now: number;
      stderr: string;
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("server display mode", () => {
  for (const platform of ["linux", "darwin", "win32"] as const) {
    for (const value of [undefined, "invalid", "0", "1"]) {
      it(`resolves CAMOUFOX_HEADLESS=${value} on ${platform}`, () => {
        assert.equal(
          resolveHeadless({ CAMOUFOX_HEADLESS: value }, platform),
          platform === "win32" || value === "1",
        );
      });
    }
  }
});

describe("headed helper processes", () => {
  it("starts both detached helpers in order when VNC is requested at startup", () => {
    const report = runDisplay("start", { WAYLAND_DISPLAY: "wayland-0" });
    assert.equal(report.error, undefined);
    const launches = report.events.filter(([name]) => name === "spawn");
    assert.deepEqual(
      launches.map((event) => event[1]),
      ["Xvfb", "x11vnc"],
    );
    assert.equal(launches[0]?.[3].waylandDisplay, "wayland-0");
    assert.equal(launches[1]?.[3].waylandDisplay, undefined);
    assert.deepEqual(launches[0]?.[2], [":99", "-screen", "0", "1920x1080x24"]);
    assert.deepEqual(launches[1]?.[2], [
      "-display",
      ":99",
      "-localhost",
      "-rfbport",
      "5900",
      "-forever",
      "-nopw",
      "-deny_all",
    ]);
    for (const launch of launches) {
      assert.equal(launch[3].detached, true);
      assert.equal(launch[3].stdio[0], "ignore");
      assert.equal(launch[3].stdio[1], launch[3].stdio[2]);
    }
    assert.equal(report.events.filter(([name]) => name === "unref").length, 2);
    assert.ok(
      report.events.findIndex(([name]) => name === "wait") <
        report.events.findIndex(([name, command]) => name === "spawn" && command === "x11vnc"),
    );
  });

  it("reuses an existing display and VNC listener", () => {
    const report = runDisplay("existing");
    assert.equal(report.error, undefined);
    assert.deepEqual(
      report.events.filter(([name]) => name === "spawn"),
      [],
    );
  });

  it.skipIf(process.platform !== "linux")(
    "recognizes a Linux abstract X11 socket without a filesystem socket",
    () => {
      const report = runDisplay("abstract");
      assert.equal(
        report.events.filter(([name, command]) => name === "spawn" && command === "Xvfb").length,
        0,
      );
    },
  );

  it("warns and continues when x11vnc is unavailable", () => {
    const report = runDisplay("missing-vnc");
    assert.equal(report.error, undefined);
    assert.match(report.stderr, /x11vnc not on PATH/);
    assert.equal(
      report.events.filter(([name, command]) => name === "spawn" && command === "x11vnc").length,
      0,
    );
  });

  it("abandons Xvfb startup when its socket does not appear within ten seconds", () => {
    const report = runDisplay("timeout");
    assert.match(report.error!, /did not appear within 10s/);
    assert.ok(report.now >= 10000 && report.now <= 10100);
    assert.equal(
      report.events.filter(([name, command]) => name === "spawn" && command === "x11vnc").length,
      0,
    );
  });
});

describe.skipIf(process.platform !== "linux")("Linux VNC handoff", () => {
  it("waits for a denied-by-default localhost server before opening VNC", () => {
    const report = runDisplay("handoff-start", { WAYLAND_DISPLAY: "wayland-0" });
    assert.equal(report.error, undefined);
    const events = report.events.filter(([, command]) => command !== "pgrep");
    assert.deepEqual(
      events.map(([name]) => name),
      ["spawn", "unref", "wait", "destroy", "request", "request"],
    );
    const [, executable, args, options] = events[0]!;
    assert.equal(executable, "x11vnc");
    assert.deepEqual(args, [
      "-display",
      ":99",
      "-localhost",
      "-rfbport",
      "5900",
      "-forever",
      "-nopw",
      "-deny_all",
    ]);
    assert.equal(options.detached, true);
    assert.equal(options.waylandDisplay, undefined);
    assert.deepEqual(events.at(-1), [
      "request",
      "x11vnc",
      ["-display", ":99", "-sync", "-R", "nodeny"],
    ]);
  });

  for (const scenario of [
    "handoff-headless",
    "handoff-orphan",
    "handoff-endpoint-mismatch",
    "handoff-other-xserver",
  ]) {
    it(`does not start VNC for ${scenario} even with a live X11 socket`, () => {
      const report = runDisplay(scenario);
      assert.match(report.error!, /No local headed Camoufox/);
      assert.ok(!report.events.some(([, command]) => command === "x11vnc"));
    });
  }

  for (const scenario of ["handoff-nonlocal", "handoff-nonlocal-ipv6", "handoff-other-port"]) {
    it(`does not admit clients for ${scenario}`, () => {
      const report = runDisplay(scenario);
      assert.match(report.error!, /not listening on localhost:5900 only/);
      assert.deepEqual(
        report.events.filter(([name]) => name === "request"),
        [["request", "x11vnc", ["-display", ":99", "-Q", "pid"]]],
      );
    });
  }

  it("retries while the port is open but the VNC control channel is not ready", () => {
    const report = runDisplay("handoff-control-delayed");
    assert.equal(report.error, undefined);
    const requests = report.events.filter(
      ([name, command]) => name === "request" && command === "x11vnc",
    );
    assert.deepEqual(
      requests.map(([, , args]) => args.at(-2)),
      ["-Q", "-Q", "-R"],
    );
  });

  it("starts VNC after navigating to the Twitter login page", () => {
    const report = runDisplay("handoff-login");
    assert.equal(report.error, undefined);
    assert.match(report.stderr, /VNC access is open/);
    const navigation = report.events.findIndex(
      ([name, args]) => name === "playwright" && args[0] === "open",
    );
    const startup = report.events.findIndex(
      ([name, command]) => name === "spawn" && command === "x11vnc",
    );
    const admission = report.events.findIndex(
      ([name, command, args]) =>
        name === "request" && command === "x11vnc" && args.at(-1) === "nodeny",
    );
    assert.deepEqual(report.events[navigation], ["playwright", ["open", "https://x.com/login"]]);
    assert.ok(startup > navigation && admission > startup);
  });

  it("continues waiting for login when VNC cannot start", () => {
    const report = runDisplay("handoff-login-missing-vnc");
    assert.equal(report.error, undefined);
    assert.match(report.stderr, /Could not open VNC access/);
    assert.ok(
      report.events.some(([name, args]) => name === "playwright" && args[0] === "run-code"),
    );
  });

  for (const [scenario, expectedError] of [
    ["handoff-missing-vnc", /not on PATH/],
    ["handoff-exited", /exited before it could start/],
    ["handoff-timeout", /did not start listening/],
  ] as const) {
    it(`does not admit clients after ${scenario}`, () => {
      const report = runDisplay(scenario);
      assert.match(report.error!, expectedError);
      assert.ok(
        !report.events.some(([name, command]) => name === "request" && command === "x11vnc"),
      );
    });
  }
});
