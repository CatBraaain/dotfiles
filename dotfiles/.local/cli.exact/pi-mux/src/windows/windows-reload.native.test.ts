import { it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { INITIAL_REQUEST_DIRECTORY } from "../initial-request-files";
import type { ListedWorkspace } from "../session-list";
import {
  fixturePathWithUvx,
  registerWindowsNativeCleanup,
} from "./test-support/windows-native-cleanup";
import { writeWindowsNpmPiFixture } from "./test-support/windows-npm-fixture";
import {
  observeWindowsIdentity,
  inspectWindowsProcess,
  type WindowsProcessIdentity,
} from "./windows-process";

const tmux = process.platform === "win32" ? Bun.which("tmux.exe") : null;
const main = join(import.meta.dir, "..", "main.ts");
const node = process.platform === "win32" && Bun.which("node.exe");

const fixturePi = `
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";

const id = process.env.PI_TMUX_SESSION_ID;
const token = process.env.PI_TMUX_LAUNCH_TOKEN;
const [socket] = process.env.TMUX.split(",");
const pane = process.env.TMUX_PANE;
const log = join(process.env.RELOAD_LOG_DIR, id + ".log");
function tmux(...args) {
  return execFileSync("tmux.exe", ["-S", socket, ...args], { windowsHide: true, encoding: "utf8" }).trim();
}
const [serverPid, pid] = tmux("display-message", "-p", "-t", pane, "#{pid} #{pane_pid}")
  .split(" ").map(Number);
let previous = [];
try {
  previous = readFileSync(log, "utf8").trim().split("\\n").map(JSON.parse);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
function processHasExited(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
    return true;
  }
}
const argv = process.argv.slice(2);
const startupSeparator = argv.indexOf("--");
let file;
if (argv[0] === "--session") {
  file = argv[1];
} else if (previous.length === 0 && argv[0] === "--session-id") {
  file = join(process.env.PI_CODING_AGENT_SESSION_DIR, id + ".jsonl");
} else {
  throw new Error("Expected --session when reopening a saved fixture session");
}
const record = {
  source: { socket, pane, serverPid, pid: process.pid, token },
  panePid: pid, cwd: process.cwd(), file,
  startupArgument: startupSeparator === -1 ? undefined : argv[startupSeparator + 1],
  oldProcessesExited: previous.flatMap(({ source, panePid }) => [source.pid, panePid]).map(processHasExited),
  replacement: process.env.RELOAD_NEW_ENV,
  fileOnly: process.env["RELOAD FILE ONLY"],
  empty: process.env["RELOAD EMPTY"],
  stale: process.env.RELOAD_OLD_ENV,
  hardwareCursor: process.env.PI_HARDWARE_CURSOR,
};
appendFileSync(log, JSON.stringify(record) + "\\n");
if (previous.length > 0 && process.env.RELOAD_DEFER_PUBLICATION) {
  const permit = join(process.env.RELOAD_LOG_DIR, id + ".publish");
  const deadline = Date.now() + 30000;
  while (!existsSync(permit) && Date.now() < deadline) await sleep(40);
  if (!existsSync(permit)) process.exit(3);
}
const metadata = Buffer.from(JSON.stringify({
  id, cwd: record.cwd, file: record.file, pid, processPid: process.pid, startup: "ready", token,
})).toString("base64");
tmux("set-option", "-p", "-t", pane, "@pi-tmux-session", metadata);
setInterval(() => {}, 1_000);
`;

type RecordFromPi = {
  source: { socket: string; pane: string; serverPid: number; pid: number; token: string };
  oldProcessesExited: boolean[];
  replacement?: string;
  fileOnly?: string;
  empty?: string;
  stale?: string;
  hardwareCursor?: string;
  startupArgument?: string;
  cwd: string;
  file: string;
};

async function waitFor(condition: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 12_000;
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the Windows reload fixture");
    await Bun.sleep(40);
  }
}

it.skipIf(!tmux || !node)(
  "reloads only the selected Windows pi and requires proof when it received an initial request",
  async () => {
    assert.ok(tmux);
    const root = mkdtempSync(join(tmpdir(), "pi-mux-reload-"));
    const profile = join(root, "home");
    const conf = join(profile, ".config", "psmux", "pi.conf");
    const agent = join(profile, ".pi", "agent");
    const extension = join(agent, "extensions", "pi-extensions");
    const registry = join(root, "registry");
    const sessions = join(root, "sessions");
    const socket = join(profile, ".local", "state", "pi-tmux", "server.sock");
    const mux = join(root, "pi-mux.exe");
    const sibling = randomUUID();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: profile,
      USERPROFILE: profile,
      LOCALAPPDATA: root,
      PI_CODING_AGENT_DIR: agent,
      PI_CODING_AGENT_SESSION_DIR: sessions,
      PI_TMUX_SOCKET: socket,
      PSMUX_DATA_DIR: registry,
      PSMUX_NO_WARM: "1",
      npm_config_prefix: root,
      PATH: fixturePathWithUvx(root, [root, dirname(tmux), process.env.PATH].join(";")),
      RELOAD_LOG_DIR: root,
      PI_HARDWARE_CURSOR: "0",
    };
    for (const key of Object.keys(env))
      if (
        (["PATH", "LOCALAPPDATA", "PI_TMUX_SOCKET"].includes(key.toUpperCase()) &&
          key !== key.toUpperCase()) ||
        /^(TMUX(?:_PANE)?|PSMUX_TARGET_SESSION|PSMUX_TARGET_FULL|PSMUX_ROUTE_WARM)$/i.test(key)
      )
        delete env[key];

    function run(command: string[], overrides: NodeJS.ProcessEnv = {}) {
      const child = Bun.spawn(command, {
        env: { ...env, ...overrides },
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
        timeout: 35_000,
        windowsHide: true,
      });
      return Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]).then(([code, stdout, stderr]) => ({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    }
    async function ok(command: string[], overrides?: NodeJS.ProcessEnv) {
      const result = await run(command, overrides);
      assert.equal(result.code, 0, JSON.stringify({ command, ...result }));
      return result.stdout;
    }
    async function activeSessions(overrides?: NodeJS.ProcessEnv) {
      const workspaces: ListedWorkspace[] = JSON.parse(
        await ok([mux, "list", "--active", "--json"], overrides),
      );
      return workspaces.flatMap(({ sessions }) => sessions);
    }

    function log(id: string): RecordFromPi[] {
      try {
        return readFileSync(join(root, id + ".log"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        return [];
      }
    }
    const publish = (id: string, phase: string) =>
      ok([
        mux,
        "state",
        id,
        phase,
        "--source",
        JSON.stringify(log(id)[0]!.source),
        "--title",
        JSON.stringify(id),
      ]);

    function seedSavedSession(id: string): string {
      const file = join(sessions, id + ".jsonl");
      writeFileSync(
        file,
        JSON.stringify({
          type: "session",
          version: 3,
          id,
          cwd: root,
          timestamp: "2026-10-01T00:00:00Z",
        }) + "\n",
      );
      return file;
    }

    try {
      for (const path of [dirname(conf), extension, registry, sessions])
        mkdirSync(path, { recursive: true });
      writeFileSync(conf, "set -g exit-empty off\nset -g remain-on-exit on\n");
      writeFileSync(join(extension, "index.ts"), "export default () => {};\n");
      writeWindowsNpmPiFixture(root, fixturePi);
      await ok([process.execPath, "build", "--compile", main, "--outfile", mux]);
      await ok([mux, "restore"]);

      const request = "Handle the initial request";
      const created = await ok([mux, "new", "--detached", request], { RELOAD_OLD_ENV: "stale" });
      const target = /^Pi session (\S+)/.exec(created)?.[1];
      assert.ok(target, created);
      seedSavedSession(target);
      await waitFor(async () => (await activeSessions()).some(({ id }) => id === target));
      await publish(target, "waiting-user");

      const siblingFile = seedSavedSession(sibling);
      await ok([mux, "open", "--detached", "--expect-file", siblingFile, sibling]);
      await publish(sibling, "waiting-user");

      const original = log(target)[0]!;
      assert.equal(original.startupArgument, request);
      assert.equal(original.stale, "stale");
      const other = log(sibling)[0]!;
      const missingProof = await run([mux, "reload", target]);
      assert.equal(missingProof.code, 2, JSON.stringify(missingProof));
      assert.equal(missingProof.stdout, "");
      assert.ok(missingProof.stderr.includes(`${target}: Missing or invalid proof`));
      assert.deepEqual(log(target), [original]);
      function identity(pid: number): WindowsProcessIdentity {
        const observation = inspectWindowsProcess(pid);
        assert.equal(observation.state, "live");
        return observation.identity;
      }
      const siblingProcess = identity(other.source.pid);
      assert.equal(original.hardwareCursor, "1");
      assert.equal(original.source.pane, other.source.pane);
      assert.notEqual(original.source.serverPid, other.source.serverPid);
      await publish(target, "running");
      const sessionsById = await ok([
        tmux,
        "-S",
        socket,
        "-f",
        conf,
        "list-sessions",
        "-F",
        "#{session_name} #{PI_TMUX_SESSION_ID}",
      ]);
      const targetSession = sessionsById.split(/\r?\n/).find((row) => row.endsWith(" " + target));
      assert.ok(targetSession);
      const tmuxTarget = "=" + targetSession.split(" ")[0];
      const scope = [tmux, "-S", socket, "-f", conf];
      const readMetadata = () =>
        ok([...scope, "show-options", "-pqv", "-t", tmuxTarget, "@pi-tmux-session"]);
      const originalMetadata = JSON.parse(
        Buffer.from(await readMetadata(), "base64").toString("utf8"),
      );
      assert.equal(originalMetadata.startup, "ready");
      assert.equal(originalMetadata.reloadReadiness, undefined);
      const pendingMetadata = Buffer.from(
        JSON.stringify({ ...originalMetadata, reloadReadiness: "pending" }),
      ).toString("base64");
      await ok([
        ...scope,
        "set-option",
        "-p",
        "-t",
        tmuxTarget,
        "@pi-tmux-session",
        pendingMetadata,
      ]);
      await ok([...scope, "set-environment", "-u", "-t", tmuxTarget, "PI_TMUX_SESSION_ID"]);
      assert.equal(
        await ok([...scope, "display-message", "-p", "-t", tmuxTarget, "#{PI_TMUX_SESSION_ID}"]),
        "",
      );
      const attemptAt = Date.now();
      const pending = JSON.stringify({ version: 1, sessionId: target, attemptAt });
      const pendingOption = "@pi_session_state_pending";
      await ok([
        tmux,
        "-S",
        socket,
        "-f",
        conf,
        "set-option",
        "-p",
        "-t",
        tmuxTarget,
        pendingOption,
        pending,
      ]);

      let completed = false;
      const fileOnly = "'quoted' \\path; $literal\r\n次の行";
      const reload = run([mux, "reload", target], {
        RELOAD_NEW_ENV: "'quoted' \\path; $literal",
        "RELOAD FILE ONLY": fileOnly,
        "RELOAD EMPTY": "",
        RELOAD_DEFER_PUBLICATION: "1",
      }).finally(() => {
        completed = true;
      });
      await waitFor(async () =>
        (await activeSessions()).some(({ reloadStatus }) => reloadStatus === "waiting-reload"),
      );
      const waiting = (await activeSessions()).filter(
        ({ reloadStatus }) => reloadStatus !== undefined,
      );
      assert.deepEqual(
        waiting.map(({ id }) => id),
        [target],
      );
      assert.equal(waiting[0]?.state, "running");
      assert.deepEqual(waiting[0]?.publishPending, { attemptAt });
      const alternateAgent = { PI_CODING_AGENT_DIR: join(profile, "alternate-agent") };
      const alternateSessions = await activeSessions(alternateAgent);
      assert.deepEqual(
        alternateSessions.filter(({ reloadStatus }) => reloadStatus !== undefined),
        waiting,
      );
      assert.equal(completed, false);
      assert.equal(log(target).length, 1);

      await publish(target, "waiting-user");
      await Bun.sleep(700);
      assert.equal(completed, false);
      assert.equal(log(target).length, 1);
      assert.equal(await readMetadata(), pendingMetadata);
      assert.equal(
        (await activeSessions()).find(({ id }) => id === target)?.reloadStatus,
        "waiting-reload",
      );
      await ok([
        mux,
        "state",
        target,
        "--startup-input-drained",
        "--source",
        JSON.stringify(original.source),
      ]);
      await waitFor(() => log(target).length === 2 || completed);
      if (completed) assert.fail(JSON.stringify(await reload));
      const replacement = log(target)[1]!;
      assert.deepEqual(replacement.oldProcessesExited, [true, true]);
      assert.equal(replacement.source.serverPid, original.source.serverPid);
      assert.equal(replacement.source.pane, original.source.pane);
      assert.notEqual(replacement.source.token, original.source.token);
      assert.equal(replacement.file, original.file);
      assert.equal(replacement.cwd, original.cwd);
      assert.notEqual(replacement.startupArgument, request);
      assert.equal(replacement.stale, undefined);
      assert.equal(replacement.hardwareCursor, "1");
      assert.equal(replacement.replacement, "'quoted' \\path; $literal");
      assert.equal(replacement.fileOnly, fileOnly);
      assert.equal(replacement.empty, "");
      assert.deepEqual(readdirSync(join(root, INITIAL_REQUEST_DIRECTORY)), []);
      assert.deepEqual(log(sibling), [other]);
      assert.equal(observeWindowsIdentity(siblingProcess, inspectWindowsProcess), "present");
      assert.equal(completed, false);
      assert.equal(
        (await activeSessions()).find(({ id }) => id === target)?.reloadStatus,
        "reloading",
      );
      assert.ok((await activeSessions()).every(({ reloadedAt }) => reloadedAt === undefined));
      const publicationCheckStarted = Date.now();
      writeFileSync(join(root, target + ".publish"), "");
      const result = await reload;
      const publicationCheckFinished = Date.now();
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(result.stdout, `reloaded ${target}`);
      assert.equal(
        result.stderr,
        `pi-mux: reload ${target}: waiting for pi to drain its startup input`,
      );
      const published = JSON.parse(Buffer.from(await readMetadata(), "base64").toString("utf8"));
      assert.equal(published.startup, "ready");
      assert.equal(published.reloadReadiness, undefined);
      const settled = await activeSessions();
      assert.ok(settled.every(({ reloadStatus }) => reloadStatus === undefined));
      const reloadedAt = settled.find(({ id }) => id === target)?.reloadedAt;
      assert.ok(reloadedAt && Number.isSafeInteger(reloadedAt));
      assert.ok(reloadedAt >= publicationCheckStarted && reloadedAt <= publicationCheckFinished);
      assert.equal(settled.find(({ id }) => id === sibling)?.reloadedAt, undefined);
      assert.equal(
        (await activeSessions()).find(({ id }) => id === target)?.reloadedAt,
        reloadedAt,
      );
      const observedPending = await ok([
        tmux,
        "-S",
        socket,
        "-f",
        conf,
        "show-options",
        "-pqv",
        "-t",
        tmuxTarget,
        pendingOption,
      ]);
      assert.equal(observedPending, pending);

      const openReload = await run([mux, "reload", sibling]);
      assert.deepEqual(openReload, { code: 0, stdout: `reloaded ${sibling}`, stderr: "" });
      assert.equal(log(sibling).length, 2);
      assert.notEqual(log(sibling)[1]?.source.token, other.source.token);
    } finally {
      registerWindowsNativeCleanup({
        root,
        muxCommand: [mux],
        psmuxCommand: [tmux, "-S", socket, "-f", conf],
        env,
        retryDelayMs: 100,
      });
    }
  },
  75_000,
);
