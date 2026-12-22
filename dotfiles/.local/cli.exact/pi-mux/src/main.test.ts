import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { canonicalSocketPath, withLock } from "./locks";
import { parseOperation } from "./main";
import { piLaunch } from "./launch-session";
import { platform } from "./platform";
import { planRestore } from "./restoration";
import { SessionFixture, finish, waitFor } from "./test-support/session-fixture";
import type { ListedWorkspace } from "./session-list";
import { connectMux, findMux } from "./mux-client";
import { UUID } from "./session-model";

const source = join(import.meta.dir, "main.ts");
const integrationTimeoutMs = 30_000;
const temporaryRoot = tmpdir();
const historyTestRoot = tmpdir();
class CloseFixture extends SessionFixture {
  readonly id = randomUUID();
  readonly otherId = randomUUID();
  pid = 0;
  launch(temporary = false) {
    for (const id of [this.id, this.otherId]) conversationFile(this.agentDir, this.cwd, id);
    this.cli("open", "--detached", this.otherId);
    this.cli("open", "--detached", ...(temporary ? ["--temporary"] : []), this.id);
    this.pid = this.launches().find((launch) => launch.id === this.id)!.pid;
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
    return this.run(["close", ...args, this.id]);
  }
}
describe("close worktree guard", () => {
  function registeredWorktree(fixture: CloseFixture): string {
    function git(args: string[]) {
      const result = spawnSync(
        "git",
        ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
        { cwd: fixture.cwd, env: fixture.env, encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
    }
    git(["init", "-q"]);
    git(["commit", "-q", "--allow-empty", "-m", "init"]);
    const path = join(fixture.directory, "worktrees", "remaining");
    git(["worktree", "add", "-q", path]);
    return path;
  }

  it("refuses to close while a recorded worktree is still registered", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      const worktree = registeredWorktree(fixture);
      fixture.recordWorktrees([worktree]);
      const before = readFileSync(fixture.snapshot, "utf8");
      const result = fixture.close();
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
      assert.ok(
        result.stderr.includes(`Cannot close session ${fixture.id}: Worktrees remain: ${worktree}`),
      );
      assert.ok(result.stderr.includes("--force"));
      assert.equal(platform.processIsRunning(fixture.pid), true);
      assert.equal(readFileSync(fixture.snapshot, "utf8"), before);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to close when the saved session cannot be read", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      fixture.recordWorktrees("not-an-array");
      const result = fixture.close();
      assert.equal(result.status, 1, result.stderr);
      assert.ok(
        result.stderr.includes(
          `Cannot close session ${fixture.id}: Invalid workspaces in custom entry e3`,
        ),
      );
      assert.equal(platform.processIsRunning(fixture.pid), true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes with --force while a recorded worktree is still registered", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      fixture.recordWorktrees([registeredWorktree(fixture)]);
      const result = fixture.close("--force");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(platform.processIsRunning(fixture.pid), false);
      assert.deepEqual(restoreDocument(fixture).workspaces, [
        { cwd: fixture.cwd, sessions: [fixture.otherId] },
      ]);
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes when recorded worktrees no longer exist", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      fixture.recordWorktrees([join(fixture.directory, "worktrees", "gone")]);
      const result = fixture.close();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(platform.processIsRunning(fixture.pid), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("closes when a recorded directory is no longer a registered worktree", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      const leftover = join(fixture.directory, "worktrees", "leftover");
      mkdirSync(leftover, { recursive: true });
      fixture.recordWorktrees([leftover]);
      const result = fixture.close();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(platform.processIsRunning(fixture.pid), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("refuses to close when the worktree list cannot be obtained", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      fixture.recordWorktrees([registeredWorktree(fixture)]);
      let failure = "fatal: git unavailable";
      if (platform.windows) {
        const config = join(fixture.directory, "broken.gitconfig");
        writeFileSync(config, "[invalid\n");
        fixture.env.GIT_CONFIG_GLOBAL = config;
        failure = "fatal: bad config line 1 in file " + config;
      } else {
        writeFileSync(
          join(fixture.directory, "bin/git"),
          "#!/bin/sh\nprintf '%s\\n' 'fatal: git unavailable' >&2\nexit 128\n",
          { mode: 0o700 },
        );
      }
      const result = fixture.close();
      assert.equal(result.status, 1, result.stderr);
      assert.ok(
        result.stderr.includes(
          `Cannot close session ${fixture.id}: Git worktree list failed: ${failure}`,
        ),
      );
      assert.equal(platform.processIsRunning(fixture.pid), true);
    } finally {
      await fixture.cleanup();
    }
  });

  it("skips the worktree check for --if-temporary", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch(true);
      fixture.recordWorktrees([registeredWorktree(fixture)]);
      const result = fixture.close("--if-temporary");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(platform.processIsRunning(fixture.pid), false);
    } finally {
      await fixture.cleanup();
    }
  });

  it("rejects --force together with --if-temporary", async () => {
    const fixture = new CloseFixture();
    try {
      fixture.launch();
      for (const args of [
        ["--force", "--if-temporary"],
        ["--if-temporary", "--force"],
      ]) {
        const result = fixture.close(...args);
        assert.equal(result.status, 1, result.stderr);
        assert.ok(result.stderr.includes("usage: pi-mux"));
      }
      assert.equal(platform.processIsRunning(fixture.pid), true);
    } finally {
      await fixture.cleanup();
    }
  });
});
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
      PI_TMUX_SOCKET: join(this.directory, "mux.sock"),
      XDG_CACHE_HOME: join(this.directory, "cache"),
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

describe("list scopes", () => {
  it("lists filtered saved sessions as a table and JSON without server access", () => {
    const fixture = new HistoryFixture();
    try {
      const id = randomUUID();
      const file = archiveConversation(conversationFile(fixture.agentDir, fixture.cwd, id));
      conversationFile(fixture.agentDir, fixture.otherCwd, randomUUID());
      fixture.env.PI_TMUX_SOCKET = join(fixture.directory, "invalid.sock");
      writeFileSync(fixture.env.PI_TMUX_SOCKET, "not a socket");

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

  it("registers an empty workspace without starting a server", async () => {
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
});
describe("inspect", () => {
  it("requires exactly one complete conversation ID", () => {
    assert.deepEqual(parseOperation(["inspect", "exact.id"]), { kind: "inspect", id: "exact.id" });
    for (const args of [[], ["--json", "exact.id"], ["exact.id", "extra"], ["../exact.id"]])
      assert.throws(() => parseOperation(["inspect", ...args]), /usage:/);
  });

  it("reports absence and resolves normal before archived saves without changing state", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.cli("restore");
      const id = "stopped-conversation";
      const archived = archiveConversation(conversationFile(fixture.agentDir, fixture.cwd, id));
      const normal = conversationFile(fixture.agentDir, fixture.cwd, id);
      const snapshot = JSON.stringify({
        version: 1,
        generation: (await fixture.inventory()).generation,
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
      assert.equal(existsSync(registry), false);
      assert.deepEqual((await fixture.inventory()).sessions, []);
      assert.deepEqual(JSON.parse(fixture.cli("list", "--displayed", "--json")), []);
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

  it("prints the resolved socket without touching state or dependencies", () => {
    mkdirSync(temporaryRoot, { recursive: true });
    const root = mkdtempSync(join(temporaryRoot, "paths-"));
    const env = {
      PATH: join(root, "bin"),
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      XDG_RUNTIME_DIR: join(root, "runtime"),
      PI_CODING_AGENT_DIR: join(root, "agent"),
    };
    try {
      for (const directory of [env.PATH, env.XDG_RUNTIME_DIR, env.PI_CODING_AGENT_DIR])
        mkdirSync(directory, { recursive: true, mode: 0o700 });

      const defaultSocket = join(
        platform.windows ? join(env.USERPROFILE, ".local", "state") : env.XDG_RUNTIME_DIR,
        "pi-tmux",
        "server.sock",
      );
      const overriddenSocket = join(root, "custom", "server.sock");

      const byDefault = runInspectPaths(env);
      assert.equal(byDefault.status, 0, byDefault.stderr);
      assert.equal(byDefault.stderr, "");
      assert.equal(byDefault.stdout, JSON.stringify({ socket: defaultSocket }) + "\n");

      const overridden = runInspectPaths({ ...env, PI_TMUX_SOCKET: overriddenSocket });
      assert.equal(overridden.status, 0, overridden.stderr);
      assert.equal(overridden.stdout, JSON.stringify({ socket: overriddenSocket }) + "\n");

      const relative = runInspectPaths({ ...env, PI_TMUX_SOCKET: "relative/server.sock" });
      assert.equal(relative.status, 1);
      assert.equal(relative.stdout, "");
      assert.equal(relative.stderr, "pi-mux: PI_TMUX_SOCKET must be absolute and contain no NUL\n");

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
describe("inspect --dispatch-ticket", () => {
  const ownerId = "ticket-owner";
  const project = "調査;";
  const ticketId = "20260920-120418.follow-up";
  const scopedName = "handle_20260920-120418_follow-up";
  const name = `handle_${Buffer.from(project, "utf8").toString("hex")}_20260920-120418_follow-up`;

  function dispatchArgs(socket: string, cwd: string, prompt = "Investigate this ticket") {
    return ["inspect", "--dispatch-ticket", ownerId, socket, project, ticketId, name, cwd, prompt];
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
      [6, "not-a-handle", /Invalid ticket session name/],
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

  it(
    "reopens the expected default or custom archive file despite a same-ID custom save",
    async () => {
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
          fixture.cli("restore");
          const command = ["open", "--detached", "--expect-file", expected, id];

          const opened = fixture.run(command);
          assert.equal(opened.status, 0, opened.stderr);
          const reused = fixture.run(command);
          assert.equal(reused.status, 0, reused.stderr);
          assert.equal(reused.stdout, opened.stdout);
          assert.deepEqual(JSON.parse(fixture.cli("list", "--displayed", "--json")), []);
          const different = fixture.run(["open", "--detached", "--expect-file", custom, id]);
          assert.equal(different.status, 1, different.stderr);
          assert.match(different.stderr, /does not match the expected file and cwd/);
          assert.equal(different.stdout, "");
          const launches = fixture.launches();
          assert.equal(launches.length, 1);
          const launch = launches[0]!;
          assert.deepEqual(launch.args.slice(-2), ["--session", expected]);
          assert.equal(launch.cwd, fixture.cwd);
        } finally {
          await fixture.cleanup();
        }
      }
    },
    integrationTimeoutMs,
  );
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

describe("machine start origin", () => {
  it("does not mark a ticket launch as a machine-origin launch", async () => {
    await using fixture = new SessionFixture();
    const launch = piLaunch(
      { ...fixture.config, agentStartOrigin: "machine" },
      {
        id: "ticket-session",
        cwd: fixture.cwd,
        request: "ticket request",
        ticket: {
          name: "handle_project_20260920-120418",
          project: "project",
          ticketId: "20260920-120418",
        },
      },
    );
    assert.equal(launch.env.PI_AGENT_START_ORIGIN, undefined);
  });

  it("validates the internal origin only after the help checks", async () => {
    await using fixture = new SessionFixture();
    const invalidOrigin = fixture.run(["new", "--detached", "request"], {
      PI_MUX_AGENT_ORIGIN: "interactive",
    });
    assert.equal(invalidOrigin.status, 1);
    assert.match(invalidOrigin.stderr, /PI_MUX_AGENT_ORIGIN must be machine/);

    const missingRequest = fixture.run(["new", "--detached"], {
      PI_MUX_AGENT_ORIGIN: "machine",
    });
    assert.equal(missingRequest.status, 1);
    assert.match(missingRequest.stderr, /requires an initial request/);

    const help = fixture.run(["new", "--help"], { PI_MUX_AGENT_ORIGIN: "interactive" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);
    assert.deepEqual(fixture.launches(), []);

    const direct = fixture.run(["new", "--detached", "manual request"]);
    assert.equal(direct.status, 0, direct.stderr);
    const launch = fixture.launches()[0]!;
    assert.equal(launch.env.PI_AGENT_START_ORIGIN, undefined);
    assert.equal(launch.env.PI_MUX_AGENT_ORIGIN, undefined);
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
    assert.equal(Array.from("x".repeat(2800)).length, 2800);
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

    pid: 9999,
    token: "0f1e2d3c-4b5a-6978-8976-a5b4c3d2e1f0",
  };
  const parsedSource = {
    socket: validSource.socket,
    serverPid: 4242,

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
        notification: {
          kind: "state",
          settledMessageId: undefined,
          state: "running",
          title: "Fix the build",
        },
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
        notification: {
          kind: "state",
          settledMessageId: undefined,
          state: "waiting-user",
          title: null,
        },
      },
    );
    assert.deepEqual(
      parseOperation(["state", "abc123", "--clear", "--source", JSON.stringify(validSource)]),
      {
        kind: "state",
        id: "abc123",
        source: parsedSource,
        notification: { kind: "clear" },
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
      assert.deepEqual(operation.notification, {
        kind: "state",
        settledMessageId: undefined,
        state,
        title,
      });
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
describe("stop", () => {
  it("accepts only the optional force argument", () => {
    assert.deepEqual(parseOperation(["stop"]), { kind: "stop", force: false });
    assert.deepEqual(parseOperation(["stop", "--force"]), { kind: "stop", force: true });
    for (const args of [["--force", "--force"], ["extra"], ["--force", "extra"]])
      assert.throws(() => parseOperation(["stop", ...args]), /usage/);
  });
});
describe("restart", () => {
  it("accepts only the optional force argument", () => {
    assert.deepEqual(parseOperation(["restart"]), { kind: "restart", force: false });
    assert.deepEqual(parseOperation(["restart", "--force"]), { kind: "restart", force: true });
    for (const args of [["--force", "--force"], ["extra"], ["--force", "extra"]])
      assert.throws(() => parseOperation(["restart", ...args]), /usage/);
  });
});
describe("reload", () => {
  it("accepts an optional conversation ID", () => {
    assert.deepEqual(parseOperation(["reload"]), { kind: "reload", id: undefined });
    const id = randomUUID();
    assert.deepEqual(parseOperation(["reload", id]), { kind: "reload", id });
    for (const args of [["--force"], [id, "extra"], ["invalid id"], [id, "--force"]])
      assert.throws(() => parseOperation(["reload", ...args]), /usage/);
  });
});
describe("restore failure exit codes", () => {
  for (const contents of ["{broken", '{"version":1,"generation":"saved","workspaces":{}}']) {
    it(`returns 2 without changing an invalid restore record: ${contents}`, async () => {
      const fixture = new SessionFixture();
      try {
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

  it("keeps exit code 1 for runtime directory preparation failure", async () => {
    const fixture = new SessionFixture();
    try {
      const previous = JSON.stringify({
        version: 1,
        generation: "saved",
        workspaces: [],
      });
      writeFileSync(restoreFile(fixture), previous);
      const runtimeDirectory = dirname(fixture.socket);
      rmSync(runtimeDirectory, { recursive: true, force: true });
      writeFileSync(runtimeDirectory, "blocked runtime directory");
      const result = fixture.run(["restore"]);
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(runtimeDirectory), result.stderr);
      rmSync(runtimeDirectory);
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
  it("reports each action in record order without touching pi, the record, or server state", async () => {
    const fixture = new SessionFixture();
    try {
      const [temporaryId, missingId, runningId, startId] = [
        randomUUID(),
        randomUUID(),
        randomUUID(),
        randomUUID(),
      ];
      conversationFile(fixture.agentDir, fixture.cwd, temporaryId);
      const startFile = conversationFile(fixture.agentDir, fixture.cwd, startId);
      conversationFile(fixture.agentDir, fixture.cwd, runningId);
      fixture.cli("open", "--temporary", "--detached", temporaryId);
      fixture.cli("open", "--detached", runningId);
      const before = await fixture.inventory();
      const record = recordCandidates(fixture, [
        { cwd: fixture.cwd, sessions: [temporaryId, missingId, runningId, startId] },
      ]);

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
      assert.deepEqual(await fixture.inventory(), before);
      assert.equal(fixture.launches().length, 2);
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

  it("reads each required layer once per plan and only falls back for missing IDs", async () => {
    await using fixture = new SessionFixture();
    const { agentDir, cwd } = fixture;
    const first = conversationFile(agentDir, cwd, "first");
    const second = conversationFile(agentDir, cwd, "second");
    const archived = archiveConversation(conversationFile(agentDir, cwd, "archived"));
    const duplicate = join(dirname(archived), "duplicate.jsonl");
    writeFileSync(duplicate, readFileSync(first));
    record(fixture, ["first", "second"]);
    const open = spyOn(fs, "openSync");
    function openedFiles() {
      return open.mock.calls
        .map(([path]) => String(path))
        .filter((path) => path.endsWith(".jsonl"))
        .sort();
    }
    try {
      const normal = await planRestore(fixture.config);
      assert.deepEqual(openedFiles(), [first, second].sort());
      assert.deepEqual(normal, [
        { id: "first", cwd, action: "start", file: first },
        { id: "second", cwd, action: "start", file: second },
      ]);
      record(fixture, ["archived", "first", "missing"]);
      open.mockClear();
      const mixed = await planRestore(fixture.config);
      assert.deepEqual(openedFiles(), [first, second, archived, duplicate].sort());
      assert.deepEqual(mixed, [
        { id: "archived", cwd, action: "start", file: archived },
        normal[0],
        { id: "missing", cwd, action: "remove", reason: "saved conversation not found" },
      ]);
    } finally {
      open.mockRestore();
    }
  });

  it("lists candidates in record order without duplicates", async () => {
    const fixture = new SessionFixture();
    try {
      fixture.cli("restore");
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
    try {
      fixture.env.PATH = join(fixture.directory, "missing");
      await withLock(fixture.config, async () => {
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
      });
    } finally {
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
});

function candidates(fixture: SessionFixture) {
  return restoreDocument(fixture)
    .workspaces.flatMap((w) => w.sessions)
    .sort();
}

function record(fixture: SessionFixture, ids: string[]) {
  const generation = randomUUID();
  writeFileSync(
    fixture.snapshot,
    JSON.stringify({ version: 1, generation, workspaces: [{ cwd: fixture.cwd, sessions: ids }] }),
  );
  return generation;
}

function active(fixture: SessionFixture): ListedWorkspace[] {
  return JSON.parse(fixture.cli("list", "--active", "--json"));
}

function listed(fixture: SessionFixture, id: string) {
  const row = active(fixture)
    .flatMap((w) => w.sessions)
    .find((s) => s.id === id);
  assert.ok(row, "Missing active session: " + id);
  return row;
}

function stateArgs(id: string, source: object, state: string, title: string | null = null) {
  return ["state", id, state, "--source", JSON.stringify(source), "--title", JSON.stringify(title)];
}

function detached(id: string, temporary = false) {
  return (
    "Pi session " +
    id +
    "\nAttach with: pi-mux open " +
    (temporary ? "--temporary " : "") +
    id +
    "\n"
  );
}

describe("managed conversations", () => {
  it(
    "requests a graceful exit and forces only the unresponsive target to terminate",
    async () => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "sibling");
      const sibling = await fixture.session("sibling");
      fixture.env.FIXTURE_IGNORE_QUIT = "1";
      openSaved(fixture, "unresponsive");
      const target = await fixture.session("unresponsive");
      const closing = fixture.start("close", "unresponsive");
      const notice = join(fixture.directory, "quit-unresponsive");
      await waitFor(
        "quit request",
        () => existsSync(notice) && readFileSync(notice, "utf8") === String(target.pid),
      );
      assert.equal(platform.processIsRunning(target.pid), true);
      assert.equal(closing.exitCode, null);
      assert.deepEqual(await finish(closing), { status: 0, stdout: "", stderr: "" });
      assert.equal(platform.processIsRunning(target.pid), false);
      assert.deepEqual((await fixture.inventory()).sessions, [sibling]);
      assert.deepEqual(candidates(fixture), ["sibling"]);
    },
    integrationTimeoutMs,
  );
  it(
    "starts a single warm pi for concurrent calls, separates workspaces and stops reusing a saved conversation",
    async () => {
      await using fixture = new SessionFixture();
      const children = [fixture.start("new", "--detached"), fixture.start("new", "--detached")];
      const results = await Promise.all(children.map(finish));
      const before = await fixture.inventory();
      assert.match(before.generation, UUID);
      assert.equal(before.sessions.length, 1);
      const warm = before.sessions[0]!;
      assert.equal(warm.warm, true);
      assert.equal(warm.metadata?.startup, "ready");
      assert.equal(fixture.launches().length, 1);
      for (const result of results)
        assert.deepEqual(result, { status: 0, stdout: detached(warm.id), stderr: "" });
      const other = join(fixture.directory, "other space");
      mkdirSync(other);
      assert.notEqual(fixture.cli("new", "--detached", "--cwd", other), detached(warm.id));
      assert.equal((await fixture.inventory()).sessions.find((s) => s.cwd === other)?.warm, true);
      assert.equal(fixture.cli("new", "--detached"), detached(warm.id));
      writeFileSync(
        warm.metadata!.file,
        JSON.stringify({ type: "session", id: warm.id, cwd: fixture.cwd }) + "\n",
      );
      assert.notEqual(fixture.cli("new", "--detached"), detached(warm.id));
      assert.equal((await fixture.session(warm.id)).pid, warm.pid);
      assert.equal(fixture.launches().length, 3);
      const invalid = fixture.run(["new", "--detached", "--cwd", warm.metadata!.file]);
      assert.equal(invalid.status, 1);
      assert.equal(invalid.stdout, "");
      assert.equal(fixture.launches().length, 3);
    },
    integrationTimeoutMs,
  );

  it(
    "delivers each request once as one argument, returns on acceptance and isolates caller identity",
    async () => {
      await using fixture = new SessionFixture();
      fixture.env.FIXTURE_STALE = "old";
      fixture.cli("new", "--detached");
      delete fixture.env.FIXTURE_STALE;
      const gate = join(fixture.directory, "hold");
      writeFileSync(gate, "");
      const request = ('-long-body-sentinel "double" ‘curly’\r\n' + "a'".repeat(12000)).slice(
        0,
        24000,
      );
      const short = "-short \"quote\" 'single'\r\nsecond line";
      Object.assign(fixture.env, {
        PI_AGENT_GROUP_ID: "parent",
        PI_MUX_AGENT_ORIGIN: "machine",
        PI_SESSION_ID: "caller",
        TICKET_DISPATCH_ID: "inherited",
        TMUX: "outside",
        TMUX_PANE: "%7",
      });
      const results = await Promise.all([
        finish(fixture.start("new", "--detached", "--max", "--group-id", "group-A", request)),
        finish(fixture.start("new", "--detached", short)),
      ]);
      delete fixture.env.PI_MUX_AGENT_ORIGIN;
      const launches = fixture.launches();
      assert.equal(launches.length, 3);
      const warm = launches[0]!;
      assert.equal(warm.env.PI_TMUX_STARTUP_MODE, "warm");
      for (const [index, prompt] of [request, short].entries()) {
        const result = results[index]!;
        assert.equal(result.status, 0, result.stderr);
        const launch = launches.find((entry) => entry.args.at(-1) === prompt);
        assert.ok(launch);
        assert.notEqual(launch.id, warm.id);
        assert.equal(result.stdout, detached(launch.id));
        assert.equal(result.stderr, "");
        assert.deepEqual(launch.args, [
          "--tui-mode",
          "fullscreen",
          "-e",
          join(fixture.agentDir, "extensions", "pi-extensions", "index.ts"),
          "--session-id",
          launch.id,
          ...(index === 0 ? ["--max"] : []),
          "--agent",
          "main",
          "--",
          prompt,
        ]);
        assert.equal(launch.env.PI_AGENT_GROUP_ID, index === 0 ? "group-A" : undefined);
        assert.equal(launch.env.PI_AGENT_START_ORIGIN, "machine");
        for (const key of [
          "PI_MUX_AGENT_ORIGIN",
          "PI_SESSION_ID",
          "TICKET_DISPATCH_ID",
          "TMUX",
          "TMUX_PANE",
          "FIXTURE_STALE",
        ])
          assert.equal(launch.env[key], undefined, key);
        assert.equal(launch.env.PI_TMUX_SOCKET, fixture.socket);
        assert.equal(launch.env.PI_TMUX_SESSION_ID, launch.id);
        assert.equal(launch.env.PI_TMUX_STARTUP_MODE, "create");
        assert.equal(launch.env.PI_HARDWARE_CURSOR, platform.windows ? "1" : undefined);
        assert.equal(launch.env.HOME, fixture.env.HOME);
        assert.equal(launch.tty, true);
        const session = await fixture.session(launch.id);
        assert.equal(session.metadata?.startup, "accepted");
        assert.equal(session.token, launch.env.PI_TMUX_LAUNCH_TOKEN);
      }
      rmSync(gate);
      await waitFor("both ready notifications", async () =>
        (await fixture.inventory()).sessions.every((s) => s.metadata?.startup === "ready"),
      );
      assert.equal(fixture.cli("new", "--detached"), detached(warm.id));
      assert.equal(fixture.launches().length, 3);
      assert.doesNotMatch(
        readFileSync(fixture.socket + ".log", "utf8"),
        /long-body-sentinel|-short/,
      );
    },
    integrationTimeoutMs,
  );

  it(
    "reports a missing server without starting one or altering the saved set",
    async () => {
      await using fixture = new SessionFixture();
      const id = "stopped";
      record(fixture, [id]);
      const before = readFileSync(fixture.snapshot);
      for (const args of [
        ["inspect", id],
        ["snapshot"],
        ["send", id, "test"],
        ["reload", id],
        ["open", "--detached", "--expect-file", join(fixture.directory, "absent.jsonl"), id],
      ]) {
        const result = fixture.run(args);
        assert.equal(result.status, 1, args.join(" "));
        assert.equal(result.stdout, "");
        assert.ok(result.stderr.length > 0);
      }
      assert.equal(fixture.cli("list", "--displayed", "--json"), "[]\n");
      assert.equal(fixture.cli("close", "--if-temporary", id), "");
      assert.deepEqual(readFileSync(fixture.snapshot), before);
      assert.equal(existsSync(fixture.socket), false);
      assert.equal(fixture.cli("close", id), "");
      assert.deepEqual(candidates(fixture), []);
      assert.equal(existsSync(fixture.socket), false);
    },
    integrationTimeoutMs,
  );

  it("rejects moved, mismatched and unrelated files before exact reopen without launching", async () => {
    await using fixture = new SessionFixture();
    fixture.cli("restore");
    const id = "chosen";
    const file = conversationFile(fixture.agentDir, fixture.cwd, id);
    const moved = archiveConversation(file);
    const outside = join(fixture.directory, "outside.jsonl");
    writeFileSync(outside, readFileSync(moved));
    const before = readFileSync(fixture.snapshot);
    for (const [path, target] of [
      [file, id],
      [moved, "other"],
      [outside, id],
    ] as const) {
      const result = fixture.run(["open", "--detached", "--expect-file", path, target]);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, "");
    }
    assert.deepEqual(fixture.launches(), []);
    assert.deepEqual(readFileSync(fixture.snapshot), before);
  });

  it("recovers an unsaved first input by its original id and cwd without passing the draft", async () => {
    await using fixture = new SessionFixture();
    const id = randomUUID();
    const cwd = join(fixture.directory, "original");
    mkdirSync(cwd);
    const draft = platform.windows
      ? join(fixture.env.LOCALAPPDATA!, "pi-mux-first-input", id)
      : join(fixture.stateDirectory, "first-input", id);
    mkdirSync(draft, { recursive: true, mode: 0o700 });
    writeFileSync(join(draft, "context.json"), JSON.stringify({ id, cwd, request: randomUUID() }), {
      mode: 0o600,
    });
    const secret = "unsent draft sentinel";
    writeFileSync(join(draft, "text"), secret, { mode: 0o600 });
    const opened = fixture.run(["open", "--detached", id]);
    assert.equal(opened.status, 0, opened.stderr);
    assert.equal(opened.stdout, detached(id));
    assert.equal(opened.stderr, "");
    const [launch] = fixture.launches();
    assert.equal(launch?.cwd, cwd);
    assert.deepEqual(launch?.args.slice(-2), ["--session-id", id]);
    assert.equal(JSON.stringify(launch).includes(secret), false);
    assert.equal(readFileSync(join(draft, "text"), "utf8"), secret);
  });

  it("defers a corrupt workspace record and repairs missing registration from live metadata", async () => {
    await using fixture = new SessionFixture();
    writeFileSync(fixture.snapshot, "{broken");
    const result = fixture.run(["new", "--detached"]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /workspace registration deferred/);
    assert.equal(readFileSync(fixture.snapshot, "utf8"), "{broken");
    const [session] = (await fixture.inventory()).sessions;
    assert.ok(session);
    const other = join(fixture.directory, "other");
    const generation = randomUUID();
    writeFileSync(
      fixture.snapshot,
      JSON.stringify({ version: 1, generation, workspaces: [{ cwd: other, sessions: ["retry"] }] }),
    );
    const workspaces = active(fixture);
    assert.deepEqual(workspaces, [
      { cwd: other, sessions: [], empty: [] },
      { cwd: fixture.cwd, sessions: [], empty: [{ id: session.id, file: session.metadata!.file }] },
    ]);
    assert.deepEqual(restoreDocument(fixture), {
      version: 1,
      generation,
      workspaces: [
        { cwd: other, sessions: ["retry"] },
        { cwd: fixture.cwd, sessions: [] },
      ],
    });
  });

  it("unregisters only the live workspace requested, preserving files and other retry candidates", async () => {
    await using fixture = new SessionFixture();
    const other = join(fixture.directory, "other");
    mkdirSync(other);
    const file = conversationFile(fixture.agentDir, fixture.cwd, "first");
    const bytes = readFileSync(file);
    conversationFile(fixture.agentDir, other, "second");
    const missing = join(fixture.directory, "missing");
    conversationFile(fixture.agentDir, missing, "retry");
    writeFileSync(
      fixture.snapshot,
      JSON.stringify({
        version: 1,
        generation: randomUUID(),
        workspaces: [
          { cwd: fixture.cwd, sessions: ["first"] },
          { cwd: other, sessions: ["second"] },
          { cwd: missing, sessions: ["retry"] },
        ],
      }),
    );
    const restored = fixture.run(["restore"]);
    assert.equal(restored.status, 2, restored.stderr);
    const sibling = await fixture.session("second");
    const generation = (await fixture.inventory()).generation;
    assert.equal(fixture.cli("workspace", "unregister", fixture.cwd), "");
    fixture.cli("snapshot");
    assert.deepEqual((await fixture.inventory()).sessions, [sibling]);
    assert.deepEqual(restoreDocument(fixture), {
      version: 1,
      generation,
      workspaces: [
        { cwd: other, sessions: ["second"] },
        { cwd: missing, sessions: ["retry"] },
      ],
    });
    assert.deepEqual(readFileSync(file), bytes);
  });
});

describe("pi launch environment", () => {
  const colortermCases = [
    {
      name: "without COLORTERM",
      serverColorterm: "24bit",
      callerColorterm: undefined,
      expected: "truecolor",
    },
    {
      name: "with COLORTERM set",
      serverColorterm: undefined,
      callerColorterm: "24bit",
      expected: "24bit",
    },
  ];
  it.each(colortermCases)(
    "passes $expected to pi when the caller starts it $name, whatever the server started with",
    async ({ serverColorterm, callerColorterm, expected }) => {
      await using fixture = new SessionFixture();
      if (serverColorterm !== undefined) fixture.env.COLORTERM = serverColorterm;
      fixture.cli("new", "--detached");
      if (callerColorterm === undefined) delete fixture.env.COLORTERM;
      else fixture.env.COLORTERM = callerColorterm;
      fixture.cli("new", "--detached", "second request");
      const launch = fixture.launches()[1];
      assert.equal(launch?.env.COLORTERM, expected);
    },
    integrationTimeoutMs,
  );
});

describe("temporary reopen and state publication", () => {
  it(
    "excludes the temporary target before startup restore and promotes the same pi only on running",
    async () => {
      await using fixture = new SessionFixture();
      const id = "temporary";
      const other = "restored";
      const file = conversationFile(fixture.agentDir, fixture.cwd, id, { title: "Saved title" });
      conversationFile(fixture.agentDir, fixture.cwd, other);
      const previous = record(fixture, [id, other]);
      assert.equal(fixture.cli("open", "--temporary", "--detached", id), detached(id, true));
      const original = await fixture.session(id);
      const sibling = await fixture.session(other);
      assert.equal(original.temporary, true);
      assert.equal(sibling.metadata?.startup, "ready");
      assert.deepEqual(
        fixture.launches().map((l) => l.id),
        [other, id],
      );
      assert.deepEqual(candidates(fixture), [other]);
      const before = readFileSync(fixture.snapshot);
      fixture.cli("snapshot", previous);
      assert.deepEqual(readFileSync(fixture.snapshot), before);
      fixture.cli("snapshot");
      const source = await fixture.source(id);
      for (const state of ["compacting", "waiting-approval", "waiting-user"]) {
        const title = 'literal\n"title" #{session_name} ' + state;
        const result = fixture.run(stateArgs(id, source, state, title));
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "");
        assert.equal(result.stderr, "");
        assert.deepEqual(listed(fixture, id), {
          id,
          file,
          state,
          title,
          temporary: true,
          publishPending: null,
        });
        assert.deepEqual(candidates(fixture), [other]);
      }
      const running = stateArgs(id, source, "running", "Published");
      assert.equal(fixture.cli(...running), "");
      assert.deepEqual(listed(fixture, id), {
        id,
        file,
        state: "running",
        title: "Published",
        publishPending: null,
      });
      assert.deepEqual(candidates(fixture), [other, id].sort());
      assert.equal(fixture.cli("open", "--detached", "--temporary", id), detached(id));
      assert.equal((await fixture.session(id)).pid, original.pid);
      const promoted = await fixture.inventory();
      assert.equal(fixture.cli("close", "--if-temporary", id), "");
      assert.deepEqual(await fixture.inventory(), promoted);
      assert.deepEqual(candidates(fixture), [other, id].sort());
      fixture.cli("close", id);
      assert.deepEqual((await fixture.inventory()).sessions, [sibling]);
      assert.deepEqual(candidates(fixture), [other]);
      assert.ok(existsSync(file));
    },
    integrationTimeoutMs,
  );

  it("keeps a temporary reconnection temporary and promotes immediately on ordinary open", async () => {
    await using fixture = new SessionFixture();
    const id = "view";
    conversationFile(fixture.agentDir, fixture.cwd, id);
    fixture.cli("open", "--detached", "--temporary", id);
    const source = await fixture.source(id);
    assert.equal(fixture.cli("open", "--temporary", "--detached", id), detached(id, true));
    assert.deepEqual(candidates(fixture), []);
    assert.deepEqual(await fixture.source(id), source);
    assert.equal(fixture.cli("open", "--detached", id), detached(id));
    assert.deepEqual(candidates(fixture), [id]);
    fixture.cli("restore");
    assert.deepEqual(await fixture.source(id), source);
    assert.equal(fixture.launches().length, 1);
    assert.equal(listed(fixture, id).temporary, undefined);
  });

  it("removes only an undisplayed temporary instance and its candidate, never an absent one", async () => {
    await using fixture = new SessionFixture();
    const id = "view";
    const file = conversationFile(fixture.agentDir, fixture.cwd, id);
    const bytes = readFileSync(file);
    fixture.cli("open", "--temporary", "--detached", id);
    const snapshot = await withLock(fixture.config, async () => {
      const record = restoreDocument(fixture);
      record.generation = randomUUID();
      record.workspaces[0]!.sessions = [id, "absent"];
      writeFileSync(fixture.snapshot, JSON.stringify(record));
      return record;
    });
    const before = await fixture.inventory();
    assert.equal(fixture.cli("close", "--if-temporary", "absent"), "");
    assert.deepEqual(await fixture.inventory(), before);
    assert.deepEqual(restoreDocument(fixture), snapshot);
    const result = fixture.run(["close", "--if-temporary", id]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.deepEqual((await fixture.inventory()).sessions, []);
    assert.deepEqual(candidates(fixture), ["absent"]);
    assert.deepEqual(readFileSync(file), bytes);
  });

  it(
    "returns 75 after publishing running and repairs the pending promotion on retry",
    async () => {
      await using fixture = new SessionFixture();
      const id = "pending";
      conversationFile(fixture.agentDir, fixture.cwd, id);
      fixture.cli("open", "--temporary", "--detached", id);
      const source = await fixture.source(id);
      const running = stateArgs(id, source, "running", "new title");
      await withLock(fixture.config, async () => {
        const started = Date.now();
        const result = fixture.run(running);
        assert.equal(result.status, 75, result.stderr);
        assert.equal(result.stdout, "");
        const inspected = fixture.run(["inspect", id]);
        assert.equal(inspected.status, 75);
        assert.equal(inspected.stdout, "");
        assert.match(inspected.stderr, /holds the lock/);
        const pending = listed(fixture, id);
        assert.equal(pending.temporary, true);
        assert.equal(pending.state, "running");
        assert.equal(pending.title, "new title");
        assert.ok(pending.publishPending && pending.publishPending.attemptAt >= started);
        assert.equal((await fixture.session(id)).blocked, true);
        fixture.cli(...stateArgs(id, source, "waiting-user"));
        assert.deepEqual(listed(fixture, id).publishPending, pending.publishPending);
        assert.equal((await fixture.session(id)).blocked, false);
        assert.deepEqual(candidates(fixture), []);
      });
      fixture.cli(...running);
      assert.equal(listed(fixture, id).publishPending, null);
      assert.equal(listed(fixture, id).temporary, undefined);
      assert.deepEqual(candidates(fixture), [id]);
      assert.deepEqual(await fixture.source(id), source);
      await withLock(fixture.config, async () => {
        assert.equal(fixture.cli(...running), "");
      });
    },
    integrationTimeoutMs,
  );

  it("retries an equal publication after a corrupt snapshot is repaired", async () => {
    await using fixture = new SessionFixture();
    const id = "retry";
    conversationFile(fixture.agentDir, fixture.cwd, id);
    fixture.cli("open", "--temporary", "--detached", id);
    const source = await fixture.source(id);
    const running = stateArgs(id, source, "running");
    const valid = readFileSync(fixture.snapshot);
    writeFileSync(fixture.snapshot, "{broken");
    const failed = fixture.run(running);
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /retry: .*snapshot/);
    assert.equal((await fixture.session(id)).state, "running");
    assert.equal(readFileSync(fixture.snapshot, "utf8"), "{broken");
    writeFileSync(fixture.snapshot, valid);
    fixture.cli(...running);
    assert.deepEqual(candidates(fixture), [id]);
    assert.deepEqual(await fixture.source(id), source);
  });

  it(
    "rejects a stale server, socket, pi or launch token without changing state or restoring it",
    async () => {
      await using fixture = new SessionFixture();
      const id = "identity";
      conversationFile(fixture.agentDir, fixture.cwd, id);
      fixture.cli("open", "--detached", "--temporary", id);
      const source = await fixture.source(id);
      const before = await fixture.inventory();
      const record = readFileSync(fixture.snapshot);
      for (const changed of [
        { pid: source.pid + 1 },
        { serverPid: source.serverPid + 1 },
        { socket: join(fixture.directory, "other.sock") },
        { token: randomUUID() },
      ]) {
        const invalid = { ...source, ...changed };
        for (const args of [
          stateArgs(id, invalid, "running"),
          ["state", id, "--clear", "--source", JSON.stringify(invalid)],
          ["state", id, "--send-delay", "123", "--source", JSON.stringify(invalid)],
        ]) {
          const result = fixture.run(args);
          assert.equal(result.status, 1, result.stderr);
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /state identity:/);
        }
      }
      assert.deepEqual(await fixture.inventory(), before);
      assert.deepEqual(readFileSync(fixture.snapshot), record);
      fixture.cli("close", id);
      assert.equal(fixture.run(stateArgs(id, source, "running")).status, 1);
      assert.deepEqual((await fixture.inventory()).sessions, []);
    },
    integrationTimeoutMs,
  );

  it("overlays send delay before and after saving, preserves the execution state and clears expired delays", async () => {
    await using fixture = new SessionFixture();
    fixture.cli("new", "--detached");
    const [warm] = (await fixture.inventory()).sessions;
    assert.ok(warm?.metadata);
    const {
      id,
      metadata: { file },
    } = warm;
    const source = await fixture.source(id);
    const args = ["--source", JSON.stringify(source)];
    const snapshot = readFileSync(fixture.snapshot);
    fixture.cli("state", id, "--send-delay", String(Date.now() + 60_000), ...args);
    assert.deepEqual(active(fixture)[0]!.empty, [{ id, file, state: "waiting-send" }]);
    assert.equal((await fixture.session(id)).state, "waiting-user");
    writeFileSync(file, JSON.stringify({ type: "session", id, cwd: fixture.cwd }) + "\n");
    const lastRun = { atMs: Date.now(), aborted: true };
    const entries = [
      { atMs: lastRun.atMs - 1, aborted: false },
      lastRun,
      { atMs: lastRun.atMs + 1, aborted: "invalid" },
    ];
    for (const run of entries)
      appendFileSync(
        file,
        JSON.stringify({
          type: "custom",
          customType: "pi-mux-last-run",
          data: { sessionId: id, ...run },
        }) + "\n",
      );
    fixture.cli(...stateArgs(id, source, "waiting-user", "Saved"));
    const row = { id, file, state: "waiting-send", title: "Saved", lastRun, publishPending: null };
    assert.deepEqual(listed(fixture, id), row);
    for (const deadline of ["1", "null"]) {
      fixture.cli("state", id, "--send-delay", deadline, ...args);
      assert.deepEqual(listed(fixture, id), { ...row, state: "waiting-user" });
    }
    assert.deepEqual(readFileSync(fixture.snapshot), snapshot);
    fixture.cli("state", id, "--clear", ...args);
    assert.deepEqual(listed(fixture, id), {
      id,
      file,
      state: null,
      title: null,
      publishPending: null,
    });
  });
});

describe("active and saved lists", () => {
  it(
    "selects the latest name or shaped first user message, preferring a published title",
    async () => {
      await using fixture = new SessionFixture();
      fixture.env.FIXTURE_UNPUBLISHED = "1";
      const id = "listed";
      const file = conversationFile(fixture.agentDir, fixture.cwd, id);
      const entries = [
        { type: "message", message: { role: "system", content: "ignore" } },
        {
          type: "message",
          message: {
            role: "user",
            content: [
              { type: "text", text: "  fix  the\n" },
              { type: "toolCall", text: "ignore" },
              { type: "text", text: "build   now  " },
            ],
          },
        },
        { type: "message", message: { role: "user", content: "later" } },
      ];
      appendFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
      fixture.cli("open", "--detached", id);
      const row = { id, file, state: null, title: "fix the build now", publishPending: null };
      assert.deepEqual(listed(fixture, id), row);
      for (const name of ["Old", "Latest"])
        appendFileSync(file, JSON.stringify({ type: "session_info", name }) + "\n");
      assert.deepEqual(listed(fixture, id), { ...row, title: "Latest" });
      const source = await fixture.source(id);
      fixture.cli(...stateArgs(id, source, "running", "Published"));
      assert.deepEqual(listed(fixture, id), { ...row, state: "running", title: "Published" });
      fixture.cli("state", id, "--clear", "--source", JSON.stringify(source));
      appendFileSync(file, JSON.stringify({ type: "session_info", name: "" }) + "\n");
      assert.deepEqual(listed(fixture, id), row);
      writeFileSync(file, "");
      assert.deepEqual(listed(fixture, id), { ...row, title: null });
      rmSync(file);
      mkdirSync(file);
      assert.deepEqual(listed(fixture, id), { ...row, title: null });
      rmSync(file, { recursive: true });
      assert.deepEqual(active(fixture), [
        { cwd: fixture.cwd, sessions: [], empty: [{ id, file }] },
      ]);
    },
    integrationTimeoutMs,
  );

  it("merges active, empty and inactive sessions with group, title, time and history fields", async () => {
    await using fixture = new SessionFixture();
    const { cwd, agentDir } = fixture;
    const id = "active";
    const file = conversationFile(agentDir, cwd, id, { title: "Saved" });
    appendFileSync(
      file,
      JSON.stringify({
        type: "custom",
        customType: "agents.group",
        data: { sessionId: id, groupId: "group-A" },
      }) + "\n",
    );
    const saved = conversationFile(agentDir, cwd, "idle", { message: "Inactive" });
    fixture.cli("open", "--detached", "--temporary", id);
    fixture.cli(...stateArgs(id, await fixture.source(id), "waiting-approval", "Live"));
    fixture.cli("new", "--detached");
    const warm = (await fixture.inventory()).sessions.find((s) => s.warm)!;
    const row = {
      id,
      file,
      temporary: true,
      state: "waiting-approval",
      title: "Live",
      publishPending: null,
      groupId: "group-A",
    };
    assert.deepEqual(active(fixture), [
      { cwd, sessions: [row], empty: [{ id: warm.id, file: warm.metadata!.file }] },
    ]);
    assert.deepEqual(JSON.parse(fixture.cli("list", "--json")), [
      {
        cwd,
        sessions: [
          {
            ...row,
            active: true,
            saved: true,
            btime: fixtureBtimeMs,
            mtime: fixtureBtimeMs,
            size: statSync(file).size,
            history: { cwd, title: "Saved", source: "normal" },
          },
          {
            id: warm.id,
            file: warm.metadata!.file,
            active: true,
            saved: false,
            state: null,
            title: null,
            publishPending: null,
            btime: null,
            mtime: null,
            size: null,
          },
          {
            id: "idle",
            file: saved,
            active: false,
            saved: true,
            state: null,
            title: "Inactive",
            publishPending: null,
            btime: fixtureBtimeMs,
            mtime: fixtureBtimeMs,
            size: statSync(saved).size,
            history: { cwd, title: "Inactive", source: "normal" },
          },
        ],
      },
    ]);
    assert.deepEqual(tableRows(fixture.cli("list", "--active")), [
      ["WORKSPACE", "SESSION ID", "STATE", "TITLE"],
      [cwd, id, "waiting-approval", "Live"],
      [cwd, warm.id, "unsaved", "-"],
    ]);
    assert.deepEqual(tableRows(fixture.cli("list")), [
      ["WORKSPACE", "SESSION ID", "STATE", "UPDATED (UTC)", "TITLE"],
      [cwd, id, "waiting-approval", "2026-01-01T00:00:02.000Z", "Live"],
      [cwd, warm.id, "unsaved", "-", "-"],
      [cwd, "idle", "inactive", "2026-01-01T00:00:02.000Z", "Inactive"],
    ]);
  });
});

describe("restoration and startup races", () => {
  it.each(["new", "open"])(
    "restores the saved set in the original workspaces before %s",
    async (operation) => {
      await using fixture = new SessionFixture();
      const other = join(fixture.directory, "original");
      mkdirSync(other);
      const first = conversationFile(fixture.agentDir, other, "saved");
      const second = conversationFile(fixture.agentDir, fixture.cwd, "requested");
      writeFileSync(
        fixture.snapshot,
        JSON.stringify({
          version: 1,
          generation: randomUUID(),
          workspaces: [{ cwd: other, sessions: ["saved"] }],
        }),
      );
      fixture.cli(operation, "--detached", ...(operation === "open" ? ["requested"] : []));
      const inventory = await fixture.inventory();
      assert.equal(inventory.restored, true);
      assert.deepEqual(inventory.restoring, []);
      assert.equal(inventory.sessions.length, 2);
      const [restored, requested] = inventory.sessions;
      assert.equal(restored?.id, "saved");
      assert.equal(restored?.cwd, other);
      assert.equal(restored?.metadata?.startup, "ready");
      assert.equal(restored?.metadata?.file, first);
      assert.equal(requested?.cwd, fixture.cwd);
      if (operation === "open") assert.equal(requested.metadata?.file, second);
      assert.deepEqual(candidates(fixture), inventory.sessions.map((s) => s.id).sort());
      assert.deepEqual(JSON.parse(fixture.cli("list", "--displayed", "--json")), []);
      assert.deepEqual(fixture.launches()[0]!.args.slice(-2), ["--session", first]);
    },
    integrationTimeoutMs,
  );

  it(
    "preserves the complete input when restore, automatic snapshots, snapshot, new and open race",
    async () => {
      await using fixture = new SessionFixture();
      for (const id of ["first", "second"]) conversationFile(fixture.agentDir, fixture.cwd, id);
      record(fixture, ["first", "second"]);
      const gate = join(fixture.directory, "hold-first");
      writeFileSync(gate, "");
      const restoring = fixture.start("restore");
      await waitFor("a gated restoration", () => fixture.launches().length === 2);
      const commands = [
        restoring,
        fixture.start("snapshot"),
        fixture.start("restore"),
        fixture.start("new", "--detached"),
        fixture.start("open", "--detached", "first"),
        fixture.start("open", "--detached", "first"),
      ];
      assert.deepEqual(candidates(fixture), ["first", "second"]);
      assert.equal((await fixture.session("first")).metadata, undefined);
      rmSync(gate);
      const results = await Promise.all(commands.map(finish));
      for (const result of results) assert.equal(result.status, 0, result.stderr);
      assert.equal(results[4]!.stdout, detached("first"));
      assert.equal(results[5]!.stdout, detached("first"));
      const inventory = await fixture.inventory();
      assert.deepEqual(inventory.restoring, []);
      assert.equal(inventory.restored, true);
      assert.equal(inventory.sessions.length, 3);
      assert.equal(fixture.launches().length, 3);
      const ids = inventory.sessions.map((s) => s.id).sort();
      assert.equal(new Set(ids).size, 3);
      assert.ok(ids.includes("first") && ids.includes("second"));
      fixture.cli("snapshot");
      assert.deepEqual(candidates(fixture), ids);
      assert.equal(restoreDocument(fixture).generation, inventory.generation);
    },
    integrationTimeoutMs,
  );

  it(
    "refills only a free readiness slot and retries incomplete restore after interruption",
    async () => {
      await using fixture = new SessionFixture();
      const ids = ["one", "two", "three"];
      for (const id of ids) {
        conversationFile(fixture.agentDir, fixture.cwd, id);
        writeFileSync(join(fixture.directory, "hold-" + id), "");
      }
      record(fixture, ids);
      const child = fixture.start("restore");
      await waitFor("two pending starts", () => fixture.launches().length === 2);
      assert.deepEqual(
        (await fixture.inventory()).sessions.map((s) => s.id),
        ["one", "two"],
      );
      rmSync(join(fixture.directory, "hold-two"));
      await waitFor("the third start", () => fixture.launches().length === 3);
      assert.equal((await fixture.session("two")).metadata?.startup, "ready");
      assert.equal((await fixture.session("one")).metadata, undefined);
      child.kill();
      await child.exited;
      await waitFor("inspection after the interrupted restore releases its lock", () => {
        const result = fixture.run(["inspect", "one"]);
        if (result.status === 75) {
          assert.equal(result.stdout, "");
          assert.match(result.stderr, /holds the lock/);
          return false;
        }
        if (platform.windows) {
          assert.equal(result.status, 1);
          assert.match(result.stderr, /has not completed startup restore/);
        } else {
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(result.stdout), { state: "present" });
        }
        return true;
      });
      fixture.cli("snapshot");
      assert.deepEqual(candidates(fixture), [...ids].sort());
      for (const id of ["one", "three"]) rmSync(join(fixture.directory, "hold-" + id));
      fixture.cli("restore");
      const inventory = await fixture.inventory();
      assert.ok(inventory.restored);
      assert.deepEqual(inventory.restoring, []);
      assert.ok(inventory.sessions.every((s) => s.metadata?.startup === "ready"));
      assert.deepEqual(candidates(fixture), [...ids].sort());
      assert.equal(fixture.launches().length, 3);
    },
    integrationTimeoutMs,
  );

  it(
    "rechecks saved files changed while both readiness slots were occupied",
    async () => {
      await using fixture = new SessionFixture();
      const { agentDir, cwd } = fixture;
      conversationFile(agentDir, cwd, "first");
      conversationFile(agentDir, cwd, "second");
      const duplicate = conversationFile(agentDir, cwd, "duplicate");
      const lost = conversationFile(agentDir, cwd, "lost");
      const moved = conversationFile(agentDir, cwd, "moved");
      const unrelated = conversationFile(agentDir, cwd, "other");
      record(fixture, ["first", "second", "duplicate", "lost", "moved", "new"]);
      const gates = ["hold-first", "hold-second"].map((name) => join(fixture.directory, name));
      for (const gate of gates) writeFileSync(gate, "");
      const child = fixture.start("restore");
      await waitFor("two pending starts", async () => {
        using client = await findMux(fixture.socket);
        return (await client?.call({ op: "inventory" }))?.sessions.length === 2;
      });
      writeFileSync(unrelated, readFileSync(duplicate));
      rmSync(lost);
      const archived = archiveConversation(moved);
      const created = conversationFile(agentDir, cwd, "new");
      for (const gate of gates) rmSync(gate);
      const result = await finish(child);
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /Ambiguous session ID: duplicate \(2 files\)/);
      assert.match(result.stderr, /lost: saved conversation not found; removed/);
      assert.equal((await fixture.session("moved")).metadata?.file, archived);
      assert.equal((await fixture.session("new")).metadata?.file, created);
      assert.deepEqual(candidates(fixture), ["duplicate", "first", "moved", "new", "second"]);
      assert.deepEqual((await fixture.inventory()).restoring, [{ id: "duplicate", cwd }]);
    },
    integrationTimeoutMs,
  );

  it("keeps candidates when archive lookup fails without blocking normal saves", async () => {
    await using fixture = new SessionFixture();
    const { agentDir, cwd } = fixture;
    const normal = conversationFile(agentDir, cwd, "normal");
    const archived = archiveConversation(conversationFile(agentDir, cwd, "archived"));
    writeFileSync(archived, "{}\n");
    record(fixture, ["archived", "normal", "missing"]);
    const result = fixture.run(["restore"]);
    assert.equal(result.status, 2, result.stderr);
    for (const id of ["archived", "missing"]) {
      assert.ok(result.stderr.includes(`restore ${id}: Invalid session header: ${archived}`));
    }
    assert.equal((await fixture.session("normal")).metadata?.file, normal);
    assert.deepEqual(candidates(fixture), ["archived", "missing", "normal"]);
  });

  it("rejects conflicting workspace records without replacing them or launching any pi", async () => {
    await using fixture = new SessionFixture();
    const record = JSON.stringify({
      version: 1,
      generation: randomUUID(),
      workspaces: [fixture.cwd, fixture.directory].map((cwd) => ({ cwd, sessions: ["same"] })),
    });
    writeFileSync(fixture.snapshot, record);
    const result = fixture.run(["restore"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Conflicting working directories/);
    assert.equal(readFileSync(fixture.snapshot, "utf8"), record);
    assert.deepEqual((await fixture.inventory()).sessions, []);
    assert.deepEqual(fixture.launches(), []);
  });

  it("keeps failed candidates until finishRestore, drops missing saves and never resurrects a closed id", async () => {
    await using fixture = new SessionFixture();
    const id = "retry";
    const file = conversationFile(fixture.agentDir, fixture.cwd, id);
    writeFileSync(join(dirname(file), "duplicate.jsonl"), readFileSync(file));
    conversationFile(fixture.agentDir, fixture.cwd, "good");
    record(fixture, [id, "missing", "good"]);
    const result = fixture.run(["restore"]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /Ambiguous session ID: retry/);
    assert.match(result.stderr, /missing: saved conversation not found; removed/);
    const inventory = await fixture.inventory();
    assert.equal(inventory.restored, true);
    assert.deepEqual(inventory.restoring, [{ id, cwd: fixture.cwd }]);
    assert.deepEqual(JSON.parse(fixture.cli("inspect", id)), { state: "present" });
    fixture.cli("snapshot");
    assert.deepEqual(candidates(fixture), ["good", id]);
    fixture.cli("close", "--force", id);
    assert.deepEqual((await fixture.inventory()).restoring, []);
    fixture.cli("snapshot");
    assert.deepEqual(candidates(fixture), ["good"]);
    assert.equal(fixture.launches().length, 1);
  });

  it("does not report accepted startup as a completed restore", async () => {
    await using fixture = new SessionFixture();
    const gate = join(fixture.directory, "hold");
    writeFileSync(gate, "");
    fixture.cli("new", "--detached", "request");
    const [target] = (await fixture.inventory()).sessions;
    assert.ok(target);
    conversationFile(fixture.agentDir, fixture.cwd, target.id);
    const plan = JSON.parse(fixture.cli("restore", "--dry-run", "--json"));
    assert.deepEqual(plan, [
      {
        id: target.id,
        cwd: fixture.cwd,
        action: "fail",
        reason: "Running pi has not confirmed initialization completion",
      },
    ]);
    assert.equal(fixture.run(["restore"]).status, 2);
    assert.deepEqual(candidates(fixture), [target.id]);
    rmSync(gate);
    await waitFor(
      "startup completion",
      async () => (await fixture.session(target.id)).metadata?.startup === "ready",
    );
    fixture.cli("restore");
    assert.deepEqual((await fixture.inventory()).restoring, []);
    assert.equal(fixture.launches().length, 1);
  });

  it("preserves existing candidates on an invalid temporary open", async () => {
    await using fixture = new SessionFixture();
    record(fixture, ["missing"]);
    const before = readFileSync(fixture.snapshot);
    const result = fixture.run(["open", "--detached", "--temporary", "missing"]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Session not found/);
    assert.deepEqual(readFileSync(fixture.snapshot), before);
    assert.deepEqual(fixture.launches(), []);
  });
});

describe("dispatch on the dedicated server", () => {
  it("reports no dispatchers and stops none without starting an absent server", async () => {
    await using fixture = new SessionFixture();
    assert.deepEqual(JSON.parse(fixture.cli("inspect", "--dispatch-status", fixture.socket)), {
      dispatchers: [],
    });
    assert.deepEqual(JSON.parse(fixture.cli("inspect", "--stop-dispatch-worker", fixture.socket)), {
      stopped: [],
    });
    if (platform.windows) {
      const result = fixture.run(["inspect", "--dispatch-inventory", fixture.socket]);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
    }
    assert.equal(existsSync(fixture.socket), false);
  });

  it("does not treat an invalid dispatcher endpoint as an absent server", async () => {
    await using fixture = new SessionFixture();
    const socket = join(fixture.directory, "invalid.sock");
    writeFileSync(socket, "invalid");
    for (const option of ["--dispatch-status", "--stop-dispatch-worker"]) {
      const result = fixture.run(["inspect", option, socket], { PI_TMUX_SOCKET: socket });
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.ok(result.stderr);
    }
  });

  it("limits the management probe to an initialized Windows server on the configured socket", async () => {
    await using fixture = new SessionFixture();
    const args = ["inspect", "--management", fixture.socket];
    const absent = fixture.run(args);
    assert.equal(absent.status, 1);
    assert.equal(absent.stdout, "");
    assert.equal(existsSync(fixture.socket), false);
    fixture.cli("restore");
    const before = await fixture.inventory();
    const mismatch = fixture.run(args.with(2, join(fixture.directory, "other.sock")));
    assert.equal(mismatch.status, 1);
    assert.equal(mismatch.stdout, "");
    const result = fixture.run(args);
    if (platform.windows) {
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        state: "ready",
        generation: before.generation,
      });
    } else {
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /requires Windows/);
    }
    assert.deepEqual(await fixture.inventory(), before);
  });
  const ticketId = "20260920-120418.follow-up";
  const name = "handle_20260920-120418_follow-up";
  const prompt = "Review 'quoted'\n--data";
  function ticketArgs(fixture: SessionFixture, owner?: string) {
    const operation = owner ? ["--dispatch-ticket", owner] : ["--dispatch-open-ticket"];
    return [
      "inspect",
      ...operation,
      fixture.socket,
      "project",
      ticketId,
      name,
      fixture.cwd,
      prompt,
    ];
  }

  it.skipIf(platform.windows)(
    "starts for an open ticket without restoring or dropping deferred conversations",
    async () => {
      await using fixture = new SessionFixture();
      conversationFile(fixture.agentDir, fixture.cwd, "saved");
      const generation = record(fixture, ["saved"]);
      const inventory = ["inspect", "--dispatch-inventory", fixture.socket];
      assert.deepEqual(JSON.parse(fixture.cli(...inventory)), { generation: "", sessions: [] });
      assert.equal(existsSync(fixture.socket), false);
      assert.equal(fixture.run(ticketArgs(fixture, "missing")).status, 1);
      assert.equal(existsSync(fixture.socket), false);
      const result = JSON.parse(fixture.cli(...ticketArgs(fixture)));
      const current = await fixture.inventory();
      assert.deepEqual(current.deferred, { generation, ids: ["saved"] });
      assert.equal(current.restored, false);
      assert.equal(current.sessions.length, 1);
      assert.equal(result.instanceId, current.sessions[0]!.instanceId);
      assert.deepEqual(
        fixture.launches().map((l) => l.id),
        [current.sessions[0]!.id],
      );
      fixture.cli("snapshot");
      assert.deepEqual(candidates(fixture), ["saved", current.sessions[0]!.id].sort());
      fixture.cli("restore");
      const restored = await fixture.inventory();
      assert.equal(restored.deferred, undefined);
      assert.equal(restored.restored, true);
      assert.deepEqual(restored.restoring, []);
      assert.equal(restored.sessions.length, 2);
      assert.equal((await fixture.session("saved")).metadata?.startup, "ready");
      assert.equal(JSON.parse(fixture.cli(...inventory)).sessions[0].instanceId, result.instanceId);
    },
  );

  it(
    "uses one ticket instance for matching requests, preserves it on reload and rotates it on recreate",
    async () => {
      await using fixture = new SessionFixture();
      fixture.cli("restore");
      const inventory = ["inspect", "--dispatch-inventory", fixture.socket];
      const command = ticketArgs(fixture);
      const first = JSON.parse(fixture.cli(...command));
      assert.equal(first.state, "launched");
      const [launch] = fixture.launches();
      assert.ok(launch);
      assert.equal(launch.cwd, fixture.cwd);
      assert.equal(launch.env.TICKET_DISPATCH_ROLE, "pi");
      assert.equal(launch.env.TICKET_DISPATCH_ID, ticketId);
      assert.equal(launch.env.TICKET_DISPATCH_PROJECT, "project");
      assert.equal(launch.env.PI_TMUX_SOCKET, fixture.socket);
      assert.deepEqual(launch.args.slice(-2), ["--", prompt]);
      await waitFor("the initial ticket snapshot", () => candidates(fixture).includes(launch.id));
      const initial = JSON.parse(fixture.cli(...inventory));
      assert.deepEqual(JSON.parse(fixture.cli(...command)), { state: "present" });
      assert.deepEqual(JSON.parse(fixture.cli(...ticketArgs(fixture, launch.id))), {
        state: "present",
      });
      assert.deepEqual(JSON.parse(fixture.cli(...ticketArgs(fixture, "absent"))), {
        state: "collision",
      });
      assert.deepEqual(JSON.parse(fixture.cli(...inventory)), initial);
      assert.match(initial.generation, UUID);
      const created = initial.sessions[0].created;
      assert.ok(Number.isSafeInteger(created) && created > 0);
      assert.deepEqual(initial.sessions, [
        { name, project: "project", ticketId, instanceId: first.instanceId, created },
      ]);
      assert.equal(fixture.cli("reload", launch.id), "reloaded " + launch.id + "\n");
      assert.deepEqual(JSON.parse(fixture.cli(...inventory)), initial);
      assert.equal(fixture.launches().length, 2);
      assert.equal(fixture.launches()[1]!.args.includes(prompt), false);
      fixture.cli("close", launch.id);
      assert.deepEqual(JSON.parse(fixture.cli(...inventory)).sessions, []);
      const second = JSON.parse(fixture.cli(...command));
      assert.equal(second.state, "launched");
      assert.notEqual(second.instanceId, first.instanceId);
    },
    integrationTimeoutMs,
  );

  it("binds the dispatcher to a generation, isolates its environment and stops only the worker", async () => {
    await using fixture = new SessionFixture();
    fixture.cli("new", "--detached");
    const before = await fixture.inventory();
    const token = randomUUID();
    const name = "ticket_dispatch_all";
    const script =
      'require("node:fs").writeFileSync("worker.json",JSON.stringify(process.env));setInterval(()=>{},1000);';
    const encoded = Buffer.from(JSON.stringify([Bun.which("node"), "-e", script])).toString(
      "base64",
    );
    const args = [
      "inspect",
      "--create-dispatch-worker",
      fixture.socket,
      before.generation,
      name,
      "",
      token,
      "settings",
      "1",
      fixture.cwd,
      encoded,
    ];
    assert.equal(fixture.run(args.with(3, randomUUID())).status, 1);
    assert.deepEqual((await fixture.inventory()).workers, []);
    assert.equal(fixture.cli(...args), "");
    const log = join(fixture.cwd, "worker.json");
    await waitFor(
      "the dispatcher",
      () => existsSync(log) && readFileSync(log, "utf8").endsWith("}"),
    );
    const env = JSON.parse(readFileSync(log, "utf8"));
    assert.equal(env.TICKET_DISPATCH_WORKER_TOKEN, token);
    assert.equal(env.TICKET_DISPATCH_ROLE, "dispatcher");
    assert.equal(env.TICKET_DISPATCH_SETTINGS, "settings");
    assert.equal(env.PI_TMUX_SOCKET, fixture.socket);
    const status = ["inspect", "--dispatch-status", fixture.socket];
    assert.deepEqual(JSON.parse(fixture.cli(...status)), {
      dispatchers: [{ name, live: true, settings: "settings" }],
    });
    assert.equal(fixture.run(args).status, 1);
    assert.deepEqual((await fixture.inventory()).sessions, before.sessions);
    assert.deepEqual(JSON.parse(fixture.cli("inspect", "--stop-dispatch-worker", fixture.socket)), {
      stopped: [name],
    });
    assert.deepEqual(JSON.parse(fixture.cli(...status)), { dispatchers: [] });
    assert.deepEqual(await fixture.inventory(), before);
  });
});

function openSaved(fixture: SessionFixture, id: string, temporary = false) {
  const file = conversationFile(fixture.agentDir, fixture.cwd, id);
  fixture.cli("open", "--detached", ...(temporary ? ["--temporary"] : []), id);
  return file;
}

describe("message and view delivery", () => {
  it(
    "sends exact attributed text, waits for consumption and requires settlement of the last accepted message",
    async () => {
      await using fixture = new SessionFixture();
      const id = "receiver";
      openSaved(fixture, id);
      const source = await fixture.source(id);
      const first = fixture.run(["send", id, "--wait", "  'text'\n", "line 2"]);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout, "");
      assert.equal(first.stderr, "");
      assert.equal((await fixture.session(id)).state, null);
      const sender = randomUUID();
      const second = fixture.run(["send", "--wait", "5", id, "🧭".repeat(2800)], {
        PI_SESSION_ID: sender,
      });
      assert.equal(second.status, 0, second.stderr);
      assert.equal(second.stdout, "delivered\n");
      assert.equal(second.stderr, "");
      const messages = readFileSync(join(fixture.directory, "messages.jsonl"), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(messages.length, 2);
      assert.notEqual(messages[0].id, messages[1].id);
      for (const [index, message] of messages.entries()) {
        assert.match(message.id, UUID);
        assert.equal(message.at, new Date(message.at).toISOString());
        assert.deepEqual(message, {
          v: 1,
          id: message.id,
          at: message.at,
          from: index === 0 ? "external" : sender,
          text: index === 0 ? "--wait   'text'\n line 2" : "🧭".repeat(2800),
        });
      }
      for (const settledMessageId of [undefined, messages[0].id, messages[1].id]) {
        fixture.cli(...stateArgs(id, { ...source, settledMessageId }, "waiting-user", "settled"));
        const settled = settledMessageId === messages[1].id;
        const session = await fixture.session(id);
        assert.equal(session.state, settled ? "waiting-user" : null);
        assert.equal(session.title, settled ? "settled" : null);
      }
    },
    integrationTimeoutMs,
  );

  it(
    "keeps an unconsumed message after timeout and reports the waiting message ID if the pi exits",
    async () => {
      await using fixture = new SessionFixture();
      fixture.env.FIXTURE_HOLD_MESSAGES = "1";
      const id = "hold-messages";
      openSaved(fixture, id);
      const timeout = fixture.run(["send", "--wait", "1", id, "pending"]);
      assert.equal(timeout.status, 1);
      const path = join(fixture.directory, "messages.jsonl");
      const message = JSON.parse(readFileSync(path, "utf8"));
      assert.match(timeout.stderr, new RegExp("Timed out waiting for message: " + message.id));
      const source = { ...(await fixture.source(id)), settledMessageId: message.id };
      fixture.cli(...stateArgs(id, source, "waiting-user"));
      assert.equal((await fixture.session(id)).state, null);
      openSaved(fixture, "other");
      const sending = fixture.start("send", "--wait", "10", "other", "unread");
      await waitFor("second delivery", () => readFileSync(path, "utf8").includes("unread"));
      const other = JSON.parse(readFileSync(path, "utf8").trimEnd().split("\n")[1]!);
      fixture.cli("close", "--force", "other");
      const failure = await finish(sending);
      assert.equal(failure.status, 1);
      assert.match(failure.stderr, new RegExp("Pi exited before consuming message: " + other.id));
      assert.equal(fixture.run(["send", "other", "again"]).status, 1);
      assert.equal(fixture.launches().length, 2);
    },
    integrationTimeoutMs,
  );

  it("confirms a view on the active file and rejects an identical copy replacing it", async () => {
    await using fixture = new SessionFixture();
    const id = "view";
    const file = openSaved(fixture, id);
    const viewedAt = new Date().toISOString();
    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        id: "answer",
        timestamp: viewedAt,
        message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
      }) + "\n",
    );
    const target = JSON.parse(fixture.cli("metadata", "--view-target", id, file));
    assert.equal(target.file, file);
    assert.match(target.fileIdentity, /^\d+:\d+:-?\d+$/);
    assert.equal(target.responseId, "answer");
    const receipt = { ...target, viewedAt };
    const path = join(fixture.directory, "view.json");
    assert.equal(fixture.cli("record-view", id, JSON.stringify(receipt)), "");
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), receipt);
    rmSync(path);
    renameSync(file, file + ".old");
    writeFileSync(file, readFileSync(file + ".old"));
    const stale = fixture.run(["record-view", id, JSON.stringify(receipt)]);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /does not match the active session file/);
    assert.equal(existsSync(path), false);
  });
});

describe("reload on the dedicated server", () => {
  it(
    "restores an absent server, retains a failed replacement and continues with the remaining targets",
    async () => {
      await using fixture = new SessionFixture();
      for (const id of ["fail", "succeed"]) conversationFile(fixture.agentDir, fixture.cwd, id);
      record(fixture, ["fail", "succeed"]);
      fixture.cli("reload");
      const before = await fixture.inventory();
      assert.deepEqual(
        before.sessions.map((s) => s.id),
        ["fail", "succeed"],
      );
      const failure = join(fixture.directory, "exit-fail");
      writeFileSync(failure, "");
      const result = fixture.run(["reload"]);
      assert.equal(result.status, 2, result.stderr);
      assert.equal(result.stdout, "reloaded succeed\n");
      assert.match(result.stderr, /reload fail:/);
      const after = await fixture.inventory();
      assert.equal(after.generation, before.generation);
      assert.deepEqual(after.restoring, [{ id: "fail", cwd: fixture.cwd }]);
      const sibling = await fixture.session("succeed");
      assert.notEqual(sibling.token, before.sessions[1]!.token);
      assert.ok(sibling.reloadedAt);
      fixture.cli("snapshot");
      assert.deepEqual(candidates(fixture), ["fail", "succeed"]);
      rmSync(failure);
      fixture.cli("restore");
      assert.deepEqual((await fixture.inventory()).restoring, []);
      assert.equal((await fixture.session("fail")).metadata?.startup, "ready");
      assert.deepEqual(await fixture.session("succeed"), sibling);
    },
    integrationTimeoutMs,
  );

  it(
    "does not add late arrivals to an ongoing reload and keeps the empty replacement reusable",
    async () => {
      await using fixture = new SessionFixture();
      fixture.cli("new", "--detached");
      const [warm] = (await fixture.inventory()).sessions;
      assert.ok(warm?.warm);
      const source = await fixture.source(warm.id);
      fixture.cli(...stateArgs(warm.id, source, "waiting-approval"));
      const reload = fixture.start("reload");
      await waitFor(
        "reload of the warm session",
        async () => (await fixture.session(warm.id)).reloadStatus === "waiting-reload",
      );
      openSaved(fixture, "late");
      const later = await fixture.session("late");
      fixture.cli(...stateArgs(warm.id, source, "waiting-user"));
      assert.deepEqual(await finish(reload), {
        status: 0,
        stdout: "reloaded " + warm.id + "\n",
        stderr: "",
      });
      const replacement = await fixture.session(warm.id);
      assert.notEqual(replacement.token, source.token);
      assert.equal(replacement.warm, true);
      assert.equal(fixture.cli("new", "--detached"), detached(warm.id));
      assert.deepEqual(await fixture.session("late"), later);
      assert.equal(fixture.launches().length, 3);
    },
    integrationTimeoutMs,
  );
  it(
    "replaces ready sessions independently, shares a pending replacement and records the publication time",
    async () => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "busy");
      openSaved(fixture, "gated", true);
      openSaved(fixture, "ready");
      const before = await fixture.inventory();
      const source = await fixture.source("busy");
      fixture.cli(...stateArgs("busy", source, "compacting"));
      const gate = join(fixture.directory, "hold-gated");
      writeFileSync(gate, "");
      const started = Date.now();
      const reload = fixture.start("reload");
      await waitFor("ready replacement", async () => !!(await fixture.session("ready")).reloadedAt);
      const timestamp = listed(fixture, "ready").reloadedAt;
      assert.ok(timestamp && timestamp >= started && timestamp <= Date.now());
      assert.equal(listed(fixture, "ready").reloadStatus, undefined);
      assert.equal(listed(fixture, "busy").reloadStatus, "waiting-reload");
      assert.equal(listed(fixture, "gated").reloadStatus, "reloading");
      assert.equal(listed(fixture, "gated").reloadedAt, undefined);
      assert.equal((await fixture.session("gated")).metadata, undefined);
      const concurrent = fixture.start("reload", "gated");
      fixture.cli(...stateArgs("busy", source, "waiting-user"));
      await waitFor("busy replacement", async () => !!(await fixture.session("busy")).reloadedAt);
      assert.equal(reload.exitCode, null);
      assert.equal(concurrent.exitCode, null);
      rmSync(gate);
      const result = await finish(reload);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trimEnd().split("\n").sort(), [
        "reloaded busy",
        "reloaded gated",
        "reloaded ready",
      ]);
      assert.deepEqual(await finish(concurrent), {
        status: 0,
        stdout: "reloaded gated\n",
        stderr: "",
      });
      assert.equal(fixture.launches().length, 6);
      const after = await fixture.inventory();
      assert.equal(after.generation, before.generation);
      for (const old of before.sessions) {
        const current = await fixture.session(old.id);
        assert.notEqual(current.token, old.token);
        assert.notEqual(current.pid, old.pid);
        assert.equal(current.instanceId, old.instanceId);
        assert.equal(current.temporary, old.temporary);
        assert.equal(current.metadata?.file, old.metadata?.file);
        assert.equal(current.reloadStatus, undefined);
        assert.ok(current.reloadedAt && current.reloadedAt >= started);
      }
      assert.equal(listed(fixture, "ready").reloadedAt, timestamp);
      assert.deepEqual(candidates(fixture), ["busy", "ready"]);
      assert.equal(fixture.run(stateArgs("busy", source, "running")).status, 1);
      assert.equal((await fixture.session("busy")).state, "waiting-user");
    },
    integrationTimeoutMs,
  );

  it(
    "waits for drained input and reloads only the selected pi without replaying the request",
    async () => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "unchanged");
      const original = await fixture.session("unchanged");
      fixture.env.FIXTURE_PENDING = "1";
      fixture.cli("new", "--detached", "do not repeat");
      const target = (await fixture.inventory()).sessions.find((session) => session.launchRequest)!;
      const { id } = target;
      const source = await fixture.source(id);
      delete fixture.env.FIXTURE_PENDING;
      const reload = fixture.start("reload", id);
      await waitFor(
        "pending startup input",
        async () => (await fixture.session(id)).reloadStatus === "waiting-reload",
      );
      assert.equal((await fixture.session(id)).metadata?.reloadReadiness, "pending");
      assert.equal(fixture.launches().length, 2);
      fixture.cli("state", id, "--startup-input-drained", "--source", JSON.stringify(source));
      assert.deepEqual(await finish(reload), {
        status: 0,
        stdout: "reloaded " + id + "\n",
        stderr: "",
      });
      assert.deepEqual(await fixture.session("unchanged"), original);
      assert.notEqual((await fixture.session(id)).token, target.token);
      assert.equal(fixture.launches().length, 3);
      assert.ok(!fixture.launches().at(-1)!.args.includes("do not repeat"));
      assert.equal(fixture.run(["reload", "unknown"]).status, 1);
      assert.equal(fixture.launches().length, 3);
    },
    integrationTimeoutMs,
  );

  it("drops an interrupted reload wait without replacing a busy pi", async () => {
    await using fixture = new SessionFixture();
    openSaved(fixture, "busy");
    fixture.cli(...stateArgs("busy", await fixture.source("busy"), "running"));
    const original = await fixture.session("busy");
    const child = fixture.start("reload");
    await waitFor(
      "reload wait",
      async () => (await fixture.session("busy")).reloadStatus === "waiting-reload",
    );
    child.kill();
    await child.exited;
    await waitFor("cancelled wait", async () => !(await fixture.session("busy")).reloadStatus);
    assert.deepEqual(await fixture.session("busy"), original);
    assert.equal(fixture.launches().length, 1);
  });
});

const browserCommand = [
  "uvx",
  "--from",
  "git+https://github.com/CatBraaain/stealthweb",
  "stealthweb",
  "server",
  "stop",
];

describe("stop and restart", () => {
  it(
    "refuses to stop the successor when another restart changes the generation during a wait",
    async () => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "busy");
      const generation = (await fixture.inventory()).generation;
      fixture.cli(...stateArgs("busy", await fixture.source("busy"), "running"));
      const waiting = fixture.start("restart");
      let output = "";
      const reading = (async () => {
        for await (const chunk of waiting.stderr) output += Buffer.from(chunk).toString();
      })();
      await waitFor("restart wait", () => output.includes("busy (running)"));
      fixture.cli("restart", "--force");
      await reading;
      assert.equal(await waiting.exited, 1, output);
      assert.match(output, /Dedicated server changed while waiting to stop/);
      const after = await fixture.inventory();
      assert.notEqual(after.generation, generation);
      assert.equal((await fixture.session("busy")).state, "waiting-user");
      assert.deepEqual(candidates(fixture), ["busy"]);
      assert.equal(fixture.launches().length, 2);
      assert.deepEqual(
        JSON.parse(readFileSync(join(fixture.directory, "browser.jsonl"), "utf8")),
        browserCommand,
      );
    },
    integrationTimeoutMs,
  );
  it.each(["stop", "restart"])(
    "waits on a changing set of busy sessions without blocking state, list or new during %s",
    async (operation) => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "saved");
      openSaved(fixture, "temporary", true);
      const original = await fixture.inventory();
      const saved = await fixture.source("saved");
      const temporary = await fixture.source("temporary");
      fixture.cli(...stateArgs("saved", saved, "running"));
      fixture.cli("state", "temporary", "--clear", "--source", JSON.stringify(temporary));
      const child = fixture.start(operation);
      let output = "";
      const reading = (async () => {
        for await (const chunk of child.stderr) output += Buffer.from(chunk).toString();
      })();
      await waitFor("busy session report", () => output.includes("temporary (unpublished)"));
      assert.equal(
        output,
        "pi-mux: " +
          operation +
          ": waiting for waiting-user: 2/2 busy:\n  saved (running)\n  temporary (unpublished)\n",
      );
      assert.equal(listed(fixture, "saved").state, "running");
      fixture.env.FIXTURE_PENDING = "1";
      fixture.env.PI_CODING_AGENT_SESSION_DIR = sessionGroupDirectory(
        fixture.agentDir,
        fixture.cwd,
      );
      fixture.cli("new", "--detached", "pending input");
      delete fixture.env.FIXTURE_PENDING;
      const startup = (await fixture.inventory()).sessions.find((s) => s.launchRequest)!;
      await waitFor("startup report", () => output.includes(startup.id + " (startup)"));
      fixture.cli(...stateArgs("saved", saved, "waiting-approval"));
      await waitFor("approval report", () => output.includes("saved (waiting-approval)"));
      fixture.cli(...stateArgs("temporary", temporary, "waiting-user"));
      fixture.cli(...stateArgs("saved", saved, "waiting-user"));
      await waitFor("startup only", () =>
        output.includes("1/3 busy:\n  " + startup.id + " (startup)"),
      );
      assert.equal((await fixture.inventory()).generation, original.generation);
      assert.equal(child.exitCode, null);
      fixture.cli(
        "state",
        startup.id,
        "--startup-input-drained",
        "--source",
        JSON.stringify(await fixture.source(startup.id)),
      );
      await reading;
      assert.equal(await child.exited, 0, output);
      assert.equal(await new Response(child.stdout).text(), "");
      assert.deepEqual(
        JSON.parse(readFileSync(join(fixture.directory, "browser.jsonl"), "utf8")),
        browserCommand,
      );
      assert.deepEqual(candidates(fixture), ["saved"]);
      if (operation === "stop") {
        assert.equal(await findMux(fixture.socket), undefined);
        assert.equal(fixture.launches().length, 3);
        fixture.cli("restore");
      }
      const current = await fixture.inventory();
      assert.notEqual(current.generation, original.generation);
      assert.equal(restoreDocument(fixture).generation, current.generation);
      assert.deepEqual(
        current.sessions.map((s) => s.id),
        ["saved"],
      );
      const replacement = await fixture.session("saved");
      assert.notEqual(replacement.token, saved.token);
      assert.equal(replacement.cwd, fixture.cwd);
      assert.equal(replacement.metadata?.file, original.sessions[0]?.metadata?.file);
      assert.equal(replacement.state, "waiting-user");
      assert.deepEqual(JSON.parse(fixture.cli("list", "--displayed", "--json")), []);
      assert.equal(fixture.launches().length, 4);
      await assert.rejects(connectMux(fixture.socket, original.generation), /generation changed/);
    },
    integrationTimeoutMs,
  );

  it.each(["stop", "restart"])(
    "forces %s without skipping the save, generation or browser checks",
    async (operation) => {
      await using fixture = new SessionFixture();
      const file = openSaved(fixture, "normal");
      const bytes = readFileSync(file);
      const source = await fixture.source("normal");
      const generation = (await fixture.inventory()).generation;
      fixture.cli(...stateArgs("normal", source, "compacting"));
      const browser = join(fixture.directory, "browser.jsonl");
      const valid = readFileSync(fixture.snapshot);
      writeFileSync(fixture.snapshot, "{");
      const rejected = fixture.run([operation, "--force"]);
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /snapshot/);
      assert.deepEqual(await fixture.source("normal"), source);
      assert.equal(readFileSync(fixture.snapshot, "utf8"), "{");
      assert.equal(existsSync(browser), false);
      writeFileSync(fixture.snapshot, valid);
      const result = fixture.run([operation, "--force"], { FIXTURE_BROWSER_STATUS: "9" });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /stealthweb server stop failed with exit code 9/);
      assert.doesNotMatch(result.stderr, /waiting for waiting-user/);
      assert.deepEqual(JSON.parse(readFileSync(browser, "utf8")), browserCommand);
      assert.deepEqual(readFileSync(file), bytes);
      assert.deepEqual(candidates(fixture), ["normal"]);
      if (operation === "stop") {
        assert.equal(await findMux(fixture.socket), undefined);
        assert.equal(restoreDocument(fixture).generation, generation);
      } else {
        assert.notEqual((await fixture.inventory()).generation, generation);
        assert.notEqual((await fixture.source("normal")).token, source.token);
        assert.equal((await fixture.session("normal")).state, "waiting-user");
      }
    },
    integrationTimeoutMs,
  );

  it(
    "returns 2 on restoration failure even after browser stop fails and retains the candidate for retry",
    async () => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "retry");
      const generation = (await fixture.inventory()).generation;
      const failure = join(fixture.directory, "exit");
      writeFileSync(failure, "");
      const result = fixture.run(["restart"], { FIXTURE_BROWSER_STATUS: "17" });
      assert.equal(result.status, 2, result.stderr);
      assert.match(result.stderr, /stealthweb server stop failed with exit code 17/);
      assert.match(result.stderr, /restore retry:/);
      assert.notEqual((await fixture.inventory()).generation, generation);
      assert.deepEqual(candidates(fixture), ["retry"]);
      rmSync(failure);
      fixture.cli("restore");
      assert.equal((await fixture.session("retry")).metadata?.startup, "ready");
    },
    integrationTimeoutMs,
  );

  it(
    "keeps registrations on an absent server, skips browser stop and restores only on restart",
    async () => {
      await using fixture = new SessionFixture();
      conversationFile(fixture.agentDir, fixture.cwd, "saved");
      const generation = record(fixture, ["saved"]);
      const snapshot = readFileSync(fixture.snapshot);
      fixture.cli("stop");
      assert.equal(await findMux(fixture.socket), undefined);
      assert.deepEqual(readFileSync(fixture.snapshot), snapshot);
      fixture.cli("restart");
      assert.equal(existsSync(join(fixture.directory, "browser.jsonl")), false);
      assert.notEqual((await fixture.inventory()).generation, generation);
      assert.equal((await fixture.session("saved")).metadata?.startup, "ready");
      assert.deepEqual(candidates(fixture), ["saved"]);
    },
    integrationTimeoutMs,
  );

  it(
    "rejects lifecycle operations from managed pi or dispatcher processes before side effects",
    async () => {
      await using fixture = new SessionFixture();
      openSaved(fixture, "guard");
      const before = await fixture.inventory();
      const snapshot = readFileSync(fixture.snapshot);
      const managed: Record<string, string>[] = [
        { PI_TMUX_SESSION_ID: "guard" },
        { PI_TMUX_LAUNCH_TOKEN: before.sessions[0]!.token },
        { TICKET_DISPATCH_ROLE: "dispatcher" },
      ];
      for (const operation of ["restart", "stop", "reload"]) {
        for (const env of managed) {
          const result = fixture.run([operation], env);
          assert.equal(result.status, 1);
          assert.match(result.stderr, /outside the dedicated server/);
        }
      }
      assert.deepEqual(await fixture.inventory(), before);
      assert.deepEqual(readFileSync(fixture.snapshot), snapshot);
      assert.equal(existsSync(join(fixture.directory, "browser.jsonl")), false);
    },
    integrationTimeoutMs,
  );
});
