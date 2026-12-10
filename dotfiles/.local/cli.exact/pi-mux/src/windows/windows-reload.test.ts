import { afterEach, describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOperation } from "../cli-arguments";
import { firstInputDirectory } from "../pane-inventory";
import { platform, platformFor } from "../platform";
import * as locks from "../locks";
import * as mux from "../mux";
import { RestartWaitStatus } from "../restart-wait-status";
import { serverLifecycle } from "../server-lifecycle";
import * as lifecycle from "./windows-lifecycle";
import * as auditModule from "./windows-lifecycle-audit";
import { reloadProcessEnvironment } from "../reload-environment";
import {
  planWindowsReload,
  replaceVerifiedWindowsReloadPane,
  verifyWindowsReloadGroup,
  windowsReloadDispatchEnvironment,
  windowsReloadIsWaiting,
  windowsReloadSnapshotCandidates,
} from "./windows-reload";
import { configureWindowsPiEnvironment, WINDOWS_RIGHT_ENV } from "./windows-launch";
import {
  conversationLaunchKey,
  ticketLaunchKey,
  WindowsLaunchRights,
} from "./windows-launch-rights";
import {
  auditWindowsLifecycle,
  startingConversationId,
  windowsRestartReadiness,
  type WindowsLifecycleAudit,
} from "./windows-lifecycle-audit";
import { WindowsManagement, type WindowsManagementScope } from "./windows-management";
import type { PsmuxQuery } from "./windows-psmux";

const marker = "pi-mux-audit-end";
const instance = "aaaaaaaaaaaaaaaa";
const socket = "/runtime/pi-tmux/server.sock";
const cwd = "/tmp/workspace";
const directories: string[] = [];

it("parses reload launch arguments as a route and right, not a command or environment payload", () => {
  const right = randomUUID();
  const route = {
    name: "active-peer",
    identity: "102:204",
    instance,
    pane: "%7",
    session: "$2",
    id: randomUUID(),
    cwd,
    launchToken: randomUUID(),
    launcher: { pid: 102, creationTime: "204" },
  };
  const argv = [
    "windows-claim-launch",
    right,
    Buffer.from(JSON.stringify(route)).toString("base64"),
  ];
  assert.deepEqual(parseOperation(argv), {
    kind: "windows-claim-launch",
    token: right,
    reload: route,
  });
  const inlineCommand = Buffer.from(JSON.stringify([join(cwd, "node.exe"), "/pi/cli.js"])).toString(
    "base64",
  );
  assert.throws(
    () => parseOperation([...argv.slice(0, 2), inlineCommand, argv[2]!]),
    /Invalid Windows pi launch directory/,
  );
});

it("builds the Windows Pi environment with case-insensitive keys and only generated mux values inherited", () => {
  const literal = "'\" $HOME ; #{pid}\r\n次の行";
  const env = reloadProcessEnvironment(
    {
      PATH: "superseded",
      Path: "new",
      EMPTY: "",
      "NAME WITH SPACE": literal,
      tmux: "caller route",
      PSMUX_TARGET_SESSION: "untrusted caller peer",
      [WINDOWS_RIGHT_ENV]: "should not reach Pi",
      TICKET_DISPATCH_ROLE: "pi",
      TICKET_DISPATCH_PROJECT: "test-project",
      TICKET_DISPATCH_ID: "20260101-000001",
    },
    {
      path: "old",
      OLD_ONLY: "unused",
      ticket_dispatch_id: "wrong-ticket",
      tmux: "old socket,42000,1",
      Tmux_Pane: "%1",
      psmux_target_session: "verified-peer",
      PSMUX_TARGET_FULL: "verified-full-peer",
      psmux_route_warm: "1",
      Term: "xterm-256color",
    },
    true,
  );
  configureWindowsPiEnvironment(env, `${socket},42000,1`);
  assert.deepEqual(env, {
    Path: "new",
    EMPTY: "",
    "NAME WITH SPACE": literal,
    TMUX: `${socket},42000,1`,
    TMUX_PANE: "%1",
    PSMUX_TARGET_SESSION: "verified-peer",
    PSMUX_TARGET_FULL: "verified-full-peer",
    PSMUX_ROUTE_WARM: "1",
    TERM: "xterm-256color",
    PI_HARDWARE_CURSOR: "1",
    TICKET_DISPATCH_ROLE: "pi",
    TICKET_DISPATCH_PROJECT: "test-project",
    TICKET_DISPATCH_ID: "20260101-000001",
  });
});

type PaneSpec = {
  panePid?: number;
  managedId?: string;
  temporary?: string;
  cwd?: string;
  metadata?: { id: string; startup?: "accepted" | "ready"; reloadReadiness?: string };
  launch?: { id: string; pid: number; token?: string; request?: boolean } | "not-json";
  role?: string;
  right?: string;
  state?: "running" | "waiting-user" | null;
  source?: "matching" | "other-token" | "none";
  blocker?: string;
};

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function paneRow(name: string, spec: PaneSpec, index: number, peerPid: number): string {
  const panePid = spec.panePid ?? 57;
  const token = randomUUID();
  const id = spec.metadata?.id ?? spec.managedId ?? "";
  const directory = spec.cwd ?? cwd;
  const metadata = spec.metadata
    ? Buffer.from(
        JSON.stringify({
          id: spec.metadata.id,
          cwd: directory,
          file: `/tmp/sessions/${spec.metadata.id}.jsonl`,
          pid: panePid,
          startup: spec.metadata.startup,
          reloadReadiness: spec.metadata.reloadReadiness,
          token,
        }),
      ).toString("base64")
    : "";
  const state = spec.state
    ? JSON.stringify({ version: 1, sessionId: id, state: spec.state, title: null })
    : "";
  const source = JSON.stringify({
    id,
    socket,
    serverPid: peerPid,
    pane: `%${index}`,
    pid: panePid,
    token: spec.source === "other-token" ? randomUUID() : token,
  });
  const launch =
    spec.launch === undefined || spec.launch === "not-json"
      ? (spec.launch ?? "")
      : JSON.stringify({ ...spec.launch, token: spec.launch.token ?? token });
  return [
    `%${index}`,
    "$1",
    name,
    metadata,
    String(panePid),
    "0",
    "1",
    "1",
    spec.managedId ?? "",
    spec.temporary ?? "",
    directory,
    launch,
    spec.role ?? "",
    spec.right ?? "",
    state,
    source,
    spec.blocker ?? "",
    spec.right ?? "",
  ].join("\t");
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-mux-windows-reload-"));
  directories.push(directory);
  const registryDirectory = join(directory, "registry");
  const storageDirectory = join(registryDirectory, "scope");
  mkdirSync(storageDirectory, { recursive: true });
  writeFileSync(
    join(storageDirectory, "startup.json"),
    JSON.stringify({ version: 1, instance, restored: true, restoring: [] }),
  );
  const scope: WindowsManagementScope = {
    registryDirectory,
    namespace: "mux",
    lockResource: "reload-test",
    claimLockResource: "reload-test-claims",
    storageDirectory,
  };
  const peers = new Map<string, { pid: number; panes: PaneSpec[] }>();
  const add = (name: string, pid: number, panes: PaneSpec[]) => {
    peers.set(name, { pid, panes });
    writeFileSync(join(registryDirectory, `mux__${name}.pid`), `${pid}:${pid * 100}`);
    writeFileSync(join(registryDirectory, `mux__${name}.port`), String(30000 + pid));
  };
  const query: PsmuxQuery = async (argv) => {
    const name = argv[3]?.replace(/^=/, "") ?? "";
    const peer = peers.get(name);
    if (!peer) return { stdout: "", stderr: "can't find session", exitCode: 1 };
    const rows = peer.panes
      .map(
        (spec, index) =>
          `${instance}\t${peer.pid}\t${name}\t$1\t1\t@0\t${peer.panes.length}\t%${index}\t${paneRow(name, spec, index, peer.pid)}\t${marker}\r\n`,
      )
      .join("");
    return { stdout: rows, stderr: "", exitCode: 0 };
  };
  const management = new WindowsManagement(
    { socket, directory, env: {}, query },
    {
      scope,
      queryInstanceRow: async ({ name }) => {
        const peer = peers.get(name);
        if (!peer) throw new Error("Cannot find session");
        return `${peer.pid}\t${instance}\t${name}\t${marker}\r\n`;
      },
      inspectProcess(pid) {
        const peer = [...peers.values()].find((candidate) => candidate.pid === pid);
        return peer
          ? { state: "live", identity: { pid, creationTime: String(pid * 100) } }
          : { state: "ended" };
      },
    },
  );
  return {
    add,
    management,
    audit: async (): Promise<WindowsLifecycleAudit> =>
      await auditWindowsLifecycle(management, "reload"),
    config: {
      socket,
      stateDirectory: directory,
      directory,
      agentDir: directory,
      extension: join(directory, "extension"),
      tmuxConfig: join(directory, "pi.conf"),
      tmux: "tmux",
      env: {},
    },
  };
}

function entryOf(audit: WindowsLifecycleAudit, name: string) {
  const entry = audit.entries.find(({ peer }) => peer.name === name);
  assert.ok(entry, `${name} should have a pane entry`);
  return entry;
}

function progress(targetIds?: string[], initialPanes: ReturnType<typeof initialPane>[] = []) {
  return {
    initialPanes,
    reloaded: new Set<string>(),
    failed: new Set<string>(),
    inFlight: new Map<string, never>(),
    targetIds: targetIds === undefined ? undefined : new Set(targetIds),
  };
}

const initialPane = (panePid: number, session = "$1", peerIdentity = "11:1100") => ({
  session,
  peerIdentity,
  cwd,
  pane: "%0",
  id: managed.managedId!,
  panePid,
});

const dispatched: PaneSpec = {
  metadata: {
    id: "11111111-1111-4111-8111-111111111111",
    startup: "ready",
    reloadReadiness: "drained",
  },
  role: "pi",
  right: randomUUID(),
  state: "waiting-user",
};
const managed: PaneSpec = {
  managedId: "22222222-2222-4222-8222-222222222222",
  metadata: {
    id: "22222222-2222-4222-8222-222222222222",
    startup: "ready",
    reloadReadiness: "drained",
  },
  launch: { id: "22222222-2222-4222-8222-222222222222", pid: 57 },
  right: randomUUID(),
  state: "waiting-user",
};
const temporary: PaneSpec = {
  managedId: "33333333-3333-4333-8333-333333333333",
  temporary: "33333333-3333-4333-8333-333333333333",
  metadata: {
    id: "33333333-3333-4333-8333-333333333333",
    startup: "ready",
    reloadReadiness: "drained",
  },
  launch: { id: "33333333-3333-4333-8333-333333333333", pid: 57 },
  right: randomUUID(),
  state: "waiting-user",
};

it("counts only pi targets and classifies unpublished Windows panes in inventory order", async () => {
  const test = fixture();
  test.add("alpha", 11, [
    { role: "dispatcher" },
    { launch: { id: "starting", pid: 57 } },
    { launch: { id: "blocked", pid: 57 }, blocker: "1" },
    { launch: { id: "wrong-pid", pid: 12 } },
    { right: randomUUID() },
    managed,
  ]);
  assert.deepEqual(windowsRestartReadiness(test.config, await test.audit()), {
    total: 5,
    busy: [
      { id: "starting", state: "startup" },
      { id: "blocked", state: "blocked" },
      { id: "", state: "unpublished" },
      { id: "", state: "unpublished" },
    ],
  });
});

describe("Windows stop launch scope", () => {
  const historicalInstance = "bbbbbbbbbbbbbbbb";
  const paneProcess = { pid: 57, creationTime: "123" };
  const cases = [
    {
      name: "normal stop ignores an unrelated historical result",
      kind: "stop",
      force: false,
      shouldStop: true,
    },
    {
      name: "forced stop ignores a historical record with a reused PID",
      kind: "stop",
      force: true,
      reusedPid: true,
      shouldStop: true,
    },
    {
      name: "forced stop refuses an unresolved current launch",
      kind: "stop",
      force: true,
      current: true,
    },
    {
      name: "forced stop refuses an unresolved launch linked by the pane token",
      kind: "stop",
      force: true,
      paneToken: true,
    },
    {
      name: "forced stop refuses an unresolved launch linked by process identity",
      kind: "stop",
      force: true,
      paneProcess: true,
    },
    { name: "restart still refuses an unrelated historical result", kind: "restart", force: true },
  ] as const;

  for (const scenario of cases) {
    it(scenario.name, async () => {
      const test = fixture();
      const token = randomUUID();
      const entry = "paneToken" in scenario ? { ...managed, right: token } : managed;
      test.add("alpha", 11, [entry]);
      const audit = await test.audit();
      const right = {
        token,
        keys: [conversationLaunchKey(managed.managedId!)],
        basis: { ...audit.basis, instance: "current" in scenario ? instance : historicalInstance },
        requireRestored: true,
        claim: randomUUID(),
        ...("paneProcess" in scenario || "reusedPid" in scenario
          ? {
              state: "spawned",
              completed: true,
              child:
                "reusedPid" in scenario ? { ...paneProcess, creationTime: "122" } : paneProcess,
            }
          : { state: "pending" }),
      };
      const ledger = join(test.management.scope.storageDirectory, "launch-rights.json");
      const contents = JSON.stringify({ version: 2, rights: [right] });
      writeFileSync(ledger, contents);
      const rights = new WindowsLaunchRights({
        path: ledger,
        withClaimLock: async (action) => await action(),
        observeManagement: async () => audit.basis,
        inspectProcess: () => ({ state: "unknown" }),
      });
      const originalWindows = platform.windows;
      platform.windows = true;
      const management = spyOn(mux, "windowsManagement").mockReturnValue(test.management);
      const claim = spyOn(test.management, "createLaunchRights").mockReturnValue(rights);
      const inventory = spyOn(auditModule, "auditWindowsLifecycle").mockResolvedValue(audit);
      const lock = spyOn(locks, "withLock").mockImplementation(
        async (_config, action) => await action(),
      );
      const capture = spyOn(lifecycle, "captureWindowsProcesses").mockReturnValue([paneProcess]);
      const atShutdown = new Error("Reached verified shutdown");
      const stop = spyOn(lifecycle, "stopWindowsPeers").mockRejectedValue(atShutdown);
      try {
        const shouldStop = "shouldStop" in scenario;
        await assert.rejects(
          serverLifecycle(
            { ...test.config, piCommand: () => [] },
            { kind: scenario.kind, force: scenario.force },
          ),
          shouldStop ? atShutdown : /Cannot determine the outcome/,
        );
        assert.equal(stop.mock.calls.length, shouldStop ? 1 : 0);
        assert.equal(readFileSync(ledger, "utf8"), contents);
      } finally {
        for (const spy of [management, claim, inventory, lock, capture, stop]) spy.mockRestore();
        platform.windows = originalWindows;
      }
    });
  }
});

it("reports panes and live starts together without fencing or finalizing on a recheck", async () => {
  const test = fixture();
  const id = "AbC";
  const token = randomUUID();
  test.add("alpha", 11, [
    { ...managed, state: "running" },
    { right: token, launch: { id, pid: 58 }, panePid: 58 },
  ]);
  const busy = await test.audit();
  test.add("alpha", 11, [managed]);
  const ready = await test.audit();
  const launch = {
    token,
    state: "spawned" as const,
    basis: busy.basis,
    completed: false,
    claim: randomUUID(),
    child: { pid: 70, creationTime: "123" },
    keys: [conversationLaunchKey(id)],
    requireRestored: true,
  };
  const observations = [busy, ready, busy, ready, ready, busy];
  const originalWindows = platform.windows;
  platform.windows = true;
  const management = spyOn(mux, "windowsManagement").mockReturnValue(test.management);
  const lock = spyOn(locks, "withLock").mockImplementation(
    async (_config, action) => await action(),
  );
  const audit = spyOn(auditModule, "auditWindowsLifecycle").mockImplementation(async () => {
    const next = observations.shift();
    if (!next) throw new Error("End of observations");
    return next;
  });
  const read = spyOn(WindowsLaunchRights.prototype, "inspectLiveLaunches").mockReturnValue([
    launch,
    {
      ...launch,
      token: randomUUID(),
      child: { pid: 71, creationTime: "124" },
      keys: [conversationLaunchKey("MiXeD")],
    },
    { ...launch, token: randomUUID(), child: { pid: 57, creationTime: "125" } },
    {
      ...launch,
      basis: { ...launch.basis, instance: "bbbbbbbbbbbbbbbb" },
      token: randomUUID(),
      child: { pid: 72, creationTime: "126" },
      keys: [conversationLaunchKey("historical")],
    },
  ]);
  const fence = spyOn(WindowsLaunchRights.prototype, "fenceForStop").mockResolvedValue([]);
  const capture = spyOn(lifecycle, "captureWindowsProcesses")
    .mockReturnValueOnce([])
    .mockReturnValueOnce([{ pid: 57, creationTime: "125" }])
    .mockReturnValueOnce([]);
  const stop = spyOn(lifecycle, "stopWindowsPeers").mockImplementation(
    async (_scope, _audit, _inspect, beforeShutdown) => {
      await beforeShutdown!();
      assert.fail("Inventory changed before shutdown");
    },
  );
  const lines = spyOn(console, "error").mockImplementation(() => {});
  const report = spyOn(RestartWaitStatus.prototype, "report");
  const done = spyOn(RestartWaitStatus.prototype, "done");
  try {
    await assert.rejects(
      serverLifecycle({ ...test.config, piCommand: () => [] }, { kind: "stop", force: false }),
      /End of observations/,
    );
    const expected = {
      total: 3,
      busy: [
        { id: managed.managedId, state: "running" },
        { id, state: "startup" },
        { id: "", state: "startup" },
      ],
    };
    assert.deepEqual(report.mock.calls, [[expected], [expected], [expected]]);
    if (!process.stderr.isTTY)
      assert.deepEqual(lines.mock.calls, [
        [
          `pi-mux: stop: waiting for waiting-user: 3/3 busy:\n  ${managed.managedId} (running)\n  AbC (startup)\n  ? (startup)`,
        ],
      ]);
    assert.equal(read.mock.calls.length, 3);
    assert.equal(fence.mock.calls.length, 2);
    assert.equal(done.mock.calls.length, 1);
  } finally {
    for (const spy of [management, lock, audit, read, fence, capture, stop, lines, report, done])
      spy.mockRestore();
    platform.windows = originalWindows;
  }
});

describe("Windows reload readiness", () => {
  it("does not treat an accepted startup as waiting even with a published waiting-user phase", async () => {
    const test = fixture();
    test.add("alpha", 11, [
      { ...managed, metadata: { id: managed.managedId!, startup: "accepted" } },
    ]);
    assert.deepEqual(windowsRestartReadiness(test.config, await test.audit()), {
      busy: [{ id: managed.managedId, state: "startup" }],
      total: 1,
    });
  });

  it("treats a drained initial-request pi with accepted startup as waiting-user", async () => {
    const id = managed.managedId!;
    for (const [reloadReadiness, expected] of [
      ["drained", { busy: [], total: 1 }],
      ["pending", { busy: [{ id, state: "startup" }], total: 1 }],
    ] as const) {
      const test = fixture();
      test.add("alpha", 11, [
        {
          ...managed,
          launch: { id, pid: 57, request: true },
          metadata: { id, startup: "accepted", reloadReadiness },
        },
      ]);
      assert.deepEqual(windowsRestartReadiness(test.config, await test.audit()), expected);
    }
  });

  it("waits for a pending reload proof only when the launch carried an initial request", async () => {
    const id = managed.managedId!;
    for (const [launch, waiting] of [
      [managed.launch, true],
      [{ id, pid: 57, request: true }, false],
    ] as const) {
      const test = fixture();
      test.add("alpha", 11, [
        { ...managed, launch, metadata: { id, startup: "ready", reloadReadiness: "pending" } },
      ]);
      const audit = await test.audit();
      const entry = entryOf(audit, "alpha");
      assert.deepEqual(planWindowsReload(audit, progress(), id).candidates, [entry]);
      assert.deepEqual(planWindowsReload(audit, progress(), id).rejected, []);
      assert.equal(windowsReloadIsWaiting(test.config, entry), waiting);
      assert.deepEqual(windowsRestartReadiness(test.config, audit), { busy: [], total: 1 });
    }
  });

  it.each([undefined, "unknown"])(
    "excludes only the ID with %s reload proof when the launch carried an initial request",
    async (reloadReadiness) => {
      const test = fixture();
      const id = managed.managedId!;
      test.add("alpha", 11, [
        {
          ...managed,
          launch: { id, pid: 57, request: true },
          metadata: { id, startup: "ready", reloadReadiness },
        },
      ]);
      test.add("beta", 12, [dispatched]);
      const audit = await test.audit();
      const entry = entryOf(audit, "alpha");
      const plan = planWindowsReload(audit, progress());
      assert.equal(entry.pi?.reloadReadiness, undefined);
      assert.equal(windowsReloadIsWaiting(test.config, entry), false);
      assert.deepEqual(windowsRestartReadiness(test.config, audit), { busy: [], total: 2 });
      assert.deepEqual(plan.candidates, [entryOf(audit, "beta")]);
      assert.deepEqual(plan.rejected, [
        { id, reason: "Missing or invalid proof that pi drained its startup input" },
      ]);
      assert.deepEqual(planWindowsReload(audit, progress(), id).rejected, plan.rejected);
    },
  );

  it.each([
    { name: "pending proof", reloadReadiness: "pending", outcome: "wait" },
    { name: "drained proof", reloadReadiness: "drained", outcome: "eligible" },
    {
      name: "drained proof with a launch record but no request flag",
      reloadReadiness: "drained",
      hasLaunchRecord: true,
      outcome: "eligible",
    },
    { name: "missing proof", reloadReadiness: undefined, outcome: "reject" },
    { name: "invalid proof", reloadReadiness: "unknown", outcome: "reject" },
  ])("handles $name for an accepted ticket dispatch", async (scenario) => {
    const test = fixture();
    const id = dispatched.metadata!.id;
    const { reloadReadiness, outcome } = scenario;
    test.add("alpha", 11, [
      {
        ...dispatched,
        ...(scenario.hasLaunchRecord ? { launch: { id, pid: 57 } } : {}),
        metadata: { id, startup: "accepted", reloadReadiness },
      },
    ]);
    const audit = await test.audit();
    const entry = entryOf(audit, "alpha");
    const plan = planWindowsReload(audit, progress(), id);
    assert.deepEqual(plan.candidates, outcome === "reject" ? [] : [entry]);
    assert.deepEqual(
      plan.rejected,
      outcome === "reject"
        ? [{ id, reason: "Missing or invalid proof that pi drained its startup input" }]
        : [],
    );
    assert.equal(windowsReloadIsWaiting(test.config, entry), outcome === "eligible");
  });

  it("allows ready startup without an initial request proof even if the dispatch role remains", async () => {
    const test = fixture();
    const id = managed.managedId!;
    test.add("alpha", 11, [
      { ...managed, metadata: { id, startup: "ready", reloadReadiness: "unknown" } },
    ]);
    const dispatchedId = dispatched.metadata!.id;
    test.add("beta", 12, [
      {
        ...dispatched,
        launch: { id: dispatchedId, pid: 57 },
        metadata: { id: dispatchedId, startup: "ready" },
      },
    ]);
    const audit = await test.audit();
    const alpha = entryOf(audit, "alpha");
    const beta = entryOf(audit, "beta");
    const plan = planWindowsReload(audit, progress());
    assert.deepEqual(plan.candidates, [alpha, beta]);
    assert.deepEqual(plan.rejected, []);
    assert.equal(windowsReloadIsWaiting(test.config, alpha), true);
    assert.equal(windowsReloadIsWaiting(test.config, beta), true);
  });

  it("requires waiting-user and no blocker even with drained reload proof", async () => {
    const test = fixture();
    test.add("alpha", 11, [managed]);
    const entry = entryOf(await test.audit(), "alpha");
    assert.equal(windowsReloadIsWaiting(test.config, entry), true);
    assert.equal(windowsReloadIsWaiting(test.config, { ...entry, state: "" }), false);
    assert.equal(windowsReloadIsWaiting(test.config, { ...entry, owner: "" }), false);
    assert.equal(windowsReloadIsWaiting(test.config, { ...entry, blocker: "1" }), false);
    assert.equal(
      windowsReloadIsWaiting(test.config, {
        ...entry,
        state: JSON.stringify({
          version: 1,
          sessionId: managed.managedId,
          state: "running",
          title: null,
        }),
      }),
      false,
    );
  });

  it("rejects drained reload proof if the waiting-user state source names another launch token", async () => {
    const test = fixture();
    test.add("alpha", 11, [{ ...managed, source: "other-token" }]);
    assert.equal(windowsReloadIsWaiting(test.config, entryOf(await test.audit(), "alpha")), false);
  });
});

describe("Windows reload identification", () => {
  it("identifies dispatched, managed, and temporary pi by their published metadata alone", async () => {
    const test = fixture();
    test.add("alpha", 11, [dispatched]);
    test.add("beta", 12, [managed]);
    test.add("gamma", 13, [temporary]);
    const audit = await test.audit();

    assert.deepEqual(
      audit.ownership.map(({ session: { id } }) => id),
      [managed.managedId, temporary.managedId],
    );
    assert.deepEqual(
      audit.entries.map(({ temporary: isTemporary }) => isTemporary),
      [false, false, true],
    );
    const plan = planWindowsReload(audit, progress());
    assert.deepEqual(
      plan.candidates.map(({ pi }) => pi?.id).sort(),
      [dispatched.metadata!.id, managed.managedId, temporary.managedId].sort(),
    );
    assert.deepEqual(plan.rejected, []);
    assert.deepEqual(plan.starting, []);
  });

  it("narrows a targeted reload to the requested conversation", async () => {
    const test = fixture();
    test.add("alpha", 11, [dispatched]);
    test.add("beta", 12, [managed]);
    const plan = planWindowsReload(await test.audit(), progress(), dispatched.metadata!.id);
    assert.deepEqual(
      plan.candidates.map(({ peer }) => peer.name),
      ["alpha"],
    );
    assert.deepEqual(
      plan.running.map(({ peer }) => peer.name),
      ["alpha"],
    );
    assert.deepEqual(plan.confirmed, [dispatched.metadata!.id]);
  });

  it("waits for a starting pi that its launch record identifies by ID, pane PID, and token", async () => {
    const test = fixture();
    const starting: PaneSpec = {
      managedId: managed.managedId,
      launch: { id: managed.managedId!, pid: 57, token: randomUUID() },
      right: randomUUID(),
    };
    test.add("alpha", 11, [starting]);
    test.add("beta", 12, [{ launch: { id: managed.managedId!, pid: 999, token: randomUUID() } }]);
    test.add("gamma", 13, [{ launch: "not-json" }]);
    const audit = await test.audit();

    assert.ok(audit.entries.every(({ pi }) => pi === undefined));
    assert.equal(startingConversationId(entryOf(audit, "alpha")), managed.managedId);
    assert.equal(startingConversationId(entryOf(audit, "beta")), undefined);
    assert.equal(startingConversationId(entryOf(audit, "gamma")), undefined);
    const plan = planWindowsReload(audit, progress());
    assert.deepEqual(
      plan.starting.map(({ peer }) => peer.name),
      ["alpha"],
    );
    assert.deepEqual(plan.candidates, []);
    assert.deepEqual(plan.confirmed, [managed.managedId]);
  });

  it("does not exclude a published pi merely because it has no launch record or right", async () => {
    const test = fixture();
    const manual: PaneSpec = {
      metadata: dispatched.metadata,
      state: "waiting-user",
    };
    test.add("alpha", 11, [manual]);
    const audit = await test.audit();
    const entry = entryOf(audit, "alpha");
    assert.equal(entry.launch, "");
    assert.equal(entry.right, "");

    const plan = planWindowsReload(audit, progress());
    assert.deepEqual(plan.candidates, [entry]);
    assert.deepEqual(plan.rejected, []);
  });

  it("rejects a pane that shares its session with another pane", async () => {
    const test = fixture();
    test.add("alpha", 11, [
      dispatched,
      { panePid: 58, launch: { id: "other", pid: 58, token: randomUUID() } },
    ]);
    const plan = planWindowsReload(await test.audit(), progress());
    assert.deepEqual(plan.candidates, []);
    assert.deepEqual(
      plan.rejected.map(({ id, reason }) => ({ id, reason })),
      [
        {
          id: dispatched.metadata!.id,
          reason: "Cannot replace only the target pane in a session with several panes",
        },
      ],
    );
  });

  it("rejects several live pi that claim the same conversation, naming a cwd conflict when present", async () => {
    const test = fixture();
    test.add("alpha", 11, [dispatched]);
    test.add("beta", 12, [dispatched]);
    const plan = planWindowsReload(await test.audit(), progress());
    assert.deepEqual(plan.candidates, []);
    assert.deepEqual(plan.rejected, [
      {
        id: dispatched.metadata!.id,
        reason: "Multiple pi processes or owners match the conversation ID",
      },
    ]);

    const conflict = fixture();
    conflict.add("alpha", 11, [dispatched]);
    conflict.add("beta", 12, [{ ...dispatched, cwd: "/tmp/other" }]);
    const conflicting = planWindowsReload(await conflict.audit(), progress());
    assert.deepEqual(conflicting.rejected, [
      {
        id: dispatched.metadata!.id,
        reason: `Conflicting working directories for conversation ${dispatched.metadata!.id}`,
      },
    ]);
  });

  it("reports a confirmed target that can no longer be seen as running or starting", async () => {
    const test = fixture();
    test.add("alpha", 11, [managed]);
    const plan = planWindowsReload(await test.audit(), progress([dispatched.metadata!.id]));
    assert.deepEqual(plan.vanished, [dispatched.metadata!.id]);
    assert.deepEqual(plan.confirmed, []);
  });

  it("treats a confirmed target whose pane process was replaced by a peer as reloaded, not vanished", async () => {
    const test = fixture();
    test.add("alpha", 11, [
      {
        ...managed,
        panePid: 58,
        metadata: { id: managed.managedId!, startup: "ready" },
        launch: { id: managed.managedId!, pid: 58 },
      },
    ]);
    const plan = planWindowsReload(
      await test.audit(),
      progress([managed.managedId!], [initialPane(57)]),
    );
    assert.deepEqual(plan.replaced, [managed.managedId]);
    assert.deepEqual(plan.vanished, []);
    assert.deepEqual(plan.candidates, []);
  });

  it("keeps an initial starting target but excludes conversations first seen after reload began", async () => {
    const test = fixture();
    const starting = { ...managed, metadata: undefined, state: undefined };
    test.add("alpha", 11, [starting]);
    const initial = planWindowsReload(await test.audit(), progress());
    assert.deepEqual(initial.confirmed, [managed.managedId]);

    test.add("alpha", 11, [managed]);
    test.add("beta", 12, [dispatched]);
    test.add("gamma", 13, [{ ...temporary, metadata: undefined, state: undefined }]);
    const audit = await test.audit();
    const plan = planWindowsReload(audit, progress(initial.confirmed));
    assert.deepEqual(plan.running, [entryOf(audit, "alpha")]);
    assert.deepEqual(plan.candidates, [entryOf(audit, "alpha")]);
    assert.deepEqual(plan.starting, []);
    assert.deepEqual(plan.vanished, []);
  });

  it("does not add a target when the initial reload scope was empty", async () => {
    const test = fixture();
    test.add("alpha", 11, [managed]);
    const plan = planWindowsReload(await test.audit(), progress([]));
    assert.deepEqual(plan.running, []);
    assert.deepEqual(plan.candidates, []);
  });
});

const paths = {
  node: "C:\\Node\\node.exe",
  cli: "C:\\Pi CLI\\cli.js",
  wrapper: "C:\\Tools\\pi-mux.exe",
};
const piProcess = {
  pid: 57,
  parent: 11,
  executable: paths.node,
  command: `"${paths.node}" "${paths.cli}"`,
};
const peerProcess = { pid: 11, parent: 1, executable: "C:\\Tools\\tmux.exe", command: null };
const directGroup = { peerPid: 11, panePid: 57, piPid: 57 };

it("replaces Windows Pi regardless of its direct children", () => {
  const children = [
    {
      pid: 58,
      parent: piProcess.pid,
      executable: "C:\\Private\\shell\u009b.exe",
      command: "shell.exe --private-argument",
    },
    { pid: 59, parent: piProcess.pid, executable: null, command: "unknown.exe --private-argument" },
  ];
  assert.deepEqual(
    verifyWindowsReloadGroup([peerProcess, piProcess, ...children], directGroup, paths),
    [57],
  );
});

function replacementPaneFields(
  entry: WindowsLifecycleAudit["entries"][number],
  { metadata = entry.pi!.metadata, blocker = "", dispatchRouting = ["", "", ""] } = {},
): string[] {
  const pane = entry.pi!;
  return [
    pane.session,
    String(pane.panePid),
    "0",
    "1",
    "1",
    entry.observedId,
    entry.observedTemporary,
    entry.observedCwd,
    metadata,
    entry.launch!,
    entry.right!,
    entry.inheritedRight,
    entry.state!,
    entry.owner!,
    blocker,
    ...dispatchRouting,
  ];
}

it("reaches the final replacement callback with exact drained proof despite legacy startup accepted", async () => {
  const test = fixture();
  test.add("alpha", 11, [
    {
      launch: { id: dispatched.metadata!.id, pid: 57, request: true },
      metadata: { ...dispatched.metadata!, startup: "accepted" },
      state: "waiting-user",
    },
  ]);
  const entry = entryOf(await test.audit(), "alpha");
  const pane = entry.pi!;
  assert.deepEqual(windowsRestartReadiness(test.config, await test.audit()), {
    busy: [],
    total: 1,
  });
  const calls: string[] = [];
  const identities = [{ pid: 57, creationTime: "5700" }];
  const replaced = await replaceVerifiedWindowsReloadPane(
    test.config,
    { entry, pane, temporary: false },
    {
      dispatchRouting: ["", "", ""],
      async verifyProcesses() {
        calls.push("group");
        assert.deepEqual(
          verifyWindowsReloadGroup([peerProcess, piProcess], directGroup, paths),
          [57],
        );
        return identities;
      },
      async readPane(fields) {
        calls.push("pane");
        assert.equal(fields[8], "@pi-tmux-session");
        assert.ok(fields.includes("PI_TMUX_SESSION_ID"));
        return replacementPaneFields(entry);
      },
      isPresent(identity) {
        calls.push("identity");
        return identity === identities[0];
      },
      async replace() {
        calls.push("respawn");
      },
    },
  );
  assert.equal(replaced, true);
  assert.deepEqual(calls, ["group", "pane", "identity", "respawn"]);
});

it.each([
  {
    name: "proof is pending in both reads",
    selected: "pending",
    final: { reloadReadiness: "pending" },
  },
  { name: "proof becomes absent", selected: "drained", final: { reloadReadiness: undefined } },
  { name: "proof becomes pending", selected: "drained", final: { reloadReadiness: "pending" } },
  {
    name: "raw metadata changes without losing the proof",
    selected: "drained",
    final: { warm: true },
  },
])("does not call replacement when $name", async ({ selected, final }) => {
  const test = fixture();
  test.add("alpha", 11, [
    {
      launch: { id: dispatched.metadata!.id, pid: 57, request: true },
      metadata: { ...dispatched.metadata!, reloadReadiness: selected },
      state: "waiting-user",
    },
  ]);
  const entry = entryOf(await test.audit(), "alpha");
  const pane = entry.pi!;
  const raw = JSON.parse(Buffer.from(pane.metadata, "base64").toString("utf8"));
  const metadata = Buffer.from(JSON.stringify({ ...raw, ...final })).toString("base64");
  const replaced = await replaceVerifiedWindowsReloadPane(
    test.config,
    { entry, pane, temporary: false },
    {
      dispatchRouting: ["", "", ""],
      async verifyProcesses() {
        return [{ pid: pane.pid, creationTime: "5700" }];
      },
      async readPane() {
        return replacementPaneFields(entry, { metadata });
      },
      isPresent: () => true,
      async replace() {
        assert.fail("Must not replace a pane without the exact selected drained proof");
      },
    },
  );
  assert.equal(replaced, false);
});

it("waits if persistent first input appears during the last pane read", async () => {
  const test = fixture();
  test.add("alpha", 11, [managed]);
  const entry = entryOf(await test.audit(), "alpha");
  const pane = entry.pi!;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = test.config.stateDirectory;
  try {
    const directory = firstInputDirectory(test.config.stateDirectory, pane.id);
    assert.ok(directory);
    assert.equal(windowsReloadIsWaiting(test.config, entry), true);
    const replaced = await replaceVerifiedWindowsReloadPane(
      test.config,
      { entry, pane, temporary: false },
      {
        dispatchRouting: ["", "", ""],
        async verifyProcesses() {
          return [{ pid: pane.pid, creationTime: "5700" }];
        },
        async readPane() {
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          writeFileSync(
            join(directory, "context.json"),
            JSON.stringify({
              id: pane.id,
              cwd: pane.cwd,
              request: randomUUID(),
            }),
            { mode: 0o600 },
          );
          writeFileSync(join(directory, "text"), "unconsumed input", { mode: 0o600 });
          return replacementPaneFields(entry);
        },
        isPresent: () => true,
        async replace() {
          assert.fail("Must not replace a pane with unresolved first input");
        },
      },
    );
    assert.equal(replaced, false);
    assert.equal(windowsReloadIsWaiting(test.config, entry), false);
    rmSync(join(directory, "text"));
    assert.equal(windowsReloadIsWaiting(test.config, entry), true);
  } finally {
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
  }
});

it("does not call the replacement when a blocker arrives in the last pane read", async () => {
  const test = fixture();
  test.add("alpha", 11, [{ metadata: dispatched.metadata, state: "waiting-user" }]);
  const entry = entryOf(await test.audit(), "alpha");
  const pane = entry.pi!;
  const replaced = await replaceVerifiedWindowsReloadPane(
    test.config,
    { entry, pane, temporary: false },
    {
      dispatchRouting: ["", "", ""],
      async verifyProcesses() {
        return [{ pid: pane.pid, creationTime: "5700" }];
      },
      async readPane() {
        return replacementPaneFields(entry, { blocker: "1" });
      },
      isPresent: () => true,
      async replace() {
        assert.fail("Must not respawn a blocked pane");
      },
    },
  );
  assert.equal(replaced, false);
});

it("preserves verified Windows ticket routing without manufacturing ticket ownership", () => {
  const id = dispatched.metadata!.id;
  const project = "Project";
  const ticketId = "20261124-120000";
  const routing = ["pi", project, ticketId];
  const keys = [ticketLaunchKey(project, ticketId)];

  assert.deepEqual(windowsReloadDispatchEnvironment(id, "pi", routing, keys), {
    TICKET_DISPATCH_ROLE: "pi",
    TICKET_DISPATCH_PROJECT: project,
    TICKET_DISPATCH_ID: ticketId,
  });
  assert.throws(
    () => windowsReloadDispatchEnvironment(id, "pi", routing, [conversationLaunchKey(id)]),
    /does not match the verified launch keys/,
  );
  assert.throws(
    () => windowsReloadDispatchEnvironment(id, "", ["", "", ""], keys),
    /Cannot verify the Windows ticket dispatch routing/,
  );
});

it("refuses replacement if the ticket routing changes before mutation", async () => {
  const test = fixture();
  test.add("alpha", 11, [dispatched]);
  const entry = entryOf(await test.audit(), "alpha");
  const pane = entry.pi!;
  const dispatchRouting = ["pi", "Project", "20261124-120000"];
  await assert.rejects(
    replaceVerifiedWindowsReloadPane(
      test.config,
      { entry, pane, temporary: false },
      {
        dispatchRouting,
        async verifyProcesses() {
          return [{ pid: pane.pid, creationTime: "5700" }];
        },
        async readPane(fields) {
          assert.deepEqual(fields.slice(-3), [
            "TICKET_DISPATCH_ROLE",
            "TICKET_DISPATCH_PROJECT",
            "TICKET_DISPATCH_ID",
          ]);
          return replacementPaneFields(entry, {
            dispatchRouting: ["pi", "Project", "20261124-120001"],
          });
        },
        isPresent: () => true,
        async replace() {
          assert.fail("Must not replace a pane after its ticket ownership changed");
        },
      },
    ),
    /ticket dispatch routing changed/,
  );
});

it("requires a receipt and a known wrapper with only the attributed child", () => {
  const right = randomUUID();
  const wrapper = {
    pid: 40,
    parent: 11,
    executable: paths.wrapper,
    command: `"${paths.wrapper}" windows-claim-launch ${right} payload`,
  };
  const child = { ...piProcess, parent: wrapper.pid };
  const target = { ...directGroup, panePid: wrapper.pid, verifiedRight: right };
  assert.deepEqual(
    verifyWindowsReloadGroup([peerProcess, wrapper, child], target, paths),
    [40, 57],
  );
  assert.throws(
    () =>
      verifyWindowsReloadGroup(
        [peerProcess, wrapper, child],
        { ...target, verifiedRight: undefined },
        paths,
      ),
    /unverified Windows pane parent/,
  );
  assert.throws(() => verifyWindowsReloadGroup([peerProcess, wrapper, piProcess], target, paths), {
    message: "Cannot replace pi without affecting other Windows processes",
  });
  const other = {
    pid: 58,
    parent: wrapper.pid,
    executable: "C:\\Private\\worker.exe",
    command: null,
  };
  assert.throws(
    () => verifyWindowsReloadGroup([peerProcess, wrapper, child, other], target, paths),
    {
      message:
        'Cannot replace pi without affecting other Windows processes (pane process has multiple direct children; observed non-Pi children: PID 58, process "worker.exe")',
    },
  );
  assert.throws(
    () =>
      verifyWindowsReloadGroup(
        [
          peerProcess,
          wrapper,
          { ...child, parent: peerProcess.pid },
          other,
          { ...other, pid: 59, executable: paths.wrapper },
        ],
        target,
        paths,
      ),
    {
      message:
        'Cannot replace pi without affecting other Windows processes (pane process has multiple direct children; observed non-Pi children: PID 58, process "worker.exe"; PID 59, process "pi-mux.exe")',
    },
  );
  assert.throws(
    () =>
      verifyWindowsReloadGroup(
        [peerProcess, wrapper, child],
        { ...target, verifiedRight: randomUUID() },
        paths,
      ),
    /assigned launch right/,
  );
  const shell = {
    pid: 39,
    parent: 11,
    executable: "C:\\Tools\\powershell.exe",
    command: "powershell.exe -NoLogo",
  };
  const nested = { ...wrapper, parent: shell.pid };
  const shellTarget = { ...target, panePid: shell.pid };
  assert.throws(
    () => verifyWindowsReloadGroup([peerProcess, shell, nested, child, other], shellTarget, paths),
    { message: "Cannot verify the Windows pi wrapper and its only child" },
  );
  const script = `& '${paths.wrapper}' 'windows-claim-launch' '${right}' 'payload'; exit $LASTEXITCODE`;
  const encodedScript = Buffer.from(script, "utf16le").toString("base64");
  const ownedShell = {
    ...shell,
    command: `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedScript}`,
  };
  assert.throws(
    () =>
      verifyWindowsReloadGroup([peerProcess, ownedShell, nested, piProcess], shellTarget, paths),
    { message: "Cannot verify the Windows pi wrapper and its only child" },
  );
  assert.deepEqual(
    verifyWindowsReloadGroup([peerProcess, ownedShell, nested, child], shellTarget, paths),
    [39, 40, 57],
  );
});

it.each(["compiled", "source"])(
  "verifies an initial-request launch only with matching PowerShell and wrapper ownership (%s)",
  (launchMode) => {
    const right = randomUUID();
    const invocation =
      launchMode === "compiled" ? [paths.wrapper] : [paths.wrapper, "C:\\Pi Mux\\main.ts"];
    const windows = platformFor("win32");
    function shellFor(operation: string, token: string) {
      const launch = windows.newSessionLaunch([...invocation, operation, token], {}, ["TEST_ENV"]);
      const [executable, ...flags] = windows.tmuxPaneCommand(launch.paneCommand);
      return {
        pid: 39,
        parent: 11,
        executable: executable!,
        command: `"${executable}" ${flags.join(" ")}`,
      };
    }
    const shell = shellFor("claim-initial-request", right);
    const wrapper = {
      pid: 40,
      parent: shell.pid,
      executable: paths.wrapper,
      command: [...invocation, "claim-initial-request", right].map((arg) => `"${arg}"`).join(" "),
    };
    const child = { ...piProcess, parent: wrapper.pid };
    const target = { ...directGroup, panePid: shell.pid, verifiedRight: right };
    assert.deepEqual(
      verifyWindowsReloadGroup([peerProcess, shell, wrapper, child], target, paths),
      [shell.pid, wrapper.pid, child.pid],
    );
    for (const [reason, invalidShell, invalidWrapper] of [
      ["wrong shell operation", shellFor("windows-claim-launch", right), wrapper],
      ["wrong shell right", shellFor("claim-initial-request", randomUUID()), wrapper],
      [
        "wrong wrapper right",
        shell,
        { ...wrapper, command: wrapper.command.replace(right, randomUUID()) },
      ],
      ["wrong wrapper executable", shell, { ...wrapper, executable: paths.node }],
    ] as const) {
      assert.throws(
        () =>
          verifyWindowsReloadGroup(
            [peerProcess, invalidShell, invalidWrapper, child],
            target,
            paths,
          ),
        /wrapper and its only child/,
        reason,
      );
    }
    assert.throws(
      () =>
        verifyWindowsReloadGroup(
          [peerProcess, shell, wrapper, child, { ...child, pid: 58 }],
          target,
          paths,
        ),
      {
        message:
          'Cannot verify the Windows pi wrapper and its only child (launch wrapper has multiple direct children; observed non-Pi children: PID 58, process "node.exe")',
      },
    );
    assert.throws(
      () =>
        verifyWindowsReloadGroup(
          [peerProcess, { ...wrapper, parent: peerProcess.pid }, child],
          { ...target, panePid: wrapper.pid },
          paths,
        ),
      /assigned launch right/,
    );
  },
);

it("rejects a conflicting cwd before recognizing any replaced target", async () => {
  const test = fixture();
  const id = managed.managedId!;
  test.add("alpha", 11, [{ ...managed, panePid: 58, launch: { id, pid: 58 } }]);
  test.add("beta", 12, [{ ...managed, cwd: "/tmp/elsewhere" }]);
  test.add("gamma", 13, [temporary]);
  const plan = planWindowsReload(
    await test.audit(),
    progress([id, temporary.managedId!], [initialPane(57)]),
  );
  assert.deepEqual(plan.replaced, []);
  assert.deepEqual(plan.rejected, [
    { id, reason: `Conflicting working directories for conversation ${id}` },
  ]);
  assert.deepEqual(
    plan.candidates.map(({ pi }) => pi?.id),
    [temporary.managedId],
  );
});

it("does not mistake the same numeric pane in another peer for a completed replacement", async () => {
  const test = fixture();
  test.add("alpha", 11, [managed]);
  const plan = planWindowsReload(
    await test.audit(),
    progress([managed.managedId!], [initialPane(58, "$1", "12:1200")]),
  );
  assert.deepEqual(plan.replaced, []);
  assert.equal(plan.candidates.length, 1);
});

it("preserves a saved candidate when an unrelated ID has both temporary and normal owners", async () => {
  const test = fixture();
  const id = temporary.managedId!;
  test.add("alpha", 11, [temporary]);
  test.add("beta", 12, [{ ...temporary, temporary: "" }]);
  const saved = { id, cwd: "/tmp/saved" };
  const target = { id: managed.managedId!, cwd };
  const candidates = windowsReloadSnapshotCandidates(await test.audit(), [saved], {
    pane: target,
    temporary: false,
  });
  assert.deepEqual(candidates, [saved, target]);
});

it.each([false, true])(
  "refuses a saved cwd conflict and preserves it during another reload (temporary=%s)",
  async (isTemporary) => {
    const test = fixture();
    const spec = isTemporary ? temporary : managed;
    const saved = { id: spec.managedId!, cwd: "/tmp/saved" };
    const conflicting = { id: saved.id, cwd };
    const other = { id: dispatched.metadata!.id, cwd };
    test.add("alpha", 11, [spec]);
    test.add("beta", 12, [dispatched]);
    const audit = await test.audit();

    assert.equal(
      windowsReloadSnapshotCandidates(audit, [saved], {
        pane: conflicting,
        temporary: isTemporary,
      }),
      undefined,
    );
    assert.deepEqual(
      windowsReloadSnapshotCandidates(audit, [saved], {
        pane: other,
        temporary: false,
      }),
      [saved, other],
    );
  },
);

it("retains a refused snapshot candidate if its conflicting live pane vanishes", async () => {
  const test = fixture();
  const saved = { id: managed.managedId!, cwd: "/tmp/saved" };
  const other = { id: dispatched.metadata!.id, cwd };
  test.add("beta", 12, [dispatched]);
  assert.deepEqual(
    windowsReloadSnapshotCandidates(
      await test.audit(),
      [saved],
      { pane: other, temporary: false },
      new Set([saved.id]),
    ),
    [saved, other],
  );
});

it("rejects permanent session ownership contradictions without dropping other IDs", async () => {
  const test = fixture();
  const id = dispatched.metadata!.id;
  test.add("alpha", 11, [{ ...dispatched, managedId: "bad id" }]);
  test.add("beta", 12, [managed]);
  const plan = planWindowsReload(await test.audit(), progress());
  assert.deepEqual(plan.rejected, [
    { id, reason: "Published pi contradicts Windows session ownership" },
  ]);
  assert.deepEqual(
    plan.candidates.map(({ pi }) => pi?.id),
    [managed.managedId],
  );
});

it("does not call replacement if the pane process identity is reused after group verification", async () => {
  const test = fixture();
  test.add("alpha", 11, [{ metadata: dispatched.metadata, state: "waiting-user" }]);
  const entry = entryOf(await test.audit(), "alpha");
  const pane = entry.pi!;
  await assert.rejects(
    replaceVerifiedWindowsReloadPane(
      test.config,
      { entry, pane, temporary: false },
      {
        dispatchRouting: ["", "", ""],
        async verifyProcesses() {
          return [{ pid: pane.pid, creationTime: "5700" }];
        },
        async readPane() {
          return replacementPaneFields(entry);
        },
        isPresent: () => false,
        async replace() {
          assert.fail("Must not replace a reused process identity");
        },
      },
    ),
    /process group changed before replacement/,
  );
});
