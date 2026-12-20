import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { dispatcherName, workerCommand } from "./dispatch";

const main = join(import.meta.dir, "main.ts");
const ticketId = "20260626-123456";
const token = "6ec4c4f8-3b28-4b3d-ab62-de7790d46e83";
const openLaunchTrace = "open-launch-trace";

type Worker = {
  name: string;
  project: string;
  role: string;
  token?: string;
  settings?: string;
  pid?: number;
  live: boolean;
};

type Fixture = {
  env: NodeJS.ProcessEnv;
  root: string;
  ticket(...args: string[]): ReturnType<typeof run>;
  addWorker(worker: Worker): void;
  workers(): Worker[];
  inventoryCount(): number;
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
  { unconfirmedOpen }: { unconfirmedOpen?: { project: string; ticketId: string } } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "ticket-dispatch-native-"));
  const bin = join(root, "bin");
  const data = join(root, "registry");
  mkdirSync(bin);
  mkdirSync(data);
  const registry = join(data, "workers.json");
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    PATHEXT: process.env.PATHEXT,
    TEMP: root,
    TMP: root,
    LOCALAPPDATA: join(root, "local"),
    APPDATA: join(root, "roaming"),
    USERPROFILE: root,
    HOME: root,
    TICKET_WORKER_REGISTRY: registry,
    TICKET_TEST_INVENTORY_TRACE: join(root, "inventory"),
    TICKET_TEST_TICK_MS: "100",
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PATH: [bin, join(process.env.SystemRoot!, "System32"), dirname(process.execPath)].join(";"),
  };

  writeFileSync(registry, "[]");
  writeFileSync(env.TICKET_TEST_INVENTORY_TRACE!, "");

  function loadWorkers(): Worker[] {
    return JSON.parse(readFileSync(registry, "utf8"));
  }

  function saveWorkers(workers: Worker[]): void {
    writeFileSync(registry, JSON.stringify(workers));
  }

  function addWorker(worker: Worker): void {
    saveWorkers([...loadWorkers(), worker]);
  }

  function inventoryCount(): number {
    const trace = readFileSync(env.TICKET_TEST_INVENTORY_TRACE!, "utf8").trim();
    return trace ? trace.split("\n").length : 0;
  }

  function ticket(...args: string[]) {
    return run([process.execPath, main, "dispatch", ...args], env, root);
  }

  try {
    const mock = join(root, "mock.ts");
    writeFileSync(
      mock,
      `
import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const [inspect, action, socket, ...args] = process.argv.slice(2);
assert.equal(inspect, "inspect");
const registry = process.env.TICKET_WORKER_REGISTRY;
const generation = "0123456789abcdef";
function workers() { return JSON.parse(readFileSync(registry, "utf8")); }
function save(rows) { writeFileSync(registry, JSON.stringify(rows)); }
function processIsAlive(pid) { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } }
function isLive(worker) { return worker.live && (worker.pid === undefined || processIsAlive(worker.pid)); }
function target() { return { socket: ${JSON.stringify(join(root, "isolated.sock"))}, lockRoot: dirname(registry), lockKey: "616c706861" }; }
function isOwnedDispatcher(worker) {
  return /^ticket_dispatch_(?:all|[a-f0-9]+)$/.test(worker.name) &&
    worker.role === "dispatcher" && worker.name === "ticket_dispatch_" + (worker.project ? Buffer.from(worker.project).toString("hex") : "all") &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(worker.token ?? "");
}
async function waitForExit(pid) {
  const deadline = Date.now() + 5000;
  while (processIsAlive(pid) && Date.now() < deadline) await Bun.sleep(20);
  if (processIsAlive(pid)) throw new Error("worker did not exit: " + pid);
}
if (action === "--dispatch-target") {
  assert.equal(socket, undefined);
  console.log(JSON.stringify(target()));
} else {
  assert.equal(socket, target().socket);
  if (action === "--dispatch-inventory") {
    if (process.env.TICKET_TEST_MANAGEMENT_READY === "0") { console.error("initial restoration pending"); process.exit(1); }
    if (process.env.TICKET_TEST_INVALID_INVENTORY === "1") { console.error("incomplete peer inventory"); process.exit(1); }
    const inventoryTrace = process.env.TICKET_TEST_INVENTORY_TRACE;
    if (inventoryTrace) appendFileSync(inventoryTrace, "inventory\\n");
    const openTrace = process.env.TICKET_TEST_OPEN_TRACE;
    const lookup = openTrace ? (readFileSync(openTrace, "utf8").match(/^inventory/gm) ?? []).length + 1 : 1;
    const config = ${JSON.stringify(unconfirmedOpen ?? null)};
    if (openTrace && lookup === 2) { appendFileSync(openTrace, "inventory unavailable\\n"); console.error("inventory reply unavailable"); process.exit(1); }
    if (openTrace && lookup === 3 && config) {
      const recovered = { name: "handle_recovered", created: 17, instanceId: "recovered", project: config.project, ticketId: config.ticketId };
      appendFileSync(openTrace, "inventory recovered\\n");
      console.log(JSON.stringify({ generation, sessions: [recovered] }));
      process.exit(0);
    }
    if (openTrace && lookup === 5 && config) writeFileSync(join(process.env.TICKET_HOME, ".agents", "tickets", config.project, "broken.md"), "---\\nstatus: invalid\\n---\\n");
    if (openTrace) appendFileSync(openTrace, "inventory empty\\n");
    const sessions = workers().filter((worker) => worker.role === "pi" && isLive(worker)).map((worker, index) => ({ name: worker.name, project: worker.project, ticketId: "20260626-123456", created: index + 1, instanceId: "pi-" + index }));
    console.log(JSON.stringify({ generation, sessions }));
  } else if (action === "--dispatch-open-ticket") {
    if (process.env.TICKET_TEST_MANAGEMENT_READY === "0") { console.error("Dedicated server has not completed startup restore"); process.exit(1); }
    const [project, id] = args;
    if (process.env.TICKET_TEST_OPEN_TRACE) appendFileSync(process.env.TICKET_TEST_OPEN_TRACE, "launch " + project + "/" + id + "\\n");
    if (project === ${JSON.stringify(unconfirmedOpen?.project)} && id === ${JSON.stringify(unconfirmedOpen?.ticketId)}) { console.error("launch reply unavailable"); process.exit(1); }
    console.log(JSON.stringify({ state: "launched", instanceId: "replacement" }));
  } else if (action === "--dispatch-status") {
    const dispatchers = workers().filter(isOwnedDispatcher).map((worker) => ({ name: worker.name, live: isLive(worker), settings: isLive(worker) ? worker.settings ?? null : null }));
    console.log(JSON.stringify({ dispatchers }));
  } else if (action === "--stop-dispatch-worker") {
    assert.equal(args.length, 0);
    const rows = workers();
    const stopped = rows.filter(isOwnedDispatcher);
    for (const worker of stopped) {
      if (!worker.pid) continue;
      if (processIsAlive(worker.pid)) process.kill(worker.pid);
      await waitForExit(worker.pid);
    }
    save(rows.filter((worker) => !stopped.includes(worker)));
    console.log(JSON.stringify({ stopped: stopped.map(({ name }) => name) }));
  } else if (action === "--create-dispatch-worker") {
    assert.equal(args.length, 8);
    const [server, name, project, workerToken, settings, locked, cwd, command] = args;
    assert.equal(server, generation);
    assert.equal(name, "ticket_dispatch_" + (project ? Buffer.from(project).toString("hex") : "all"));
    assert.match(workerToken, /^[0-9a-f-]{36}$/);
    assert.ok(JSON.parse(settings).max > 0);
    assert.ok(locked === "0" || locked === "1");
    if (workers().some((worker) => worker.name === name)) { console.error("worker name occupied"); process.exit(1); }
    const invocation = process.env.TICKET_TEST_SLEEPING_WORKER === "1" ? [${JSON.stringify(process.execPath)}, "-e", "await Bun.sleep(180000)"] : JSON.parse(Buffer.from(command, "base64").toString("utf8"));
    const child = Bun.spawn(invocation, { cwd, env: { ...process.env, TICKET_DISPATCH_WORKER_TOKEN: workerToken, TICKET_DISPATCH_ROLE: "dispatcher", TICKET_DISPATCH_PROJECT: project, TICKET_DISPATCH_SETTINGS: settings }, stdin: "ignore", stdout: "ignore", stderr: "ignore", windowsHide: true, detached: true });
    child.unref();
    save([...workers(), { name, project, role: "dispatcher", token: workerToken, settings, pid: child.pid, live: true }]);
  } else { console.error("Unexpected pi-mux invocation: " + JSON.stringify([inspect, action, socket, ...args])); process.exit(1); }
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
    await work({
      env,
      root,
      ticket,
      addWorker,
      workers: loadWorkers,
      inventoryCount,
    });
  } finally {
    for (const worker of loadWorkers()) {
      await terminateWorker(worker);
    }
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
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

async function waitUntil(condition: () => Promise<boolean>, message: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!(await condition())) {
    if (Date.now() >= deadline) assert.fail(message);
    await Bun.sleep(50);
  }
}

function workerIsAlive(worker: Worker): boolean {
  if (!worker.pid) return false;
  try {
    process.kill(worker.pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function terminateWorker(worker: Worker): Promise<void> {
  if (!worker.pid) return;
  try {
    process.kill(worker.pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  await waitUntil(async () => !workerIsAlive(worker), `worker did not exit: ${worker.name}`);
}

async function failWorker(root: string, project: string, worker: Worker): Promise<void> {
  writeFileSync(
    join(root, ".agents", "tickets", project, "broken.md"),
    "---\nstatus: invalid\n---\n",
  );
  await waitUntil(
    async () => !workerIsAlive(worker),
    `dispatcher worker did not exit for ${project}`,
  );
}

describe.skipIf(process.platform !== "win32")(
  "native Windows dispatcher with an isolated pi-mux registry",
  () => {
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
          env.TICKET_TEST_OPEN_TRACE = trace;
          const result = await run(
            workerCommand(main, [], { max: 1, include: [project] }),
            { ...env, TICKET_HOME: root },
            root,
            30_000,
          );
          assert.equal(result.code, 1, JSON.stringify(result));
          assert.match(result.stderr, /invalid status "invalid"/);
          assert.match(result.stderr, /pi-mux launch failed.*launch reply unavailable/);
          assert.match(
            result.stdout,
            /cannot verify dispatch inventory: inventory reply unavailable/,
          );
          assert.ok(
            result.stdout.includes(
              `incomplete ${firstTicket} status=open session exited without close`,
            ),
          );
          assert.ok(!result.stdout.includes(`launched ${firstTicket} as `));
          assert.ok(result.stdout.includes(`launched ${nextTicket} as `));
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

    it("requires restored management on an empty store and never stops an external worker name", async () => {
      await nativeFixture(async ({ env, root, ticket, addWorker, workers, inventoryCount }) => {
        const project = "empty";
        mkdirSync(join(root, ".agents", "tickets", project), {
          recursive: true,
        });
        mkdirSync(join(root, "projects", project), { recursive: true });
        const start = ["start", "--status", "locked", "--include", project];
        env.TICKET_TEST_MANAGEMENT_READY = "0";
        assert.equal((await ticket(...start)).code, 1);
        assert.match(successful(await ticket("stop")), /already stopped/);
        assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
          running: false,
          projects: [{ name: project, included: null }],
        });
        addWorker({
          name: "anchor",
          project: "",
          role: "external",
          live: true,
        });
        seedProject(root, "unrestored", { status: "open" });
        const rejected = await ticket("one", "--project", "unrestored", ticketId);
        assert.equal(rejected.code, 1);
        assert.match(
          rejected.stderr,
          /pi-mux launch failed for .*: .*has not completed startup restore/,
        );
        for (const args of [
          start,
          ["start", "--include", project],
          ["start", "--include", project, "--status", "open", "--status", "locked"],
        ]) {
          const unready = await ticket(...args);
          assert.equal(unready.code, 1, JSON.stringify(unready));
          assert.match(unready.stderr, /initial restoration pending/);
        }
        assert.deepEqual(
          workers().map(({ name }) => name),
          ["anchor"],
        );
        env.TICKET_TEST_MANAGEMENT_READY = "1";
        env.TICKET_TEST_INVALID_INVENTORY = "1";
        const incomplete = await ticket("start", "--status", "locked");
        assert.equal(incomplete.code, 1, JSON.stringify(incomplete));
        assert.match(incomplete.stderr, /incomplete peer inventory/);
        assert.deepEqual(
          workers().map(({ name }) => name),
          ["anchor"],
        );
        delete env.TICKET_TEST_INVALID_INVENTORY;
        const sourceInventoryStart = inventoryCount();
        assert.match(successful(await ticket(...start)), /dispatcher started/);
        await waitUntil(
          async () => workers().some(({ name, pid }) => name === dispatcherName(null) && !!pid),
          "dispatcher worker was not registered",
        );
        await waitUntil(
          async () => inventoryCount() >= sourceInventoryStart + 3,
          "source dispatcher did not poll inventory three times",
        );
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, true);
        assert.equal(
          successful(await ticket("stop")),
          `dispatcher stopped: ${dispatcherName(null)}`,
        );
        assert.equal(
          workers().some(({ name }) => name === dispatcherName(null)),
          false,
        );
        assert.deepEqual(
          workers().map(({ name }) => name),
          ["anchor"],
        );
        const compiled = join(root, "ticket.exe");
        successful(
          await run(
            [process.execPath, "build", "--compile", main, "--outfile", compiled],
            env,
            root,
          ),
        );
        const compiledInventoryStart = inventoryCount();
        assert.match(
          successful(await run([compiled, "dispatch", ...start], env, root)),
          /dispatcher started/,
        );
        await waitUntil(
          async () => inventoryCount() >= compiledInventoryStart + 3,
          "compiled dispatcher did not poll inventory three times",
        );
        assert.equal(
          JSON.parse(successful(await run([compiled, "dispatch", "status", "--json"], env, root)))
            .running,
          true,
        );
        assert.match(
          successful(await run([compiled, "dispatch", "stop"], env, root)),
          /dispatcher stopped/,
        );
        assert.deepEqual(
          workers().map(({ name }) => name),
          ["anchor"],
        );
        const occupiedName = dispatcherName(null);
        addWorker({
          name: occupiedName,
          project: "",
          role: "external",
          live: true,
        });
        assert.match(successful(await ticket("stop")), /already stopped/);
        const occupied = await ticket(...start);
        assert.equal(occupied.code, 1);
        assert.match(occupied.stderr, /dispatcher start failed for ticket_dispatch_all/);
        assert.equal(
          workers().some(({ name, role }) => name === occupiedName && role === "external"),
          true,
        );
      });
    }, 60_000);

    it("replaces the single dispatcher, reports project states and preserves retained Pi sessions", async () => {
      await nativeFixture(async ({ root, ticket, addWorker, workers }) => {
        const firstProject = "quote's project";
        const secondProject = "second";
        const emptyProject = "empty";
        mkdirSync(join(root, ".agents", "tickets", emptyProject), {
          recursive: true,
        });
        for (const [index, project] of [firstProject, secondProject].entries()) {
          seedProject(root, project);
          addWorker({
            name: `handle_retained_${index}`,
            project,
            role: "pi",
            live: true,
          });
        }
        assert.equal(
          successful(await ticket("start", "--status", "locked", "--include", firstProject)),
          `dispatcher started: ${dispatcherName(null)}`,
        );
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
        const statusText = successful(await ticket("status"));
        const [state, count, , , ...retainedRows] = statusText.split(/\r?\n/);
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
        assert.equal(replacement, `dispatcher restarted: ${dispatcherName(null)}`);
        assert.equal(workers().filter(({ role }) => role === "pi").length, 2);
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
        assert.equal(
          successful(await ticket("stop")),
          `dispatcher stopped: ${dispatcherName(null)}`,
        );
        assert.equal(workers().filter(({ role }) => role === "pi").length, 2);
        assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
          running: false,
          projects: [
            { name: emptyProject, included: null },
            { name: firstProject, included: null },
            { name: secondProject, included: null },
          ],
        });
      });
    }, 90_000);

    it("returns from start once the sleeping worker exists without waiting for it to exit", async () => {
      await nativeFixture(async ({ env, root, ticket, workers }) => {
        const project = "empty";
        mkdirSync(join(root, ".agents", "tickets", project), {
          recursive: true,
        });
        mkdirSync(join(root, "projects", project), { recursive: true });
        env.TICKET_TEST_SLEEPING_WORKER = "1";
        const name = dispatcherName(null);
        const started = await ticket("start", "--status", "locked", "--include", project);
        assert.equal(started.code, 0, JSON.stringify(started));
        assert.equal(started.stdout, `dispatcher started: ${name}`);
        const sleepingWorker = workers().find((worker) => worker.name === name)!;
        assert.equal(workerIsAlive(sleepingWorker), true);
        assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
          running: true,
          max: 5,
          include: [project],
          exclude: [],
          statuses: ["locked"],
          projects: [{ name: project, included: true }],
        });
        assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
        await waitUntil(
          async () => !workerIsAlive(sleepingWorker),
          "stop did not wait for the sleeping worker to exit",
        );
      });
    }, 60_000);

    it("replaces a failed worker and removes a dead owned row with stop", async () => {
      await nativeFixture(async ({ root, ticket, addWorker, workers }) => {
        const project = "empty";
        mkdirSync(join(root, ".agents", "tickets", project), {
          recursive: true,
        });
        mkdirSync(join(root, "projects", project), { recursive: true });
        const name = dispatcherName(null);
        const start = ["start", "--status", "locked", "--include", project];
        assert.match(successful(await ticket(...start)), /dispatcher started/);
        const firstWorker = workers().find((row) => row.name === name)!;
        await failWorker(root, project, firstWorker);
        assert.deepEqual(JSON.parse(successful(await ticket("status", "--json"))), {
          running: false,
          projects: [{ name: project, included: null }],
        });
        rmSync(join(root, ".agents", "tickets", project, "broken.md"));
        assert.match(successful(await ticket(...start)), /dispatcher restarted/);
        const restartedWorker = workers().find((row) => row.name === name)!;
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, true);
        await failWorker(root, project, restartedWorker);
        const legacy = dispatcherName(project);
        addWorker({
          name: legacy,
          project,
          role: "dispatcher",
          token,
          live: false,
        });
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, false);
        assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
        assert.equal(
          workers().some(({ name: workerName }) => workerName === legacy),
          false,
        );
        assert.equal(
          workers().some(({ name: workerName }) => workerName === name),
          false,
        );
      });
    }, 90_000);

    it("stops only dispatchers with matching role, token and project", async () => {
      await nativeFixture(async ({ root, ticket, addWorker, workers }) => {
        const project = "legacy";
        mkdirSync(join(root, "projects", project), { recursive: true });
        const legacy = dispatcherName(project);
        addWorker({
          name: legacy,
          project,
          role: "dispatcher",
          token,
          live: true,
        });
        const unverified: Worker[] = [
          {
            name: dispatcherName("pi-role"),
            project: "pi-role",
            role: "pi",
            token,
            live: true,
          },
          {
            name: dispatcherName("other-project"),
            project: "other",
            role: "dispatcher",
            token,
            live: true,
          },
          {
            name: dispatcherName("bad-token"),
            project: "bad-token",
            role: "dispatcher",
            token: "not-a-token",
            live: true,
          },
          {
            name: dispatcherName("no-token"),
            project: "no-token",
            role: "dispatcher",
            live: true,
          },
        ];
        unverified.forEach(addWorker);
        const status = await ticket("status", "--json");
        assert.equal(status.code, 1, JSON.stringify(status));
        assert.match(status.stderr, /Cannot verify running dispatcher settings/);
        assert.match(successful(await ticket("stop")), /dispatcher stopped/);
        assert.deepEqual(
          workers().map(({ name }) => name),
          unverified.map(({ name }) => name),
        );
        assert.equal(JSON.parse(successful(await ticket("status", "--json"))).running, false);
        assert.equal(
          successful(await ticket("stop")),
          `dispatcher already stopped: ${dispatcherName(null)}`,
        );
      });
    }, 90_000);

    it("fails closed on a live dispatcher with missing settings and still stops it", async () => {
      await nativeFixture(async ({ ticket, addWorker, workers }) => {
        const name = dispatcherName(null);
        addWorker({
          name,
          project: "",
          role: "dispatcher",
          token,
          live: true,
        });
        const unknown = await ticket("status", "--json");
        assert.equal(unknown.code, 1, JSON.stringify(unknown));
        assert.match(unknown.stderr, /Cannot verify running dispatcher settings/);
        assert.equal(successful(await ticket("stop")), `dispatcher stopped: ${name}`);
        assert.equal(
          workers().some((worker) => worker.name === name),
          false,
        );
      });
    }, 60_000);
  },
);
