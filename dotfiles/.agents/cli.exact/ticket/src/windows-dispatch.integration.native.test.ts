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
import { fixturePathWithUvx } from "../../../../.local/cli.exact/pi-mux/src/windows/test-support/windows-native-cleanup";
import { writeWindowsNpmPiFixture } from "../../../../.local/cli.exact/pi-mux/src/windows/test-support/windows-npm-fixture";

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
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const argv = process.argv.slice(2);
const cwd = realpathSync(process.cwd());
const [socket] = process.env.TMUX.split(",");
const pane = process.env.TMUX_PANE;
function tmux(...args) {
  return execFileSync("tmux.exe", ["-S", socket, ...args], { encoding: "utf8", windowsHide: true }).trim();
}
const [name, panePid] = tmux("display-message", "-p", "-t", pane, "#{session_name}\t#{pane_pid}").split("\t");
const id = process.env.PI_TMUX_SESSION_ID;
if (id) {
  const file = argv[0] === "--session" ? realpathSync(argv[1]) : join(process.env.PI_CODING_AGENT_SESSION_DIR, id + ".jsonl");
  if (process.env.PI_TMUX_STARTUP_MODE === "create" && !existsSync(file))
    writeFileSync(file, JSON.stringify({ type: "session", version: 3, id, cwd, timestamp: new Date().toISOString() }) + "\n");
  const metadata = Buffer.from(JSON.stringify({
    id, cwd, file, pid: Number(panePid), processPid: process.pid,
    startup: "ready", token: process.env.PI_TMUX_LAUNCH_TOKEN,
  })).toString("base64");
  tmux("set-option", "-p", "-t", pane, "@pi-tmux-session", metadata);
}
const output = join(${JSON.stringify(launchesDir)}, process.pid + ".json");
writeFileSync(output + ".tmp", JSON.stringify({ argv, cwd, name, panePid }));
renameSync(output + ".tmp", output);
setInterval(() => {}, 1_000);
`;
}

type Launch = { argv: string[]; cwd: string; name: string; panePid: string };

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

async function nativeFixture(
  work: (fixture: ReturnType<typeof commands>) => Promise<void>,
  { remainOnExit = true }: { remainOnExit?: boolean } = {},
) {
  const psmux = Bun.which("psmux.exe");
  const tmux = Bun.which("tmux.exe");
  const node = Bun.which("node.exe");
  const npm = Bun.which("npm.cmd");
  const systemRoot = process.env.SystemRoot;
  assert.ok(
    psmux && tmux && node && npm && systemRoot,
    "Windows psmux, tmux, node and npm are required",
  );
  const root = mkdtempSync(join(tmpdir(), "ticket-native-"));
  const systemEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: fixturePathWithUvx(root, `${root};${dirname(psmux)};${process.env.PATH}`),
  };
  for (const key of Object.keys(systemEnv)) {
    if (
      (key.toUpperCase() === "PATH" && key !== "PATH") ||
      /^(?:TMUX(?:_PANE)?|PSMUX_TARGET_SESSION|PSMUX_TARGET_FULL|PSMUX_ROUTE_WARM|PSMUX_CONFIG_FILE)$/i.test(
        key,
      )
    )
      delete systemEnv[key];
  }
  const fixture = commands(root, psmux, systemRoot, systemEnv, remainOnExit);
  try {
    await fixture.prepare();
    await work(fixture);
  } finally {
    await fixture.stopServer();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

function commands(
  root: string,
  psmux: string,
  systemRoot: string,
  systemEnv: NodeJS.ProcessEnv,
  remainOnExit: boolean,
) {
  const home = join(root, "home");
  const agent = join(home, ".pi", "agent");
  const extension = join(agent, "extensions", "pi-extensions");
  const registry = join(root, "registry");
  const sessions = join(root, "sessions");
  const launchesDir = join(root, "launches");
  const config = join(home, ".config", "psmux", "pi.conf");
  const socket = join(home, ".local", "state", "pi-tmux", "server.sock");
  const muxExe = join(root, "pi-mux.exe");
  const ticketExe = join(root, "ticket.exe");
  const env = {
    ...systemEnv,
    HOME: home,
    USERPROFILE: home,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: sessions,
    PSMUX_DATA_DIR: registry,
    PSMUX_NO_WARM: "1",
    PI_TMUX_SOCKET: socket,
    TICKET_TEST_TICK_MS: String(tickMs),
    npm_config_prefix: root,
  };

  async function runWithSocket(target: string, ...argv: string[]) {
    const child = Bun.spawn(argv, {
      env: { ...env, PI_TMUX_SOCKET: target },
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
  function tmux(...args: string[]) {
    return run(psmux, "-S", socket, "-f", config, ...args);
  }
  async function prepare() {
    for (const directory of [dirname(config), extension, registry, sessions, launchesDir])
      mkdirSync(directory, { recursive: true });
    writeFileSync(
      config,
      `set -g exit-empty off\n${remainOnExit ? "set -g remain-on-exit on\n" : ""}set -g @ticket-native-isolated yes\n`,
    );
    writeFileSync(join(extension, "index.ts"), "export default () => {};\n");
    writeWindowsNpmPiFixture(root, recordingPi(launchesDir));
    await ok(process.execPath, "build", "--compile", muxMain, "--outfile", muxExe);
    await ok(process.execPath, "build", "--compile", ticketMain, "--outfile", ticketExe);
  }
  async function restore() {
    await ok(muxExe, "restore");
    assert.equal(
      await ok(psmux, "-S", socket, "display-message", "-p", "#{@ticket-native-isolated}"),
      "yes",
    );
  }
  async function stopServer() {
    try {
      if (existsSync(muxExe)) await run(muxExe, "stop", "--force");
    } finally {
      if (existsSync(registry)) await tmux("kill-server");
    }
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
    const [start, stop, separate] = await Promise.all([
      runWithSocket(alias, ticketExe, "dispatch", "start", "--max", "1"),
      runWithSocket(alias, ticketExe, "dispatch", "stop"),
      runWithSocket(different, ticketExe, "dispatch", "stop"),
    ]);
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
    const panes = await tmux("capture-pane", "-p", "-S", "-30");
    assert.fail(
      `Pi did not receive the expected prompt in ${cwd}: ${JSON.stringify({ launches: launches(), panes })}`,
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
  async function waitForWorkerLog(name: string, pattern: RegExp): Promise<string> {
    const deadline = Date.now() + 15_000;
    let log = "";
    while (Date.now() < deadline) {
      log = (await tmux("capture-pane", "-p", "-t", `=${name}`, "-S", "-50")).stdout;
      if (pattern.test(log)) return log;
      await Bun.sleep(tickMs);
    }
    assert.match(log, pattern);
    return log;
  }
  async function holdDispatchLock(work: () => Promise<unknown>) {
    const locks = join(registry, "ticket-dispatch");
    const namespaces = readdirSync(locks);
    assert.equal(namespaces.length, 1);
    const lock = new Database(join(locks, namespaces[0]!, "lifecycle.sqlite"), { readonly: false });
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
    const output = await ok(
      psmux,
      "-S",
      socket,
      "list-panes",
      "-t",
      `=${launch.name}`,
      "-F",
      "#{pane_pid}\t#{pane_dead}",
    );
    assert.ok(output.split(/\r?\n/).includes(`${launch.panePid}\t0`), output);
  }
  async function failIdleDispatcher() {
    const name = "ticket_dispatch_all";
    await waitForWorkerLog(name, new RegExp(`done ${project}/${firstId} status=closed`));
    assert.equal(JSON.parse(await dispatch("status", "--json")).running, true);
    const invalid = join(home, ".agents", "tickets", project, "broken.md");
    writeFileSync(invalid, "---\nstatus: invalid\n---\n");
    try {
      await waitForDispatcherExit(name);
    } finally {
      rmSync(invalid);
    }
  }
  async function waitForDispatcherExit(name: string) {
    const deadline = Date.now() + 20_000;
    do {
      const pane = await tmux(
        "display-message",
        "-p",
        "-t",
        `=${name}`,
        "#{session_windows} #{pane_dead}",
      );
      const [windows, deadPane] = pane.stdout.split(" ");
      if (pane.code === 0 && (windows === "0" || deadPane === "1")) return;
      await Bun.sleep(tickMs);
    } while (Date.now() < deadline);
    assert.fail(`the dispatcher pane ${name} is still alive`);
  }
  async function hasSession(name: string): Promise<boolean> {
    return (await tmux("has-session", "-t", `=${name}`)).code === 0;
  }
  async function sessionRow(name: string): Promise<{ id: string; windows: number }> {
    const row = await tmux(
      "display-message",
      "-p",
      "-t",
      `=${name}`,
      "#{session_id} #{session_windows}",
    );
    assert.equal(row.code, 0, JSON.stringify(row));
    const [id, windows] = row.stdout.split(" ");
    return { id: id!, windows: Number(windows) };
  }
  async function keep(name: string, ...args: string[]): Promise<void> {
    const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const command = Buffer.from("Start-Sleep -Seconds 180", "utf16le").toString("base64");
    await ok(
      psmux,
      "-S",
      socket,
      "-f",
      config,
      "new-session",
      "-d",
      "-s",
      name,
      "-c",
      root,
      ...args,
      "--",
      powershell,
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      command,
    );
  }
  function peerRegistryFiles(name: string): string[] {
    return readdirSync(registry).filter((file) => file.includes(`__${name}.`));
  }
  return {
    registry,
    prepare,
    restore,
    stopServer,
    tmux,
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
    hasSession,
    sessionRow,
    keep,
    peerRegistryFiles,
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
  "Windows one requires restored management, a full ID and actionable open, then launches once per project and ID",
  async () => {
    await nativeFixture(async (fixture) => {
      fixture.seed(project, firstId, "open");
      fixture.seed(project, secondId, "open", firstId);
      fixture.seed(otherProject, firstId, "open");
      const one = ["one", "--project", project, firstId];
      await fixture.rejectsDispatch(
        1,
        /tmux new-session failed for .*: .*The dedicated psmux management generation is not running/,
        ...one,
      );
      await fixture.rejectsDispatch(1, /management/i, "start", "--include", project);
      assert.equal((await fixture.tmux("list-sessions")).code, 1);
      assert.deepEqual(
        readdirSync(fixture.registry).filter((file) => /\.(pid|port)$/.test(file)),
        [],
      );
      assert.deepEqual(fixture.launches(), []);

      const unrestoredSession = "unrestored";
      await fixture.keep(unrestoredSession);
      await fixture.rejectsDispatch(
        1,
        /tmux new-session failed for .*: .*has not completed startup restore/,
        ...one,
      );
      assert.equal(await fixture.hasSession(unrestoredSession), true);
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
          fixture.waitForWorkerLog("ticket_dispatch_all", /timed out waiting for dispatcher lock/),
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
  "Windows reports a dispatcher whose worker exited as stopped and replaces its leftover session",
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
        /dispatcher restarted/,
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
  "Windows handles a dispatcher that failed and left a session without panes like the production config",
  async () => {
    await nativeFixture(
      async (fixture) => {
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
          /dispatcher restarted/,
        );
        const second = await fixture.waitForLaunch(
          fixture.projectDir(project),
          openPrompt(secondId),
        );
        assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);
        await fixture.dispatch("stop");
        assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);
        await fixture.assertStillRunning(first);
        await fixture.assertStillRunning(second);
      },
      { remainOnExit: false },
    );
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
      await fixture.rejectsDispatch(1, /new-session failed/i, "one", "--project", project, firstId);
      await fixture.dispatch("start");
      const log = await fixture.waitForWorkerLog("ticket_dispatch_all", /new-session failed/i);
      assert.match(log, /new-session failed/i);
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
  "Windows stop removes the session a failed dispatcher left without windows, like the production config",
  async () => {
    await nativeFixture(
      async (fixture) => {
        fixture.seed(project, firstId, "open");
        await fixture.restore();
        await fixture.dispatch("start", "--include", project, "--max", "1");
        const first = await fixture.waitForLaunch(fixture.projectDir(project), openPrompt(firstId));
        await fixture.close(project, firstId);
        await fixture.failIdleDispatcher();
        const name = "ticket_dispatch_all";
        const leftover = await fixture.sessionRow(name);
        assert.equal(leftover.windows, 0);
        assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, false);

        assert.equal(await fixture.dispatch("stop"), `dispatcher stopped: ${name}`);

        assert.equal(await fixture.hasSession(name), false);
        assert.deepEqual(fixture.peerRegistryFiles(name), []);
        await fixture.assertStillRunning(first);
        assert.equal(await fixture.dispatch("stop"), `dispatcher already stopped: ${name}`);
      },
      { remainOnExit: false },
    );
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
      assert.ok((await fixture.sessionRow(name)).windows > 0);
      assert.equal(JSON.parse(await fixture.dispatch("status", "--json")).running, true);

      assert.equal(await fixture.dispatch("stop"), `dispatcher stopped: ${name}`);

      assert.equal(await fixture.hasSession(name), false);
      assert.deepEqual(fixture.peerRegistryFiles(name), []);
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
      await fixture.keep("anchor");
      const legacy = "ticket_dispatch_all";
      const markers = (token: string, project: string) => [
        "-e",
        "TICKET_DISPATCH_ROLE=dispatcher",
        "-e",
        `TICKET_DISPATCH_PROJECT=${project}`,
        "-e",
        `TICKET_DISPATCH_WORKER_TOKEN=${token}`,
      ];
      const legacyProject = dispatcherName("legacy");
      const piRole = dispatcherName("pi-role");
      const otherProject = dispatcherName("other");
      await fixture.keep(legacyProject, ...markers(ownerId, "legacy"));
      await fixture.keep(legacy, ...markers("not-a-token", ""));
      await fixture.keep(
        piRole,
        "-e",
        "TICKET_DISPATCH_ROLE=pi",
        "-e",
        `TICKET_DISPATCH_PROJECT=pi-role`,
        "-e",
        `TICKET_DISPATCH_WORKER_TOKEN=${ownerId}`,
      );
      await fixture.keep(otherProject, ...markers(ownerId, "somewhere-else"));

      const stopped = await fixture.runDispatch("stop");
      assert.equal(stopped.code, 0, JSON.stringify(stopped));
      assert.equal(stopped.stdout, `dispatcher stopped: ${legacy}`);

      assert.equal(await fixture.hasSession(legacyProject), false);
      assert.deepEqual(fixture.peerRegistryFiles(legacyProject), []);
      for (const name of [legacy, piRole, otherProject, "anchor"])
        assert.equal(await fixture.hasSession(name), true, name);
      const again = await fixture.runDispatch("stop");
      assert.equal(again.code, 0, JSON.stringify(again));
      assert.match(again.stdout, /dispatcher already stopped: ticket_dispatch_all/);
      assert.equal(await fixture.hasSession(legacy), true);
    });
  },
  testTimeoutMs,
);
