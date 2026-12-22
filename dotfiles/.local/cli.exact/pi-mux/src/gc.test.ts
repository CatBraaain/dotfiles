import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { activeSessionIds, selectArchiveTargets } from "./gc";
import type { ListedWorkspace } from "./session-list";

const source = join(import.meta.dir, "main.ts");
const testRoot = tmpdir();
const KEEP_COUNT = 50;
const newestActivityMs = Date.parse("2026-01-01T00:00:00.000Z");

type SavedSession = { id: string; file: string };

type RunningSession = { id: string; cwd: string; file: string };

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
      PATH: process.env.PATH ?? "",
      PI_TMUX_SOCKET: join(this.directory, "mux.sock"),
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
    this.preloads.push("--preload", join(import.meta.dir, "test-support", "inventory.mjs"));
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

  writeSessionsInInventory(sessions: RunningSession[]): void {
    this.env.TEST_SESSIONS = JSON.stringify(sessions);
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
    return this.command(["gc", ...args], env);
  }

  command(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, ["run", ...this.preloads, source, ...args], {
      cwd: this.cwd,
      env: { ...this.env, ...env },
      encoding: "utf8",
      timeout: 20_000,
    });
  }

  cleanup(): void {
    rmSync(this.directory, { recursive: true, force: true });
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

function addImage(file: string, path: string) {
  const timestamp = new Date(newestActivityMs - KEEP_COUNT * 1000).toISOString();
  const call = { type: "toolCall", id: "read", name: "read", arguments: { path } };
  const image = { type: "image", mimeType: "image/png", data: "ABCD".repeat(100) };
  const messages = [
    { role: "assistant", content: [call] },
    { role: "toolResult", toolName: "read", toolCallId: "read", isError: false, content: [image] },
  ];
  for (const [index, message] of messages.entries()) {
    appendFileSync(
      file,
      JSON.stringify({
        type: "message",
        id: `e${index + 3}`,
        parentId: `e${index + 2}`,
        timestamp,
        message,
      }) + "\n",
    );
  }
}

function existingArchive(fixture: GcFixture, cwd = fixture.cwd) {
  const { file, id } = fixture.writeSession(cwd, KEEP_COUNT);
  const target = archivedPath(file);
  mkdirSync(dirname(target), { recursive: true });
  renameSync(file, target);
  addImage(target, join(cwd, "missing.png"));
  return { file: target, id, cwd };
}

describe("archive compaction", () => {
  it("compacts only newly moved sessions and keeps the gc output contract", () => {
    const fixture = new GcFixture();
    try {
      const existing = existingArchive(fixture);
      const before = readFileSync(existing.file);
      fixture.writeSessions(fixture.cwd, KEEP_COUNT);
      const old = fixture.writeSession(fixture.cwd, KEEP_COUNT);
      const path = join(fixture.cwd, "image.png");
      addImage(old.file, path);
      const result = fixture.run(["--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { moved: moves([old]), failed: [] });
      assert.deepEqual(readFileSync(existing.file), before);
      const last = JSON.parse(
        readFileSync(archivedPath(old.file), "utf8").trimEnd().split("\n").at(-1)!,
      );
      assert.deepEqual(last.message.content, [
        { type: "text", text: "[Image omitted: archived session.]" },
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("previews then replaces only inactive registered archives, once", () => {
    const fixture = new GcFixture();
    try {
      const target = existingArchive(fixture);
      const live = existingArchive(fixture);
      const restored = existingArchive(fixture);
      const outside = existingArchive(fixture, join(fixture.directory, "unregistered"));
      const normal = fixture.writeSession(fixture.cwd, 0);
      addImage(normal.file, join(fixture.cwd, "other.png"));
      const child = join(fixture.groupDirectory(fixture.cwd), "subagents", "child.jsonl");
      mkdirSync(dirname(child));
      writeFileSync(child, readFileSync(normal.file));
      fixture.writeSessionsInInventory([live]);
      fixture.writeRestoreState([restored.id]);
      const unchanged = [live.file, restored.file, outside.file, normal.file, child].map(
        (file) => ({ file, bytes: readFileSync(file) }),
      );
      const before = readFileSync(target.file);
      const custom = fixture.command(["compact-archives"], {
        PI_CODING_AGENT_SESSION_DIR: fixture.directory,
      });
      assert.equal(custom.status, 0, custom.stderr);
      assert.match(custom.stdout, /compacted: sessions=0/);
      const preview = fixture.command(["compact-archives", "--dry-run"]);
      assert.equal(preview.status, 0, preview.stderr);
      assert.match(preview.stdout, /dry run: sessions=1 images=1 subagent-references=0/);
      assert.deepEqual(readFileSync(target.file), before);
      const applied = fixture.command(["compact-archives"]);
      assert.equal(applied.status, 0, applied.stderr);
      const after = readFileSync(target.file);
      assert.equal(
        applied.stdout,
        `compacted: sessions=1 images=1 subagent-references=0 saved-bytes=${before.length - after.length} failed=0\n`,
      );
      assert.equal(preview.stdout, applied.stdout.replace("compacted", "dry run"));
      assert.ok(after.length < before.length);
      const inode = lstatSync(target.file).ino;
      const again = fixture.command(["compact-archives"]);
      assert.equal(again.status, 0, again.stderr);
      assert.match(again.stdout, /compacted: sessions=0/);
      assert.equal(lstatSync(target.file).ino, inode);
      assert.deepEqual(readFileSync(target.file), after);
      for (const { file, bytes } of unchanged) assert.deepEqual(readFileSync(file), bytes);
      assert.deepEqual(
        readdirSync(dirname(target.file)).sort(),
        [target, live, restored].map(({ file }) => basename(file)).sort(),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it.each(["changed", "corrupt temp", "resumed"])(
    "does not replace an archive after a concurrent change: %s",
    (scenario) => {
      const fixture = new GcFixture();
      try {
        const target = existingArchive(fixture);
        const before = readFileSync(target.file, "utf8");
        const preload = join(fixture.directory, "concurrent-change.ts");
        writeFileSync(
          preload,
          `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const sync = fs.fsyncSync;
spyOn(fs, "fsyncSync").mockImplementation((fd) => {
  sync(fd);
  const scenario = ${JSON.stringify(scenario)};
  if (scenario === "resumed") process.env.TEST_SESSIONS = ${JSON.stringify(JSON.stringify([target]))};
  if (scenario === "changed") fs.appendFileSync(${JSON.stringify(target.file)}, "\\n");
  if (scenario === "corrupt temp") fs.ftruncateSync(fd, 1);
});`,
        );
        fixture.preloads.push("--preload", preload);
        const result = fixture.command(["compact-archives"]);
        assert.equal(result.status, scenario === "resumed" ? 0 : 1, result.stderr);
        if (scenario === "changed") assert.match(result.stderr, /changed during compaction/);
        if (scenario === "corrupt temp") assert.match(result.stderr, /verification failed/);
        assert.equal(
          readFileSync(target.file, "utf8"),
          scenario === "changed" ? before + "\n" : before,
        );
        assert.deepEqual(readdirSync(dirname(target.file)), [basename(target.file)]);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("does not follow symlink archives or files", () => {
    const fixture = new GcFixture();
    try {
      const target = existingArchive(fixture);
      const bytes = readFileSync(target.file);
      const directory = dirname(target.file);
      const outside = join(fixture.directory, "outside");
      renameSync(directory, outside);
      symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir");
      const result = fixture.command(["compact-archives"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(readFileSync(target.file), bytes);
      if (process.platform !== "win32") {
        const group = fixture.groupDirectory(fixture.otherCwd);
        mkdirSync(join(group, "archive"), { recursive: true });
        const link = join(group, "archive", "alias.jsonl");
        symlinkSync(target.file, link);
        const again = fixture.command(["compact-archives"]);
        assert.equal(again.status, 0, again.stderr);
        assert.ok(lstatSync(link).isSymbolicLink());
        assert.deepEqual(readFileSync(target.file), bytes);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("retains a corrupt archive and continues with other files", () => {
    const fixture = new GcFixture();
    try {
      const broken = existingArchive(fixture);
      appendFileSync(broken.file, "{");
      const bytes = readFileSync(broken.file);
      const ok = existingArchive(fixture, fixture.otherCwd);
      const result = fixture.command(["compact-archives"]);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(broken.file));
      assert.match(result.stderr, /Invalid JSON/);
      assert.match(result.stdout, /compacted: sessions=1 .*failed=1/);
      assert.deepEqual(readFileSync(broken.file), bytes);
      assert.ok(!readFileSync(ok.file).includes('"type":"image"'));
    } finally {
      fixture.cleanup();
    }
  });

  it("rejects unsupported or repeated options", () => {
    const fixture = new GcFixture();
    try {
      for (const args of [["--dry-run", "--dry-run"], ["--all"], ["extra"]]) {
        const result = fixture.command(["compact-archives", ...args]);
        assert.equal(result.status, 1);
        assert.match(result.stderr, /usage: pi-mux/);
      }
    } finally {
      fixture.cleanup();
    }
  });
});

describe("gc", () => {
  it("moves the sessions beyond the 50 kept in each cwd group to archive/", () => {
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
  });

  it("keeps the sessions given with --exclude", () => {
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

  it("keeps sessions whose pi is running", () => {
    const fixture = new GcFixture();
    try {
      const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
      const running = fixture.writeSession(fixture.cwd, KEEP_COUNT);
      const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
      fixture.writeSessionsInInventory([{ id: running.id, cwd: fixture.cwd, file: running.file }]);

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

  it("keeps sessions held by the restore record beyond the 50 kept", () => {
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
  });

  it("keeps sessions whose ID appears in a running pi that has not saved a file", () => {
    const fixture = new GcFixture();
    try {
      const kept = fixture.writeSessions(fixture.cwd, KEEP_COUNT);
      const running = fixture.writeSession(fixture.cwd, KEEP_COUNT);
      const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
      fixture.writeSessionsInInventory([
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
  });

  it("reports archive name conflicts in target order and continues moving other sessions", () => {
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
        failed.map(({ file, error }) => `pi-mux: gc: cannot archive ${file}: ${error}\n`).join(""),
      );
      for (const { file } of failed) {
        assert.equal(readFileSync(archivedPath(file), "utf8"), "existing archive content\n");
        assert.ok(existsSync(file), file);
      }
      assert.deepEqual(storedCopies([archived]), { original: [], archived: [archived] });
    } finally {
      fixture.cleanup();
    }
  });

  it("silently skips a source that disappears before rename", () => {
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
  });

  it("reports a missing destination directory when the source still exists", () => {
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
  });

  it("prints the number of archived sessions without --json", () => {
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
  });

  it("prints zero when there is nothing to archive", () => {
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

  it("moves nothing when the session directory is customized", () => {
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
  });

  it("moves nothing if settings select a custom root during the inventory query", () => {
    const fixture = new GcFixture();
    try {
      const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
      const customRoot = fixture.groupDirectory(fixture.cwd);
      const result = fixture.run(["--json"], { TEST_CUSTOM_SESSION_DIR: customRoot });

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(readFileSync(join(fixture.agentDir, "settings.json"), "utf8")), {
        sessionDir: customRoot,
      });
      assert.deepEqual(JSON.parse(result.stdout), { moved: [], failed: [] });
      assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
    } finally {
      fixture.cleanup();
    }
  });

  it("reports zero moves if settings select a regular file during the inventory query", () => {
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
  });

  it("fails without moving sessions or printing results when the inventory query fails", () => {
    const fixture = new GcFixture();
    try {
      const sessions = fixture.writeSessions(fixture.cwd, KEEP_COUNT + 1);
      const result = fixture.run(["--json"], {
        TEST_INVENTORY_ERROR: "mock inventory query failure",
      });

      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /mock inventory query failure/);
      assert.equal(result.stdout, "");
      assert.deepEqual(storedCopies(sessions), { original: sessions, archived: [] });
    } finally {
      fixture.cleanup();
    }
  });

  it("fails without moving sessions when the restore record is invalid", () => {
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
  });

  it("fails without moving sessions or printing results when a registered group cannot be listed", () => {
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
  });

  it("protects the session of a running pi without registering its workspace", () => {
    const fixture = new GcFixture();
    try {
      fixture.writeSessions(fixture.cwd, KEEP_COUNT);
      const running = fixture.writeSession(fixture.cwd, KEEP_COUNT);
      const archived = fixture.writeSession(fixture.cwd, KEEP_COUNT + 1);
      const unregistered = join(fixture.directory, "unregistered-workspace");
      fixture.writeSessionsInInventory([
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
  });
});
