import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { INITIAL_REQUEST_DIRECTORY } from "./initial-request-files";
import { canonicalSocketPath, tryAcquireLock } from "./locks";
import { parseOperation, type StateSource } from "./main";
import { PANE_FORMAT, RELOAD_COMPLETION_OPTION, sessionName } from "./pane-inventory";
import { ACCEPTED_MESSAGE_OPTION, SEND_DELAY_OPTION } from "./pane-state";
import { REPLACING_PANES_FORMAT, type ListedWorkspace } from "./session-list";
import { setTimeout as delay } from "node:timers/promises";
import type { TmuxConfig } from "./configuration";
import * as mux from "./mux";
import { POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS, type Pane } from "./session-model";
import { closeSession, unregisterWorkspace } from "./session-removal";

const source = join(import.meta.dir, "main.ts");
const realTmux = Bun.which("tmux");
const temporaryRoot = "/tmp/work/dotfiles/fix-pi-mux-close-missing-session";

type Failure = "none" | "legacy-missing-session" | "session-cleanup" | "restore-marker";

class CloseFixture {
  readonly directory: string;
  readonly socket: string;
  readonly cwd: string;
  readonly id = randomUUID();
  readonly otherId = randomUUID();
  readonly restore: string;
  readonly conversation: string;
  readonly env: Record<string, string>;
  readonly conversationBefore = "saved conversation sentinel\n";
  readonly generation = randomUUID();
  readonly launchToken = randomUUID();
  pid = 0;

  constructor(failure: Failure) {
    assert.ok(realTmux, "tmux must be installed for the isolated close tests");
    mkdirSync(temporaryRoot, { recursive: true });
    this.directory = mkdtempSync(join(temporaryRoot, "test-"));
    this.socket = join(this.directory, "runtime/pi-tmux/server.sock");
    this.cwd = join(this.directory, "workspace");
    this.restore = join(this.directory, "agent/pi-tmux/pi-mux-restore.json");
    this.conversation = join(this.directory, "agent/sessions/conversation.jsonl");
    this.env = {
      PATH: `${join(this.directory, "bin")}:${process.env.PATH ?? ""}`,
      HOME: join(this.directory, "home"),
      XDG_RUNTIME_DIR: join(this.directory, "runtime"),
      PI_CODING_AGENT_DIR: join(this.directory, "agent"),
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
    };
    for (const directory of [
      "bin",
      "home/.config/tmux",
      "runtime/pi-tmux",
      "agent/pi-tmux",
      "agent/sessions",
      "agent/extensions/pi-extensions",
      "workspace",
    ])
      mkdirSync(join(this.directory, directory), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.directory, "agent/extensions/pi-extensions/index.ts"), "");
    const sessionError =
      failure === "legacy-missing-session" ? "can't find session:" : "permission denied:";
    writeFileSync(
      join(this.directory, "bin/tmux"),
      `#!/bin/sh
if [ "$1" != -S ] || [ "$2" != ${JSON.stringify(this.socket)} ]; then exit 64; fi
if [ "$5" = set-environment ] && [ "$6" = -u ] && [ ${JSON.stringify(failure)} != none ] && [ ${JSON.stringify(failure)} != restore-marker ]; then
  printf '%s %s\\n' ${JSON.stringify(sessionError)} "$8" >&2
  exit 1
fi
if [ "$5" = set-option ] && [ "$6" = -gu ] && [ ${JSON.stringify(failure)} = restore-marker ]; then
  printf '%s\\n' 'restore marker denied' >&2
  exit 1
fi
exec ${JSON.stringify(realTmux)} "$@"
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(this.directory, "home/.config/tmux/pi.conf"),
      "set -g exit-empty off\nset -g remain-on-exit off\n",
    );
    writeFileSync(this.conversation, this.conversationBefore);
    writeFileSync(
      this.restore,
      JSON.stringify({
        version: 1,
        generation: this.generation,
        workspaces: [{ cwd: this.cwd, sessions: [this.id, this.otherId] }],
      }),
    );
  }

  start(temporary = false): void {
    const [session, pane, pid] = this.tmux([
      "new-session",
      "-d",
      "-s",
      "target",
      "-c",
      this.cwd,
      "-P",
      "-F",
      "#{session_id}\t#{pane_id}\t#{pane_pid}",
      "/bin/sleep",
      "300",
    ]).split("\t");
    assert.ok(session && pane && pid);
    this.pid = Number(pid);
    this.tmux(["set-option", "-g", "@pi-mux-generation", this.generation]);
    this.tmux(["set-environment", "-t", session, "PI_TMUX_SESSION_ID", this.id]);
    if (temporary) this.tmux(["set-environment", "-t", session, "PI_TMUX_TEMPORARY", this.id]);
    this.tmux([
      "set-option",
      "-p",
      "-t",
      pane,
      "@pi-tmux-session",
      Buffer.from(
        JSON.stringify({
          id: this.id,
          cwd: this.cwd,
          file: this.conversation,
          pid: this.pid,
          startup: "ready",
          token: this.launchToken,
        }),
      ).toString("base64"),
    ]);
  }

  tmux(args: string[]): string {
    const result = spawnSync(
      realTmux!,
      ["-S", this.socket, "-f", join(this.directory, "home/.config/tmux/pi.conf"), ...args],
      { env: this.env, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  recordWorktrees(workspaces: unknown): void {
    const file = conversationFile(this.env.PI_CODING_AGENT_DIR!, this.cwd, this.id);
    appendFileSync(
      file,
      `${JSON.stringify({
        type: "custom",
        customType: "session-worktree-metadata",
        id: "e3",
        timestamp: "2026-01-01T00:00:03.000Z",
        data: { sessionId: this.id, workspaces },
      })}\n`,
    );
  }

  close(...args: string[]) {
    return spawnSync(process.execPath, ["run", source, "close", ...args, this.id], {
      cwd: this.cwd,
      env: this.env,
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  snapshot(): { generation: string; workspaces: { cwd: string; sessions: string[] }[] } {
    return JSON.parse(readFileSync(this.restore, "utf8"));
  }

  async cleanup(): Promise<void> {
    try {
      await this.stopAndReapPanes();
    } finally {
      spawnSync(realTmux!, ["-S", this.socket, "kill-server"], {
        env: this.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      const server = spawnSync(realTmux!, ["-S", this.socket, "display-message", "-p", "#{pid}"], {
        env: this.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(server.error, undefined);
      assert.equal(server.status, 1, server.stderr);
      rmSync(this.directory, { recursive: true, force: true });
    }
  }

  private async stopAndReapPanes(): Promise<void> {
    const panePids = new Set<number>();
    if (this.pid > 0) panePids.add(this.pid);
    const hasSessions =
      existsSync(this.socket) && this.tmux(["list-sessions", "-F", "#{session_id}"]);
    if (hasSessions) {
      const panes = this.tmux(["list-panes", "-a", "-F", "#{pane_id}\t#{pane_pid}"]);
      for (const row of panes.split("\n")) {
        const [pane, pidText] = row.split("\t");
        const pid = Number(pidText);
        assert.ok(pane && Number.isSafeInteger(pid) && pid > 0, `Invalid fixture pane: ${row}`);
        panePids.add(pid);
        this.tmux(["kill-pane", "-t", pane]);
      }
    }
    const panePaths = Array.from(panePids, (pid) => `/proc/${pid}`);
    const deadline = Date.now() + 2_000;
    while (panePaths.some(existsSync) && Date.now() < deadline) await Bun.sleep(10);
    assert.deepEqual(
      panePaths.filter(existsSync),
      [],
      "Fixture panes must be reaped before tmux exits",
    );
  }
}

describe("close worktree guard", () => {
  function registeredWorktree(fixture: CloseFixture): string {
    const git = (args: string[]) => {
      const result = spawnSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
        { cwd: fixture.cwd, env: fixture.env, encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
    };
    git(["init", "-q"]);
    git(["commit", "-q", "--allow-empty", "-m", "init"]);
    const path = join(fixture.directory, "worktrees", "remaining");
    git(["worktree", "add", "-q", path]);
    return path;
  }

  it("refuses to close while a recorded worktree is still registered", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const worktree = registeredWorktree(fixture);
      fixture.recordWorktrees([worktree]);
      const before = readFileSync(fixture.restore, "utf8");
      const result = fixture.close();
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(`Cannot close session ${fixture.id}: Worktrees remain: ${worktree}`),
      );
      assert.ok(result.stderr.includes("--force"));
      assert.equal(existsSync(`/proc/${fixture.pid}`), true);
      assert.equal(readFileSync(fixture.restore, "utf8"), before);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to close when the saved session cannot be read", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.recordWorktrees("not-an-array");
      const result = fixture.close();
      assert.equal(result.status, 1, result.stderr);
      assert.ok(
        result.stderr.includes(
          `Cannot close session ${fixture.id}: Invalid workspaces in custom entry e3`,
        ),
      );
      assert.equal(existsSync(`/proc/${fixture.pid}`), true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes with --force while a recorded worktree is still registered", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.recordWorktrees([registeredWorktree(fixture)]);
      const result = fixture.close("--force");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(`/proc/${fixture.pid}`), false);
      assert.deepEqual(fixture.snapshot().workspaces, [
        { cwd: fixture.cwd, sessions: [fixture.otherId] },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes when recorded worktrees no longer exist", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.recordWorktrees([join(fixture.directory, "worktrees", "gone")]);
      const result = fixture.close();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(`/proc/${fixture.pid}`), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes when a recorded directory is no longer a registered worktree", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const leftover = join(fixture.directory, "worktrees", "leftover");
      mkdirSync(leftover, { recursive: true });
      fixture.recordWorktrees([leftover]);
      const result = fixture.close();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(`/proc/${fixture.pid}`), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to close when the worktree list cannot be obtained", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.recordWorktrees([registeredWorktree(fixture)]);
      writeFileSync(
        join(fixture.directory, "bin/git"),
        "#!/bin/sh\nprintf '%s\\n' 'fatal: git unavailable' >&2\nexit 128\n",
        { mode: 0o700 },
      );
      const result = fixture.close();
      assert.equal(result.status, 1, result.stderr);
      assert.ok(
        result.stderr.includes(
          `Cannot close session ${fixture.id}: Git worktree list failed: fatal: git unavailable`,
        ),
      );
      assert.equal(existsSync(`/proc/${fixture.pid}`), true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("skips the worktree check for --if-temporary", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start(true);
      fixture.recordWorktrees([registeredWorktree(fixture)]);
      const result = fixture.close("--if-temporary");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(`/proc/${fixture.pid}`), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects --force together with --if-temporary", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      for (const args of [
        ["--force", "--if-temporary"],
        ["--if-temporary", "--force"],
      ]) {
        const result = fixture.close(...args);
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes("usage: pi-mux"));
      }
      assert.equal(existsSync(`/proc/${fixture.pid}`), true);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("close cleanup", () => {
  for (const failure of ["none", "legacy-missing-session"] as const) {
    it(`removes only the target candidate after its tmux session disappears (${failure})`, async () => {
      const fixture = new CloseFixture(failure);
      try {
        fixture.start();
        const serverPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
        const result = fixture.close();
        const snapshot = fixture.snapshot();
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.signal, null);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, "");
        assert.equal(existsSync(`/proc/${fixture.pid}`), false);
        assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_id}"]), "");
        assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), serverPid);
        assert.equal(
          fixture.tmux(["show-option", "-gqv", "@pi-mux-generation"]),
          fixture.generation,
        );
        assert.deepEqual(snapshot.workspaces, [{ cwd: fixture.cwd, sessions: [fixture.otherId] }]);
        assert.equal(snapshot.generation, fixture.generation);
        assert.equal(readFileSync(fixture.conversation, "utf8"), fixture.conversationBefore);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  for (const failure of ["session-cleanup", "restore-marker"] as const) {
    it(`reports ${failure} failure and keeps restore candidates`, async () => {
      const fixture = new CloseFixture(failure);
      try {
        fixture.start();
        const before = readFileSync(fixture.restore, "utf8");
        const result = fixture.close();
        const expectedError =
          failure === "session-cleanup"
            ? "Cannot clear managed session"
            : "Cannot clear restore target";
        assert.equal(result.error, undefined);
        assert.equal(result.status, 1);
        assert.equal(result.signal, null);
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.includes(`Cannot close session ${fixture.id}: ${expectedError}`));
        assert.ok(
          result.stderr.includes(
            failure === "session-cleanup" ? "permission denied:" : "restore marker denied",
          ),
        );
        assert.equal(existsSync(`/proc/${fixture.pid}`), false);
        assert.equal(readFileSync(fixture.restore, "utf8"), before);
        assert.equal(readFileSync(fixture.conversation, "utf8"), fixture.conversationBefore);
      } finally {
        await fixture.cleanup();
      }
    });
  }
});

function stateSource(fixture: CloseFixture) {
  const [serverPid, pane] = fixture
    .tmux(["display-message", "-p", "#{pid}\t#{pane_id}"])
    .split("\t");
  return {
    socket: fixture.socket,
    serverPid: Number(serverPid),
    pane: pane!,
    pid: fixture.pid,
    token: fixture.launchToken,
  };
}

function notify(
  fixture: CloseFixture,
  args: string[],
  origin: StateSource & { settledMessageId?: string } = stateSource(fixture),
) {
  return spawnSync(
    process.execPath,
    ["run", source, "state", fixture.id, ...args, "--source", JSON.stringify(origin)],
    {
      cwd: fixture.cwd,
      env: fixture.env,
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

function appendGroup(file: string, sessionId: string, groupId: string): void {
  const entry = { type: "custom", customType: "agents.group", data: { sessionId, groupId } };
  appendFileSync(file, JSON.stringify(entry) + "\n");
}

function lastRunLine(sessionId: string, run: { atMs: number; aborted: boolean | string }): string {
  return (
    JSON.stringify({
      type: "custom",
      customType: "pi-mux-last-run",
      data: { sessionId, ...run },
    }) + "\n"
  );
}

function publicState(fixture: CloseFixture): string {
  return fixture.tmux(["show-options", "-pqv", "@pi_session_state"]);
}

function pendingState(fixture: CloseFixture): string {
  return fixture.tmux(["show-options", "-pqv", "@pi_session_state_pending"]);
}

function runActiveList(fixture: CloseFixture) {
  return runList(fixture, "--active", "--json");
}

function runList(fixture: CloseFixture, ...args: string[]) {
  return spawnSync(process.execPath, ["run", source, "list", ...args], {
    cwd: fixture.cwd,
    env: fixture.env,
    encoding: "utf8",
    timeout: 10_000,
  });
}

async function holdSharedLock(
  fixture: { directory: string },
  lock: ReturnType<typeof createServer>,
) {
  const key = createHash("sha256").update(join(fixture.directory, "agent/pi-tmux")).digest("hex");
  await new Promise<void>((resolve, reject) => {
    lock.once("error", reject);
    lock.listen(`\0pi-mux-${process.getuid!()}-${key}`, resolve);
  });
  return lock;
}

async function socketLockIsHeld(fixture: { socket: string }): Promise<boolean> {
  const key = createHash("sha256")
    .update(`socket:${canonicalSocketPath(fixture.socket)}`)
    .digest("hex");
  const release = await tryAcquireLock(`\0pi-mux-${process.getuid!()}-${key}`);
  if (!release) return true;
  await release();
  return false;
}

describe("send delay publication", () => {
  function list(fixture: CloseFixture, ...args: string[]) {
    const result = runList(fixture, ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  it("overlays an active conversation both before and after its first save without changing execution state", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const { id, pid, conversation: file, cwd } = fixture;
      const { pane } = stateSource(fixture);
      const lastRun = { atMs: 1760000000000, aborted: true };
      const executionState = JSON.stringify({
        version: 1,
        sessionId: id,
        state: "waiting-user",
        title: "Published title",
        lastRun,
      });
      const pending = { attemptAt: 1760000000001 };
      const executionOptions = [
        ["@pi_session_state", executionState],
        ["@pi_session_state_pending", JSON.stringify({ version: 1, sessionId: id, ...pending })],
        ["@pi-mux-pending-restart-blocker", "1"],
        ["@pi-mux-state-source", "existing state owner"],
      ];
      for (const [option, value] of executionOptions)
        fixture.tmux(["set-option", "-p", "-t", pane, option!, value!]);
      fixture.tmux(["set-environment", "PI_TMUX_TEMPORARY", id]);
      const snapshotBefore = readFileSync(fixture.restore, "utf8");
      rmSync(file);
      const deadlineMs = Date.now() + 60_000;
      const published = notify(fixture, ["--send-delay", String(deadlineMs)]);
      assert.equal(published.status, 0, published.stderr);
      assert.equal(published.stdout, "");
      assert.equal(published.stderr, "");

      const activeList = () => JSON.parse(list(fixture, "--active", "--json"));
      const unifiedList = () => JSON.parse(list(fixture, "--json"));
      const unifiedFields = { active: true, btime: null, mtime: null, size: null };
      const waitingEmpty = { id, file, state: "waiting-send", temporary: true };
      const unifiedEmpty = {
        ...waitingEmpty,
        ...unifiedFields,
        saved: false,
        title: null,
        publishPending: null,
      };
      assert.deepEqual(activeList(), [{ cwd, sessions: [], empty: [waitingEmpty] }]);
      assert.deepEqual(unifiedList(), [{ cwd, sessions: [unifiedEmpty] }]);
      for (const args of [[], ["--active"]])
        assert.match(list(fixture, ...args), new RegExp(`${id} +waiting-send`));

      writeFileSync(file, fixture.conversationBefore);
      const waitingSaved = {
        ...waitingEmpty,
        title: "Published title",
        publishPending: pending,
        lastRun,
      };
      assert.deepEqual(activeList(), [{ cwd, sessions: [waitingSaved], empty: [] }]);
      assert.deepEqual(unifiedList(), [
        { cwd, sessions: [{ ...waitingSaved, ...unifiedFields, saved: true }] },
      ]);

      const cleared = notify(fixture, ["--send-delay", "null"]);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(fixture.tmux(["show-options", "-pqv", "-t", pane, SEND_DELAY_OPTION]), "");
      assert.deepEqual(activeList(), [
        { cwd, sessions: [{ ...waitingSaved, state: "waiting-user" }], empty: [] },
      ]);
      for (const [option, value] of executionOptions)
        assert.equal(fixture.tmux(["show-options", "-pqv", "-t", pane, option!]), value);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]), String(pid));
      assert.equal(readFileSync(fixture.restore, "utf8"), snapshotBefore);
    } finally {
      await fixture.cleanup();
    }
  }, 15000);

  it("ignores invalid, expired, and differently owned overlays and does not clear a different owner's value", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const { pane, token } = stateSource(fixture);
      const { id, cwd, conversation: file } = fixture;
      rmSync(file);
      const future = Date.now() + 60_000;
      const staleOwner = `${id}:${randomUUID()}:${future}`;
      for (const value of [
        `${id}:${token}:1`,
        `${id}:${token}:9007199254740992`,
        `${randomUUID()}:${token}:${future}`,
        `${id}:${token}:${future}:extra`,
        `${id}:${token}:${future}\textra\n%1\t$1\tname\tinvalid\t1\t0\t1\t1`,
        staleOwner,
      ]) {
        fixture.tmux(["set-option", "-p", "-t", pane, SEND_DELAY_OPTION, value]);
        assert.deepEqual(
          JSON.parse(list(fixture, "--active", "--json")),
          [{ cwd, sessions: [], empty: [{ id, file }] }],
          value,
        );
      }
      const clear = notify(fixture, ["--send-delay", "null"]);
      assert.equal(clear.status, 0, clear.stderr);
      assert.equal(
        fixture.tmux(["show-options", "-pqv", "-t", pane, SEND_DELAY_OPTION]),
        staleOwner,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 10000);

  it("refuses a publication if the pane launch changes between source verification and mutation", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const origin = stateSource(fixture);
      const replacement = JSON.stringify({ id: fixture.id, pid: fixture.pid, token: randomUUID() });
      const wrapper = join(fixture.directory, "bin/tmux");
      rmSync(wrapper);
      writeFileSync(
        wrapper,
        `#!/bin/sh
if [ "$5" = -N ] && [ "$6" = source-file ]; then
  ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} set-option -p -t ${JSON.stringify(origin.pane)} @pi-mux-launch ${JSON.stringify(replacement)}
fi
exec ${JSON.stringify(realTmux)} "$@"
`,
        { mode: 0o700 },
      );
      const result = notify(fixture, ["--send-delay", String(Date.now() + 60_000)], origin);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Cannot verify source/);
      assert.equal(
        fixture.tmux(["show-options", "-pqv", "-t", origin.pane, SEND_DELAY_OPTION]),
        "",
      );
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("state notifications", () => {
  it("withdraws waiting-user on acceptance and waits for settlement after receipt", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const origin = stateSource(fixture);
      const waiting = ["waiting-user", "--title", "null"];
      assert.equal(notify(fixture, waiting, origin).status, 0);
      assert.equal(JSON.parse(publicState(fixture)).state, "waiting-user");

      const result = spawnSync(process.execPath, ["run", source, "send", fixture.id, "follow up"], {
        cwd: fixture.cwd,
        env: fixture.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(publicState(fixture), "");
      const messageId = fixture.tmux(["show-options", "-pqv", ACCEPTED_MESSAGE_OPTION]);
      assert.match(messageId, /^[0-9a-f-]{36}$/);
      fixture.tmux(["set-option", "-pu", `@pi-mux-msg-${messageId}`]);
      assert.equal(notify(fixture, ["--clear"], origin).status, 0);
      assert.equal(fixture.tmux(["show-options", "-pqv", ACCEPTED_MESSAGE_OPTION]), messageId);
      assert.equal(notify(fixture, waiting, origin).status, 0);
      assert.equal(publicState(fixture), "");

      const settled = { ...origin, settledMessageId: messageId };
      assert.equal(notify(fixture, waiting, settled).status, 0);
      assert.equal(JSON.parse(publicState(fixture)).state, "waiting-user");
      assert.equal(fixture.tmux(["show-options", "-pqv", ACCEPTED_MESSAGE_OPTION]), "");
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps a newer accepted message pending when it arrives at the waiting-user write boundary", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const origin = stateSource(fixture);
      const deliver = ["run", source, "send", fixture.id, "follow up"];
      const result = spawnSync(process.execPath, deliver, {
        cwd: fixture.cwd,
        env: fixture.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.status, 0, result.stderr);
      const previous = fixture.tmux(["show-options", "-pqv", ACCEPTED_MESSAGE_OPTION]);
      assert.match(previous, /^[0-9a-f-]{36}$/);
      fixture.tmux(["set-option", "-pu", `@pi-mux-msg-${previous}`]);

      assert.equal(notify(fixture, ["compacting", "--title", "null"], origin).status, 0);
      const before = publicState(fixture);
      const wrapper = join(fixture.directory, "bin/tmux");
      const original = readFileSync(wrapper, "utf8");
      const execTmux = `exec ${JSON.stringify(realTmux)} "$@"`;
      const send = [process.execPath, ...deliver].map((arg) => JSON.stringify(arg)).join(" ");
      writeFileSync(
        wrapper,
        original.replace(
          execTmux,
          `if [ "$5" = source-file ] && [ "$6" = - ]; then
  input=$(cat)
  case "$input" in *"@pi-mux-state-source"*) ${send} || exit $? ;; esac
  printf '%s\\n' "$input" | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi
${execTmux}`,
        ),
      );

      const waiting = ["waiting-user", "--title", "null"];
      const stale = notify(fixture, waiting, { ...origin, settledMessageId: previous });
      assert.equal(stale.status, 0, stale.stderr);
      const latest = fixture.tmux(["show-options", "-pqv", ACCEPTED_MESSAGE_OPTION]);
      assert.match(latest, /^[0-9a-f-]{36}$/);
      assert.notEqual(latest, previous);
      assert.equal(publicState(fixture), before);

      writeFileSync(wrapper, original);
      fixture.tmux(["set-option", "-pu", `@pi-mux-msg-${latest}`]);
      assert.equal(notify(fixture, waiting, { ...origin, settledMessageId: latest }).status, 0);
      assert.equal(JSON.parse(publicState(fixture)).state, "waiting-user");
    } finally {
      await fixture.cleanup();
    }
  });

  for (const failure of ["metadata", "owner"] as const) {
    it(`fails closed when ${failure} inspection fails and recovers on retry`, async () => {
      const fixture = new CloseFixture("none");
      try {
        fixture.start();
        assert.equal(notify(fixture, ["running", "--title", "null"]).status, 0);
        const before = publicState(fixture);
        const failing = join(fixture.directory, "guard-failure");
        const observed = join(fixture.directory, "guard-failure-observed");
        const option = failure === "owner" ? "@pi-mux-state-source" : "@pi-tmux-session";
        const query = failure === "owner" ? "show-options" : "list-panes";
        const condition = `case "$*" in *${query}*${option}*) true;; *) false;; esac`;
        const wrapper = join(fixture.directory, "bin/tmux");
        rmSync(wrapper, { force: true });
        writeFileSync(
          wrapper,
          `#!/bin/sh
if [ -e ${JSON.stringify(failing)} ] && { ${condition}; }; then
  touch ${JSON.stringify(observed)}
  exit 1
fi
exec ${JSON.stringify(realTmux)} "$@"
`,
          { mode: 0o700 },
        );
        writeFileSync(failing, "fail");
        const args = failure === "owner" ? ["--clear"] : ["waiting-user", "--title", "null"];
        const failed = notify(fixture, args);
        assert.equal(
          existsSync(observed),
          true,
          "the guarded command must encounter the injected failure",
        );
        assert.equal(failed.status, 1, failed.stderr);
        assert.equal(existsSync(`/proc/${fixture.pid}`), true);
        assert.equal(publicState(fixture), before);
        rmSync(failing);
        const recovered = notify(fixture, args);
        assert.equal(recovered.status, 0, recovered.stderr);
        if (failure === "owner") assert.equal(publicState(fixture), "");
        else assert.equal(JSON.parse(publicState(fixture)).state, "waiting-user");
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("fails closed when the write acknowledgement is missing", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      assert.equal(notify(fixture, ["waiting-user", "--title", "null"]).status, 0);
      const before = publicState(fixture);
      const wrapper = join(fixture.directory, "bin/tmux");
      rmSync(wrapper);
      writeFileSync(
        wrapper,
        `#!/bin/sh
if [ "$5" = source-file ] && [ "$6" = - ]; then cat >/dev/null; exit 0; fi
exec ${JSON.stringify(realTmux)} "$@"
`,
        { mode: 0o700 },
      );
      for (const args of [["running", "--title", "null"], ["--clear"]]) {
        const result = notify(fixture, args);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Cannot confirm session state update/);
        assert.equal(publicState(fixture), before);
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects a stale source and keeps the replacement pane untouched when the server swaps right before the write", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const origin = stateSource(fixture);
      const wrapper = join(fixture.directory, "bin/tmux");
      rmSync(wrapper);
      writeFileSync(
        wrapper,
        `#!/bin/sh
if [ "$1" != -S ] || [ "$2" != ${JSON.stringify(fixture.socket)} ]; then exit 64; fi
if [ "$5" = source-file ] && [ "$6" = - ]; then
  input=$(cat)
  case "$input" in
    *"@pi-mux-state-source"*)
      ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} kill-pane -t ${JSON.stringify(origin.pane)} || exit 1
      attempts=0
      while [ -d /proc/${fixture.pid} ] && [ "$attempts" -lt 200 ]; do
        sleep 0.01
        attempts=$((attempts + 1))
      done
      [ ! -d /proc/${fixture.pid} ] || exit 1
      ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} kill-server || exit 1
      ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} -f ${JSON.stringify(join(fixture.directory, "home/.config/tmux/pi.conf"))} new-session -d -s swapped sleep 300
      pane=$(${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} display-message -p -t swapped '#{pane_id}')
      ppid=$(${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} display-message -p -t swapped '#{pane_pid}')
      ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} set-option -p -t "$pane" '@pi-tmux-session' "$(printf '%s' '{"id":"${fixture.id}","cwd":"${fixture.cwd}","file":"${fixture.conversation}","pid":'"$ppid"',"startup":"ready"}' | base64 | tr -d '\\n')"
      ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} set-option -p -t "$pane" '@pi_session_state' '{"version":1,"sessionId":"sentinel","state":"waiting-user","title":"new server"}'
      printf '%s' "$input" | ${JSON.stringify(realTmux)} "$@"
      exit $? ;;
  esac
  printf '%s' "$input" | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi
exec ${JSON.stringify(realTmux)} "$@"
`,
        { mode: 0o700 },
      );
      const result = notify(
        fixture,
        ["waiting-approval", "--title", JSON.stringify("stale notification")],
        origin,
      );
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Cannot verify source/);
      const pane = fixture.tmux(["display-message", "-p", "-t", "swapped", "#{pane_id}"]);
      assert.deepEqual(
        JSON.parse(fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi_session_state"])),
        {
          version: 1,
          sessionId: "sentinel",
          state: "waiting-user",
          title: "new server",
        },
      );
      assert.equal(fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-mux-state-source"]), "");
    } finally {
      await fixture.cleanup();
    }
  });

  it("publishes and clears in an uninitialized external server without changing the restore record", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.tmux(["set-option", "-gu", "@pi-mux-generation"]);
      const before = readFileSync(fixture.restore, "utf8");
      const title = "Quotes ' \"\n #{pane_id}; $(touch /unsafe)";
      const lastRun = { atMs: 1735689600000, aborted: true };
      writeFileSync(
        fixture.conversation,
        JSON.stringify({ type: "session", id: fixture.id }) +
          "\n" +
          lastRunLine(fixture.id, lastRun),
      );
      for (const state of ["waiting-user", "running", "waiting-approval"] as const) {
        const result = notify(fixture, [state, "--title", JSON.stringify(title)]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout + result.stderr, "");
        assert.deepEqual(JSON.parse(publicState(fixture)), {
          version: 1,
          sessionId: fixture.id,
          state,
          title,
          ...(state === "waiting-user" ? { lastRun } : {}),
        });
      }
      assert.equal(readFileSync(fixture.restore, "utf8"), before);
      assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), "");
      const cleared = notify(fixture, ["--clear"]);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(publicState(fixture), "");
    } finally {
      await fixture.cleanup();
    }
  });

  it("publishes waiting-user and title when lastRun cannot be obtained", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const title = "Still waiting";
      const run = lastRunLine(fixture.id, { atMs: 1, aborted: false });
      const cases = [
        { name: "invalid header", conversation: "{}\n" + run },
        { name: "foreign header", conversation: '{"type":"session","id":"foreign"}\n' + run },
        {
          name: "no valid run",
          conversation:
            JSON.stringify({ type: "session", id: fixture.id }) +
            "\n" +
            lastRunLine("foreign", { atMs: 1, aborted: false }) +
            lastRunLine(fixture.id, { atMs: 0, aborted: false }),
        },
        { name: "missing file", conversation: undefined },
      ];
      for (const { name, conversation } of cases) {
        if (conversation === undefined) rmSync(fixture.conversation);
        else writeFileSync(fixture.conversation, conversation);
        const result = notify(fixture, ["waiting-user", "--title", JSON.stringify(title)]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(
          JSON.parse(publicState(fixture)),
          {
            version: 1,
            sessionId: fixture.id,
            state: "waiting-user",
            title,
          },
          name,
        );
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("publishes running, marks the pending publication, and returns 75 when another operation holds the shared lock", async () => {
    const fixture = new CloseFixture("none");
    const lock = createServer();
    try {
      fixture.start();
      await holdSharedLock(fixture, lock);
      const before = readFileSync(fixture.restore, "utf8");
      const result = notify(fixture, ["running", "--title", "null"]);
      assert.equal(result.status, 75, result.stderr);
      assert.match(result.stderr, /lock/);
      assert.deepEqual(JSON.parse(publicState(fixture)), {
        version: 1,
        sessionId: fixture.id,
        state: "running",
        title: null,
      });
      const marked = JSON.parse(pendingState(fixture));
      assert.equal(marked.version, 1);
      assert.equal(marked.sessionId, fixture.id);
      assert.ok(
        typeof marked.attemptAt === "number" &&
          Number.isSafeInteger(marked.attemptAt) &&
          marked.attemptAt > 0,
        "attemptAt must be a positive integer",
      );
      assert.equal(readFileSync(fixture.restore, "utf8"), before);
    } finally {
      if (lock?.listening) await new Promise<void>((resolve) => lock.close(() => resolve()));
      await fixture.cleanup();
    }
  });

  it("completes waiting, approval, and clear while another operation holds the shared lock", async () => {
    const fixture = new CloseFixture("none");
    const lock = createServer();
    try {
      fixture.start();
      await holdSharedLock(fixture, lock);
      const before = readFileSync(fixture.restore, "utf8");
      const deferred = notify(fixture, ["running", "--title", "null"]);
      assert.equal(deferred.status, 75, deferred.stderr);
      assert.ok(pendingState(fixture), "contention must mark the pending publication");
      const waiting = notify(fixture, [
        "waiting-user",
        "--title",
        JSON.stringify("Waiting under contention"),
      ]);
      assert.equal(waiting.status, 0, waiting.stderr);
      assert.deepEqual(JSON.parse(publicState(fixture)), {
        version: 1,
        sessionId: fixture.id,
        state: "waiting-user",
        title: "Waiting under contention",
      });
      assert.ok(pendingState(fixture), "waiting notifications must not change the pending mark");
      const approval = notify(fixture, ["waiting-approval", "--title", "null"]);
      assert.equal(approval.status, 0, approval.stderr);
      assert.deepEqual(JSON.parse(publicState(fixture)), {
        version: 1,
        sessionId: fixture.id,
        state: "waiting-approval",
        title: null,
      });
      assert.ok(pendingState(fixture), "approval notifications must not change the pending mark");
      const cleared = notify(fixture, ["--clear"]);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(publicState(fixture), "");
      assert.equal(pendingState(fixture), "", "clear must remove the pending mark");
      assert.equal(readFileSync(fixture.restore, "utf8"), before);
    } finally {
      if (lock?.listening) await new Promise<void>((resolve) => lock.close(() => resolve()));
      await fixture.cleanup();
    }
  });

  it("relays the deferred running publication through list and clears it after the lock part succeeds", async () => {
    const fixture = new CloseFixture("none");
    const lock = createServer();
    try {
      fixture.start();
      fixture.tmux(["set-environment", "-t", "target", "PI_TMUX_TEMPORARY", fixture.id]);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${fixture.otherId}`, "1"]);
      await holdSharedLock(fixture, lock);
      const deferred = notify(fixture, ["running", "--title", "null"]);
      assert.equal(deferred.status, 75, deferred.stderr);
      assert.ok(pendingState(fixture), "contention must mark the pending publication");
      const deferredListing = runActiveList(fixture);
      assert.equal(deferredListing.status, 0, deferredListing.stderr);
      const deferredSession = JSON.parse(deferredListing.stdout)[0].sessions.find(
        (entry: { id: string }) => entry.id === fixture.id,
      );
      assert.equal(deferredSession.state, "running");
      assert.ok(
        Number.isSafeInteger(deferredSession.publishPending?.attemptAt) &&
          deferredSession.publishPending.attemptAt > 0,
        "list must relay the pending attempt time",
      );
      assert.equal(deferredSession.temporary, true);
      if (lock.listening) await new Promise<void>((resolve) => lock.close(() => resolve()));
      const repaired = notify(fixture, ["running", "--title", "null"]);
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.equal(pendingState(fixture), "");
      const repairedListing = runActiveList(fixture);
      assert.equal(repairedListing.status, 0, repairedListing.stderr);
      const repairedSession = JSON.parse(repairedListing.stdout)[0].sessions.find(
        (entry: { id: string }) => entry.id === fixture.id,
      );
      assert.equal(repairedSession.publishPending, null);
      assert.equal(repairedSession.temporary, undefined);
    } finally {
      if (lock?.listening) await new Promise<void>((resolve) => lock.close(() => resolve()));
      await fixture.cleanup();
    }
  });

  it("relays only a valid pending publication through list and returns null otherwise", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      const pane = fixture.tmux(["display-message", "-p", "#{pane_id}"]);
      const entryOf = (listing: string) =>
        JSON.parse(listing)[0].sessions.find((entry: { id: string }) => entry.id === fixture.id);
      const attemptAt = 1735689600000;
      const invalid = [
        "{broken",
        JSON.stringify({ version: 2, sessionId: fixture.id, attemptAt }),
        JSON.stringify({ version: 1, sessionId: "other-session", attemptAt }),
        JSON.stringify({ version: 1, sessionId: fixture.id, attemptAt: 0 }),
        JSON.stringify({ version: 1, sessionId: fixture.id, attemptAt: -5 }),
        JSON.stringify({ version: 1, sessionId: fixture.id, attemptAt: 1.5 }),
        JSON.stringify({ version: 1, sessionId: fixture.id, attemptAt: String(attemptAt) }),
        JSON.stringify({ version: 1, sessionId: fixture.id }),
      ];
      for (const value of invalid) {
        fixture.tmux(["set-option", "-p", "-t", pane, "@pi_session_state_pending", value]);
        const listing = runActiveList(fixture);
        assert.equal(listing.status, 0, listing.stderr);
        assert.equal(
          entryOf(listing.stdout).publishPending,
          null,
          `invalid value must resolve to null: ${value}`,
        );
      }
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi_session_state_pending",
        JSON.stringify({ version: 1, sessionId: fixture.id, attemptAt }),
      ]);
      const valid = runActiveList(fixture);
      assert.equal(valid.status, 0, valid.stderr);
      assert.deepEqual(entryOf(valid.stdout).publishPending, { attemptAt });
      fixture.tmux(["set-option", "-pu", "-t", pane, "@pi_session_state_pending"]);
      const cleared = runActiveList(fixture);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.equal(entryOf(cleared.stdout).publishPending, null);
    } finally {
      await fixture.cleanup();
    }
  });

  it("lists non-running states without promoting a temporary session, then promotes on running", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.tmux(["set-environment", "-t", "target", "PI_TMUX_TEMPORARY", fixture.id]);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${fixture.otherId}`, "1"]);
      const before = readFileSync(fixture.restore, "utf8");
      for (const state of ["compacting", "waiting-user", "waiting-approval"]) {
        const result = notify(fixture, [state, "--title", JSON.stringify("Browsing")]);
        assert.equal(result.status, 0, result.stderr);
        const listing = runActiveList(fixture);
        assert.equal(listing.status, 0, listing.stderr);
        const [session] = JSON.parse(listing.stdout)[0].sessions;
        assert.equal(session.id, fixture.id);
        assert.equal(session.state, state);
        assert.equal(session.title, "Browsing");
        assert.equal(session.temporary, true);
        assert.equal(readFileSync(fixture.restore, "utf8"), before);
      }
      assert.equal(notify(fixture, ["--clear"]).status, 0);
      assert.equal(
        fixture.tmux(["show-environment", "-t", "target", "PI_TMUX_TEMPORARY"]),
        `PI_TMUX_TEMPORARY=${fixture.id}`,
      );
      const snapshot = spawnSync(process.execPath, [source, "snapshot"], {
        env: fixture.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(snapshot.status, 0, snapshot.stderr);
      assert.deepEqual(fixture.snapshot().workspaces, [
        { cwd: fixture.cwd, sessions: [fixture.otherId] },
      ]);
      const running = notify(fixture, ["running", "--title", "null"]);
      assert.equal(running.status, 0, running.stderr);
      assert.deepEqual(
        fixture.snapshot().workspaces[0]!.sessions.sort(),
        [fixture.id, fixture.otherId].sort(),
      );
      const waiting = notify(fixture, ["waiting-user", "--title", "null"]);
      assert.equal(waiting.status, 0, waiting.stderr);
      assert.deepEqual(
        fixture.snapshot().workspaces[0]!.sessions.sort(),
        [fixture.id, fixture.otherId].sort(),
      );
      assert.ok(existsSync(`/proc/${fixture.pid}`));
    } finally {
      await fixture.cleanup();
    }
  });

  it("repairs a partial promotion on an equal running notification without overwriting an invalid snapshot", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.tmux(["set-environment", "-t", "target", "PI_TMUX_TEMPORARY", fixture.id]);
      const before = readFileSync(fixture.restore, "utf8");
      writeFileSync(fixture.restore, "{broken");
      const failed = notify(fixture, ["running", "--title", "null"]);
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, new RegExp(fixture.id));
      assert.match(failed.stderr, /Cannot read snapshot/);
      assert.equal(readFileSync(fixture.restore, "utf8"), "{broken");
      assert.equal(JSON.parse(publicState(fixture)).state, "running");
      assert.ok(existsSync(`/proc/${fixture.pid}`));
      writeFileSync(fixture.restore, before);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${fixture.otherId}`, "1"]);
      const repaired = notify(fixture, ["running", "--title", "null"]);
      assert.equal(repaired.status, 0, repaired.stderr);
      assert.deepEqual(
        fixture.snapshot().workspaces[0]!.sessions.sort(),
        [fixture.id, fixture.otherId].sort(),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects stale socket, server, Pi, and pane identities without changing published or saved values", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      assert.equal(notify(fixture, ["waiting-user", "--title", "null"]).status, 0);
      const original = stateSource(fixture);
      const before = publicState(fixture);
      const snapshot = readFileSync(fixture.restore, "utf8");
      for (const changed of [
        { socket: fixture.socket + ".other" },
        { serverPid: process.pid },
        { pane: "%99999" },
        { pid: process.pid },
        { token: "00000000-0000-4000-8000-000000000000" },
      ]) {
        const result = notify(fixture, ["running", "--title", "null"], { ...original, ...changed });
        assert.equal(result.status, 1, JSON.stringify(changed));
        assert.equal(publicState(fixture), before);
        assert.equal(readFileSync(fixture.restore, "utf8"), snapshot);
      }
      const staleClear = notify(fixture, ["--clear"], {
        ...original,
        token: "00000000-0000-4000-8000-000000000000",
      });
      assert.equal(staleClear.status, 1);
      assert.equal(publicState(fixture), before);
      fixture.tmux(["set-option", "-p", "@pi-mux-state-source", "another publisher"]);
      assert.equal(notify(fixture, ["--clear"]).status, 0);
      assert.equal(publicState(fixture), before);
    } finally {
      await fixture.cleanup();
    }
  });
});

const sessionFixtureRoot = "/tmp/work/dotfiles/pi-mux-session-fixture";
const historyTestRoot = "/tmp/work/dotfiles/pi-mux-history";

type ClientSummary = { name: string; pid: number; session: string };

type PaneIdentity = { session: string; pane: string; pid: string; childPid?: number };
type FixturePi = {
  id: string;
  file: string;
  reloadReadiness?: Pane["reloadReadiness"];
  startup?: Pane["startup"];
};

async function waitUntil(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the fixture condition");
    await Bun.sleep(10);
  }
}

class SessionFixture {
  readonly directory: string;
  readonly socket: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly env: Record<string, string>;
  private readonly attached: Bun.Subprocess[] = [];
  private readonly panePids: number[] = [];
  private readonly launchTokens = new Map<string, string>();

  launchTokenOf(name: string): string {
    const existing = this.launchTokens.get(name);
    if (existing !== undefined) return existing;
    const token = randomUUID();
    this.launchTokens.set(name, token);
    return token;
  }

  constructor() {
    assert.ok(realTmux && Bun.which("script"), "tmux and script must be installed");
    mkdirSync(sessionFixtureRoot, { recursive: true });
    this.directory = mkdtempSync(join(sessionFixtureRoot, "test-"));
    this.socket = join(this.directory, "runtime/pi-tmux/server.sock");
    this.cwd = join(this.directory, "workspace");
    this.agentDir = join(this.directory, "agent");
    this.env = {
      PATH: `${join(this.directory, "bin")}:${process.env.PATH ?? ""}`,
      HOME: join(this.directory, "home"),
      XDG_RUNTIME_DIR: join(this.directory, "runtime"),
      PI_CODING_AGENT_DIR: this.agentDir,
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
    };
    for (const directory of [
      "bin",
      "home/.config/tmux",
      "runtime/pi-tmux",
      "agent/sessions",
      "agent/pi-tmux/session-dirs",
      "agent/extensions/pi-extensions",
      "workspace",
    ])
      mkdirSync(join(this.directory, directory), { recursive: true, mode: 0o700 });
    writeFileSync(join(this.directory, "agent/extensions/pi-extensions/index.ts"), "");
    writeFileSync(
      join(this.directory, "bin/tmux"),
      `#!/bin/sh
if [ "$1" != -S ] || [ "$2" != ${JSON.stringify(this.socket)} ]; then exit 64; fi
length=0
for argument in "$@"; do length=$((length + \${#argument} + 1)); done
if [ "$length" -gt 16341 ]; then echo "command too long" >&2; exit 1; fi
exec ${JSON.stringify(realTmux)} "$@"
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(this.directory, "home/.config/tmux/pi.conf"),
      "set -g exit-empty off\nset -g remain-on-exit off\n",
    );
    writeFileSync(
      join(this.agentDir, "pi-tmux/pi-mux-restore.json"),
      JSON.stringify({ version: 1, generation: "", workspaces: [{ cwd: this.cwd, sessions: [] }] }),
    );
  }

  piSession(name: string, entry: FixturePi & { temporary?: boolean }): void {
    this.piSessionIn(name, this.cwd, entry);
  }

  piSessionIn(name: string, cwd: string, entry: FixturePi & { temporary?: boolean }): void {
    const [session, pane, pid] = this.startPane(name, ["/bin/sleep", "300"], cwd);
    this.tmux(["set-environment", "-t", session, "PI_TMUX_SESSION_ID", entry.id]);
    if (entry.temporary)
      this.tmux(["set-environment", "-t", session, "PI_TMUX_TEMPORARY", entry.id]);
    this.publishPiMetadata(pane, pid, entry, this.launchTokenOf(name), cwd);
  }

  shellSession(name: string): { session: string; pane: string; pid: string } {
    const [session, pane, pid] = this.startPane(name, ["/bin/sh"]);
    return { session, pane, pid };
  }

  plainSession(name: string): void {
    this.startPane(name);
  }

  unmanagedPiSession(
    name: string,
    entry: FixturePi & { cwd?: string; paneStartCwd?: string; command?: string[] },
  ): PaneIdentity {
    const [session, pane, pid] = this.startPane(
      name,
      entry.command,
      entry.paneStartCwd ?? entry.cwd,
    );
    this.publishPiMetadata(pane, pid, entry, this.launchTokenOf(name), entry.cwd);
    return { session, pane, pid };
  }

  async wrappedPiSession(name: string, entry: FixturePi): Promise<PaneIdentity> {
    const pidFile = join(this.directory, `${name}-pi-pid`);
    const [session, pane, pid] = this.startPane(name, [
      "/bin/sh",
      "-c",
      `sleep 300 & printf '%s' $! > ${JSON.stringify(pidFile)}; wait`,
    ]);
    await waitUntil(() => existsSync(pidFile));
    const childPid = Number(readFileSync(pidFile, "utf8"));
    this.publishPiMetadata(pane, pid, entry, this.launchTokenOf(name), this.cwd, childPid);
    return { session, pane, pid, childPid };
  }

  piWindow(session: string, entry: FixturePi & { command?: string[] }): PaneIdentity {
    const [pane, pid] = this.tmux([
      "new-window",
      "-d",
      "-t",
      session,
      "-c",
      this.cwd,
      "-P",
      "-F",
      "#{pane_id}\t#{pane_pid}",
      ...(entry.command ?? ["/bin/sleep", "300"]),
    ]).split("\t");
    assert.ok(pane && pid, `cannot start a pi window in ${session}`);
    this.panePids.push(Number(pid));
    this.publishPiMetadata(pane, pid, entry, this.launchTokenOf(session));
    return { session, pane, pid };
  }

  plainWindow(session: string): void {
    const [pane, pid] = this.tmux([
      "new-window",
      "-t",
      session,
      "-c",
      this.cwd,
      "-P",
      "-F",
      "#{pane_id}\t#{pane_pid}",
      "/bin/sleep",
      "300",
    ]).split("\t");
    assert.ok(pane && pid, `cannot start a plain window in ${session}`);
    this.panePids.push(Number(pid));
  }

  publishPiMetadata(
    pane: string,
    pid: string,
    entry: FixturePi,
    token: string,
    cwd = this.cwd,
    processPid?: number,
  ): void {
    this.tmux([
      "set-option",
      "-p",
      "-t",
      pane,
      "@pi-tmux-session",
      Buffer.from(
        JSON.stringify({
          id: entry.id,
          cwd,
          file: entry.file,
          pid: Number(pid),
          startup: entry.startup ?? "ready",
          reloadReadiness: entry.reloadReadiness,
          token,
          ...(processPid === undefined ? {} : { processPid }),
        }),
      ).toString("base64"),
    ]);
  }

  private startPane(
    name: string,
    command: string[] = ["/bin/sleep", "300"],
    cwd = this.cwd,
  ): [string, string, string] {
    const [session, pane, pid] = this.tmux([
      "new-session",
      "-d",
      "-s",
      name,
      "-c",
      cwd,
      "-P",
      "-F",
      "#{session_id}\t#{pane_id}\t#{pane_pid}",
      ...command,
    ]).split("\t");
    assert.ok(session && pane && pid, `cannot start pane for ${name}`);
    this.panePids.push(Number(pid));
    return [session, pane, pid];
  }

  clients(): ClientSummary[] {
    const result = spawnSync(
      realTmux!,
      ["-S", this.socket, "list-clients", "-F", "#{client_name}\t#{client_pid}\t#{client_session}"],
      { env: this.env, encoding: "utf8", timeout: 10_000 },
    );
    return result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [name, pid, session] = line.split("\t");
        return { name: name!, pid: Number(pid), session: session! };
      });
  }

  async attach(session: string): Promise<void> {
    const previousCount = this.clients().filter((client) => client.session === session).length;
    const command = `tmux -S ${JSON.stringify(this.socket)} attach-session -t ${JSON.stringify(session)}`;
    const child = Bun.spawn(["script", "-qfc", command, "/dev/null"], {
      env: this.env,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    this.attached.push(child);
    await waitUntil(
      () => this.clients().filter((client) => client.session === session).length > previousCount,
    );
  }

  beforeCliTmux(script: string): void {
    const wrapper = join(this.directory, "bin/tmux");
    const guardedCommand = readFileSync(wrapper, "utf8");
    writeFileSync(wrapper, guardedCommand.replace("\nexec ", `\n${script}\nexec `));
  }

  run(args: string[], environment: Record<string, string> = {}) {
    return spawnSync(process.execPath, ["run", source, ...args], {
      cwd: this.cwd,
      env: { ...this.env, ...environment },
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  tmux(args: string[]): string {
    const result = spawnSync(
      realTmux!,
      ["-S", this.socket, "-f", join(this.directory, "home/.config/tmux/pi.conf"), ...args],
      { env: this.env, encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }

  async cleanup(): Promise<void> {
    spawnSync(realTmux!, ["-S", this.socket, "kill-server"], {
      env: this.env,
      encoding: "utf8",
      timeout: 10_000,
    });
    for (const child of this.attached) {
      child.kill();
      await Promise.race([child.exited, Bun.sleep(2_000)]);
    }
    const deadline = Date.now() + 2_000;
    while (this.panePids.some(fixtureProcessIsAlive) && Date.now() < deadline) await Bun.sleep(10);
    assert.deepEqual(this.panePids.filter(fixtureProcessIsAlive), []);
    rmSync(this.directory, { recursive: true, force: true });
  }
}

function sessionGroupDirectory(agentDir: string, cwd: string): string {
  return join(agentDir, "sessions", `--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`);
}

function conversationFile(
  agentDir: string,
  cwd: string,
  id: string,
  options: { title?: string; message?: string; mtime?: Date; activity?: string } = {},
): string {
  const file = join(sessionGroupDirectory(agentDir, cwd), `2026-01-01T00-00-00-000Z_${id}.jsonl`);
  mkdirSync(dirname(file), { recursive: true });
  const entries = [
    { type: "session", version: 1, id, cwd, timestamp: "2026-01-01T00:00:00.000Z" },
    ...(options.title === undefined
      ? []
      : [
          {
            type: "session_info",
            id: "e1",
            parentId: null,
            timestamp: "2026-01-01T00:00:01.000Z",
            name: options.title,
          },
        ]),
    {
      type: "message",
      id: "e2",
      parentId: null,
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "user", content: options.message ?? [] },
    },
    ...(options.activity === undefined ? [] : [{ type: "message", timestamp: options.activity }]),
  ];
  writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  if (options.mtime) utimesSync(file, options.mtime, options.mtime);
  return file;
}

function archiveConversation(file: string): string {
  const archivedFile = join(dirname(file), "archive", basename(file));
  mkdirSync(dirname(archivedFile), { recursive: true });
  renameSync(file, archivedFile);
  return archivedFile;
}

const fixtureBtimeMs = Date.parse("2026-01-01T00:00:02.000Z");

function historyEntry(
  file: string,
  id: string,
  cwd: string,
  title: string | null,
  times: { btime?: number; mtime?: number | null } = {},
) {
  const stat = statSync(file);
  return {
    id,
    cwd,
    file,
    title,
    btime: times.btime ?? fixtureBtimeMs,
    mtime: times.mtime === undefined ? fixtureBtimeMs : times.mtime,
    size: stat.size,
  };
}

function tableRows(stdout: string): string[][] {
  return stdout
    .trimEnd()
    .split("\n")
    .map((line) => line.split(/ {2,}/));
}

describe("list scopes", () => {
  it("merges active panes and saved conversations into one table and JSON listing", async () => {
    const fixture = new SessionFixture();
    try {
      const liveCwd = join(fixture.directory, "live-workspace");
      mkdirSync(liveCwd);
      const sharedId = randomUUID();
      const paneFile = archiveConversation(
        conversationFile(fixture.agentDir, liveCwd, sharedId, {
          title: "Archived live copy",
          activity: "2026-01-04T00:00:00.000Z",
        }),
      );
      conversationFile(fixture.agentDir, liveCwd, sharedId, { title: "Older copy" });
      const recentActivity = "2026-01-03T00:00:00.000Z";
      const historyFile = conversationFile(fixture.agentDir, fixture.cwd, sharedId, {
        title: "Recent copy",
        activity: recentActivity,
      });
      fixture.piSessionIn("active", liveCwd, { id: sharedId, file: paneFile });
      const [serverPid, pane, pid] = fixture
        .tmux(["display-message", "-p", "-t", "active", "#{pid}\t#{pane_id}\t#{pane_pid}"])
        .split("\t");
      const origin = {
        socket: fixture.socket,
        serverPid: Number(serverPid),
        pane,
        pid: Number(pid),
        token: fixture.launchTokenOf("active"),
      };
      const lastRun = { atMs: 1, aborted: true };
      const laterTime = { atMs: Date.parse(recentActivity), aborted: false };
      appendFileSync(
        paneFile,
        lastRunLine(sharedId, laterTime) +
          lastRunLine(sharedId, lastRun) +
          lastRunLine("foreign", laterTime) +
          lastRunLine(sharedId, { ...laterTime, atMs: Number.MAX_SAFE_INTEGER + 1 }) +
          lastRunLine(sharedId, { ...laterTime, aborted: "false" }) +
          '{"type":"custom","customType":"pi-mux-last-run","data":',
      );
      appendFileSync(historyFile, lastRunLine(sharedId, laterTime));
      const notified = fixture.run([
        "state",
        sharedId,
        "waiting-user",
        "--title",
        JSON.stringify("Live title"),
        "--source",
        JSON.stringify(origin),
      ]);
      assert.equal(notified.status, 0, notified.stderr);

      appendFileSync(paneFile, "\n" + lastRunLine(sharedId, laterTime));

      const unsavedId = randomUUID();
      const unsavedFile = join(fixture.directory, `${unsavedId}.jsonl`);
      fixture.piSessionIn("unsaved", liveCwd, {
        id: unsavedId,
        file: unsavedFile,
        temporary: true,
      });
      const emptyPane = fixture.tmux(["display-message", "-p", "-t", "unsaved", "#{pane_id}"]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        emptyPane,
        "@pi_session_state",
        JSON.stringify({ version: 1, sessionId: unsavedId, state: "waiting-user", lastRun }),
      ]);

      const archivedId = randomUUID();
      const archivedActivity = "2026-01-02T00:00:00.000Z";
      const archivedFile = archiveConversation(
        conversationFile(fixture.agentDir, liveCwd, archivedId, {
          title: "Archived title",
          activity: archivedActivity,
        }),
      );

      appendFileSync(archivedFile, lastRunLine(archivedId, laterTime));
      fixture.piSessionIn("archived", liveCwd, { id: archivedId, file: archivedFile });

      archiveConversation(conversationFile(fixture.agentDir, liveCwd, randomUUID()));
      const closedId = randomUUID();
      const closedFile = conversationFile(fixture.agentDir, liveCwd, closedId, {
        title: "Closed title",
      });
      appendGroup(closedFile, closedId, "closed-team");
      appendGroup(historyFile, sharedId, "saved-team");
      appendGroup(paneFile, sharedId, "live-team");

      const listed = fixture.run(["list", "--json"]);
      assert.equal(listed.status, 0, listed.stderr);
      assert.ok(listed.stdout.endsWith("\n"));
      const activeArchive = {
        id: archivedId,
        file: archivedFile,
        active: true,
        saved: true,
        state: null,
        title: "Archived title",
        publishPending: null,
        btime: fixtureBtimeMs,
        mtime: Date.parse(archivedActivity),
        size: statSync(archivedFile).size,
        history: { cwd: liveCwd, title: "Archived title", source: "live-archive" },
      };
      assert.deepEqual(JSON.parse(listed.stdout), [
        { cwd: fixture.cwd, sessions: [] },
        {
          cwd: liveCwd,
          sessions: [
            {
              id: sharedId,
              file: historyFile,
              active: true,
              saved: true,
              groupId: "saved-team",
              state: "waiting-user",
              title: "Live title",
              publishPending: null,
              lastRun,
              btime: fixtureBtimeMs,
              mtime: Date.parse(recentActivity),
              size: statSync(historyFile).size,
              history: { cwd: fixture.cwd, title: "Recent copy", source: "normal" },
            },
            activeArchive,
            {
              id: unsavedId,
              file: unsavedFile,
              active: true,
              saved: false,
              state: null,
              title: null,
              publishPending: null,
              btime: null,
              mtime: null,
              size: null,
              temporary: true,
            },
            {
              id: closedId,
              file: closedFile,
              active: false,
              saved: true,
              groupId: "closed-team",
              state: null,
              title: "Closed title",
              publishPending: null,
              btime: fixtureBtimeMs,
              mtime: fixtureBtimeMs,
              size: statSync(closedFile).size,
              history: { cwd: liveCwd, title: "Closed title", source: "normal" },
            },
          ],
        },
      ]);

      const active = fixture.run(["list", "--active", "--json"]);
      assert.equal(active.status, 0, active.stderr);
      assert.deepEqual(JSON.parse(active.stdout), [
        { cwd: fixture.cwd, sessions: [], empty: [] },
        {
          cwd: liveCwd,
          sessions: [
            {
              id: sharedId,
              file: paneFile,
              state: "waiting-user",
              title: "Live title",
              groupId: "live-team",
              publishPending: null,
              lastRun,
            },
            {
              id: archivedId,
              file: archivedFile,
              state: null,
              title: "Archived title",
              publishPending: null,
            },
          ],
          empty: [{ id: unsavedId, file: unsavedFile, temporary: true }],
        },
      ]);

      const saved = fixture.run(["list", "--all", "--json"]);
      assert.equal(saved.status, 0, saved.stderr);
      const historyRows = JSON.parse(saved.stdout) as Record<string, unknown>[];
      assert.ok(historyRows.some((row) => row.id === closedId));
      assert.ok(historyRows.every((row) => !Object.hasOwn(row, "groupId")));

      const table = fixture.run(["list"]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(tableRows(table.stdout), [
        ["WORKSPACE", "SESSION ID", "STATE", "UPDATED (UTC)", "TITLE"],
        [liveCwd, sharedId, "waiting-user", recentActivity, "Live title"],
        [liveCwd, archivedId, "active", archivedActivity, "Archived title"],
        [liveCwd, unsavedId, "unsaved", "-", "-"],
        [liveCwd, closedId, "inactive", new Date(fixtureBtimeMs).toISOString(), "Closed title"],
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("lists filtered saved sessions as a table and JSON without tmux access", () => {
    const fixture = new HistoryFixture();
    try {
      const id = randomUUID();
      const file = archiveConversation(conversationFile(fixture.agentDir, fixture.cwd, id));
      conversationFile(fixture.agentDir, fixture.otherCwd, randomUUID());
      const tmuxCalls = join(fixture.directory, "saved-tmux-calls");
      const bin = join(fixture.directory, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "tmux"),
        `#!/bin/sh\nprintf called > ${JSON.stringify(tmuxCalls)}\nexit 99\n`,
        { mode: 0o700 },
      );
      fixture.env.PATH = bin;

      const saved = fixture.run(["list", "--all", "--cwd", fixture.cwd]);
      assert.equal(saved.status, 0, saved.stderr);
      assert.deepEqual(tableRows(saved.stdout), [
        ["WORKSPACE", "SESSION ID", "UPDATED (UTC)", "TITLE"],
        [fixture.cwd, id, "2026-01-01T00:00:02.000Z", "-"],
      ]);

      const savedJson = fixture.run(["list", "--all", "--cwd", fixture.cwd, "--json"]);
      assert.equal(savedJson.status, 0, savedJson.stderr);
      assert.deepEqual(JSON.parse(savedJson.stdout), [historyEntry(file, id, fixture.cwd, null)]);

      const restricted = fixture.run(["list", "--json", "--cwd", fixture.cwd, "--all"]);
      assert.equal(restricted.status, 0, restricted.stderr);
      assert.deepEqual(JSON.parse(restricted.stdout), [historyEntry(file, id, fixture.cwd, null)]);
      assert.equal(existsSync(tmuxCalls), false);
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects conflicting, repeated, and invalid list options", () => {
    const fixture = new HistoryFixture();
    try {
      for (const options of [
        ["--active", "--all"],
        ["--all", "--active"],
        ["--active", "--active"],
        ["--all", "--all"],
        ["--all", "--json", "--json"],
        ["--all", "--cwd", fixture.cwd, "--cwd", fixture.otherCwd],
        ["--all", "--cwd", "relative"],
        ["--all", "--cwd"],
        ["--active", "--cwd", fixture.cwd],
        ["--cwd", fixture.cwd],
        ["--json", "--json"],
      ]) {
        const invoked = options.join(" ");
        const result = fixture.run(["list", ...options]);
        assert.equal(result.status, 1, invoked);
        assert.match(result.stderr, /usage: pi-mux/, invoked);
        assert.equal(result.stdout, "", invoked);
      }
    } finally {
      fixture.cleanup();
    }
  });
});

describe("list workspace panes", () => {
  it("lists the same running session under C and UTF-8 locales", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      const title = "Café";
      fixture.piSession("saved", { id, file });
      const pane = fixture.tmux(["display-message", "-p", "-t", "saved", "#{pane_id}"]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi_session_state",
        JSON.stringify({ version: 1, sessionId: id, state: "running", title }),
      ]);

      const expected: ListedWorkspace[] = [
        {
          cwd: fixture.cwd,
          sessions: [{ id, file, state: "running", title, publishPending: null }],
          empty: [],
        },
      ];
      for (const locale of ["C.UTF-8", "C"]) {
        const result = fixture.run(["list", "--active", "--json"], { LC_ALL: locale });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), expected, `LC_ALL=${locale}`);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("shows saved and unsaved panes without a row for an empty workspace", async () => {
    const fixture = new SessionFixture();
    try {
      const savedCwd = join(fixture.directory, "with-panes");
      mkdirSync(savedCwd);
      const savedId = randomUUID();
      const unsavedId = randomUUID();
      const savedFile = conversationFile(fixture.agentDir, savedCwd, savedId);
      fixture.piSessionIn("saved", savedCwd, { id: savedId, file: savedFile });
      fixture.piSessionIn("unsaved", savedCwd, {
        id: unsavedId,
        file: join(fixture.directory, `${unsavedId}.jsonl`),
      });
      const pane = fixture.tmux(["display-message", "-p", "-t", "saved", "#{pane_id}"]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi_session_state",
        JSON.stringify({ version: 1, sessionId: savedId, state: "running", title: "Live title" }),
      ]);

      const table = fixture.run(["list", "--active"]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(tableRows(table.stdout), [
        ["WORKSPACE", "SESSION ID", "STATE", "TITLE"],
        [savedCwd, savedId, "running", "Live title"],
        [savedCwd, unsavedId, "unsaved", "-"],
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("separates panes with a saved conversation file from unsaved empty panes", async () => {
    const fixture = new SessionFixture();
    try {
      const savedId = randomUUID();
      const savedFile = join(
        fixture.directory,
        "conversations",
        `2026-01-01T00-00-00-000Z_${savedId}.jsonl`,
      );
      mkdirSync(dirname(savedFile), { recursive: true });
      writeFileSync(
        savedFile,
        [
          JSON.stringify({
            type: "session",
            version: 1,
            id: savedId,
            cwd: fixture.cwd,
            timestamp: "2026-01-01T00:00:00.000Z",
          }),
          JSON.stringify({
            type: "session_info",
            id: "e1",
            parentId: null,
            timestamp: "2026-01-01T00:00:01.000Z",
            name: "Saved title",
          }),
        ].join("\n") + "\n",
      );
      const emptyId = randomUUID();
      const emptyFile = join(fixture.directory, "conversations", `later_${emptyId}.jsonl`);
      fixture.piSession("saved", { id: savedId, file: savedFile });
      fixture.piSession("fresh", { id: emptyId, file: emptyFile, temporary: true });
      fixture.tmux([
        "set-option",
        "-w",
        "-t",
        "saved",
        "@pi_session_state",
        JSON.stringify({ version: 1, sessionId: savedId, state: "running", title: "Window title" }),
      ]);
      fixture.tmux([
        "set-option",
        "-g",
        "@pi_session_state_pending",
        JSON.stringify({ version: 1, sessionId: savedId, attemptAt: 1 }),
      ]);
      fixture.tmux(["set-environment", "-g", "PI_TMUX_TEMPORARY", savedId]);
      const invocations = join(fixture.directory, "list-tmux-commands");
      fixture.beforeCliTmux(`printf '%s\\n' "$5" >> ${JSON.stringify(invocations)}`);

      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(invocations, "utf8"), "list-panes\n-C\n");
      assert.deepEqual(JSON.parse(result.stdout), [
        {
          cwd: fixture.cwd,
          sessions: [
            {
              id: savedId,
              file: savedFile,
              state: null,
              title: "Saved title",
              publishPending: null,
            },
          ],
          empty: [{ id: emptyId, file: emptyFile, temporary: true }],
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("uses the saved title and omits temporary when a session disappears after enumeration", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id, { title: "Saved title" });
      fixture.piSession("leaving", { id, file, temporary: true });
      fixture.plainSession("host");
      fixture.beforeCliTmux(`if [ "$5" = -C ]; then
  ${JSON.stringify(realTmux)} -S "$2" kill-session -t leaving || exit 1
fi`);

      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        {
          cwd: fixture.cwd,
          sessions: [{ id, file, state: null, title: "Saved title", publishPending: null }],
          empty: [],
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  for (const saved of [true, false]) {
    it(`preserves the missing-server rule after enumeration for ${saved ? "saved" : "empty"} panes`, async () => {
      const fixture = new SessionFixture();
      try {
        const id = randomUUID();
        const file = saved
          ? conversationFile(fixture.agentDir, fixture.cwd, id)
          : join(fixture.directory, `${id}.jsonl`);
        fixture.piSession("leaving", { id, file, temporary: true });
        fixture.beforeCliTmux(`if [ "$5" = -C ]; then
  ${JSON.stringify(realTmux)} -S "$2" kill-server || exit 1
  rm -f "$2"
fi`);

        const result = fixture.run(["list", "--active", "--json"]);
        if (saved) {
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.match(
            result.stderr,
            /tmux show-options failed: (no server running|error connecting)/,
          );
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(result.stdout), [
            { cwd: fixture.cwd, sessions: [], empty: [{ id, file }] },
          ]);
        }
      } finally {
        await fixture.cleanup();
      }
    }, 20_000);
  }

  it("validates the published state, title, and lastRun independently", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const savedFile = join(
        fixture.directory,
        "conversations",
        `2026-01-01T00-00-00-000Z_${id}.jsonl`,
      );
      mkdirSync(dirname(savedFile), { recursive: true });
      writeFileSync(
        savedFile,
        [
          JSON.stringify({
            type: "session",
            version: 1,
            id,
            cwd: fixture.cwd,
            timestamp: "2026-01-01T00:00:00.000Z",
          }),
          JSON.stringify({
            type: "session_info",
            id: "e1",
            parentId: null,
            timestamp: "2026-01-01T00:00:01.000Z",
            name: "Saved title",
          }),
        ].join("\n") + "\n",
      );
      fixture.piSession("saved", { id, file: savedFile });
      const pane = fixture.tmux(["display-message", "-p", "-t", "saved", "#{pane_id}"]);
      const entryOf = (listing: string) => {
        const sessions = JSON.parse(listing)[0].sessions;
        assert.equal(sessions.length, 1);
        return sessions[0];
      };
      const savedEntry = {
        id,
        file: savedFile,
        state: null,
        title: "Saved title",
        publishPending: null,
      };
      const lastRun = { atMs: 1735689600000, aborted: true };
      for (const value of [
        "{broken",
        JSON.stringify({
          version: 2,
          sessionId: id,
          state: "running",
          title: "From version 2",
          lastRun,
        }),
        JSON.stringify({
          version: 1,
          sessionId: "other-session",
          state: "running",
          title: "From another session",
          lastRun,
        }),
      ]) {
        fixture.tmux(["set-option", "-p", "-t", pane, "@pi_session_state", value]);
        const result = fixture.run(["list", "--active", "--json"]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(
          entryOf(result.stdout),
          savedEntry,
          `an invalid option must disregard the published values: ${value}`,
        );
      }
      for (const [value, expected] of [
        [
          JSON.stringify({
            version: 1,
            sessionId: id,
            state: "waiting-approval",
            title: 42,
            lastRun,
          }),
          { ...savedEntry, state: "waiting-approval", lastRun },
        ],
        [
          JSON.stringify({
            version: 1,
            sessionId: id,
            state: "paused",
            title: "Published",
            lastRun,
          }),
          { ...savedEntry, title: "Published", lastRun },
        ],
        [
          JSON.stringify({ version: 1, sessionId: id, state: "running" }),
          { ...savedEntry, state: "running" },
        ],
        [
          JSON.stringify({ version: 1, sessionId: id, state: "running", title: null }),
          { ...savedEntry, state: "running" },
        ],
        [
          JSON.stringify({
            version: 1,
            sessionId: id,
            state: "running",
            title: "Published during the run",
            lastRun: { atMs: lastRun.atMs, aborted: "true" },
          }),
          { ...savedEntry, state: "running", title: "Published during the run" },
        ],
      ] as const) {
        fixture.tmux(["set-option", "-p", "-t", pane, "@pi_session_state", value]);
        const result = fixture.run(["list", "--active", "--json"]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(entryOf(result.stdout), expected, `value: ${value}`);
      }
      fixture.tmux(["set-option", "-pu", "-t", pane, "@pi_session_state"]);
      const cleared = fixture.run(["list", "--active", "--json"]);
      assert.equal(cleared.status, 0, cleared.stderr);
      assert.deepEqual(entryOf(cleared.stdout), savedEntry);
    } finally {
      await fixture.cleanup();
    }
  }, 40_000);

  it("accepts a pi process descending from the pane shell and drops the pane after that process ends", async () => {
    const fixture = new SessionFixture();
    try {
      const shell = fixture.shellSession("shellhost");
      const pidFile = join(fixture.directory, "child.pid");
      const pendingPidFile = `${pidFile}.tmp`;
      fixture.tmux([
        "send-keys",
        "-t",
        shell.pane,
        `sleep 300 & echo $! > '${pendingPidFile}' && mv '${pendingPidFile}' '${pidFile}' && wait "$!"`,
        "Enter",
      ]);
      await waitUntil(() => existsSync(pidFile));
      const childPid = Number(readFileSync(pidFile, "utf8").trim());
      assert.ok(Number.isSafeInteger(childPid) && childPid > 0, `child pid: ${childPid}`);
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", `${id}.jsonl`);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        shell.pane,
        "@pi-tmux-session",
        Buffer.from(
          JSON.stringify({
            id,
            cwd: fixture.cwd,
            file,
            pid: Number(shell.pid),
            processPid: childPid,
            startup: "ready",
          }),
        ).toString("base64"),
      ]);
      const listed = fixture.run(["list", "--active", "--json"]);
      assert.equal(listed.status, 0, listed.stderr);
      assert.deepEqual(JSON.parse(listed.stdout), [
        { cwd: fixture.cwd, sessions: [], empty: [{ id, file }] },
      ]);
      process.kill(childPid, "SIGKILL");
      await waitUntil(() => !existsSync(`/proc/${childPid}`));
      const after = fixture.run(["list", "--active", "--json"]);
      assert.equal(after.status, 0, after.stderr);
      assert.deepEqual(JSON.parse(after.stdout), [{ cwd: fixture.cwd, sessions: [], empty: [] }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("fails on invalid pi metadata and on tmux inspection failures", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", `${id}.jsonl`);
      fixture.piSession("broken", { id, file });
      const pane = fixture.tmux(["display-message", "-p", "-t", "broken", "#{pane_id}"]);
      const pid = fixture.tmux(["display-message", "-p", "-t", "broken", "#{pane_pid}"]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi-tmux-session",
        Buffer.from(
          JSON.stringify({
            id,
            cwd: fixture.cwd,
            file: "relative.jsonl",
            pid: Number(pid),
            startup: "ready",
          }),
        ).toString("base64"),
      ]);
      const metadataFailure = fixture.run(["list", "--active"]);
      assert.equal(metadataFailure.status, 1);
      assert.match(metadataFailure.stderr, /Invalid pi session metadata/);
      fixture.tmux(["kill-session", "-t", "broken"]);

      const wrapper = join(fixture.directory, "bin/tmux");
      rmSync(wrapper, { force: true });
      writeFileSync(
        wrapper,
        `#!/bin/sh
if [ "$1" != -S ] || [ "$2" != ${JSON.stringify(fixture.socket)} ]; then exit 64; fi
case "$*" in *list-panes*) printf '%s\\n' 'tmux: injected inspection failure' >&2; exit 1;; esac
exec ${JSON.stringify(realTmux)} "$@"
`,
        { mode: 0o700 },
      );
      fixture.plainSession("host");
      const inspectionFailure = fixture.run(["list", "--active"]);
      assert.equal(inspectionFailure.status, 1);
      assert.match(inspectionFailure.stderr, /Cannot inspect pi sessions/);
      assert.match(inspectionFailure.stderr, /tmux: injected inspection failure/);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("does not register a cwd whose last pane disappears before the locked recheck", async () => {
    const fixture = new SessionFixture();
    try {
      const otherCwd = join(fixture.directory, "other-workspace");
      mkdirSync(otherCwd);
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", `${id}.jsonl`);
      fixture.piSessionIn("leaving", otherCwd, { id, file });
      fixture.plainSession("host");
      const firstInspection = join(fixture.directory, "first-pane-inspection");
      fixture.beforeCliTmux(`if [ "$5" = list-panes ]; then
  if [ -e ${JSON.stringify(firstInspection)} ]; then
    ${JSON.stringify(realTmux)} -S "$2" kill-session -t leaving || exit 1
  fi
  touch ${JSON.stringify(firstInspection)}
fi`);

      const snapshotBefore = readFileSync(restoreFile(fixture), "utf8");
      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [{ cwd: fixture.cwd, sessions: [], empty: [] }]);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), snapshotBefore);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("registers an unregistered running cwd during list and keeps existing registrations", async () => {
    const fixture = new SessionFixture();
    try {
      const otherCwd = join(fixture.directory, "other-workspace");
      mkdirSync(otherCwd, { recursive: true });
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", `${id}.jsonl`);
      fixture.piSessionIn("other", otherCwd, { id, file });
      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        { cwd: fixture.cwd, sessions: [], empty: [] },
        { cwd: otherCwd, sessions: [], empty: [{ id, file }] },
      ]);
      assert.deepEqual(JSON.parse(readFileSync(restoreFile(fixture), "utf8")), {
        version: 1,
        generation: "",
        workspaces: [
          { cwd: fixture.cwd, sessions: [] },
          { cwd: otherCwd, sessions: [] },
        ],
      });
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});

describe("switch", () => {
  it("switches the only attached client to the session that owns the conversation", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      fixture.plainSession("plain");
      await fixture.attach("plain");
      const result = fixture.run(["switch", id]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.deepEqual(
        fixture.clients().map((client) => client.session),
        ["pi"],
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("accepts the client pid and the parent pid of the client process", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      await fixture.attach("pi");
      const client = fixture.clients()[0]!;
      const ppid = Number(
        /^PPid:\s+(\d+)$/m.exec(readFileSync(`/proc/${client.pid}/status`, "utf8"))![1]!,
      );
      for (const pid of [client.pid, ppid]) {
        const result = fixture.run(["switch", id, "--client-pid", String(pid)]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "");
      }
      assert.equal(fixture.clients()[0]!.session, "pi");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("fails when no client matches the pid or the conversation id is unknown", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      await fixture.attach("pi");
      const unknownPid = fixture.run(["switch", id, "--client-pid", "999999999"]);
      assert.equal(unknownPid.status, 3);
      assert.ok(unknownPid.stderr.includes("Cannot identify the tmux client"));
      const unknownId = fixture.run(["switch", randomUUID(), "--client-pid", "999999999"]);
      assert.equal(unknownId.status, 2);
      assert.ok(unknownId.stderr.includes("Session not found"));
      assert.equal(fixture.clients()[0]!.session, "pi");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("fails without --client-pid when zero or multiple clients are attached", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      const noClient = fixture.run(["switch", id]);
      assert.equal(noClient.status, 3);
      assert.ok(noClient.stderr.includes("Expected one attached tmux client, found 0"));
      await fixture.attach("pi");
      await fixture.attach("pi");
      const twoClients = fixture.run(["switch", id]);
      assert.equal(twoClients.status, 1);
      assert.ok(twoClients.stderr.includes("Expected one attached tmux client, found 2"));
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});

describe("send", () => {
  function sessionPane(fixture: SessionFixture, id: string): string {
    const panes = fixture
      .tmux(["list-panes", "-a", "-F", "#{pane_id}\t#{@pi-tmux-session}"])
      .split("\n")
      .filter(Boolean);
    for (const line of panes) {
      const [pane, encoded] = line.split("\t");
      const metadata = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
      if (metadata.id === id) return pane!;
    }
    assert.fail(`No pane is running for conversation ${id}`);
  }

  function messageOptions(fixture: SessionFixture, pane: string): Map<string, string> {
    const options = new Map<string, string>();
    for (const line of fixture.tmux(["show-options", "-p", "-t", pane]).split("\n")) {
      if (!line.startsWith("@pi-mux-msg-")) continue;
      const separator = line.indexOf(" ");
      options.set(line.slice(0, separator), line.slice(separator + 1));
    }
    return options;
  }

  function decodeEnvelope(value: string): Record<string, unknown> {
    return JSON.parse(Buffer.from(value, "base64").toString("utf8"));
  }

  it("writes one attributed message option for the target conversation", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      const pane = sessionPane(fixture, id);
      const result = fixture.run(["send", id, "duplicate work detected; please wrap up"]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
      const options = messageOptions(fixture, pane);
      assert.equal(options.size, 1);
      const [entry] = options;
      assert.ok(entry);
      const [optionName, value] = entry;
      assert.match(optionName, /^@pi-mux-msg-[0-9a-f-]{36}$/);
      const envelope = decodeEnvelope(value);
      assert.equal(envelope.v, 1);
      assert.equal(envelope.id, optionName!.slice("@pi-mux-msg-".length));
      assert.equal(envelope.from, "external");
      assert.equal(envelope.text, "duplicate work detected; please wrap up");
      assert.ok(!Number.isNaN(Date.parse(envelope.at as string)));
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("attributes the sender from PI_SESSION_ID and joins multi-argument text", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const sender = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      const pane = sessionPane(fixture, id);
      const result = spawnSync(process.execPath, ["run", source, "send", id, "stop", "now"], {
        cwd: fixture.cwd,
        env: { ...fixture.env, PI_SESSION_ID: sender },
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const [entry] = messageOptions(fixture, pane);
      assert.ok(entry);
      const envelope = decodeEnvelope(entry[1]);
      assert.equal(envelope.from, sender);
      assert.equal(envelope.text, "stop now");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("rejects oversized text without writing an option", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      const pane = sessionPane(fixture, id);
      const result = fixture.run(["send", id, "x".repeat(2801)]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes("the limit is 2800"));
      assert.equal(messageOptions(fixture, pane).size, 0);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("fails for an unknown conversation and for duplicate running conversations", async () => {
    const fixture = new SessionFixture();
    try {
      const unknown = fixture.run(["send", randomUUID(), "hello"]);
      assert.equal(unknown.status, 1);
      assert.ok(unknown.stderr.includes("Session not found"));
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", `${id}.jsonl`);
      fixture.piSession("first", { id, file });
      fixture.piSession("second", { id, file });
      const duplicate = fixture.run(["send", id, "hello"]);
      assert.equal(duplicate.status, 1);
      assert.ok(duplicate.stderr.includes("Multiple pi processes are running"));
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports delivered when the receiving pane consumes the option before the write call returns", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      const pane = sessionPane(fixture, id);
      const wrapper = join(fixture.directory, "bin/tmux");
      const execTmux = `exec ${JSON.stringify(realTmux)} "$@"`;
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          execTmux,
          `if [ "$5" = source-file ] && [ "$6" = - ]; then
  ${JSON.stringify(realTmux)} "$@" || exit $?
  exec ${JSON.stringify(realTmux)} -S "$2" wait-for message-consumed
fi
${execTmux}`,
        ),
      );
      const child = Bun.spawn(
        [process.execPath, "run", source, "send", "--wait", "10", id, "handover please"],
        { cwd: fixture.cwd, env: fixture.env, stdout: "pipe", stderr: "pipe" },
      );
      let optionName: string | undefined;
      await waitUntil(() => {
        optionName = [...messageOptions(fixture, pane).keys()][0];
        return optionName !== undefined;
      });
      fixture.tmux(["set-option", "-pu", "-t", pane, optionName!]);
      fixture.tmux(["wait-for", "-S", "message-consumed"]);
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      assert.equal(exitCode, 0, stderr);
      assert.equal(stdout.trim(), "delivered");
      assert.match(
        fixture.tmux(["show-options", "-pqv", "-t", pane, ACCEPTED_MESSAGE_OPTION]),
        /^[0-9a-f-]{36}$/,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports the option name when --wait times out without consumption", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("pi", {
        id,
        file: join(fixture.directory, "conversations", `${id}.jsonl`),
      });
      const result = fixture.run(["send", "--wait", "1", id, "anybody there"]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /@pi-mux-msg-[0-9a-f-]{36} was not consumed within 1 seconds/);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});

describe("list --displayed", () => {
  const headers = ["CLIENT PID", "WORKSPACE", "SESSION ID", "TMUX TARGET", "FILE"];

  it("lists each attached client separately, including clients displaying the same unsaved session", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", id + ".jsonl");
      const cwd = join(fixture.directory, "unregistered");
      mkdirSync(cwd);
      fixture.piSessionIn("pi", cwd, { id, file });
      await fixture.attach("pi");
      await fixture.attach("pi");
      const other = { id: randomUUID(), file: join(fixture.directory, "other.jsonl") };
      fixture.piSession("other", other);
      await fixture.attach("other");
      fixture.plainSession("plain");
      await fixture.attach("plain");
      const clients = fixture.clients();
      const restoreBefore = readFileSync(restoreFile(fixture), "utf8");
      fixture.beforeCliTmux(`case "$6" in
  list-clients|list-panes) ;;
  *) echo "unexpected tmux command: $6" >&2; exit 64 ;;
esac`);
      const expected = clients.flatMap(({ pid, session }) => {
        if (session === "pi") return [{ clientPid: pid, id, cwd, file, target: "pi" }];
        if (session === "other")
          return [{ clientPid: pid, ...other, cwd: fixture.cwd, target: "other" }];
        return [];
      });

      const table = fixture.run(["list", "--displayed"]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(tableRows(table.stdout), [
        headers,
        ...expected.map(({ clientPid, cwd, id, target, file }) => [
          String(clientPid),
          cwd,
          id,
          target,
          file,
        ]),
      ]);
      const result = fixture.run(["list", "--displayed", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.endsWith("\n"));
      assert.deepEqual(JSON.parse(result.stdout), expected);
      assert.deepEqual(fixture.clients(), clients);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), restoreBefore);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("filters by either client PID or parent PID and returns the actual client PID", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = join(fixture.directory, "conversations", id + ".jsonl");
      fixture.piSession("pi", { id, file });
      await fixture.attach("pi");
      const { pid } = fixture.clients()[0]!;
      const ppid = /^PPid:\s+(\d+)$/m.exec(readFileSync("/proc/" + pid + "/status", "utf8"))?.[1];
      assert.ok(ppid);
      fixture.plainSession("plain");
      await fixture.attach("plain");

      for (const args of [
        ["--displayed", "--client-pid", String(pid), "--json"],
        ["--client-pid", ppid, "--json", "--displayed"],
      ]) {
        const result = fixture.run(["list", ...args]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), [
          { clientPid: pid, id, cwd: fixture.cwd, file, target: "pi" },
        ]);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("rejects multiple PID matches even when only one displays pi", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.piSession("pi", { id: randomUUID(), file: join(fixture.directory, "pi.jsonl") });
      await fixture.attach("pi");
      const { pid } = fixture.clients()[0]!;
      const ppid = /^PPid:\s+(\d+)$/m.exec(readFileSync("/proc/" + pid + "/status", "utf8"))?.[1];
      assert.ok(ppid);
      fixture.plainSession("plain");
      fixture.beforeCliTmux(`if [ "$6" = list-clients ]; then
  printf 'pi-client\\t%s\\tpi\\nplain-client\\t%s\\tplain\\n' ${pid} ${ppid}
  exit 0
fi`);
      const result = fixture.run(["list", "--displayed", "--client-pid", ppid, "--json"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Multiple tmux clients match process/);
      assert.equal(result.stdout, "");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports an empty result without a server and does not start one", async () => {
    const fixture = new SessionFixture();
    try {
      const result = fixture.run(["list", "--displayed", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "[]\n");
      assert.equal(existsSync(fixture.socket), false);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports an empty result when the server is running without sessions", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.tmux(["start-server"]);
      assert.ok(existsSync(fixture.socket));
      const result = fixture.run(["list", "--displayed", "--json", "--client-pid", "999999999"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "[]\n");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports an empty result with no attached clients or no PID match", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.piSession("pi", { id: randomUUID(), file: join(fixture.directory, "pi.jsonl") });
      const noClients = fixture.run(["list", "--displayed"]);
      assert.equal(noClients.status, 0, noClients.stderr);
      assert.deepEqual(tableRows(noClients.stdout), [headers]);

      await fixture.attach("pi");
      const noMatch = fixture.run(["list", "--displayed", "--json", "--client-pid", "999999999"]);
      assert.equal(noMatch.status, 0, noMatch.stderr);
      assert.equal(noMatch.stdout, "[]\n");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("ignores pi metadata in an inactive pane or window", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = join(fixture.directory, "pi.jsonl");
      fixture.piSession("mixed", { id, file });
      await fixture.attach("mixed");
      fixture.tmux(["split-window", "-t", "mixed", "/bin/sleep", "300"]);
      const inactivePane = fixture.run(["list", "--displayed", "--json"]);
      assert.equal(inactivePane.status, 0, inactivePane.stderr);
      assert.equal(inactivePane.stdout, "[]\n");

      fixture.tmux(["last-pane", "-t", "mixed"]);
      fixture.plainWindow("mixed");
      const inactiveWindow = fixture.run(["list", "--displayed", "--json"]);
      assert.equal(inactiveWindow.status, 0, inactiveWindow.stderr);
      assert.equal(inactiveWindow.stdout, "[]\n");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("returns the displayed pi pane when the session has another pi window", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = join(fixture.directory, "pi.jsonl");
      fixture.piSession("dual", { id, file });
      fixture.piWindow("dual", { id: randomUUID(), file: join(fixture.directory, "other.jsonl") });
      await fixture.attach("dual");
      const { pid } = fixture.clients()[0]!;
      const result = fixture.run(["list", "--displayed", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        { clientPid: pid, id, cwd: fixture.cwd, file, target: "dual" },
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  for (const command of ["list-clients", "list-panes"]) {
    it(`propagates a tmux ${command} failure instead of reporting no results`, async () => {
      const fixture = new SessionFixture();
      try {
        fixture.plainSession("plain");
        await fixture.attach("plain");
        fixture.beforeCliTmux(
          `if [ "$6" = ${command} ]; then echo 'injected tmux failure' >&2; exit 1; fi`,
        );
        const result = fixture.run(["list", "--displayed", "--json"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /injected tmux failure/);
        assert.equal(result.stdout, "");
      } finally {
        await fixture.cleanup();
      }
    }, 20_000);
  }
});

class HistoryFixture {
  readonly directory: string;
  readonly agentDir: string;
  readonly cwd: string;
  readonly otherCwd: string;
  readonly env: Record<string, string>;
  readonly preloads: string[] = [];

  constructor() {
    mkdirSync(historyTestRoot, { recursive: true });
    this.directory = mkdtempSync(join(historyTestRoot, "test-"));
    this.agentDir = join(this.directory, "agent");
    this.cwd = join(this.directory, "workspace");
    this.otherCwd = join(this.directory, "other");
    this.env = {
      PATH: process.env.PATH ?? "",
      HOME: join(this.directory, "home"),
      XDG_RUNTIME_DIR: join(this.directory, "runtime"),
      PI_CODING_AGENT_DIR: this.agentDir,
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
    };
    mkdirSync(join(this.agentDir, "pi-tmux", "session-dirs"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(this.agentDir, "pi-tmux/pi-mux-restore.json"),
      JSON.stringify({
        version: 1,
        generation: "",
        workspaces: [
          { cwd: this.cwd, sessions: [] },
          { cwd: this.otherCwd, sessions: [] },
        ],
      }),
    );
  }

  subagentFile(cwd: string, id: string): string {
    const file = join(sessionGroupDirectory(this.agentDir, cwd), "subagents", `${id}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      JSON.stringify({
        type: "session",
        version: 1,
        id,
        cwd,
        timestamp: "2026-01-01T00:00:00.000Z",
      }) + "\n",
    );
    return file;
  }

  recordSessionRoot(root: string): void {
    const key = createHash("sha256").update(root).digest("hex");
    writeFileSync(
      join(this.agentDir, "pi-tmux", "session-dirs", `${key}.json`),
      JSON.stringify(root) + "\n",
    );
  }

  run(args: string[]) {
    return spawnSync(process.execPath, ["run", ...this.preloads, source, ...args], {
      env: this.env,
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  cleanup(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}

describe("history", () => {
  it("lists saved conversations of every registered workspace with titles", async () => {
    const fixture = new HistoryFixture();
    try {
      const titledId = randomUUID();
      const title = "Named\tsession\nwith\u001bcontrol\u202e";
      const titledFile = conversationFile(fixture.agentDir, fixture.cwd, titledId, {
        title,
        mtime: new Date("2026-01-02T00:00:00.000Z"),
        activity: "2026-01-02T00:00:01.000Z",
      });
      const untitledId = randomUUID();
      const untitledFile = conversationFile(fixture.agentDir, fixture.cwd, untitledId, {
        message: "fix the\n\n   build now",
        mtime: new Date("2026-01-01T00:00:00.000Z"),
      });
      fixture.subagentFile(fixture.cwd, randomUUID());
      const otherId = randomUUID();
      const otherFile = conversationFile(fixture.agentDir, fixture.otherCwd, otherId, {
        message: "review the diff",
        mtime: new Date("2026-01-03T00:00:00.000Z"),
        activity: "2026-01-03T00:00:01.000Z",
      });
      const table = fixture.run(["list", "--all"]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(tableRows(table.stdout), [
        ["WORKSPACE", "SESSION ID", "UPDATED (UTC)", "TITLE"],
        [fixture.otherCwd, otherId, "2026-01-03T00:00:01.000Z", "review the diff"],
        [
          fixture.cwd,
          titledId,
          "2026-01-02T00:00:01.000Z",
          "Named\\u0009session\\u000awith\\u001bcontrol\\u202e",
        ],
        [fixture.cwd, untitledId, "2026-01-01T00:00:02.000Z", "fix the build now"],
      ]);

      const result = fixture.run(["list", "--all", "--json"]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.endsWith("\n"));
      assert.deepEqual(JSON.parse(result.stdout), [
        historyEntry(otherFile, otherId, fixture.otherCwd, "review the diff", {
          mtime: Date.parse("2026-01-03T00:00:01.000Z"),
        }),
        historyEntry(titledFile, titledId, fixture.cwd, title, {
          mtime: Date.parse("2026-01-02T00:00:01.000Z"),
        }),
        historyEntry(untitledFile, untitledId, fixture.cwd, "fix the build now", {
          mtime: Date.parse("2026-01-01T00:00:02.000Z"),
        }),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("restricts both formats to the requested cwd and returns no rows for unregistered cwds", async () => {
    const fixture = new HistoryFixture();
    try {
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id, {});
      conversationFile(fixture.agentDir, fixture.otherCwd, randomUUID(), {});
      const headers = ["WORKSPACE", "SESSION ID", "UPDATED (UTC)", "TITLE"];
      const table = fixture.run(["list", "--all", "--cwd", fixture.cwd]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(tableRows(table.stdout), [
        headers,
        [fixture.cwd, id, "2026-01-01T00:00:02.000Z", "-"],
      ]);

      for (const options of [
        ["--json", "--cwd", fixture.cwd],
        ["--cwd", fixture.cwd, "--json"],
      ]) {
        const restricted = fixture.run(["list", "--all", ...options]);
        assert.equal(restricted.status, 0, restricted.stderr);
        assert.deepEqual(JSON.parse(restricted.stdout), [
          historyEntry(file, id, fixture.cwd, null),
        ]);
      }

      const away = join(fixture.directory, "away");
      const emptyTable = fixture.run(["list", "--all", "--cwd", away]);
      assert.equal(emptyTable.status, 0, emptyTable.stderr);
      assert.deepEqual(tableRows(emptyTable.stdout), [headers]);
      const unregistered = fixture.run(["list", "--all", "--json", "--cwd", away]);
      assert.equal(unregistered.status, 0, unregistered.stderr);
      assert.deepEqual(JSON.parse(unregistered.stdout), []);
    } finally {
      fixture.cleanup();
    }
  });

  it("reports the session start time and the latest activity time", async () => {
    const fixture = new HistoryFixture();
    try {
      const activeId = randomUUID();
      const activeFile = conversationFile(fixture.agentDir, fixture.cwd, activeId, {
        mtime: new Date("2026-01-04T00:00:00.000Z"),
      });
      appendFileSync(
        activeFile,
        [
          { type: "custom", timestamp: "2026-01-02T11:00:00.000Z" },
          { type: "message", timestamp: "2026-01-02T12:00:00.000Z" },
          { type: "session_info", timestamp: "2026-01-02T13:00:00.000Z", name: "Late name" },
          { type: "compaction", timestamp: "2026-01-02T09:00:00.000Z" },
          { type: "message", text: "no timestamp" },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n",
      );
      const startedId = randomUUID();
      const startedFile = conversationFile(fixture.agentDir, fixture.cwd, startedId, {
        mtime: new Date("2026-01-03T00:00:00.000Z"),
      });
      const invalidId = randomUUID();
      const invalidFile = join(
        sessionGroupDirectory(fixture.agentDir, fixture.cwd),
        `2026-01-05T00-00-00-000Z_${invalidId}.jsonl`,
      );
      mkdirSync(dirname(invalidFile), { recursive: true });
      writeFileSync(
        invalidFile,
        JSON.stringify({ type: "session", version: 1, id: invalidId, cwd: fixture.cwd }) + "\n",
      );
      const result = fixture.run(["list", "--all", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        historyEntry(activeFile, activeId, fixture.cwd, "Late name", {
          mtime: Date.parse("2026-01-02T09:00:00.000Z"),
        }),
        historyEntry(startedFile, startedId, fixture.cwd, null),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("ignores custom session directories recorded in session-dirs", async () => {
    const fixture = new HistoryFixture();
    try {
      const id = randomUUID();
      const root = join(
        fixture.directory,
        "alt-sessions",
        basename(sessionGroupDirectory(fixture.agentDir, fixture.cwd)),
      );
      const file = join(root, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
      mkdirSync(root, { recursive: true });
      writeFileSync(
        file,
        JSON.stringify({
          type: "session",
          version: 1,
          id,
          cwd: fixture.cwd,
          timestamp: "2026-01-01T00:00:00.000Z",
        }) + "\n",
      );
      fixture.recordSessionRoot(root);
      const result = fixture.run(["list", "--all", "--json", "--cwd", fixture.cwd]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), []);
      assert.ok(existsSync(file));
    } finally {
      fixture.cleanup();
    }
  });

  it("skips conversations that disappear after listing", () => {
    const fixture = new HistoryFixture();
    try {
      const healthyId = randomUUID();
      const healthyFile = conversationFile(fixture.agentDir, fixture.cwd, healthyId, {});
      const deletedId = randomUUID();
      const deletedFile = conversationFile(fixture.agentDir, fixture.cwd, deletedId, {});
      const failStat = join(fixture.directory, "fail-stat.ts");
      writeFileSync(
        failStat,
        `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const deleted = ${JSON.stringify(deletedFile)};
const original = fs.statSync;
spyOn(fs, "statSync").mockImplementation((...args) => {
  if (args[0] === deleted) throw Object.assign(new Error("deleted after listing"), { code: "ENOENT" });
  return Reflect.apply(original, fs, args);
});
`,
      );
      fixture.preloads.push("--preload", failStat);
      const result = fixture.run(["list", "--all", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        historyEntry(healthyFile, healthyId, fixture.cwd, null),
      ]);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("listing arguments", () => {
  it("rejects unsupported and repeated options", () => {
    for (const args of [
      ["current"],
      ["list", "--client-pid", "123"],
      ["list", "--active", "--client-pid", "123"],
      ["list", "--all", "--client-pid", "123"],
      ["list", "--displayed", "--cwd", "/tmp"],
      ["list", "--displayed", "--all"],
      ["list", "--active", "--displayed"],
      ["list", "--displayed", "--displayed"],
      ["list", "--displayed", "--client-pid"],
      ["list", "--displayed", "--client-pid", "0", "--json"],
      ["list", "--displayed", "--client-pid", "9007199254740993"],
      ["list", "--displayed", "--client-pid", "123", "--client-pid", "456"],
      ["list", "--displayed", "--json", "--json"],
      ["list", "--all", "--json", "--cwd", "relative"],
      ["list", "--all", "--cwd", "/tmp", "--json", "--json"],
      ["history"],
    ]) {
      assert.throws(() => parseOperation(args), /usage: pi-mux/, args.join(" "));
    }
  });

  it("shows supported listing options in top-level help and rejects removed forms", () => {
    const help = spawnSync(process.execPath, ["run", source, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /pi-mux list \[--json\]/);
    assert.match(help.stdout, /pi-mux list --active \[--json\]/);
    assert.match(help.stdout, /pi-mux list --all \[--cwd <absolute-cwd>\] \[--json\]/);
    assert.match(help.stdout, /pi-mux list --displayed \[--client-pid <pid>\] \[--json\]/);
    assert.doesNotMatch(help.stdout, /pi-mux current\b/);
    assert.doesNotMatch(help.stdout, /pi-mux history\b/);
    assert.doesNotMatch(help.stdout, /--saved\b/);

    for (const args of [["history"], ["list", "--saved"]]) {
      const rejected = spawnSync(process.execPath, ["run", source, ...args], {
        encoding: "utf8",
      });
      assert.equal(rejected.status, 1, args.join(" "));
      assert.equal(rejected.stdout, "");
      assert.match(rejected.stderr, /usage: pi-mux.*list --all/);
      assert.doesNotMatch(rejected.stderr, /--saved\b/);
    }
  });
});

describe("gc arguments", () => {
  it("accepts gc without options", () => {
    assert.deepEqual(parseOperation(["gc"]), { kind: "gc", excludes: [], json: false });
  });

  it("accepts repeated exclude options and json in any order", () => {
    assert.deepEqual(
      parseOperation(["gc", "--json", "--exclude", "one.id", "--exclude", "two-id"]),
      { kind: "gc", excludes: ["one.id", "two-id"], json: true },
    );
  });

  it("rejects malformed exclude IDs, repeated json, and extra arguments", () => {
    for (const args of [
      ["gc", "--exclude"],
      ["gc", "--exclude", "--json"],
      ["gc", "--exclude", "Invalid ID"],
      ["gc", "--exclude", ".leading"],
      ["gc", "--exclude", "trailing-"],
      ["gc", "--json", "--json"],
      ["gc", "--all"],
      ["gc", "extra"],
    ])
      assert.throws(() => parseOperation(args), /usage: pi-mux/, args.join(" "));
  });

  it("shows gc in top-level help", () => {
    const help = spawnSync(process.execPath, ["run", source, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /pi-mux gc \[--exclude <session-id>\]\.\.\. \[--json\]/);
  });
});

describe("restore --dry-run arguments", () => {
  it("accepts dry-run with json in any order and keeps plain restore unchanged", () => {
    assert.deepEqual(parseOperation(["restore"]), { kind: "restore" });
    assert.deepEqual(parseOperation(["restore", "--dry-run"]), {
      kind: "restore-dry-run",
      json: false,
    });
    assert.deepEqual(parseOperation(["restore", "--dry-run", "--json"]), {
      kind: "restore-dry-run",
      json: true,
    });
    assert.deepEqual(parseOperation(["restore", "--json", "--dry-run"]), {
      kind: "restore-dry-run",
      json: true,
    });
  });

  it("rejects json without dry-run, repeated options, and extra arguments", () => {
    for (const args of [
      ["restore", "--json"],
      ["restore", "--dry-run", "--dry-run"],
      ["restore", "--dry-run", "--json", "--json"],
      ["restore", "--dry-run", "extra"],
      ["restore", "--dry-run", "--json", "extra"],
      ["restore", "--dry-run", "--force"],
      ["restore", "--dry-run", "-h"],
    ])
      assert.throws(() => parseOperation(args), /usage: pi-mux/, args.join(" "));
  });

  it("shows the dry-run form in top-level help and the usage error", () => {
    const help = spawnSync(process.execPath, ["run", source, "--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /pi-mux restore\n  pi-mux restore --dry-run \[--json\]\n/);
    const rejected = spawnSync(process.execPath, ["run", source, "restore", "--json"], {
      encoding: "utf8",
    });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /usage: pi-mux.*restore \| restore --dry-run \[--json\] \| stop/);
  });
});

describe("gc", () => {
  it.skipIf(process.platform !== "linux" || !realTmux)(
    "keeps a session held by the restore record while its reloaded pi has not published metadata",
    async () => {
      const fixture = new SessionFixture();
      try {
        const keptSessionCount = 50;
        const newestActivityMs = Date.parse("2026-01-02T00:00:00.000Z");
        function savedSession(position: number) {
          const id = randomUUID();
          const activity = new Date(newestActivityMs - position * 1000).toISOString();
          return { id, file: conversationFile(fixture.agentDir, fixture.cwd, id, { activity }) };
        }
        function archivedPath(file: string): string {
          return join(dirname(file), "archive", basename(file));
        }
        const sessions = Array.from({ length: keptSessionCount + 2 }, (_, position) =>
          savedSession(position),
        );
        const target = sessions[keptSessionCount]!;
        const control = sessions[keptSessionCount + 1]!;
        writeFileSync(
          restoreFile(fixture),
          JSON.stringify({
            version: 1,
            generation: "reloading",
            workspaces: [{ cwd: fixture.cwd, sessions: [target.id] }],
          }),
        );
        fixture.piSession("reloading", { id: target.id, file: target.file });
        const pane = fixture.tmux(["display-message", "-p", "-t", "reloading", "#{pane_id}"]);
        fixture.tmux(["set-option", "-pu", "-t", pane, "@pi-tmux-session"]);
        assert.equal(fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]), "");

        const result = fixture.run(["gc", "--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.deepEqual(JSON.parse(result.stdout), {
          moved: [{ from: control.file, to: archivedPath(control.file) }],
          failed: [],
        });
        assert.equal(existsSync(target.file), true);
        assert.equal(existsSync(archivedPath(target.file)), false);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );
});

type RestoreDocument = {
  version: 1;
  generation: string;
  workspaces: { cwd: string; sessions: string[] }[];
};

function restoreFile(fixture: { agentDir: string }): string {
  return join(fixture.agentDir, "pi-tmux/pi-mux-restore.json");
}

function restoreDocument(fixture: { agentDir: string }): RestoreDocument {
  return JSON.parse(readFileSync(restoreFile(fixture), "utf8"));
}

describe("pi termination", () => {
  it("lets the direct pi handle SIGTERM and exit without kill-pane", async () => {
    const fixture = new SessionFixture();
    try {
      const target = await startSignalTarget(fixture, "graceful", "exit");
      fixture.beforeCliTmux(
        'if [ "$5" = if-shell ]; then echo "unexpected fallback" >&2; exit 1; fi',
      );
      const result = fixture.run(["close", target.id]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(target.received, "utf8"), "SIGTERM");
      assert.equal(fixture.tmux(["list-sessions"]), "");
    } finally {
      await fixture.cleanup();
    }
  });

  it("sends SIGTERM to the child and keeps its shell running", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const shell = fixture.shellSession("shell");
      const pidFile = join(fixture.directory, "child");
      const received = join(fixture.directory, "received");
      fixture.tmux([
        "send-keys",
        "-t",
        shell.pane,
        `sh -c 'trap "printf SIGTERM > ${received}; exit" TERM; echo $$ > ${pidFile}; while :; do sleep 0.05; done'`,
        "Enter",
      ]);
      await waitUntil(() => existsSync(pidFile) && statSync(pidFile).size > 0);
      const processPid = Number(readFileSync(pidFile, "utf8"));
      fixture.publishPiMetadata(
        shell.pane,
        shell.pid,
        { id, file: join(fixture.cwd, "child.jsonl") },
        fixture.launchTokenOf("shell"),
        fixture.cwd,
        processPid,
      );
      const result = fixture.run(["close", id]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(received, "utf8"), "SIGTERM");
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", shell.pane, "#{pane_pid}"]),
        shell.pid,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not delay another pane's fallback while a PID query is pending", async () => {
    await withStopClock(async (fixture, config, clock) => {
      const fast = await startSignalTarget(fixture, "fast");
      const slow = await startSignalTarget(fixture, "slow");
      clock.elapsed = 0;
      const fallbacks = new Set<string>();
      const original = mux.tmux;
      let queryResumedAt = 0;
      const commands = spyOn(mux, "tmux").mockImplementation(async (config, args, ...rest) => {
        if (args[0] === "display-message" && args.includes(slow.pane)) {
          await waitUntil(() => fallbacks.has(fast.pane), STARTUP_TIMEOUT_MS);
          queryResumedAt = clock.elapsed;
        }
        if (args[0] === "if-shell") {
          const target = args.includes(fast.pane) ? fast : slow;
          assert.equal(readFileSync(target.received, "utf8"), "SIGTERM");
          assert.ok(clock.elapsed > queryResumedAt);
          fallbacks.add(target.pane);
        }
        return original(config, args, ...rest);
      });
      try {
        await unregisterWorkspace(config, fixture.cwd);
        assert.ok(queryResumedAt > 0);
        assert.deepEqual(fallbacks, new Set([fast.pane, slow.pane]));
        assert.equal(fixture.tmux(["list-sessions"]), "");
        assert.deepEqual(restoreDocument(fixture).workspaces, []);
      } finally {
        commands.mockRestore();
      }
    });
  });

  it("settles other shutdowns before reporting a failed PID query", async () => {
    await withStopClock(async (fixture, config) => {
      const failed = await startSignalTarget(fixture, "failed");
      const other = await startSignalTarget(fixture, "other");
      fixture.beforeCliTmux(`if [ "$5" = display-message ] && [ "$8" = "${failed.pane}" ]; then
  echo "denied" >&2
  exit 1
fi`);
      await assert.rejects(unregisterWorkspace(config, fixture.cwd), /denied/);
      assert.equal(readFileSync(other.received, "utf8"), "SIGTERM");
      assert.equal(fixture.tmux(["list-panes", "-a", "-F", "#{pane_id}"]), failed.pane);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [] }]);
    });
  });

  for (const scenario of ["survivor", "last", "list failed", "not empty"] as const) {
    it(`rechecks session disappearance during workspace exit (${scenario})`, async () => {
      const fixture = new SessionFixture();
      try {
        if (scenario === "survivor") fixture.plainSession("survivor");
        fixture.plainSession("vanishing");
        const listed = join(fixture.directory, "listed");
        const confirmed = join(fixture.directory, "confirmed");
        const relisted = join(fixture.directory, "relisted");
        fixture.beforeCliTmux(`if [ "$5" = -C ]; then
  if [ -e "${listed}" ]; then
    "${realTmux}" -S "$2" kill-session -t vanishing
  else
    touch "${listed}"
  fi
fi
if [ "$5" = has-session ]; then touch "${confirmed}"; fi
if [ "$5" = list-sessions ] && [ -e "${confirmed}" ]; then
  touch "${relisted}"
  case "${scenario}" in
    "list failed") echo "denied" >&2; exit 1 ;;
    "not empty") echo '$99'; exit 0 ;;
  esac
fi`);
        const result = fixture.run(["workspace", "unregister", fixture.cwd]);
        assert.ok(existsSync(confirmed));
        if (scenario !== "survivor") assert.ok(existsSync(relisted));
        if (scenario === "list failed" || scenario === "not empty") {
          assert.equal(result.status, 1, result.stderr);
          assert.match(
            result.stderr,
            scenario === "list failed" ? /denied/ : /Cannot inspect tmux session/,
          );
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: [] },
          ]);
          return;
        }
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          fixture.tmux(["list-sessions", "-F", "#{session_name}"]),
          scenario === "survivor" ? "survivor" : "",
        );
        assert.deepEqual(restoreDocument(fixture).workspaces, []);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  for (const scenario of ["last", "survivor", "denied"] as const) {
    it(`rechecks a session lost before the initializing pane query (${scenario})`, async () => {
      const fixture = new SessionFixture();
      try {
        if (scenario === "survivor") fixture.plainSession("survivor");
        fixture.plainSession("vanishing");
        const queried = join(fixture.directory, "queried");
        fixture.beforeCliTmux(`if [ "$5" = -C ]; then
  if [ -e "${queried}" ]; then
    "${realTmux}" -S "$2" set-environment -t vanishing PI_TMUX_SESSION_ID starting
  else
    touch "${queried}"
  fi
fi
if [ "$5" = list-panes ] && [ "$6" = -s ]; then
  if [ "${scenario}" = denied ]; then echo "denied" >&2; exit 1; fi
  "${realTmux}" -S "$2" kill-session -t vanishing
fi`);
        const result = fixture.run(["workspace", "unregister", fixture.cwd]);
        if (scenario === "denied") {
          assert.equal(result.status, 1, result.stderr);
          assert.match(result.stderr, /tmux list-panes failed: denied/);
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: [] },
          ]);
          return;
        }
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          fixture.tmux(["list-sessions", "-F", "#{session_name}"]),
          scenario === "survivor" ? "survivor" : "",
        );
        assert.deepEqual(restoreDocument(fixture).workspaces, []);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("skips both signals on a different pane PID and still requires exit confirmation", async () => {
    await withStopClock(async (fixture, config, clock) => {
      const target = await startSignalTarget(fixture, "changed");
      clock.elapsed = 0;
      fixture.beforeCliTmux('if [ "$5" = display-message ]; then echo 99999999; exit 0; fi');
      const signals = spyOn(process, "kill");
      const original = mux.tmux;
      const commands = spyOn(mux, "tmux").mockImplementation(async (config, args, ...rest) => {
        const result = await original(config, args, ...rest);
        if (args[0] === "display-message") clock.elapsed = STARTUP_TIMEOUT_MS - POLL_INTERVAL_MS;
        return result;
      });
      try {
        await assert.rejects(closeSession(config, target.id), /Timed out waiting for pi to exit/);
        assert.equal(
          signals.mock.calls.some(
            ([pid, signal]) => pid === Number(target.pid) && signal === "SIGTERM",
          ),
          false,
        );
        assert.equal(
          commands.mock.calls.some(([, args]) => args[0] === "if-shell"),
          false,
        );
        assert.ok(fixtureProcessIsAlive(Number(target.pid)));
      } finally {
        commands.mockRestore();
        signals.mockRestore();
      }
    });
  });

  it("keeps a replacement pane when its PID changes immediately before fallback", async () => {
    await withStopClock(async (fixture, config) => {
      const target = await startSignalTarget(fixture, "replaced");
      fixture.beforeCliTmux(`if [ "$5" = if-shell ]; then
  "${realTmux}" -S "$2" set-option -pu -t "${target.pane}" @pi-tmux-session
  "${realTmux}" -S "$2" respawn-pane -k -t "${target.pane}" /bin/sleep 300
fi`);
      await closeSession(config, target.id);
      assert.equal(readFileSync(target.received, "utf8"), "SIGTERM");
      const replacement = fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_pid}"]);
      assert.notEqual(replacement, target.pid);
      assert.match(replacement, /^[1-9]\d*$/);
      assert.ok(fixtureProcessIsAlive(Number(replacement)));
    });
  });

  it("succeeds if the pane and its process disappear during the PID query", async () => {
    const fixture = new SessionFixture();
    try {
      const target = await startSignalTarget(fixture, "gone");
      fixture.beforeCliTmux(`if [ "$5" = display-message ]; then
  ${realTmux} -S "$2" kill-pane -t "${target.pane}"
  while kill -0 ${target.pid} 2>/dev/null; do sleep 0.01; done
  echo "can't find pane: ${target.pane}" >&2
  exit 1
fi`);
      const result = fixture.run(["close", target.id]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(target.received), false);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const command of ["display-message", "if-shell"]) {
    it(`reports a failed ${command} while pi is running and preserves the workspace`, async () => {
      await withStopClock(async (fixture, config) => {
        const target = await startSignalTarget(fixture, "failed");
        fixture.beforeCliTmux(`if [ "$5" = ${command} ]; then echo "denied" >&2; exit 1; fi`);
        await assert.rejects(
          unregisterWorkspace(config, fixture.cwd),
          /Cannot stop pi in pane %\d+: denied/,
        );
        assert.equal(existsSync(target.received), command === "if-shell");
        assert.ok(fixtureProcessIsAlive(Number(target.pid)));
        assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [] }]);
      });
    });
  }

  it("includes the grace period in the workspace exit timeout", async () => {
    await withStopClock(async (fixture, config, clock) => {
      await startSignalTarget(fixture, "stuck");
      clock.elapsed = 0;
      const original = mux.tmux;
      const commands = spyOn(mux, "tmux").mockImplementation(async (config, args, ...rest) => {
        if (args[0] === "if-shell") {
          clock.elapsed = STARTUP_TIMEOUT_MS - POLL_INTERVAL_MS;
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return original(config, args, ...rest);
      });
      try {
        await assert.rejects(
          unregisterWorkspace(config, fixture.cwd),
          /Timed out stopping workspace/,
        );
        assert.equal(clock.elapsed, STARTUP_TIMEOUT_MS);
        assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [] }]);
      } finally {
        commands.mockRestore();
      }
    });
  });
});

async function startSignalTarget(
  fixture: SessionFixture,
  name: string,
  onSignal: "exit" | "stay" = "stay",
) {
  const id = randomUUID();
  const ready = join(fixture.directory, name + ".ready");
  const received = join(fixture.directory, name + ".received");
  const target = fixture.unmanagedPiSession(name, {
    id,
    file: join(fixture.cwd, name + ".jsonl"),
    command: [
      process.execPath,
      "-e",
      `
      import { writeFileSync } from "node:fs";
      process.on("SIGTERM", () => {
        writeFileSync(${JSON.stringify(received)}, "SIGTERM");
        if (${onSignal === "exit"}) process.exit(0);
      });
      setInterval(() => {}, 1000);
      writeFileSync(${JSON.stringify(ready)}, "");
    `,
    ],
  });
  await waitUntil(() => existsSync(ready));
  return { ...target, id, received };
}

async function withStopClock(
  run: (fixture: SessionFixture, config: TmuxConfig, clock: { elapsed: number }) => Promise<void>,
) {
  const fixture = new SessionFixture();
  const config = {
    agentDir: fixture.agentDir,
    stateDirectory: dirname(restoreFile(fixture)),
    directory: dirname(fixture.socket),
    extension: join(fixture.agentDir, "extensions/pi-extensions/index.ts"),
    tmuxConfig: join(fixture.directory, "home/.config/tmux/pi.conf"),
    env: fixture.env,
    socket: fixture.socket,
    tmux: join(fixture.directory, "bin/tmux"),
  };
  const clock = { elapsed: 0 };
  const now = spyOn(Date, "now").mockImplementation(() => clock.elapsed);
  const sleep = spyOn(Bun, "sleep").mockImplementation(async (ms) => {
    clock.elapsed += Number(ms);
    await delay(1);
  });
  try {
    await run(fixture, config, clock);
  } finally {
    now.mockRestore();
    sleep.mockRestore();
    await fixture.cleanup();
  }
}

describe("unified workspace persistence", () => {
  it("lists registered empty and stopped workspaces without changing candidates or generation", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const emptyCwd = join(fixture.directory, "registered-empty");
      const disappearedCwd = join(fixture.directory, "disappeared");
      const previous: RestoreDocument = {
        version: 1,
        generation: "saved-generation",
        workspaces: [
          { cwd: fixture.cwd, sessions: [id] },
          { cwd: emptyCwd, sessions: [] },
          { cwd: disappearedCwd, sessions: [] },
        ],
      };
      const bytes = JSON.stringify(previous);
      writeFileSync(restoreFile(fixture), bytes);
      const table = fixture.run(["list", "--active"]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(tableRows(table.stdout), [["WORKSPACE", "SESSION ID", "STATE", "TITLE"]]);
      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.endsWith("\n"));
      assert.deepEqual(
        JSON.parse(result.stdout),
        previous.workspaces.map(({ cwd }) => ({ cwd, sessions: [], empty: [] })),
      );
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), bytes);
      assert.equal(existsSync(fixture.socket), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps an unregistered workspace absent until explicitly registered again", async () => {
    const fixture = new SessionFixture();
    try {
      assert.equal(fixture.run(["list", "--active"]).status, 0);
      const result = fixture.run(["workspace", "unregister", fixture.cwd]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.deepEqual(restoreDocument(fixture).workspaces, []);
      assert.deepEqual(JSON.parse(fixture.run(["list", "--active", "--json"]).stdout), []);
      assert.deepEqual(JSON.parse(fixture.run(["list", "--all", "--json"]).stdout), []);
      const registered = fixture.run(["workspace", "register", fixture.cwd]);
      assert.equal(registered.status, 0, registered.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [] }]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("registers an empty workspace without starting tmux", async () => {
    const fixture = new SessionFixture();
    try {
      rmSync(restoreFile(fixture));
      const result = fixture.run(["workspace", "register", fixture.cwd]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(result.stderr, "");
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "",
        workspaces: [{ cwd: fixture.cwd, sessions: [] }],
      });
      assert.equal(existsSync(fixture.socket), false);
      assert.deepEqual(JSON.parse(fixture.run(["list", "--active", "--json"]).stdout), [
        { cwd: fixture.cwd, sessions: [], empty: [] },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it.skipIf(process.platform !== "win32")("persists workspace registration on Windows", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pi-mux-register-"));
    const agentDir = join(cwd, "agent");
    try {
      assert.ok(realTmux, "psmux must be available as tmux on PATH");
      const result = spawnSync(process.execPath, [source, "workspace", "register", cwd], {
        cwd,
        env: { ...process.env, USERPROFILE: cwd, PI_CODING_AGENT_DIR: agentDir },
        encoding: "utf8",
      });
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const restore = join(agentDir, "pi-tmux", "pi-mux-restore.json");
      assert.deepEqual(JSON.parse(readFileSync(restore, "utf8")), {
        version: 1,
        generation: "",
        workspaces: [{ cwd, sessions: [] }],
      });
    } finally {
      rmSync(cwd, { recursive: true });
    }
  });

  it("keeps candidates and registration after a failed atomic save and allows retry", () => {
    const fixture = new HistoryFixture();
    try {
      mkdirSync(fixture.otherCwd);
      const previous = JSON.stringify({
        version: 1,
        generation: "previous",
        workspaces: [{ cwd: fixture.cwd, sessions: ["retry-session"] }],
      });
      writeFileSync(restoreFile(fixture), previous);
      const failRename = join(fixture.directory, "fail-restore-rename.ts");
      writeFileSync(
        failRename,
        `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const original = fs.renameSync;
spyOn(fs, "renameSync").mockImplementation((...args) => {
  if (args[1] === ${JSON.stringify(restoreFile(fixture))}) throw new Error("injected snapshot save failure");
  return Reflect.apply(original, fs, args);
});
`,
      );
      fixture.preloads.push("--preload", failRename);
      const failed = fixture.run(["workspace", "register", fixture.otherCwd]);
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /injected snapshot save failure/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), previous);
      fixture.preloads.length = 0;
      const retried = fixture.run(["workspace", "register", fixture.otherCwd]);
      assert.equal(retried.status, 0, retried.stderr);
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "previous",
        workspaces: [
          { cwd: fixture.cwd, sessions: ["retry-session"] },
          { cwd: fixture.otherCwd, sessions: [] },
        ],
      });
    } finally {
      fixture.cleanup();
    }
  });

  it("serializes concurrent registration without dropping candidates or cwd entries", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "previous",
          workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
        }),
      );
      const cwds = Array.from({ length: 6 }, (_, index) =>
        join(fixture.directory, `workspace-${index}`),
      );
      for (const cwd of cwds) mkdirSync(cwd);
      const commands = [
        ["list", "--active"],
        ["list", "--all"],
        ...cwds.map((cwd) => ["workspace", "register", cwd]),
      ];
      const results = await Promise.all(
        commands.map(async (args) => {
          const child = Bun.spawn([process.execPath, "run", source, ...args], {
            env: fixture.env,
            stdout: "pipe",
            stderr: "pipe",
          });
          const [status, stderr] = await Promise.all([
            child.exited,
            new Response(child.stderr).text(),
          ]);
          return { status, stderr };
        }),
      );
      for (const result of results) assert.equal(result.status, 0, result.stderr);
      const snapshot = restoreDocument(fixture);
      assert.equal(snapshot.generation, "previous");
      assert.deepEqual(snapshot.workspaces.find(({ cwd }) => cwd === fixture.cwd)?.sessions, [id]);
      assert.deepEqual(
        snapshot.workspaces.map(({ cwd }) => cwd).sort(),
        [fixture.cwd, ...cwds].sort(),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("retains empty registrations and failed candidates across snapshot and close", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const temporaryId = randomUUID();
      const failedId = randomUUID();
      const emptyCwd = join(fixture.directory, "empty");
      const generation = "current-generation";
      fixture.piSession("normal", { id, file: join(fixture.directory, "normal.jsonl") });
      fixture.piSession("temporary", {
        id: temporaryId,
        file: join(fixture.directory, "temporary.jsonl"),
        temporary: true,
      });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", generation]);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${failedId}`, "1"]);
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation,
          workspaces: [
            { cwd: fixture.cwd, sessions: [id, temporaryId, failedId] },
            { cwd: emptyCwd, sessions: [] },
          ],
        }),
      );
      const snapshot = fixture.run(["snapshot", generation]);
      assert.equal(snapshot.status, 0, snapshot.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [
        { cwd: fixture.cwd, sessions: [failedId, id] },
        { cwd: emptyCwd, sessions: [] },
      ]);
      const closed = fixture.run(["close", id]);
      assert.equal(closed.status, 0, closed.stderr);
      const failedClosed = fixture.run(["close", failedId]);
      assert.equal(failedClosed.status, 0, failedClosed.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [
        { cwd: fixture.cwd, sessions: [] },
        { cwd: emptyCwd, sessions: [] },
      ]);
      const afterClose = fixture.run(["snapshot", generation]);
      assert.equal(afterClose.status, 0, afterClose.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces[0]?.sessions, []);
    } finally {
      await fixture.cleanup();
    }
  });

  it("collects every managed session and restore marker with a bounded number of tmux calls", async () => {
    const fixture = new SessionFixture();
    try {
      const ids = Array.from({ length: 48 }, () => randomUUID());
      const generation = "batch-generation";
      for (const [index, id] of ids.entries()) {
        fixture.piSession(`managed-${index}`, { id, file: join(fixture.directory, `${id}.jsonl`) });
        fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${id}`, "1"]);
      }
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", generation]);
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation,
          workspaces: [{ cwd: fixture.cwd, sessions: ids }],
        }),
      );
      const wrapper = join(fixture.directory, "bin/tmux");
      const log = join(fixture.directory, "commands.log");
      const before = readFileSync(wrapper, "utf8");
      writeFileSync(
        wrapper,
        before.replace("exec ", `printf '%s\\n' "$5" >> ${JSON.stringify(log)}\nexec `),
      );
      const result = fixture.run(["snapshot", generation]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: ids }]);
      const commands = readFileSync(log, "utf8").trim().split("\n");
      assert.equal(commands.filter((command) => command === "list-sessions").length, 1);
      assert.equal(commands.filter((command) => command === "-C").length, 2);
      assert.equal(commands.filter((command) => command === "show-environment").length, 0);
      assert.equal(commands.filter((command) => command === "display-message").length, 0);
      assert.equal(commands.filter((command) => command === "show-options").length, 2);
      assert.equal(commands.length, 5);
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves the snapshot when the batched tmux response is incomplete", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("managed", { id, file: join(fixture.directory, "managed.jsonl") });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "batch-generation"]);
      const wrapper = join(fixture.directory, "bin/tmux");
      const beforeWrapper = readFileSync(wrapper, "utf8");
      writeFileSync(
        wrapper,
        beforeWrapper.replace(
          "exec ",
          'if [ "$5" = -C ]; then printf "%s\\n" "%begin 1 1 0"; exit 1; fi\nexec ',
        ),
      );
      const before = readFileSync(restoreFile(fixture), "utf8");
      const result = fixture.run(["snapshot"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /invalid tmux control response/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const state of ["trailing-whitespace", "mismatched", "hidden"] as const) {
    it(`keeps the existing temporary-environment comparison (${state})`, async () => {
      const fixture = new SessionFixture();
      try {
        const id = randomUUID();
        fixture.piSession("managed", { id, file: join(fixture.directory, "managed.jsonl") });
        fixture.tmux([
          "set-environment",
          ...(state === "hidden" ? ["-h"] : []),
          "-t",
          "managed",
          "PI_TMUX_TEMPORARY",
          state === "trailing-whitespace" ? `${id}\n ` : state === "hidden" ? id : randomUUID(),
        ]);
        fixture.tmux(["set-option", "-g", "@pi-mux-generation", "batch-generation"]);
        const result = fixture.run(["snapshot"]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          {
            cwd: fixture.cwd,
            sessions: state === "trailing-whitespace" ? [] : [id],
          },
        ]);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("does not treat global environment values as session-local management or temporary state", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      fixture.piSession("managed", { id, file: join(fixture.directory, "managed.jsonl") });
      fixture.plainSession("unmanaged");
      fixture.tmux(["set-environment", "-gh", "PI_TMUX_SESSION_ID", randomUUID()]);
      fixture.tmux(["set-environment", "-g", "PI_TMUX_TEMPORARY", id]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "batch-generation"]);
      const result = fixture.run(["snapshot"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const cwdSuffix of ['space 日本😀\\quote"\tline\nend', "dollar$path\u0001"]) {
    it(`preserves the session cwd when tmux quotes or escapes it (${JSON.stringify(cwdSuffix)})`, async () => {
      const fixture = new SessionFixture();
      let pid = "";
      try {
        const id = randomUUID();
        const cwd = join(fixture.directory, cwdSuffix);
        mkdirSync(cwd);
        pid = fixture.tmux([
          "new-session",
          "-d",
          "-s",
          "escaped",
          "-c",
          cwd,
          "-P",
          "-F",
          "#{pane_pid}",
          "/bin/sleep",
          "300",
        ]);
        fixture.tmux(["set-environment", "-t", "escaped", "PI_TMUX_SESSION_ID", id]);
        fixture.tmux(["set-option", "-g", "@pi-mux-generation", "batch-generation"]);
        const result = fixture.run(["snapshot"]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [] },
          { cwd, sessions: [id] },
        ]);
      } finally {
        await fixture.cleanup();
        if (pid) await waitUntil(() => !fixtureProcessIsAlive(Number(pid)));
      }
    });
  }

  for (const invalidId of ["", "invalid\nid", "invalid\u0001id", "hidden-id"]) {
    it(`rejects invalid or hidden session-local IDs without changing the snapshot (${JSON.stringify(invalidId)})`, async () => {
      const fixture = new SessionFixture();
      try {
        fixture.plainSession("invalid");
        fixture.tmux([
          "set-environment",
          ...(invalidId === "hidden-id" ? ["-h"] : []),
          "-t",
          "invalid",
          "PI_TMUX_SESSION_ID",
          invalidId,
        ]);
        fixture.tmux(["set-option", "-g", "@pi-mux-generation", "batch-generation"]);
        const before = readFileSync(restoreFile(fixture), "utf8");
        const result = fixture.run(["snapshot"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /Invalid conversation ID/);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  for (const marker of [" 1 ", "", "invalid"]) {
    it(`preserves restore-marker validation when option values need decoding (${JSON.stringify(marker)})`, async () => {
      const fixture = new SessionFixture();
      try {
        const id = randomUUID();
        const generation = "batch-generation";
        fixture.plainSession("server");
        fixture.tmux(["set-option", "-g", "@pi-mux-generation", generation]);
        fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${id}`, marker]);
        const before = JSON.stringify({
          version: 1,
          generation,
          workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
        });
        writeFileSync(restoreFile(fixture), before);
        const result = fixture.run(["snapshot"]);
        if (marker === "invalid") {
          assert.equal(result.status, 1);
          assert.match(result.stderr, /Invalid in-memory restore state/);
          assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: marker.trim() ? [id] : [] },
          ]);
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("adopts a registration-only generation while rejecting stale snapshot hooks", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("server");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "current-generation"]);
      const previous = JSON.stringify({
        version: 1,
        generation: "",
        workspaces: [{ cwd: fixture.cwd, sessions: [] }],
      });
      writeFileSync(restoreFile(fixture), previous);
      const stale = fixture.run(["snapshot", "old-generation"]);
      assert.equal(stale.status, 0, stale.stderr);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), previous);
      const current = fixture.run(["snapshot", "current-generation"]);
      assert.equal(current.status, 0, current.stderr);
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "current-generation",
        workspaces: [{ cwd: fixture.cwd, sessions: [] }],
      });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "another-generation"]);
      const before = readFileSync(restoreFile(fixture), "utf8");
      const mismatched = fixture.run(["snapshot", "another-generation"]);
      assert.equal(mismatched.status, 0, mismatched.stderr);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps registrations and retry candidates after restore failure and removes only missing saved sessions", async () => {
    const fixture = new SessionFixture();
    try {
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      const missingId = randomUUID();
      const failedId = randomUUID();
      const failedCwd = join(fixture.directory, "missing-cwd");
      const emptyCwd = join(fixture.directory, "empty");
      conversationFile(fixture.agentDir, failedCwd, failedId);
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "previous-generation",
          workspaces: [
            { cwd: fixture.cwd, sessions: [missingId] },
            { cwd: failedCwd, sessions: [failedId] },
            { cwd: emptyCwd, sessions: [] },
          ],
        }),
      );
      const restored = fixture.run(["restore"]);
      assert.equal(restored.status, 2, restored.stderr);
      assert.match(restored.stderr, /saved conversation not found; removed/);
      assert.match(restored.stderr, new RegExp(failedId));
      const snapshot = restoreDocument(fixture);
      assert.notEqual(snapshot.generation, "previous-generation");
      assert.deepEqual(snapshot.workspaces, [
        { cwd: fixture.cwd, sessions: [] },
        { cwd: failedCwd, sessions: [failedId] },
        { cwd: emptyCwd, sessions: [] },
      ]);
      const after = fixture.run(["snapshot", snapshot.generation]);
      assert.equal(after.status, 0, after.stderr);
      assert.deepEqual(restoreDocument(fixture), snapshot);
    } finally {
      await fixture.cleanup();
    }
  });

  it("retains empty registrations on running promotion", async () => {
    const fixture = new CloseFixture("none");
    try {
      fixture.start();
      fixture.tmux(["set-environment", "-t", "target", "PI_TMUX_TEMPORARY", fixture.id]);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${fixture.otherId}`, "1"]);
      const emptyCwd = join(fixture.directory, "empty");
      const previous = JSON.parse(readFileSync(fixture.restore, "utf8"));
      previous.workspaces.push({ cwd: emptyCwd, sessions: [] });
      writeFileSync(fixture.restore, JSON.stringify(previous));
      const result = notify(fixture, ["running", "--title", "null"]);
      assert.equal(result.status, 0, result.stderr);
      const snapshot = JSON.parse(readFileSync(fixture.restore, "utf8"));
      assert.deepEqual(
        snapshot.workspaces.find(({ cwd }: { cwd: string }) => cwd === emptyCwd),
        { cwd: emptyCwd, sessions: [] },
      );
      assert.deepEqual(
        snapshot.workspaces[0].sessions.sort(),
        [fixture.id, fixture.otherId].sort(),
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("unregisters a live workspace without dropping another workspace or its retry candidate", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const otherCwd = join(fixture.directory, "other");
      fixture.piSession("target", { id, file: join(fixture.directory, "target.jsonl") });
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "current",
          workspaces: [
            { cwd: fixture.cwd, sessions: [id] },
            { cwd: otherCwd, sessions: ["retry-id"] },
          ],
        }),
      );
      const result = fixture.run(["workspace", "unregister", fixture.cwd]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_id}"]), "");
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "current",
        workspaces: [{ cwd: otherCwd, sessions: ["retry-id"] }],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("preserves registration through temporary open, normal promotion, and independent new sessions", async () => {
    const fixture = new SessionFixture();
    try {
      writeFileSync(
        join(fixture.directory, "bin/pi"),
        `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const fileIndex = process.argv.indexOf("--session");
const id = process.env.PI_TMUX_SESSION_ID;
const file = fileIndex >= 0 ? process.argv[fileIndex + 1] : join(process.env.PI_CODING_AGENT_DIR, "sessions", id + ".jsonl");
const metadata = { id, cwd: process.cwd(), file, pid: process.pid, startup: "ready" };
const result = spawnSync(${JSON.stringify(realTmux)}, ["-S", ${JSON.stringify(fixture.socket)}, "set-option", "-p", "-t", process.env.TMUX_PANE, "@pi-tmux-session", Buffer.from(JSON.stringify(metadata)).toString("base64")]);
if (result.status !== 0) process.exit(99);
await Bun.sleep(300000);
`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(fixture.directory, "bin/tmux"),
        `#!/bin/sh
if [ "$1" != -S ] || [ "$2" != ${JSON.stringify(fixture.socket)} ]; then exit 64; fi
if [ "$3" = attach-session ]; then exit 0; fi
exec ${JSON.stringify(realTmux)} "$@"
`,
        { mode: 0o700 },
      );
      const id = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, id);
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "old-generation",
          workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
        }),
      );
      const temporary = fixture.run(["open", "--temporary", id]);
      assert.equal(temporary.status, 0, temporary.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [] }]);
      const beforePid = fixture.tmux(["list-panes", "-a", "-F", "#{pane_pid}"]);
      const normal = fixture.run(["open", id]);
      assert.equal(normal.status, 0, normal.stderr);
      assert.equal(fixture.tmux(["list-panes", "-a", "-F", "#{pane_pid}"]), beforePid);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
      const firstNew = fixture.run(["new", "--detached"]);
      assert.equal(firstNew.status, 0, firstNew.stderr);
      const secondNew = fixture.run(["new", "--detached"]);
      assert.equal(secondNew.status, 0, secondNew.stderr);
      const firstId = /^Pi session (\S+)\n/.exec(firstNew.stdout)?.[1];
      const secondId = /^Pi session (\S+)\n/.exec(secondNew.stdout)?.[1];
      assert.ok(firstId && secondId);
      assert.notEqual(secondId, firstId);
      const list = fixture.run(["list", "--active", "--json"]);
      assert.equal(list.status, 0, list.stderr);
      const listed = JSON.parse(list.stdout);
      assert.equal(listed.length, 1);
      assert.equal(listed[0].sessions[0].id, id);
      assert.deepEqual(
        listed[0].empty.map((entry: { id: string }) => entry.id).sort(),
        [firstId, secondId].sort(),
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);
});

function prepareManagedPi(
  fixture: SessionFixture,
  publicationGates?: { metadata: string; state: string; id?: string } | { perSession: string },
): void {
  let beforeMetadata = "";
  let beforeState = "";
  if (publicationGates && "perSession" in publicationGates) {
    beforeMetadata = `while (!(await Bun.file(join(${JSON.stringify(publicationGates.perSession)}, id)).exists())) await Bun.sleep(10);`;
  } else if (publicationGates) {
    beforeMetadata = `const gated = ${publicationGates.id === undefined ? "true" : `id === ${JSON.stringify(publicationGates.id)}`};
while (gated && !(await Bun.file(${JSON.stringify(publicationGates.metadata)}).exists())) await Bun.sleep(10);`;
    beforeState = `while (gated && !(await Bun.file(${JSON.stringify(publicationGates.state)}).exists())) await Bun.sleep(10);`;
  }
  writeFileSync(
    join(fixture.directory, "bin/pi"),
    `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const id = process.env.PI_TMUX_SESSION_ID;
const sessionIndex = process.argv.indexOf("--session");
const file = sessionIndex >= 0
  ? process.argv[sessionIndex + 1]
  : join(process.env.PI_CODING_AGENT_DIR, "sessions", id + ".jsonl");
const pane = process.env.TMUX_PANE;
const metadata = {
  id,
  cwd: process.cwd(),
  file,
  pid: process.pid,
  startup: "ready",
  reloadReadiness: "drained",
  token: process.env.PI_TMUX_LAUNCH_TOKEN,
};
function tmux(args) {
  const result = spawnSync(${JSON.stringify(realTmux)}, ["-S", ${JSON.stringify(fixture.socket)}, ...args]);
  if (result.status !== 0) process.exit(99);
}
${beforeMetadata}
appendFileSync(${JSON.stringify(join(fixture.directory, "launches.jsonl"))}, JSON.stringify({id,cwd:process.cwd(),args:process.argv.slice(2),socket:process.env.PI_TMUX_SOCKET}) + "\\n");
tmux(["set-option", "-p", "-t", pane, "@pi-tmux-session", Buffer.from(JSON.stringify(metadata)).toString("base64")]);
${beforeState}
tmux(["set-option", "-p", "-t", pane, "@pi_session_state", JSON.stringify({version:1,sessionId:id,state:"waiting-user"})]);
await Bun.sleep(300000);
`,
    { mode: 0o700 },
  );
}

function restartState(fixture: SessionFixture, target: string, id: string, state: string): void {
  fixture.tmux([
    "set-option",
    "-p",
    "-t",
    target,
    "@pi_session_state",
    JSON.stringify({ version: 1, sessionId: id, state }),
  ]);
}

function startRestart(fixture: SessionFixture, args: string[] = []) {
  return startLifecycleCommand(fixture, ["restart", ...args]);
}

function startLifecycleCommand(fixture: SessionFixture, args: string[], preload?: string) {
  const options = preload ? ["--preload", preload] : [];
  return Bun.spawn([process.execPath, "run", ...options, source, ...args], {
    cwd: fixture.cwd,
    env: fixture.env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function finishRestart(child: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  assert.equal(status, 0, stderr);
}

function lifecycleStderr(child: ReturnType<typeof startLifecycleCommand>) {
  let output = "";
  const drained = child.stderr.pipeThrough(new TextDecoderStream()).pipeTo(
    new WritableStream<string>({
      write(chunk) {
        output += chunk;
      },
    }),
  );
  return {
    async waitFor(line: string) {
      const hasLine = () => ("\n" + output).includes(`\n${line}\n`);
      await waitUntil(() => hasLine() || child.exitCode !== null);
      assert.ok(hasLine(), `Missing stderr line: ${line}\n${output}`);
    },
    async finish(exitCode = 0) {
      await drained;
      assert.equal(await child.exited, exitCode, output);
      const lines = output.split("\n");
      assert.equal(lines.pop(), "", "stderr must end at a line boundary");
      return lines;
    },
  };
}

function addManagedSession(fixture: SessionFixture, name: string, state: string): string {
  const id = randomUUID();
  const file = conversationFile(fixture.agentDir, fixture.cwd, id);
  fixture.piSession(name, { id, file, reloadReadiness: "drained" });
  fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
  restartState(fixture, name, id, state);
  return id;
}

function addUnmanagedSession(fixture: SessionFixture, name: string, state: string): string {
  const id = randomUUID();
  const file = conversationFile(fixture.agentDir, fixture.cwd, id);
  fixture.unmanagedPiSession(name, { id, file, reloadReadiness: "drained" });
  assert.equal(fixture.tmux(["show-environment", "-t", name]).includes("PI_TMUX_"), false);
  fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
  restartState(fixture, name, id, state);
  return id;
}

function installPiServers(
  fixture: SessionFixture,
  { exitCode = 0, stderr = "" }: { exitCode?: number; stderr?: string } = {},
): string {
  const log = join(fixture.directory, "pi-servers-calls.log");
  const piServers = join(fixture.directory, "home/.agents/cli/pi-servers");
  mkdirSync(dirname(piServers), { recursive: true });
  writeFileSync(
    piServers,
    [
      "#!/bin/sh",
      `tmux -S ${JSON.stringify(fixture.socket)} display-message -p "#{pid}" >/dev/null 2>&1`,
      `printf '%s exit=%s\\n' "$*" "$?" >> ${JSON.stringify(log)}`,
      ...(stderr ? [`printf '%s\\n' ${JSON.stringify(stderr)} >&2`] : []),
      `exit ${exitCode}`,
      "",
    ].join("\n"),
    { mode: 0o700 },
  );
  return log;
}

function dedicatedServerIsStopped(fixture: SessionFixture): boolean {
  const server = spawnSync(
    realTmux!,
    ["-N", "-S", fixture.socket, "display-message", "-p", "#{pid}"],
    { env: fixture.env, encoding: "utf8", timeout: 10_000 },
  );
  return server.status === 1;
}

function startReload(fixture: SessionFixture, args: string[] = [], preload?: string) {
  const options = preload ? ["--preload", preload] : [];
  return Bun.spawn([process.execPath, "run", ...options, source, "reload", ...args], {
    cwd: fixture.cwd,
    env: fixture.env,
    stdout: "pipe",
    stderr: "pipe",
  });
}

function fixtureProcessIsAlive(pid: number): boolean {
  try {
    const processStat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = processStat[processStat.lastIndexOf(") ") + 2];
    return state !== "Z" && state !== "X";
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ESRCH") return false;
    throw error;
  }
}

function terminateFixtureProcess(pid: number): void {
  if (pid <= 0) return;
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function finishReload(child: Bun.Subprocess<"ignore", "pipe", "pipe">) {
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

describe("inspect", () => {
  it("requires exactly one complete conversation ID", () => {
    assert.deepEqual(parseOperation(["inspect", "exact.id"]), { kind: "inspect", id: "exact.id" });
    for (const args of [[], ["--json", "exact.id"], ["exact.id", "extra"], ["../exact.id"]])
      assert.throws(() => parseOperation(["inspect", ...args]), /usage:/);
  });

  it("reports absence and resolves normal before archived saves without changing state", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      const id = "stopped-conversation";
      const archived = archiveConversation(conversationFile(fixture.agentDir, fixture.cwd, id));
      const normal = conversationFile(fixture.agentDir, fixture.cwd, id);
      const snapshot = JSON.stringify({
        version: 1,
        generation: "stable",
        workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
      });
      writeFileSync(restoreFile(fixture), snapshot);
      const registry = join(fixture.agentDir, "pi-tmux/session-dirs");

      for (const [target, file] of [
        [id, normal],
        ["stopped", null],
      ] as const) {
        const result = fixture.run(["inspect", target]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.deepEqual(JSON.parse(result.stdout), { state: "absent", file });
      }
      rmSync(normal);
      const archivedResult = fixture.run(["inspect", id]);
      assert.equal(archivedResult.status, 0, archivedResult.stderr);
      assert.deepEqual(JSON.parse(archivedResult.stdout), { state: "absent", file: archived });
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), snapshot);
      assert.deepEqual(readdirSync(registry), []);
      assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_name}"]), "plain");
      assert.deepEqual(fixture.clients(), []);
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports absence on an initialized server with no sessions", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.tmux(["start-server"]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      const result = fixture.run(["inspect", "missing"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { state: "absent", file: null });
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports published, managed starting, and restoring conversations as present", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("dispatcher-pi");
      fixture.tmux(["set-environment", "-t", "dispatcher-pi", "TICKET_DISPATCH_ROLE", "pi"]);
      fixture.piWindow("dispatcher-pi", {
        id: "published",
        file: join(fixture.cwd, "published.jsonl"),
      });
      fixture.tmux(["kill-pane", "-t", "dispatcher-pi:0"]);
      const launchToken = randomUUID();
      const pid = Number(
        fixture.tmux([
          "new-session",
          "-d",
          "-s",
          "starting",
          "-c",
          fixture.cwd,
          "-P",
          "-F",
          "#{pane_pid}",
          "-e",
          "PI_TMUX_SESSION_ID=initializing",
          "-e",
          `PI_TMUX_LAUNCH_TOKEN=${launchToken}`,
          "/bin/sleep",
          "300",
        ]),
      );
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        "starting",
        "@pi-mux-launch",
        JSON.stringify({ id: "initializing", pid, token: launchToken }),
      ]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      fixture.tmux(["set-option", "-g", "@pi-mux-restoring-restoring", "1"]);

      for (const id of ["published", "initializing", "restoring"]) {
        const result = fixture.run(["inspect", id]);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { state: "present" });
      }
      assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-restoring-restoring"]), "1");
    } finally {
      await fixture.cleanup();
    }
  });

  it("cannot infer absence from an unpublished dispatcher pi or orphaned launch record", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("unpublished");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      fixture.tmux(["set-environment", "-t", "unpublished", "TICKET_DISPATCH_ROLE", "pi"]);
      const dispatcher = fixture.run(["inspect", "unknown-id"]);
      assert.equal(dispatcher.status, 1);
      assert.equal(dispatcher.stdout, "");
      assert.match(dispatcher.stderr, /Cannot identify the starting pi/);

      fixture.tmux(["set-environment", "-u", "-t", "unpublished", "TICKET_DISPATCH_ROLE"]);
      fixture.tmux(["set-option", "-p", "-t", "unpublished", "@pi-mux-launch", "orphan"]);
      const orphan = fixture.run(["inspect", "unknown-id"]);
      assert.equal(orphan.status, 1);
      assert.equal(orphan.stdout, "");
      assert.match(orphan.stderr, /Cannot identify the starting pi/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses duplicate saved and running matches", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      const id = "duplicate";
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      conversationFile(fixture.agentDir, fixture.directory, id);
      const saved = fixture.run(["inspect", id]);
      assert.equal(saved.status, 1);
      assert.equal(saved.stdout, "");
      assert.match(saved.stderr, /Ambiguous session ID/);

      fixture.piWindow("plain", { id, file });
      fixture.piWindow("plain", { id, file });
      const running = fixture.run(["inspect", id]);
      assert.equal(running.status, 1);
      assert.equal(running.stdout, "");
      assert.match(running.stderr, /Multiple pi processes/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("fails without waiting during a concurrent pi-mux management operation", async () => {
    const fixture = new SessionFixture();
    const lock = createServer();
    try {
      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      await holdSharedLock(fixture, lock);
      const result = fixture.run(["inspect", "missing"]);
      assert.equal(result.status, 75);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /holds the lock/);
    } finally {
      lock.close();
      await fixture.cleanup();
    }
  });

  it("cannot infer absence when an inventory query fails", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      fixture.beforeCliTmux(`if [ "$6" = list-panes ]; then
  printf '%s\\n' 'no current target' >&2
  exit 1
fi`);
      const result = fixture.run(["inspect", "missing"]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Cannot confirm an empty tmux pane inventory/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects observations if the server generation changes during inspection", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before"]);
      fixture.beforeCliTmux(`if [ "$6" = list-panes ]; then
  ${JSON.stringify(realTmux)} -S "$2" set-option -g @pi-mux-generation after
fi`);
      const result = fixture.run(["inspect", "missing"]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Dedicated server changed during inspect/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not create missing state or start an unavailable server", async () => {
    const fixture = new SessionFixture();
    try {
      const unavailable = fixture.run(["inspect", "missing"]);
      assert.equal(unavailable.status, 1);
      assert.equal(unavailable.stdout, "");
      assert.match(unavailable.stderr, /dedicated tmux server is not running/);
      assert.equal(existsSync(fixture.socket), false);
      const state = join(fixture.agentDir, "pi-tmux");
      rmSync(state, { recursive: true });
      const missingState = fixture.run(["inspect", "missing"]);
      assert.equal(missingState.status, 1);
      assert.equal(missingState.stdout, "");
      assert.match(missingState.stderr, /Cannot inspect session missing/);
      assert.equal(existsSync(state), false);
      assert.equal(existsSync(fixture.socket), false);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("inspect --paths", () => {
  function runInspectPaths(environment: Record<string, string>, ...args: string[]) {
    return spawnSync(process.execPath, ["run", source, "inspect", "--paths", ...args], {
      env: environment,
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  it("takes no arguments", () => {
    assert.deepEqual(parseOperation(["inspect", "--paths"]), { kind: "inspect-paths" });
    for (const args of [["extra"], ["--paths"], [""]])
      assert.throws(() => parseOperation(["inspect", "--paths", ...args]), /usage:/);
  });

  it("prints the resolved socket and tmux configuration without touching state or dependencies", () => {
    mkdirSync(temporaryRoot, { recursive: true });
    const root = mkdtempSync(join(temporaryRoot, "paths-"));
    const env = {
      PATH: join(root, "bin"),
      HOME: join(root, "home"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
    };
    try {
      for (const directory of [env.PATH, env.XDG_RUNTIME_DIR, env.PI_CODING_AGENT_DIR])
        mkdirSync(directory, { recursive: true, mode: 0o700 });
      const tmuxConfig = join(env.HOME, ".config", "tmux", "pi.conf");
      const defaultSocket = join(env.XDG_RUNTIME_DIR, "pi-tmux", "server.sock");
      const overriddenSocket = join(root, "custom", "server.sock");

      const byDefault = runInspectPaths(env);
      assert.equal(byDefault.status, 0, byDefault.stderr);
      assert.equal(byDefault.stderr, "");
      assert.equal(
        byDefault.stdout,
        JSON.stringify({ socket: defaultSocket, config: tmuxConfig }) + "\n",
      );

      const overridden = runInspectPaths({ ...env, PI_TMUX_SOCKET: overriddenSocket });
      assert.equal(overridden.status, 0, overridden.stderr);
      assert.equal(
        overridden.stdout,
        JSON.stringify({ socket: overriddenSocket, config: tmuxConfig }) + "\n",
      );

      const relative = runInspectPaths({ ...env, PI_TMUX_SOCKET: "relative/server.sock" });
      assert.equal(relative.status, 1);
      assert.equal(relative.stdout, "");
      assert.equal(relative.stderr, "pi-mux: PI_TMUX_SOCKET must be absolute\n");

      const extra = runInspectPaths(env, "extra");
      assert.equal(extra.status, 1);
      assert.equal(extra.stdout, "");
      assert.match(extra.stderr, /usage: pi-mux/);

      assert.deepEqual(readdirSync(env.XDG_RUNTIME_DIR), []);
      assert.deepEqual(readdirSync(env.PI_CODING_AGENT_DIR), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("inspect --dispatch-target", () => {
  it("takes no arguments", () => {
    assert.deepEqual(parseOperation(["inspect", "--dispatch-target"]), {
      kind: "inspect-dispatch-target",
    });
    assert.throws(() => parseOperation(["inspect", "--dispatch-target", "extra"]), /usage:/);
  });

  it.skipIf(process.platform !== "linux")(
    "keeps a Linux socket identity stable when a dangling link traverses a parent link",
    () => {
      mkdirSync(temporaryRoot, { recursive: true });
      const root = mkdtempSync(join(temporaryRoot, "dispatch-target-"));
      const entry = join(root, "entry");
      const physical = join(root, "physical");
      const socket = join(physical, "server.sock");
      const alias = join(entry, "server-link");
      try {
        mkdirSync(entry);
        mkdirSync(join(physical, "child"), { recursive: true });
        symlinkSync("../physical/child", join(entry, "parent-link"));
        symlinkSync("parent-link/../server.sock", alias);
        const env = {
          PATH: join(root, "empty-bin"),
          PI_TMUX_SOCKET: alias,
          PI_CODING_AGENT_DIR: join(root, "agent"),
        };
        function inspectDispatchTarget() {
          const result = spawnSync(process.execPath, [source, "inspect", "--dispatch-target"], {
            env,
            encoding: "utf8",
            timeout: 10_000,
          });
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stderr, "");
          return JSON.parse(result.stdout);
        }
        const target = {
          socket: alias,
          lockRoot: null,
          lockKey: createHash("sha256").update(socket).digest("hex"),
        };
        assert.equal(canonicalSocketPath(alias), socket);
        assert.deepEqual(inspectDispatchTarget(), target);
        assert.equal(existsSync(socket), false);
        assert.equal(existsSync(env.PI_CODING_AGENT_DIR), false);
        writeFileSync(socket, "");
        assert.deepEqual(inspectDispatchTarget(), target);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("PI_TMUX_SOCKET", () => {
  function launches(fixture: SessionFixture): { id: string; socket: string | undefined }[] {
    return readFileSync(join(fixture.directory, "launches.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  it("passes the dedicated socket to a new pi pane", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const result = fixture.run(["new", "--detached"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        launches(fixture).map(({ socket }) => socket),
        [fixture.socket],
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("passes the dedicated socket to a dispatcher session", async () => {
    const fixture = new SessionFixture();
    try {
      const command = Buffer.from(JSON.stringify(["/bin/sleep", "300"])).toString("base64");
      const created = fixture.run([
        "inspect",
        "--create-dispatch-worker",
        fixture.socket,
        "",
        "ticket_dispatch_all",
        "",
        randomUUID(),
        "settings",
        "0",
        fixture.cwd,
        command,
      ]);
      assert.equal(created.status, 0, created.stderr);
      assert.equal(
        fixture.tmux(["show-environment", "-t", "ticket_dispatch_all", "PI_TMUX_SOCKET"]),
        `PI_TMUX_SOCKET=${fixture.socket}`,
      );
      const stopped = fixture.run(["inspect", "--stop-dispatch-worker", fixture.socket]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.deepEqual(JSON.parse(stopped.stdout), { stopped: ["ticket_dispatch_all"] });
      assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_name}"]), "");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});

describe("inspect --dispatch-inventory", () => {
  function inventory(fixture: SessionFixture, env: Record<string, string> = {}) {
    return fixture.run(["inspect", "--dispatch-inventory", fixture.socket], env);
  }

  it("returns an empty inventory without starting a stopped server", async () => {
    const fixture = new SessionFixture();
    try {
      const result = inventory(fixture);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { generation: "", sessions: [] });
      assert.equal(existsSync(fixture.socket), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("omits hidden ticket metadata only when its hidden status can be confirmed", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("ticket");
      fixture.tmux(["set-environment", "-h", "-t", "ticket", "TICKET_DISPATCH_ROLE", "pi"]);
      fixture.tmux(["set-environment", "-t", "ticket", "TICKET_DISPATCH_PROJECT", "example"]);
      fixture.tmux(["set-environment", "-t", "ticket", "TICKET_DISPATCH_ID", "20260920-120418"]);
      fixture.beforeCliTmux(`if [ "$6" = show-environment ] && [ "$7" = -h ]; then
  case "$HIDDEN_FAULT" in
    malformed) echo "OTHER=private-marker"; exit 0 ;;
    truncated) printf 'TICKET_DISPATCH_ROLE=private-marker'; exit 0 ;;
    failed) echo "private-marker" >&2; exit 1 ;;
  esac
fi`);
      const result = inventory(fixture);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        generation: fixture.tmux(["display-message", "-p", "#{pid}:#{start_time}"]),
        sessions: [],
      });
      for (const fault of ["malformed", "truncated", "failed"]) {
        const failed = inventory(fixture, { HIDDEN_FAULT: fault });
        assert.equal(failed.status, 1, failed.stderr);
        assert.equal(failed.stdout, "");
        assert.match(failed.stderr, /Cannot audit TICKET_DISPATCH_ROLE/);
        assert.doesNotMatch(failed.stderr, /private-marker/);
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects an empty ticket field instead of silently dropping a running ticket", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("ticket");
      const metadata = {
        TICKET_DISPATCH_PROJECT: "example",
        TICKET_DISPATCH_ID: "20260920-120418",
      };
      fixture.tmux(["set-environment", "-t", "ticket", "TICKET_DISPATCH_ROLE", "pi"]);
      for (const [key, value] of Object.entries(metadata))
        fixture.tmux(["set-environment", "-t", "ticket", key, value]);
      for (const [key, value] of Object.entries(metadata)) {
        fixture.tmux(["set-environment", "-t", "ticket", key, ""]);
        const result = inventory(fixture);
        assert.equal(result.status, 1, key);
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.includes(key), result.stderr);
        fixture.tmux(["set-environment", "-t", "ticket", key, value]);
      }
      fixture.tmux(["set-environment", "-u", "-t", "ticket", "TICKET_DISPATCH_PROJECT"]);
      const missing = inventory(fixture);
      assert.equal(missing.status, 0, missing.stderr);
      assert.deepEqual(JSON.parse(missing.stdout).sessions, []);
      fixture.tmux(["set-environment", "-t", "ticket", "TICKET_DISPATCH_ID", ""]);
      const empty = inventory(fixture);
      assert.equal(empty.status, 1, empty.stderr);
      assert.equal(empty.stdout, "");
      assert.match(empty.stderr, /Cannot audit empty TICKET_DISPATCH_ID/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not treat a socket name containing absence text as proof of absence", async () => {
    const fixture = new SessionFixture();
    try {
      const socket = join(fixture.directory, "no server running on test.sock");
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          `[ "$2" != ${JSON.stringify(fixture.socket)} ]`,
          `{ [ "$2" != ${JSON.stringify(fixture.socket)} ] && [ "$2" != ${JSON.stringify(socket)} ]; }`,
        ),
      );
      const args = ["inspect", "--dispatch-inventory", socket];
      const environment = { PI_TMUX_SOCKET: socket };
      const absent = fixture.run(args, environment);
      assert.equal(absent.status, 0, absent.stderr);
      assert.deepEqual(JSON.parse(absent.stdout), { generation: "", sessions: [] });
      fixture.beforeCliTmux(`if [ "$6" = display-message ]; then
  echo "error connecting to $2 (Permission denied)" >&2; exit 1
fi`);
      const denied = fixture.run(args, environment);
      assert.equal(denied.status, 1);
      assert.equal(denied.stdout, "");
      assert.match(denied.stderr, /Permission denied/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects unreadable ticket fields even when the owning session is live", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("unmanaged");
      fixture.plainSession("ticket");
      const fields = {
        TICKET_DISPATCH_ROLE: "pi",
        TICKET_DISPATCH_PROJECT: "example",
        TICKET_DISPATCH_ID: "20260920-120418",
      };
      for (const [key, value] of Object.entries(fields))
        fixture.tmux(["set-environment", "-t", "ticket", key, value]);
      const id = fixture.tmux(["display-message", "-p", "-t", "ticket", "#{session_id}"]);
      fixture.beforeCliTmux(`if [ "$6" = show-environment ] && [ "$8" = '${id}' ] && [ "$9" = "$FAIL_KEY" ]; then
  echo "cannot read $9" >&2; exit 1
fi`);
      for (const key of Object.keys(fields)) {
        const failed = inventory(fixture, { FAIL_KEY: key });
        assert.equal(failed.status, 1, failed.stderr);
        assert.equal(failed.stdout, "");
        assert.ok(failed.stderr.includes(key), failed.stderr);
      }
      const result = inventory(fixture);
      assert.equal(result.status, 0, result.stderr);
      const listed = JSON.parse(result.stdout);
      const { instanceId } = listed.sessions[0];
      assert.equal(typeof instanceId, "string");
      assert.ok(instanceId.length > 0);
      assert.deepEqual(listed, {
        generation: fixture.tmux(["display-message", "-p", "#{pid}:#{start_time}"]),
        sessions: [
          {
            name: "ticket",
            instanceId,
            project: fields.TICKET_DISPATCH_PROJECT,
            ticketId: fields.TICKET_DISPATCH_ID,
            created: Number(
              fixture.tmux(["display-message", "-p", "-t", id, "#{session_created}"]),
            ),
          },
        ],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects an inventory across a management generation change on the same tmux server", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("ticket");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before"]);
      fixture.beforeCliTmux(`if [ "$6" = list-sessions ]; then
  ${JSON.stringify(realTmux)} -S "$2" set-option -g @pi-mux-generation after
fi`);
      const result = inventory(fixture);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /server changed during dispatch inventory/i);
    } finally {
      await fixture.cleanup();
    }
  });

  it("omits a vanished session only when its absence can be confirmed on the same server", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("unmanaged");
      const generation = fixture.tmux(["display-message", "-p", "#{pid}:#{start_time}"]);
      const marker = join(fixture.directory, "queried");
      fixture.beforeCliTmux(`if [ "$6" = show-environment ] && [ "$8" = "$VANISH_ID" ]; then
  ${JSON.stringify(realTmux)} -S "$2" kill-session -t "$8" || exit 1
  touch ${JSON.stringify(marker)}
fi
if [ -f ${JSON.stringify(marker)} ]; then
  case "$FAULT:$6" in
    list:list-sessions) echo "no server running on $2" >&2; exit 1 ;;
    replaced:display-message) echo "1:1"; exit 0 ;;
    identity:display-message) echo "identity unavailable" >&2; exit 1 ;;
  esac
fi`);
      for (const fault of ["", "list", "replaced", "identity"]) {
        rmSync(marker, { force: true });
        fixture.plainSession("vanishing");
        const id = fixture.tmux(["display-message", "-p", "-t", "vanishing", "#{session_id}"]);
        const result = inventory(fixture, { VANISH_ID: id, FAULT: fault });
        if (!fault) {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(result.stdout), { generation, sessions: [] });
        } else {
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.notEqual(result.stderr, "");
        }
      }
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("inspect --create-dispatch-worker", () => {
  it.skipIf(process.platform !== "linux")(
    "waits for the lifecycle lock held by another operation before creating the session",
    async () => {
      const fixture = new SessionFixture();
      const lock = createServer();
      let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
      try {
        await holdSharedLock(fixture, lock);
        const command = Buffer.from(JSON.stringify(["/bin/sleep", "300"])).toString("base64");
        child = Bun.spawn(
          [
            process.execPath,
            "run",
            source,
            "inspect",
            "--create-dispatch-worker",
            fixture.socket,
            "",
            "ticket_dispatch_all",
            "",
            randomUUID(),
            "settings",
            "0",
            fixture.cwd,
            command,
          ],
          {
            cwd: fixture.cwd,
            env: fixture.env,
            stdin: "ignore",
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const deadline = Date.now() + 10_000;
        while (!(await socketLockIsHeld(fixture))) {
          assert.equal(child.exitCode, null, "must wait while another operation holds the lock");
          assert.ok(Date.now() < deadline, "child must reach the lifecycle lock");
          await Bun.sleep(10);
        }
        await new Promise<void>((resolve) => lock.close(() => resolve()));
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        assert.equal(exitCode, 0, stderr);
        assert.equal(stdout, "");
        assert.equal(
          fixture.tmux(["display-message", "-p", "-t", "ticket_dispatch_all", "#{session_name}"]),
          "ticket_dispatch_all",
        );
      } finally {
        if (child && child.exitCode === null) {
          child.kill();
          await Promise.race([child.exited, Bun.sleep(2_000)]);
        }
        if (lock.listening) await new Promise<void>((resolve) => lock.close(() => resolve()));
        await fixture.cleanup();
      }
    },
    20_000,
  );
});

describe("inspect --dispatch-ticket", () => {
  const ownerId = "ticket-owner";
  const project = "調査;";
  const ticketId = "20260920-120418.follow-up";
  const scopedName = "handle_20260920-120418_follow-up";
  const name = `handle_${Buffer.from(project, "utf8").toString("hex")}_20260920-120418_follow-up`;

  function dispatchArgs(socket: string, cwd: string, prompt = "Investigate this ticket") {
    return ["inspect", "--dispatch-ticket", ownerId, socket, project, ticketId, name, cwd, prompt];
  }

  function initialize(fixture: SessionFixture, firstSession = "plain"): void {
    fixture.plainSession(firstSession);
    fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
  }

  it("accepts only the fixed shape and validates each input", () => {
    const args = dispatchArgs("/socket", "/workspace");
    assert.deepEqual(parseOperation(args), {
      kind: "inspect-dispatch-ticket",
      ownerId,
      socket: "/socket",
      project,
      ticketId,
      sessionName: name,
      cwd: "/workspace",
      prompt: "Investigate this ticket",
    });
    const scopedArgs = args.with(6, scopedName);
    assert.equal(parseOperation(scopedArgs).kind, "inspect-dispatch-ticket");
    assert.throws(() => parseOperation(args.slice(0, -1)), /Invalid argument count/);
    assert.throws(() => parseOperation([...args, "extra"]), /Invalid argument count/);
    for (const [index, value, error] of [
      [2, "--flag", /Invalid ticket owner ID/],
      [2, "owner\n", /Invalid ticket owner ID/],
      [3, "", /Invalid ticket dispatch socket/],
      [4, "a/b", /Invalid ticket project/],
      [4, "a\\b", /Invalid ticket project/],
      [4, "..", /Invalid ticket project/],
      [5, "20260920-120418/x", /Invalid ticket ID/],
      [5, "20260920-120418\n", /Invalid ticket ID/],
      [5, "20260920-120418-" + "a".repeat(237), /Invalid ticket ID/],
      [6, "not-a-handle", /Invalid ticket tmux session name/],
      [7, "./workspace", /absolute path/],
      [8, "", /Invalid ticket dispatch prompt/],
      [8, "prompt\0", /Invalid ticket dispatch prompt/],
    ] as const) {
      assert.throws(() => parseOperation(args.with(index, value)), error);
    }
  });

  it("accepts the open ticket launch shape without weakening owner or ticket validation", () => {
    const [, , , ...sharedArgs] = dispatchArgs("/socket", "/workspace");
    const args = ["inspect", "--dispatch-open-ticket", ...sharedArgs];
    assert.deepEqual(parseOperation(args), {
      kind: "inspect-dispatch-ticket",
      socket: "/socket",
      project,
      ticketId,
      sessionName: name,
      cwd: "/workspace",
      prompt: "Investigate this ticket",
    });
    assert.throws(() => parseOperation([...args, ownerId]), /Invalid argument count/);
    assert.throws(() => parseOperation(args.with(4, "invalid")), /Invalid ticket ID/);
  });

  it("holds the lifecycle lock through tmux start and registers the normalized history cwd", async () => {
    const fixture = new SessionFixture();
    const gate = join(fixture.directory, "continue-start");
    let launch: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    try {
      initialize(fixture);
      const actualCwd = join(fixture.directory, "workspace #{pid};");
      const linkedCwd = join(fixture.directory, "workspace-link");
      mkdirSync(actualCwd);
      symlinkSync(actualCwd, linkedCwd);
      const alternateAgent = join(fixture.directory, "other-agent");
      mkdirSync(join(alternateAgent, "pi-tmux"), { recursive: true, mode: 0o700 });
      const alternateRuntime = join(fixture.directory, "alias");
      const aliasSocket = join(alternateRuntime, "pi-tmux/server.sock");
      mkdirSync(dirname(aliasSocket), { recursive: true, mode: 0o700 });
      symlinkSync(fixture.socket, aliasSocket);
      const wrapper = join(fixture.directory, "bin/tmux");
      const guardedTmux = readFileSync(wrapper, "utf8");
      writeFileSync(
        wrapper,
        guardedTmux.replace(
          `[ "$2" != ${JSON.stringify(fixture.socket)} ]`,
          `{ [ "$2" != ${JSON.stringify(fixture.socket)} ] && [ "$2" != ${JSON.stringify(aliasSocket)} ]; }`,
        ),
      );
      const alternateEnvironments = [
        { PI_CODING_AGENT_DIR: alternateAgent, XDG_RUNTIME_DIR: fixture.env.XDG_RUNTIME_DIR! },
        { PI_CODING_AGENT_DIR: alternateAgent, XDG_RUNTIME_DIR: alternateRuntime },
      ];
      for (const environment of alternateEnvironments) {
        const audit = fixture.run(["inspect", ownerId], environment);
        assert.equal(audit.status, 0, audit.stderr);
        assert.deepEqual(JSON.parse(audit.stdout), { state: "absent", file: null });
      }

      const history = conversationFile(fixture.agentDir, actualCwd, "inspection-saved");
      const hidden = fixture.run(["list", "--all", "--json"]);
      assert.equal(hidden.status, 0, hidden.stderr);
      assert.equal(hidden.stdout, "[]\n");

      fixture.tmux(["set-environment", "-g", "HOME", "/stale-home"]);
      fixture.tmux(["set-environment", "-g", "PATH", "/stale-path"]);
      const staleKeys = ["PI_TMUX_SESSION_ID", "PI_TMUX_FIRST_INPUT", "PI_SESSION_ID"];
      fixture.env.PI_TMUX_SESSION_ID = "stale-parent";
      for (const key of staleKeys.slice(1)) fixture.tmux(["set-environment", "-g", key, "stale"]);

      const reached = join(fixture.directory, "start-reached");
      fixture.beforeCliTmux(`if [ "$6" = if-shell ]; then
  touch ${JSON.stringify(reached)}
  while [ ! -f ${JSON.stringify(gate)} ]; do sleep 0.02; done
fi`);
      const captured = join(fixture.directory, "start.json");
      const runner = join(fixture.directory, "fake-pi.ts");
      writeFileSync(
        join(fixture.directory, "bin/pi"),
        `#!/bin/sh
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(runner)} -- "$@"
`,
        { mode: 0o700 },
      );
      writeFileSync(
        runner,
        `import { renameSync, writeFileSync } from "node:fs";
const keys = ${JSON.stringify(["HOME", "PATH", "PI_CODING_AGENT_DIR", "PI_TMUX_SOCKET", ...staleKeys])};
const captured = ${JSON.stringify(captured)};
writeFileSync(captured + ".tmp", JSON.stringify({
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  env: Object.fromEntries(keys.map((key) => [key, process.env[key] ?? null])),
}));
renameSync(captured + ".tmp", captured);
await Bun.sleep(300000);
`,
      );
      const prompt = "--literal 'quote' $(printf sentinel);\nsecond line;";

      launch = Bun.spawn(
        [process.execPath, "run", source, ...dispatchArgs(fixture.socket, linkedCwd, prompt)],
        {
          cwd: fixture.cwd,
          env: fixture.env,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      await waitUntil(() => existsSync(reached));
      for (const environment of [{}, ...alternateEnvironments]) {
        const blocked = fixture.run(["inspect", ownerId], environment);
        assert.equal(blocked.status, 75);
        assert.equal(blocked.stdout, "");
        assert.match(blocked.stderr, /holds the lock/, blocked.stderr);
      }
      assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_name}"]), "plain");
      assert.ok(restoreDocument(fixture).workspaces.some(({ cwd }) => cwd === actualCwd));

      writeFileSync(gate, "");
      const stdout = await new Response(launch.stdout).text();
      const stderr = await new Response(launch.stderr).text();
      assert.equal(await launch.exited, 0, stderr);
      assert.equal(stderr, "");
      const session = fixture.tmux(["display-message", "-p", "-t", name, "#{session_id}"]);
      assert.match(session, /^\$\d+$/);
      const inventory = fixture.run(["inspect", "--dispatch-inventory", fixture.socket]);
      assert.equal(inventory.status, 0, inventory.stderr);
      const { sessions } = JSON.parse(inventory.stdout);
      const { instanceId } = sessions.find((row: { name: string }) => row.name === name);
      assert.equal(typeof instanceId, "string");
      assert.ok(instanceId.length > 0);
      assert.deepEqual(JSON.parse(stdout), { state: "launched", instanceId });
      await waitUntil(() => existsSync(captured));
      assert.deepEqual(JSON.parse(readFileSync(captured, "utf8")), {
        cwd: actualCwd,
        argv: ["--", prompt],
        env: {
          HOME: fixture.env.HOME,
          PATH: fixture.env.PATH,
          PI_CODING_AGENT_DIR: fixture.agentDir,
          PI_TMUX_SOCKET: fixture.socket,
          PI_TMUX_SESSION_ID: null,
          PI_TMUX_FIRST_INPUT: null,
          PI_SESSION_ID: null,
        },
      });
      for (const [key, value] of Object.entries({
        PI_TMUX_SOCKET: fixture.socket,
        TICKET_DISPATCH_ROLE: "pi",
        TICKET_DISPATCH_PROJECT: project,
        TICKET_DISPATCH_ID: ticketId,
      })) {
        assert.equal(fixture.tmux(["show-environment", "-t", session, key]), `${key}=${value}`);
      }
      const listed = fixture.run(["list", "--all", "--json"]);
      assert.equal(listed.status, 0, listed.stderr);
      const [{ file }] = JSON.parse(listed.stdout);
      assert.equal(file, history);
    } finally {
      writeFileSync(gate, "");
      if (launch) await launch.exited;
      await fixture.cleanup();
    }
  });

  it("does not register or launch for a present or restoring owner", async () => {
    const fixture = new SessionFixture();
    try {
      initialize(fixture);
      fixture.piSession("live-owner", { id: ownerId, file: join(fixture.cwd, "owner.jsonl") });
      const before = readFileSync(restoreFile(fixture), "utf8");
      const args = dispatchArgs(fixture.socket, fixture.directory);
      for (const source of ["live", "restoring"]) {
        if (source === "restoring") {
          fixture.tmux(["kill-session", "-t", "live-owner"]);
          fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${ownerId}`, "1"]);
        }
        const result = fixture.run(args);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '{"state":"present"}\n');
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
        assert.equal(
          fixture.tmux(["list-sessions", "-F", "#{session_name}"]).includes(name),
          false,
        );
      }
    } finally {
      await fixture.cleanup();
    }
  });

  it("fails closed on invalid input or unverifiable server state", async () => {
    const fixture = new SessionFixture();
    try {
      initialize(fixture);
      const before = readFileSync(restoreFile(fixture), "utf8");
      const result = fixture.run(dispatchArgs(fixture.socket + "-other", fixture.directory));
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /socket does not match/);
      const missing = fixture.run(dispatchArgs(fixture.socket, join(fixture.directory, "missing")));
      assert.equal(missing.status, 1);
      assert.equal(missing.stdout, "");
      assert.match(missing.stderr, /ENOENT/);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${ownerId}`, "invalid"]);
      const args = dispatchArgs(fixture.socket, fixture.directory);
      const restore = fixture.run(args);
      assert.equal(restore.status, 1);
      assert.equal(restore.stdout, "");
      assert.match(restore.stderr, /Invalid in-memory restore state/);
      fixture.tmux(["set-option", "-gu", `@pi-mux-restoring-${ownerId}`]);
      fixture.beforeCliTmux(`if [ "$6" = list-panes ]; then
  ${JSON.stringify(realTmux)} -S "$2" set-option -g @pi-mux-generation changed
fi`);
      const generation = fixture.run(args);
      assert.equal(generation.status, 1);
      assert.equal(generation.stdout, "");
      assert.match(generation.stderr, /Dedicated server changed/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
      assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_name}"]), "plain");
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not confirm a ticket launch if server identity changes after session creation", async () => {
    const fixture = new SessionFixture();
    try {
      initialize(fixture);
      prepareManagedPi(fixture);
      fixture.beforeCliTmux(`if [ "$6" = if-shell ]; then
  ${JSON.stringify(realTmux)} "$@" || exit $?
  exec ${JSON.stringify(realTmux)} -S "$2" set-option -g @pi-mux-generation changed
fi`);
      const result = fixture.run(openArgs(fixture));
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Dedicated server changed during ticket dispatch launch/);
      assert.equal(fixture.tmux(["has-session", "-t", `=${name}`]), "");
    } finally {
      await fixture.cleanup();
    }
  });

  function openArgs(fixture: SessionFixture) {
    return [
      "inspect",
      "--dispatch-open-ticket",
      ...dispatchArgs(fixture.socket, fixture.cwd).slice(3),
    ];
  }

  function workerArgs(fixture: SessionFixture, server = "") {
    return [
      "inspect",
      "--create-dispatch-worker",
      fixture.socket,
      server,
      "ticket_dispatch_all",
      "",
      randomUUID(),
      "settings",
      "1",
      fixture.cwd,
      Buffer.from(JSON.stringify(["/bin/sleep", "300"])).toString("base64"),
    ];
  }

  for (const operation of ["open", "locked", "worker"] as const) {
    it(`only creates a ${operation} session on the audited PID and generation`, async () => {
      const fixture = new SessionFixture();
      try {
        initialize(fixture);
        prepareManagedPi(fixture);
        const identity = fixture.tmux(["display-message", "-p", "#{pid}:#{start_time}"]);
        const args =
          operation === "worker"
            ? workerArgs(fixture, identity)
            : operation === "open"
              ? openArgs(fixture)
              : dispatchArgs(fixture.socket, fixture.cwd);
        const serverPid = Number(identity.split(":")[0]);
        fixture.beforeCliTmux(`if [ "$6:$8" = 'display-message:#{pid}' ]; then
  case "$AUDIT_FIELD" in
    pid) printf '%s\\n' ${serverPid + 1} stable; exit 0 ;;
    generation) printf '%s\\n' ${serverPid} earlier; exit 0 ;;
  esac
fi`);
        for (const field of ["pid", "generation"]) {
          const result = fixture.run(args, { AUDIT_FIELD: field });
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /Dedicated server changed/);
          assert.equal(fixture.tmux(["list-sessions", "-F", "#{session_name}"]), "plain");
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("retries incomplete initialization before allowing dispatch", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const conf = join(fixture.env.HOME!, ".config/tmux/pi.conf");
      const original = readFileSync(conf);
      fixture.plainSession("plain");
      writeFileSync(conf, "unknown-test-command\n");
      const invalid = fixture.run(openArgs(fixture));
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /tmux source-file failed/);
      assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), "");
      writeFileSync(conf, original);
      fixture.beforeCliTmux(`if [ "$6:$FAIL_HOOK" = 'if-shell:1' ]; then
  case "$9" in *'"@pi-mux-snapshot"'*) echo 'cannot configure snapshot' >&2; exit 1 ;; esac
fi`);
      const failed = fixture.run(openArgs(fixture), { FAIL_HOOK: "1" });
      assert.equal(failed.status, 1);
      assert.match(failed.stderr, /cannot configure snapshot/);
      assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), "");
      const locked = fixture.run(dispatchArgs(fixture.socket, fixture.cwd));
      assert.equal(locked.status, 1);
      assert.match(locked.stderr, /not been initialized/);
      const retried = fixture.run(workerArgs(fixture));
      assert.equal(retried.status, 0, retried.stderr);
      assert.match(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), /\S/);
      assert.match(fixture.tmux(["show-options", "-gqv", "@pi-mux-snapshot"]), /snapshot/);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not record initialization on a server other than the one sourced", async () => {
    const fixture = new SessionFixture();
    const replacement = join(fixture.directory, "replacement.sock");
    function replacementTmux(args: string[]) {
      return spawnSync(realTmux!, ["-S", replacement, "-f", "/dev/null", ...args], {
        encoding: "utf8",
        timeout: 10_000,
      });
    }
    try {
      fixture.plainSession("plain");
      const started = replacementTmux(["new-session", "-d", "-s", "plain", "sleep 300"]);
      assert.equal(started.status, 0, started.stderr);
      fixture.beforeCliTmux(`if [ "$6" = if-shell ]; then
  case "$9" in
    *'"@pi-mux-snapshot"'*) shift 2; exec ${JSON.stringify(realTmux)} -S ${JSON.stringify(replacement)} "$@" ;;
  esac
fi`);
      const result = fixture.run(openArgs(fixture));
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Dedicated server changed during initialization/);
      const generation = replacementTmux(["show-options", "-gqv", "@pi-mux-generation"]);
      assert.equal(generation.status, 0, generation.stderr);
      assert.equal(generation.stdout, "");
    } finally {
      replacementTmux(["kill-server"]);
      await fixture.cleanup();
    }
  });

  it("runs both configured snapshot hooks with an overridden socket even without a writable log", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.env.PI_TMUX_SOCKET = fixture.socket;
      fixture.env.XDG_RUNTIME_DIR = join(fixture.directory, "unused-runtime");
      const conf = join(fixture.env.HOME!, ".config/tmux/pi.conf");
      writeFileSync(conf, readFileSync(new URL("../../../../tmux/pi.conf", import.meta.url)));
      const originalSocket = join(fixture.directory, "original.sock");
      symlinkSync(originalSocket, fixture.socket);
      const server = spawnSync(realTmux!, ["-S", originalSocket, "-f", conf, "start-server"], {
        env: fixture.env,
        encoding: "utf8",
        timeout: 10_000,
      });
      assert.equal(server.status, 0, server.stderr);
      prepareManagedPi(fixture);
      const started = fixture.run(workerArgs(fixture));
      assert.equal(started.status, 0, started.stderr);
      const generation = fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]);
      await waitUntil(() => restoreDocument(fixture).generation === generation);
      const log = join(dirname(fixture.socket), "snapshot.log");
      assert.ok(statSync(log).isFile());
      const id = randomUUID();
      fixture.tmux([
        "new-session",
        "-d",
        "-s",
        "observed",
        "-c",
        fixture.cwd,
        "-e",
        `PI_TMUX_SESSION_ID=${id}`,
        "sleep 300",
      ]);
      const observed = () =>
        restoreDocument(fixture).workspaces.some(({ sessions }) => sessions.includes(id));
      await waitUntil(observed);
      renameSync(log, log + ".saved");
      mkdirSync(log);
      fixture.tmux(["kill-session", "-t", "observed"]);
      await waitUntil(() => !observed());
      assert.equal(existsSync(fixture.env.XDG_RUNTIME_DIR), false);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const first of ["open", "worker"] as const) {
    it(`initializes a stopped server for ${first} without restoring saved sessions`, async () => {
      const fixture = new SessionFixture();
      try {
        const saved = randomUUID();
        conversationFile(fixture.agentDir, fixture.cwd, saved);
        const previous = {
          version: 1,
          generation: "old",
          workspaces: [{ cwd: fixture.cwd, sessions: [saved] }],
        };
        writeFileSync(restoreFile(fixture), JSON.stringify(previous));
        appendFileSync(
          join(fixture.env.HOME!, ".config/tmux/pi.conf"),
          "set -g @loaded-config yes\n",
        );
        writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexec sleep 300\n", {
          mode: 0o700,
        });
        const locked = dispatchArgs(fixture.socket, fixture.cwd);
        const unavailable = fixture.run(locked);
        assert.equal(unavailable.status, 1);
        assert.equal(unavailable.stdout, "");
        const worker = "ticket_dispatch_all";
        const result = fixture.run(first === "open" ? openArgs(fixture) : workerArgs(fixture));
        assert.equal(result.status, 0, result.stderr);
        assert.equal(fixture.tmux(["show-options", "-gqv", "@loaded-config"]), "yes");
        assert.match(
          fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]),
          /^[a-f\d-]{36}$/,
        );
        assert.match(fixture.tmux(["show-options", "-gqv", "@pi-mux-snapshot"]), /snapshot/);
        assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-restored"]), "");
        assert.deepEqual(restoreDocument(fixture), previous);
        assert.equal(
          fixture.tmux(["list-sessions", "-F", "#{session_name}"]),
          first === "open" ? name : worker,
        );
        if (first === "worker") assert.equal(result.stdout, "");
        const launched = first === "worker" ? fixture.run(locked) : result;
        assert.equal(launched.status, 0, launched.stderr);
        const inventory = fixture.run(["inspect", "--dispatch-inventory", fixture.socket]);
        assert.equal(inventory.status, 0, inventory.stderr);
        const { sessions } = JSON.parse(inventory.stdout);
        assert.equal(sessions.length, 1);
        const { instanceId } = sessions[0];
        assert.equal(typeof instanceId, "string");
        assert.ok(instanceId.length > 0);
        assert.deepEqual(JSON.parse(launched.stdout), { state: "launched", instanceId });
        const present = fixture.run(openArgs(fixture));
        assert.equal(present.status, 0, present.stderr);
        assert.equal(present.stdout, '{"state":"present"}\n');
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("does not reuse an instance ID after same-name replacement or tmux server recreation", async () => {
    const fixture = new SessionFixture();
    try {
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexec sleep 300\n", {
        mode: 0o700,
      });
      function readInventory() {
        const inventory = fixture.run(["inspect", "--dispatch-inventory", fixture.socket]);
        assert.equal(inventory.status, 0, inventory.stderr);
        return JSON.parse(inventory.stdout);
      }

      function launchAndList() {
        const launch = fixture.run(openArgs(fixture));
        assert.equal(launch.status, 0, launch.stderr);
        const { generation, sessions } = readInventory();
        assert.equal(sessions.length, 1);
        const [session] = sessions;
        assert.equal(session.name, name);
        const { instanceId } = session;
        assert.equal(typeof instanceId, "string");
        assert.ok(instanceId.length > 0);
        assert.deepEqual(JSON.parse(launch.stdout), { state: "launched", instanceId });
        const tmuxSessionId = fixture.tmux(["display-message", "-p", "-t", name, "#{session_id}"]);
        return { generation, instanceId, tmuxSessionId };
      }

      const original = launchAndList();
      fixture.tmux(["kill-session", "-t", `=${name}`]);
      const replacement = launchAndList();
      assert.equal(replacement.generation, original.generation);
      assert.notEqual(replacement.instanceId, original.instanceId);

      fixture.tmux(["kill-server"]);
      await waitUntil(() => readInventory().generation === "");
      const restarted = launchAndList();
      assert.equal(restarted.tmuxSessionId, original.tmuxSessionId);
      assert.notEqual(restarted.generation, original.generation);
      assert.notEqual(restarted.instanceId, original.instanceId);
      assert.notEqual(restarted.instanceId, replacement.instanceId);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps a listed ticket instance ID when initializing its running tmux server", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession(name);
      const metadata = {
        TICKET_DISPATCH_ROLE: "pi",
        TICKET_DISPATCH_PROJECT: project,
        TICKET_DISPATCH_ID: ticketId,
      };
      for (const [key, value] of Object.entries(metadata))
        fixture.tmux(["set-environment", "-t", name, key, value]);
      assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), "");
      const inventory = ["inspect", "--dispatch-inventory", fixture.socket];
      const before = fixture.run(inventory);
      assert.equal(before.status, 0, before.stderr);
      const listed = JSON.parse(before.stdout);
      assert.equal(listed.sessions.length, 1);
      assert.equal(listed.sessions[0].name, name);
      assert.ok(listed.sessions[0].instanceId);

      const initialized = fixture.run(workerArgs(fixture, listed.generation));
      assert.equal(initialized.status, 0, initialized.stderr);
      assert.match(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), /^[a-f\d-]{36}$/);
      const after = fixture.run(inventory);
      assert.equal(after.status, 0, after.stderr);
      assert.deepEqual(JSON.parse(after.stdout), listed);
    } finally {
      await fixture.cleanup();
    }
  });

  it("opens on an uninitialized server without replacing a session with a longer name", async () => {
    const fixture = new SessionFixture();
    try {
      const existing = `${name}-other`;
      fixture.plainSession(existing);
      const identity = () =>
        fixture.tmux(["display-message", "-p", "-t", existing, "#{pid}:#{pane_pid}"]);
      const original = identity();
      const refused = fixture.run(dispatchArgs(fixture.socket, fixture.cwd));
      assert.equal(refused.status, 1);
      assert.match(refused.stderr, /not been initialized/);
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexec sleep 300\n", {
        mode: 0o700,
      });
      const launched = fixture.run(openArgs(fixture));
      assert.equal(launched.status, 0, launched.stderr);
      assert.equal(JSON.parse(launched.stdout).state, "launched");
      assert.equal(identity(), original);
    } finally {
      await fixture.cleanup();
    }
  });

  it("distinguishes an unverifiable ticket inventory and unrelated create failures from a collision", async () => {
    const fixture = new SessionFixture();
    try {
      initialize(fixture);
      prepareManagedPi(fixture);
      fixture.beforeCliTmux(`if [ "$6" = show-environment ]; then echo 'inventory unavailable' >&2; exit 1; fi
if [ "$6" = if-shell ]; then echo 'duplicate session: unrelated-name' >&2; exit 1; fi`);
      const audit = fixture.run(openArgs(fixture));
      assert.equal(audit.status, 1);
      assert.equal(audit.stdout, "");
      assert.match(audit.stderr, /inventory unavailable/);
      const failed = fixture.run(dispatchArgs(fixture.socket, fixture.cwd));
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /duplicate session: unrelated-name/);
    } finally {
      await fixture.cleanup();
    }
  });

  for (const locked of [false, true]) {
    for (const race of [false, true]) {
      it(`preserves the unmanaged session on a ${race ? "racing" : "pre-existing"} ${locked ? "locked" : "open"} name collision`, async () => {
        const fixture = new SessionFixture();
        try {
          initialize(fixture);
          prepareManagedPi(fixture);
          const recorded = join(fixture.directory, "occupant");
          const occupant = () =>
            fixture.tmux(["display-message", "-p", "-t", name, "#{session_id}:#{pane_pid}"]);
          if (race) {
            fixture.beforeCliTmux(`if [ "$6" = if-shell ]; then
  ${JSON.stringify(realTmux)} -S "$2" new-session -d -P -F '#{session_id}:#{pane_pid}' -s ${name} sleep 300 > ${JSON.stringify(recorded)} || exit 1
fi`);
          } else {
            fixture.plainSession(name);
            writeFileSync(recorded, occupant());
          }
          const result = fixture.run(
            locked ? dispatchArgs(fixture.socket, fixture.cwd) : openArgs(fixture),
          );
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stdout, '{"state":"collision"}\n');
          assert.equal(occupant(), readFileSync(recorded, "utf8").trim());
          assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
        } finally {
          await fixture.cleanup();
        }
      });
    }
  }
});

describe("open detached with an expected file", () => {
  it("requires the exact detached shape and an absolute JSONL path", () => {
    assert.deepEqual(parseOperation(["open", "--detached", "--expect-file", "/old.jsonl", "id"]), {
      kind: "open-exact",
      id: "id",
      file: "/old.jsonl",
    });
    for (const args of [
      ["--expect-file", "/old.jsonl", "id"],
      ["--detached", "--temporary", "--expect-file", "/old.jsonl", "id"],
      ["--detached", "--expect-file", "old.jsonl", "id"],
      ["--detached", "--expect-file", "/old.json", "id"],
    ])
      assert.throws(() => parseOperation(["open", ...args]), /usage:/);
  });

  it("reopens the expected default or custom archive file despite a same-ID custom save", async () => {
    for (const archived of [false, true]) {
      const fixture = new SessionFixture();
      try {
        const id = "same-id";
        const normal = conversationFile(fixture.agentDir, fixture.cwd, id);
        const customRoot = join(fixture.directory, "custom saves");
        fixture.env.PI_CODING_AGENT_SESSION_DIR = customRoot;
        mkdirSync(customRoot);
        const custom = join(customRoot, "custom.jsonl");
        writeFileSync(custom, readFileSync(normal));
        const expected = archived ? archiveConversation(custom) : normal;
        if (archived) writeFileSync(custom, readFileSync(normal));
        prepareManagedPi(fixture);
        fixture.plainSession("plain");
        fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
        fixture.tmux(["set-option", "-g", "@pi-mux-restored", "stable"]);
        const command = ["open", "--detached", "--expect-file", expected, id];

        const opened = fixture.run(command);
        assert.equal(opened.status, 0, opened.stderr);
        const reused = fixture.run(command);
        assert.equal(reused.status, 0, reused.stderr);
        assert.equal(reused.stdout, opened.stdout);
        assert.deepEqual(fixture.clients(), []);
        const different = fixture.run(["open", "--detached", "--expect-file", custom, id]);
        assert.equal(different.status, 1, different.stderr);
        assert.match(different.stderr, /does not match the expected file and cwd/);
        assert.equal(different.stdout, "");
        const launchLog = join(fixture.directory, "launches.jsonl");
        await waitUntil(
          () => existsSync(launchLog) && readFileSync(launchLog, "utf8").endsWith("\n"),
        );
        const launches = readFileSync(launchLog, "utf8").trim().split("\n");
        assert.equal(launches.length, 1);
        const launch = JSON.parse(launches[0]!);
        assert.deepEqual(launch.args.slice(0, 2), ["--session", expected]);
        assert.equal(launch.cwd, fixture.cwd);
      } finally {
        await fixture.cleanup();
      }
    }
  });

  it("rejects a stale server, unrelated paths, moved files, mismatched headers, and starting sessions without launching", async () => {
    const fixture = new SessionFixture();
    try {
      const id = "old-id";
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      const other = conversationFile(fixture.agentDir, fixture.cwd, "other-id");
      const outside = join(fixture.directory, "outside.jsonl");
      writeFileSync(outside, readFileSync(file));
      const link = join(dirname(file), "linked.jsonl");
      symlinkSync(outside, link);
      prepareManagedPi(fixture);
      const run = (path: string) => fixture.run(["open", "--detached", "--expect-file", path, id]);
      const noServer = run(file);
      assert.equal(noServer.status, 1, noServer.stderr);
      assert.match(noServer.stderr, /dedicated tmux server is not running/);
      assert.equal(existsSync(fixture.socket), false);

      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "stable"]);
      const stale = run(file);
      assert.equal(stale.status, 1, stale.stderr);
      assert.match(stale.stderr, /has not completed startup restore/);
      fixture.tmux(["set-option", "-g", "@pi-mux-restored", "stable"]);
      const archived = archiveConversation(file);
      const invalidCwd = join(dirname(archived), "invalid-cwd.jsonl");
      writeFileSync(invalidCwd, JSON.stringify({ type: "session", id, cwd: "relative" }) + "\n");
      for (const [path, error] of [
        [outside, /outside the supported session directories/],
        [file, /not a canonical regular file/],
        [link, /not a canonical regular file/],
        [other, /mismatched session header/],
        [invalidCwd, /mismatched session header/],
      ] as const) {
        const result = run(path);
        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, error);
        assert.equal(result.stdout, "");
      }
      const token = randomUUID();
      const pid = Number(
        fixture.tmux([
          "new-session",
          "-d",
          "-s",
          "initializing",
          "-c",
          fixture.cwd,
          "-P",
          "-F",
          "#{pane_pid}",
          "-e",
          `PI_TMUX_SESSION_ID=${id}`,
          "-e",
          `PI_TMUX_LAUNCH_TOKEN=${token}`,
          "/bin/sleep",
          "300",
        ]),
      );
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        "initializing",
        "@pi-mux-launch",
        JSON.stringify({ id, pid, token }),
      ]);
      const initializing = run(archived);
      assert.equal(initializing.status, 1, initializing.stderr);
      assert.equal(initializing.stdout, "");
      assert.match(initializing.stderr, /Cannot confirm the exact file of a starting session/);
      assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("open detached", () => {
  it("accepts both flag orders and rejects duplicate, trailing, or extra arguments", () => {
    assert.deepEqual(parseOperation(["open", "id"]), {
      kind: "open",
      id: "id",
      detached: false,
      temporary: false,
    });
    for (const flags of [
      ["--temporary", "--detached"],
      ["--detached", "--temporary"],
    ])
      assert.deepEqual(parseOperation(["open", ...flags, "id"]), {
        kind: "open",
        id: "id",
        detached: true,
        temporary: true,
      });
    for (const args of [
      ["--detached"],
      ["id", "--detached"],
      ["--detached", "--detached", "id"],
      ["--temporary", "--temporary", "id"],
      ["--detached", "id", "extra"],
    ])
      assert.throws(() => parseOperation(["open", ...args]), /usage:/);
  });

  it("reopens and reuses a saved pi without changing a connected client", async () => {
    const fixture = new SessionFixture();
    try {
      const id = "saved-session";
      const savedCwd = join(fixture.directory, "original-cwd");
      mkdirSync(savedCwd);
      const file = conversationFile(fixture.agentDir, savedCwd, id);
      prepareManagedPi(fixture);
      fixture.plainSession("plain");
      await fixture.attach("plain");
      const clients = fixture.clients();
      fixture.beforeCliTmux(`if [ "$3" = attach-session ]; then exit 93; fi`);

      const opened = fixture.run(["open", "--detached", "--temporary", id]);
      assert.equal(opened.status, 0, opened.stderr);
      assert.deepEqual(fixture.clients(), clients);
      const target = fixture
        .tmux(["list-sessions", "-F", "#{session_id} #{session_name}"])
        .split("\n")
        .find((line) => line.includes(" pi-"))
        ?.split(" ")[0];
      assert.ok(target);
      const pid = fixture.tmux(["display-message", "-p", "-t", target, "#{pane_pid}"]);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", target, "#{session_path}"]),
        savedCwd,
      );
      const metadata = fixture.tmux(["show-options", "-pqv", "-t", target, "@pi-tmux-session"]);
      assert.equal(JSON.parse(Buffer.from(metadata, "base64").toString("utf8")).file, file);
      assert.equal(
        opened.stdout,
        `Pi session ${id}\nAttach with: '${join(fixture.directory, "bin/tmux")}' '-S' '${fixture.socket}' 'attach-session' '-t' '${target}'\n`,
      );
      assert.equal(
        fixture.tmux(["show-environment", "-t", target, "PI_TMUX_TEMPORARY"]),
        `PI_TMUX_TEMPORARY=${id}`,
      );
      assert.ok(!restoreDocument(fixture).workspaces.some(({ sessions }) => sessions.includes(id)));

      const defaultOpen = fixture.run(["open", id]);
      assert.equal(defaultOpen.status, 93);
      assert.equal(defaultOpen.stdout, "");
      assert.deepEqual(
        restoreDocument(fixture).workspaces.find(({ cwd }) => cwd === savedCwd)?.sessions,
        [id],
      );
      const reopened = fixture.run(["open", "--temporary", "--detached", id]);
      assert.equal(reopened.status, 0, reopened.stderr);
      assert.equal(reopened.stdout, opened.stdout);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", target, "#{pane_pid}"]), pid);
      assert.deepEqual(
        restoreDocument(fixture).workspaces.find(({ cwd }) => cwd === savedCwd)?.sessions,
        [id],
      );
      assert.deepEqual(fixture.clients(), clients);
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not pass dispatch identity from the caller or tmux global environment to a reopened pi", async () => {
    const fixture = new SessionFixture();
    try {
      const id = "reopened";
      prepareManagedPi(fixture);
      conversationFile(fixture.agentDir, fixture.cwd, id);
      fixture.plainSession("plain");
      const dispatchKeys = [
        "TICKET_DISPATCH_ROLE",
        "TICKET_DISPATCH_PROJECT",
        "TICKET_DISPATCH_ID",
      ];
      for (const key of dispatchKeys) {
        fixture.env[key] = "from-caller";
        fixture.tmux(["set-environment", "-g", key, "from-server"]);
      }
      fixture.env.PI_MUX_TEST_ALLOWED = "caller-value";

      const result = fixture.run(["open", "--detached", id]);
      assert.equal(result.status, 0, result.stderr);
      const pid = fixture
        .tmux(["list-panes", "-a", "-F", "#{session_name} #{pane_pid}"])
        .split("\n")
        .find((line) => line.startsWith("pi-"))
        ?.split(" ")[1];
      assert.ok(pid);
      const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      for (const key of dispatchKeys) {
        assert.ok(!environment.some((entry) => entry.startsWith(`${key}=`)), key);
        assert.equal(fixture.tmux(["show-environment", "-g", key]), `${key}=from-server`);
      }
      assert.ok(environment.includes("PI_MUX_TEST_ALLOWED=caller-value"));
    } finally {
      await fixture.cleanup();
    }
  });

  it("does not print detached connection details when open fails", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const result = fixture.run(["open", "--detached", "missing"]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /Session not found/);
      assert.deepEqual(fixture.clients(), []);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("new initial request", () => {
  it("treats help flags as a help request instead of an initial request", () => {
    for (const args of [
      ["new", "--help"],
      ["new", "-h"],
      ["new", "--detached", "--help"],
      ["new", "--detached", "-h"],
      ["new", "--cwd", "/tmp/project", "--help"],
      ["new", "--cwd", "/tmp/project", "-h"],
    ])
      assert.deepEqual(parseOperation(args), { kind: "help" });
  });

  it("keeps plain and dash-prefixed initial requests", () => {
    assert.deepEqual(parseOperation(["new", "fix the failing test"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      request: "fix the failing test",
      cwd: undefined,
    });
    assert.deepEqual(parseOperation(["new", "--detached", "fix the failing test"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      request: "fix the failing test",
      cwd: undefined,
    });
    assert.deepEqual(parseOperation(["new", "--detached", "--detached"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      request: "--detached",
      cwd: undefined,
    });
    assert.deepEqual(parseOperation(["new", "--"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      request: "--",
      cwd: undefined,
    });
  });

  it("accepts a client pid before the initial request in any option order", () => {
    assert.deepEqual(parseOperation(["new", "--client-pid", "42"]), {
      kind: "new",
      detached: false,
      clientPid: 42,
      cwd: undefined,
    });
    assert.deepEqual(parseOperation(["new", "--client-pid", "42", "--detached", "fix it"]), {
      kind: "new",
      detached: true,
      clientPid: 42,
      request: "fix it",
      cwd: undefined,
    });
    assert.deepEqual(parseOperation(["new", "--detached", "--client-pid", "7"]), {
      kind: "new",
      detached: true,
      clientPid: 7,
      cwd: undefined,
    });
  });

  it("rejects malformed or repeated client pid options", () => {
    for (const args of [
      ["new", "--client-pid", "0"],
      ["new", "--client-pid", "-1"],
      ["new", "--client-pid", "1", "--client-pid", "2"],
      ["new", "--client-pid", "1", "extra", "extra"],
    ])
      assert.throws(() => parseOperation(args), /usage/);
    assert.deepEqual(parseOperation(["new", "--client-pid"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      request: "--client-pid",
      cwd: undefined,
    });
  });

  it("passes --max only together with an initial request", () => {
    assert.deepEqual(parseOperation(["new", "--detached", "--max", "fix the build"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      request: "fix the build",
      cwd: undefined,
      max: true,
    });
    assert.deepEqual(
      parseOperation(["new", "--max", "--cwd", "/tmp/project", "--detached", "fix it"]),
      {
        kind: "new",
        detached: true,
        clientPid: undefined,
        request: "fix it",
        cwd: "/tmp/project",
        max: true,
      },
    );
    for (const args of [
      ["new", "--max"],
      ["new", "--detached", "--max"],
    ])
      assert.throws(() => parseOperation(args), /--max requires an initial request/);
    assert.throws(() => parseOperation(["new", "--max", "--max", "fix it"]), /usage/);
    assert.deepEqual(parseOperation(["new", "--max", "--max"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      request: "--max",
      cwd: undefined,
      max: true,
    });
    assert.deepEqual(parseOperation(["new", "--max", "--help"]), { kind: "help" });
  });

  it("accepts an absolute cwd option before the initial request in any option order", () => {
    assert.deepEqual(parseOperation(["new", "--cwd", "/tmp/project"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      cwd: "/tmp/project",
    });
    assert.deepEqual(parseOperation(["new", "--cwd", "/tmp/project", "--detached", "fix it"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      request: "fix it",
      cwd: "/tmp/project",
    });
    assert.deepEqual(parseOperation(["new", "--detached", "--cwd", "/tmp/project"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      cwd: "/tmp/project",
    });
    assert.deepEqual(parseOperation(["new", "--client-pid", "42", "--cwd", "/tmp/project"]), {
      kind: "new",
      detached: false,
      clientPid: 42,
      cwd: "/tmp/project",
    });
    assert.deepEqual(parseOperation(["new", "--cwd", "/tmp/project", "--client-pid", "42"]), {
      kind: "new",
      detached: false,
      clientPid: 42,
      cwd: "/tmp/project",
    });
  });

  it("rejects relative or repeated cwd options and keeps a missing value as a request", () => {
    for (const args of [
      ["new", "--cwd", "relative/path"],
      ["new", "--cwd", "-h"],
      ["new", "--cwd", "/a", "--cwd", "/b"],
      ["new", "--cwd", "/a", "extra", "extra"],
    ])
      assert.throws(() => parseOperation(args), /usage/);
    assert.deepEqual(parseOperation(["new", "--cwd"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      request: "--cwd",
      cwd: undefined,
    });
  });
});

describe("new group membership", () => {
  it("accepts one complete group ID only with an initial request", () => {
    for (const groupId of ["0", "A.b_2-c"]) {
      assert.deepEqual(parseOperation(["new", "--group-id", groupId, "--detached", "request"]), {
        kind: "new",
        detached: true,
        clientPid: undefined,
        cwd: undefined,
        groupId,
        request: "request",
      });
      assert.throws(
        () => parseOperation(["new", "--group-id", groupId]),
        /requires an initial request/,
      );
    }
    for (const invalid of ["", "-x", "x.", "x/y", "a b", "x\0y"]) {
      assert.throws(() => parseOperation(["new", "--group-id", invalid, "request"]), /usage/);
    }
    assert.throws(
      () => parseOperation(["new", "--group-id", "a", "--group-id", "b", "request"]),
      /usage/,
    );
    assert.deepEqual(parseOperation(["new", "--group-id"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      cwd: undefined,
      request: "--group-id",
    });
  });

  it.skipIf(process.platform !== "linux" || !realTmux)(
    "passes only the requested group to Pi and keeps warm sessions independent",
    async () => {
      const fixture = new SessionFixture();
      try {
        prepareNewEmpty(fixture, true);
        fixture.env.PI_AGENT_GROUP_ID = "caller";
        fixture.plainSession("seed");
        fixture.tmux(["set-environment", "-g", "PI_AGENT_GROUP_ID", "global"]);
        async function start(...args: string[]) {
          const result = fixture.run(["new", "--detached", ...args]);
          assert.equal(result.status, 0, result.stderr);
          const id = /^Pi session (\S+)\n/.exec(result.stdout)?.[1];
          assert.ok(id);
          const capture = join(fixture.directory, id + ".launch");
          await waitUntil(() => existsSync(capture));
          return { id, ...JSON.parse(readFileSync(capture, "utf8")) };
        }
        const grouped = await start("--group-id", "A.b_2-c", "task");
        assert.equal(grouped.groupId, "A.b_2-c");
        assert.deepEqual(grouped.argv.slice(-4), ["--agent", "main", "--", "task"]);
        const warm = await start();
        assert.notEqual(warm.id, grouped.id);
        assert.equal(warm.groupId, undefined);
        assert.equal((await start()).id, warm.id);
        assert.equal((await start("independent task")).groupId, undefined);
        assert.equal(
          fixture.tmux(["show-environment", "-g", "PI_AGENT_GROUP_ID"]),
          "PI_AGENT_GROUP_ID=global",
        );
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );
});

function prepareNewEmpty(fixture: SessionFixture, publishWarm = false): void {
  writeFileSync(
    join(fixture.directory, "bin/pi"),
    `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const id = process.env.PI_TMUX_SESSION_ID;
const pane = process.env.TMUX_PANE;
const file = ${JSON.stringify(join(fixture.directory, "conversations"))} + "/" + id + ".jsonl";
const metadata = { id, cwd: process.cwd(), file, pid: process.pid, startup: "ready", token: process.env.PI_TMUX_LAUNCH_TOKEN, warm: ${publishWarm} && process.env.PI_TMUX_STARTUP_MODE === "warm" };
if (${publishWarm}) writeFileSync(${JSON.stringify(fixture.directory)} + "/" + id + ".launch", JSON.stringify({ groupId: process.env.PI_AGENT_GROUP_ID, argv: process.argv.slice(2) }));
function tmux(args) {
  const result = spawnSync(${JSON.stringify(realTmux)}, ["-S", ${JSON.stringify(fixture.socket)}, ...args]);
  if (result.status !== 0) process.exit(99);
}
tmux(["set-option", "-p", "-t", pane, "@pi-tmux-session", Buffer.from(JSON.stringify(metadata)).toString("base64")]);
await Bun.sleep(300000);
`,
    { mode: 0o700 },
  );
}

describe("new with a client switch", () => {
  it("secures a fresh empty pi and switches the client pid to it", async () => {
    const fixture = new SessionFixture();
    try {
      prepareNewEmpty(fixture);
      fixture.plainSession("plain");
      await fixture.attach("plain");
      const client = fixture.clients()[0]!;
      const result = fixture.run(["new", "--client-pid", String(client.pid)]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const switched = fixture.clients()[0]!;
      assert.equal(switched.pid, client.pid);
      assert.match(switched.session, /^pi-[0-9a-f]{64}$/);
      const pane = fixture.tmux(["display-message", "-p", "-t", switched.session, "#{pane_id}"]);
      const metadata = JSON.parse(
        Buffer.from(
          fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]),
          "base64",
        ).toString(),
      );
      assert.equal(metadata.cwd, fixture.cwd);
      assert.match(result.stdout, new RegExp(`^Pi session ${metadata.id}\\nAttach with: `));
      const second = fixture.run(["new", "--client-pid", String(client.pid)]);
      assert.equal(second.status, 0, second.stderr);
      const secondId = /^Pi session (\S+)\n/.exec(second.stdout)?.[1];
      assert.ok(secondId);
      assert.notEqual(secondId, metadata.id);
      const secondSession = `pi-${createHash("sha256").update(secondId).digest("hex")}`;
      assert.equal(fixture.clients()[0]!.session, secondSession);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("keeps the client display unchanged when the client pid matches no client", async () => {
    const fixture = new SessionFixture();
    try {
      prepareNewEmpty(fixture);
      fixture.plainSession("plain");
      await fixture.attach("plain");
      const before = fixture.clients()[0]!.session;
      const result = fixture.run(["new", "--client-pid", "999999999"]);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes("Cannot identify the tmux client"));
      assert.equal(fixture.clients()[0]!.session, before);
      const emptySessions = fixture
        .tmux(["list-sessions", "-F", "#{session_name}"])
        .split("\n")
        .filter((name) => /^pi-[0-9a-f]{64}$/.test(name));
      assert.equal(emptySessions.length, 1);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});

describe("new with a cwd option", () => {
  it("starts the empty pi in the requested cwd from a different working directory", async () => {
    const fixture = new SessionFixture();
    try {
      prepareNewEmpty(fixture);
      const from = join(fixture.directory, "from");
      const target = join(fixture.directory, "target");
      mkdirSync(from, { recursive: true, mode: 0o700 });
      mkdirSync(target, { recursive: true, mode: 0o700 });
      const result = spawnSync(
        process.execPath,
        ["run", source, "new", "--cwd", target, "--detached"],
        { cwd: from, env: fixture.env, encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const id = /^Pi session (\S+)\n/.exec(result.stdout)?.[1];
      assert.ok(id);
      const panes = fixture
        .tmux(["list-panes", "-F", "#{session_name}\t#{pane_current_path}"])
        .split("\n")
        .map((line) => line.split("\t"));
      const started = panes.filter(([, path]) => path === target);
      assert.equal(started.length, 1);
      const [sessionName] = started[0]!;
      assert.ok(sessionName);
      assert.match(sessionName, /^pi-[0-9a-f]{64}$/);
      const pane = fixture.tmux(["display-message", "-p", "-t", sessionName, "#{pane_id}"]);
      const metadata = JSON.parse(
        Buffer.from(
          fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]),
          "base64",
        ).toString(),
      );
      assert.equal(metadata.cwd, target);
      assert.equal(metadata.id, id);
      assert.equal(panes.filter(([, path]) => path === fixture.cwd).length, 0);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});

describe("send parsing", () => {
  it("parses the target and the joined text without a wait", () => {
    assert.deepEqual(parseOperation(["send", "abc123", "hello"]), {
      kind: "send",
      id: "abc123",
      waitSeconds: undefined,
      text: "hello",
    });
    assert.deepEqual(parseOperation(["send", "abc123", "two", "words"]), {
      kind: "send",
      id: "abc123",
      waitSeconds: undefined,
      text: "two words",
    });
  });

  it("parses a single leading --wait with positive integer seconds", () => {
    assert.deepEqual(parseOperation(["send", "--wait", "5", "abc123", "hello"]), {
      kind: "send",
      id: "abc123",
      waitSeconds: 5,
      text: "hello",
    });
    assert.deepEqual(parseOperation(["send", "abc123", "--wait", "not-a-flag"]), {
      kind: "send",
      id: "abc123",
      waitSeconds: undefined,
      text: "--wait not-a-flag",
    });
    for (const args of [["0"], ["-1"], ["1.5"], ["x"]])
      assert.throws(
        () => parseOperation(["send", "--wait", ...args, "abc123", "hello"]),
        /usage/,
        `args: ${JSON.stringify(args)}`,
      );
  });

  it("shows help for send -h and keeps option-like text otherwise", () => {
    assert.deepEqual(parseOperation(["send", "-h"]), { kind: "help" });
    assert.deepEqual(parseOperation(["send", "--help"]), { kind: "help" });
    assert.deepEqual(parseOperation(["send", "abc123", "-h"]), {
      kind: "send",
      id: "abc123",
      waitSeconds: undefined,
      text: "-h",
    });
  });

  it("rejects blank text, NUL, and oversized text", () => {
    for (const args of [[""], ["  "], ["a\0b"]])
      assert.throws(
        () => parseOperation(["send", "abc123", ...args]),
        /usage/,
        `args: ${JSON.stringify(args)}`,
      );
    assert.equal([..."x".repeat(2800)].length, 2800);
    assert.deepEqual(parseOperation(["send", "abc123", "x".repeat(2800)]), {
      kind: "send",
      id: "abc123",
      waitSeconds: undefined,
      text: "x".repeat(2800),
    });
    assert.throws(() => parseOperation(["send", "abc123", "x".repeat(2801)]), /limit is 2800/);
    assert.throws(() => parseOperation(["send", "abc123", "あ".repeat(2801)]), /limit is 2800/);
  });
});

describe("state argument parsing", () => {
  const validSource = {
    socket: "/run/user/1000/pi-tmux/server.sock",
    serverPid: 4242,
    pane: "%3",
    pid: 9999,
    token: "0f1e2d3c-4b5a-6978-8976-a5b4c3d2e1f0",
  };
  const parsedSource = {
    socket: validSource.socket,
    serverPid: 4242,
    pane: "%3",
    pid: 9999,
    token: validSource.token,
  };

  it("rejects invalid send-delay deadlines and unexpected arguments", () => {
    const args = ["state", "abc123", "--send-delay"];
    const source = JSON.stringify(validSource);
    for (const deadline of ["0", "-1", "1.5", "9007199254740992", '"1"', "{}", "NaN"])
      assert.throws(() => parseOperation([...args, deadline, "--source", source]), /state abc123/);
    assert.throws(() => parseOperation([...args, "null"]), /state abc123/);
    assert.throws(
      () => parseOperation([...args, "null", "--source", source, "--title", "null"]),
      /state abc123/,
    );
  });

  it("parses source and title in both option orders", () => {
    assert.deepEqual(
      parseOperation([
        "state",
        "abc123",
        "running",
        "--source",
        JSON.stringify(validSource),
        "--title",
        '"Fix the build"',
      ]),
      {
        kind: "state",
        id: "abc123",
        source: parsedSource,
        notification: { clear: false, state: "running", title: "Fix the build" },
      },
    );
    assert.deepEqual(
      parseOperation([
        "state",
        "abc123",
        "waiting-user",
        "--title",
        "null",
        "--source",
        JSON.stringify(validSource),
      ]),
      {
        kind: "state",
        id: "abc123",
        source: parsedSource,
        notification: { clear: false, state: "waiting-user", title: null },
      },
    );
    assert.deepEqual(
      parseOperation(["state", "abc123", "--clear", "--source", JSON.stringify(validSource)]),
      {
        kind: "state",
        id: "abc123",
        source: parsedSource,
        notification: { clear: true },
      },
    );
  });

  it("rejects a malformed settled message ID in a waiting-user notification", () => {
    for (const settledMessageId of [null, 42, "", "#{pane_id}"]) {
      assert.throws(
        () =>
          parseOperation([
            "state",
            "abc123",
            "waiting-user",
            "--title",
            "null",
            "--source",
            JSON.stringify({ ...validSource, settledMessageId }),
          ]),
        /Invalid settled message ID/,
      );
    }
  });

  it("documents state notifications with only source and title", () => {
    const result = spawnSync(process.execPath, ["run", source, "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.trimEnd().split("\n");
    assert.ok(lines.includes("  pi-mux state <session-id> <state> --source <JSON> --title <JSON>"));
    assert.ok(lines.includes("  pi-mux state <session-id> --clear --source <JSON>"));
    assert.doesNotMatch(result.stdout, /--last-settlement/);
  });

  it("accepts every documented state value and keeps literal titles", () => {
    const title = 'line1\n#{session_name} "quoted"';
    for (const state of ["running", "compacting", "waiting-approval", "waiting-user"]) {
      const operation = parseOperation([
        "state",
        "abc123",
        state,
        "--title",
        JSON.stringify(title),
        "--source",
        JSON.stringify(validSource),
      ]);
      assert.ok(operation.kind === "state");
      assert.deepEqual(operation.notification, { clear: false, state, title });
    }
  });

  it("rejects missing or malformed conversation IDs", () => {
    assert.throws(
      () => parseOperation(["state"]),
      /state <missing>: Invalid complete conversation ID/,
    );
    assert.throws(
      () => parseOperation(["state", "Invalid ID!"]),
      /state Invalid ID!: Invalid complete conversation ID/,
    );
  });

  it("rejects invalid state values", () => {
    assert.throws(() => parseOperation(["state", "abc123"]), /state abc123: Invalid state/);
    for (const state of ["paused", "Running", "--clearing"])
      assert.throws(
        () =>
          parseOperation([
            "state",
            "abc123",
            state,
            "--source",
            JSON.stringify(validSource),
            "--title",
            "null",
          ]),
        /state abc123: Invalid state/,
        `state: ${state}`,
      );
  });

  it("rejects missing, duplicate, and unexpected arguments", () => {
    const base = ["state", "abc123", "running"];
    for (const args of [
      [...base, "--title", "null"],
      [...base, "--source", JSON.stringify(validSource)],
      ["state", "abc123", "--clear", "--source", JSON.stringify(validSource), "--title", "null"],
    ])
      assert.throws(
        () => parseOperation(args),
        /State requires source and title; clear requires only source/,
        JSON.stringify(args),
      );
    const origin = JSON.stringify(validSource);
    for (const args of [
      [...base, "--source", origin, "--source", origin, "--title", "null"],
      [...base, "--source", origin, "--title", "null", "--title", "null"],
      [...base, "extra", "--source", origin, "--title", "null"],
      [...base, "--source", origin, "--title"],
      [...base, "--wait", "5", "--source", origin, "--title", "null"],
    ])
      assert.throws(
        () => parseOperation(args),
        /Missing, duplicate, or unexpected state argument/,
        JSON.stringify(args),
      );
  });

  it("rejects the removed --last-settlement option", () => {
    assert.throws(
      () =>
        parseOperation([
          "state",
          "abc123",
          "waiting-user",
          "--source",
          JSON.stringify(validSource),
          "--title",
          "null",
          "--last-settlement",
          JSON.stringify({ atMs: 1, aborted: false }),
        ]),
      /Missing, duplicate, or unexpected state argument/,
    );
  });

  it("rejects invalid JSON and malformed source objects", () => {
    for (const value of ["{broken", "null", "[]", '"source"'])
      assert.throws(
        () => parseOperation(["state", "abc123", "running", "--source", value, "--title", "null"]),
        /state abc123:/,
        `source: ${value}`,
      );
    for (const changed of [
      { socket: "relative/server.sock" },
      { serverPid: 0 },
      { serverPid: -1 },
      { serverPid: 1.5 },
      { serverPid: "4242" },
      { pane: "3" },
      { pane: "%abc" },
      { pid: 0 },
      { pid: "9999" },
      { token: "not-a-uuid" },
    ]) {
      assert.throws(
        () =>
          parseOperation([
            "state",
            "abc123",
            "running",
            "--source",
            JSON.stringify({ ...validSource, ...changed }),
            "--title",
            "null",
          ]),
        /state abc123: Invalid source/,
        JSON.stringify(changed),
      );
    }
  });

  it("rejects titles that are neither strings nor null", () => {
    assert.throws(
      () =>
        parseOperation([
          "state",
          "abc123",
          "running",
          "--source",
          JSON.stringify(validSource),
          "--title",
          "{broken",
        ]),
      /state abc123:/,
    );
    for (const title of ["42", "true", "[]", '{"nested":true}'])
      assert.throws(
        () =>
          parseOperation([
            "state",
            "abc123",
            "running",
            "--source",
            JSON.stringify(validSource),
            "--title",
            title,
          ]),
        /state abc123: Invalid title/,
        `title: ${title}`,
      );
  });
});

function changePanesAtStopGuard(fixture: SessionFixture, before: string, after: string): void {
  const marker = JSON.stringify(join(fixture.directory, "guard-injected"));
  fixture.beforeCliTmux(`if [ "$5" = source-file ] && [ ! -e ${marker} ]; then
    set -e
    touch ${marker}
    mux() { ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} "$@"; }
    ${before}
    ${JSON.stringify(realTmux)} "$@"
    ${after}
    exit 0
  fi`);
}

describe("stop", () => {
  it.skipIf(process.platform !== "linux")(
    "reports a newly published blocked pi in the stop guard inventory",
    async () => {
      const fixture = new SessionFixture();
      try {
        addManagedSession(fixture, "ready", "waiting-user");
        const id = addUnmanagedSession(fixture, "joining", "waiting-user");
        const metadata = fixture.tmux([
          "show-options",
          "-pqv",
          "-t",
          "joining",
          "@pi-tmux-session",
        ]);
        fixture.tmux(["set-option", "-pu", "-t", "joining", "@pi-tmux-session"]);
        fixture.plainSession("shell");
        fixture.tmux(["set-environment", "-g", "PI_TMUX_SESSION_ID", "global-only"]);
        changePanesAtStopGuard(
          fixture,
          `mux set-option -p -t joining @pi-tmux-session '${metadata}'
           mux set-option -p -t joining @pi-mux-pending-restart-blocker 1
           mux set-option -g @pi-mux-restart-veto 1`,
          "mux set-option -pu -t joining @pi-mux-pending-restart-blocker",
        );
        const result = fixture.run(["stop"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          result.stderr,
          `pi-mux: stop: waiting for waiting-user: 1/2 busy:\n  ${id} (blocked)\n`,
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "excludes a departed pi from the stop guard inventory",
    async () => {
      const fixture = new SessionFixture();
      try {
        const id = addManagedSession(fixture, "remaining", "waiting-user");
        addManagedSession(fixture, "leaving", "waiting-user");
        const state = (phase: string) =>
          JSON.stringify({ version: 1, sessionId: id, state: phase });
        changePanesAtStopGuard(
          fixture,
          `mux kill-session -t leaving
           mux set-option -p -t remaining @pi_session_state '${state("waiting-approval")}'
           mux set-option -g @pi-mux-restart-veto 1`,
          `mux set-option -p -t remaining @pi_session_state '${state("waiting-user")}'`,
        );
        const result = fixture.run(["stop"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          result.stderr,
          `pi-mux: stop: waiting for waiting-user: 1/1 busy:\n  ${id} (waiting-approval)\n`,
        );
      } finally {
        await fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform !== "linux")(
    "keeps the pi alive after a stop guard mismatch with an empty session veto",
    async () => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startLifecycleCommand> | undefined;
      try {
        const id = addManagedSession(fixture, "target", "waiting-user");
        const pid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
        fixture.tmux(["set-option", "-t", "target", "@pi-mux-restart-veto", ""]);
        function publish(state: string) {
          const value = JSON.stringify({ version: 1, sessionId: id, state });
          return `mux set-option -p -t target @pi_session_state '${value}'`;
        }
        changePanesAtStopGuard(fixture, publish("compacting"), publish("running"));
        child = startLifecycleCommand(fixture, ["stop"]);
        const stderr = lifecycleStderr(child);
        await stderr.waitFor(
          `pi-mux: stop: waiting for waiting-user: 1/1 busy:\n  ${id} (compacting)`,
        );
        assert.ok(existsSync(`/proc/${pid}`));
        restartState(fixture, "target", id, "waiting-user");
        await stderr.finish();
      } finally {
        child?.kill();
        if (child) await child.exited;
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it("accepts only the optional force argument", () => {
    assert.deepEqual(parseOperation(["stop"]), { kind: "stop", force: false });
    assert.deepEqual(parseOperation(["stop", "--force"]), { kind: "stop", force: true });
    for (const args of [["--force", "--force"], ["extra"], ["--force", "extra"]])
      assert.throws(() => parseOperation(["stop", ...args]), /usage/);
  });

  it.skipIf(process.platform !== "linux")(
    "waits for input, saves the conversation, and leaves the server stopped",
    async () => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startLifecycleCommand> | undefined;
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "running");
        const pid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
        child = startLifecycleCommand(fixture, ["stop"]);
        const stderr = lifecycleStderr(child);
        const running = [`pi-mux: stop: waiting for waiting-user: 1/1 busy:`, `  ${id} (running)`];
        await stderr.waitFor(running.join("\n"));
        assert.equal(child.exitCode, null);
        assert.equal(existsSync(`/proc/${pid}`), true);
        restartState(fixture, "target", id, "waiting-user");
        assert.deepEqual(await stderr.finish(), running);
        assert.equal(fixtureProcessIsAlive(Number(pid)), false);
        const server = spawnSync(realTmux!, [
          "-N",
          "-S",
          fixture.socket,
          "display-message",
          "-p",
          "#{pid}",
        ]);
        assert.equal(server.status, 1, server.stderr.toString());
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);

        const restored = fixture.run(["restore"]);
        assert.equal(restored.status, 0, restored.stderr);
        const launch = JSON.parse(readFileSync(join(fixture.directory, "launches.jsonl"), "utf8"));
        assert.equal(launch.id, id);
      } finally {
        child?.kill();
        if (child) await child.exited;
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux")(
    "saves a running conversation and leaves the server stopped with force",
    async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "running");
        const pid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
        const result = fixture.run(["stop", "--force"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(fixtureProcessIsAlive(Number(pid)), false);
        const server = spawnSync(realTmux!, [
          "-N",
          "-S",
          fixture.socket,
          "display-message",
          "-p",
          "#{pid}",
        ]);
        assert.equal(server.status, 1, server.stderr.toString());
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux")(
    "keeps archived and unverified sessions but drops confirmed empty sessions on stop",
    async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "archived", "running");
        const file = conversationFile(fixture.agentDir, fixture.cwd, id);
        const archive = join(dirname(file), "archive");
        mkdirSync(archive);
        renameSync(file, join(archive, basename(file)));
        const emptyId = randomUUID();
        fixture.piSession("empty", { id: emptyId, file: join(dirname(file), `${emptyId}.jsonl`) });
        const unknownId = randomUUID();
        fixture.piSession("unknown", {
          id: unknownId,
          file: join(fixture.directory, `${unknownId}.jsonl`),
        });
        const unavailableId = randomUUID();
        const customDir = join(fixture.directory, "other-session-dir");
        symlinkSync(join(fixture.directory, "unavailable"), customDir);
        fixture.env.PI_CODING_AGENT_SESSION_DIR = customDir;
        fixture.piSession("unavailable", {
          id: unavailableId,
          file: join(customDir, `${unavailableId}.jsonl`),
        });
        const unavailableArchiveId = randomUUID();
        const otherGroup = join(fixture.agentDir, "sessions", "--other-workspace--");
        mkdirSync(otherGroup);
        symlinkSync(join(fixture.directory, "unavailable"), join(otherGroup, "archive"));
        fixture.piSession("unavailable-archive", {
          id: unavailableArchiveId,
          file: join(otherGroup, `${unavailableArchiveId}.jsonl`),
        });

        const stopped = fixture.run(["stop", "--force"]);
        assert.equal(stopped.status, 0, stopped.stderr);
        const [workspace] = restoreDocument(fixture).workspaces;
        assert.equal(workspace?.cwd, fixture.cwd);
        assert.deepEqual(
          new Set(workspace.sessions),
          new Set([id, unknownId, unavailableId, unavailableArchiveId]),
        );
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux").each([
    ["stop", []],
    ["stop --force", ["--force"]],
  ] as const)(
    "%s succeeds without starting an absent server",
    async (_command, flags) => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const snapshot = readFileSync(restoreFile(fixture), "utf8");
        const result = fixture.run(["stop", ...flags]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(existsSync(fixture.socket), false);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), snapshot);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux").each([
    ["stop", "waiting-user", []],
    ["stop --force", "running", ["--force"]],
  ] as const)(
    "runs pi-servers stop after the dedicated server stops (%s)",
    async (_command, state, flags) => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", state);
        const log = installPiServers(fixture);
        const result = fixture.run(["stop", ...flags]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(readFileSync(log, "utf8"), "stop exit=1\n");
        assert.equal(dedicatedServerIsStopped(fixture), true);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux")(
    "fails after stopping the dedicated server when pi-servers stop fails",
    async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        addManagedSession(fixture, "target", "waiting-user");
        installPiServers(fixture, { exitCode: 1, stderr: "pi-servers: cannot stop a server" });
        const result = fixture.run(["stop"]);
        assert.equal(result.status, 1);
        assert.equal(
          result.stderr,
          "pi-servers: cannot stop a server\npi-mux: pi-servers stop failed with exit code 1\n",
        );
        assert.equal(dedicatedServerIsStopped(fixture), true);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux")(
    "succeeds without running pi-servers when it is not installed",
    async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        addManagedSession(fixture, "target", "waiting-user");
        assert.equal(existsSync(join(fixture.directory, "home/.agents/cli")), false);
        const result = fixture.run(["stop"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.equal(dedicatedServerIsStopped(fixture), true);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it.skipIf(process.platform !== "linux")(
    "does not run pi-servers stop when the dedicated server is absent",
    async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const log = installPiServers(fixture);
        const result = fixture.run(["stop"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(existsSync(log), false);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );
});

describe("restart", () => {
  it("accepts only the optional force argument", () => {
    assert.deepEqual(parseOperation(["restart"]), { kind: "restart", force: false });
    assert.deepEqual(parseOperation(["restart", "--force"]), { kind: "restart", force: true });
    for (const args of [["--force", "--force"], ["extra"], ["--force", "extra"]])
      assert.throws(() => parseOperation(["restart", ...args]), /usage/);
  });

  for (const state of ["waiting-user", "waiting-approval", "running"]) {
    it(`restarts ${state} with ${state === "waiting-user" ? "normal" : "force"} and restores the same conversation`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", state);
        const previousPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
        const previousPi = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
        const result = fixture.run(["restart", ...(state === "waiting-user" ? [] : ["--force"])]);
        assert.equal(result.status, 0, result.stderr);
        assert.notEqual(fixture.tmux(["display-message", "-p", "#{pid}"]), previousPid);
        assert.equal(fixtureProcessIsAlive(Number(previousPi)), false);
        const launched = JSON.parse(
          readFileSync(join(fixture.directory, "launches.jsonl"), "utf8").trim(),
        );
        assert.equal(launched.id, id);
        assert.equal(launched.cwd, fixture.cwd);
        assert.ok(launched.args.includes("--session"));
        assert.equal(launched.socket, fixture.socket);
        assert.notEqual(restoreDocument(fixture).generation, "before-restart");
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
        const stale = fixture.run(["snapshot", "before-restart"]);
        assert.equal(stale.status, 0, stale.stderr);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
      } finally {
        await fixture.cleanup();
      }
    }, 20000);
  }

  for (const state of [
    "running",
    "compacting",
    "waiting-approval",
    "unknown",
    "unpublished",
    "startup",
    "blocked",
  ]) {
    it(`waits for every pi when one is ${state} without blocking state notifications`, async () => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startRestart> | undefined;
      try {
        prepareManagedPi(fixture);
        addManagedSession(fixture, "ready", "waiting-user");
        const id = addManagedSession(fixture, "blocked", state);
        const pid = Number(fixture.tmux(["display-message", "-p", "-t", "blocked", "#{pane_pid}"]));
        const pane = fixture.tmux(["display-message", "-p", "-t", "blocked", "#{pane_id}"]);
        if (state === "blocked")
          fixture.tmux(["set-option", "-p", "-t", pane, "@pi-mux-pending-restart-blocker", "1"]);
        if (state === "unpublished")
          fixture.tmux(["set-option", "-pu", "-t", pane, "@pi_session_state"]);
        if (state === "startup") {
          const encoded = fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]);
          const metadata = JSON.parse(Buffer.from(encoded, "base64").toString());
          fixture.tmux([
            "set-option",
            "-p",
            "-t",
            pane,
            "@pi-tmux-session",
            Buffer.from(JSON.stringify({ ...metadata, startup: "accepted" })).toString("base64"),
          ]);
        }
        child = startRestart(fixture);
        const stderr = lifecycleStderr(child);
        const header = `pi-mux: restart: waiting for waiting-user: 1/2 busy:`;
        function entry(phase: string) {
          return `  ${id} (${phase})`;
        }
        const initialState = state === "unknown" ? "unpublished" : state;
        await stderr.waitFor(`${header}\n${entry(initialState)}`);
        assert.equal(child.exitCode, null);
        assert.equal(existsSync(`/proc/${pid}`), true);
        const serverPid = Number(fixture.tmux(["display-message", "-p", "#{pid}"]));
        const origin = {
          socket: fixture.socket,
          serverPid,
          pane,
          pid,
          token: fixture.launchTokenOf("blocked"),
        };
        for (const phase of state === "waiting-approval"
          ? ["running", "waiting-user"]
          : ["waiting-user"]) {
          let notified = fixture.run([
            "state",
            id,
            phase,
            "--source",
            JSON.stringify(origin),
            "--title",
            "null",
          ]);
          for (let attempt = 0; notified.status === 75 && attempt < 30; attempt++) {
            await Bun.sleep(20);
            notified = fixture.run([
              "state",
              id,
              phase,
              "--source",
              JSON.stringify(origin),
              "--title",
              "null",
            ]);
          }
          assert.equal(notified.status, 0, notified.stderr);
          if (phase === "running") {
            await stderr.waitFor(`${header}\n${entry("running")}`);
            assert.equal(child.exitCode, null);
            assert.equal(existsSync(`/proc/${pid}`), true);
          }
        }
        if (state === "startup") {
          const encoded = fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]);
          const metadata = JSON.parse(Buffer.from(encoded, "base64").toString());
          fixture.tmux([
            "set-option",
            "-p",
            "-t",
            pane,
            "@pi-tmux-session",
            Buffer.from(JSON.stringify({ ...metadata, startup: "ready" })).toString("base64"),
          ]);
        }
        const lines = await stderr.finish();
        const entries: string[] = [];
        for (let index = 0; index < lines.length; index += 2) {
          assert.equal(lines[index], header);
          assert.ok(lines[index + 1], `no entry after: ${lines[index]}`);
          entries.push(lines[index + 1]!);
        }
        if (state === "waiting-approval") {
          assert.equal(entries[0], entry(initialState));
          assert.ok(entries.includes(entry("running")));
          for (let index = 1; index < entries.length; index++) {
            assert.ok([entry("blocked"), entry("running")].includes(entries[index]!));
            assert.notEqual(entries[index], entries[index - 1]);
          }
        } else {
          assert.deepEqual(lines, [header, entry(initialState)]);
        }
      } finally {
        child?.kill();
        if (child) await child.exited;
        await fixture.cleanup();
      }
    }, 20000);
  }

  function publishRequestedStartupMetadata(
    fixture: SessionFixture,
    pane: string,
    id: string,
    reloadReadiness: "pending" | "drained",
  ): void {
    const pid = Number(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]));
    const encoded = fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]);
    const metadata = JSON.parse(Buffer.from(encoded, "base64").toString());
    fixture.tmux([
      "set-option",
      "-p",
      "-t",
      pane,
      "@pi-tmux-session",
      Buffer.from(JSON.stringify({ ...metadata, startup: "accepted", reloadReadiness })).toString(
        "base64",
      ),
    ]);
    fixture.tmux([
      "set-option",
      "-p",
      "-t",
      pane,
      "@pi-mux-launch",
      JSON.stringify({ id, pid, token: metadata.token, request: true }),
    ]);
  }

  it("proceeds when a drained initial-request pi is waiting-user with accepted startup", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const readyId = addManagedSession(fixture, "ready", "waiting-user");
      const requestedId = addManagedSession(fixture, "requested", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "requested", "#{pane_id}"]);
      publishRequestedStartupMetadata(fixture, pane, requestedId, "drained");
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 0, result.stderr);
      const listed = JSON.parse(fixture.run(["list", "--active", "--json"]).stdout);
      assert.deepEqual(
        listed[0].sessions.map((entry: { id: string }) => entry.id).toSorted(),
        [readyId, requestedId].toSorted(),
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("waits for an initial-request pi with accepted startup until its input proof drains", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startRestart> | undefined;
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "ready", "waiting-user");
      const id = addManagedSession(fixture, "requested", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "requested", "#{pane_id}"]);
      publishRequestedStartupMetadata(fixture, pane, id, "pending");
      child = startRestart(fixture);
      const stderr = lifecycleStderr(child);
      const prefix = `pi-mux: restart: waiting for waiting-user: 1/2 busy:\n  ${id}`;
      await stderr.waitFor(`${prefix} (startup)`);
      assert.equal(child.exitCode, null);
      publishRequestedStartupMetadata(fixture, pane, id, "drained");
      await stderr.finish();
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it.each(["batch", "phase", "blocker"])(
    "keeps both known wait targets on a %s query failure",
    async (failure) => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startLifecycleCommand> | undefined;
      try {
        prepareManagedPi(fixture);
        const published = addManagedSession(fixture, "published", "running");
        const missing = addManagedSession(fixture, "missing", "waiting-user");
        if (failure !== "blocker") {
          const encoded = fixture.tmux([
            "show-options",
            "-pqv",
            "-t",
            "published",
            "@pi-tmux-session",
          ]);
          const metadata = JSON.parse(Buffer.from(encoded, "base64").toString());
          fixture.tmux([
            "set-option",
            "-p",
            "-t",
            "published",
            "@pi-tmux-session",
            Buffer.from(JSON.stringify({ ...metadata, startup: "accepted" })).toString("base64"),
          ]);
        }
        fixture.tmux(["set-option", "-pu", "-t", "missing", "@pi-tmux-session"]);
        const phase = JSON.stringify({ version: 1, sessionId: published, state: "running" });
        const phaseFrame = failure === "phase" ? "'%error 1 2 0'" : `'${phase}' '%end 1 2 0'`;
        const blockerEnd = failure === "blocker" ? "%error" : "%end";
        const response =
          failure === "batch"
            ? "exit 1"
            : `printf '%s\\n' '%begin 1 1 0' '%end 1 1 0' '%begin 1 2 0' ${phaseFrame} '%begin 1 3 0' '%end 1 3 0' '%begin 1 4 0' '${blockerEnd} 1 4 0'; exit 0`;
        const allowRetry = join(fixture.directory, "allow-blocker-recheck");
        fixture.beforeCliTmux(
          `case "$5:$*" in
            -C:*@pi-mux-pending-restart-blocker*) ${response} ;;
            show-options:*@pi-mux-pending-restart-blocker*) [ -f ${JSON.stringify(allowRetry)} ] || exit 1 ;;
          esac`,
        );
        child = startLifecycleCommand(fixture, ["stop"]);
        const stderr = lifecycleStderr(child);
        const prefix = `pi-mux: stop: waiting for waiting-user: 2/2 busy:\n  ${published}`;
        await stderr.waitFor(
          `${prefix} (${failure === "blocker" ? "running" : "startup"})\n  ${missing} (unpublished)`,
        );
        if (failure === "blocker") {
          fixture.tmux([
            "set-option",
            "-p",
            "-t",
            "published",
            "@pi-mux-pending-restart-blocker",
            "1",
          ]);
          writeFileSync(allowRetry, "");
          await stderr.waitFor(`${prefix} (blocked)\n  ${missing} (unpublished)`);
        }
      } finally {
        child?.kill();
        if (child) await child.exited;
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it("keeps waiting for an unpublished managed pi if its display-only state query fails", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startLifecycleCommand> | undefined;
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "ready", "waiting-user");
      const id = addManagedSession(fixture, "starting", "waiting-user");
      const pid = Number(fixture.tmux(["display-message", "-p", "-t", "starting", "#{pane_pid}"]));
      const metadata = fixture.tmux(["show-options", "-pqv", "-t", "starting", "@pi-tmux-session"]);
      fixture.tmux(["set-option", "-pu", "-t", "starting", "@pi-tmux-session"]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        "starting",
        "@pi-mux-launch",
        JSON.stringify({ id, pid, token: fixture.launchTokenOf("starting") }),
      ]);
      fixture.beforeCliTmux(`case "$5:$*" in
        -C:*@pi-mux-pending-restart-blocker*) exit 1 ;;
      esac`);
      child = startLifecycleCommand(fixture, ["stop"]);
      const stderr = lifecycleStderr(child);
      const prefix = `pi-mux: stop: waiting for waiting-user: 1/2 busy:\n  ${id}`;
      await stderr.waitFor(`${prefix} (startup)`);
      fixture.tmux(["set-option", "-p", "-t", "starting", "@pi-mux-pending-restart-blocker", "1"]);
      await stderr.waitFor(`${prefix} (blocked)`);
      fixture.tmux(["set-option", "-p", "-t", "starting", "@pi-tmux-session", metadata]);
      assert.match((await stderr.finish(1)).at(-1)!, /invalid tmux control response/);
      assert.ok(existsSync(`/proc/${pid}`));
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20_000);

  it("retains retry candidates after post-stop restoration fails", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, new RegExp(id));
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("runs pi-servers stop before starting the new server", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const previousPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      const log = installPiServers(fixture);
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(log, "utf8"), "stop exit=1\n");
      assert.notEqual(fixture.tmux(["display-message", "-p", "#{pid}"]), previousPid);
      const launched = JSON.parse(
        readFileSync(join(fixture.directory, "launches.jsonl"), "utf8").trim(),
      );
      assert.equal(launched.id, id);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("restores the conversation and exits 1 when pi-servers stop fails", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      installPiServers(fixture, { exitCode: 1, stderr: "pi-servers: cannot stop a server" });
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 1);
      assert.equal(
        result.stderr,
        "pi-servers: cannot stop a server\npi-mux: pi-servers stop failed with exit code 1\n",
      );
      const launched = JSON.parse(
        readFileSync(join(fixture.directory, "launches.jsonl"), "utf8").trim(),
      );
      assert.equal(launched.id, id);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("exits 2 when the restoration fails even if pi-servers stop failed", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      installPiServers(fixture, { exitCode: 1 });
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, new RegExp(id));
      assert.match(result.stderr, /pi-servers stop failed with exit code 1/);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("does not run pi-servers stop when the dedicated server is absent", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const log = installPiServers(fixture);
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(log), false);
      assert.equal(existsSync(fixture.socket), true);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);
});

describe("forced shutdown safety", () => {
  it.each(["stop", "restart"])(
    "%s --force does not stop a running pi when the snapshot cannot be read",
    async (command) => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        addManagedSession(fixture, "target", "running");
        const pid = fixture.tmux(["display-message", "-p", "#{pid}"]);
        writeFileSync(restoreFile(fixture), "{broken");
        const result = fixture.run([command, "--force"]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /snapshot/);
        assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), pid);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), "{broken");
      } finally {
        await fixture.cleanup();
      }
    },
  );
});

describe("restart safety", () => {
  for (const [notificationState, force] of [
    ["running", false],
    ["running", true],
    ["waiting-approval", false],
    ["waiting-approval", true],
  ] as const) {
    it(`accepts a real ${notificationState} notification immediately before stop (${force ? "force" : "normal"})`, async () => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startRestart> | undefined;
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "waiting-user");
        const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
        const pid = Number(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]));
        const serverPid = Number(fixture.tmux(["display-message", "-p", "#{pid}"]));
        const origin = {
          socket: fixture.socket,
          serverPid,
          pane,
          pid,
          token: fixture.launchTokenOf("target"),
        };
        const notification = [
          process.execPath,
          "run",
          source,
          "state",
          id,
          notificationState,
          "--source",
          JSON.stringify(origin),
          "--title",
          "null",
        ]
          .map((arg) => JSON.stringify(arg))
          .join(" ");
        const injected = join(fixture.directory, "injected-status");
        const pendingMarker = join(fixture.directory, "injected-pending");
        const transient = !force && notificationState === "waiting-approval";
        const ready = JSON.stringify({ version: 1, sessionId: id, state: "waiting-user" });
        const resetAfterGuard = transient
          ? `
          ${JSON.stringify(realTmux)} "$@" || exit $?
          exec ${JSON.stringify(realTmux)} -S "$2" set-option -p -t ${pane} @pi_session_state '${ready}'
        `
          : "";
        fixture.beforeCliTmux(`if [ "$5" = source-file ] && [ ! -e ${JSON.stringify(injected)} ] && [ ! -e ${JSON.stringify(pendingMarker)} ]; then
          touch ${JSON.stringify(pendingMarker)}
          ${notification} > ${JSON.stringify(injected + ".stdout")} 2> ${JSON.stringify(injected + ".stderr")} </dev/null
          printf '%s' "$?" > ${JSON.stringify(injected)}
          rm -f ${JSON.stringify(pendingMarker)}
          ${resetAfterGuard}
        fi`);
        child = startRestart(fixture, force ? ["--force"] : []);
        const stderr = lifecycleStderr(child);
        await waitUntil(() => existsSync(injected));
        assert.equal(
          readFileSync(injected, "utf8"),
          notificationState === "waiting-approval" ? "0" : "75",
          readFileSync(injected + ".stderr", "utf8"),
        );
        if (!force && !transient) {
          await Bun.sleep(150);
          assert.equal(child.exitCode, null);
          assert.equal(existsSync(`/proc/${pid}`), true);
          for (const state of ["running", "waiting-user"]) {
            let notification = fixture.run([
              "state",
              id,
              state,
              "--source",
              JSON.stringify(origin),
              "--title",
              "null",
            ]);
            for (let attempt = 0; notification.status === 75 && attempt < 30; attempt++) {
              await Bun.sleep(20);
              notification = fixture.run([
                "state",
                id,
                state,
                "--source",
                JSON.stringify(origin),
                "--title",
                "null",
              ]);
            }
            assert.equal(notification.status, 0, notification.stderr);
            if (state !== "waiting-user") {
              await Bun.sleep(150);
              assert.equal(child.exitCode, null);
              assert.equal(existsSync(`/proc/${pid}`), true);
            }
          }
        }
        const lines = await stderr.finish();
        if (transient)
          assert.deepEqual(lines, [
            `pi-mux: restart: waiting for waiting-user: 1/1 busy:`,
            `  ${id} (waiting-approval)`,
          ]);
        assert.equal(fixtureProcessIsAlive(pid), false);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
      } finally {
        child?.kill();
        if (child) await child.exited;
        await fixture.cleanup();
      }
    }, 20000);
  }

  it("stops temporary and unsaved pi without adding them to the restored set", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const temporaryId = randomUUID();
      const temporaryFile = conversationFile(fixture.agentDir, fixture.cwd, temporaryId);
      fixture.piSession("temporary", { id: temporaryId, file: temporaryFile, temporary: true });
      const emptyId = randomUUID();
      fixture.piSession("empty", { id: emptyId, file: join(fixture.directory, "unsaved.jsonl") });
      const encoded = fixture.tmux(["show-options", "-pqv", "-t", "empty", "@pi-tmux-session"]);
      const metadata = JSON.parse(Buffer.from(encoded, "base64").toString());
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        "empty",
        "@pi-tmux-session",
        Buffer.from(JSON.stringify({ ...metadata, startup: "accepted" })).toString("base64"),
      ]);
      const oldPids = fixture.tmux(["list-panes", "-a", "-F", "#{pane_pid}"]).split("\n");
      const result = fixture.run(["restart", "--force"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        oldPids.some((pid) => fixtureProcessIsAlive(Number(pid))),
        false,
      );
      const listed = JSON.parse(fixture.run(["list", "--active", "--json"]).stdout);
      assert.deepEqual(
        listed[0].sessions.map((entry: { id: string }) => entry.id),
        [id],
      );
      assert.deepEqual(listed[0].empty, []);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
      assert.equal(existsSync(temporaryFile), true);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("keeps the old server and record when saving fails", async () => {
    const fixture = new SessionFixture();
    const stateDirectory = dirname(restoreFile(fixture));
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "target", "running");
      const pid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      const before = readFileSync(restoreFile(fixture), "utf8");
      chmodSync(stateDirectory, 0o500);
      const result = fixture.run(["restart", "--force"]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /EACCES|permission denied/i);
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), pid);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
    } finally {
      chmodSync(stateDirectory, 0o700);
      await fixture.cleanup();
    }
  });

  it("rejects a server generation change while waiting", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startRestart> | undefined;
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "target", "running");
      child = startRestart(fixture);
      await Bun.sleep(250);
      assert.equal(child.exitCode, null);
      const pid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "replacement"]);
      assert.equal(await child.exited, 1);
      assert.match(await new Response(child.stderr).text(), /server changed/);
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), pid);
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  });

  for (const failure of ["generation-race", "stop", "start"]) {
    it(`preserves candidates on ${failure} and prevents shutdown hooks from erasing them`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "waiting-user");
        const wrapper = join(fixture.directory, "bin/tmux");
        const before = readFileSync(wrapper, "utf8");
        const injected =
          failure === "generation-race"
            ? `if [ "$5" = source-file ]; then ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} set-option -g @pi-mux-generation replacement; fi\n`
            : `if [ "$5" = ${failure === "stop" ? "source-file" : "start-server"} ]; then echo injected-${failure}-failure >&2; exit 1; fi\n`;
        writeFileSync(wrapper, before.replace("exec ", injected + "exec "));
        const result = fixture.run(["restart"]);
        assert.equal(result.status, 1, result.stderr);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
        writeFileSync(wrapper, before);
        if (failure === "generation-race") {
          assert.match(result.stderr, /server changed/);
          assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), "replacement");
        }
        if (failure === "stop") {
          fixture.tmux(["kill-session", "-t", "target"]);
          const hook = fixture.run(["snapshot", "before-restart"]);
          assert.equal(hook.status, 0, hook.stderr);
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: [id] },
          ]);
        }
        if (failure === "start") {
          const restored = fixture.run(["restore"]);
          assert.equal(restored.status, 0, restored.stderr);
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: [id] },
          ]);
        }
      } finally {
        await fixture.cleanup();
      }
    }, 20000);
  }

  it("preserves an unrelated tmux server", async () => {
    const fixture = new SessionFixture();
    const socket = join(fixture.directory, "outside.sock");
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "target", "waiting-user");
      const outside = spawnSync(
        realTmux!,
        [
          "-S",
          socket,
          "-f",
          "/dev/null",
          "new-session",
          "-d",
          "-s",
          "outside",
          "/bin/sleep",
          "300",
        ],
        { env: fixture.env, encoding: "utf8" },
      );
      assert.equal(outside.status, 0, outside.stderr);
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 0, result.stderr);
      const alive = spawnSync(realTmux!, ["-S", socket, "has-session", "-t", "outside"], {
        env: fixture.env,
        encoding: "utf8",
      });
      assert.equal(alive.status, 0, alive.stderr);
    } finally {
      spawnSync(realTmux!, ["-S", socket, "kill-server"], { env: fixture.env });
      await fixture.cleanup();
    }
  }, 20000);

  it("rejects restart from inside the dedicated server before stopping it", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "target", "waiting-user");
      const before = readFileSync(restoreFile(fixture), "utf8");
      fixture.env.TMUX = `${fixture.socket},123,0`;
      const result = fixture.run(["restart", "--force"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /outside/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
      assert.ok(fixture.tmux(["display-message", "-p", "#{pid}"]));
    } finally {
      await fixture.cleanup();
    }
  });

  it("serializes concurrent restarts and restores each conversation only once", async () => {
    const fixture = new SessionFixture();
    const children: ReturnType<typeof startRestart>[] = [];
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "running");
      const originalGeneration = fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]);
      assert.ok(originalGeneration);
      const preload = join(fixture.directory, "record-restart-generation.ts");
      const capturePrefix = join(fixture.directory, "restart-generation-");
      writeFileSync(
        preload,
        `
import { spyOn } from "bun:test";
import { writeFileSync } from "node:fs";
import * as tmux from ${JSON.stringify(join(import.meta.dir, "mux.ts"))};
const serverLifetime = tmux.serverLifetime;
let captured = false;
spyOn(tmux, "serverLifetime").mockImplementation(async (config) => {
  const lifetime = await serverLifetime(config);
  if (!captured) {
    writeFileSync(${JSON.stringify(capturePrefix)} + process.pid, lifetime?.generation ?? "");
    captured = true;
  }
  return lifetime;
});
`,
      );
      children.push(
        startLifecycleCommand(fixture, ["restart"], preload),
        startLifecycleCommand(fixture, ["restart"], preload),
      );
      const captures = children.map((child) => capturePrefix + child.pid);
      await waitUntil(() =>
        captures.every(
          (path) => existsSync(path) && readFileSync(path, "utf8") === originalGeneration,
        ),
      );
      restartState(fixture, "target", id, "waiting-user");
      const results = await Promise.all(
        children.map((child) => Promise.all([child.exited, new Response(child.stderr).text()])),
      );
      const statuses = results.map(([status]) => status).sort();
      assert.deepEqual(statuses, [0, 1], results.map(([, stderr]) => stderr).join("\n"));
      const rejection = results.find(([status]) => status === 1);
      assert.ok(rejection);
      assert.match(rejection[1], /Dedicated server changed during restart/);
      const launchLog = join(fixture.directory, "launches.jsonl");
      const restoredIds = readFileSync(launchLog, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line).id);
      assert.deepEqual(restoredIds, [id]);
    } finally {
      for (const child of children) {
        child.kill();
        await child.exited;
      }
      await fixture.cleanup();
    }
  }, 20000);

  it("restores the saved set when no server exists", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, id);
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "previous",
          workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
        }),
      );
      const result = fixture.run(["restart"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);
});

function activeList(
  fixture: SessionFixture,
  environment?: Record<string, string>,
): ListedWorkspace[] {
  const result = fixture.run(["list", "--active", "--json"], environment);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function reloadStatusRows(
  fixture: SessionFixture,
  reloadStatus: "waiting-reload" | "reloading",
  environment?: Record<string, string>,
) {
  return activeList(fixture, environment)
    .flatMap(({ sessions, empty }) => [...sessions, ...empty])
    .filter((row) => row.reloadStatus === reloadStatus);
}

function waitingReloadIds(fixture: SessionFixture, environment?: Record<string, string>): string[] {
  return reloadStatusRows(fixture, "waiting-reload", environment)
    .map(({ id }) => id)
    .sort();
}

function reloadingIds(fixture: SessionFixture): string[] {
  return reloadStatusRows(fixture, "reloading")
    .map(({ id }) => id)
    .sort();
}

function reloadRecordTargets(fixture: SessionFixture): Record<string, unknown>[] {
  return readdirSync(reloadWaitingDirectory(fixture))
    .filter((name) => name.endsWith(".json"))
    .flatMap((name) => {
      const record = JSON.parse(readFileSync(join(reloadWaitingDirectory(fixture), name), "utf8"));
      return record.targets as Record<string, unknown>[];
    });
}

function reloadWaitingDirectory(fixture: SessionFixture): string {
  return `${fixture.socket}.reload-wait`;
}

function gateReloadConfirmation(fixture: SessionFixture): {
  blocked: () => boolean;
  allow: () => void;
} {
  const allowConfirmation = join(fixture.directory, "allow-confirmation");
  const confirmationBlocked = join(fixture.directory, "confirmation-blocked");
  const wrapper = join(fixture.directory, "bin/tmux");
  writeFileSync(
    wrapper,
    readFileSync(wrapper, "utf8").replace(
      "exec ",
      `case "$PI_MUX_FIXTURE_GATE_CONFIRMATION:$5:$*" in
  1:list-panes:*"#{pid}"*"#{@pi-mux-launch}"*)
    : > ${JSON.stringify(confirmationBlocked)}
    while [ ! -f ${JSON.stringify(allowConfirmation)} ]; do sleep 0.01; done ;;
esac
exec `,
    ),
  );
  return {
    blocked: () => existsSync(confirmationBlocked),
    allow: () => writeFileSync(allowConfirmation, ""),
  };
}

function startReloadWithGatedConfirmation(
  fixture: SessionFixture,
  args: string[] = [],
): Bun.Subprocess<"ignore", "pipe", "pipe"> {
  fixture.env.PI_MUX_FIXTURE_GATE_CONFIRMATION = "1";
  const child = startReload(fixture, args);
  delete fixture.env.PI_MUX_FIXTURE_GATE_CONFIRMATION;
  return child;
}

describe("reload", () => {
  it("accepts an optional conversation ID", () => {
    assert.deepEqual(parseOperation(["reload"]), { kind: "reload", id: undefined });
    const id = randomUUID();
    assert.deepEqual(parseOperation(["reload", id]), { kind: "reload", id });
    for (const args of [["--force"], [id, "extra"], ["invalid id"], [id, "--force"]])
      assert.throws(() => parseOperation(["reload", ...args]), /usage/);
  });

  it("adds reloadStatus only to the selected active JSON row without changing its state", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      addManagedSession(fixture, "sibling", "waiting-approval");
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        "target",
        "@pi_session_state_pending",
        JSON.stringify({ version: 1, sessionId: id, attemptAt: 1234 }),
      ]);
      const baseline = activeList(fixture);
      const beforeText = fixture.run(["list", "--active"]);
      const beforeUnified = fixture.run(["list", "--json"]);
      assert.equal(beforeText.status, 0, beforeText.stderr);
      assert.equal(beforeUnified.status, 0, beforeUnified.stderr);
      child = startReload(fixture, [id]);

      await waitUntil(() => waitingReloadIds(fixture).includes(id));
      assert.deepEqual(
        activeList(fixture),
        baseline.map(({ sessions, ...workspace }) => ({
          ...workspace,
          sessions: sessions.map((session) =>
            session.id === id ? { ...session, reloadStatus: "waiting-reload" } : session,
          ),
        })),
      );
      for (const [args, expected] of [
        [["list", "--active"], beforeText.stdout],
        [["list", "--json"], beforeUnified.stdout],
      ] as const) {
        const result = fixture.run([...args]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, expected);
      }
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("lists a replacing conversation as one reloading row until reload confirms the new metadata", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      const confirmation = gateReloadConfirmation(fixture);
      prepareManagedPi(fixture, { metadata, state });
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id, { title: "Saved title" });
      appendGroup(file, id, "reload-group");
      fixture.piSession("target", { id, file, reloadReadiness: "drained" });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, "target", id, "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi_session_state_pending",
        JSON.stringify({ version: 1, sessionId: id, attemptAt: 1234 }),
      ]);
      function publishedMetadata(): string {
        return fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]);
      }
      const replacing = {
        id,
        file,
        state: null,
        title: "Saved title",
        publishPending: null,
        reloadStatus: "reloading",
        groupId: "reload-group",
      };
      child = startReloadWithGatedConfirmation(fixture, [id]);
      await waitUntil(() => confirmation.blocked());
      assert.equal(publishedMetadata(), "");
      assert.deepEqual(activeList(fixture), [
        { cwd: fixture.cwd, sessions: [replacing], empty: [] },
      ]);
      const table = fixture.run(["list", "--active"]);
      assert.equal(table.status, 0, table.stderr);
      assert.deepEqual(
        tableRows(table.stdout).filter(([, rowId]) => rowId === id),
        [],
      );
      const unified = fixture.run(["list", "--json"]);
      assert.equal(unified.status, 0, unified.stderr);
      const unifiedRow = JSON.parse(unified.stdout)
        .flatMap(({ sessions }: { sessions: Record<string, unknown>[] }) => sessions)
        .find((row: Record<string, unknown>) => row.id === id);
      assert.equal(unifiedRow.active, false);
      assert.equal(unifiedRow.groupId, "reload-group");
      assert.equal("reloadStatus" in unifiedRow, false);

      writeFileSync(metadata, "");
      await waitUntil(() => publishedMetadata() !== "");
      assert.equal(child.exitCode, null);
      assert.deepEqual(activeList(fixture), [
        { cwd: fixture.cwd, sessions: [replacing], empty: [] },
      ]);

      const publicationCheckStarted = Date.now();
      confirmation.allow();
      writeFileSync(state, "");
      const result = await finishReload(child);
      const publicationCheckFinished = Date.now();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      const reloadedAt = activeList(fixture)[0]?.sessions[0]?.reloadedAt;
      assert.ok(reloadedAt && Number.isSafeInteger(reloadedAt));
      assert.ok(reloadedAt >= publicationCheckStarted && reloadedAt <= publicationCheckFinished);
      const after = activeList(fixture);
      assert.deepEqual(after, [
        {
          cwd: fixture.cwd,
          sessions: [
            {
              id,
              file,
              state: "waiting-user",
              title: "Saved title",
              publishPending: { attemptAt: 1234 },
              reloadedAt,
              groupId: "reload-group",
            },
          ],
          empty: [],
        },
      ]);
      for (const args of [
        ["list", "--active"],
        ["list", "--json"],
      ]) {
        const listing = fixture.run(args);
        assert.equal(listing.status, 0, listing.stderr);
        assert.match(listing.stdout, new RegExp(id));
        assert.doesNotMatch(listing.stdout, new RegExp(`reloadedAt|${reloadedAt}`));
      }
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("lists the published conversation when reload settles after the pane scan", async () => {
    const fixture = new SessionFixture();
    const captured = join(fixture.directory, "captured-panes");
    const releaseList = join(fixture.directory, "release-list");
    let reload: ReturnType<typeof startReload> | undefined;
    let list: ReturnType<typeof startLifecycleCommand> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      prepareManagedPi(fixture, { metadata, state });
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      fixture.piSession("target", { id, file, reloadReadiness: "drained" });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, "target", id, "waiting-user");
      fixture.beforeCliTmux(`case "$PI_MUX_FIXTURE_HOLD_LIST:$5:$*" in
  1:list-panes:*"#{@pi-tmux-session}"*"#{pane_active}"*)
    if [ ! -f ${JSON.stringify(captured)} ]; then
      ${JSON.stringify(realTmux)} "$@" > ${JSON.stringify(`${captured}.tmp`)} || exit $?
      mv ${JSON.stringify(`${captured}.tmp`)} ${JSON.stringify(captured)} || exit $?
      while [ ! -f ${JSON.stringify(releaseList)} ]; do sleep 0.01; done
      cat ${JSON.stringify(captured)}
      exit $?
    fi ;;
esac`);
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      reload = startReload(fixture, [id]);
      await waitUntil(
        () => fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]) === "",
      );
      assert.deepEqual(reloadingIds(fixture), [id]);

      fixture.env.PI_MUX_FIXTURE_HOLD_LIST = "1";
      list = startLifecycleCommand(fixture, ["list", "--active", "--json"]);
      delete fixture.env.PI_MUX_FIXTURE_HOLD_LIST;
      await waitUntil(() => existsSync(captured));
      const [capturedPane, , , capturedMetadata] = readFileSync(captured, "utf8").split("\t");
      assert.equal(capturedPane, pane);
      assert.equal(capturedMetadata, "");

      writeFileSync(state, "");
      writeFileSync(metadata, "");
      const reloaded = await finishReload(reload);
      assert.equal(reloaded.status, 0, reloaded.stderr);
      assert.equal(reloaded.stdout.trim(), `reloaded ${id}`);
      assert.deepEqual(reloadRecordTargets(fixture), []);
      writeFileSync(releaseList, "");

      const [status, stdout, stderr] = await Promise.all([
        list.exited,
        new Response(list.stdout).text(),
        new Response(list.stderr).text(),
      ]);
      assert.equal(status, 0, stderr);
      const listed = JSON.parse(stdout) as ListedWorkspace[];
      const reloadedAt = listed[0]?.sessions[0]?.reloadedAt;
      assert.ok(reloadedAt && Number.isSafeInteger(reloadedAt));
      assert.deepEqual(listed, [
        {
          cwd: fixture.cwd,
          sessions: [
            { id, file, state: "waiting-user", title: null, publishPending: null, reloadedAt },
          ],
          empty: [],
        },
      ]);
    } finally {
      list?.kill();
      writeFileSync(releaseList, "");
      reload?.kill();
      await Promise.all([list?.exited, reload?.exited]);
      await fixture.cleanup();
    }
  }, 20000);

  it("lists unsaved replacing conversations in empty with the recorded temporary state", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      prepareManagedPi(fixture, { metadata, state });
      const temporaryId = randomUUID();
      const temporaryFile = join(fixture.directory, "unsaved-temporary.jsonl");
      fixture.piSession("temporary", {
        id: temporaryId,
        file: temporaryFile,
        temporary: true,
        reloadReadiness: "drained",
      });
      const emptyId = randomUUID();
      const emptyFile = join(fixture.directory, "unsaved.jsonl");
      fixture.piSession("empty", { id: emptyId, file: emptyFile, reloadReadiness: "drained" });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, "temporary", temporaryId, "waiting-user");
      restartState(fixture, "empty", emptyId, "waiting-user");
      child = startReload(fixture);
      await waitUntil(() => reloadingIds(fixture).length === 2);
      const listed = activeList(fixture);
      assert.equal(listed.length, 1);
      assert.deepEqual(listed[0]!.sessions, []);
      const byId = (left: { id: string }, right: { id: string }) => left.id.localeCompare(right.id);
      assert.deepEqual(
        [...listed[0]!.empty].sort(byId),
        [
          { id: emptyId, file: emptyFile, reloadStatus: "reloading" },
          { id: temporaryId, file: temporaryFile, temporary: true, reloadStatus: "reloading" },
        ].sort(byId),
      );
      writeFileSync(metadata, "");
      writeFileSync(state, "");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      const settled = activeList(fixture)[0]!;
      assert.deepEqual(settled.sessions, []);
      assert.deepEqual(
        [...settled.empty].sort(byId).map(({ file: _file, ...row }) => row),
        [{ id: emptyId }, { id: temporaryId, temporary: true }].sort(byId),
      );
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("omits a replacing conversation whose cwd is not a registered workspace", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      prepareManagedPi(fixture, { metadata, state });
      const otherCwd = join(fixture.directory, "other-workspace");
      mkdirSync(otherCwd);
      const id = randomUUID();
      const file = join(fixture.directory, "unsaved.jsonl");
      fixture.piSessionIn("target", otherCwd, {
        id,
        file,
        temporary: true,
        reloadReadiness: "drained",
      });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, "target", id, "waiting-user");
      const oldPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      child = startReload(fixture, [id]);
      await waitUntil(
        () => fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]) !== oldPid,
      );
      assert.deepEqual(
        reloadRecordTargets(fixture).map(({ state: targetState }) => targetState),
        ["reloading"],
      );
      assert.deepEqual(activeList(fixture), [{ cwd: fixture.cwd, sessions: [], empty: [] }]);
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [] }]);
      writeFileSync(metadata, "");
      writeFileSync(state, "");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("shows reloading instead of waiting-reload while another reload also waits for the conversation", async () => {
    const fixture = new SessionFixture();
    let first: ReturnType<typeof startReload> | undefined;
    let second: ReturnType<typeof startReload> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      prepareManagedPi(fixture, { metadata, state });
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      function panePid(): string {
        return fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      }
      const oldPid = panePid();
      first = startReload(fixture, [id]);
      await waitUntil(() => panePid() !== oldPid);
      const replacementPid = panePid();
      second = startReload(fixture, [id]);
      await waitUntil(
        () =>
          readdirSync(reloadWaitingDirectory(fixture)).filter((name) => name.endsWith(".json"))
            .length === 2,
      );
      const rows = activeList(fixture)
        .flatMap(({ sessions, empty }) => [...sessions, ...empty])
        .filter(({ id: rowId }) => rowId === id);
      assert.deepEqual(
        rows.map(({ reloadStatus }) => reloadStatus),
        ["reloading"],
      );
      assert.deepEqual(waitingReloadIds(fixture), []);

      writeFileSync(metadata, "");
      const firstResult = await finishReload(first);
      assert.equal(firstResult.status, 0, firstResult.stderr);
      assert.equal(firstResult.stdout.trim(), `reloaded ${id}`);
      assert.equal(panePid(), replacementPid);
      writeFileSync(state, "");
      const secondResult = await finishReload(second);
      assert.equal(secondResult.status, 0, secondResult.stderr);
      assert.equal(secondResult.stdout.trim(), `reloaded ${id}`);
      assert.deepEqual(reloadingIds(fixture), []);
    } finally {
      first?.kill();
      second?.kill();
      await Promise.all([first?.exited, second?.exited]);
      await fixture.cleanup();
    }
  }, 20000);

  for (const failure of ["transient", "persistent"]) {
    it(`retries a ${failure} completion write failure without changing reload success`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "waiting-user");
        const writes = join(fixture.directory, "completion-attempts");
        fixture.beforeCliTmux(`if [ "$5:$6" = source-file:- ]; then
  input=$(cat)
  case "$input" in
    *${RELOAD_COMPLETION_OPTION}*)
      first=0
      [ -e ${JSON.stringify(writes)} ] || first=1
      printf '%s\\n' "$input" >> ${JSON.stringify(writes)}
      if [ "$first" = 1 ] || [ ${failure} = persistent ]; then
        sleep 0.02
        echo 'fixture completion write failed' >&2
        exit 42
      fi ;;
  esac
  printf '%s\\n' "$input" | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi`);
        const result = await finishReload(startReload(fixture, [id]));
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), `reloaded ${id}`);
        const attempts = readFileSync(writes, "utf8").trimEnd().split("\n");
        assert.equal(attempts.length, 2);
        assert.equal(attempts[0], attempts[1], "retry must keep the first confirmation time");
        const row = activeList(fixture)[0]?.sessions.find((row) => row.id === id);
        assert.ok(row);
        if (failure === "transient") {
          assert.equal(result.stderr, "");
          const reloadedAt = row.reloadedAt;
          assert.ok(reloadedAt && Number.isSafeInteger(reloadedAt));
          assert.match(attempts[0]!, new RegExp(`:${reloadedAt}`));
        } else {
          assert.match(result.stderr, /could not record reloadedAt for the confirmed launch/);
          assert.match(result.stderr, /fixture completion write failed/);
          assert.equal(row.reloadedAt, undefined);
        }
      } finally {
        await fixture.cleanup();
      }
    }, 20000);
  }

  it("does not retry or record a success on a pane whose launch changed after confirmation", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const newerToken = randomUUID();
      const marker = join(fixture.directory, "changed-launch");
      fixture.beforeCliTmux(`if [ "$5:$6" = source-file:- ]; then
  input=$(cat)
  case "$input" in
    *${RELOAD_COMPLETION_OPTION}*)
      ${JSON.stringify(realTmux)} -S "$2" set-option -pF -t ${JSON.stringify(pane)} @pi-mux-launch '{"id":"${id}","pid":#{pane_pid},"token":"${newerToken}"}' || exit $?
      printf . >> ${JSON.stringify(marker)} ;;
  esac
  printf '%s\\n' "$input" | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi`);
      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.equal(result.stderr, "");
      assert.equal(readFileSync(marker, "utf8"), ".");
      assert.equal(
        fixture.tmux(["show-options", "-pqv", "-t", pane, RELOAD_COMPLETION_OPTION]),
        "",
      );
      assert.equal(
        activeList(fixture)[0]?.sessions.find((row) => row.id === id)?.reloadedAt,
        undefined,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("drops a reloading row when the reload that wrote the record is gone", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      prepareManagedPi(fixture, { metadata, state });
      const id = addManagedSession(fixture, "target", "waiting-user");
      child = startReload(fixture, [id]);
      await waitUntil(() => reloadingIds(fixture).length === 1);
      child.kill("SIGKILL");
      await child.exited;
      assert.equal(readdirSync(reloadWaitingDirectory(fixture)).length, 1);
      assert.deepEqual(activeList(fixture), [{ cwd: fixture.cwd, sessions: [], empty: [] }]);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("omits a replacing conversation whose pane is gone while its record still says reloading", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const confirmation = gateReloadConfirmation(fixture);
      child = startReloadWithGatedConfirmation(fixture, [id]);
      await waitUntil(() => confirmation.blocked());
      assert.deepEqual(reloadingIds(fixture), [id]);

      fixture.tmux(["kill-pane", "-t", pane]);
      assert.deepEqual(activeList(fixture), [{ cwd: fixture.cwd, sessions: [], empty: [] }]);
      assert.deepEqual(
        reloadRecordTargets(fixture).map(({ state }) => state),
        ["reloading"],
      );

      confirmation.allow();
      const result = await finishReload(child);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /pi exited before reload was recorded/);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("omits a replacing conversation whose pane is dead while its record still says reloading", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    let confirmation: ReturnType<typeof gateReloadConfirmation> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      confirmation = gateReloadConfirmation(fixture);
      child = startReloadWithGatedConfirmation(fixture, [id]);
      await waitUntil(confirmation.blocked);
      assert.deepEqual(reloadingIds(fixture), [id]);

      fixture.tmux(["set-option", "-g", "remain-on-exit", "on"]);
      const replacementPid = Number(
        fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]),
      );
      terminateFixtureProcess(replacementPid);
      await waitUntil(
        () => fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_dead}"]) === "1",
      );
      assert.deepEqual(activeList(fixture), [{ cwd: fixture.cwd, sessions: [], empty: [] }]);
      assert.deepEqual(
        reloadRecordTargets(fixture).map(({ state }) => state),
        ["reloading"],
      );

      confirmation.allow();
      const result = await finishReload(child);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /pi exited before reload was recorded/);
    } finally {
      child?.kill();
      confirmation?.allow();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("returns to waiting-reload when tmux refuses the replacement at the last guard", async () => {
    const fixture = new SessionFixture();
    const allowScan = join(fixture.directory, "allow-scan");
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const oldPid = fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      const refused = join(fixture.directory, "respawn-refused");
      const scanBlocked = join(fixture.directory, "scan-blocked");
      const runningState = JSON.stringify(
        JSON.stringify({ version: 1, sessionId: id, state: "running" }),
      );
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `case "$PI_MUX_FIXTURE_REFUSE_RESPAWN:$5:$6:$*" in
  1:source-file:-:*)
    if [ ! -f ${JSON.stringify(refused)} ]; then
      : > ${JSON.stringify(refused)}
      ${JSON.stringify(realTmux)} -S ${JSON.stringify(fixture.socket)} set-option -p -t ${JSON.stringify(pane)} @pi_session_state ${runningState} > /dev/null
    fi ;;
  1:list-panes:*"#{pane_active}"*"#{@pi-mux-launch}"*)
    if [ -f ${JSON.stringify(refused)} ] && [ ! -f ${JSON.stringify(allowScan)} ]; then
      : > ${JSON.stringify(scanBlocked)}
      while [ ! -f ${JSON.stringify(allowScan)} ]; do sleep 0.01; done
    fi ;;
esac
exec `,
        ),
      );
      fixture.env.PI_MUX_FIXTURE_REFUSE_RESPAWN = "1";
      child = startReload(fixture, [id]);
      delete fixture.env.PI_MUX_FIXTURE_REFUSE_RESPAWN;
      await waitUntil(() => existsSync(scanBlocked));
      assert.equal(child.exitCode, null);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]), oldPid);
      assert.deepEqual(
        reloadRecordTargets(fixture).map(({ state }) => state),
        ["waiting-reload"],
      );
      assert.deepEqual(waitingReloadIds(fixture), [id]);
      assert.deepEqual(reloadingIds(fixture), []);

      writeFileSync(allowScan, "");
      restartState(fixture, "target", id, "waiting-user");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
    } finally {
      child?.kill();
      writeFileSync(allowScan, "");
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("records reloading before replacing the pane process", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id, { title: "Saved title" });
      fixture.piSession("target", { id, file, reloadReadiness: "drained" });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, "target", id, "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const session = fixture.tmux(["display-message", "-p", "-t", "target", "#{session_id}"]);
      const oldPid = fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      const respawnBlocked = join(fixture.directory, "respawn-blocked");
      const allowRespawn = join(fixture.directory, "allow-respawn");
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `case "$PI_MUX_FIXTURE_BLOCK_RESPAWN:$5:$6" in
  1:source-file:-)
    : > ${JSON.stringify(respawnBlocked)}
    while [ ! -f ${JSON.stringify(allowRespawn)} ]; do sleep 0.01; done ;;
esac
exec `,
        ),
      );
      fixture.env.PI_MUX_FIXTURE_BLOCK_RESPAWN = "1";
      child = startReload(fixture, [id]);
      delete fixture.env.PI_MUX_FIXTURE_BLOCK_RESPAWN;
      await waitUntil(() => existsSync(respawnBlocked));
      assert.deepEqual(reloadRecordTargets(fixture), [
        { id, session, state: "reloading", pane, cwd: fixture.cwd, temporary: false, file },
      ]);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]), oldPid);
      assert.deepEqual(activeList(fixture), [
        {
          cwd: fixture.cwd,
          sessions: [
            {
              id,
              file,
              state: null,
              title: "Saved title",
              publishPending: null,
              reloadStatus: "reloading",
            },
          ],
          empty: [],
        },
      ]);

      writeFileSync(allowRespawn, "");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("drops a replacing row only when the launch record names another conversation for the current process", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const confirmation = gateReloadConfirmation(fixture);
      child = startReloadWithGatedConfirmation(fixture, [id]);
      await waitUntil(() => confirmation.blocked());
      assert.deepEqual(reloadingIds(fixture), [id]);
      const launch = fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-mux-launch"]);
      const record = JSON.parse(launch);
      const currentPid = Number(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]));
      assert.equal(record.pid, currentPid);
      function writeLaunch(value: Record<string, unknown>): void {
        fixture.tmux(["set-option", "-p", "-t", pane, "@pi-mux-launch", JSON.stringify(value)]);
      }

      writeLaunch({ ...record, pid: currentPid + 1 });
      assert.deepEqual(reloadingIds(fixture), [id]);

      writeLaunch({ ...record, id: randomUUID() });
      assert.deepEqual(reloadingIds(fixture), []);
      assert.deepEqual(
        activeList(fixture)[0]?.sessions.map(({ id: rowId }) => rowId),
        [id],
      );
      assert.deepEqual(reloadStatusRows(fixture, "waiting-reload"), []);

      writeLaunch(record);
      assert.deepEqual(reloadingIds(fixture), [id]);

      confirmation.allow();
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("does not query replacing panes when no reload record exists", async () => {
    const fixture = new SessionFixture();
    try {
      const calls = join(fixture.directory, "tmux-calls");
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}\nexec `,
        ),
      );
      addManagedSession(fixture, "target", "waiting-user");
      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      const invoked = readFileSync(calls, "utf8").split("\n");
      assert.equal(invoked.filter((call) => call.includes(PANE_FORMAT)).length, 1);
      assert.equal(invoked.filter((call) => call.includes(REPLACING_PANES_FORMAT)).length, 0);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("fails active JSON after three scans with changing reload waiting revisions", async () => {
    const fixture = new SessionFixture();
    try {
      addManagedSession(fixture, "target", "waiting-user");
      const directory = reloadWaitingDirectory(fixture);
      mkdirSync(directory, { mode: 0o700 });
      const scans = join(fixture.directory, "unstable-list-scans");
      fixture.beforeCliTmux(`case "$5:$*" in
  list-panes:*"#{@pi-tmux-session}"*"#{pane_active}"*)
    mv ${JSON.stringify(directory)} ${JSON.stringify(directory)}."$$" || exit $?
    mkdir -m 700 ${JSON.stringify(directory)} || exit $?
    printf . >> ${JSON.stringify(scans)} ;;
esac`);
      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /reload waiting records changed during all 3 attempts/);
      assert.equal(readFileSync(scans, "utf8"), "...");
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("fails active JSON when a live reload basis cannot be read and recovers on the next list", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      fixture.beforeCliTmux(`case "$5:$6:$*" in
  -N:display-message:*"show-options -gqv @pi-mux-generation"*)
    if [ "$PI_MUX_FIXTURE_FAIL_BASIS" = 1 ]; then
      echo "injected reload generation failure" >&2
      exit 31
    fi ;;
esac`);
      const failBasis = { PI_MUX_FIXTURE_FAIL_BASIS: "1" };
      assert.deepEqual(waitingReloadIds(fixture, failBasis), []);
      child = startReload(fixture, [id]);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));
      const failed = fixture.run(["list", "--active", "--json"], failBasis);
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.match(failed.stderr, /injected reload generation failure/);
      assert.deepEqual(waitingReloadIds(fixture), [id]);

      const directory = reloadWaitingDirectory(fixture);
      const record = readdirSync(directory).find((name) => name.endsWith(".json"));
      assert.ok(record);
      const path = join(directory, record);
      const liveRecord = readFileSync(path, "utf8");
      writeFileSync(path, "not JSON");
      assert.deepEqual(waitingReloadIds(fixture, failBasis), []);

      child.kill("SIGKILL");
      await child.exited;
      writeFileSync(path, liveRecord);
      assert.deepEqual(waitingReloadIds(fixture, failBasis), []);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("shares reload waiting across agent directories on the same endpoint but not another runtime", async () => {
    const fixture = new SessionFixture();
    const otherEndpoint = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      otherEndpoint.piSession("target", {
        id,
        file: conversationFile(otherEndpoint.agentDir, otherEndpoint.cwd, id),
      });

      const alternateAgent = { PI_CODING_AGENT_DIR: otherEndpoint.agentDir };
      const aliasRuntime = join(fixture.directory, "alias-runtime");
      const aliasSocket = join(aliasRuntime, "pi-tmux/server.sock");
      mkdirSync(dirname(aliasSocket), { recursive: true, mode: 0o700 });
      symlinkSync(fixture.socket, aliasSocket);
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          `[ "$2" != ${JSON.stringify(fixture.socket)} ]`,
          `{ [ "$2" != ${JSON.stringify(fixture.socket)} ] && [ "$2" != ${JSON.stringify(aliasSocket)} ]; }`,
        ),
      );
      child = startReload(fixture, [id]);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));

      assert.deepEqual(waitingReloadIds(fixture, alternateAgent), [id]);
      assert.deepEqual(
        waitingReloadIds(fixture, { ...alternateAgent, XDG_RUNTIME_DIR: aliasRuntime }),
        [id],
      );
      assert.ok(
        activeList(otherEndpoint)
          .flatMap(({ sessions }) => sessions)
          .some((row) => row.id === id),
      );
      assert.deepEqual(waitingReloadIds(otherEndpoint), []);
      assert.equal(existsSync(reloadWaitingDirectory(otherEndpoint)), false);
      assert.equal(statSync(reloadWaitingDirectory(fixture)).mode & 0o777, 0o700);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
      await otherEndpoint.cleanup();
    }
  }, 20000);

  it("retries an atomic reload publication failure without requiring the target set to change", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "running");
      const directory = reloadWaitingDirectory(fixture);
      const failures = join(fixture.directory, "publication-failures");
      const permit = join(fixture.directory, "permit-publication");
      const removalFailed = join(fixture.directory, "removal-failed");
      const preload = join(fixture.directory, "fail-publication.ts");
      writeFileSync(
        preload,
        `
import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";
const rename = fs.renameSync;
spyOn(fs, "renameSync").mockImplementation((source, target) => {
  if (dirname(String(target)) === ${JSON.stringify(directory)} && !fs.existsSync(${JSON.stringify(permit)})) {
    fs.appendFileSync(${JSON.stringify(failures)}, ".");
    throw new Error("injected publication failure");
  }
  return rename(source, target);
});
const unlink = fs.unlinkSync;
spyOn(fs, "unlinkSync").mockImplementation((path) => {
  const record = String(path);
  if (dirname(record) === ${JSON.stringify(directory)} && record.endsWith(".json")
    && fs.existsSync(${JSON.stringify(permit)}) && !fs.existsSync(${JSON.stringify(removalFailed)})) {
    fs.writeFileSync(${JSON.stringify(removalFailed)}, "");
    throw new Error("injected removal failure");
  }
  return unlink(path);
});
`,
      );
      child = startReload(fixture, [id], preload);
      await waitUntil(() => existsSync(failures) && readFileSync(failures).length >= 2);
      assert.deepEqual(waitingReloadIds(fixture), []);
      writeFileSync(permit, "");
      await waitUntil(() => waitingReloadIds(fixture).includes(id));
      assert.equal(readdirSync(directory).filter((name) => name.endsWith(".json")).length, 1);
      restartState(fixture, "target", id, "waiting-user");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.ok(existsSync(removalFailed));
      assert.deepEqual(readdirSync(directory), []);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("does not mark or replace a session created after reload all begins waiting", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      const newMetadata = join(fixture.directory, "allow-new-metadata");
      const newPhase = join(fixture.directory, "allow-new-phase");
      prepareManagedPi(fixture, { metadata: newMetadata, state: newPhase });
      writeFileSync(newMetadata, "");
      child = startReload(fixture);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));

      const created = fixture.run(["new", "--detached"]);
      assert.equal(created.status, 0, created.stderr);
      const newId = /^Pi session (\S+)\n/.exec(created.stdout)?.[1];
      assert.ok(newId && newId !== id);
      const targetPane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const newPane = fixture
        .tmux(["list-panes", "-a", "-F", "#{pane_id}"])
        .split("\n")
        .find((pane) => pane !== targetPane);
      assert.ok(newPane);
      const newPanePidQuery = ["display-message", "-p", "-t", newPane, "#{pane_pid}"];
      const originalNewPid = fixture.tmux(newPanePidQuery);
      const empty = activeList(fixture)
        .flatMap(({ empty }) => empty)
        .find((row) => row.id === newId);
      assert.ok(empty);
      renameSync(conversationFile(fixture.agentDir, fixture.cwd, newId), empty.file);

      const reloadMetadata = join(fixture.directory, "allow-reload-metadata");
      prepareManagedPi(fixture, { metadata: reloadMetadata, state: reloadMetadata, id });
      restartState(fixture, newPane, newId, "waiting-user");
      restartState(fixture, "target", id, "waiting-user");
      await waitUntil(() => reloadingIds(fixture).includes(id));
      const saved = activeList(fixture)
        .flatMap(({ sessions }) => sessions)
        .find((row) => row.id === newId);
      assert.ok(saved);
      assert.equal(saved.reloadStatus, undefined);

      writeFileSync(newPhase, "");
      writeFileSync(reloadMetadata, "");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, `reloaded ${id}\n`);
      assert.equal(fixture.tmux(newPanePidQuery), originalNewPid);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("keeps overlapping reloads independent on interruption", async () => {
    const fixture = new SessionFixture();
    let selected: ReturnType<typeof startReload> | undefined;
    let all: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      const originalPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      selected = startReload(fixture, [id]);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));

      all = startReload(fixture);
      await waitUntil(
        () => reloadRecordTargets(fixture).filter((target) => target.id === id).length === 2,
      );

      selected.kill("SIGINT");
      await selected.exited;
      assert.deepEqual(waitingReloadIds(fixture), [id]);
      all.kill("SIGKILL");
      await all.exited;
      const directory = reloadWaitingDirectory(fixture);
      const entries = readdirSync(directory).sort();
      assert.deepEqual(waitingReloadIds(fixture), []);
      assert.deepEqual(readdirSync(directory).sort(), entries);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]),
        originalPid,
      );
    } finally {
      selected?.kill();
      all?.kill();
      await Promise.all([selected?.exited, all?.exited]);
      await fixture.cleanup();
    }
  }, 20000);

  it("does not report a marker owned by a previous process with the same PID", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      child = startReload(fixture, [id]);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));
      const directory = reloadWaitingDirectory(fixture);
      const name = readdirSync(directory).find((entry) => entry.endsWith(".json"));
      assert.ok(name);
      const path = join(directory, name);
      const record = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(record.pid, child.pid);
      writeFileSync(path, JSON.stringify({ ...record, started: "0" }));
      assert.equal(child.exitCode, null);
      assert.deepEqual(waitingReloadIds(fixture), []);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("ignores a permission-denied reload owner but propagates unexpected process read errors", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const id = addManagedSession(fixture, "target", "running");
      const baseline = activeList(fixture);
      child = startReload(fixture, [id]);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));
      const ownerPath = `/proc/${child.pid}/stat`;
      child.kill("SIGKILL");
      await child.exited;

      const preload = join(fixture.directory, "fail-reload-owner-read.ts");
      writeFileSync(
        preload,
        `
import { spyOn } from "bun:test";
import * as fs from "node:fs";
const readFile = fs.readFileSync;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  if (args[0] === ${JSON.stringify(ownerPath)}) {
    throw Object.assign(new Error("injected reload owner read failure"), {
      code: process.env.PI_MUX_FIXTURE_OWNER_READ_ERROR,
    });
  }
  return Reflect.apply(readFile, fs, args);
});
`,
      );
      for (const code of ["EACCES", "EPERM", "EIO"]) {
        const result = spawnSync(
          process.execPath,
          ["run", "--preload", preload, source, "list", "--active", "--json"],
          {
            cwd: fixture.cwd,
            env: { ...fixture.env, PI_MUX_FIXTURE_OWNER_READ_ERROR: code },
            encoding: "utf8",
            timeout: 10_000,
          },
        );
        if (code === "EIO") {
          assert.equal(result.status, 1);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /injected reload owner read failure/);
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(result.stdout), baseline);
        }
      }
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("reloads another ready conversation before the first replacement publishes metadata", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const firstId = addManagedSession(fixture, "first", "waiting-user");
      const secondId = addManagedSession(fixture, "second", "running");
      const metadata = join(fixture.directory, "allow-first-publication");
      prepareManagedPi(fixture, { metadata, state: metadata, id: firstId });
      const launches = join(fixture.directory, "launches.jsonl");
      function firstPid() {
        return fixture.tmux(["display-message", "-p", "-t", "first", "#{pane_pid}"]);
      }
      const originalPid = firstPid();

      child = startReload(fixture);
      await waitUntil(() => firstPid() !== originalPid);
      restartState(fixture, "second", secondId, "waiting-user");
      await waitUntil(
        () => existsSync(launches) && readFileSync(launches, "utf8").includes(secondId),
      );
      assert.equal(fixture.tmux(["show-options", "-pqv", "-t", "first", "@pi-tmux-session"]), "");
      assert.equal(child.exitCode, null);

      writeFileSync(metadata, "");
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        result.stdout.trim().split("\n").sort(),
        [`reloaded ${firstId}`, `reloaded ${secondId}`].sort(),
      );
      const completed = activeList(fixture).flatMap(({ sessions }) => sessions);
      assert.equal(completed.length, 2);
      assert.ok(
        completed.every(({ reloadedAt }) => reloadedAt && Number.isSafeInteger(reloadedAt)),
      );
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("confirms a replacement already in progress when scanning another target fails", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      const firstId = addManagedSession(fixture, "first", "waiting-user");
      const secondId = addManagedSession(fixture, "second", "running");
      const allowPublication = join(fixture.directory, "allow-first-publication");
      const failScan = join(fixture.directory, "fail-next-scan");
      const scanFailed = join(fixture.directory, "scan-failed");
      prepareManagedPi(fixture, {
        metadata: allowPublication,
        state: allowPublication,
        id: firstId,
      });
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `if [ "$5" = -C ] && [ -f ${JSON.stringify(failScan)} ]; then
  : > ${JSON.stringify(scanFailed)}
  exit 31
fi
exec `,
        ),
      );
      function firstPid() {
        return fixture.tmux(["display-message", "-p", "-t", "first", "#{pane_pid}"]);
      }
      const originalPid = firstPid();

      child = startReload(fixture);
      await waitUntil(() => firstPid() !== originalPid);
      assert.deepEqual(waitingReloadIds(fixture), [secondId]);
      writeFileSync(failScan, "");
      await waitUntil(() => existsSync(scanFailed));
      await waitUntil(() => waitingReloadIds(fixture).length === 0);
      assert.equal(child.exitCode, null);
      writeFileSync(allowPublication, "");

      const result = await finishReload(child);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /invalid tmux control response/);
      assert.equal(result.stdout.trim(), `reloaded ${firstId}`);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("replaces a waiting pi in place and keeps the server, session, pane, and record", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const serverPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      const session = fixture.tmux(["display-message", "-p", "-t", "target", "#{session_id}"]);
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const oldPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), serverPid);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", "target", "#{session_id}"]),
        session,
      );
      assert.equal(fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]), pane);
      assert.equal(existsSync(`/proc/${oldPid}`), false);
      const newPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      assert.notEqual(newPid, oldPid);
      assert.equal(fixture.tmux(["show-options", "-gqv", "@pi-mux-generation"]), "before-restart");
      const launch = JSON.parse(
        fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-mux-launch"]),
      );
      assert.equal(launch.id, id);
      assert.equal(launch.pid, Number(newPid));
      const metadata = JSON.parse(
        Buffer.from(
          fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]),
          "base64",
        ).toString("utf8"),
      );
      assert.equal(metadata.id, launch.id);
      assert.equal(metadata.pid, launch.pid);
      assert.equal(metadata.token, launch.token);
      assert.notEqual(launch.token, fixture.launchTokenOf("target"));
      const hook = fixture.tmux(["show-options", "-gqv", "@pi-mux-snapshot"]);
      assert.ok(hook.includes(source), hook);
      assert.ok(hook.includes("snapshot"), hook);
      assert.ok(hook.includes(`PI_TMUX_SOCKET='${fixture.socket}'`), hook);
      const launched = JSON.parse(
        readFileSync(join(fixture.directory, "launches.jsonl"), "utf8").trim(),
      );
      assert.equal(launched.id, id);
      assert.equal(launched.cwd, fixture.cwd);
      assert.ok(launched.args.includes("--session"));
      assert.equal(launched.socket, fixture.socket);
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "before-restart",
        workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
      });
      const stale = fixture.run(["snapshot", "before-restart"]);
      assert.equal(stale.status, 0, stale.stderr);
      assert.deepEqual(restoreDocument(fixture).workspaces, [
        {
          cwd: fixture.cwd,
          sessions: [id],
        },
      ]);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("waits for the replacement pi to publish its own state during concurrent reloads", async () => {
    const fixture = new SessionFixture();
    let first: ReturnType<typeof startReload> | undefined;
    let second: ReturnType<typeof startReload> | undefined;
    try {
      const metadata = join(fixture.directory, "allow-metadata");
      const state = join(fixture.directory, "allow-state");
      prepareManagedPi(fixture, { metadata, state });
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      function panePid() {
        return fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      }
      const oldPid = panePid();
      const oldState = fixture.run([
        "state",
        id,
        "waiting-user",
        "--source",
        JSON.stringify({
          socket: fixture.socket,
          serverPid: Number(fixture.tmux(["display-message", "-p", "#{pid}"])),
          pane,
          pid: Number(oldPid),
          token: fixture.launchTokenOf("target"),
        }),
        "--title",
        "null",
      ]);
      assert.equal(oldState.status, 0, oldState.stderr);
      const pending = JSON.stringify({ version: 1, sessionId: id, attemptAt: Date.now() });
      fixture.tmux(["set-option", "-p", "-t", pane, "@pi_session_state_pending", pending]);

      const scans = join(fixture.directory, "second-reload-scans");
      const secondValidated = join(fixture.directory, "second-validated-unpublished-target");
      writeFileSync(scans, "");
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `case "$PI_MUX_FIXTURE_SECOND_RELOAD:$5:$*" in
  1:source-file:*) : > ${JSON.stringify(secondValidated)} ;;
  1:-C:*@pi_session_state*) printf . >> ${JSON.stringify(scans)} ;;
esac
exec `,
        ),
      );
      first = startReload(fixture, [id]);
      await waitUntil(() => panePid() !== oldPid);
      const replacementPid = panePid();
      fixture.env.PI_MUX_FIXTURE_SECOND_RELOAD = "1";
      second = startReload(fixture, [id]);
      await waitUntil(() => existsSync(secondValidated) || second?.exitCode !== null);
      assert.ok(existsSync(secondValidated), "second reload must validate before publication");
      assert.equal(fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]), "");
      writeFileSync(metadata, "");
      const firstResult = await finishReload(first);
      assert.equal(firstResult.status, 0, firstResult.stderr);
      assert.equal(firstResult.stdout.trim(), `reloaded ${id}`);

      await waitUntil(() => panePid() !== replacementPid || readFileSync(scans).length >= 2);
      assert.equal(panePid(), replacementPid, "second reload replaced pi before state publication");
      assert.equal(second.exitCode, null);
      assert.equal(fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-mux-state-source"]), "");
      assert.equal(
        fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi_session_state_pending"]),
        pending,
      );
      const firstCompletion = activeList(fixture)[0]?.sessions.find(
        (row) => row.id === id,
      )?.reloadedAt;
      assert.ok(firstCompletion && Number.isSafeInteger(firstCompletion));
      writeFileSync(state, "");
      const secondResult = await finishReload(second);
      assert.equal(secondResult.status, 0, secondResult.stderr);
      assert.equal(secondResult.stdout.trim(), `reloaded ${id}`);
      assert.notEqual(panePid(), replacementPid);
      const nextCompletion = activeList(fixture)[0]?.sessions.find(
        (row) => row.id === id,
      )?.reloadedAt;
      assert.ok(nextCompletion && nextCompletion > firstCompletion);
    } finally {
      first?.kill();
      second?.kill();
      await Promise.all([first?.exited, second?.exited]);
      await fixture.cleanup();
    }
  }, 20000);

  it.each(["normal startup", "an empty environment during startup"] as const)(
    "replaces a conversation only once when concurrent reloads waited for it to become idle with %s",
    assertConcurrentIdleReloads,
    20000,
  );

  async function assertConcurrentIdleReloads(
    startup: "normal startup" | "an empty environment during startup",
  ) {
    const fixture = new SessionFixture();
    const hideEnvironment = startup === "an empty environment during startup";
    const allowPublication = join(fixture.directory, "allow-publication");
    const replacementOwner = join(fixture.directory, "replacement-owner");
    const environmentRead = join(fixture.directory, "empty-environment-read");
    let first: ReturnType<typeof startReload> | undefined;
    let second: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(
        fixture,
        hideEnvironment ? { metadata: allowPublication, state: allowPublication } : undefined,
      );
      const id = addManagedSession(fixture, "target", "running");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      function panePid() {
        return fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      }
      const oldPid = panePid();
      const preload = hideEnvironment
        ? join(fixture.directory, "hide-replacement-environment.ts")
        : undefined;
      if (preload) {
        writeFileSync(
          preload,
          `
import { spyOn } from "bun:test";
import * as fs from "node:fs";
const readFile = fs.readFileSync;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  const path = String(args[0]);
  if (/^\\/proc\\/\\d+\\/environ$/.test(path) && path !== ${JSON.stringify(`/proc/${oldPid}/environ`)}
    && !fs.existsSync(${JSON.stringify(allowPublication)})
    && readFile(${JSON.stringify(replacementOwner)}, "utf8") !== process.env.PI_MUX_FIXTURE_RELOAD_SCAN) {
    fs.writeFileSync(${JSON.stringify(environmentRead)}, "");
    return "";
  }
  return Reflect.apply(readFile, fs, args);
});
`,
        );
      }
      const firstScans = join(fixture.directory, "first-scans");
      const secondScans = join(fixture.directory, "second-scans");
      writeFileSync(firstScans, "");
      writeFileSync(secondScans, "");
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `case "$PI_MUX_FIXTURE_RELOAD_SCAN:$5:$*" in
  1:-C:*@pi_session_state*) printf . >> ${JSON.stringify(firstScans)} ;;
  2:-C:*@pi_session_state*) printf . >> ${JSON.stringify(secondScans)} ;;
esac
exec `,
        ),
      );
      const completionWrites = join(fixture.directory, "completion-writes");
      fixture.beforeCliTmux(`if [ "$5:$6" = source-file:- ]; then
  input=$(cat)
  case "$input" in
    *${RELOAD_COMPLETION_OPTION}*) printf '%s\\n' "$input" >> ${JSON.stringify(completionWrites)} ;;
    *respawn-pane*) printf '%s' "$PI_MUX_FIXTURE_RELOAD_SCAN" > ${JSON.stringify(replacementOwner)} ;;
  esac
  printf '%s\\n' "$input" | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi`);
      fixture.env.PI_MUX_FIXTURE_RELOAD_SCAN = "1";
      first = startReload(fixture, [id], preload);
      delete fixture.env.PI_MUX_FIXTURE_RELOAD_SCAN;
      fixture.env.PI_MUX_FIXTURE_RELOAD_SCAN = "2";
      second = startReload(fixture, [id], preload);
      delete fixture.env.PI_MUX_FIXTURE_RELOAD_SCAN;
      await waitUntil(
        () => readFileSync(firstScans).length > 0 && readFileSync(secondScans).length > 0,
      );

      restartState(fixture, "target", id, "waiting-user");
      await waitUntil(() => panePid() !== oldPid);
      const replacementPid = panePid();
      if (hideEnvironment) {
        await waitUntil(() => existsSync(environmentRead));
        writeFileSync(allowPublication, "");
      }
      const [firstResult, secondResult] = await Promise.all([
        finishReload(first),
        finishReload(second),
      ]);
      assert.equal(firstResult.status, 0, firstResult.stderr);
      assert.equal(secondResult.status, 0, secondResult.stderr);
      assert.equal(firstResult.stdout.trim(), `reloaded ${id}`);
      assert.equal(secondResult.stdout.trim(), `reloaded ${id}`);
      assert.equal(panePid(), replacementPid);
      const launches = join(fixture.directory, "launches.jsonl");
      await waitUntil(() => existsSync(launches));
      assert.equal(readFileSync(launches, "utf8").trim().split("\n").length, 1);
      const completion = activeList(fixture)[0]?.sessions.find((row) => row.id === id)?.reloadedAt;
      assert.ok(completion && Number.isSafeInteger(completion));
      const writes = readFileSync(completionWrites, "utf8").trimEnd().split("\n");
      assert.equal(writes.length, 1);
      assert.match(writes[0]!, new RegExp(`:${completion}`));
    } finally {
      first?.kill();
      second?.kill();
      await Promise.all([first?.exited, second?.exited]);
      await fixture.cleanup();
    }
  }

  it("protects an unconfirmed replacement while another reload starts a different conversation", async () => {
    const fixture = new SessionFixture();
    const allowConfirmation = join(fixture.directory, "allow-confirmation");
    const confirmationBlocked = join(fixture.directory, "confirmation-blocked");
    const secondScans = join(fixture.directory, "second-scans");
    let first: ReturnType<typeof startReload> | undefined;
    let second: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const firstId = addManagedSession(fixture, "first", "waiting-user");
      const secondId = addManagedSession(fixture, "second", "waiting-user");
      const launches = join(fixture.directory, "launches.jsonl");
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `case "$PI_MUX_FIXTURE_GATE_CONFIRMATION:$5:$*" in
  2:-C:*@pi-mux-pending-restart-blocker*) printf . >> ${JSON.stringify(secondScans)} ;;
  1:list-panes:*"#{pid}"*"#{@pi-mux-launch}"*)
    : > ${JSON.stringify(confirmationBlocked)}
    while [ ! -f ${JSON.stringify(allowConfirmation)} ]; do sleep 0.01; done ;;
esac
exec `,
        ),
      );
      function firstPid() {
        return fixture.tmux(["display-message", "-p", "-t", "first", "#{pane_pid}"]);
      }

      fixture.env.PI_MUX_FIXTURE_GATE_CONFIRMATION = "1";
      first = startReload(fixture, [firstId]);
      delete fixture.env.PI_MUX_FIXTURE_GATE_CONFIRMATION;
      await waitUntil(
        () =>
          existsSync(confirmationBlocked) &&
          existsSync(launches) &&
          readFileSync(launches, "utf8").includes(firstId),
      );
      const replacementPid = firstPid();
      assert.deepEqual(waitingReloadIds(fixture), []);
      assert.deepEqual(reloadingIds(fixture), [firstId]);

      fixture.env.PI_MUX_FIXTURE_GATE_CONFIRMATION = "2";
      writeFileSync(secondScans, "");
      second = startReload(fixture);
      await waitUntil(() => readFileSync(launches, "utf8").includes(secondId));
      const scansAfterSecondLaunch = readFileSync(secondScans).length;
      await waitUntil(
        () =>
          firstPid() !== replacementPid ||
          readFileSync(secondScans).length >= scansAfterSecondLaunch + 2,
      );
      assert.equal(firstPid(), replacementPid);
      assert.equal(first.exitCode, null);

      writeFileSync(allowConfirmation, "");
      const [firstResult, secondResult] = await Promise.all([
        finishReload(first),
        finishReload(second),
      ]);
      assert.equal(firstResult.status, 0, firstResult.stderr);
      assert.equal(firstResult.stdout.trim(), `reloaded ${firstId}`);
      assert.equal(secondResult.status, 0, secondResult.stderr);
      assert.deepEqual(
        secondResult.stdout.trim().split("\n").sort(),
        [`reloaded ${firstId}`, `reloaded ${secondId}`].sort(),
      );
      assert.deepEqual(waitingReloadIds(fixture), []);
    } finally {
      writeFileSync(allowConfirmation, "");
      first?.kill();
      second?.kill();
      await Promise.all([first?.exited, second?.exited]);
      await fixture.cleanup();
    }
  }, 20000);

  it("reports a failed respawn without announcing a reload", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const oldPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      const wrapper = join(fixture.directory, "bin/tmux");
      writeFileSync(
        wrapper,
        readFileSync(wrapper, "utf8").replace(
          "exec ",
          `input=$(cat)
case "$*$input" in
  *PI_MUX_RELOAD_SERVER_CHANGED*) echo "respawn-pane: fixture refusal" >&2; exit 1 ;;
esac
printf '%s' "$input" | ${JSON.stringify(realTmux)} "$@"
exit $?
exec `,
        ),
      );

      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(`reload ${id}:`), result.stderr);
      assert.match(result.stderr, /respawn-pane: fixture refusal/);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]), oldPid);
      assert.deepEqual(readdirSync(join(dirname(fixture.socket), INITIAL_REQUEST_DIRECTORY)), []);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  for (const remainOnExit of ["on", "off"]) {
    it(`removes the environment file when the replacement exits before claiming it (remain-on-exit ${remainOnExit})`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "waiting-user");
        fixture.plainSession("control");
        const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
        appendFileSync(
          join(fixture.directory, "home/.config/tmux/pi.conf"),
          `set -g remain-on-exit ${remainOnExit}\n`,
        );
        fixture.beforeCliTmux(`if [ "$5" = source-file ] && [ "$6" = - ]; then
  sed 's/claim-reload/claim-reload-fixture-failure/' | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi`);
        const result = await finishReload(startReload(fixture, [id]));
        assert.equal(result.status, 2, result.stderr);
        assert.match(result.stderr, /pi exited before reload was recorded/);
        const panes = fixture
          .tmux(["list-panes", "-a", "-F", "#{pane_id}|#{pane_dead}"])
          .split("\n");
        if (remainOnExit === "on") assert.ok(panes.includes(`${pane}|1`));
        else assert.ok(!panes.some((row) => row.startsWith(`${pane}|`)));
        assert.deepEqual(readdirSync(join(dirname(fixture.socket), INITIAL_REQUEST_DIRECTORY)), []);
      } finally {
        await fixture.cleanup();
      }
    }, 20000);
  }

  for (const { startup, launch } of [
    { startup: "ready", launch: "managed" },
    { startup: "accepted", launch: "managed" },
    { startup: "accepted", launch: "ticket dispatch" },
  ]) {
    it(`waits for startup input proof even with waiting-user and startup ${startup} for ${launch} with an initial request`, async () => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startReload> | undefined;
      try {
        prepareManagedPi(fixture);
        const id =
          launch === "managed"
            ? addManagedSession(fixture, "target", "waiting-user")
            : addUnmanagedSession(fixture, "target", "waiting-user");
        const [pane, pid, serverPid] = fixture
          .tmux(["display-message", "-p", "-t", "target", "#{pane_id}:#{pane_pid}:#{pid}"])
          .split(":");
        const raw = fixture.tmux(["show-options", "-pqv", "-t", "target", "@pi-tmux-session"]);
        const metadata = JSON.parse(Buffer.from(raw, "base64").toString());
        if (launch === "managed") {
          fixture.tmux([
            "set-option",
            "-p",
            "-t",
            "target",
            "@pi-mux-launch",
            JSON.stringify({ id, pid: Number(pid), token: metadata.token, request: true }),
          ]);
        } else {
          fixture.tmux(["set-environment", "-t", "target", "TICKET_DISPATCH_ROLE", "pi"]);
          assert.equal(
            fixture.tmux(["show-options", "-pqv", "-t", "target", "@pi-mux-launch"]),
            "",
          );
        }
        fixture.tmux([
          "set-option",
          "-p",
          "-t",
          "target",
          "@pi-tmux-session",
          Buffer.from(
            JSON.stringify({ ...metadata, startup, reloadReadiness: "pending" }),
          ).toString("base64"),
        ]);
        const before = readFileSync(restoreFile(fixture), "utf8");
        const scans = join(fixture.directory, "reload-scans");
        writeFileSync(scans, "");
        fixture.beforeCliTmux(`case "$5:$*" in
  list-panes:*'#{@pi-mux-launch}'*'#{@pi-mux-reload-managed}'*) printf . >> ${JSON.stringify(scans)} ;;
esac`);

        child = startReload(fixture, [id]);
        await waitUntil(() => readFileSync(scans).length >= 4 || child?.exitCode !== null);
        assert.equal(child.exitCode, null);
        assert.equal(fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]), pid);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
        assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);

        const notification = fixture.run([
          "state",
          id,
          "--startup-input-drained",
          "--source",
          JSON.stringify({
            socket: fixture.socket,
            serverPid: Number(serverPid),
            pane,
            pid: Number(pid),
            token: metadata.token,
          }),
        ]);
        assert.equal(notification.status, 0, notification.stderr);
        assert.equal(notification.stdout.trim(), "PI_MUX_STARTUP_INPUT_DRAINED");
        await waitUntil(() => child?.exitCode !== null);
        const result = await finishReload(child);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), `reloaded ${id}`);
        const [nextPane, nextPid] = fixture
          .tmux(["display-message", "-p", "-t", "target", "#{pane_id}:#{pane_pid}"])
          .split(":");
        assert.equal(nextPane, pane);
        assert.notEqual(nextPid, pid);
      } finally {
        child?.kill();
        await child?.exited;
        await fixture.cleanup();
      }
    }, 20_000);
  }

  for (const reloadReadiness of [undefined, "ready"]) {
    it(`reloads a waiting-user pi with legacy startup ready and ${reloadReadiness ? "invalid" : "missing"} reload proof when the launch carried no initial request`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "waiting-user");
        addManagedSession(fixture, "sibling", "waiting-user");
        const format = "#{pane_pid}\t#{@pi-tmux-session}";
        const lookup = ["display-message", "-p", "-t", "target", format];
        const [pid, raw] = fixture.tmux(lookup).split("\t");
        const metadata = JSON.parse(Buffer.from(raw!, "base64").toString());
        const legacy = Buffer.from(JSON.stringify({ ...metadata, reloadReadiness })).toString(
          "base64",
        );
        fixture.tmux(["set-option", "-p", "-t", "target", "@pi-tmux-session", legacy]);
        const siblingLookup = ["display-message", "-p", "-t", "sibling", format];
        const siblingBefore = fixture.tmux(siblingLookup);

        const listed = fixture.run(["list", "--active", "--json"]);
        assert.equal(listed.status, 0, listed.stderr);
        const target = JSON.parse(listed.stdout)[0].sessions.find(
          (session: { id: string }) => session.id === id,
        );
        assert.ok(target);
        assert.equal(Object.hasOwn(target, "reloadReadiness"), false);
        const result = fixture.run(["reload", id]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), `reloaded ${id}`);
        const [nextPid, next] = fixture.tmux(lookup).split("\t");
        assert.notEqual(nextPid, pid);
        assert.equal(
          JSON.parse(Buffer.from(next!, "base64").toString()).reloadReadiness,
          "drained",
        );
        assert.equal(fixture.tmux(siblingLookup), siblingBefore);
        const launches = readFileSync(join(fixture.directory, "launches.jsonl"), "utf8");
        assert.deepEqual(
          launches
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line).id),
          [id],
        );
      } finally {
        await fixture.cleanup();
      }
    }, 20_000);

    it(`excludes a waiting-user pi with legacy startup ready and ${reloadReadiness ? "invalid" : "missing"} reload proof when the launch carried an initial request`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "target", "waiting-user");
        addManagedSession(fixture, "sibling", "waiting-user");
        const format = "#{pane_pid}\t#{@pi-tmux-session}";
        const lookup = ["display-message", "-p", "-t", "target", format];
        const [pid, raw] = fixture.tmux(lookup).split("\t");
        const metadata = JSON.parse(Buffer.from(raw!, "base64").toString());
        const legacy = Buffer.from(JSON.stringify({ ...metadata, reloadReadiness })).toString(
          "base64",
        );
        fixture.tmux(["set-option", "-p", "-t", "target", "@pi-tmux-session", legacy]);
        fixture.tmux([
          "set-option",
          "-p",
          "-t",
          "target",
          "@pi-mux-launch",
          JSON.stringify({ id, pid: Number(pid), token: metadata.token, request: true }),
        ]);
        const siblingLookup = ["display-message", "-p", "-t", "sibling", format];
        const siblingBefore = fixture.tmux(siblingLookup);
        const before = readFileSync(restoreFile(fixture), "utf8");

        const listed = fixture.run(["list", "--active", "--json"]);
        assert.equal(listed.status, 0, listed.stderr);
        const target = JSON.parse(listed.stdout)[0].sessions.find(
          (session: { id: string }) => session.id === id,
        );
        assert.ok(target);
        assert.equal(Object.hasOwn(target, "reloadReadiness"), false);
        const result = fixture.run(["reload", id]);
        assert.equal(result.status, 2, result.stderr);
        assert.match(result.stderr, /Missing or invalid proof that pi drained its startup input/);
        assert.ok(result.stderr.includes(`reload ${id}:`), result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(fixture.tmux(lookup), `${pid}\t${legacy}`);
        assert.equal(fixture.tmux(siblingLookup), siblingBefore);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
        assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
      } finally {
        await fixture.cleanup();
      }
    }, 20_000);
  }

  for (const state of ["waiting-approval", "running", "compacting", "unknown", "unpublished"]) {
    it(`waits for a ${state} pi and replaces it when it becomes ready`, async () => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startReload> | undefined;
      try {
        prepareManagedPi(fixture);
        const id = addManagedSession(fixture, "blocked", state);
        const pid = Number(fixture.tmux(["display-message", "-p", "-t", "blocked", "#{pane_pid}"]));
        const pane = fixture.tmux(["display-message", "-p", "-t", "blocked", "#{pane_id}"]);
        if (state === "unpublished")
          fixture.tmux(["set-option", "-pu", "-t", pane, "@pi_session_state"]);
        child = startReload(fixture);
        await Bun.sleep(250);
        assert.equal(child.exitCode, null);
        assert.equal(existsSync(`/proc/${pid}`), true);
        const serverPid = Number(fixture.tmux(["display-message", "-p", "#{pid}"]));
        const origin = {
          socket: fixture.socket,
          serverPid,
          pane,
          pid,
          token: fixture.launchTokenOf("blocked"),
        };
        for (const phase of state === "waiting-approval"
          ? ["running", "waiting-user"]
          : ["waiting-user"]) {
          let notified = fixture.run([
            "state",
            id,
            phase,
            "--source",
            JSON.stringify(origin),
            "--title",
            "null",
          ]);
          for (let attempt = 0; notified.status === 75 && attempt < 100; attempt++) {
            await Bun.sleep(50);
            notified = fixture.run([
              "state",
              id,
              phase,
              "--source",
              JSON.stringify(origin),
              "--title",
              "null",
            ]);
          }
          assert.equal(notified.status, 0, notified.stderr);
          if (phase === "running") {
            await Bun.sleep(150);
            assert.equal(child.exitCode, null);
            assert.equal(existsSync(`/proc/${pid}`), true);
          }
        }
        const result = await finishReload(child);
        child = undefined;
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout.trim(), `reloaded ${id}`);
        assert.equal(existsSync(`/proc/${pid}`), false);
      } finally {
        child?.kill();
        if (child) await child.exited;
        await fixture.cleanup();
      }
    }, 20000);
  }

  it("waits when a running notification is deferred during the replacement window", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const pid = Number(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]));
      const serverPid = Number(fixture.tmux(["display-message", "-p", "#{pid}"]));
      const origin = {
        socket: fixture.socket,
        serverPid,
        pane,
        pid,
        token: fixture.launchTokenOf("target"),
      };
      const notification = [
        process.execPath,
        "run",
        source,
        "state",
        id,
        "running",
        "--source",
        JSON.stringify(origin),
        "--title",
        "null",
      ]
        .map((arg) => JSON.stringify(arg))
        .join(" ");
      const wrapper = join(fixture.directory, "bin/tmux");
      const before = readFileSync(wrapper, "utf8");
      const injected = join(fixture.directory, "injected-status");
      writeFileSync(
        wrapper,
        before.replace(
          "exec ",
          `if [ "$5" = source-file ] && [ "$6" = - ] && [ ! -e ${JSON.stringify(injected + ".started")} ]; then\n  : > ${JSON.stringify(injected + ".started")}\n  ${notification} > ${JSON.stringify(injected + ".stdout")} 2> ${JSON.stringify(injected + ".stderr")} </dev/null\n  printf '%s' "$?" > ${JSON.stringify(injected)}\nfi\nexec `,
        ),
      );
      child = startReload(fixture);
      await waitUntil(() => existsSync(injected));
      assert.equal(
        readFileSync(injected, "utf8"),
        "75",
        readFileSync(injected + ".stderr", "utf8"),
      );
      await Bun.sleep(150);
      assert.equal(child.exitCode, null);
      assert.equal(existsSync(`/proc/${pid}`), true);
      let notified = fixture.run([
        "state",
        id,
        "waiting-user",
        "--source",
        JSON.stringify(origin),
        "--title",
        "null",
      ]);
      for (let attempt = 0; notified.status === 75 && attempt < 100; attempt++) {
        await Bun.sleep(50);
        notified = fixture.run([
          "state",
          id,
          "waiting-user",
          "--source",
          JSON.stringify(origin),
          "--title",
          "null",
        ]);
      }
      assert.equal(notified.status, 0, notified.stderr);
      const result = await finishReload(child);
      child = undefined;
      assert.equal(result.status, 0, result.stderr);
      assert.equal(existsSync(`/proc/${pid}`), false);
      assert.deepEqual(restoreDocument(fixture).workspaces, [
        {
          cwd: fixture.cwd,
          sessions: [id],
        },
      ]);
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("waits when a waiting-approval notification lands in the replacement window without writing the veto", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const pid = Number(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]));
      const serverPid = Number(fixture.tmux(["display-message", "-p", "#{pid}"]));
      const origin = {
        socket: fixture.socket,
        serverPid,
        pane,
        pid,
        token: fixture.launchTokenOf("target"),
      };
      const notification = [
        process.execPath,
        "run",
        source,
        "state",
        id,
        "waiting-approval",
        "--source",
        JSON.stringify(origin),
        "--title",
        "null",
      ]
        .map((arg) => JSON.stringify(arg))
        .join(" ");
      const wrapper = join(fixture.directory, "bin/tmux");
      const before = readFileSync(wrapper, "utf8");
      const injected = join(fixture.directory, "injected-status");
      writeFileSync(
        wrapper,
        before.replace(
          "exec ",
          `if [ "$5" = source-file ] && [ "$6" = - ] && [ ! -e ${JSON.stringify(injected + ".started")} ]; then\n  : > ${JSON.stringify(injected + ".started")}\n  ${notification} > ${JSON.stringify(injected + ".stdout")} 2> ${JSON.stringify(injected + ".stderr")} </dev/null\n  printf '%s' "$?" > ${JSON.stringify(injected)}\nfi\nexec `,
        ),
      );
      child = startReload(fixture, [id]);
      await waitUntil(() => existsSync(injected));
      assert.equal(readFileSync(injected, "utf8"), "0", readFileSync(injected + ".stderr", "utf8"));
      await Bun.sleep(150);
      assert.equal(child.exitCode, null);
      assert.equal(existsSync(`/proc/${pid}`), true);
      let notified = fixture.run([
        "state",
        id,
        "waiting-user",
        "--source",
        JSON.stringify(origin),
        "--title",
        "null",
      ]);
      for (let attempt = 0; notified.status === 75 && attempt < 100; attempt++) {
        await Bun.sleep(50);
        notified = fixture.run([
          "state",
          id,
          "waiting-user",
          "--source",
          JSON.stringify(origin),
          "--title",
          "null",
        ]);
      }
      assert.equal(notified.status, 0, notified.stderr);
      const result = await finishReload(child);
      child = undefined;
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.equal(existsSync(`/proc/${pid}`), false);
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("keeps the restore record and reports a conversation whose pi exits immediately", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      const serverPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, new RegExp(id));
      assert.equal(result.stdout.trim(), "");
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), serverPid);
      const snapshot = fixture.run(["snapshot"]);
      assert.equal(snapshot.status, 0, snapshot.stderr);
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "before-restart",
        workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
      });
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it.each([
    "ESRCH",
    "EACCES on a zombie process",
    "EACCES on a live process",
    "EACCES on a live process with a hidden stat file",
  ] as const)(
    "classifies a starting pane's environment read failure: %s",
    async (scenario) => {
      const fixture = new SessionFixture();
      let child: ReturnType<typeof startReload> | undefined;
      try {
        prepareManagedPi(fixture);
        const targetId = addManagedSession(fixture, "target", "running");
        const remainingId = addManagedSession(fixture, "remaining", "running");
        const targetPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
        const code = scenario === "ESRCH" ? "ESRCH" : "EACCES";
        const injectZombie = scenario === "EACCES on a zombie process";
        const hideStat = scenario === "EACCES on a live process with a hidden stat file";
        const message = `${code}: cannot read the starting pane's environment`;
        const preload = join(fixture.directory, "fail-starting-pane-environment.ts");
        writeFileSync(
          preload,
          `
import { spyOn } from "bun:test";
import * as fs from "node:fs";
const readFile = fs.readFileSync;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  if (args[0] === ${JSON.stringify(`/proc/${targetPid}/environ`)}) {
    throw Object.assign(new Error(${JSON.stringify(message)}), { code: ${JSON.stringify(code)} });
  }
  if (args[0] === ${JSON.stringify(`/proc/${targetPid}/stat`)}) {
    if (${hideStat}) throw Object.assign(new Error("Process stat is hidden"), { code: "ENOENT" });
    if (${injectZombie}) {
      const stat = readFile(args[0], "utf8");
      const stateIndex = stat.lastIndexOf(")") + 2;
      return stat.slice(0, stateIndex) + "Z" + stat.slice(stateIndex + 1);
    }
  }
  return Reflect.apply(readFile, fs, args);
});
`,
        );
        child = startReload(fixture, [], preload);
        await waitUntil(() => waitingReloadIds(fixture).includes(targetId));
        fixture.tmux([
          "set-option",
          "-p",
          "-t",
          "target",
          "@pi-mux-launch",
          JSON.stringify({
            id: targetId,
            pid: Number(targetPid),
            token: fixture.launchTokenOf("target"),
          }),
          ";",
          "set-option",
          "-pu",
          "-t",
          "target",
          "@pi-tmux-session",
        ]);
        await waitUntil(
          () =>
            child?.exitCode !== null ||
            !reloadRecordTargets(fixture).some(({ id }) => id === targetId),
        );
        restartState(fixture, "remaining", remainingId, "waiting-user");

        const result = await finishReload(child);
        if (code === "EACCES" && !injectZombie) {
          assert.ok(fixtureProcessIsAlive(Number(targetPid)));
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stderr.trim(), `pi-mux: ${message}`);
          assert.equal(result.stdout, "");
        } else {
          assert.equal(result.status, 2, result.stderr);
          assert.equal(result.stderr.trim(), `pi-mux: reload ${targetId}: The pi is not running`);
          assert.equal(result.stdout.trim(), `reloaded ${remainingId}`);
        }
      } finally {
        child?.kill();
        await child?.exited;
        await fixture.cleanup();
      }
    },
    20000,
  );

  it("restores the saved set when no server exists", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, id);
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "previous",
          workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
        }),
      );
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 0, result.stderr);
      assert.notEqual(restoreDocument(fixture).generation, "previous");
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("rejects reload from inside the dedicated server before replacing pi", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "target", "waiting-user");
      const before = readFileSync(restoreFile(fixture), "utf8");
      const panePid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      fixture.env.TMUX = `${fixture.socket},123,0`;
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /outside/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]), panePid);
    } finally {
      await fixture.cleanup();
    }
  });

  it("hides a live reload marker after a server generation change and rejects the reload", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "running");
      child = startReload(fixture);
      await waitUntil(() => waitingReloadIds(fixture).includes(id));
      child.kill("SIGSTOP");
      const pid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "replacement"]);
      assert.equal(child.exitCode, null);
      assert.deepEqual(waitingReloadIds(fixture), []);
      child.kill("SIGCONT");
      assert.equal(await child.exited, 1);
      assert.match(await new Response(child.stderr).text(), /server changed/);
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), pid);
    } finally {
      child?.kill("SIGCONT");
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("reloads temporary and unsaved pi while preserving their state", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const temporaryId = randomUUID();
      const temporaryFile = conversationFile(fixture.agentDir, fixture.cwd, temporaryId);
      fixture.piSession("temporary", {
        id: temporaryId,
        file: temporaryFile,
        temporary: true,
        reloadReadiness: "drained",
      });
      restartState(fixture, "temporary", temporaryId, "waiting-user");
      const emptyId = randomUUID();
      fixture.piSession("empty", {
        id: emptyId,
        file: join(fixture.directory, "unsaved.jsonl"),
        reloadReadiness: "drained",
      });
      restartState(fixture, "empty", emptyId, "waiting-user");
      const oldPids = fixture.tmux(["list-panes", "-a", "-F", "#{pane_pid}"]).split("\n");
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        oldPids.some((entry) => existsSync(`/proc/${entry}`)),
        false,
      );
      const launched = readFileSync(join(fixture.directory, "launches.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        launched.map(({ id: launchedId }) => launchedId).sort(),
        [emptyId, id, temporaryId].sort(),
      );
      assert.ok(
        launched
          .find(({ id: launchedId }) => launchedId === temporaryId)
          .args.includes("--session"),
      );
      assert.ok(
        launched.find(({ id: launchedId }) => launchedId === emptyId).args.includes("--session-id"),
      );
      const listed = JSON.parse(fixture.run(["list", "--active", "--json"]).stdout);
      assert.equal(listed.length, 1);
      assert.deepEqual(
        listed[0].sessions.map((entry: { id: string }) => entry.id).sort(),
        [id, temporaryId].sort(),
      );
      assert.equal(
        listed[0].sessions.find((entry: { id: string }) => entry.id === temporaryId)?.temporary,
        true,
      );
      assert.deepEqual(
        listed[0].empty.map((entry: { id: string }) => entry.id),
        [emptyId],
      );
      assert.deepEqual(
        restoreDocument(fixture).workspaces[0]!.sessions.sort(),
        [emptyId, id].sort(),
      );
      assert.equal(
        fixture.tmux(["show-environment", "-t", "temporary", "PI_TMUX_TEMPORARY"]),
        `PI_TMUX_TEMPORARY=${temporaryId}`,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("reports duplicate conversation IDs and keeps reloading the rest", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const readyId = addManagedSession(fixture, "ready", "waiting-user");
      const duplicateId = randomUUID();
      const duplicateFile = conversationFile(fixture.agentDir, fixture.cwd, duplicateId);
      fixture.piSession("duplicate-a", { id: duplicateId, file: duplicateFile });
      fixture.piSession("duplicate-b", { id: duplicateId, file: duplicateFile });
      restartState(fixture, "duplicate-a", duplicateId, "waiting-user");
      restartState(fixture, "duplicate-b", duplicateId, "waiting-user");
      const duplicatePids = [
        fixture.tmux(["display-message", "-p", "-t", "duplicate-a", "#{pane_pid}"]),
        fixture.tmux(["display-message", "-p", "-t", "duplicate-b", "#{pane_pid}"]),
      ];
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, new RegExp(duplicateId));
      assert.match(result.stderr, /Multiple pi processes/);
      assert.equal(result.stdout.trim(), `reloaded ${readyId}`);
      assert.equal(
        duplicatePids.every((entry) => existsSync(`/proc/${entry}`)),
        true,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("leaves unmanaged panes untouched and completes without targets", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("plain");
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      const plainPid = fixture.tmux(["display-message", "-p", "-t", "plain", "#{pane_pid}"]);
      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(existsSync(`/proc/${plainPid}`), true);
      assert.match(fixture.tmux(["list-sessions", "-F", "#{session_name}"]), /plain/);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("replaces only the targeted conversation and leaves a busy sibling untouched", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const targetId = addManagedSession(fixture, "target", "waiting-user");
      const siblingId = addManagedSession(fixture, "sibling", "running");
      const siblingPane = fixture.tmux(["display-message", "-p", "-t", "sibling", "#{pane_id}"]);
      const siblingPid = fixture.tmux(["display-message", "-p", "-t", "sibling", "#{pane_pid}"]);
      const targetPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      const result = await finishReload(startReload(fixture, [targetId]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${targetId}`);
      assert.equal(existsSync(`/proc/${targetPid}`), false);
      assert.equal(existsSync(`/proc/${siblingPid}`), true);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", "sibling", "#{pane_pid}"]),
        siblingPid,
      );
      assert.deepEqual(
        JSON.parse(fixture.tmux(["show-options", "-pqv", "-t", siblingPane, "@pi_session_state"])),
        { version: 1, sessionId: siblingId, state: "running" },
      );
      const snapshot = restoreDocument(fixture);
      assert.equal(snapshot.generation, "before-restart");
      assert.deepEqual(snapshot.workspaces[0]!.sessions.sort(), [siblingId, targetId].sort());
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("waits for the targeted conversation when it is busy", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "running");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const pid = Number(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]));
      child = startReload(fixture, [id]);
      await Bun.sleep(250);
      assert.equal(child.exitCode, null);
      assert.equal(existsSync(`/proc/${pid}`), true);
      const serverPid = Number(fixture.tmux(["display-message", "-p", "#{pid}"]));
      const origin = {
        socket: fixture.socket,
        serverPid,
        pane,
        pid,
        token: fixture.launchTokenOf("target"),
      };
      let notified = fixture.run([
        "state",
        id,
        "waiting-user",
        "--source",
        JSON.stringify(origin),
        "--title",
        "null",
      ]);
      for (let attempt = 0; notified.status === 75 && attempt < 100; attempt++) {
        await Bun.sleep(50);
        notified = fixture.run([
          "state",
          id,
          "waiting-user",
          "--source",
          JSON.stringify(origin),
          "--title",
          "null",
        ]);
      }
      assert.equal(notified.status, 0, notified.stderr);
      const result = await finishReload(child);
      child = undefined;
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.equal(existsSync(`/proc/${pid}`), false);
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("rejects a targeted reload without a server and preserves the restore record", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const targetId = randomUUID();
      const siblingId = randomUUID();
      for (const id of [targetId, siblingId]) conversationFile(fixture.agentDir, fixture.cwd, id);
      const snapshot = {
        version: 1,
        generation: "before-restart",
        workspaces: [{ cwd: fixture.cwd, sessions: [targetId, siblingId] }],
      };
      writeFileSync(restoreFile(fixture), JSON.stringify(snapshot));

      const targeted = await finishReload(startReload(fixture, [targetId]));
      assert.equal(targeted.status, 1);
      assert.ok(targeted.stderr.includes(targetId));
      assert.match(targeted.stderr, /dedicated server is not running/);
      assert.equal(targeted.stdout, "");
      assert.equal(existsSync(fixture.socket), false);
      assert.deepEqual(restoreDocument(fixture), snapshot);

      const all = await finishReload(startReload(fixture));
      assert.equal(all.status, 0, all.stderr);
      assert.ok(existsSync(fixture.socket));
      assert.deepEqual(
        restoreDocument(fixture).workspaces[0]!.sessions.sort(),
        [siblingId, targetId].sort(),
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("does not start a new server when the original exits after target validation", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const before = readFileSync(restoreFile(fixture), "utf8");
      fixture.beforeCliTmux(`if [ "$5" = start-server ] || [ "$5" = source-file ]; then
  ${JSON.stringify(realTmux)} -S "$2" kill-server || exit 1
  rm -f "$2"
fi`);

      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 1);
      assert.match(result.stderr, /tmux source-file failed/);
      assert.equal(result.stdout, "");
      assert.equal(existsSync(fixture.socket), false);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("rejects a targeted conversation that is not running", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const stoppedId = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, stoppedId);
      addManagedSession(fixture, "target", "waiting-user");
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "before-restart",
          workspaces: [{ cwd: fixture.cwd, sessions: [stoppedId] }],
        }),
      );
      const targetPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      const result = await finishReload(startReload(fixture, [stoppedId]));
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(stoppedId));
      assert.match(result.stderr, /not running/);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]),
        targetPid,
      );
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "before-restart",
        workspaces: [{ cwd: fixture.cwd, sessions: [stoppedId] }],
      });
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects an unknown targeted conversation ID", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      addManagedSession(fixture, "target", "waiting-user");
      const unknownId = randomUUID();
      const before = readFileSync(restoreFile(fixture), "utf8");
      const targetPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      const result = await finishReload(startReload(fixture, [unknownId]));
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp(unknownId));
      assert.match(result.stderr, /Session not found/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]),
        targetPid,
      );
    } finally {
      await fixture.cleanup();
    }
  });

  it("reports duplicate panes of the targeted conversation", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const duplicateId = randomUUID();
      const duplicateFile = conversationFile(fixture.agentDir, fixture.cwd, duplicateId);
      fixture.piSession("duplicate-a", { id: duplicateId, file: duplicateFile });
      fixture.piSession("duplicate-b", { id: duplicateId, file: duplicateFile });
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, "duplicate-a", duplicateId, "waiting-user");
      restartState(fixture, "duplicate-b", duplicateId, "waiting-user");
      const duplicatePids = [
        fixture.tmux(["display-message", "-p", "-t", "duplicate-a", "#{pane_pid}"]),
        fixture.tmux(["display-message", "-p", "-t", "duplicate-b", "#{pane_pid}"]),
      ];
      const result = await finishReload(startReload(fixture, [duplicateId]));
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, new RegExp(duplicateId));
      assert.match(result.stderr, /Multiple pi processes/);
      assert.equal(result.stdout.trim(), "");
      assert.equal(
        duplicatePids.every((entry) => existsSync(`/proc/${entry}`)),
        true,
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("replaces a ready pi whose tmux session has no management environment", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addUnmanagedSession(fixture, "target", "waiting-user");
      const serverPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      const session = fixture.tmux(["display-message", "-p", "-t", "target", "#{session_id}"]);
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const oldPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);

      const result = await finishReload(startReload(fixture));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), serverPid);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{session_id}"]), session);
      assert.equal(existsSync(`/proc/${oldPid}`), false);
      const newPid = fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      assert.notEqual(newPid, oldPid);
      const launch = JSON.parse(
        fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-mux-launch"]),
      );
      assert.equal(launch.id, id);
      assert.equal(launch.pid, Number(newPid));
      const metadata = JSON.parse(
        Buffer.from(
          fixture.tmux(["show-options", "-pqv", "-t", pane, "@pi-tmux-session"]),
          "base64",
        ).toString("utf8"),
      );
      assert.equal(metadata.id, id);
      assert.equal(metadata.token, launch.token);
      assert.equal(
        fixture.tmux(["show-environment", "-t", session, "PI_TMUX_SESSION_ID"]),
        `PI_TMUX_SESSION_ID=${id}`,
      );
      assert.deepEqual(restoreDocument(fixture), {
        version: 1,
        generation: "before-restart",
        workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
      });
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("targets a ready pi without management environment by conversation ID", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addUnmanagedSession(fixture, "target", "waiting-user");
      const oldPid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);

      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.equal(existsSync(`/proc/${oldPid}`), false);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("replaces only the target pane and keeps a sibling pi in the same tmux session", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const siblingId = randomUUID();
      const sibling = fixture.unmanagedPiSession("shared", {
        id: siblingId,
        file: conversationFile(fixture.agentDir, fixture.cwd, siblingId),
      });
      fixture.tmux(["set-environment", "-t", sibling.session, "PI_TMUX_SESSION_ID", siblingId]);
      fixture.tmux(["set-environment", "-t", sibling.session, "FIXTURE_SIBLING_ENV", "keep"]);
      fixture.tmux(["set-environment", "-t", sibling.session, "TICKET_DISPATCH_ID", "sibling"]);
      fixture.tmux(["set-environment", "-g", "FIXTURE_OLD_GLOBAL", "exclude"]);
      fixture.env.FIXTURE_NEW_ENV = "quotes ' \" ; #{pid} $HOME\r\n次の行";
      fixture.env.FIXTURE_EMPTY = "";
      fixture.tmux(["set-option", "-g", "default-terminal", "screen-256color"]);
      const oldSessionEnvironment = fixture.tmux(["show-environment", "-t", sibling.session]);
      const targetId = randomUUID();
      const { pane: targetPane } = fixture.piWindow(sibling.session, {
        id: targetId,
        file: conversationFile(fixture.agentDir, fixture.cwd, targetId),
        reloadReadiness: "drained",
        command: ["/usr/bin/env", "TICKET_DISPATCH_ID=target", "/bin/sleep", "300"],
      });
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", targetPane, "#{window_active}"]),
        "0",
      );
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, targetPane, targetId, "waiting-user");
      restartState(fixture, sibling.pane, siblingId, "running");
      const serverPid = fixture.tmux(["display-message", "-p", "#{pid}"]);
      const targetPid = fixture.tmux(["display-message", "-p", "-t", targetPane, "#{pane_pid}"]);

      const result = await finishReload(startReload(fixture, [targetId]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${targetId}`);
      assert.equal(existsSync(`/proc/${targetPid}`), false);
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", sibling.pane, "#{pane_pid}"]),
        sibling.pid,
      );
      assert.deepEqual(
        JSON.parse(fixture.tmux(["show-options", "-pqv", "-t", sibling.pane, "@pi_session_state"])),
        { version: 1, sessionId: siblingId, state: "running" },
      );
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", targetPane, "#{session_id}"]),
        sibling.session,
      );
      assert.equal(fixture.tmux(["display-message", "-p", "#{pid}"]), serverPid);
      assert.equal(
        fixture.tmux(["show-environment", "-t", sibling.session]),
        oldSessionEnvironment,
      );
      const replacementPid = fixture.tmux([
        "display-message",
        "-p",
        "-t",
        targetPane,
        "#{pane_pid}",
      ]);
      const environment = readFileSync(`/proc/${replacementPid}/environ`, "utf8").split("\0");
      assert.ok(environment.includes(`FIXTURE_NEW_ENV=${fixture.env.FIXTURE_NEW_ENV}`));
      assert.ok(environment.includes("FIXTURE_EMPTY="));
      assert.ok(
        environment.includes(`TMUX=${fixture.socket},${serverPid},${sibling.session.slice(1)}`),
      );
      assert.ok(environment.includes(`TMUX_PANE=${targetPane}`));
      assert.ok(environment.includes("TERM=screen-256color"));
      assert.ok(environment.includes(`PI_TMUX_SESSION_ID=${targetId}`));
      assert.ok(environment.includes("TICKET_DISPATCH_ID=target"));
      assert.equal(
        environment.some((entry) => /^FIXTURE_(SIBLING_ENV|OLD_GLOBAL)=/.test(entry)),
        false,
      );
      fixture.tmux(["set-option", "-gu", `@pi-mux-restoring-${targetId}`]);
      const snapshot = fixture.run(["snapshot", "before-restart"]);
      assert.equal(snapshot.status, 0, snapshot.stderr);
      assert.deepEqual(
        restoreDocument(fixture).workspaces[0]!.sessions.sort(),
        [siblingId, targetId].sort(),
      );
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("reloads from source and compiled under dash without loading the Pi workspace preload", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const cwd = join(fixture.cwd, "displaced #{pid}");
      mkdirSync(cwd);
      const preloadMarker = join(cwd, "preload-marker");
      writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
      writeFileSync(join(cwd, ".env"), "PI_MUX_FIXTURE_DOTENV=from-project\n");
      writeFileSync(
        join(cwd, "preload.ts"),
        `
import { writeFileSync } from "node:fs";
if (process.argv[2] === "claim-reload") writeFileSync(${JSON.stringify(preloadMarker)}, "preload ran");
`,
      );
      const probe = join(cwd, "probe.ts");
      writeFileSync(probe, 'console.log(process.env.PI_MUX_FIXTURE_DOTENV ?? "absent");\n');
      const runProbe = (flags: string[]) =>
        spawnSync(process.execPath, [...flags, probe, "claim-reload"], {
          cwd,
          env: fixture.env,
          encoding: "utf8",
        });
      const defaultProbe = runProbe([]);
      assert.equal(defaultProbe.status, 0, defaultProbe.stderr);
      assert.equal(defaultProbe.stdout.trim(), "from-project");
      assert.equal(readFileSync(preloadMarker, "utf8"), "preload ran");
      rmSync(preloadMarker);
      const isolatedProbe = runProbe(["--config=/dev/null", "--no-env-file"]);
      assert.equal(isolatedProbe.status, 0, isolatedProbe.stderr);
      assert.equal(isolatedProbe.stdout.trim(), "absent");
      assert.equal(existsSync(preloadMarker), false);
      const id = randomUUID();
      const target = fixture.unmanagedPiSession("target", {
        id,
        cwd,
        paneStartCwd: fixture.cwd,
        file: conversationFile(fixture.agentDir, cwd, id),
        reloadReadiness: "drained",
        command: ["/bin/sh", "-c", 'cd "$1"; exec /bin/sleep 300', "fixture", cwd],
      });
      fixture.tmux(["set-option", "-g", "default-shell", "/bin/dash"]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      function pid() {
        return fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_pid}"]);
      }
      restartState(fixture, target.pane, id, "waiting-user");
      const dist = join(fixture.directory, "dist");
      mkdirSync(dist);
      const compiled = join(dist, "pi-mux");
      const build = spawnSync(
        process.execPath,
        ["build", "--compile", source, "--outfile", compiled],
        {
          cwd: fixture.directory,
          env: fixture.env,
          encoding: "utf8",
        },
      );
      assert.equal(build.status, 0, build.stderr);
      const starts = {
        source: () => startReload(fixture, [id]),
        compiled: () =>
          Bun.spawn([compiled, "reload", id], {
            cwd: fixture.cwd,
            env: fixture.env,
            stdout: "pipe",
            stderr: "pipe",
          }),
      };
      for (const [kind, start] of Object.entries(starts)) {
        const before = pid();
        const result = await finishReload(start());
        assert.equal(result.status, 0, `${kind}: ${result.stderr}`);
        assert.equal(result.stdout.trim(), `reloaded ${id}`);
        const currentPid = pid();
        assert.notEqual(currentPid, before);
        assert.equal(readlinkSync(`/proc/${currentPid}/cwd`), cwd);
        const identity = fixture.tmux([
          "display-message",
          "-p",
          "-t",
          target.pane,
          "#{session_id}|#{pane_id}|#{@pi-tmux-session}",
        ]);
        const [session, pane, metadata] = identity.split("|");
        assert.equal(session, target.session);
        assert.equal(pane, target.pane);
        const published = JSON.parse(Buffer.from(metadata!, "base64").toString("utf8"));
        assert.equal(published.id, id);
        assert.equal(published.pid, Number(currentPid));
        assert.equal(published.cwd, cwd);
        assert.equal(existsSync(preloadMarker), false, kind);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  it("does not respawn or refresh the session when a different state matches the old substring guard", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const id = addManagedSession(fixture, "target", "waiting-user");
      const pane = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_id}"]);
      const pid = fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      const title = 'tmux literal #{pid},} ; \\" $HOME';
      const state = JSON.stringify({ version: 1, sessionId: id, state: "waiting-user", title });
      const changed = JSON.stringify({
        version: 1,
        sessionId: randomUUID(),
        state: "waiting-user",
        title,
      });
      const oldEnvironment = fixture.tmux(["show-environment", "-t", "target"]);
      fixture.env.FIXTURE_RELOAD_ONLY = "new";
      fixture.tmux(["set-option", "-p", "-t", pane, "@pi_session_state", state]);
      const intercepted = join(fixture.directory, "changed-state");
      const rejected = join(fixture.directory, "guard-rejected");
      fixture.beforeCliTmux(`if [ "$5" = source-file ] && [ "$6" = - ] && [ ! -e ${JSON.stringify(intercepted)} ]; then
  ${JSON.stringify(realTmux)} -S "$2" set-option -p -t ${pane} @pi_session_state ${[changed].map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'")[0]} || exit 1
  : > ${JSON.stringify(intercepted)}
  result=$(${JSON.stringify(realTmux)} "$@") || exit $?
  case "$result" in *PI_MUX_RELOAD_WAIT*) : > ${JSON.stringify(rejected)} ;; esac
  printf '%s\\n' "$result"
  exit 0
fi`);
      child = startReload(fixture, [id]);
      await waitUntil(() => existsSync(rejected) || child?.exitCode !== null);
      assert.ok(existsSync(rejected));
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]), pid);
      assert.equal(fixture.tmux(["show-environment", "-t", "target"]), oldEnvironment);
      const launchDirectory = join(dirname(fixture.socket), INITIAL_REQUEST_DIRECTORY);
      await waitUntil(() => readdirSync(launchDirectory).length === 0);
      fixture.tmux(["set-option", "-p", "-t", pane, "@pi_session_state", state]);
      const result = await finishReload(child);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20000);

  it("rejects replacement when a process outside Pi's descendants shares its terminal", async () => {
    const fixture = new SessionFixture();
    let siblingPid = 0;
    try {
      prepareManagedPi(fixture);
      const pidFile = join(fixture.directory, "terminal-sibling-pid");
      const id = randomUUID();
      const target = fixture.unmanagedPiSession("target", {
        id,
        file: conversationFile(fixture.agentDir, fixture.cwd, id),
        reloadReadiness: "drained",
        command: [
          "/bin/sh",
          "-c",
          `/bin/sh -c 'sleep 300 & printf "%s" $! > ${JSON.stringify(pidFile)}' & wait; exec /bin/sleep 300`,
        ],
      });
      await waitUntil(() => readFileSync(`/proc/${target.pid}/comm`, "utf8") === "sleep\n");
      siblingPid = Number(readFileSync(pidFile, "utf8"));
      const commPath = `/proc/${siblingPid}/comm`;
      await waitUntil(() => readFileSync(commPath, "utf8") === "sleep\n");
      const ps = spawnSync("/usr/bin/ps", ["-p", String(siblingPid), "-o", "ppid=,sid="], {
        encoding: "utf8",
      });
      const [ppid, sid] = ps.stdout.trim().split(/\s+/);
      assert.equal(sid, target.pid, ps.stderr);
      assert.notEqual(ppid, target.pid, ps.stderr);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, target.pane, id, "waiting-user");
      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 2, result.stderr || result.stdout);
      assert.match(result.stderr, /another process.*terminal/i);
      assert.ok(
        result.stderr.includes(`PID ${siblingPid}, process "sleep": same OS session as Pi`),
        result.stderr,
      );

      const preload = join(fixture.directory, "detect-terminal-without-matching-sid.ts");
      const injectedNamePath = join(fixture.directory, "injected-process-name");
      writeFileSync(
        preload,
        `
import { spyOn } from "bun:test";
import * as fs from "node:fs";
const spawn = Bun.spawnSync;
spyOn(Bun, "spawnSync").mockImplementation((command, options) => {
  const result = spawn(command, options);
  if (command[0] !== "/usr/bin/ps" || command[3] !== "pid=,ppid=,sid=,tty=,stat=,etimes=") return result;
  const rows = result.stdout.toString().split("\\n").map((row) => {
    const [pid, ppid, , tty, stat, elapsed] = row.trim().split(/\\s+/);
    return pid === "${siblingPid}" ? [pid, ppid, pid, tty, stat, elapsed].join(" ") : row;
  });
  return { ...result, stdout: Buffer.from(rows.join("\\n")) };
});
const readFile = fs.readFileSync;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  if (args[0] === ${JSON.stringify(commPath)}) {
    return readFile(${JSON.stringify(injectedNamePath)}, "utf8");
  }
  return Reflect.apply(readFile, fs, args);
});
`,
      );
      const nameCases = [
        { name: "worker name\x1b\x9b\n", label: '"worker name\\u001b\\u009b"' },
        { name: undefined, label: "unknown" },
      ];
      for (const { name, label } of nameCases) {
        if (name === undefined) rmSync(injectedNamePath);
        else writeFileSync(injectedNamePath, name);
        const controlling = await finishReload(startReload(fixture, [id], preload));
        assert.equal(controlling.status, 2, controlling.stderr);
        assert.ok(
          controlling.stderr.includes(
            `PID ${siblingPid}, process ${label}: pane terminal is its controlling terminal`,
          ),
          controlling.stderr,
        );
        assert.equal(controlling.stderr.includes("\x1b"), false);
        assert.equal(controlling.stderr.includes("\x9b"), false);
      }
      assert.equal(
        fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_pid}"]),
        target.pid,
      );
      assert.ok(existsSync(`/proc/${siblingPid}`));
    } finally {
      terminateFixtureProcess(siblingPid);
      await fixture.cleanup();
    }
  }, 20000);

  it("replaces Pi together with its child processes", async () => {
    const fixture = new SessionFixture();
    let childPid = 0;
    try {
      prepareManagedPi(fixture);
      const pidFile = join(fixture.directory, "terminal-child-pid");
      const id = randomUUID();
      const target = fixture.unmanagedPiSession("target", {
        id,
        file: conversationFile(fixture.agentDir, fixture.cwd, id),
        reloadReadiness: "drained",
        command: [
          "/bin/sh",
          "-c",
          `/bin/sleep 300 </dev/null 3>&1 >/dev/null 2>&1 & printf '%s' $! > ${JSON.stringify(pidFile)}; exec /bin/sleep 300`,
        ],
      });
      await waitUntil(() => readFileSync(`/proc/${target.pid}/comm`, "utf8") === "sleep\n");
      childPid = Number(readFileSync(pidFile, "utf8"));
      const ps = spawnSync("/usr/bin/ps", ["-p", String(childPid), "-o", "ppid=,sid="], {
        encoding: "utf8",
      });
      assert.deepEqual(ps.stdout.trim().split(/\s+/), [target.pid, target.pid], ps.stderr);
      const tty = fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_tty}"]);
      assert.equal(readlinkSync(`/proc/${childPid}/fd/3`), tty);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, target.pane, id, "waiting-user");

      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      assert.notEqual(
        fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_pid}"]),
        target.pid,
      );
      await waitUntil(() => !fixtureProcessIsAlive(childPid));
    } finally {
      terminateFixtureProcess(childPid);
      await fixture.cleanup();
    }
  }, 20000);

  it("reloads with an environment larger than the tmux command limit", async () => {
    const fixture = new SessionFixture();
    const large = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`FIXTURE_LARGE_${index}`, "x".repeat(400)]),
    );
    try {
      prepareManagedPi(fixture);
      const id = addUnmanagedSession(fixture, "target", "waiting-user");
      Object.assign(fixture.env, large);
      const launchDirectory = join(dirname(fixture.socket), INITIAL_REQUEST_DIRECTORY);
      const sourceInput = join(fixture.directory, "reload-input");
      const launchRecord = join(fixture.directory, "reload-file");
      fixture.beforeCliTmux(`if [ "$5" = source-file ] && [ "$6" = - ]; then
  input=$(cat)
  case "$input" in
    *respawn-pane*)
      printf '%s\\n' "$input" > ${JSON.stringify(sourceInput)}
      for file in ${JSON.stringify(launchDirectory)}/*.json; do
        [ -f "$file" ] && [ "$(stat -c %a "$file")" = 600 ] || exit 90
        cat "$file" > ${JSON.stringify(launchRecord)}
      done ;;
  esac
  printf '%s\\n' "$input" | ${JSON.stringify(realTmux)} "$@"
  exit $?
fi`);

      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${id}`);
      const pid = fixture.tmux(["display-message", "-p", "-t", "target", "#{pane_pid}"]);
      const environment = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
      const sessionEnvironment = fixture.tmux(["show-environment", "-t", "target"]);
      for (const [key, value] of Object.entries(large)) {
        assert.ok(environment.includes(`${key}=${value}`), key);
        assert.ok(sessionEnvironment.includes(`${key}=${value}`), key);
      }
      const launch = JSON.parse(readFileSync(launchRecord, "utf8"));
      const respawn = readFileSync(sourceInput, "utf8").split("set-environment")[0]!;
      assert.equal(launch.id, id);
      assert.equal(launch.environment.FIXTURE_LARGE_0, large.FIXTURE_LARGE_0);
      assert.match(respawn, /respawn-pane.*claim-reload/);
      assert.ok(respawn.includes(launch.launchToken));
      assert.doesNotMatch(respawn, /FIXTURE_LARGE_|xxxxxxxxxx|\/bin\/sh/);
      assert.deepEqual(readdirSync(launchDirectory), []);
    } finally {
      await fixture.cleanup();
    }
  }, 20000);

  for (const route of ["pane PTY", "/dev/tty"]) {
    it(`rejects replacement when a detached process outside Pi's descendants holds the pane terminal through ${route}`, async () => {
      const fixture = new SessionFixture();
      const pidFile = join(fixture.directory, "detached-pid");
      try {
        prepareManagedPi(fixture);
        const id = randomUUID();
        const terminalOutput = `detached-${randomUUID()}`;
        const preserveFd = route === "/dev/tty" ? "3>/dev/tty" : "3>&1";
        const target = fixture.unmanagedPiSession("target", {
          id,
          file: conversationFile(fixture.agentDir, fixture.cwd, id),
          reloadReadiness: "drained",
          command: [
            "/bin/sh",
            "-c",
            `/bin/sh -c "$3" detached "$1" "$2" & wait; exec /bin/sleep 300`,
            "fixture",
            pidFile,
            terminalOutput,
            `(exec ${preserveFd}; exec /usr/bin/setsid /bin/sh -c 'printf "%s\\n" "$2" >&3 || exit; printf "%s\\n" "$$" > "$1"; exec /bin/sleep 300' detached "$1" "$2" </dev/null >/dev/null 2>&1) &`,
          ],
        });
        await waitUntil(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")) > 0);
        const detachedPid = Number(readFileSync(pidFile, "utf8"));
        const ps = spawnSync("/usr/bin/ps", ["-p", String(detachedPid), "-o", "ppid=,sid=,tty="], {
          encoding: "utf8",
        });
        assert.equal(ps.status, 0, ps.stderr);
        const [parent, sid, controllingTerminal] = ps.stdout.trim().split(/\s+/);
        assert.notEqual(parent, target.pid);
        assert.equal(sid, String(detachedPid));
        assert.equal(controllingTerminal, "?");
        const tty = fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_tty}"]);
        const expectedFd = route === "/dev/tty" ? route : tty;
        const fd = `/proc/${detachedPid}/fd`;
        await waitUntil(() => readFileSync(`/proc/${detachedPid}/comm`, "utf8") === "sleep\n");
        assert.equal(readlinkSync(`${fd}/3`), expectedFd);
        for (const number of [0, 1, 2]) assert.equal(readlinkSync(`${fd}/${number}`), "/dev/null");
        await waitUntil(() =>
          fixture.tmux(["capture-pane", "-p", "-t", target.pane]).includes(terminalOutput),
        );
        fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
        restartState(fixture, target.pane, id, "waiting-user");
        const before = readFileSync(restoreFile(fixture), "utf8");

        const result = await finishReload(startReload(fixture, [id]));
        assert.equal(result.status, 2, result.stderr);
        if (route === "/dev/tty") {
          assert.equal(
            result.stderr.trim(),
            `pi-mux: reload ${id}: Cannot rule out another process using the pane terminal through /dev/tty`,
          );
        } else {
          assert.match(result.stderr, /another process.*terminal/i);
          assert.ok(
            result.stderr.includes(
              `PID ${detachedPid}, process "sleep": has an open file descriptor for the pane terminal`,
            ),
            result.stderr,
          );
        }
        assert.equal(result.stdout, "");
        assert.equal(
          fixture.tmux(["display-message", "-p", "-t", target.pane, "#{pane_pid}"]),
          target.pid,
        );
        assert.equal(readlinkSync(`${fd}/3`), expectedFd);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), before);
        assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
      } finally {
        try {
          const detachedPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : 0;
          if (detachedPid > 0) {
            terminateFixtureProcess(detachedPid);
            await waitUntil(() => !fixtureProcessIsAlive(detachedPid));
          }
        } finally {
          await fixture.cleanup();
        }
      }
    }, 20_000);
  }

  it("reports a pi started under another process without replacing its pane", async () => {
    const fixture = new SessionFixture();
    let childPid = 0;
    try {
      prepareManagedPi(fixture);
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      const {
        pane,
        pid,
        childPid: wrappedPid,
      } = await fixture.wrappedPiSession("target", {
        id,
        file,
        reloadReadiness: "drained",
      });
      childPid = wrappedPid!;
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      restartState(fixture, pane, id, "waiting-user");
      const listed = JSON.parse(fixture.run(["list", "--active", "--json"]).stdout);
      assert.equal(listed[0].sessions[0].id, id);

      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr.includes(`reload ${id}:`), result.stderr);
      assert.match(result.stderr, /started pi/);
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]), pid);
      assert.equal(existsSync(`/proc/${childPid}`), true);
    } finally {
      terminateFixtureProcess(childPid);
      await fixture.cleanup();
    }
  }, 20000);

  it("preserves an earlier restore candidate when other sessions disagree about its cwd", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const target = addManagedSession(fixture, "target", "waiting-user");
      const prior = randomUUID();
      const otherCwd = join(fixture.cwd, "other");
      mkdirSync(otherCwd);
      fixture.piSession("prior", {
        id: prior,
        file: conversationFile(fixture.agentDir, fixture.cwd, prior),
      });
      fixture.piSessionIn("other", otherCwd, {
        id: prior,
        file: conversationFile(fixture.agentDir, otherCwd, prior),
        temporary: true,
      });
      writeFileSync(
        restoreFile(fixture),
        JSON.stringify({
          version: 1,
          generation: "before-restart",
          workspaces: [{ cwd: fixture.cwd, sessions: [prior] }],
        }),
      );
      const result = await finishReload(startReload(fixture, [target]));
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${target}`);
      const workspaces = restoreDocument(fixture).workspaces;
      assert.deepEqual(
        workspaces.map(({ cwd }) => cwd),
        [fixture.cwd],
      );
      assert.deepEqual(workspaces[0]!.sessions.sort(), [prior, target].sort());
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("does not wait on a stale launch record for a different live pane process", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, id);
      fixture.plainSession("stale");
      const pane = fixture.tmux(["display-message", "-p", "-t", "stale", "#{pane_id}"]);
      const pid = fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]);
      fixture.tmux(["set-option", "-g", "@pi-mux-generation", "before-restart"]);
      fixture.tmux(["set-environment", "-t", "stale", "PI_TMUX_SESSION_ID", id]);
      fixture.tmux([
        "set-option",
        "-p",
        "-t",
        pane,
        "@pi-mux-launch",
        JSON.stringify({ id, pid: 2_147_483_647, token: randomUUID() }),
      ]);
      const result = fixture.run(["reload", id]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /not running/);
      assert.equal(result.stdout, "");
      assert.equal(fixture.tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"]), pid);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports a confirmed target lost before the first scheduling scan", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = addUnmanagedSession(fixture, "target", "waiting-user");
      fixture.beforeCliTmux(`if [ "$5" = source-file ]; then
  ${JSON.stringify(realTmux)} -S "$2" kill-session -t target || exit 1
fi`);
      const result = await finishReload(startReload(fixture, [id]));
      assert.equal(result.status, 2, result.stderr);
      assert.ok(result.stderr.includes(`reload ${id}: The pi is not running`), result.stderr);
      assert.equal(result.stdout, "");
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("reports a target that disappears while waiting and keeps the replaced ones", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startReload> | undefined;
    try {
      prepareManagedPi(fixture);
      const readyId = addUnmanagedSession(fixture, "ready", "waiting-user");
      const busyId = addUnmanagedSession(fixture, "busy", "running");
      const busyPid = Number(fixture.tmux(["display-message", "-p", "-t", "busy", "#{pane_pid}"]));
      const launches = join(fixture.directory, "launches.jsonl");

      child = startReload(fixture);
      await waitUntil(
        () => existsSync(launches) && readFileSync(launches, "utf8").includes(readyId),
      );
      assert.equal(child.exitCode, null);
      process.kill(busyPid, "SIGTERM");

      const result = await finishReload(child);
      child = undefined;
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout.trim(), `reloaded ${readyId}`);
      assert.ok(result.stderr.includes(`reload ${busyId}:`), result.stderr);
      assert.match(result.stderr, /not running/);
    } finally {
      child?.kill();
      if (child) await child.exited;
      await fixture.cleanup();
    }
  }, 20000);
});

describe("restore saved conversation resolution", () => {
  function recordCandidates(fixture: SessionFixture, ...ids: string[]): void {
    writeFileSync(
      restoreFile(fixture),
      JSON.stringify({
        version: 1,
        generation: "previous",
        workspaces: [{ cwd: fixture.cwd, sessions: ids }],
      }),
    );
  }

  function launchTargets(fixture: SessionFixture): Map<string, string> {
    const rows = fixture.tmux(["list-panes", "-a", "-F", "#{session_id}\t#{@pi-mux-launch}"]);
    return new Map(
      rows.split("\n").flatMap((row) => {
        const [session, launch] = row.split("\t");
        return session && launch ? [[JSON.parse(launch).id as string, session]] : [];
      }),
    );
  }

  it("overlaps at most two restore readiness waits and refills the first free slot", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startLifecycleCommand> | undefined;
    try {
      const gates = fixture.directory;
      const ids = [randomUUID(), randomUUID(), randomUUID()] as const;
      const [firstId, secondId, thirdId] = ids;
      for (const id of ids) conversationFile(fixture.agentDir, fixture.cwd, id);
      recordCandidates(fixture, ...ids);
      prepareManagedPi(fixture, { perSession: gates });
      const traceFile = join(fixture.directory, "restore-trace");
      fixture.beforeCliTmux(`case "$5:$6" in
  has-session:-t) printf 'poll %s\\n' "$7" ;;
  new-session:-d) (
    while [ "$#" -gt 1 ] && [ "$1" != -s ]; do shift; done
    printf 'launch %s\\n' "$2"
  ) ;;
  set-option:-gu) printf 'clear %s\\n' "$7" ;;
esac >> ${JSON.stringify(traceFile)}`);

      child = startLifecycleCommand(fixture, ["restore"]);
      await waitUntil(() => {
        if (!existsSync(traceFile)) return false;
        const trace = readFileSync(traceFile, "utf8").split("\n");
        const polls = trace.filter((event) => event.startsWith("poll "));
        if (polls.length < 2) return false;
        const targets = launchTargets(fixture);
        return [firstId, secondId].every((id) => polls.includes(`poll ${targets.get(id)}`));
      });
      assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);

      writeFileSync(join(gates, secondId), "");
      await waitUntil(() => launchTargets(fixture).has(thirdId));
      const actions = readFileSync(traceFile, "utf8")
        .trimEnd()
        .split("\n")
        .filter((event) => !event.startsWith("poll "));
      assert.deepEqual(actions, [
        `launch ${sessionName(firstId)}`,
        `launch ${sessionName(secondId)}`,
        `clear @pi-mux-restoring-${secondId}`,
        `launch ${sessionName(thirdId)}`,
      ]);
      assert.equal(fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${firstId}`]), "1");

      writeFileSync(join(gates, thirdId), "");
      writeFileSync(join(gates, firstId), "");
      await finishRestart(child);
      assert.deepEqual(restoreDocument(fixture).workspaces[0]?.sessions.toSorted(), ids.toSorted());
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20_000);

  it("restores the next candidate when a peer exits during session inspection", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startLifecycleCommand> | undefined;
    try {
      fixture.plainSession("anchor");
      const [exitingId, readyId, nextId] = [randomUUID(), randomUUID(), randomUUID()];
      for (const id of [exitingId, readyId, nextId])
        conversationFile(fixture.agentDir, fixture.cwd, id);
      recordCandidates(fixture, exitingId, readyId, nextId);
      prepareManagedPi(fixture, { perSession: fixture.directory });
      const peerExit = join(fixture.directory, "peer-exit");
      fixture.beforeCliTmux(`case "$5:$6:$7" in
  set-option:-gu:@pi-mux-restoring-${readyId}) printf 'armed' > ${JSON.stringify(peerExit)} ;;
  -C:*) if [ "$(cat ${JSON.stringify(peerExit)} 2>/dev/null)" = armed ]; then
    ${JSON.stringify(realTmux)} -S "$2" kill-session -t '=${sessionName(exitingId)}' || exit 1
    printf 'exited' > ${JSON.stringify(peerExit)}
  fi ;;
esac`);
      writeFileSync(join(fixture.directory, readyId), "");
      writeFileSync(join(fixture.directory, nextId), "");
      child = startLifecycleCommand(fixture, ["restore"]);
      const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      assert.equal(readFileSync(peerExit, "utf8"), "exited");
      assert.equal(status, 2, stderr);
      assert.match(stderr, new RegExp(`restore ${exitingId}: pi exited before startup`));
      assert.doesNotMatch(stderr, new RegExp(`restore ${nextId}:`));
      assert.deepEqual([...launchTargets(fixture).keys()].sort(), [readyId, nextId].sort());
      assert.equal(fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${exitingId}`]), "1");
      assert.equal(fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${nextId}`]), "");
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20_000);

  it("keeps a failed candidate for retry without replacing an existing pi", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startLifecycleCommand> | undefined;
    try {
      const failedId = randomUUID();
      const heldId = randomUUID();
      const existingId = randomUUID();
      const missingId = randomUUID();
      for (const id of [failedId, heldId]) conversationFile(fixture.agentDir, fixture.cwd, id);
      const file = conversationFile(fixture.agentDir, fixture.cwd, existingId);
      fixture.piSession("already-running", { id: existingId, file });
      function existingIdentity(): string {
        return fixture.tmux([
          "display-message",
          "-p",
          "-t",
          "=already-running",
          "#{session_id}\t#{pane_pid}",
        ]);
      }
      const existingTarget = existingIdentity();
      const retryIds = [failedId, heldId, existingId].sort();
      recordCandidates(fixture, failedId, heldId, existingId, missingId);
      prepareManagedPi(fixture, { perSession: fixture.directory });

      child = startLifecycleCommand(fixture, ["restore"]);
      await waitUntil(() => launchTargets(fixture).has(heldId));
      const failedTarget = launchTargets(fixture).get(failedId);
      assert.ok(failedTarget);
      fixture.tmux(["kill-session", "-t", failedTarget]);
      await waitUntil(
        () => fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${missingId}`]) === "",
      );
      assert.equal(fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${failedId}`]), "1");
      assert.equal(fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${heldId}`]), "1");
      assert.deepEqual(restoreDocument(fixture).workspaces[0]?.sessions.toSorted(), retryIds);
      assert.equal(existingIdentity(), existingTarget);

      writeFileSync(join(fixture.directory, heldId), "");
      const [status, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
      assert.equal(status, 2, stderr);
      assert.ok(stderr.includes(`restore ${failedId}: pi exited before startup`), stderr);
      assert.ok(
        stderr.includes(`restore ${missingId}: saved conversation not found; removed`),
        stderr,
      );
      assert.deepEqual(restoreDocument(fixture).workspaces[0]?.sessions.toSorted(), retryIds);
      const heldTarget = launchTargets(fixture).get(heldId);
      assert.ok(heldTarget);

      writeFileSync(join(fixture.directory, failedId), "");
      const retried = fixture.run(["restore"]);
      assert.equal(retried.status, 0, retried.stderr);
      const targets = launchTargets(fixture);
      assert.deepEqual([...targets.keys()].sort(), [failedId, heldId].sort());
      assert.equal(targets.get(heldId), heldTarget);
      assert.equal(existingIdentity(), existingTarget);
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20_000);

  it("recovers both in-flight candidates after the restore process is interrupted", async () => {
    const fixture = new SessionFixture();
    let child: ReturnType<typeof startLifecycleCommand> | undefined;
    try {
      fixture.plainSession("anchor");
      const ids = [randomUUID(), randomUUID()];
      for (const id of ids) conversationFile(fixture.agentDir, fixture.cwd, id);
      recordCandidates(fixture, ...ids);
      prepareManagedPi(fixture, { perSession: fixture.directory });

      child = startLifecycleCommand(fixture, ["restore"]);
      await waitUntil(() => launchTargets(fixture).size === ids.length);
      const targets = launchTargets(fixture);
      child.kill("SIGKILL");
      assert.notEqual(await child.exited, 0);
      child = undefined;
      assert.deepEqual(restoreDocument(fixture).workspaces[0]?.sessions.toSorted(), ids.toSorted());
      assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);

      for (const id of ids) writeFileSync(join(fixture.directory, id), "");
      const recovered = fixture.run(["restore"]);
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.deepEqual(launchTargets(fixture), targets);
      assert.deepEqual(restoreDocument(fixture).workspaces[0]?.sessions.toSorted(), ids.toSorted());
    } finally {
      child?.kill();
      await child?.exited;
      await fixture.cleanup();
    }
  }, 20_000);

  for (const location of ["normal", "archive"] as const) {
    it(`restores from ${location} when it has priority`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = randomUUID();
        const file = conversationFile(fixture.agentDir, fixture.cwd, id);
        const archive = join(dirname(file), "archive");
        const archivedFile = join(archive, basename(file));
        mkdirSync(archive);
        writeFileSync(archivedFile, readFileSync(file));
        if (location === "archive") rmSync(file);
        recordCandidates(fixture, id);

        const result = fixture.run(["restore"]);
        assert.equal(result.status, 0, result.stderr);
        const metadata = fixture.tmux(["list-panes", "-a", "-F", "#{@pi-tmux-session}"]);
        const restored = JSON.parse(Buffer.from(metadata, "base64").toString("utf8"));
        const expectedFile = location === "normal" ? file : archivedFile;
        assert.equal(restored.file, expectedFile);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  for (const failure of ["Invalid session header", "Ambiguous session ID"] as const) {
    it(`reports ${failure} without removing the restore candidate`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = randomUUID();
        const file = conversationFile(fixture.agentDir, fixture.cwd, id);
        const otherFile = join(dirname(file), "other.jsonl");
        writeFileSync(
          otherFile,
          failure === "Invalid session header" ? "{}\n" : readFileSync(file),
        );
        recordCandidates(fixture, id);

        const result = fixture.run(["restore"]);
        assert.equal(result.status, 2, result.stderr);
        assert.ok(result.stderr.includes(`restore ${id}: ${failure}`), result.stderr);
        assert.deepEqual(restoreDocument(fixture).workspaces, [
          { cwd: fixture.cwd, sessions: [id] },
        ]);
        assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  for (const session of ["missing", "present"] as const) {
    it(`handles a ${session} saved conversation when pane inspection fails`, async () => {
      const fixture = new SessionFixture();
      try {
        prepareManagedPi(fixture);
        const id = randomUUID();
        if (session === "present") conversationFile(fixture.agentDir, fixture.cwd, id);
        recordCandidates(fixture, id);
        fixture.beforeCliTmux(`if [ "$5" = list-panes ]; then
  printf '%s\\n' 'pane inspection failed' >&2
  exit 1
fi`);

        const result = fixture.run(["restore"]);
        if (session === "missing") {
          assert.equal(result.status, 0, result.stderr);
          assert.match(result.stderr, /saved conversation not found; removed/);
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: [] },
          ]);
        } else {
          assert.equal(result.status, 2, result.stderr);
          assert.match(result.stderr, /Cannot inspect pi sessions: pane inspection failed/);
          assert.deepEqual(restoreDocument(fixture).workspaces, [
            { cwd: fixture.cwd, sessions: [id] },
          ]);
        }
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("checks the saved cwd after inspecting live panes before restoring", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      const otherCwd = join(fixture.directory, "other-workspace");
      mkdirSync(otherCwd);
      const replacement = conversationFile(fixture.agentDir, otherCwd, id);
      const stagedFile = join(fixture.directory, "replacement.jsonl");
      writeFileSync(stagedFile, readFileSync(replacement));
      rmSync(replacement);
      recordCandidates(fixture, id);
      fixture.beforeCliTmux(`if [ "$5" = list-panes ] && [ -f ${JSON.stringify(stagedFile)} ]; then
  mv -- ${JSON.stringify(stagedFile)} ${JSON.stringify(file)} || exit 1
fi`);

      const result = fixture.run(["restore"]);
      assert.equal(result.status, 2, result.stderr);
      assert.ok(
        result.stderr.includes(`restore ${id}: Saved working directory differs from snapshot`),
      );
      assert.deepEqual(restoreDocument(fixture).workspaces, [{ cwd: fixture.cwd, sessions: [id] }]);
      assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("restore failure exit codes", () => {
  for (const contents of ["{broken", '{"version":1,"generation":"saved","workspaces":{}}']) {
    it(`returns 2 without changing an invalid restore record: ${contents}`, async () => {
      const fixture = new SessionFixture();
      try {
        writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
        writeFileSync(restoreFile(fixture), contents);
        const result = fixture.run(["restore"]);
        assert.equal(result.status, 2, result.stderr);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /snapshot/);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), contents);
      } finally {
        await fixture.cleanup();
      }
    });
  }

  it("returns 2 for an unreadable restore record without replacing it", async () => {
    const fixture = new SessionFixture();
    try {
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      rmSync(restoreFile(fixture));
      mkdirSync(restoreFile(fixture));
      const result = fixture.run(["restore"]);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /Cannot read snapshot/);
      assert.equal(statSync(restoreFile(fixture)).isDirectory(), true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps exit code 1 for missing dependencies before inspecting the restore record", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.env.PATH = join(fixture.directory, "bin");
      writeFileSync(restoreFile(fixture), "{broken restore");
      const result = fixture.run(["restore"]);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Executable not found on PATH: pi/);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), "{broken restore");
    } finally {
      await fixture.cleanup();
    }
  });

  it("keeps exit code 1 for runtime directory preparation failure", async () => {
    const fixture = new SessionFixture();
    try {
      writeFileSync(join(fixture.directory, "bin/pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
      const previous = JSON.stringify({
        version: 1,
        generation: "saved",
        workspaces: [],
      });
      writeFileSync(restoreFile(fixture), previous);
      const runtimeDirectory = dirname(fixture.socket);
      rmSync(runtimeDirectory, { recursive: true });
      writeFileSync(runtimeDirectory, "blocked runtime directory");
      const result = fixture.run(["restore"]);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(runtimeDirectory));
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), previous);
    } finally {
      await fixture.cleanup();
    }
  });
});

describe("restore --dry-run", () => {
  function recordCandidates(
    fixture: SessionFixture,
    workspaces: { cwd: string; sessions: string[] }[],
  ): string {
    const record = JSON.stringify({ version: 1, generation: "previous", workspaces });
    writeFileSync(restoreFile(fixture), record);
    return record;
  }

  function planTable(cwd: string, rows: [string, string, string][]): string {
    const line = (id: string, cwdCell: string, action: string, detail: string) =>
      `${id.padEnd(36)}  ${cwdCell.padEnd(cwd.length)}  ${action.padEnd(6)}  ${detail}`;
    return [
      line("id", "cwd", "action", "detail"),
      ...rows.map(([id, action, detail]) => line(id, cwd, action, detail)),
    ].join("\n");
  }

  it("reports each action in record order without touching pi, the record, or tmux options", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const [temporaryId, missingId, runningId, startId] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      const temporaryFile = conversationFile(fixture.agentDir, fixture.cwd, temporaryId);
      const runningFile = conversationFile(fixture.agentDir, fixture.cwd, runningId);
      const startFile = conversationFile(fixture.agentDir, fixture.cwd, startId);
      fixture.piSession("temporary", { id: temporaryId, file: temporaryFile, temporary: true });
      fixture.piSession("running", { id: runningId, file: runningFile });
      const record = recordCandidates(fixture, [
        { cwd: fixture.cwd, sessions: [temporaryId, missingId, runningId, startId] },
      ]);
      fixture.tmux(["set-option", "-g", `@pi-mux-restoring-${startId}`, "1"]);
      const options = fixture.tmux(["show-options", "-g"]);
      const paneFormat = "#{session_id}\t#{pane_id}\t#{pane_pid}";
      const panes = fixture.tmux(["list-panes", "-a", "-F", paneFormat]);

      const table = fixture.run(["restore", "--dry-run"]);
      assert.equal(table.status, 0, table.stderr);
      assert.equal(table.stderr, "");
      assert.equal(
        table.stdout,
        planTable(fixture.cwd, [
          [temporaryId, "remove", "temporary session"],
          [missingId, "remove", "saved conversation not found"],
          [runningId, "keep", "running"],
          [startId, "start", startFile],
        ]) + "\n",
      );

      const json = fixture.run(["restore", "--dry-run", "--json"]);
      assert.equal(json.status, 0, json.stderr);
      assert.equal(
        json.stdout,
        JSON.stringify([
          { id: temporaryId, cwd: fixture.cwd, action: "remove", reason: "temporary session" },
          {
            id: missingId,
            cwd: fixture.cwd,
            action: "remove",
            reason: "saved conversation not found",
          },
          { id: runningId, cwd: fixture.cwd, action: "keep" },
          { id: startId, cwd: fixture.cwd, action: "start", file: startFile },
        ]) + "\n",
      );

      assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
      assert.equal(fixture.tmux(["show-options", "-g"]), options);
      assert.equal(fixture.tmux(["show-options", "-gqv", `@pi-mux-restoring-${startId}`]), "1");
      assert.equal(fixture.tmux(["list-panes", "-a", "-F", paneFormat]), panes);
      assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("keeps a managed session whose pane has not published metadata yet", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, id);
      const { session } = fixture.shellSession("starting");
      fixture.tmux(["set-environment", "-t", session, "PI_TMUX_SESSION_ID", id]);
      const record = recordCandidates(fixture, [{ cwd: fixture.cwd, sessions: [id] }]);
      const result = fixture.run(["restore", "--dry-run", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        JSON.stringify([{ id, cwd: fixture.cwd, action: "keep" }]) + "\n",
      );
      const table = fixture.run(["restore", "--dry-run"]);
      assert.equal(table.status, 0, table.stderr);
      assert.equal(table.stdout, planTable(fixture.cwd, [[id, "keep", "starting"]]) + "\n");
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("keeps a ready pi running even when the saved working directory no longer exists", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const otherCwd = join(fixture.directory, "vanished-workspace");
      mkdirSync(otherCwd);
      const file = conversationFile(fixture.agentDir, otherCwd, id);
      fixture.piSessionIn("running", otherCwd, { id, file });
      const record = recordCandidates(fixture, [{ cwd: otherCwd, sessions: [id] }]);
      rmSync(otherCwd, { recursive: true });
      function identity(): string {
        return fixture.tmux([
          "display-message",
          "-p",
          "-t",
          "=running",
          "#{session_id}\t#{pane_id}\t#{pane_pid}",
        ]);
      }
      const before = identity();

      const table = fixture.run(["restore", "--dry-run"]);
      assert.equal(table.status, 0, table.stderr);
      assert.equal(table.stdout, planTable(otherCwd, [[id, "keep", "running"]]) + "\n");
      const json = fixture.run(["restore", "--dry-run", "--json"]);
      assert.equal(json.status, 0, json.stderr);
      assert.equal(json.stdout, JSON.stringify([{ id, cwd: otherCwd, action: "keep" }]) + "\n");

      assert.equal(identity(), before);
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  const failureCases: readonly {
    name: string;
    arrange: (fixture: SessionFixture, id: string) => string;
    detail: (fixture: SessionFixture, id: string) => string;
  }[] = [
    {
      name: "a running pi that has not confirmed initialization",
      arrange: (fixture, id) => {
        const file = conversationFile(fixture.agentDir, fixture.cwd, id);
        fixture.piSession("accepted", { id, file, startup: "accepted" });
        return fixture.cwd;
      },
      detail: () => "Running pi has not confirmed initialization completion",
    },
    {
      name: "multiple running pi processes for the same ID",
      arrange: (fixture, id) => {
        const file = conversationFile(fixture.agentDir, fixture.cwd, id);
        fixture.piSession("duplicate-a", { id, file });
        fixture.piSession("duplicate-b", { id, file });
        return fixture.cwd;
      },
      detail: (_fixture, id) => `Multiple pi processes are running for session ${id}`,
    },
    {
      name: "a saved cwd that differs from the record",
      arrange: (fixture, id) => {
        const other = join(fixture.directory, "other-workspace");
        mkdirSync(other);
        conversationFile(fixture.agentDir, other, id);
        return fixture.cwd;
      },
      detail: (fixture) =>
        `Saved working directory differs from snapshot: ${join(fixture.directory, "other-workspace")}`,
    },
    {
      name: "an ambiguous saved conversation",
      arrange: (fixture, id) => {
        const file = conversationFile(fixture.agentDir, fixture.cwd, id);
        writeFileSync(join(dirname(file), "copy.jsonl"), readFileSync(file));
        return fixture.cwd;
      },
      detail: (_fixture, id) => `Ambiguous session ID: ${id} (2 files)`,
    },
    {
      name: "a missing working directory",
      arrange: (fixture, id) => {
        const other = join(fixture.directory, "vanished-workspace");
        mkdirSync(other);
        conversationFile(fixture.agentDir, other, id);
        rmSync(other, { recursive: true });
        return other;
      },
      detail: (fixture) =>
        `Session working directory does not exist: ${join(fixture.directory, "vanished-workspace")}`,
    },
  ];
  it.each(failureCases)(
    "reports $name as fail",
    async ({ arrange, detail }) => {
      const fixture = new SessionFixture();
      try {
        const id = randomUUID();
        const cwd = arrange(fixture, id);
        const record = recordCandidates(fixture, [{ cwd, sessions: [id] }]);
        const result = fixture.run(["restore", "--dry-run", "--json"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(
          result.stdout,
          JSON.stringify([{ id, cwd, action: "fail", reason: detail(fixture, id) }]) + "\n",
        );
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
      } finally {
        await fixture.cleanup();
      }
    },
    20_000,
  );

  it("reports an invalid saved conversation header with its file path", async () => {
    const fixture = new SessionFixture();
    try {
      const id = randomUUID();
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      const broken = join(dirname(file), "other.jsonl");
      writeFileSync(broken, "{}\n");
      const record = recordCandidates(fixture, [{ cwd: fixture.cwd, sessions: [id] }]);
      const result = fixture.run(["restore", "--dry-run", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        JSON.stringify([
          { id, cwd: fixture.cwd, action: "fail", reason: `Invalid session header: ${broken}` },
        ]) + "\n",
      );
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("lists candidates in record order without duplicates", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("anchor");
      const [first, second, third] = [randomUUID(), randomUUID(), randomUUID()];
      const otherCwd = join(fixture.directory, "other-workspace");
      mkdirSync(otherCwd);
      const firstFile = conversationFile(fixture.agentDir, fixture.cwd, first);
      const secondFile = conversationFile(fixture.agentDir, fixture.cwd, second);
      const thirdFile = conversationFile(fixture.agentDir, otherCwd, third);
      const record = recordCandidates(fixture, [
        { cwd: fixture.cwd, sessions: [first, second, first] },
        { cwd: otherCwd, sessions: [third] },
      ]);
      const result = fixture.run(["restore", "--dry-run", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        JSON.stringify([
          { id: first, cwd: fixture.cwd, action: "start", file: firstFile },
          { id: second, cwd: fixture.cwd, action: "start", file: secondFile },
          { id: third, cwd: otherCwd, action: "start", file: thirdFile },
        ]) + "\n",
      );
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("judges every candidate as not running when the dedicated server is absent", async () => {
    const fixture = new SessionFixture();
    try {
      prepareManagedPi(fixture);
      const ids = [randomUUID(), randomUUID()];
      const files = ids.map((id) => conversationFile(fixture.agentDir, fixture.cwd, id));
      recordCandidates(fixture, [{ cwd: fixture.cwd, sessions: ids }]);
      const result = fixture.run(["restore", "--dry-run", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(
        result.stdout,
        JSON.stringify(
          ids.map((id, index) => ({ id, cwd: fixture.cwd, action: "start", file: files[index] })),
        ) + "\n",
      );
      assert.equal(existsSync(fixture.socket), false);
      assert.equal(existsSync(join(fixture.directory, "launches.jsonl")), false);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("prints only the header for no candidates without the lifecycle lock, a server, or pi", async () => {
    const fixture = new SessionFixture();
    const lock = createServer((socket) => socket.destroy());
    try {
      fixture.env.PATH = join(fixture.directory, "bin");
      await holdSharedLock(fixture, lock);
      for (const workspaces of [[], [{ cwd: fixture.cwd, sessions: [] }]]) {
        const record = recordCandidates(fixture, workspaces);
        const table = fixture.run(["restore", "--dry-run"]);
        assert.equal(table.status, 0, table.stderr);
        assert.equal(table.stdout, "id  cwd  action  detail\n");
        const json = fixture.run(["restore", "--dry-run", "--json"]);
        assert.equal(json.status, 0, json.stderr);
        assert.equal(json.stdout, "[]\n");
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
      }
      rmSync(restoreFile(fixture));
      const missing = fixture.run(["restore", "--dry-run"]);
      assert.equal(missing.status, 0, missing.stderr);
      assert.equal(missing.stdout, "id  cwd  action  detail\n");
      assert.equal(existsSync(fixture.socket), false);
    } finally {
      await new Promise<void>((resolve) => lock.close(() => resolve()));
      await fixture.cleanup();
    }
  }, 20_000);

  it("fails without a listing when the restore record cannot be read", async () => {
    const fixture = new SessionFixture();
    try {
      for (const contents of ["{broken", '{"version":1,"generation":"saved","workspaces":{}}']) {
        writeFileSync(restoreFile(fixture), contents);
        const result = fixture.run(["restore", "--dry-run", "--json"]);
        assert.equal(result.status, 1, result.stderr);
        assert.equal(result.stdout, "");
        assert.match(result.stderr, /^pi-mux: (Cannot read snapshot \S+: |Invalid snapshot: )/);
        assert.equal(readFileSync(restoreFile(fixture), "utf8"), contents);
      }
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);

  it("fails without a listing when managed sessions cannot be inspected", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.plainSession("anchor");
      const id = randomUUID();
      conversationFile(fixture.agentDir, fixture.cwd, id);
      const record = recordCandidates(fixture, [{ cwd: fixture.cwd, sessions: [id] }]);
      fixture.beforeCliTmux(`for argument in "$@"; do
  if [ "$argument" = list-sessions ]; then echo "session inventory denied" >&2; exit 1; fi
done`);
      const result = fixture.run(["restore", "--dry-run"]);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.equal(
        result.stderr,
        "pi-mux: Cannot inspect managed sessions: session inventory denied\n",
      );
      assert.equal(readFileSync(restoreFile(fixture), "utf8"), record);
    } finally {
      await fixture.cleanup();
    }
  }, 20_000);
});
