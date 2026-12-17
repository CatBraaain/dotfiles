import { afterEach, describe, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import {
  appendDispatchDiagnostic,
  buildPrompt,
  dispatcherName,
  withDispatcherLock,
  dispatchDiagnosticLogName,
  DispatchInventoryUnavailable,
  DispatchLockBusy,
  parseDispatchArgs,
  parseDispatchInventory,
  planTick,
  run,
  sessionName,
  type DispatchDiagnostic,
  type RunDeps,
  type TicketSnapshot,
} from "./dispatch";
import { isStoreName } from "./store";

async function runTicks(
  count: number,
  deps: Omit<RunDeps, "sleepMs"> & Partial<Pick<RunDeps, "sleepMs">>,
) {
  const stop = new Error("end of test");
  let ticks = 0;
  await assert.rejects(
    run({
      ...deps,
      async sleepMs(ms) {
        if (++ticks === count) throw stop;
        await deps.sleepMs?.(ms);
      },
    }),
    (error) => error === stop,
  );
}

describe("dispatch inventory", () => {
  it("reads opaque generation and instance IDs and rejects malformed or duplicate rows", () => {
    const generation = "opaque:generation";
    const row = {
      name: "prior 調査 session",
      project: "a",
      ticketId: "20260626-123456",
      created: 17,
    };
    const session = { ...row, instanceId: "opaque:ID" };
    function inventory(sessions: unknown[], server = generation): string {
      return JSON.stringify({ generation: server, sessions });
    }
    assert.deepEqual(parseDispatchInventory(inventory([session])), {
      generation,
      sessions: [session],
    });
    assert.deepEqual(parseDispatchInventory(inventory([], "")), { generation: "", sessions: [] });
    for (const invalid of [
      row,
      { ...row, session: "$2" },
      { ...row, instanceId: "" },
      { name: "other" },
    ])
      assert.throws(() => parseDispatchInventory(inventory([invalid])), /Malformed/);
    assert.throws(
      () => parseDispatchInventory(inventory([session, { ...session, name: "other" }])),
      /duplicate/,
    );
    assert.throws(
      () => parseDispatchInventory(inventory([session, { ...session, instanceId: "distinct" }])),
      /duplicate/,
    );
    assert.throws(() => parseDispatchInventory(inventory([session], "")), /Malformed/);
    assert.throws(() => parseDispatchInventory(JSON.stringify({ sessions: [] })), /Malformed/);
  });

  it.skipIf(process.platform !== "linux")(
    "counts a same-name, same-created replacement with a different instance ID",
    async () => {
      const { home, store, socket } = fixture();
      const project = basename(home);
      mkdirSync(join(home, "projects", project), { recursive: true });
      const ids = ["20260101-000001", "20260101-000002", "20260101-000003"] as const;
      const [firstId, nextId, lastId] = ids;
      for (const id of ids)
        writeFileSync(join(store, id + ".md"), "---\nstatus: open\n---\n\n# Ticket\n");
      const first = {
        name: sessionName("handle_", project + "/" + firstId, true),
        project,
        ticketId: firstId,
        created: 17,
        instanceId: "first",
      };
      const replacement = { ...first, instanceId: "replacement" };
      function inventory(sessions: (typeof first)[]): string {
        return JSON.stringify({ generation: "same-generation", sessions });
      }
      const result = await runInventoryWorker(
        home,
        socket,
        `2) echo '${inventory([first])}' ;;
      3) echo '${inventory([replacement])}' ;;
      4) echo '${inventory([])}'; exit 1 ;;
      *) echo '${inventory([])}' ;;`,
        `${firstId}) sed -i 's/status: open/status: closed/' '${store}/${firstId}.md'; echo '{"state":"launched","instanceId":"first"}' ;;
      ${nextId}) sed -i 's/status: closed/status: open/' '${store}/${firstId}.md'; echo '{"state":"launched","instanceId":"next"}' ;;
      ${lastId}) echo '{"state":"launched","instanceId":"last"}' ;;`,
      );
      assert.deepEqual(readFileSync(join(home, "attempts"), "utf8").trimEnd().split("\n"), [
        `1 ${firstId}`,
        `2 ${nextId}`,
        `5 ${lastId}`,
      ]);
      const log = result.stdout.split("\n");
      assert.equal(
        log.filter((line) => line.endsWith(`done ${project}/${firstId} status=closed`)).length,
        1,
      );
      for (const id of ids) {
        assert.ok(log.some((line) => line.includes(`launched ${project}/${id} `)));
        assert.equal(log.filter((line) => line.includes(`incomplete ${project}/${id} `)).length, 1);
      }
    },
  );

  for (const isPresent of [false, true]) {
    it.skipIf(process.platform !== "linux")(
      `reconciles an unconfirmed open launch when recovery shows the ticket is ${isPresent ? "present" : "absent"}`,
      async () => {
        const { home, store, socket } = fixture();
        const project = basename(home);
        mkdirSync(join(home, "projects", project), { recursive: true });
        const firstId = "20260101-000001";
        const nextId = "20260101-000002";
        for (const id of [firstId, nextId])
          writeFileSync(join(store, id + ".md"), "---\nstatus: open\n---\n\n# Ticket\n");
        const first = {
          name: sessionName("handle_", `${project}/${firstId}`, true),
          project,
          ticketId: firstId,
          created: 17,
          instanceId: "observed-first",
        };
        function inventory(sessions: (typeof first)[]): string {
          return JSON.stringify({ generation: "123:45", sessions });
        }
        const result = await runInventoryWorker(
          home,
          socket,
          `2) echo "probe: inventory unavailable" >&2; exit 1 ;;
      3) echo '${inventory([{ ...first, instanceId: "" }])}' ;;
      4) echo '${inventory([first, { ...first, name: "duplicate-instance" }])}' ;;
      5) echo '${inventory(isPresent ? [first] : [])}' ;;
      *) echo '${inventory([])}' ;;`,
          `${firstId}) echo "probe: launch reply unavailable" >&2; exit 1 ;;
      ${nextId}) echo '{"state":"launched","instanceId":"confirmed-next"}' ;;`,
        );
        const log = result.stdout;
        assert.doesNotMatch(log, new RegExp(`launched ${project}/${firstId} `));
        assert.match(log, /tmux new-session failed.*probe: launch reply unavailable/);
        assert.match(result.stderr, /tmux new-session failed.*probe: launch reply unavailable/);
        assert.match(log, /cannot verify dispatch inventory: probe: inventory unavailable/);
        assert.match(log, /cannot verify dispatch inventory: Malformed or duplicate/);
        assert.deepEqual(readFileSync(join(home, "attempts"), "utf8").trimEnd().split("\n"), [
          `1 ${firstId}`,
          ...(isPresent ? [] : [`5 ${firstId}`]),
          `6 ${nextId}`,
        ]);
        const exits = log
          .split("\n")
          .filter((line) => line.includes(`incomplete ${project}/${firstId} `));
        assert.equal(exits.length, isPresent ? 1 : 0);
        assert.ok(log.includes(`launched ${project}/${nextId} `));
        const logPath = join(
          home,
          ".agents",
          "tickets",
          dispatchDiagnosticLogName(stubTarget(socket)),
        );
        const entries = readFileSync(logPath, "utf8")
          .trimEnd()
          .split("\n")
          .map((line) => JSON.parse(line) as DispatchDiagnostic);
        assert.deepEqual(
          entries.map(({ ticketId, reason, detail }) => [ticketId, reason, detail ?? null]),
          isPresent
            ? [
                [firstId, "launch-unconfirmed", "probe: launch reply unavailable"],
                [firstId, "existing-session", null],
                [firstId, "session-ended-open", null],
                [nextId, "launched", null],
                [nextId, "session-ended-open", null],
              ]
            : [
                [firstId, "launch-unconfirmed", "probe: launch reply unavailable"],
                [firstId, "launch-abandoned", "probe: launch reply unavailable"],
                [nextId, "launched", null],
                [nextId, "session-ended-open", null],
              ],
        );
      },
    );
  }

  it("defers releasing capacity and launching until an authoritative inventory returns", async () => {
    const ticket = { id: "existing", status: "open", actionable: true };
    const candidate = { id: "candidate", status: "open", actionable: true };
    const trace: string[] = [];
    let snapshot = 0;
    await runTicks(4, {
      options: { max: 1 },
      async loadSnapshot() {
        if (snapshot >= 3)
          return [
            { ...ticket, status: "closed", actionable: false },
            { ...candidate, status: "closed", actionable: false },
          ];
        return [ticket, candidate];
      },
      async readPiSessions() {
        trace.push(`inventory ${snapshot}`);
        if (snapshot === 1) throw new DispatchInventoryUnavailable("inventory incomplete");
        if (snapshot === 0 || snapshot === 2) return new Map([["retained", ticket.id]]);
        return new Map();
      },
      launch(id) {
        trace.push(`launch ${id}`);
        return "new";
      },
      async sleepMs() {
        snapshot++;
      },
      log(line) {
        trace.push(line);
      },
    });
    assert.deepEqual(
      trace.filter((line) => /^(?:inventory|launch)/.test(line)),
      ["inventory 0", "inventory 1", "inventory incomplete", "inventory 2", "inventory 3"],
    );
    assert.ok(trace.includes("done existing status=closed"));
    assert.equal(
      trace.some((line) => line.startsWith("incomplete ")),
      false,
    );
  });
});

describe("sessionName", () => {
  it("prefixes the id and replaces dots with underscores", () => {
    assert.equal(sessionName("fix_", "20260920-120418"), "fix_20260920-120418");
    assert.equal(sessionName("fix_", "2026.09.20"), "fix_2026_09_20");
    assert.equal(sessionName("fix_", "alpha/2026.09.20", true), "fix_616c706861_2026_09_20");
    assert.notEqual(
      sessionName("fix_", "alpha/same", true),
      sessionName("fix_", "beta/same", true),
    );
    assert.notEqual(dispatcherName(null), dispatcherName("all"));
  });
});

function lockedDeps(
  owners: Record<string, string>,
  inspect: NonNullable<RunDeps["locked"]>["inspect"] = () => "absent",
): NonNullable<RunDeps["locked"]> {
  return {
    async findOwners(targets) {
      return {
        owners: new Map(
          targets.flatMap(({ project, ticketId }) => {
            const ownerId = owners[ticketId];
            return ownerId ? [[`${project}/${ticketId}`, { ownerId, file: "/tmp/old.jsonl" }]] : [];
          }),
        ),
        async isOwnerFileCurrent() {
          return true;
        },
      };
    },
    async readRevision() {
      return "revision";
    },
    inspect,
  };
}

describe("locked dispatch", () => {
  it.skipIf(process.platform === "win32")(
    "reuses a same-owner probe within a tick but rechecks each launch independently",
    async () => {
      const ids = ["20261123-010001", "20261123-010002"];
      const events: string[] = [];
      const locked = lockedDeps(Object.fromEntries(ids.map((id) => [id, "old"])), () => {
        events.push("inspect");
        return "absent";
      });
      await runTicks(2, {
        options: { max: 2, statuses: ["locked"] },
        project: "demo",
        loadSnapshot: async () => ids.map((id) => ({ id, status: "locked", actionable: false })),
        readPiSessions() {
          events.push("inventory");
          return new Map();
        },
        locked: {
          ...locked,
          async findOwners(targets) {
            events.push("history");
            const lookup = await locked.findOwners(targets);
            return {
              ...lookup,
              async isOwnerFileCurrent() {
                events.push("owner file");
                return true;
              },
            };
          },
          async readRevision({ ticketId }) {
            events.push(`ticket ${ticketId}`);
            return "revision";
          },
        },
        log() {},
        launch(id) {
          events.push(`atomic launch ${id}`);
          return { collision: true };
        },
      });
      assert.deepEqual(events, [
        "inventory",
        ...ids.map((id) => `ticket ${id}`),
        "history",
        "inspect",
        "history",
        "inventory",
        ...ids.flatMap((id) => [`ticket ${id}`, "owner file", `atomic launch ${id}`]),
        "inventory",
      ]);
    },
  );

  it("launches only known absent owners and shares one slot with open tickets", async () => {
    const launches: string[] = [];
    const logs: string[] = [];
    let live: [string, string] | undefined;
    let ticks = 0;
    await runTicks(4, {
      options: { max: 1, statuses: ["locked", "open"] },
      project: "demo",
      loadSnapshot: async () => [
        { id: "20261123-010001", status: "locked", actionable: false },
        { id: "20261123-010002", status: "locked", actionable: false },
        { id: "20261123-010003", status: "locked", actionable: false },
        { id: "20261123-010004-case", status: "locked", actionable: false },
        { id: "new", status: "open", actionable: true },
      ],
      locked: lockedDeps(
        {
          "20261123-010002": "alive",
          "20261123-010003": "unreadable",
          "20261123-010004-case": "prior-id",
        },
        (id) => (id === "alive" ? "present" : id === "unreadable" ? "unknown" : "absent"),
      ),
      log: (line) => logs.push(line),
      readPiSessions: () => (live ? new Map([live]) : new Map()),
      launch(id, name, prompt, assignment) {
        assert.equal(live, undefined);
        launches.push(id);
        live = [name, id];
        if (id === "20261123-010004-case") {
          assert.deepEqual(assignment, { project: "demo", ticketId: id, ownerId: "prior-id" });
          assert.match(prompt, /pi-mux open --detached/);
          assert.match(prompt, /\/tmp\/old\.jsonl/);
        } else {
          assert.equal(assignment, undefined);
          assert.match(prompt, /^ticket new /);
        }
        return name;
      },
      async sleepMs() {
        if (++ticks >= 2) live = undefined;
      },
    });
    assert.deepEqual(launches, ["20261123-010004-case", "new"]);
    assert.ok(logs.includes("skipped 20261123-010001: lock owner unknown"));
    assert.ok(logs.includes("skipped 20261123-010002: lock owner present"));
    assert.ok(logs.includes("skipped 20261123-010003: lock owner lookup unavailable"));
    assert.ok(
      logs.includes("incomplete 20261123-010004-case status=locked session exited without close"),
    );
  });

  it("retries a locked launch on a later tick without treating the rejected attempt as started", async () => {
    const id = "20261123-010000";
    let sleeps = 0;
    const launchAtSleepCounts: number[] = [];
    await runTicks(3, {
      options: { max: 1, statuses: ["locked"] },
      project: "demo",
      loadSnapshot: async () => [{ id, status: "locked", actionable: false }],
      readPiSessions: () => new Map(),
      locked: lockedDeps({ [id]: "old" }),
      log: () => {},
      launch: (_id, name) => {
        launchAtSleepCounts.push(sleeps);
        return sleeps === 0 ? { retry: "lock owner present" } : name;
      },
      async sleepMs() {
        sleeps++;
      },
    });
    assert.deepEqual(launchAtSleepCounts, [0, 1]);
  });

  for (const staysBusy of [false, true]) {
    it(`rechecks a busy owner probe once when the lock ${staysBusy ? "stays busy" : "clears"}`, async () => {
      const id = "20261123-010000";
      let probes = 0;
      let launches = 0;
      let ticks = 0;
      await runTicks(5, {
        options: { max: 2, statuses: ["locked"] },
        project: "demo",
        loadSnapshot: async () => [{ id, status: "locked", actionable: false }],
        readPiSessions: () => (staysBusy && ticks < 3 ? new Map([["$9", "other"]]) : new Map()),
        locked: lockedDeps({ [id]: "old" }, () =>
          ++probes <= (staysBusy ? 2 : 1) ? "busy" : "absent",
        ),
        log: () => {},
        launch: (_id, name) => {
          launches++;
          return name;
        },
        async sleepMs() {
          assert.ok(++ticks <= 4);
        },
      });
      assert.equal(probes, 2);
      assert.equal(launches, staysBusy ? 0 : 1);
    });
  }

  it("probes outside the lock and rechecks manual sessions and capacity before launching", async () => {
    const first = "20261123-010001";
    const second = "20261123-010002";
    const launches: string[] = [];
    const probes: [number, string][] = [];
    const batches: [number, string[]][] = [];
    let live = new Map<string, string>();
    let holdingLock = false;
    let ticks = 0;
    const locked = lockedDeps({ [first]: first, [second]: second }, (id) => {
      assert.equal(holdingLock, false);
      probes.push([ticks, id]);
      if (id === first) live.set("$1", first);
      return "absent";
    });
    await runTicks(4, {
      options: { max: 1, statuses: ["locked"] },
      project: "demo",
      loadSnapshot: async () =>
        [first, second].map((id) => ({ id, status: "locked", actionable: false })),
      async withTickLock(tick) {
        holdingLock = true;
        try {
          return await tick();
        } finally {
          holdingLock = false;
        }
      },
      readPiSessions: () => live,
      locked: {
        ...locked,
        findOwners(targets) {
          assert.equal(holdingLock, false);
          batches.push([ticks, targets.map(({ ticketId }) => ticketId)]);
          return locked.findOwners(targets);
        },
      },
      log: () => {},
      launch(id) {
        assert.equal(holdingLock, true);
        assert.equal(
          ticks,
          2,
          "do not launch while the manually started session occupies the slot",
        );
        launches.push(id);
        return "$2";
      },
      async sleepMs() {
        ticks++;
        if (ticks === 2) live = new Map();
      },
    });
    assert.deepEqual(batches, [
      [0, [first, second]],
      [0, [first, second]],
      [2, [second]],
      [2, [second]],
    ]);
    assert.deepEqual(probes, [
      [0, first],
      [0, second],
      [2, second],
    ]);
    assert.deepEqual(launches, [second]);
  });

  it("runs open tickets while the initial history read is pending without starting a second scan", async () => {
    const id = "20261123-010000";
    const open = "next";
    const { promise: releaseScan, resolve } = Promise.withResolvers<void>();
    const locked = lockedDeps({ [id]: "old" });
    const previousTickMs = process.env.TICKET_TEST_TICK_MS;
    process.env.TICKET_TEST_TICK_MS = "5";
    let scans = 0;
    let launchedOpen = false;
    const launches: string[] = [];
    try {
      await runTicks(2, {
        options: { max: 1, statuses: ["open", "locked"] },
        project: "demo",
        loadSnapshot: async () => [
          { id, status: "locked", actionable: false },
          { id: open, status: launchedOpen ? "closed" : "open", actionable: !launchedOpen },
        ],
        readPiSessions: () => new Map(),
        locked: {
          ...locked,
          async findOwners(targets) {
            if (++scans === 1) await releaseScan;
            return locked.findOwners(targets);
          },
        },
        log: () => {},
        launch(ticketId, name) {
          launches.push(ticketId);
          if (ticketId === open) {
            assert.equal(scans, 1);
            launchedOpen = true;
            resolve();
          }
          return name;
        },
      });
    } finally {
      resolve();
      if (previousTickMs === undefined) delete process.env.TICKET_TEST_TICK_MS;
      else process.env.TICKET_TEST_TICK_MS = previousTickMs;
    }
    assert.deepEqual(launches, [open, id]);
    assert.equal(scans, 2);
  });

  it.each(["scan", "file"] as const)(
    "retries an unresolved history %s before launching",
    async (unresolved) => {
      const id = "20261123-010000";
      const locked = lockedDeps({ [id]: "old" });
      let holdingLock = false;
      let scans = 0;
      let validations = 0;
      let sleeps = 0;
      const logs: string[] = [];
      const launches: [string, number][] = [];
      await runTicks(4, {
        options: { max: 1, statuses: ["locked"] },
        project: "demo",
        loadSnapshot: async () => [{ id, status: "locked", actionable: false }],
        readPiSessions: () => new Map(),
        locked: {
          ...locked,
          async findOwners(targets) {
            assert.equal(holdingLock, false);
            if (++scans === 1 && unresolved === "scan")
              throw new Error("session changed while reading");
            return {
              ...(await locked.findOwners(targets)),
              async isOwnerFileCurrent() {
                assert.equal(holdingLock, true);
                return ++validations > 1 || unresolved === "scan";
              },
            };
          },
        },
        async withTickLock(tick) {
          holdingLock = true;
          try {
            return await tick();
          } finally {
            holdingLock = false;
          }
        },
        log: (line) => logs.push(line),
        launch(ticketId, name) {
          launches.push([ticketId, sleeps]);
          return name;
        },
        async sleepMs() {
          sleeps++;
        },
      });
      assert.deepEqual(launches, [[id, 1]]);
      assert.equal(validations, unresolved === "scan" ? 1 : 2);
      const reason =
        unresolved === "scan"
          ? "lock history lookup unavailable"
          : "lock history changed before launch";
      assert.ok(logs.includes(`skipped ${id}: ${reason}`));
      assert.ok(logs.every((line) => !line.includes("lock owner unknown")));
    },
  );

  it("defers a newly locked ticket without consuming the open ticket's slot", async () => {
    const id = "20261123-010000";
    const launches: [number, string][] = [];
    let tickNumber = 0;
    let reads = 0;
    await runTicks(3, {
      options: { max: 1, statuses: ["open", "locked"] },
      project: "demo",
      async loadSnapshot() {
        const open = { id: "next", status: "open", actionable: true };
        return reads++ === 0 ? [open] : [{ id, status: "locked", actionable: false }, open];
      },
      readPiSessions: () => new Map(),
      locked: lockedDeps({ [id]: "old" }),
      log: () => {},
      launch: (ticketId, name) => {
        launches.push([tickNumber, ticketId]);
        return name;
      },
      async sleepMs() {
        assert.ok(++tickNumber <= 2);
      },
    });
    assert.deepEqual(launches, [
      [0, "next"],
      [1, id],
    ]);
  });

  it("bounds retries and groups repeated atomic launch diagnostics", async () => {
    const id = "20261123-010000";
    const launches: string[] = [];
    const logs: string[] = [];
    await runTicks(5, {
      options: { max: 1, statuses: ["locked", "open"] },
      project: "demo",
      loadSnapshot: async () => [
        { id, status: "locked", actionable: false },
        { id: "next", status: "open", actionable: true },
      ],
      readPiSessions: () => new Map(),
      locked: lockedDeps({ [id]: "old" }),
      log: (line) => logs.push(line),
      launch: (ticketId, name) => {
        launches.push(ticketId);
        return ticketId === id ? { retry: "locked launch unavailable" } : name;
      },
    });
    assert.deepEqual(launches, [id, id, "next"]);
    assert.equal(
      logs.filter((line) => line === `skipped ${id}: locked launch unavailable`).length,
      1,
    );
  });
});

describe("buildPrompt", () => {
  it("replaces every ticket ID placeholder literally", () => {
    const prompt = buildPrompt("[{{ TICKET_ID }}, {{ TICKET_ID }}]", "t1");
    assert.equal(prompt, "[t1, t1]");
  });

  it("preserves replacement syntax, quotes, newlines, and placeholder text inside the ID", () => {
    const id = '{{ TICKET_ID }}$&$`$\' "double"\\\n';
    const prompt = buildPrompt("[{{ TICKET_ID }}]", id);
    assert.equal(prompt, `[${id}]`);
  });

  it("preserves fixed text and any trailing newlines", () => {
    for (const ending of ["", "\n", "\n\n\n"]) {
      const prompt = buildPrompt(`fixed {{ TICKET_ID }} ${ending}`, "t1");
      assert.equal(prompt, `fixed t1 ${ending}`);
    }
  });
});

describe("fixed prompt asset", () => {
  it("reads the asset for each run and rejects missing assets before work begins", () => {
    const { home, options, socket } = fixture();
    const sourceDir = join(home, "src");
    mkdirSync(sourceDir);
    copyFileSync(join(import.meta.dir, "dispatch.ts"), join(sourceDir, "dispatch.ts"));
    copyFileSync(join(import.meta.dir, "lock-history.ts"), join(sourceDir, "lock-history.ts"));
    copyFileSync(join(import.meta.dir, "pi-mux.ts"), join(sourceDir, "pi-mux.ts"));
    copyFileSync(join(import.meta.dir, "store.ts"), join(sourceDir, "store.ts"));
    copyFileSync(join(import.meta.dir, "../dispatch-prompt.md"), join(home, "dispatch-prompt.md"));
    copyFileSync(
      join(import.meta.dir, "../dispatch-locked-prompt.md"),
      join(home, "dispatch-locked-prompt.md"),
    );
    const script = `
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { dispatchWorker, run, startDispatcher } from ${JSON.stringify(join(sourceDir, "dispatch.ts"))};
const options = ${JSON.stringify(options)};
const asset = ${JSON.stringify(join(home, "dispatch-prompt.md"))};
let receivedPrompt;
const deps = {
  options,
  loadSnapshot: async () => [{ id: "a", status: "open", actionable: true }],
  log() {},
  readPiSessions() { return new Map(); },
  launch(id, name, prompt) {
    receivedPrompt = prompt;
    return name;
  },
  async sleepMs() { throw new Error("end of test"); },
};
for (const text of ["first {{ TICKET_ID }}", "second {{ TICKET_ID }}"]) {
  writeFileSync(asset, text);
  await assert.rejects(run(deps), /end of test/);
  assert.equal(receivedPrompt, text.replace("{{ TICKET_ID }}", "a"));
}
rmSync(asset);
await assert.rejects(run(deps), /ENOENT/);
await assert.rejects(dispatchWorker(options, deps.loadSnapshot, async () => []), /ENOENT/);
await assert.rejects(startDispatcher({
  command: [],
  loadSnapshot: async () => assert.fail("asset failure must precede ticket reads"),
}), /ENOENT/);
`;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      env: {
        ...process.env,
        HOME: home,
        PI_TMUX_SOCKET: socket,
        PATH: `${home}:${process.env.PATH}`,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    assert.equal(result.exitCode, 0, new TextDecoder().decode(result.stderr));
    const root = join(home, ".agents", "tickets");
    const [log] = readdirSync(root).filter((name) => name.endsWith(".jsonl"));
    assert.ok(log, result.stdout.toString());
    const entry = JSON.parse(readFileSync(join(root, log), "utf8"));
    assert.equal(entry.reason, "dispatcher-error");
    assert.match(entry.detail, /ENOENT.*dispatch-prompt\.md/);
    assert.ok(entry.run);
    assert.ok(Date.parse(entry.time));
    assert.equal("ticketId" in entry || "project" in entry, false);
  });

  it("rejects --template in internal worker arguments", () => {
    const result = Bun.spawnSync(
      [process.execPath, CLI, "__ticket_dispatch_worker", "sample", "--template", "external.txt"],
      { stdout: "pipe", stderr: "pipe", timeout: 5000 },
    );
    assert.equal(result.exitCode, 2);
    assert.match(new TextDecoder().decode(result.stderr), /unknown option: --template/);
  });
});

describe("parseDispatchArgs", () => {
  it("requires an explicit project and one ID for one", () => {
    const ticketId = "20260920-120418";
    assert.deepEqual(parseDispatchArgs(["one", "--project", "sample", ticketId]), {
      action: "one",
      project: "sample",
      ticketId,
    });

    for (const args of [
      ["one", ticketId],
      ["one", "--project", "sample"],
      ["one", "--project", "sample", ticketId, "extra"],
      ["one", "--project", "sample", ticketId, "--all"],
      ["one", "--project", "sample", ticketId, "--max", "1"],
      ["one", "-p", "sample", ticketId],
    ]) {
      assert.ok(parseDispatchArgs(args).error, JSON.stringify(args));
    }
  });

  it("treats explicit start and the omitted action as equivalent", () => {
    const implicitStart = parseDispatchArgs([]);
    const explicitStart = parseDispatchArgs(["start"]);
    assert.deepEqual(explicitStart, implicitStart);
    assert.equal(explicitStart.action, "start");
  });

  it("selects multiple statuses and rejects unsupported statuses or actions", () => {
    assert.deepEqual(
      parseDispatchArgs([
        "start",
        "--status",
        "locked",
        "--status",
        "open",
        "--status",
        "locked",
        "--max",
        "1",
      ]).options,
      { max: 1, statuses: ["locked", "open"] },
    );
    for (const args of [
      ["start", "--status"],
      ["start", "--status", "blocked"],
      ["stop", "--status", "open"],
      ["list", "--status", "locked"],
    ])
      assert.ok(parseDispatchArgs(args).error, JSON.stringify(args));
  });

  it("uses the max default without an explicit project", () => {
    assert.deepEqual(parseDispatchArgs([]).options, { max: 5 });
  });

  it("takes no scope arguments after stop", () => {
    assert.deepEqual(parseDispatchArgs(["stop"]), { action: "stop" });
    for (const args of [
      ["stop", "--include", "w"],
      ["stop", "--project", "w"],
      ["stop", "--all"],
      ["stop", "w"],
      ["stop", "--max", "1"],
    ]) {
      assert.ok(parseDispatchArgs(args).error, JSON.stringify(args));
    }
  });

  it("accepts the max override and positional option termination", () => {
    const parsed = parseDispatchArgs(["--max", "3", "--"]);
    assert.deepEqual(parsed.options, { max: 3 });
  });

  it("preserves repeatable filters and removes duplicates", () => {
    assert.deepEqual(
      parseDispatchArgs([
        "start",
        "--include",
        "other project",
        "--exclude",
        "other project",
        "--max",
        "3",
        "--include",
        "quote's project",
        "--include",
        "other project",
        "--exclude=--dash",
      ]).options,
      {
        max: 3,
        include: ["other project", "quote's project"],
        exclude: ["other project", "--dash"],
      },
    );
  });

  it("defaults to text status and accepts the optional JSON flag", () => {
    assert.deepEqual(parseDispatchArgs(["status"]), { action: "status", statusFormat: "text" });
    assert.deepEqual(parseDispatchArgs(["status", "--json"]), {
      action: "status",
      statusFormat: "json",
    });
    for (const args of [
      ["status", "--max"],
      ["status", "--json", "--include", "w"],
    ])
      assert.ok(parseDispatchArgs(args).error);
  });

  it("rejects positionals and missing option values", () => {
    for (const args of [
      [""],
      ["start", ""],
      ["a"],
      ["a", "b"],
      ["--", "a"],
      ["start", "a"],
      ["-p"],
      ["--project"],
      ["--project", "--max", "1"],
      ["-p", "-p", "x"],
      ["--max"],
      ["--max", "--max", "1"],
    ]) {
      assert.equal(parseDispatchArgs(args).options, undefined, JSON.stringify(args));
    }
  });

  it("rejects removed and unknown flags", () => {
    for (const flag of [
      "--template",
      "--store",
      "--cwd",
      "--work",
      "--queue",
      "--fix-dir",
      "--log",
      "--socket",
      "--json",
      "--help",
      "--nope",
      "--interval",
      "--prefix",
    ]) {
      assert.equal(parseDispatchArgs([flag, "x"]).error, `unknown option: ${flag}`);
    }
  });

  it("requires a positive integer max", () => {
    for (const max of ["0", "-1", "1.5", "Infinity", "NaN", ""]) {
      assert.equal(parseDispatchArgs(["--max", max]).error, "--max must be an integer >= 1");
    }
  });
});

describe("planTick", () => {
  const base = {
    tickets: [
      { id: "a", status: "open", actionable: true },
      { id: "b", status: "open", actionable: true },
      { id: "c", status: "open", actionable: true },
    ],
    started: new Set<string>(),
    running: new Map<string, string>(),
    max: 2,
    hasSession: () => true,
  };

  it("launches the oldest actionable tickets up to max", () => {
    const plan = planTick(base);
    assert.deepEqual(plan.launches, ["a", "b"]);
  });

  it.each(["closed", "cancelled", "blocked", "draft"])(
    "releases %s tickets and refills the free slot in the same tick",
    (status) => {
      const plan = planTick({
        ...base,
        tickets: [{ id: "a", status, actionable: false }, ...base.tickets.slice(1)],
        started: new Set(["a", "b"]),
        running: new Map([
          ["fix_a", "a"],
          ["fix_b", "b"],
        ]),
      });
      assert.deepEqual(plan.done, [{ id: "a", session: "fix_a", status }]);
      assert.deepEqual(plan.launches, ["c"]);
    },
  );

  it("does not restart incomplete or previously released tickets", () => {
    const plan = planTick({
      ...base,
      started: new Set(["a", "b", "c"]),
      running: new Map([["fix_c", "c"]]),
      hasSession: () => false,
    });
    assert.deepEqual(plan.incomplete, [{ id: "c", session: "fix_c", status: "open" }]);
    assert.deepEqual(plan.launches, []);
  });

  it("uses actionable rather than status alone and keeps monitoring a running session", () => {
    const plan = planTick({
      ...base,
      tickets: [
        { id: "a", status: "open", actionable: true },
        { id: "b", status: "blocked", actionable: false },
        { id: "c", status: "open", actionable: false },
        { id: "d", status: "draft", actionable: false },
      ],
      started: new Set(["a"]),
      running: new Map([["fix_a", "a"]]),
    });
    assert.deepEqual(plan.launches, []);
  });

  it("does not launch more tickets when running sessions already exceed max", () => {
    const plan = planTick({
      ...base,
      running: new Map([
        ["fix_x", "x"],
        ["fix_y", "y"],
        ["fix_z", "z"],
      ]),
    });
    assert.deepEqual(plan.launches, []);
  });

  it("plans no work when there are no actionable tickets or running sessions", () => {
    assert.deepEqual(planTick({ ...base, tickets: [] }), {
      done: [],
      incomplete: [],
      launches: [],
    });
  });

  it.each(["closed", "cancelled", "blocked", "draft"])(
    "prioritizes done for %s over a missing session",
    (status) => {
      const plan = planTick({
        ...base,
        tickets: [{ id: "a", status, actionable: false }],
        started: new Set(["a"]),
        running: new Map([["fix_a", "a"]]),
        hasSession: () => false,
      });
      assert.deepEqual(plan.done, [{ id: "a", session: "fix_a", status }]);
      assert.deepEqual(plan.incomplete, []);
    },
  );

  it("reports none when a running ticket disappeared from the snapshot", () => {
    const plan = planTick({
      ...base,
      tickets: [],
      started: new Set(["a"]),
      running: new Map([["fix_a", "a"]]),
      hasSession: () => false,
    });
    assert.deepEqual(plan.incomplete, [{ id: "a", session: "fix_a", status: null }]);
  });

  it("excludes tickets of skipped projects from launches", () => {
    const plan = planTick({
      ...base,
      tickets: [
        { id: "gone/a", status: "open", actionable: true },
        { id: "kept/b", status: "open", actionable: true },
      ],
      skipped: new Set(["gone"]),
      max: 5,
    });
    assert.deepEqual(plan.launches, ["kept/b"]);
  });
});

describe("dispatch all mode", () => {
  function runAll(home: string, socket: string, tickets: TicketSnapshot[]) {
    const script = `
import { run } from ${JSON.stringify(join(import.meta.dir, "dispatch.ts"))};
const events = [];
const stop = new Error("end of test");
let ticks = 0;
try {
  await run({
    options: { max: 5 },
    all: true,
    loadSnapshot: async () => ${JSON.stringify(tickets)},
    log: (line) => events.push(line),
    readPiSessions: () => new Map(),
    launch(id, name) {
      events.push("launch " + id);
      return name;
    },
    async sleepMs() {
      if (++ticks === 2) throw stop;
    },
  });
  throw new Error("dispatcher exited while idle");
} catch (error) {
  console.log(JSON.stringify({ events, error: error === stop ? undefined : String(error) }));
}
`;
    const result = Bun.spawnSync([process.execPath, "-e", script], {
      env: {
        ...process.env,
        HOME: home,
        PI_TMUX_SOCKET: socket,
        PATH: `${home}:${process.env.PATH}`,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    assert.equal(result.exitCode, 0, new TextDecoder().decode(result.stderr));
    return JSON.parse(new TextDecoder().decode(result.stdout)) as {
      events: string[];
      error?: string;
    };
  }

  it("skips a missing candidate cwd and launches the remaining projects", () => {
    const { home, socket } = fixture();
    mkdirSync(join(home, "projects", "present"), { recursive: true });
    const { events, error } = runAll(home, socket, [
      { id: "gone/first", status: "open", actionable: true },
      { id: "present/second", status: "open", actionable: true },
    ]);
    assert.equal(error, undefined);
    assert.deepEqual(events, [
      "dispatcher start max=5",
      `skipped gone: cwd not found: ${join(home, "projects", "gone")}`,
      "launch present/second",
      "launched present/second as handle_70726573656e74_second",
      `skipped gone: cwd not found: ${join(home, "projects", "gone")}`,
      "incomplete present/second status=open session exited without close",
    ]);
  });

  it("still rejects non-directory candidate cwds", () => {
    const { home, socket } = fixture();
    mkdirSync(join(home, "projects"), { recursive: true });
    writeFileSync(join(home, "projects", "gone"), "not a directory");
    const { events, error } = runAll(home, socket, [
      { id: "gone/first", status: "open", actionable: true },
    ]);
    assert.match(error!, /not a directory/);
    assert.deepEqual(events, ["dispatcher start max=5"]);
  });
});

const fixtures: Array<{ home: string; socket: string }> = [];
const TEMP_ROOT = "/tmp/work/dotfiles/remove-dispatch-artifacts";
const CLI = join(import.meta.dir, "main.ts");
const MUX = join(import.meta.dir, "../../../../.local/cli.exact/pi-mux/src/main.ts");
const DEFAULT_SOCKET = "r/pi-tmux/server.sock";
const WORKER_EXIT_GRACE_MS = 500;

function stubTarget(socket: string) {
  return { socket, lockRoot: null, lockKey: createHash("sha256").update(socket).digest("hex") };
}

async function runInventoryWorker(
  home: string,
  socket: string,
  inventoryCases: string,
  launchCases: string,
) {
  writeFileSync(join(home, "tick"), "0");
  writeFileSync(
    join(home, "pi-mux"),
    `#!/bin/sh
set -eu
case "$2" in
  --dispatch-target) echo '${JSON.stringify(stubTarget(socket))}' ;;
  --dispatch-inventory)
    tick=$(($(cat "$HOME/tick")+1))
    echo "$tick" > "$HOME/tick"
    case "$tick" in
      ${inventoryCases}
    esac ;;
  --dispatch-open-ticket)
    echo "$(cat "$HOME/tick") $5" >> "$HOME/attempts"
    case "$5" in
      ${launchCases}
    esac ;;
  *) exit 2 ;;
esac
`,
  );
  const worker = Bun.spawn([process.execPath, CLI, "__ticket_dispatch_worker", "", "--max", "1"], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      PATH: `${home}:${process.env.PATH}`,
      TICKET_TEST_TICK_MS: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new Response(worker.stdout).text();
  const stderr = new Response(worker.stderr).text();
  const deadline = Date.now() + 5000;
  const lastTick = 8;
  try {
    while (Number(readFileSync(join(home, "tick"), "utf8")) < lastTick) {
      assert.equal(worker.exitCode, null, "worker exited before the last inventory check");
      assert.ok(Date.now() < deadline, "worker stopped checking inventory");
      await Bun.sleep(5);
    }
    await withDispatcherLock(stubTarget(socket), async () => {
      worker.kill();
      await worker.exited;
    });
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill();
    await worker.exited;
  }
  assert.equal(worker.signalCode, "SIGTERM");
  return { stdout: await stdout, stderr: await stderr };
}

function fixture() {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const home = mkdtempSync(join(TEMP_ROOT, "ticket-dispatch-unit-"));
  const socket = join(home, DEFAULT_SOCKET);
  fixtures.push({ home, socket });
  const store = join(home, ".agents", "tickets", basename(home));
  mkdirSync(store, { recursive: true });
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  const config = join(home, ".config", "tmux");
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, "pi.conf"), "set -g exit-empty off\n");
  writeFileSync(
    join(home, "pi-mux"),
    `#!/bin/sh\nexec ${Bun.$.escape(process.execPath)} ${Bun.$.escape(MUX)} "$@"\n`,
    { mode: 0o700 },
  );
  const options = parseDispatchArgs(["--max", "2"]).options!;
  return { home, store, options, socket };
}

function invoke(
  home: string,
  args: string[],
  socket = join(home, DEFAULT_SOCKET),
  extraEnv: Record<string, string> = {},
) {
  const command = process.env.TICKET_DISPATCH_BIN
    ? [process.env.TICKET_DISPATCH_BIN]
    : [process.execPath, CLI];
  const result = Bun.spawnSync([...command, "dispatch", ...args], {
    cwd: home,
    env: {
      ...process.env,
      HOME: home,
      PI_TMUX_SOCKET: socket,
      XDG_RUNTIME_DIR: dirname(dirname(socket)),
      PATH: `${home}:${process.env.PATH ?? ""}`,
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
  return {
    code: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

function stopDispatcher(home: string, socket: string) {
  const stopped = invoke(home, ["stop"], socket);
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.equal(stopped.stdout, `dispatcher stopped: ${dispatcherName(null)}\n`);
  const status = invoke(home, ["status", "--json"], socket);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).running, false);
}

afterEach(() => {
  for (const { home, socket } of fixtures.splice(0)) {
    Bun.spawnSync(["tmux", "-S", socket, "kill-server"], {
      stdout: "ignore",
      stderr: "ignore",
    });
    rmSync(home, { recursive: true, force: true });
  }
});

describe("dispatch execution", () => {
  it("keeps watching an empty store and dispatches new tickets after all work completes", async () => {
    const first = { id: "first", status: "open", actionable: true };
    const second = { ...first, id: "second" };
    const snapshots = [
      [],
      [],
      [first],
      [{ ...first, status: "closed", actionable: false }],
      [first, second],
    ];
    const events: string[] = [];
    let tick = 0;
    await runTicks(snapshots.length, {
      options: { max: 1 },
      loadSnapshot: async () => snapshots[tick]!,
      readPiSessions: () => new Map(),
      launch: (_, name) => name,
      log: (line) => events.push(line),
      async sleepMs(ms) {
        assert.equal(ms, 3000);
        tick++;
      },
    });
    assert.deepEqual(events, [
      "dispatcher start max=1",
      "launched first as handle_first",
      "done first status=closed",
      "launched second as handle_second",
    ]);
  });

  it.skipIf(process.platform !== "linux")(
    "uses one Linux dispatcher lock across socket aliases and server restarts",
    async () => {
      const { home, socket } = fixture();
      const directLink = join(home, "socket-link");
      const parentLink = join(home, "parent-link");
      symlinkSync(socket, directLink);
      symlinkSync(dirname(socket), parentLink);
      function resolveTarget(path: string) {
        const result = Bun.spawnSync([process.execPath, MUX, "inspect", "--dispatch-target"], {
          env: { ...process.env, HOME: home, PI_TMUX_SOCKET: path },
        });
        assert.equal(result.exitCode, 0, result.stderr.toString());
        return JSON.parse(result.stdout.toString());
      }
      function startServer() {
        const server = Bun.spawnSync([
          "tmux",
          "-S",
          socket,
          "-f",
          "/dev/null",
          "new-session",
          "-d",
          "sleep 60",
        ]);
        assert.equal(server.exitCode, 0, server.stderr.toString());
      }
      const events: string[] = [];
      const others: Promise<unknown>[] = [];
      function observe(path: string) {
        others.push(withDispatcherLock(resolveTarget(path), async () => events.push("alias")));
      }
      const target = resolveTarget(directLink);
      assert.equal(target.lockRoot, null);
      assert.equal(target.lockKey, createHash("sha256").update(socket).digest("hex"));
      await withDispatcherLock(target, async () => {
        assert.equal(existsSync(socket), false);
        const alias = parentLink + "/./" + basename(socket);
        observe(alias);
        const separate = resolveTarget(join(dirname(socket), "other.sock"));
        await withDispatcherLock(separate, async () => events.push("separate"));
        startServer();
        observe(alias);
        const stopped = Bun.spawnSync(["tmux", "-S", socket, "kill-server"]);
        assert.equal(stopped.exitCode, 0, stopped.stderr.toString());
        const serverAfterStop = Bun.spawnSync(["tmux", "-S", socket, "list-sessions"]);
        assert.notEqual(serverAfterStop.exitCode, 0, serverAfterStop.stdout.toString());
        observe(directLink);
        startServer();
        observe(socket);
        events.push("release");
      });
      await Promise.all(others);
      assert.deepEqual(events, ["separate", "release", "alias", "alias", "alias", "alias"]);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "serializes Linux start, stop and worker tick across aliases of an uncreated socket",
    async () => {
      const { home, socket } = fixture();
      const alias = join(home, "socket-link");
      const other = join(dirname(socket), "other.sock");
      symlinkSync(socket, alias);
      const command = process.env.TICKET_DISPATCH_BIN
        ? [process.env.TICKET_DISPATCH_BIN]
        : [process.execPath, CLI];
      function childEnv(path: string) {
        return {
          ...process.env,
          HOME: home,
          PI_TMUX_SOCKET: path,
          PATH: `${home}:${process.env.PATH}`,
        };
      }
      function call(path: string, ...args: string[]) {
        const child = Bun.spawn([...command, ...args], {
          cwd: home,
          env: childEnv(path),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 8_000,
        });
        return Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
      }
      const lockKey = createHash("sha256").update(socket).digest("hex");
      const path = `/tmp/ticket-dispatch-${lockKey}.sqlite`;
      const held = new Database(path);
      try {
        held.exec("BEGIN IMMEDIATE");
        const deadline = Date.now() + 10_000;
        const worker = Bun.spawn([...command, "__ticket_dispatch_worker", "", "--max", "1"], {
          cwd: home,
          env: childEnv(socket),
          stdout: "pipe",
          stderr: "pipe",
        });
        let workerOutput = "";
        async function drain(stream: ReadableStream<Uint8Array>) {
          const decoder = new TextDecoder();
          for await (const chunk of stream) workerOutput += decoder.decode(chunk, { stream: true });
        }
        const pumped = Promise.all([worker.stdout, worker.stderr].map((stream) => drain(stream)));
        try {
          const [start, stop, separate] = await Promise.all([
            call(alias, "dispatch", "start"),
            call(alias, "dispatch", "stop"),
            call(other, "dispatch", "stop"),
          ]);
          for (const [code, stdout, stderr] of [start, stop]) {
            assert.equal(code, 1, stdout + stderr);
            assert.match(stdout + stderr, /timed out waiting for dispatcher lock/);
          }
          while (!workerOutput.includes("timed out waiting for dispatcher lock")) {
            assert.ok(Date.now() < deadline, `worker did not wait for the lock: ${workerOutput}`);
            assert.equal(
              worker.exitCode,
              null,
              `worker exited before the lock timeout: ${workerOutput}`,
            );
            await Bun.sleep(20);
          }
          await Bun.sleep(WORKER_EXIT_GRACE_MS);
          assert.equal(
            worker.exitCode,
            null,
            `worker exited after the lock timeout: ${workerOutput}`,
          );
          assert.equal(separate[0], 0, separate[2]);
          assert.match(separate[1], /dispatcher already stopped/);
          assert.equal(existsSync(socket), false);
        } finally {
          worker.kill();
          await worker.exited;
          await pumped;
        }
      } finally {
        held.close();
        rmSync(path, { force: true });
        const otherKey = createHash("sha256").update(other).digest("hex");
        rmSync(`/tmp/ticket-dispatch-${otherKey}.sqlite`, { force: true });
      }
    },
    12_000,
  );

  it.each(["closed", "blocked"])(
    "rescans and refills slots released by %s without restarting reopened tickets",
    async (releasedStatus) => {
      const { options } = fixture();
      let tickets: TicketSnapshot[] = [
        { id: "a", status: "open", actionable: true },
        { id: "b", status: "blocked", actionable: false },
      ];
      const events: string[] = [];
      let sleeps = 0;
      let scans = 0;
      const liveSessions = new Map<string, string>();
      await runTicks(4, {
        options,
        loadSnapshot: async () => {
          scans++;
          return tickets;
        },
        log: (line) => events.push(line),
        readPiSessions: () => liveSessions,
        launch: (id, name, prompt) => {
          assert.ok(prompt.startsWith(`ticket ${id} に対応する。`));
          assert.match(prompt, /user はticketを読んでいない前提で/);
          assert.doesNotMatch(prompt, /`closed` にするとセッションが終了する/);
          events.push(`start ${name}`);
          if (id !== "b") liveSessions.set(name, id);
          return name;
        },
        sleepMs: async (ms) => {
          assert.equal(ms, 3000);
          sleeps++;
          if (sleeps === 2) {
            tickets = [
              { id: "a", status: releasedStatus, actionable: false },
              { id: "b", status: "open", actionable: true },
              { id: "c", status: "open", actionable: true },
            ];
          } else if (sleeps === 3) {
            tickets = [
              { id: "a", status: "open", actionable: true },
              { id: "b", status: "open", actionable: true },
              { id: "c", status: "cancelled", actionable: false },
            ];
          }
        },
      });
      assert.equal(scans, 4);
      assert.deepEqual(events, [
        "dispatcher start max=2",
        "start handle_a",
        "launched a as handle_a",
        `done a status=${releasedStatus}`,
        "start handle_b",
        "launched b as handle_b",
        "start handle_c",
        "launched c as handle_c",
        "done c status=cancelled",
        "incomplete b status=open session exited without close",
      ]);
    },
  );

  it("does not retry a launch rejected as a session-name collision", async () => {
    const { options } = fixture();
    const logs: string[] = [];
    let launches = 0;
    await runTicks(3, {
      options,
      loadSnapshot: async () => [{ id: "a", status: "open", actionable: true }],
      log: (line) => logs.push(line),
      readPiSessions: () => new Map(),
      launch: () => {
        launches++;
        return { collision: true };
      },
    });
    assert.equal(launches, 1);
    assert.deepEqual(logs, ["dispatcher start max=2"]);
  });

  it("retries an unconfirmed open launch on a later tick and records the detail", async () => {
    const { options } = fixture();
    const events: string[] = [];
    const records: DispatchDiagnostic[] = [];
    let attempts = 0;
    await runTicks(4, {
      options,
      loadSnapshot: async () => [{ id: "a", status: "open", actionable: true }],
      log: (line) => events.push(line),
      readPiSessions: () => new Map(),
      launch: (_id, name) => {
        events.push(`launch attempt ${++attempts}`);
        return attempts === 1
          ? { unconfirmed: true, detail: "pi-mux: launch reply unavailable" }
          : name;
      },
      recordDiagnostic(entry) {
        records.push(entry);
      },
    });
    assert.deepEqual(events, [
      "dispatcher start max=2",
      "launch attempt 1",
      "launch attempt 2",
      "launched a as handle_a",
      "incomplete a status=open session exited without close",
    ]);
    assert.deepEqual(
      records.map(({ ticketId, reason, detail }) => [ticketId, reason, detail ?? null]),
      [
        ["a", "launch-unconfirmed", "pi-mux: launch reply unavailable"],
        ["a", "launched", null],
        ["a", "session-ended-open", null],
      ],
    );
  });

  it("abandons an open ticket after two unconfirmed launches without relaunching it", async () => {
    const { options } = fixture();
    const events: string[] = [];
    const records: DispatchDiagnostic[] = [];
    let attempts = 0;
    await runTicks(5, {
      options,
      loadSnapshot: async () => [
        { id: "a", status: "open", actionable: true },
        { id: "b", status: "open", actionable: true },
      ],
      log: (line) => events.push(line),
      readPiSessions: () => new Map(),
      launch: (id, name) => {
        if (id === "b") return name;
        attempts++;
        return { unconfirmed: true, detail: `failure ${attempts}` };
      },
      recordDiagnostic(entry) {
        records.push(entry);
      },
    });
    assert.deepEqual(events, [
      "dispatcher start max=2",
      "launched b as handle_b",
      "incomplete b status=open session exited without close",
    ]);
    assert.equal(attempts, 2);
    assert.deepEqual(
      records.map(({ ticketId, reason, detail }) => [ticketId, reason, detail ?? null]),
      [
        ["a", "launch-unconfirmed", "failure 1"],
        ["b", "launched", null],
        ["b", "session-ended-open", null],
        ["a", "launch-abandoned", "failure 2"],
      ],
    );
  });

  it("tracks inherited tickets as started and releases them when done", async () => {
    const { options } = fixture();
    const events: string[] = [];
    await runTicks(3, {
      options,
      loadSnapshot: async () => [{ id: "a", status: "closed", actionable: false }],
      log: (line) => events.push(line),
      readPiSessions: () => new Map([["existing_a", "a"]]),
      launch: () => assert.fail("an inherited ticket must not launch again"),
    });
    assert.deepEqual(events, ["dispatcher start max=2", "done a status=closed"]);
  });

  it("waits for the next tick without judging anything while another operation holds the lock", async () => {
    const { options } = fixture();
    const id = "a";
    const logs: string[] = [];
    let sleeps = 0;
    let snapshots = 0;
    await runTicks(4, {
      options,
      async loadSnapshot() {
        snapshots++;
        const isOpen = snapshots === 1;
        return [{ id, status: isOpen ? "open" : "closed", actionable: isOpen }];
      },
      async withTickLock(tick) {
        if (sleeps < 2) throw new DispatchLockBusy("timed out waiting for dispatcher lock");
        return tick();
      },
      log: (line) => logs.push(line),
      readPiSessions: () => new Map(),
      launch: (_id, name) => name,
      async sleepMs() {
        sleeps++;
      },
    });
    assert.equal(snapshots, 2, "a tick that cannot take the lock must not read tickets");
    assert.deepEqual(logs, [
      "dispatcher start max=2",
      "timed out waiting for dispatcher lock",
      "launched a as handle_a",
      "done a status=closed",
    ]);
  });
});

describe("dispatch CLI", () => {
  it.skipIf(process.platform === "win32")(
    "reports unreadable dispatcher metadata as unknown",
    () => {
      const { home, socket } = fixture();
      writeFileSync(
        join(home, "tmux"),
        `#!/bin/sh
while [ "$1" != "\${1#-}" ]; do case "$1" in -N) shift;; *) shift 2;; esac; done
case "$1" in
  list-sessions) printf '$1\\t1700000000\\tticket_dispatch_616c706861\\n' ;;
  display-message) printf '%s ticket_dispatch_616c706861\\n' "$4" ;;
  show-environment) printf 'socket read denied\\n' >&2; exit 1 ;;
  *) exit 77 ;;
esac
`,
        { mode: 0o755 },
      );

      const result = invoke(home, ["status", "--json"], socket, { PATH: home });
      assert.equal(result.code, 1);
      assert.match(JSON.parse(result.stdout).error, /socket read denied/);
      const stop = invoke(home, ["stop"], socket, { PATH: home });
      assert.equal(stop.code, 1);
      assert.match(stop.stderr, /socket read denied/);
    },
  );

  it.skipIf(process.platform === "win32")(
    "aborts a conditional stop when tmux server identity changes",
    () => {
      const { home, socket } = fixture();
      writeFileSync(
        join(home, "tmux"),
        `#!/bin/sh
while [ "$1" != "\${1#-}" ]; do case "$1" in -N) shift;; *) shift 2;; esac; done
case "$1" in
  list-sessions) printf '$1\\t1700000000\\tticket_dispatch_616c706861\\n' ;;
  display-message)
    [ "$2" = -p ] && [ "$3" = -t ] && [ "$4" = '$1' ] || exit 77
    case "$5" in
      '#{pid}:#{start_time}') printf '31:123\\n' ;;
      *) printf '$1 ticket_dispatch_616c706861\\n' ;;
    esac ;;
  show-environment)
    case "$4" in
      TICKET_DISPATCH_ROLE) printf 'TICKET_DISPATCH_ROLE=dispatcher\\n' ;;
      TICKET_DISPATCH_PROJECT) printf 'TICKET_DISPATCH_PROJECT=alpha\\n' ;;
      TICKET_DISPATCH_WORKER_TOKEN) printf 'unknown variable: TICKET_DISPATCH_WORKER_TOKEN\\n' >&2; exit 1 ;;
      *) exit 77 ;;
    esac ;;
  list-panes) printf '0\\n' ;;
  if-shell)
    [ "$2" = -F ] && [ "$3" = -t ] && [ "$4" = '$1' ] || exit 77
    [ "$5" = '#{==:#{pid}:#{start_time},31:123}' ] || exit 77
    [ "$6" = "kill-session -t '\\$1'" ] || exit 77
    printf 'Dispatcher server changed\\n' ;;
  *) exit 77 ;;
esac
`,
        { mode: 0o755 },
      );
      const result = invoke(home, ["stop"], socket, { PATH: home });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /dispatcher server changed before stopping/);
      assert.equal(result.stdout, "");
    },
  );

  it.each([
    `{"socket":"relative","lockRoot":null,"lockKey":"${"a".repeat(64)}"}`,
    '{"socket":"/isolated","lockRoot":"relative","lockKey":"aa"}',
    '{"socket":"/isolated","lockRoot":"/scope","lockKey":"../outside"}',
    '{"socket":"/isolated","lockRoot":null,"lockKey":"aa"}',
    `{"socket":"/isolated","lockRoot":null,"lockKey":"${"a".repeat(64)}"}\\n{}`,
  ])("rejects malformed management targets before a mux operation: %s", (response) => {
    const { home } = fixture();
    writeFileSync(
      join(home, "pi-mux"),
      `#!/bin/sh\n[ "$*" = "inspect --dispatch-target" ] || exit 99\nprintf '%b\\n' ${Bun.$.escape(response)}\n`,
      { mode: 0o700 },
    );
    const result = invoke(home, ["status", "--json"]);
    assert.equal(result.code, 1);
    assert.match(JSON.parse(result.stdout).error, /dispatch target/);
  });

  it.skipIf(process.platform === "win32").each(["session row", "diagnostic"])(
    "escapes terminal controls in a text status %s",
    (source) => {
      const { home, socket } = fixture();
      const target = JSON.stringify({ socket, lockRoot: home, lockKey: "ab" });
      const project = "project\u001b\u202e";
      const inventory = JSON.stringify({
        generation: "fixture",
        sessions: [{ name: "handle_test", project, ticketId: "id", created: 1, instanceId: "pi" }],
      });
      const inventoryCommand =
        source === "session row"
          ? `printf '%s\\n' ${Bun.$.escape(inventory)}`
          : `printf '%s\\n' ${Bun.$.escape(project)} >&2; exit 1`;
      writeFileSync(
        join(home, "pi-mux"),
        `#!/bin/sh
case "$2" in
  --dispatch-target) printf '%s\\n' ${Bun.$.escape(target)} ;;
  --dispatch-status) printf '%s\\n' '{"dispatchers":[]}' ;;
  --dispatch-inventory) ${inventoryCommand} ;;
  *) exit 99 ;;
esac
`,
        { mode: 0o700 },
      );

      const result = invoke(home, ["status"]);

      if (source === "session row") {
        assert.equal(result.code, 0, result.stderr);
        assert.match(result.stdout, /^project\\u001b\\u202e\/id\s+handle_test$/m);
      } else {
        assert.equal(result.code, 1);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /cannot verify dispatch inventory: project\\u001b\\u202e\n$/);
      }
    },
  );

  it("prints dispatch help without a ticket store or tmux", () => {
    const { home, socket } = fixture();
    rmSync(join(home, ".agents", "tickets"), { recursive: true });

    const result = invoke(home, ["--help"], socket, { PATH: home });

    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /^usage: ticket dispatch status \[--json\]/m);
    assert.match(
      result.stdout,
      /status shows the dispatcher state, its limit, and existing ticket sessions/,
    );
    assert.match(result.stdout, /ticket dispatch --help/);
    assert.match(result.stdout, /start targets all projects by default/);
    assert.doesNotMatch(result.stdout, /--all|ticket dispatch list/);
    assert.equal(existsSync(socket), false);
  });

  it("returns usage error 2 for invalid dispatch inputs", () => {
    const { home } = fixture();
    const invalid = [
      ["list"],
      ["stop", "extra"],
      ["stop", "--max", "1"],
      ["a"],
      ["--", "a"],
      ["start", "a"],
      ["a", "b"],
      [""],
      ["start", ""],
      ["--max"],
      ["--max", "0"],
      ["--interval"],
      ["--prefix"],
      ["--template"],
      ["--socket", "x"],
      ["-p"],
      ["--project"],
      ["--max", "-p", "x"],
      ["stop", "--interval", "1"],
      ["stop", "--prefix", "x"],
      ["--json"],
    ];
    for (const args of invalid) {
      const result = invoke(home, args);
      assert.equal(result.code, 2, JSON.stringify(args));
      assert.match(result.stderr, /usage: ticket dispatch status \[--json\]/);
      assert.equal(result.stdout, "");
    }
  });

  it.each(["", ".", "..", "../outside", "/tmp/target", "nested/target", "nested\\target"])(
    "rejects invalid project filter %j before accessing directories or starting tmux",
    (project) => {
      const { home, socket } = fixture();
      for (const flag of ["--include", "--exclude"]) {
        const result = invoke(home, ["start", flag, project]);
        assert.equal(result.code, 1);
        assert.equal(result.stderr, `invalid project: ${project}\n`);
        assert.equal(result.stdout, "");
        assert.equal(existsSync(socket), false);
      }
    },
  );

  it("returns code 1 when tmux cannot create the detached dispatcher session", () => {
    const { home } = fixture();
    rmSync(join(home, ".config", "tmux", "pi.conf"));
    const result = invoke(home, []);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^I\/O error: dispatcher start failed for ticket_dispatch_/);
    assert.equal(result.stdout, "");
  });

  it("returns after detached start and watches an empty store without artifacts", () => {
    const { home, socket } = fixture();
    const result = invoke(home, ["start"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout, `dispatcher started: ${dispatcherName(null)}\n`);
    stopDispatcher(home, socket);
    assert.equal(existsSync(join(home, "dispatch.log")), false);
    assert.equal(existsSync(join(home, "fix")), false);
  });

  it("accepts stop when this project's dispatcher is not running", () => {
    const { home } = fixture();
    const result = invoke(home, ["stop"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^dispatcher already stopped: ticket_dispatch_/);
    assert.equal(result.stderr, "");
  });

  it("stops without reading a ticket store or changing cwd", () => {
    const { home } = fixture();
    rmSync(join(home, ".agents", "tickets"), { recursive: true });
    const result = invoke(home, ["stop"]);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, `dispatcher already stopped: ${dispatcherName(null)}\n`);
    assert.equal(existsSync(join(home, "projects")), false);
  });

  it.each(["empty", "invalid", "unsafe-log"])(
    "keeps worker lifecycle or error messages on stdout (%s)",
    async (scenario) => {
      const invalid = scenario !== "empty";
      const { home, socket, store } = fixture();
      if (invalid) writeFileSync(join(store, "broken.md"), "---\nstatus: unknown\n---\n");
      const root = dirname(store);
      const outside = join(home, "outside.jsonl");
      if (scenario === "unsafe-log") {
        const name = dispatchDiagnosticLogName(stubTarget(socket));
        symlinkSync(outside, join(root, name));
      }
      const server = Bun.spawnSync([
        "tmux",
        "-S",
        socket,
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-s",
        "anchor",
        "sleep 60",
      ]);
      assert.equal(server.exitCode, 0, new TextDecoder().decode(server.stderr));
      const worker = Bun.spawn([process.execPath, CLI, "__ticket_dispatch_worker", ""], {
        cwd: home,
        env: {
          ...process.env,
          HOME: home,
          PI_TMUX_SOCKET: socket,
          PATH: `${home}:${process.env.PATH}`,
        },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      const stderrText = new Response(worker.stderr).text();
      let stdout = "";
      const decoder = new TextDecoder();
      for await (const chunk of worker.stdout) {
        stdout += decoder.decode(chunk, { stream: true });
        if (!invalid && stdout.includes("\n")) worker.kill();
      }
      const stderr = await stderrText;
      const code = await worker.exited;
      assert.match(stdout, /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] dispatcher start max=5\n/);
      if (invalid) {
        assert.equal(code, 1, stderr);
        assert.match(stdout, /\] invalid status "unknown"/);
        assert.match(stderr, /^invalid status "unknown"/);
        if (scenario === "unsafe-log") {
          assert.match(stdout, /cannot save dispatch diagnostic log: unsafe ticket store entry/);
          assert.equal(existsSync(outside), false);
        } else {
          const [log] = readdirSync(root).filter((name) => name.endsWith(".jsonl"));
          assert.ok(log, stdout);
          const entry = JSON.parse(readFileSync(join(root, log), "utf8"));
          assert.equal(entry.reason, "dispatcher-error");
          assert.match(entry.detail, /^invalid status "unknown"/);
        }
      } else {
        assert.equal(worker.signalCode, "SIGTERM");
        assert.equal(stderr, "");
      }
      assert.equal(existsSync(join(home, "dispatch.log")), false);
      assert.equal(existsSync(join(home, "fix")), false);
    },
  );

  it("preserves existing log and prompt files", async () => {
    const { home, socket } = fixture();
    const log = join(home, "dispatch.log");
    const prompt = join(home, "fix", "prompt-a.txt");
    writeFileSync(log, "previous log\n");
    mkdirSync(join(home, "fix"));
    writeFileSync(prompt, "previous prompt\n");
    const result = invoke(home, []);
    assert.equal(result.code, 0, result.stderr);
    stopDispatcher(home, socket);
    assert.equal(await Bun.file(log).text(), "previous log\n");
    assert.equal(await Bun.file(prompt).text(), "previous prompt\n");
  });

  it("ignores existing paths that previously held artifacts", async () => {
    const { home, socket } = fixture();
    mkdirSync(join(home, "dispatch.log"));
    writeFileSync(join(home, "fix"), "not a directory");
    const result = invoke(home, []);
    assert.equal(result.code, 0, result.stderr);
    stopDispatcher(home, socket);
    assert.equal(await Bun.file(join(home, "fix")).text(), "not a directory");
  });
});

describe("dispatch snapshot validation", () => {
  it("uses existing ticket validation rather than silently skipping broken tickets", () => {
    const { home, store } = fixture();
    writeFileSync(join(store, "broken.md"), "---\nstatus: unknown\n---\n");
    const result = invoke(home, []);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /^invalid status "unknown"/);
    assert.ok(!result.stderr.includes("I/O error"));
  });
});

describe("global dispatch snapshot validation", () => {
  it("rejects a file as the global cwd for a selected locked ticket before creating a dispatcher", () => {
    const { home, store, socket } = fixture();
    const id = "20261123-010001";
    const cwd = join(home, "projects", basename(home));
    writeFileSync(join(store, `${id}.md`), "---\nstatus: locked\n---\n");
    mkdirSync(join(home, "projects"));
    writeFileSync(cwd, "not a directory");

    const result = invoke(home, ["--status", "locked"]);
    assert.equal(result.code, 1, result.stderr);
    assert.equal(result.stderr.trimEnd(), `I/O error: not a directory: ${cwd}`);
    assert.equal(existsSync(socket), false);

    const openOnly = invoke(home, []);
    assert.equal(openOnly.code, 0, openOnly.stderr);
    stopDispatcher(home, socket);
  });

  it.each(["missing", "invalid"])("fails before dispatching for a %s global store", (kind) => {
    const { home, store, socket } = fixture();
    if (kind === "missing") rmSync(join(home, ".agents", "tickets"), { recursive: true });
    else writeFileSync(join(store, "invalid.md"), "---\nstatus: unknown\n---\n");
    const result = invoke(home, []);
    assert.equal(result.code, 1);
    assert.match(
      result.stderr,
      kind === "missing" ? /^ticket store not found:/ : /^invalid status/,
    );
    assert.equal(existsSync(socket), false);
  });
});

describe("dispatcher lock recovery", () => {
  it.each([
    { name: "start", args: ["start"] },
    { name: "stop", args: ["stop"] },
  ])(
    "recovers $name after a lock holder is killed during its snapshot read",
    async ({ args }) => {
      const { home, socket } = fixture();
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
import { startDispatcher } from ${JSON.stringify(join(import.meta.dir, "dispatch.ts"))};
await startDispatcher({
  command: [],
  async loadSnapshot() {
    console.log("snapshot holds lock");
    await Bun.sleep(60000);
    return [];
  },
});
`,
        ],
        {
          cwd: home,
          env: {
            ...process.env,
            HOME: home,
            PI_TMUX_SOCKET: socket,
            PATH: `${home}:${process.env.PATH}`,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      try {
        const ready = await holder.stdout.getReader().read();
        assert.equal(ready.done, false, "holder exited before acquiring the lock");
        assert.match(new TextDecoder().decode(ready.value), /snapshot holds lock/);
        holder.kill("SIGKILL");
        assert.notEqual(await holder.exited, 0);
        const recovered = invoke(home, [...args], socket);
        assert.equal(recovered.code, 0, recovered.stderr);
        assert.equal(recovered.stderr, "");
        assert.match(recovered.stdout, /dispatcher (started|already stopped):/);
        if (args[0] === "start") stopDispatcher(home, socket);
      } finally {
        holder.kill("SIGKILL");
        await holder.exited;
      }
    },
    15000,
  );
});

describe("dispatch diagnostic log", () => {
  const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

  function readDiagnostics(path: string): DispatchDiagnostic[] {
    return readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as DispatchDiagnostic);
  }

  it("derives one safe file name per SQLite lock target", () => {
    const linux = { socket: "/isolated/a.sock", lockRoot: null, lockKey: "ab".repeat(32) };
    const windows = {
      socket: "C:/isolated/a.sock",
      lockRoot: "C:\\Users\\user\\psmux",
      lockKey: Buffer.from("user 名前空間".toLowerCase()).toString("hex"),
    };
    for (const target of [linux, windows]) {
      const name = dispatchDiagnosticLogName(target);
      assert.match(name, /^\.ticket-dispatch-[0-9a-f]{16}\.jsonl$/);
      assert.ok(isStoreName(name));
    }
    assert.equal(
      dispatchDiagnosticLogName({ ...linux, socket: "/alias/a.sock" }),
      dispatchDiagnosticLogName(linux),
    );
    assert.notEqual(
      dispatchDiagnosticLogName({ ...linux, lockKey: "cd".repeat(32) }),
      dispatchDiagnosticLogName(linux),
    );
    assert.notEqual(
      dispatchDiagnosticLogName({ ...windows, lockRoot: "C:\\Users\\other\\psmux" }),
      dispatchDiagnosticLogName(windows),
    );
  });

  it("records each reason once per judgment and does not repeat it on later ticks", async () => {
    const tickets: TicketSnapshot[] = [
      { id: "existing", status: "open", actionable: true },
      { id: "launched", status: "open", actionable: true },
      { id: "present", status: "open", actionable: true },
      { id: "collision", status: "open", actionable: true },
      { id: "unconfirmed", status: "open", actionable: true },
    ];
    const records: DispatchDiagnostic[] = [];
    const logs: string[] = [];
    let tick = 0;
    await runTicks(5, {
      options: { max: 5 },
      project: "p",
      async loadSnapshot() {
        tick++;
        return tick >= 4
          ? tickets.map((ticket) => ({ ...ticket, status: "closed", actionable: false }))
          : tickets;
      },
      readPiSessions() {
        const sessions = new Map([["s-existing", "existing"]]);
        if (tick === 2) {
          sessions.set("s-launched", "launched");
          sessions.set("s-present", "present");
        }
        return sessions;
      },
      launch(id) {
        switch (id) {
          case "launched":
            return "s-launched";
          case "present":
            return { present: true };
          case "collision":
            return { collision: true };
          default:
            return { unconfirmed: true, detail: "probe: launch reply unavailable" };
        }
      },
      recordDiagnostic(entry) {
        records.push(entry);
      },
      log: (line) => logs.push(line),
    });
    assert.deepEqual(
      records.map(({ project, ticketId, reason }) => [project, ticketId, reason]),
      [
        ["p", "existing", "existing-session"],
        ["p", "launched", "launched"],
        ["p", "present", "existing-session"],
        ["p", "collision", "name-collision"],
        ["p", "unconfirmed", "launch-unconfirmed"],
        ["p", "unconfirmed", "launch-abandoned"],
        ["p", "launched", "session-ended-open"],
        ["p", "present", "session-ended-open"],
      ],
    );
    assert.equal(new Set(records.map(({ run }) => run)).size, 1);
    assert.deepEqual(
      records.filter(({ reason }) => reason === "launched").map((entry) => Object.keys(entry)),
      [["time", "run", "project", "ticketId", "reason"]],
    );
    for (const { time } of records) assert.match(time, ISO_TIME);
    const presentSessions = records.filter(
      ({ ticketId, reason }) => ticketId === "present" && reason === "existing-session",
    );
    assert.equal(
      presentSessions.length,
      1,
      "a present launch and its later inventory row are one judgment",
    );
    assert.deepEqual(
      logs.filter((line) => /^(?:incomplete|done) /.test(line)),
      [
        "incomplete launched status=open session exited without close",
        "incomplete present status=open session exited without close",
        "done existing status=closed",
      ],
    );
  });

  it.skipIf(process.platform !== "linux")(
    "keeps entries across dispatcher restarts with a new run ID",
    async () => {
      const { home, store, socket } = fixture();
      const project = basename(home);
      mkdirSync(join(home, "projects", project), { recursive: true });
      const id = "20260101-000001";
      writeFileSync(join(store, `${id}.md`), "---\nstatus: open\n---\n\n# Ticket\n");
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await runInventoryWorker(
          home,
          socket,
          `*) echo '{"generation":"g","sessions":[]}' ;;`,
          `${id}) echo '{"state":"launched","instanceId":"pi"}' ;;`,
        );
        const stdout = result.stdout;
        assert.match(stdout, /\] incomplete .* session exited without close\n$/);
        assert.doesNotMatch(stdout, /cannot save dispatch diagnostic log/);
      }
      const log = join(home, ".agents", "tickets", dispatchDiagnosticLogName(stubTarget(socket)));
      const entries = readDiagnostics(log);
      assert.deepEqual(
        entries.map(({ project, ticketId, reason }) => [project, ticketId, reason]),
        [
          [project, id, "launched"],
          [project, id, "session-ended-open"],
          [project, id, "launched"],
          [project, id, "session-ended-open"],
        ],
      );
      assert.equal(entries[0]!.run, entries[1]!.run);
      assert.equal(entries[2]!.run, entries[3]!.run);
      assert.notEqual(entries[0]!.run, entries[2]!.run);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "records an inherited session with the new run ID",
    async () => {
      const { home, store, socket } = fixture();
      const project = basename(home);
      mkdirSync(join(home, "projects", project), { recursive: true });
      const id = "20260101-000001";
      writeFileSync(join(store, `${id}.md`), "---\nstatus: open\n---\n\n# Ticket\n");
      const launchCases = `${id}) echo '{"state":"launched","instanceId":"pi"}' ;;`;
      const emptyInventory = `*) echo '{"generation":"g","sessions":[]}' ;;`;
      const first = await runInventoryWorker(home, socket, emptyInventory, launchCases);
      const inherited = JSON.stringify({
        generation: "g",
        sessions: [
          {
            name: sessionName("handle_", `${project}/${id}`, true),
            project,
            ticketId: id,
            created: 1,
            instanceId: "pi",
          },
        ],
      });
      const second = await runInventoryWorker(
        home,
        socket,
        `1) echo '${inherited}' ;;
      ${emptyInventory}`,
        launchCases,
      );
      for (const result of [first, second]) {
        const stdout = result.stdout;
        assert.match(stdout, /\] incomplete .* session exited without close\n$/);
        assert.doesNotMatch(stdout, /cannot save dispatch diagnostic log/);
      }
      assert.doesNotMatch(second.stdout, /\] launched /);
      const log = join(home, ".agents", "tickets", dispatchDiagnosticLogName(stubTarget(socket)));
      const entries = readDiagnostics(log);
      assert.deepEqual(
        entries.map(({ project, ticketId, reason }) => [project, ticketId, reason]),
        [
          [project, id, "launched"],
          [project, id, "session-ended-open"],
          [project, id, "existing-session"],
          [project, id, "session-ended-open"],
        ],
      );
      assert.equal(entries[0]!.run, entries[1]!.run);
      assert.equal(entries[2]!.run, entries[3]!.run);
      assert.notEqual(entries[0]!.run, entries[2]!.run);
    },
  );

  it.skipIf(process.platform !== "linux")(
    "reports the pi-mux exit status when an unconfirmed launch prints no stderr",
    async () => {
      const { home, store, socket } = fixture();
      const project = basename(home);
      mkdirSync(join(home, "projects", project), { recursive: true });
      const id = "20260101-000001";
      writeFileSync(join(store, `${id}.md`), "---\nstatus: open\n---\n\n# Ticket\n");
      const result = await runInventoryWorker(
        home,
        socket,
        `*) echo '{"generation":"g","sessions":[]}' ;;`,
        `${id}) exit 3 ;;`,
      );
      const stderr = result.stderr;
      const STAMP = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /;
      const name = sessionName("handle_", `${project}/${id}`, true);
      const failure = `tmux new-session failed for ${name}: pi-mux exited with status 3`;
      const stdoutMessages = result.stdout.split("\n").map((line) => line.replace(STAMP, ""));
      assert.deepEqual(
        stdoutMessages.filter((line) => line.includes("tmux new-session failed")),
        [failure, failure],
      );
      assert.deepEqual(stderr.trimEnd().split("\n"), [failure, failure]);
      const entries = readDiagnostics(
        join(home, ".agents", "tickets", dispatchDiagnosticLogName(stubTarget(socket))),
      );
      assert.deepEqual(
        entries.map(({ ticketId, reason, detail }) => [ticketId, reason, detail]),
        [
          [id, "launch-unconfirmed", "pi-mux exited with status 3"],
          [id, "launch-abandoned", "pi-mux exited with status 3"],
        ],
      );
    },
  );

  it("keeps only the latest 200 entries per management target", () => {
    const { home } = fixture();
    const previous = process.env.TICKET_HOME;
    process.env.TICKET_HOME = home;
    try {
      const target = stubTarget(join(home, DEFAULT_SOCKET));
      for (let index = 0; index < 205; index++)
        appendDispatchDiagnostic(target, {
          time: "2026-01-01T00:00:00.000Z",
          run: "run",
          project: "p",
          ticketId: `t${index}`,
          reason: "launched",
        });
      const root = join(home, ".agents", "tickets");
      const name = dispatchDiagnosticLogName(target);
      const entries = readDiagnostics(join(root, name));
      assert.equal(entries.length, 200);
      assert.deepEqual(
        entries.map(({ ticketId }) => ticketId),
        Array.from({ length: 200 }, (_, index) => `t${index + 5}`),
      );
      assert.deepEqual(
        readdirSync(root).filter((entry) => entry.startsWith(".ticket-")),
        [name],
      );
    } finally {
      if (previous === undefined) delete process.env.TICKET_HOME;
      else process.env.TICKET_HOME = previous;
    }
  });

  it("logs the reason and keeps dispatching when the diagnostic log cannot be saved", async () => {
    const logs: string[] = [];
    let attempts = 0;
    await runTicks(3, {
      options: { max: 5 },
      project: "p",
      loadSnapshot: async () => [{ id: "a", status: "open", actionable: true }],
      readPiSessions: () => new Map(),
      launch: (_id, name) => name,
      recordDiagnostic() {
        attempts++;
        throw new Error("disk full");
      },
      log: (line) => logs.push(line),
    });
    assert.equal(attempts, 2);
    assert.deepEqual(logs, [
      "dispatcher start max=5",
      "launched a as handle_a",
      "cannot save dispatch diagnostic log: disk full",
      "incomplete a status=open session exited without close",
      "cannot save dispatch diagnostic log: disk full",
    ]);
  });

  it.skipIf(process.platform !== "linux")(
    "never writes the log through a link or outside the store",
    () => {
      const { home, socket } = fixture();
      const previous = process.env.TICKET_HOME;
      const target = stubTarget(socket);
      const entry: DispatchDiagnostic = {
        time: "2026-01-01T00:00:00.000Z",
        run: "run",
        project: "p",
        ticketId: "t",
        reason: "launched",
      };
      try {
        process.env.TICKET_HOME = home;
        const root = join(home, ".agents", "tickets");
        const name = dispatchDiagnosticLogName(target);
        const outside = join(home, "outside.jsonl");
        writeFileSync(outside, "outside\n");
        symlinkSync(outside, join(root, name));
        assert.throws(() => appendDispatchDiagnostic(target, entry), /unsafe ticket store entry/);
        rmSync(join(root, name));
        linkSync(outside, join(root, name));
        assert.throws(() => appendDispatchDiagnostic(target, entry), /unsafe ticket store entry/);
        rmSync(join(root, name));
        const linkedHome = join(home, "linked-home");
        mkdirSync(join(linkedHome, ".agents"), { recursive: true });
        symlinkSync(root, join(linkedHome, ".agents", "tickets"));
        process.env.TICKET_HOME = linkedHome;
        assert.throws(() => appendDispatchDiagnostic(target, entry), /unsafe ticket store entry/);
        assert.equal(readFileSync(outside, "utf8"), "outside\n");
      } finally {
        if (previous === undefined) delete process.env.TICKET_HOME;
        else process.env.TICKET_HOME = previous;
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "reports an unsavable log on stdout and keeps dispatching",
    async () => {
      const { home, store, socket } = fixture();
      const project = basename(home);
      mkdirSync(join(home, "projects", project), { recursive: true });
      const id = "20260101-000001";
      writeFileSync(join(store, `${id}.md`), "---\nstatus: open\n---\n\n# Ticket\n");
      const root = join(home, ".agents", "tickets");
      symlinkSync(
        join(home, "outside.jsonl"),
        join(root, dispatchDiagnosticLogName(stubTarget(socket))),
      );
      const result = await runInventoryWorker(
        home,
        socket,
        `*) echo '{"generation":"g","sessions":[]}' ;;`,
        `${id}) echo '{"state":"launched","instanceId":"pi"}' ;;`,
      );
      const stdout = result.stdout;
      const lines = stdout.trimEnd().split("\n");
      const STAMP = /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] /;
      assert.deepEqual(
        lines.filter((line) => !STAMP.test(line)),
        [],
        stdout,
      );
      const messages = lines.map((line) => line.replace(STAMP, ""));
      assert.equal(messages.length, 5, stdout);
      assert.equal(messages[0], "dispatcher start max=1");
      assert.match(
        messages[1]!,
        new RegExp(`^launched ${project}/${id} as handle_[0-9a-f]+_${id}$`),
      );
      assert.match(
        messages[2]!,
        /^cannot save dispatch diagnostic log: unsafe ticket store entry: .+\.jsonl$/,
      );
      assert.equal(
        messages[3],
        `incomplete ${project}/${id} status=open session exited without close`,
      );
      assert.match(
        messages[4]!,
        /^cannot save dispatch diagnostic log: unsafe ticket store entry: .+\.jsonl$/,
      );
      assert.equal(existsSync(join(home, "outside.jsonl")), false);
      const list = Bun.spawnSync([process.execPath, CLI, "list", "-a", "--json"], {
        cwd: home,
        env: { ...process.env, HOME: home, PATH: `${home}:${process.env.PATH}` },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      });
      assert.equal(list.exitCode, 0, list.stderr.toString());
      assert.deepEqual(JSON.parse(list.stdout.toString()), [
        {
          id,
          status: "open",
          after: null,
          title: "Ticket",
          path: join(store, `${id}.md`),
          project,
        },
      ]);
    },
  );
});
