import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { activeSessionIds, selectArchiveTargets } from "./gc";
import type { ListedWorkspace } from "./session-list";

const source = join(import.meta.dir, "main.ts");
const testRoot = "/tmp/work/dotfiles/pi-mux-gc";
const KEEP_COUNT = 50;
const newestActivityMs = Date.parse("2026-01-01T00:00:00.000Z");

type SavedSession = { id: string; file: string };

type Pane = { id: string; cwd: string; file: string };

class GcFixture {
  readonly directory: string;
  readonly agentDir: string;
  readonly cwd: string;
  readonly otherCwd: string;
  readonly restoreState: string;
  readonly env: Record<string, string>;
  readonly preloads: string[] = [];

  constructor() {
    mkdirSync(testRoot, { recursive: true });
    this.directory = mkdtempSync(join(testRoot, "test-"));
    this.agentDir = join(this.directory, "agent");
    this.cwd = join(this.directory, "workspace");
    this.otherCwd = join(this.directory, "other-workspace");
    this.restoreState = join(this.agentDir, "pi-tmux", "pi-mux-restore.json");
    this.env = {
      PATH: `${join(this.directory, "bin")}:${process.env.PATH ?? ""}`,
      HOME: join(this.directory, "home"),
      XDG_RUNTIME_DIR: join(this.directory, "runtime"),
      XDG_CACHE_HOME: join(this.directory, "cache"),
      PI_CODING_AGENT_DIR: this.agentDir,
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
    };
    for (const directory of [
      "bin",
      "runtime/pi-tmux",
      "agent/pi-tmux",
      "workspace",
      "other-workspace",
    ])
      mkdirSync(join(this.directory, directory), { recursive: true, mode: 0o700 });
    this.writeRestoreState([]);
    this.writeTmuxMock();
  }

  writeRestoreState(sessions: readonly string[]): void {
    writeFileSync(
      this.restoreState,
      JSON.stringify({
        version: 1,
        generation: sessions.length > 0 ? "generation" : "",
        workspaces: [
          { cwd: this.cwd, sessions: [...sessions] },
          { cwd: this.otherCwd, sessions: [] },
        ],
      }),
    );
  }

  groupDirectory(cwd: string): string {
    return join(this.agentDir, "sessions", `--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`);
  }

  writeSession(cwd: string, listedPosition: number): SavedSession {
    const group = this.groupDirectory(cwd);
    mkdirSync(group, { recursive: true });
    const id = randomUUID();
    const file = join(group, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
    const timestamp = new Date(newestActivityMs - listedPosition * 1000).toISOString();
    writeFileSync(
      file,
      [
        { type: "session", version: 1, id, cwd, timestamp },
        {
          type: "message",
          id: "e2",
          parentId: null,
          timestamp,
          message: { role: "user", content: [] },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    return { id, file };
  }

  writeSessions(cwd: string, count: number, firstPosition = 0): SavedSession[] {
    return Array.from({ length: count }, (_, index) =>
      this.writeSession(cwd, firstPosition + index),
    );
  }

  writePanes(panes: Pane[]): void {
    writeFileSync(join(this.directory, "panes.json"), JSON.stringify(panes));
  }

  removeBeforeRename(sourceFile: string, pathToRemove: string): void {
    const preload = join(this.directory, "remove-before-rename.ts");
    writeFileSync(
      preload,
      `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const rename = fs.renameSync;
spyOn(fs, "renameSync").mockImplementation((from, to) => {
  if (from === ${JSON.stringify(sourceFile)}) fs.rmSync(${JSON.stringify(pathToRemove)}, { recursive: true });
  return rename(from, to);
});
`,
    );
    this.preloads.push("--preload", preload);
  }

  run(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, ["run", ...this.preloads, source, "gc", ...args], {
      cwd: this.cwd,
      env: { ...this.env, ...env },
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  cleanup(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }

  private writeTmuxMock(): void {
    writeFileSync(
      join(this.directory, "bin", "tmux"),
      `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const directory = ${JSON.stringify(this.directory)};
const args = process.argv.slice(6);
switch (args[0]) {
  case "list-panes":
    if (process.env.TEST_LIST_PANES_ERROR) {
      console.error(process.env.TEST_LIST_PANES_ERROR);
      process.exitCode = 1;
      break;
    }
    if (process.env.TEST_CUSTOM_SESSION_DIR)
      writeFileSync(directory + "/agent/settings.json", JSON.stringify({ sessionDir: process.env.TEST_CUSTOM_SESSION_DIR }));
    if (!existsSync(directory + "/panes.json")) break;
    for (const pane of JSON.parse(readFileSync(directory + "/panes.json", "utf8")))
      console.log(["%1", "$1", "pi-test", Buffer.from(JSON.stringify({ id: pane.id, cwd: pane.cwd, file: pane.file, pid: process.pid, startup: "ready" })).toString("base64"), process.pid, "0"].join("\\t"));
    break;
  case "-C": {
    let sequence = 1;
    for (let index = 1; index < args.length; index += 5) {
      console.log("%begin 1 " + sequence + " 0\\n%end 1 " + sequence++ + " 0");
      const command = args[index + 3];
      const tokens = (command.match(/"(?:\\\\.|[^"\\\\])*"/g) ?? []).map((token) => JSON.parse(token.replaceAll("\\\\$", "$")));
      console.log("%begin 1 " + sequence + " 0");
      const isTemporaryQuery = tokens[0] === "show-environment" && tokens.at(-1) === "PI_TMUX_TEMPORARY";
      if (isTemporaryQuery) console.log("unknown variable: PI_TMUX_TEMPORARY");
      else if (tokens[0] !== "show-options") throw new Error("Unexpected mock batch command: " + command);
      console.log((isTemporaryQuery ? "%error" : "%end") + " 1 " + sequence++ + " 0");
      if (isTemporaryQuery) process.exitCode = 1;
    }
    console.log("%exit");
    break;
  }
  default:
    console.error("Unexpected mock tmux command: " + args.join(" "));
    process.exitCode = 99;
}
`,
      { mode: 0o700 },
    );
  }
}

function archivedPath(file: string): string {
  return join(dirname(file), "archive", basename(file));
}

function moves(sessions: readonly SavedSession[]) {
  return sessions.map(({ file }) => ({ from: file, to: archivedPath(file) }));
}

function storedCopies(sessions: readonly SavedSession[]) {
  return {
    original: sessions.filter(({ file }) => existsSync(file)),
    archived: sessions.filter(({ file }) => existsSync(archivedPath(file))),
  };
}

describe("selectArchiveTargets", () => {
  const group = join("/sessions", "--workspace--");
  const otherGroup = join("/sessions", "--other--");
  const defaultGroups = new Set([group, otherGroup]);

  function entries(count: number, directory = group) {
    return Array.from({ length: count }, (_, index) => ({
      id: `session-${index}`,
      file: join(directory, `session-${index}.jsonl`),
    }));
  }

  it("keeps the first 50 sessions of a cwd group and selects the rest", () => {
    const listed = entries(KEEP_COUNT + 1);
    const targets = selectArchiveTargets(listed, new Set(), new Set(), defaultGroups);
    assert.deepEqual(targets, [listed[KEEP_COUNT]]);
  });

  it("rejects the entire list when even one file is outside the default groups", () => {
    const listed = [...entries(KEEP_COUNT + 1), ...entries(1, "/sessions-custom")];
    assert.deepEqual(selectArchiveTargets(listed, new Set(), new Set(), defaultGroups), []);
  });

  it("selects nothing when every cwd group has at most 50 sessions", () => {
    const listed = [...entries(KEEP_COUNT), ...entries(KEEP_COUNT, otherGroup)];
    const targets = selectArchiveTargets(listed, new Set(), new Set(), defaultGroups);
    assert.deepEqual(targets, []);
  });

  it("counts the kept sessions per cwd group", () => {
    const listed = [...entries(KEEP_COUNT + 1), ...entries(KEEP_COUNT + 1, otherGroup)];
    const targets = selectArchiveTargets(listed, new Set(), new Set(), defaultGroups);
    assert.deepEqual(targets, [listed[KEEP_COUNT], listed[2 * KEEP_COUNT + 1]]);
  });

  it("counts active sessions toward the 50 kept sessions", () => {
    const listed = entries(KEEP_COUNT + 1);
    const targets = selectArchiveTargets(
      listed,
      new Set([listed[0]!.id]),
      new Set(),
      defaultGroups,
    );
    assert.deepEqual(targets, [listed[KEEP_COUNT]]);
  });

  it("does not select active sessions beyond the 50 kept sessions", () => {
    const listed = entries(KEEP_COUNT + 2);
    const targets = selectArchiveTargets(
      listed,
      new Set([listed[KEEP_COUNT]!.id]),
      new Set(),
      defaultGroups,
    );
    assert.deepEqual(targets, [listed[KEEP_COUNT + 1]]);
  });

  it("counts excluded sessions toward the 50 kept sessions", () => {
    const listed = entries(KEEP_COUNT + 1);
    const targets = selectArchiveTargets(
      listed,
      new Set(),
      new Set([listed[0]!.id]),
      defaultGroups,
    );
    assert.deepEqual(targets, [listed[KEEP_COUNT]]);
  });

  it("does not select excluded sessions beyond the 50 kept sessions", () => {
    const listed = entries(KEEP_COUNT + 2);
    const targets = selectArchiveTargets(
      listed,
      new Set(),
      new Set([listed[KEEP_COUNT]!.id]),
      defaultGroups,
    );
    assert.deepEqual(targets, [listed[KEEP_COUNT + 1]]);
  });

  it("selects sessions without activity time after the kept ones, in listing order", () => {
    function withActivity(index: number) {
      return {
        id: `timed-${index}`,
        file: join(group, `timed-${index}.jsonl`),
        mtime: 1000 - index,
      };
    }
    function withoutActivity(index: number) {
      return { id: `untimed-${index}`, file: join(group, `untimed-${index}.jsonl`), mtime: null };
    }
    const listed = [
      ...Array.from({ length: KEEP_COUNT }, (_, index) => withActivity(index)),
      withoutActivity(0),
      withoutActivity(1),
    ];
    const targets = selectArchiveTargets(listed, new Set(), new Set(), defaultGroups);
    assert.deepEqual(targets, [withoutActivity(0), withoutActivity(1)]);
  });
});

describe("activeSessionIds", () => {
  it("collects the IDs of both saved and unsaved running sessions", () => {
    const workspaces: ListedWorkspace[] = [
      {
        cwd: "/workspace",
        sessions: [
          {
            id: "saved",
            file: "/workspace/saved.jsonl",
            state: null,
            title: null,
            publishPending: null,
          },
        ],
        empty: [{ id: "unsaved", file: "/workspace/unsaved.jsonl" }],
      },
      {
        cwd: "/other",
        sessions: [],
        empty: [{ id: "unsaved-2", file: "/other/unsaved-2.jsonl" }],
      },
    ];
    assert.deepEqual(activeSessionIds(workspaces), new Set(["saved", "unsaved", "unsaved-2"]));
  });
});

describe("gc", () => {
  it.skipIf(process.platform === "win32")(
    "moves the sessions beyond the 50 kept in each cwd group to archive/",
    () => {
      const fixture = new GcFixture();
      try {
        const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const archived = fixture.writeSessions(fixture.cwd, 2, KEEP_COUNT);
        const otherKept = fixture.writeSessions(fixture.otherCwd, KEEP_COUNT, 100);
        const otherArchived = fixture.writeSessions(fixture.otherCwd, 1, 100 + KEEP_COUNT);
        const restoreBefore = readFileSync(fixture.restoreState, "utf8");

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.ok(result.stdout.endsWith("\n"));
        assert.deepEqual(JSON.parse(result.stdout), {
          moved: moves([...archived, ...otherArchived]),
          failed: [],
        });
        assert.deepEqual(storedCopies([...kept, ...otherKept, ...archived, ...otherArchived]), {
          original: [...kept, ...otherKept],
          archived: [...archived, ...otherArchived],
        });
        assert.equal(readFileSync(fixture.restoreState, "utf8"), restoreBefore);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")("keeps the sessions given with --exclude", () => {
    const fixture = new GcFixture();
    try {
      const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
      const excluded = fixture.writeSession(fixture.cwd, KEEP_COUNT);
      const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);

      const result = fixture.run(["--json", "--exclude", excluded.id]);

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { moved: moves([archived]), failed: [] });
      assert.deepEqual(storedCopies([...kept, excluded, archived]), {
        original: [...kept, excluded],
        archived: [archived],
      });
    } finally {
      fixture.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")("keeps sessions whose pi is running", () => {
    const fixture = new GcFixture();
    try {
      const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
      const running = fixture.writeSession(fixture.cwd, KEEP_COUNT);
      const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
      fixture.writePanes([{ id: running.id, cwd: fixture.cwd, file: running.file }]);

      const result = fixture.run(["--json"]);

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { moved: moves([archived]), failed: [] });
      assert.deepEqual(storedCopies([...kept, running, archived]), {
        original: [...kept, running],
        archived: [archived],
      });
    } finally {
      fixture.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")(
    "keeps sessions held by the restore record beyond the 50 kept",
    () => {
      const fixture = new GcFixture();
      try {
        const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const held = fixture.writeSession(fixture.cwd, KEEP_COUNT);
        const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
        fixture.writeRestoreState([held.id]);

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { moved: moves([archived]), failed: [] });
        assert.deepEqual(storedCopies([...kept, held, archived]), {
          original: [...kept, held],
          archived: [archived],
        });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps sessions whose ID appears in a running pi that has not saved a file",
    () => {
      const fixture = new GcFixture();
      try {
        const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const running = fixture.writeSession(fixture.cwd, KEEP_COUNT);
        const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
        fixture.writePanes([
          { id: running.id, cwd: fixture.cwd, file: join(fixture.directory, "unsaved.jsonl") },
        ]);

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { moved: moves([archived]), failed: [] });
        assert.deepEqual(storedCopies([...kept, running, archived]), {
          original: [...kept, running],
          archived: [archived],
        });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports archive name conflicts in target order and continues moving other sessions",
    () => {
      const fixture = new GcFixture();
      try {
        fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const blocked = fixture.writeSession(fixture.cwd, KEEP_COUNT);
        const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
        const alsoBlocked = fixture.writeSession(fixture.cwd, KEEP_COUNT + 2);
        const failed = [blocked, alsoBlocked].map(({ file }) => ({
          file,
          error: `archive/ already has a file with the same name: ${archivedPath(file)}`,
        }));
        mkdirSync(dirname(archivedPath(blocked.file)), { recursive: true });
        for (const { file } of failed)
          writeFileSync(archivedPath(file), "existing archive content\n");

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { moved: moves([archived]), failed });
        assert.equal(
          result.stderr,
          failed
            .map(({ file, error }) => `pi-mux: gc: cannot archive ${file}: ${error}\n`)
            .join(""),
        );
        for (const { file } of failed) {
          assert.equal(readFileSync(archivedPath(file), "utf8"), "existing archive content\n");
          assert.ok(existsSync(file), file);
        }
        assert.deepEqual(storedCopies([archived]), { original: [], archived: [archived] });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "silently skips a source that disappears before rename",
    () => {
      const fixture = new GcFixture();
      try {
        fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const vanished = fixture.writeSession(fixture.cwd, KEEP_COUNT);
        fixture.removeBeforeRename(vanished.file, vanished.file);

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(storedCopies([vanished]), { original: [], archived: [] });
        assert.deepEqual(JSON.parse(result.stdout), { moved: [], failed: [] });
        assert.equal(result.stderr, "");
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports a missing destination directory when the source still exists",
    () => {
      const fixture = new GcFixture();
      try {
        fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const { file } = fixture.writeSession(fixture.cwd, KEEP_COUNT);
        fixture.removeBeforeRename(file, dirname(archivedPath(file)));

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.ok(existsSync(file));
        const { moved, failed } = JSON.parse(result.stdout);
        assert.deepEqual(moved, []);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].file, file);
        assert.match(failed[0].error, /ENOENT/);
        assert.equal(result.stderr, `pi-mux: gc: cannot archive ${file}: ${failed[0].error}\n`);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "prints the number of archived sessions without --json",
    () => {
      const fixture = new GcFixture();
      try {
        fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        fixture.writeSessions(fixture.cwd, 2, KEEP_COUNT);

        const result = fixture.run([]);

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, "archived 2 sessions to archive/\n");
        assert.equal(result.stderr, "");
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")("prints zero when there is nothing to archive", () => {
    const fixture = new GcFixture();
    try {
      const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);

      const result = fixture.run([]);

      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, "archived 0 sessions to archive/\n");
      assert.deepEqual(storedCopies(kept), { original: kept, archived: [] });
      assert.ok(!existsSync(join(dirname(kept[0]!.file), "archive")));
    } finally {
      fixture.cleanup();
    }
  });

  it.skipIf(process.platform === "win32")(
    "moves nothing when the session directory is customized",
    () => {
      const fixture = new GcFixture();
      try {
        const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const stale = fixture.writeSessions(fixture.cwd, 2, KEEP_COUNT);

        const result = fixture.run(["--json"], {
          PI_CODING_AGENT_SESSION_DIR: join(fixture.directory, "custom-sessions"),
        });

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '{"moved":[],"failed":[]}\n');
        assert.deepEqual(storedCopies([...kept, ...stale]), {
          original: [...kept, ...stale],
          archived: [],
        });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "moves nothing if settings select a custom root during the pane query",
    () => {
      const fixture = new GcFixture();
      try {
        const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
        const customRoot = fixture.groupDirectory(fixture.cwd);
        const result = fixture.run(["--json"], { TEST_CUSTOM_SESSION_DIR: customRoot });

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(
          JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8")),
          { sessionDir: customRoot },
        );
        assert.deepEqual(JSON.parse(result.stdout), { moved: [], failed: [] });
        assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "reports zero moves if settings select a regular file during the pane query",
    () => {
      const fixture = new GcFixture();
      try {
        const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
        const customRoot = join(fixture.directory, "not-a-directory");
        writeFileSync(customRoot, "");

        const result = fixture.run(["--json"], { TEST_CUSTOM_SESSION_DIR: customRoot });

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, '{"moved":[],"failed":[]}\n');
        assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails without moving sessions or printing results when the pane query fails",
    () => {
      const fixture = new GcFixture();
      try {
        const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
        const result = fixture.run(["--json"], {
          TEST_LIST_PANES_ERROR: "mock pane query failure",
        });

        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /mock pane query failure/);
        assert.equal(result.stdout, "");
        assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails without moving sessions when the restore record is invalid",
    () => {
      const fixture = new GcFixture();
      try {
        const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
        writeFileSync(fixture.restoreState, "not json");

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /Cannot read snapshot/);
        assert.equal(result.stdout, "");
        assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "fails without moving sessions or printing results when a registered group cannot be listed",
    () => {
      const fixture = new GcFixture();
      try {
        const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
        const unreadableGroup = fixture.groupDirectory(fixture.otherCwd);
        writeFileSync(unreadableGroup, "not a directory");
        const result = fixture.run(["--json"]);

        assert.equal(result.status, 1, result.stderr);
        assert.match(result.stderr, /ENOTDIR/);
        assert.equal(result.stdout, "");
        assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
      } finally {
        fixture.cleanup();
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "protects the session of a running pi without registering its workspace",
    () => {
      const fixture = new GcFixture();
      try {
        fixture.writeSessions(fixture.cwd, KEEP_COUNT);
        const running = fixture.writeSession(fixture.cwd, KEEP_COUNT);
        const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
        const unregistered = join(fixture.directory, "unregistered-workspace");
        fixture.writePanes([
          {
            id: running.id,
            cwd: unregistered,
            file: join(unregistered, "unsaved.jsonl"),
          },
        ]);
        const restoreBefore = readFileSync(fixture.restoreState, "utf8");

        const result = fixture.run(["--json"]);

        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { moved: moves([archived]), failed: [] });
        assert.deepEqual(storedCopies([running, archived]), {
          original: [running],
          archived: [archived],
        });
        assert.equal(readFileSync(fixture.restoreState, "utf8"), restoreBefore);
      } finally {
        fixture.cleanup();
      }
    },
  );
});
