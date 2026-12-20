import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { dispatcherName } from "./dispatch";

const ticketMain = join(import.meta.dir, "main.ts");
const muxMain = resolve(import.meta.dir, "../../../../.local/cli.exact/pi-mux/src/main.ts");
const openTemplate = join(import.meta.dir, "..", "dispatch-prompt.md");
const lockedTemplate = join(import.meta.dir, "..", "dispatch-locked-prompt.md");
const project = "quote's project";
const otherProject = "second";
const firstId = "20301108-140000";
const secondId = "20301108-140001";
const ownerId = "6ec4c4f8-3b28-4b3d-ab62-de7790d46e83";
const testTimeoutMs = 120_000;
const tickMs = 150;
const noLaunchObservationMs = 1_500;

function recordingPi(launchesDir: string): string {
  return String.raw`
import "./fixture-pi.mjs";
import { realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const cwd = realpathSync(process.cwd());
const id = process.env.PI_TMUX_SESSION_ID;
const file=join(process.env.PI_CODING_AGENT_SESSION_DIR,id+".jsonl");
writeFileSync(file,JSON.stringify({ type:"session",version:3,id,cwd,timestamp:new Date().toISOString() })+"\n");
const output = join(${JSON.stringify(launchesDir)}, process.pid + ".json");
writeFileSync(output + ".tmp", JSON.stringify({ argv, cwd, id, pid:process.pid }));
renameSync(output + ".tmp", output);
`;
}

type Launch = { argv: string[]; cwd: string; id: string; pid: number };

function writeLockHistory(sessions: string, cwd: string, file: string, id: string) {
  const records = [
    { type: "session", version: 3, id: ownerId, cwd, timestamp: "2030-11-08T14:00:00.000Z" },
    {
      type: "message",
      id: "call",
      parentId: null,
      timestamp: "2030-11-08T14:00:01.000Z",
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "lock",
            name: "ticket_set",
            arguments: { selector: id, project, status: "locked" },
          },
        ],
      },
    },
    {
      type: "message",
      id: "result",
      parentId: "call",
      timestamp: "2030-11-08T14:00:02.000Z",
      message: {
        role: "toolResult",
        toolCallId: "lock",
        toolName: "ticket_set",
        isError: false,
        content: [
          { type: "text", text: `updated ${id}\nstatus: locked\nafter: null\npath: ${file}` },
        ],
      },
    },
  ];
  const sessionFile = join(sessions, `${ownerId}.jsonl`);
  writeFileSync(sessionFile, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  return sessionFile;
}

async function nativeFixture(work: (fixture: ReturnType<typeof commands>) => Promise<void>) {
  const node = Bun.which("node.exe");
  const systemRoot = process.env.SystemRoot;
  assert.ok(node && systemRoot, "Windows node.exe is required");
  const root = mkdtempSync(join(tmpdir(), "ticket-native-"));
  const fixture = commands(root, {
    PATH: [root, dirname(node), join(systemRoot, "System32")].join(";"),
    SystemRoot: systemRoot,
    PATHEXT: process.env.PATHEXT,
    TEMP: root,
    TMP: root,
    APPDATA: join(root, "roaming"),
    LOCALAPPDATA: join(root, "local"),
  });
  try {
    await fixture.prepare();
    await work(fixture);
  } finally {
    await fixture.stopServer();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function commands(root: string, systemEnv: NodeJS.ProcessEnv) {
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const extension = join(agent, "extensions", "pi-extensions");
  const logFile = join(root, "worker.log");
  const sessions = join(root, "sessions");
  const launchesDir = join(root, "launches");
  const socket = join(home, ".local", "state", "pi-tmux", "server.sock");
  const muxExe = join(root, "pi-mux.exe");
  const ticketExe = join(root, "ticket.exe");
  const env = {
    ...systemEnv,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: sessions,
    PI_TMUX_SOCKET: socket,
    TICKET_TEST_TICK_MS: String(tickMs),
    npm_config_prefix: root,
  };

  async function runWithSocket(target: string, ...argv: string[]) {
    const child = Bun.spawn(argv, {
      env: {
        ...env,
        PI_TMUX_SOCKET: target,
        PI_CODING_AGENT_DIR:
          target.toLowerCase() === socket.toLowerCase() ? agent : join(root, "other-agent"),
      },
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30_000,
      windowsHide: true,
    });
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code, stdout: stdout.trim(), stderr: stderr.trim() };
  }
  function run(...argv: string[]) {
    return runWithSocket(socket, ...argv);
  }
  async function ok(...argv: string[]) {
    const result = await run(...argv);
    assert.equal(result.code, 0, JSON.stringify({ argv, ...result }));
    return result.stdout;
  }
  async function prepare() {
    const npm = join(root, "node_modules", "npm", "bin");
    const name = "@earendil-works/pi-coding-agent";
    const pkg = join(root, "node_modules", name);
    for (const directory of [extension, sessions, launchesDir, npm, pkg])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(extension, "index.ts"), "export default () => {};\n");
    writeFileSync(join(root, "npm.cmd"), "");
    writeFileSync(
      join(npm, "npm-cli.js"),
      "console.log(" + JSON.stringify(join(root, "node_modules")) + ");",
    );
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ name, type: "module", bin: { pi: "cli.js" } }),
    );
    writeFileSync(
      join(pkg, "fixture-pi.mjs"),
      readFileSync(join(import.meta.dir, "fixture-pi.mjs")),
    );
    writeFileSync(join(pkg, "cli.js"), recordingPi(launchesDir));
    const uvx = join(root, "uvx.ts");
    writeFileSync(uvx, "process.exit(0);");
    await ok(process.execPath, "build", "--compile", uvx, "--outfile", join(root, "uvx.exe"));
    await ok(process.execPath, "build", "--compile", muxMain, "--outfile", muxExe);
    const banner = `import {appendFileSync as recordWorkerLine} from "node:fs";
if(process.argv[2]==="__ticket_dispatch_worker") console.log = (line) => recordWorkerLine(${JSON.stringify(logFile)},line+"\\n");`;
    await ok(
      process.execPath,
      "build",
      "--compile",
      ticketMain,
      "--banner",
      banner,
      "--outfile",
      ticketExe,
    );
  }
  async function restore() {
    await ok(muxExe, "restore");
    const management = JSON.parse(await ok(muxExe, "inspect", "--management", socket));
    assert.equal(management.state, "ready");
    assert.ok(management.generation);
  }
  async function stopServer() {
    if (existsSync(socket)) await ok(muxExe, "stop", "--force");
  }
  function dispatch(...args: string[]) {
    return ok(ticketExe, "dispatch", ...args);
  }
  function runDispatch(...args: string[]) {
    return run(ticketExe, "dispatch", ...args);
  }
  async function assertDispatcherLockScope() {
    const alias = socket.toUpperCase();
    assert.notEqual(alias, socket);
    const different = join(dirname(socket), "other.sock");
    const restored = await runWithSocket(different, muxExe, "restore");
    assert.equal(restored.code, 0, restored.stderr);
    const [start, stop, separate] = await Promise.all([
      runWithSocket(alias, ticketExe, "dispatch", "start", "--max", "1"),
      runWithSocket(alias, ticketExe, "dispatch", "stop"),
      runWithSocket(different, ticketExe, "dispatch", "stop"),
    ]).finally(async () => {
      const stopped = await runWithSocket(different, muxExe, "stop", "--force");
      assert.equal(stopped.code, 0, stopped.stderr);
    });
    for (const operation of [start, stop]) {
      assert.equal(operation.code, 1, JSON.stringify(operation));
      assert.match(operation.stderr, /timed out waiting for dispatcher lock/);
    }
    assert.equal(separate.code, 0, JSON.stringify(separate));
    assert.match(separate.stdout, /dispatcher already stopped/);
  }
  async function rejectsDispatch(code: number, reason: RegExp, ...args: string[]) {
    const result = await runDispatch(...args);
    assert.equal(result.code, code, JSON.stringify({ args, ...result }));
    assert.match(result.stderr, reason);
  }
  function projectDir(name: string) {
    return join(home, "projects", name);
  }
  function seed(name: string, id: string, status: "open" | "locked", after?: string) {
    const store = join(home, ".agents", "tickets", name);
    mkdirSync(store, { recursive: true });
    mkdirSync(projectDir(name), { recursive: true });
    const file = join(store, `${id}.md`);
    writeFileSync(
      file,
      `---\nstatus: ${status}\n${after ? `after: ${after}\n` : ""}---\n\n# ${id}\n`,
    );
    return file;
  }
  function seedOwner(file: string, id: string) {
    return writeLockHistory(sessions, projectDir(project), file, id);
  }
  function close(name: string, id: string) {
    return ok(ticketExe, "set", "--project", name, id, '{"status":"closed"}');
  }
  function launches(): Launch[] {
    return readdirSync(launchesDir)
      .filter((file) => file.endsWith(".json"))
      .map((file) => JSON.parse(readFileSync(join(launchesDir, file), "utf8")) as Launch);
  }
  async function waitForLaunch(cwd: string, prompt: string): Promise<Launch> {
    const expectedCwd = realpathSync(cwd);
    const deadline = Date.now() + 20_000;
    do {
      const found = launches().find(
        (launch) => launch.cwd === expectedCwd && launch.argv.includes(prompt),
      );
      if (found) return found;
      await Bun.sleep(50);
    } while (Date.now() < deadline);
    assert.fail(
      `Pi did not receive the expected prompt in ${cwd}: ${JSON.stringify({ launches: launches(), log: workerLog() })}`,
    );
  }
  async function assertNoNewLaunches(count: number) {
    const deadline = Date.now() + noLaunchObservationMs;
    while (Date.now() < deadline) {
      assert.equal(launches().length, count, JSON.stringify(launches()));
      await Bun.sleep(tickMs);
    }
    assert.equal(launches().length, count, JSON.stringify(launches()));
  }
  function workerLog() {
    return existsSync(logFile) ? readFileSync(logFile, "utf8") : "";
  }
  async function waitForWorkerLog(pattern: RegExp): Promise<string> {
    const deadline = Date.now() + 15_000;
    let log = "";
    while (Date.now() < deadline) {
      log = workerLog();
      if (pattern.test(log)) return log;
      await Bun.sleep(tickMs);
    }
    assert.match(log, pattern);
    return log;
  }
  async function holdDispatchLock(work: () => Promise<unknown>) {
    const { lockRoot, lockKey } = JSON.parse(await ok(muxExe, "inspect", "--dispatch-target"));
    const lock = new Database(join(lockRoot, "ticket-dispatch", lockKey, "lifecycle.sqlite"), {
      readonly: false,
    });
    try {
      lock.exec("PRAGMA busy_timeout = 2000");
      lock.exec("BEGIN IMMEDIATE");
      await work();
    } finally {
      lock.close();
    }
  }
  function removePiBinary() {
    rmSync(join(root, "node_modules", "@earendil-works", "pi-coding-agent", "cli.js"));
  }
  async function assertStillRunning(launch: Launch) {
    const result = JSON.parse(await ok(muxExe, "inspect", launch.id));
    assert.equal(result.state, "present");
    process.kill(launch.pid, 0);
  }
  async function failIdleDispatcher() {
    const name = "ticket_dispatch_all";
    await waitForWorkerLog(new RegExp(`done ${project}/${firstId} status=closed`));
    assert.equal(JSON.parse(await dispatch("status", "--json")).running, true);
    const invalid = join(home, ".agents", "tickets", project, "broken.md");
    writeFileSync(invalid, "---\nstatus: invalid\n---\n");
    try {
      await waitForDispatcherExit(name);
    } finally {
      rmSync(invalid);
    }
  }
  async function dispatchers(): Promise<{ name: string; live: boolean }[]> {
    return JSON.parse(await ok(muxExe, "inspect", "--dispatch-status", socket)).dispatchers;
  }
  async function waitForDispatcherExit(name: string) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      if (!(await dispatchers()).some((row) => row.name === name && row.live)) return;
      await Bun.sleep(tickMs);
    }
    assert.fail(`the dispatcher ${name} is still alive`);
  }
  async function createWorker(name: string, project: string, token: string) {
    const { generation } = JSON.parse(await ok(muxExe, "inspect", "--dispatch-inventory", socket));
    const command = Buffer.from(
      JSON.stringify([process.execPath, "-e", "await Bun.sleep(60000)"]),
    ).toString("base64");
    return run(
      muxExe,
      "inspect",
      "--create-dispatch-worker",
      socket,
      generation,
      name,
      project,
      token,
      "settings",
      "0",
      root,
      command,
    );
  }
  return {
    socket,
    dispatchers,
    createWorker,
    prepare,
    restore,
    stopServer,
    dispatch,
    runDispatch,
    rejectsDispatch,
    projectDir,
    seed,
    seedOwner,
    close,
    launches,
    waitForLaunch,
    assertNoNewLaunches,
    waitForWorkerLog,
    failIdleDispatcher,
    holdDispatchLock,
    assertDispatcherLockScope,
    removePiBinary,
    assertStillRunning,
  };
}

function openPrompt(id: string) {
  return readFileSync(openTemplate, "utf8").replaceAll("{{ TICKET_ID }}", id);
}

const windowsTest = test.skipIf(process.platform !== "win32");

windowsTest(
  "Windows treats an absent dispatcher as stopped without starting the server",
  async () => {
    await nativeFixture(async (fixture) => {
      const [stop, status] = await Promise.all([
        fixture.runDispatch("stop"),
        fixture.runDispatch("status", "--json"),
      ]);
      assert.equal(existsSync(fixture.socket), false);
      assert.deepEqual([stop.code, status.code], [0, 0], JSON.stringify({ stop, status }));
      assert.equal(stop.stdout, "dispatcher already stopped: ticket_dispatch_all");
      assert.deepEqual(JSON.parse(status.stdout), { running: false, projects: [] });
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows one requires restored management, a full ID and actionable open, then launches once per project and ID",
  async () => {
    await nativeFixture(async (fixture) => {
      fixture.seed(project, firstId, "open");
      fixture.seed(project, secondId, "open", firstId);
      fixture.seed(otherProject, firstId, "open");
      const one = ["one", "--project", project, firstId];
      await fixture.rejectsDispatch(
        1,
        /pi-mux launch failed for .*: .*Dedicated server is not running/,
        ...one,
      );
      await fixture.rejectsDispatch(
        1,
        /Dedicated server is not running/,
        "start",
        "--include",
        project,
      );
      assert.equal(existsSync(fixture.socket), false);
      assert.deepEqual(fixture.launches(), []);
      await fixture.restore();
      await fixture.rejectsDispatch(
        1,
        /ticket not found/i,
        "one",
        "--project",
        project,
        firstId.slice(0, -1),
      );
      await fixture.rejectsDispatch(1, /not actionable/i, "one", "--project", project, secondId);
      const races = await Promise.all([fixture.runDispatch(...one), fixture.runDispatch(...one)]);
      assert.deepEqual(races.map(({ code }) => code).sort(), [0, 1], JSON.stringify(races));
      const first = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));
      await fixture.rejectsDispatch(1, /already running/i, ...one);
      await fixture.dispatch("one", "--project", otherProject, firstId);
      const other = await fixture.waitForLaunch(
        fixture.projectDir(otherProject),
        openPrompt(firstId),
      );
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
      assert.equal(fixture.launches().length, 2);
      await fixture.assertStillRunning(first);
      await fixture.assertStillRunning(other);
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows replaces its dispatcher and shares max with retained Pi, including a case-aliased manual launch",
  async () => {
    await nativeFixture(async (fixture) => {
      const olderLockedId = "20301108-135959";
      fixture.seedOwner(fixture.seed(project, olderLockedId, "locked"), olderLockedId);
      fixture.seed(project, firstId, "open");
      fixture.seed(project, secondId, "open");
      fixture.seed(otherProject, firstId, "open");
      await fixture.restore();
      assert.match(
        await fixture.dispatch("start", "--include", project, "--max", "1"),
        /dispatcher started/,
      );
      const first = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));
      await fixture.rejectsDispatch(1, /already running/i, "one", "--project", project, firstId);
      assert.deepEqual(fixture.launches(), [first]);
      assert.match(
        await fixture.dispatch("start", "--include", otherProject, "--max", "1"),
        /dispatcher restarted: ticket_dispatch_all/,
      );
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);
      await fixture.assertStillRunning(first);
      await fixture.assertNoNewLaunches(1);
      await fixture.close(project, firstId);
      const other = await fixture.waitForLaunch(
        fixture.projectDir(otherProject),
        openPrompt(firstId),
      );
      await fixture.dispatch("stop");
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
      await fixture.assertStillRunning(first);
      await fixture.assertStillRunning(other);
      await fixture.close(otherProject, firstId);
      const projectAlias = project.toUpperCase();
      await fixture.dispatch("one", "--project", projectAlias, secondId);
      const manual = await fixture.waitForLaunch(
        fixture.projectDir(projectAlias),
        openPrompt(secondId),
      );
      const pendingId = "20301108-140002";
      fixture.seed(otherProject, pendingId, "open");
      await fixture.dispatch(
        "start",
        "--max",
        "1",
        "--exclude",
        project,
        "--exclude",
        "unused project",
      );
      await fixture.assertNoNewLaunches(3);
      await fixture.holdDispatchLock(async () => {
        await Promise.all([
          fixture.waitForWorkerLog(/timed out waiting for dispatcher lock/),
          fixture.assertDispatcherLockScope(),
        ]);
      });
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);
      await fixture.close(project, secondId);
      const pending = await fixture.waitForLaunch(
        fixture.projectDir(otherProject),
        openPrompt(pendingId),
      );
      await fixture.dispatch("stop");
      assert.equal(fixture.launches().length, 4);
      await fixture.assertStillRunning(first);
      await fixture.assertStillRunning(manual);
      await fixture.assertStillRunning(pending);
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows reports a failed dispatcher as stopped and starts another without replacing Pi",
  async () => {
    await nativeFixture(async (fixture) => {
      fixture.seed(project, firstId, "open");
      await fixture.restore();
      await fixture.dispatch("start", "--include", project, "--max", "1");
      const first = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));
      await fixture.close(project, firstId);
      await fixture.failIdleDispatcher();
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
      await fixture.assertStillRunning(first);
      fixture.seed(project, secondId, "open");
      assert.match(
        await fixture.dispatch("start", "--include", project, "--max", "2"),
        /dispatcher started/,
      );
      const second = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(secondId));
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);
      await fixture.dispatch("stop");
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
      await fixture.assertStillRunning(first);
      await fixture.assertStillRunning(second);
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows reports a Pi launch failure without confirming manual or automatic startup",
  async () => {
    await nativeFixture(async (fixture) => {
      fixture.seed(project, firstId, "open");
      await fixture.restore();
      fixture.removePiBinary();
      await fixture.rejectsDispatch(
        1,
        /pi-mux launch failed/i,
        "one",
        "--project",
        project,
        firstId,
      );
      await fixture.dispatch("start");
      const log = await fixture.waitForWorkerLog(/pi-mux launch failed/i);
      assert.match(log, /pi-mux launch failed/i);
      assert.doesNotMatch(log, /\b(?:launched|incomplete)\b/);
      await fixture.assertNoNewLaunches(0);
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);
      await fixture.dispatch("stop");
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows start accepts locked alone and shares max across open, locked and projects",
  async () => {
    await nativeFixture(async (fixture) => {
      const file = fixture.seed(project, firstId, "locked");
      const ownerSessionFile = fixture.seedOwner(file, firstId);
      fixture.seed(otherProject, secondId, "open");
      await fixture.restore();
      await fixture.dispatch("start", "--status", "locked");
      const assignment = { project, ticketId: firstId, ownerId, ownerSessionFile };
      const prompt = readFileSync(lockedTemplate, "utf8").replace("{{ ASSIGNMENT }}", () =>
        JSON.stringify(assignment),
      );
      const locked = await fixture.waitForLaunch(fixture.projectDir(project), prompt);
      await fixture.dispatch("stop");
      assert.deepEqual(fixture.launches(), [locked]);
      await fixture.assertStillRunning(locked);

      await fixture.dispatch("start", "--max", "1", "--status", "open", "--status", "locked");
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);
      await fixture.assertNoNewLaunches(1);
      await fixture.close(project, firstId);
      const open = await fixture.waitForLaunch(
        fixture.projectDir(otherProject),
        openPrompt(secondId),
      );
      await fixture.dispatch("stop");
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
      assert.equal(fixture.launches().length, 2);
      await fixture.assertStillRunning(locked);
      await fixture.assertStillRunning(open);
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows removes the failed dispatcher from the server and treats stop as idempotent",
  async () => {
    await nativeFixture(async (fixture) => {
      fixture.seed(project, firstId, "open");
      await fixture.restore();
      await fixture.dispatch("start", "--include", project, "--max", "1");
      const first = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));
      await fixture.close(project, firstId);
      await fixture.failIdleDispatcher();
      const name = "ticket_dispatch_all";
      assert.deepEqual(await fixture.dispatchers(), []);
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
      assert.equal(await fixture.dispatch("stop"), `dispatcher already stopped: ${name}`);
      assert.deepEqual(await fixture.dispatchers(), []);
      await fixture.assertStillRunning(first);
      assert.equal(await fixture.dispatch("stop"), `dispatcher already stopped: ${name}`);
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows stop ends only the verified running dispatcher peer and leaves its launched Pi running",
  async () => {
    await nativeFixture(async (fixture) => {
      fixture.seed(project, firstId, "open");
      await fixture.restore();
      await fixture.dispatch("start", "--include", project, "--max", "1");
      const first = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));
      const name = "ticket_dispatch_all";
      assert.deepEqual(
        (await fixture.dispatchers()).map(({ name, live }) => ({ name, live })),
        [{ name, live: true }],
      );
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);

      assert.equal(await fixture.dispatch("stop"), `dispatcher stopped: ${name}`);

      assert.deepEqual(await fixture.dispatchers(), []);
      await fixture.assertStillRunning(first);
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
    });
  },
  testTimeoutMs,
);

windowsTest(
  "Windows stop ends only the sessions whose role, project and token mark them as its own dispatchers",
  async () => {
    await nativeFixture(async (fixture) => {
      await fixture.restore();
      const legacy = "ticket_dispatch_all";
      const legacyProject = dispatcherName("legacy");
      const created = await fixture.createWorker(legacyProject, "legacy", ownerId);
      assert.equal(created.code, 0, created.stderr);
      for (const [name, target, token] of [
        [legacy, "", "not-a-token"],
        [dispatcherName("other"), "elsewhere", ownerId],
        ["handle_" + firstId, "pi-role", ownerId],
      ] as const) {
        const invalid = await fixture.createWorker(name, target, token);
        assert.equal(invalid.code, 1, JSON.stringify(invalid));
      }
      assert.deepEqual(
        (await fixture.dispatchers()).map((row) => row.name),
        [legacyProject],
      );
      fixture.seed(project, firstId, "open");
      await fixture.dispatch("one", "--project", project, firstId);
      const pi = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));

      const stopped = await fixture.runDispatch("stop");
      assert.equal(stopped.code, 0, JSON.stringify(stopped));
      assert.equal(stopped.stdout, `dispatcher stopped: ${legacy}`);

      assert.deepEqual(await fixture.dispatchers(), []);
      await fixture.assertStillRunning(pi);
      const again = await fixture.runDispatch("stop");
      assert.equal(again.code, 0, JSON.stringify(again));
      assert.match(again.stdout, /dispatcher already stopped: ticket_dispatch_all/);
      await fixture.assertStillRunning(pi);
    });
  },
  testTimeoutMs,
);
