import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatcherName, workerCommand } from "./dispatch";

const psmux = process.platform === "win32" ? Bun.which("psmux.exe") : null;
const main = join(import.meta.dir, "main.ts");
const ticketId = "20260626-123456";
const token = "6ec4c4f8-3b28-4b3d-ab62-de7790d46e83";
const role = ["-e", "TICKET_DISPATCH_ROLE=dispatcher"];
const sleepSeconds = 180;
const openLaunchTrace = "open-launch-trace";

type Fixture = {
  env: NodeJS.ProcessEnv;
  root: string;
  ticket(...args: string[]): ReturnType<typeof run>;
  tmux(...args: string[]): ReturnType<typeof run>;
  keep(name: string, ...args: string[]): Promise<void>;
  hasSession(name: string): Promise<boolean>;
  sessionWindows(name: string): Promise<number>;
  paneDead(name: string): Promise<boolean>;
};

async function run(argv: string[], env: NodeJS.ProcessEnv, cwd: string, timeoutMs?: number) {
  const child = Bun.spawn(argv, {
    env,
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    timeout: timeoutMs,
    windowsHide: true,
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

function successful(out: Awaited<ReturnType<typeof run>>): string {
  assert.equal(out.code, 0, JSON.stringify(out));
  return out.stdout;
}

async function nativeFixture(
  work: (fixture: Fixture) => Promise<void>,
  {
    remainOnExit = false,
    sleepingWorker = false,
    unconfirmedOpen,
  }: {
    remainOnExit?: boolean;
    sleepingWorker?: boolean;
    unconfirmedOpen?: { project: string; ticketId: string };
  } = {},
) {
  assert.ok(psmux);
  const root = mkdtempSync(join(tmpdir(), "ticket-dispatch-native-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const data = join(root, "registry");
  mkdirSync(data);
  const socket = join(root, "isolated.sock");
  const config = join(root, "psmux.conf");
  writeFileSync(
    config,
    `set -g exit-empty off\nset -g destroy-unattached off\nset -g warm off\n${remainOnExit ? "set -g remain-on-exit on\n" : ""}`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    USERPROFILE: root,
    HOME: root,
    PSMUX_DATA_DIR: data,
    PSMUX_CONFIG_FILE: config,
    PSMUX_NO_WARM: "1",
    PI_TMUX_SOCKET: socket,
    TICKET_TEST_TICK_MS: "100",
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PATH: `${bin};${dirname(psmux)};${process.env.PATH}`,
  };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "PATH" && key !== "PATH") delete env[key];
  }
  for (const key of [
    "TMUX",
    "TMUX_PANE",
    "PSMUX_TARGET_SESSION",
    "PSMUX_TARGET_FULL",
    "PSMUX_ROUTE_WARM",
  ])
    delete env[key];

  function ticket(...args: string[]) {
    return run([process.execPath, main, "dispatch", ...args], env, root);
  }
  function tmux(...args: string[]) {
    return run([psmux!, "-S", socket, ...args], env, root);
  }
  async function keep(name: string, ...args: string[]) {
    const powershell = join(
      process.env.SystemRoot!,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const command = Buffer.from(`Start-Sleep -Seconds ${sleepSeconds}`, "utf16le").toString(
      "base64",
    );
    successful(
      await tmux(
        "new-session",
        "-d",
        "-s",
        name,
        ...args,
        "--",
        powershell,
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        command,
      ),
    );
  }
  async function hasSession(name: string): Promise<boolean> {
    return (await tmux("has-session", "-t", `=${name}`)).code === 0;
  }
  async function sessionWindows(name: string): Promise<number> {
    const session = await tmux("display-message", "-p", "-t", `=${name}`, "#{session_windows}");
    assert.equal(session.code, 0, JSON.stringify(session));
    return Number(session.stdout);
  }
  async function paneDead(name: string): Promise<boolean> {
    const pane = await tmux("display-message", "-p", "-t", `=${name}`, "#{pane_dead}");
    assert.equal(pane.code, 0, JSON.stringify(pane));
    return pane.stdout === "1";
  }
  try {
    const mock = join(root, "mock.ts");
    writeFileSync(
      mock,
      `
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const [inspect, action, socket, ...args] = process.argv.slice(2);
assert.equal(inspect, "inspect");
if (action === "--dispatch-target") {
  assert.equal(socket, undefined);
  console.log(JSON.stringify({ socket: process.env.PI_TMUX_SOCKET, lockRoot: process.env.PSMUX_DATA_DIR, lockKey: "616c706861" }));
  process.exit(0);
}
assert.equal(socket, ${JSON.stringify(socket)});
const unconfirmedOpen = ${JSON.stringify(unconfirmedOpen ?? null)};
if (unconfirmedOpen) {
  const trace = ${JSON.stringify(join(root, openLaunchTrace))};
  if (action === "--dispatch-inventory") {
    const previous = readFileSync(trace, "utf8").split("\\n");
    const lookup = previous.filter((entry) => entry.startsWith("inventory ")).length + 1;
    if (lookup === 2) {
      appendFileSync(trace, "inventory unavailable\\n");
      console.error("inventory reply unavailable");
      process.exit(1);
    }
    const recovered = { ...unconfirmedOpen, name: "handle_recovered", created: 17, instanceId: "recovered" };
    const sessions = lookup === 3 ? [recovered] : [];
    appendFileSync(trace, sessions.length ? "inventory recovered\\n" : "inventory empty\\n");
    if (lookup === 5) {
      const store = join(${JSON.stringify(root)}, ".agents", "tickets", unconfirmedOpen.project);
      appendFileSync(join(store, "broken.md"), "---\\nstatus: invalid\\n---\\n");
    }
    console.log(JSON.stringify({ generation: "0123456789abcdef", sessions }));
    process.exit(0);
  }
  if (action === "--dispatch-open-ticket") {
    const [project, ticketId] = args;
    appendFileSync(trace, "launch " + project + "/" + ticketId + "\\n");
    if (project === unconfirmedOpen.project && ticketId === unconfirmedOpen.ticketId) {
      console.error("launch reply unavailable");
      process.exit(1);
    }
    console.log(JSON.stringify({ state: "launched", instanceId: "replacement" }));
    process.exit(0);
  }
}
function query(...args) {
  return Bun.spawnSync(["psmux.exe", "-S", socket, ...args], {windowsHide: true});
}
function managementGeneration() {
  const result = query("display-message", "-p", "#{server_instance}");
  const generation = result.stdout.toString().trim();
  if (result.exitCode !== 0 || !/^[0-9a-f]{16}$/.test(generation)) {
    console.error("no management generation"); process.exit(1);
  }
  return generation;
}
function environment(name, key) {
  const result = query("show-environment", "-t", "=" + name, key);
  const value = result.stdout.toString().trimEnd();
  if (result.exitCode === 0 && value.startsWith(key + "=")) return value.slice(key.length + 1);
}
function sessions() {
  const result = query("list-sessions", "-F", "#{session_id} #{session_name} #{session_created}");
  if (result.exitCode !== 0) {
    assert.match(result.stderr.toString(), /no server running/);
    return [];
  }
  return result.stdout.toString().trim().split(/\\r?\\n/).filter(Boolean).map((line) => {
    const [sessionId, name, created] = line.split(" ");
    return { sessionId, name, created: Number(created) };
  });
}
function dispatchers() {
  const workers = [];
  for (const { sessionId, name } of sessions()) {
    if (!/^ticket_dispatch_(?:all|[a-f0-9]+)$/.test(name)) continue;
    const owner = environment(name, "TICKET_DISPATCH_PROJECT");
    if (environment(name, "TICKET_DISPATCH_ROLE") !== "dispatcher") continue;
    if (owner === undefined || name !== "ticket_dispatch_" + (owner ? Buffer.from(owner).toString("hex") : "all")) continue;
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(environment(name, "TICKET_DISPATCH_WORKER_TOKEN") ?? "")) continue;
    const panes = query("list-panes", "-s", "-t", sessionId, "-F", "#{pane_dead}").stdout.toString().split(/\\r?\\n/);
    workers.push({ sessionId, name, live: panes.includes("0") });
  }
  return workers;
}
if (action === "--management") {
  if (process.env.TICKET_TEST_MANAGEMENT_READY === "0") {
    console.error("initial restoration pending"); process.exit(1);
  }
  console.log(JSON.stringify({state: "ready", generation: managementGeneration()}));
} else if (action === "--dispatch-inventory") {
  if (process.env.TICKET_TEST_MANAGEMENT_READY === "0") {
    console.error("initial restoration pending"); process.exit(1);
  }
  if (process.env.TICKET_TEST_INVALID_INVENTORY === "1") {
    console.error("incomplete peer inventory"); process.exit(1);
  }
  const generation = managementGeneration();
  const pi = sessions().filter(({ name }) => environment(name, "TICKET_DISPATCH_ROLE") === "pi");
  appendFileSync(${JSON.stringify(join(root, "inventory"))}, "x");
  console.log(JSON.stringify({ generation, sessions: pi.map(({ sessionId, name, created }) => ({
    name, created, instanceId: JSON.stringify([generation, sessionId]),
    project: environment(name, "TICKET_DISPATCH_PROJECT"), ticketId: environment(name, "TICKET_DISPATCH_ID") })) }));
} else if (action === "--dispatch-status") {
  const workers = dispatchers().map(({ name, live }) => ({ name, live,
    settings: live ? environment(name, "TICKET_DISPATCH_SETTINGS") ?? null : null }));
  console.log(JSON.stringify({ dispatchers: workers }));
} else if (action === "--stop-dispatch-worker") {
  assert.equal(args.length, 0);
  const workers = dispatchers();
  for (const { name } of workers) query("kill-session", "-t", "=" + name);
  console.log(JSON.stringify({ stopped: workers.map(({ name }) => name) }));
} else if (action === "--create-dispatch-worker") {
  assert.equal(args.length, 8);
  const [generation, name, project, token, settings, locked, cwd, command] = args;
  assert.equal(generation, managementGeneration());
  assert.equal(name, "ticket_dispatch_" + (project ? Buffer.from(project).toString("hex") : "all"));
  assert.match(token, /^[0-9a-f-]{36}$/);
  assert.ok(JSON.parse(settings).max > 0);
  assert.ok(locked === "0" || locked === "1");
  const worker = JSON.parse(Buffer.from(command, "base64").toString("utf8"));
  const invocation = "& " + worker.map((arg) => "'" + arg.replaceAll("'", "''") + "'").join(" ") + "; exit $LASTEXITCODE";
  const encoded = ${sleepingWorker}
    ? Buffer.from("Start-Sleep -Seconds ${sleepSeconds}", "utf16le").toString("base64")
    : Buffer.from(invocation, "utf16le").toString("base64");
  const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = query("new-session", "-d", "-s", name, "-c", cwd,
    "-e", "TICKET_DISPATCH_WORKER_TOKEN=" + token,
    "-e", "TICKET_DISPATCH_ROLE=dispatcher",
    "-e", "TICKET_DISPATCH_PROJECT=" + project,
    "-e", "TICKET_DISPATCH_SETTINGS=" + settings,
    "--", powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded);
  if (result.exitCode !== 0) console.error(result.stderr.toString());
  process.exit(result.exitCode ?? 1);
} else {
  console.error("Unexpected pi-mux invocation: " + JSON.stringify([inspect, action, socket, ...args])); process.exit(1);
}
`,
    );
    successful(
      await run(
        [process.execPath, "build", "--compile", mock, "--outfile", join(bin, "pi-mux.exe")],
        env,
        root,
      ),
    );
    await work({ env, root, ticket, tmux, keep, hasSession, sessionWindows, paneDead });
  } finally {
    await tmux("kill-server");
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function seedProject(
  root: string,
  project: string,
  { id = ticketId, status = "locked" }: { id?: string; status?: "open" | "locked" } = {},
): void {
  const store = join(root, ".agents", "tickets", project);
  mkdirSync(store, { recursive: true });
  mkdirSync(join(root, "projects", project), { recursive: true });
  writeFileSync(join(store, `${id}.md`), `---\nstatus: ${status}\n---\n\n# Test ticket\n`);
}

async function failWorker(root: string, project: string, exited: () => Promise<boolean>) {
  const invalid = join(root, ".agents", "tickets", project, "broken.md");
  writeFileSync(invalid, "---\nstatus: invalid\n---\n");
  try {
    await waitUntil(exited, "the dispatcher did not exit on a broken ticket");
  } finally {
    rmSync(invalid);
  }
}

async function waitUntil(condition: () => Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() >= deadline) assert.fail(message);
    await Bun.sleep(50);
  }
}

describe.skipIf(!psmux)("native Windows dispatcher with an isolated psmux namespace", () => {
  it("keeps the slot after an unconfirmed launch until the recovered instance disappears", async () => {
    const project = "recovery";
    const nextId = "20260626-123457";
    const firstTicket = `${project}/${ticketId}`;
    const nextTicket = `${project}/${nextId}`;
    await nativeFixture(
      async ({ env, root }) => {
        seedProject(root, project, { status: "open" });
        seedProject(root, project, { id: nextId, status: "open" });
        const trace = join(root, openLaunchTrace);
        writeFileSync(trace, "");

        const command = workerCommand(main, [], { max: 1, include: [project] });
        const result = await run(command, { ...env, TICKET_HOME: root }, root, 30_000);
        assert.equal(result.code, 1, JSON.stringify(result));
        assert.match(result.stderr, /invalid status "invalid"/);
        const log = result.stdout;
        assert.match(result.stderr, /tmux new-session failed.*launch reply unavailable/);
        assert.match(log, /cannot verify dispatch inventory: inventory reply unavailable/);
        assert.ok(
          log.includes(`incomplete ${firstTicket} status=open session exited without close`),
        );
        assert.ok(!log.includes(`launched ${firstTicket} as `), log);
        assert.ok(log.includes(`launched ${nextTicket} as `), log);
        assert.deepEqual(readFileSync(trace, "utf8").trimEnd().split("\n"), [
          "inventory empty",
          `launch ${firstTicket}`,
          "inventory unavailable",
          "inventory recovered",
          "inventory empty",
          `launch ${nextTicket}`,
          "inventory empty",
        ]);
      },
      { unconfirmedOpen: { project, ticketId } },
    );
  }, 60_000);

  it("requires restored management even on an empty store and never stops an external worker name", async () => {
    await nativeFixture(async ({ env, root, ticket, tmux, keep, hasSession, paneDead }) => {
      const project = "empty";
      mkdirSync(join(root, ".agents", "tickets", project), { recursive: true });
      mkdirSync(join(root, "projects", project), { recursive: true });
      const start = ["start", "--status", "locked", "--include", project];
      const absent = await ticket(...start);
      assert.equal(absent.code, 1, JSON.stringify(absent));
      assert.equal((await tmux("list-sessions")).code, 1);
      assert.match(successful(await ticket("stop")), /already stopped/);
      assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
        running: false,
        projects: [{ name: project, included: null }],
      });
      await keep("anchor");
      env.TICKET_TEST_MANAGEMENT_READY = "0";
      for (const args of [
        start,
        ["start", "--include", project],
        ["start", "--include", project, "--status", "open", "--status", "locked"],
      ]) {
        const unready = await ticket(...args);
        assert.equal(unready.code, 1, JSON.stringify(unready));
        assert.match(unready.stderr, /initial restoration pending/);
      }
      assert.equal(successful(await tmux("list-sessions", "-F", "#{session_name}")), "anchor");
      env.TICKET_TEST_MANAGEMENT_READY = "1";
      env.TICKET_TEST_INVALID_INVENTORY = "1";
      const incomplete = await ticket("start", "--status", "locked");
      assert.equal(incomplete.code, 1, JSON.stringify(incomplete));
      assert.match(incomplete.stderr, /incomplete peer inventory/);
      assert.equal(successful(await tmux("list-sessions", "-F", "#{session_name}")), "anchor");
      delete env.TICKET_TEST_INVALID_INVENTORY;
      const name = dispatcherName(null);
      const inventory = join(root, "inventory");
      writeFileSync(inventory, "");
      assert.match(successful(await ticket(...start)), /dispatcher started/);
      await waitUntil(
        async () => readFileSync(inventory).length >= 3,
        "the dispatcher did not keep polling the empty store",
      );
      assert.equal(await hasSession(name), true);
      assert.equal(await paneDead(name), false);
      assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, true);
      assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
      assert.equal(await hasSession(name), false);
      const compiled = join(root, "ticket.exe");
      successful(
        await run([process.execPath, "build", "--compile", main, "--outfile", compiled], env, root),
      );
      writeFileSync(inventory, "");
      assert.match(
        successful(await run([compiled, "dispatch", ...start], env, root)),
        /dispatcher started/,
      );
      await waitUntil(
        async () => readFileSync(inventory).length >= 3,
        "the compiled dispatcher did not keep polling the empty store",
      );
      assert.equal(await paneDead(name), false);
      assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, true);
      assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
      assert.equal(await hasSession(name), false);
      await keep(name);
      assert.match(successful(await ticket("stop")), /already stopped/);
      assert.equal(await hasSession(name), true);
      assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, false);
      const occupied = await ticket(...start);
      assert.equal(occupied.code, 1, JSON.stringify(occupied));
      assert.match(occupied.stderr, /dispatcher start failed for ticket_dispatch_all/);
      assert.equal(await hasSession(name), true);
      assert.equal(await hasSession("anchor"), true);
    });
  }, 60_000);

  it("replaces the single dispatcher, reports all project states and preserves retained Pi sessions", async () => {
    await nativeFixture(async ({ root, ticket, tmux, keep }) => {
      const firstProject = "quote's project";
      const secondProject = "second";
      const emptyProject = "empty";
      const name = dispatcherName(null);
      mkdirSync(join(root, ".agents", "tickets", emptyProject), { recursive: true });
      await keep("anchor");
      for (const [index, project] of [firstProject, secondProject].entries()) {
        seedProject(root, project);
        await keep(
          `handle_retained_${index}`,
          "-e",
          "TICKET_DISPATCH_ROLE=pi",
          "-e",
          `TICKET_DISPATCH_PROJECT=${project}`,
          "-e",
          `TICKET_DISPATCH_ID=${ticketId}`,
        );
      }

      const first = successful(
        await ticket("start", "--status", "locked", "--include", firstProject),
      );
      assert.equal(first, `dispatcher started: ${name}`);
      for (const args of [
        ["start", "--all"],
        ["start", "--project", firstProject],
        ["stop", "--all"],
        ["stop", "--project", firstProject],
        ["status", "--max", "1"],
        ["status", "--json", "--include", firstProject],
      ]) {
        const rejected = await ticket(...args);
        assert.equal(rejected.code, 2, JSON.stringify({ args, ...rejected }));
        assert.match(rejected.stderr, /usage: ticket dispatch/);
      }
      assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
        running: true,
        max: 5,
        include: [firstProject],
        exclude: [],
        statuses: ["locked"],
        projects: [
          { name: emptyProject, included: false },
          { name: firstProject, included: true },
          { name: secondProject, included: false },
        ],
      });
      const [state, count, , , ...retainedRows] = successful(await ticket("status")).split(/\r?\n/);
      assert.equal(state, "Dispatcher: running (max: 5)");
      assert.equal(count, "Ticket sessions present: 2");
      assert.deepEqual(
        retainedRows.map((row) => row.replace(/ {2,}/g, " ")).sort(),
        [
          `${firstProject}/${ticketId} handle_retained_0`,
          `${secondProject}/${ticketId} handle_retained_1`,
        ].sort(),
      );

      const replacement = successful(
        await ticket(
          "start",
          "--include",
          firstProject,
          "--include",
          secondProject,
          "--exclude",
          firstProject,
          "--max",
          "1",
        ),
      );
      assert.equal(replacement, `dispatcher restarted: ${name}`);
      const sessions = successful(await tmux("list-sessions", "-F", "#{session_name}"));
      assert.deepEqual(sessions.split(/\r?\n/).sort(), [
        "anchor",
        "handle_retained_0",
        "handle_retained_1",
        name,
      ]);
      assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
        running: true,
        max: 1,
        include: [firstProject, secondProject],
        exclude: [firstProject],
        statuses: ["open"],
        projects: [
          { name: emptyProject, included: false },
          { name: firstProject, included: false },
          { name: secondProject, included: true },
        ],
      });

      assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
      assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
        running: false,
        projects: [
          { name: emptyProject, included: null },
          { name: firstProject, included: null },
          { name: secondProject, included: null },
        ],
      });
      successful(await tmux("has-session", "-t", "=handle_retained_0"));
      successful(await tmux("has-session", "-t", "=handle_retained_1"));
    });
  }, 90_000);

  it("returns from start once the session exists, without waiting for its worker", async () => {
    await nativeFixture(
      async ({ root, ticket, keep, hasSession, paneDead }) => {
        const project = "empty";
        mkdirSync(join(root, ".agents", "tickets", project), { recursive: true });
        mkdirSync(join(root, "projects", project), { recursive: true });
        await keep("anchor");
        const name = dispatcherName(null);
        const started = await ticket("start", "--status", "locked", "--include", project);
        assert.equal(started.code, 0, JSON.stringify(started));
        assert.equal(started.stdout, `dispatcher started: ${name}`);
        assert.equal(await hasSession(name), true);
        assert.equal(await paneDead(name), false);
        assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
          running: true,
          max: 5,
          include: [project],
          exclude: [],
          statuses: ["locked"],
          projects: [{ name: project, included: true }],
        });
        assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
        assert.equal(await hasSession(name), false);
        assert.equal(await hasSession("anchor"), true);
      },
      { sleepingWorker: true },
    );
  }, 60_000);

  it("replaces the session a failed dispatcher left without panes, then removes it by stop", async () => {
    await nativeFixture(
      async ({ root, ticket, tmux, keep, hasSession, sessionWindows, paneDead }) => {
        const project = "empty";
        mkdirSync(join(root, ".agents", "tickets", project), { recursive: true });
        mkdirSync(join(root, "projects", project), { recursive: true });
        await keep("anchor");
        const name = dispatcherName(null);
        const start = ["start", "--status", "locked", "--include", project];
        assert.match(successful(await ticket(...start)), /dispatcher started/);
        await failWorker(root, project, async () => (await sessionWindows(name)) === 0);
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, false);
        assert.match(successful(await ticket(...start)), /dispatcher restarted/);
        assert.equal(await paneDead(name), false);
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, true);
        await failWorker(root, project, async () => (await sessionWindows(name)) === 0);
        const legacy = dispatcherName(project);
        successful(
          await tmux(
            "new-session",
            "-d",
            "-s",
            legacy,
            ...role,
            "-e",
            `TICKET_DISPATCH_PROJECT=${project}`,
            "-e",
            `TICKET_DISPATCH_WORKER_TOKEN=${token}`,
            "--",
            "cmd.exe",
            "/c",
            "exit",
            "0",
          ),
        );
        await waitUntil(
          async () => (await sessionWindows(legacy)) === 0,
          "legacy worker still alive",
        );
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, false);
        assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
        assert.equal(await hasSession(name), false);
        assert.equal(await hasSession(legacy), false);
        assert.equal(await hasSession("anchor"), true);
        assert.match(successful(await ticket("stop")), /already stopped/);
      },
    );
  }, 90_000);

  it("reports a dispatcher whose worker exited as stopped, and replaces its leftover session", async () => {
    await nativeFixture(
      async ({ root, ticket, keep, hasSession, paneDead }) => {
        const project = "empty";
        mkdirSync(join(root, ".agents", "tickets", project), { recursive: true });
        mkdirSync(join(root, "projects", project), { recursive: true });
        await keep("anchor");
        const name = dispatcherName(null);
        const start = ["start", "--status", "locked", "--include", project];
        assert.match(successful(await ticket(...start)), /dispatcher started/);
        await failWorker(root, project, () => paneDead(name));
        assert.equal(await hasSession(name), true);
        assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
          running: false,
          projects: [{ name: project, included: null }],
        });
        assert.match(successful(await ticket(...start)), /dispatcher restarted/);
        assert.equal(await paneDead(name), false);
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, true);
        await failWorker(root, project, () => paneDead(name));
        assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
        assert.equal(await hasSession(name), false);
        assert.equal(await hasSession("anchor"), true);
      },
      { remainOnExit: true },
    );
  }, 90_000);

  it("stops only the sessions whose role, token and project mark them as its own dispatchers", async () => {
    await nativeFixture(async ({ root, ticket, keep, hasSession }) => {
      const project = "legacy";
      mkdirSync(join(root, "projects", project), { recursive: true });
      await keep("anchor");
      const legacy = dispatcherName(project);
      await keep(
        legacy,
        ...role,
        "-e",
        `TICKET_DISPATCH_PROJECT=${project}`,
        "-e",
        `TICKET_DISPATCH_WORKER_TOKEN=${token}`,
      );
      const unverified: Record<string, string[]> = {
        "pi-role": [
          "-e",
          "TICKET_DISPATCH_ROLE=pi",
          "-e",
          "TICKET_DISPATCH_PROJECT=pi-role",
          "-e",
          `TICKET_DISPATCH_WORKER_TOKEN=${token}`,
        ],
        "other-project": [
          ...role,
          "-e",
          "TICKET_DISPATCH_PROJECT=other",
          "-e",
          `TICKET_DISPATCH_WORKER_TOKEN=${token}`,
        ],
        "bad-token": [
          ...role,
          "-e",
          "TICKET_DISPATCH_PROJECT=bad-token",
          "-e",
          "TICKET_DISPATCH_WORKER_TOKEN=not-a-token",
        ],
        "no-token": [...role, "-e", "TICKET_DISPATCH_PROJECT=no-token"],
      };
      for (const [label, markers] of Object.entries(unverified))
        await keep(dispatcherName(label), ...markers);

      const unverifiedStatus = await ticket("status", "--json");
      assert.equal(unverifiedStatus.code, 1, JSON.stringify(unverifiedStatus));
      assert.match(unverifiedStatus.stderr, /Cannot verify running dispatcher settings/);
      assert.match(successful(await ticket("stop")), /dispatcher stopped/);
      assert.equal(await hasSession(legacy), false);
      for (const label of Object.keys(unverified))
        assert.equal(await hasSession(dispatcherName(label)), true, label);
      assert.equal(await hasSession("anchor"), true);
      assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, false);
      assert.equal(
        successful(await ticket("stop")),
        `dispatcher already stopped: ${dispatcherName(null)}`,
      );
    });
  }, 90_000);

  it("fails closed on a live dispatcher session that carries no settings, and still stops it", async () => {
    await nativeFixture(async ({ ticket, keep, hasSession }) => {
      await keep("anchor");
      const name = dispatcherName(null);
      await keep(
        name,
        ...role,
        "-e",
        "TICKET_DISPATCH_PROJECT=",
        "-e",
        `TICKET_DISPATCH_WORKER_TOKEN=${token}`,
      );
      const unknown = await ticket("status", "--json");
      assert.equal(unknown.code, 1, JSON.stringify(unknown));
      assert.match(unknown.stderr, /Cannot verify running dispatcher settings/);
      assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
      assert.equal(await hasSession(name), false);
      assert.equal(await hasSession("anchor"), true);
    });
  }, 60_000);
});
