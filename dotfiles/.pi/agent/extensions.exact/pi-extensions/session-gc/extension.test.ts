import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, spyOn } from "bun:test";
import type { ExtensionAPI, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import sessionGcExtension, {
  KEEP_COUNT,
  collectArchiveTargets,
  executeArchives,
  runSessionGc,
  type SessionGcDeps,
} from "./extension.ts";

const NOW = 1_700_000_000_000;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface TestRig {
  deps: SessionGcDeps;
  sessionsDir: string;
  agentDir: string;
}

function rig(keepCount?: number): TestRig {
  const dir = mkdtempSync(join(tmpdir(), "session-gc-test-"));
  tempDirs.push(dir);
  const sessionsDir = join(dir, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  return {
    deps: {
      sessionsDir: () => sessionsDir,
      keepCount,
    },
    sessionsDir,
    agentDir: dir,
  };
}

/** Creates `<sessionsDir>/<projectDir>/<name>` with mtime set to `mtime`. */
function writeSession(rigRig: TestRig, projectDir: string, name: string, mtime: number): string {
  const project = join(rigRig.sessionsDir, projectDir);
  mkdirSync(project, { recursive: true });
  const file = join(project, name);
  writeFileSync(file, "{}");
  utimesSync(file, new Date(mtime), new Date(mtime));
  return file;
}

function blockArchiveDir(testRig: TestRig, projectDir: string): void {
  writeFileSync(join(testRig.sessionsDir, projectDir, "archive"), "");
}

function startupEvent(reason: SessionStartEvent["reason"] = "startup"): SessionStartEvent {
  return { type: "session_start", reason };
}

interface SessionStartContext {
  hasUI: boolean;
  ui: { notify: (message: string, type: string) => void };
}

type SessionStartHandler = (event: SessionStartEvent, ctx: SessionStartContext) => void;

function captureSessionStartHandler(deps: SessionGcDeps): SessionStartHandler {
  const handlers: SessionStartHandler[] = [];
  sessionGcExtension(
    {
      on(name: string, handler: SessionStartHandler) {
        if (name === "session_start") handlers.push(handler);
      },
    } as unknown as ExtensionAPI,
    deps,
  );
  const handler = handlers[0];
  assert.ok(handler);
  return handler;
}

function fireScheduledScan(handler: SessionStartHandler, ctx: SessionStartContext): void {
  const scheduleScan = spyOn(globalThis, "setTimeout").mockReturnValue(
    {} as ReturnType<typeof setTimeout>,
  );
  try {
    handler(startupEvent(), ctx);
    const scheduled = scheduleScan.mock.calls[0]?.[0] as undefined | (() => void);
    assert.ok(scheduled);
    scheduled();
  } finally {
    scheduleScan.mockRestore();
  }
}

interface Notification {
  message: string;
  type: string;
}

function captureNotifications(): { ctx: SessionStartContext; notifications: Notification[] } {
  const notifications: Notification[] = [];
  const ctx: SessionStartContext = {
    hasUI: true,
    ui: {
      notify(message, type) {
        notifications.push({ message, type });
      },
    },
  };
  return { ctx, notifications };
}

describe("session-gc lifecycle", () => {
  for (const { hasUI, expectedSchedules } of [
    { hasUI: false, expectedSchedules: 0 },
    { hasUI: true, expectedSchedules: 1 },
  ]) {
    it(`schedules ${expectedSchedules} scans on startup with hasUI=${hasUI}`, () => {
      const handler = captureSessionStartHandler(rig().deps);
      const scheduleScan = spyOn(globalThis, "setTimeout").mockReturnValue(
        {} as ReturnType<typeof setTimeout>,
      );
      try {
        handler(startupEvent(), { hasUI, ui: { notify: () => {} } });
        assert.equal(scheduleScan.mock.calls.length, expectedSchedules);
      } finally {
        scheduleScan.mockRestore();
      }
    });
  }
});

describe("session-gc notification", () => {
  it("notifies a warning with the failure when a move fails", () => {
    const testRig = rig(0);
    writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW);
    blockArchiveDir(testRig, "--home-u-proj--");
    const { ctx, notifications } = captureNotifications();

    fireScheduledScan(captureSessionStartHandler(testRig.deps), ctx);

    assert.equal(notifications.length, 1);
    const notification = notifications[0];
    assert.ok(notification);
    assert.equal(notification.type, "warning");
    assert.match(notification.message, /^session-gc: could not archive 1 old session: /);
    const blockedArchiveDir = join(testRig.sessionsDir, "--home-u-proj--", "archive");
    assert.ok(notification.message.includes(blockedArchiveDir));
  });

  it("counts only the failures when other moves succeed", () => {
    const testRig = rig(0);
    writeSession(testRig, "--home-u-a--", "blocked.jsonl", NOW);
    writeSession(testRig, "--home-u-b--", "movable.jsonl", NOW);
    blockArchiveDir(testRig, "--home-u-a--");
    const { ctx, notifications } = captureNotifications();

    fireScheduledScan(captureSessionStartHandler(testRig.deps), ctx);

    assert.equal(notifications.length, 1);
    const notification = notifications[0];
    assert.ok(notification);
    assert.equal(notification.type, "warning");
    assert.match(notification.message, /^session-gc: could not archive 1 old session: /);
    const archivedMovableFile = join(
      testRig.sessionsDir,
      "--home-u-b--",
      "archive",
      "movable.jsonl",
    );
    assert.ok(existsSync(archivedMovableFile));
  });

  it("joins the failures of several sessions with a plural count", () => {
    const testRig = rig(0);
    for (const projectDir of ["--home-u-a--", "--home-u-b--"]) {
      writeSession(testRig, projectDir, "old.jsonl", NOW);
      blockArchiveDir(testRig, projectDir);
    }
    const { ctx, notifications } = captureNotifications();

    fireScheduledScan(captureSessionStartHandler(testRig.deps), ctx);

    const notification = notifications[0];
    assert.ok(notification);
    assert.match(notification.message, /^session-gc: could not archive 2 old sessions: .+; .+$/);
  });

  it("does not notify when every move succeeds", () => {
    const testRig = rig(0);
    writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW);
    const { ctx, notifications } = captureNotifications();

    fireScheduledScan(captureSessionStartHandler(testRig.deps), ctx);

    assert.equal(notifications.length, 0);
    const movedFile = join(testRig.sessionsDir, "--home-u-proj--", "archive", "old.jsonl");
    assert.ok(existsSync(movedFile));
  });
});

describe("collectArchiveTargets", () => {
  it("keep 件を残し、それより古い .jsonl を archive 対象にする", () => {
    const testRig = rig();
    const oldFile = writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW - 3_000);
    const midFile = writeSession(testRig, "--home-u-proj--", "mid.jsonl", NOW - 2_000);
    const newFile = writeSession(testRig, "--home-u-proj--", "new.jsonl", NOW - 1_000);

    const targets = collectArchiveTargets(testRig.sessionsDir, 2);

    const archivedFrom = targets.map((target) => target.from);
    assert.deepEqual(archivedFrom, [oldFile]);
    const firstTarget = targets[0];
    assert.ok(firstTarget);
    const expectedTo = join(testRig.sessionsDir, "--home-u-proj--", "archive", "old.jsonl");
    assert.equal(firstTarget.to, expectedTo);
    assert.ok(existsSync(midFile));
    assert.ok(existsSync(newFile));
  });

  it("keep 件以下なら対象ゼロ", () => {
    const testRig = rig();
    writeSession(testRig, "--home-u-proj--", "only.jsonl", NOW);

    const targets = collectArchiveTargets(testRig.sessionsDir, KEEP_COUNT);

    const targetCount = targets.length;
    assert.equal(targetCount, 0);
  });

  it("archive や subagents などサブディレクトリ内の .jsonl は対象外", () => {
    const testRig = rig();
    writeSession(testRig, "--home-u-proj--", "new.jsonl", NOW);
    writeSession(testRig, "--home-u-proj--/subagents", "child.jsonl", NOW - 5_000);
    writeSession(testRig, "--home-u-proj--/archive", "already-archived.jsonl", NOW - 5_000);

    const targets = collectArchiveTargets(testRig.sessionsDir, KEEP_COUNT);

    const targetCount = targets.length;
    assert.equal(targetCount, 0);
  });

  it("プロジェクトごとに keep 件を適用する", () => {
    const testRig = rig();
    writeSession(testRig, "--home-u-a--", "old.jsonl", NOW - 2_000);
    writeSession(testRig, "--home-u-a--", "new.jsonl", NOW - 1_000);
    writeSession(testRig, "--home-u-b--", "old.jsonl", NOW - 2_000);
    writeSession(testRig, "--home-u-b--", "new.jsonl", NOW - 1_000);

    const targets = collectArchiveTargets(testRig.sessionsDir, 1);

    const archivedFrom = targets.map((target) => target.from);
    assert.equal(archivedFrom.length, 2);
    assert.ok(archivedFrom.every((path) => path.endsWith("old.jsonl")));
  });

  it(".jsonl 以外のファイルは無視する", () => {
    const testRig = rig();
    writeSession(testRig, "--home-u-proj--", "keep.jsonl", NOW - 1_000);
    writeSession(testRig, "--home-u-proj--", "old.txt", NOW - 5_000);

    const targets = collectArchiveTargets(testRig.sessionsDir, 1);

    const targetCount = targets.length;
    assert.equal(targetCount, 0);
  });
});

describe("executeArchives", () => {
  it("対象を archive/ へ移動し、内容を保つ", () => {
    const testRig = rig();
    const file = writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW);
    writeFileSync(file, '{"type":"session"}');

    const targets = collectArchiveTargets(testRig.sessionsDir, 0);
    const result = executeArchives(targets);

    assert.equal(result.archived, 1);
    assert.deepEqual(result.failureMessages, []);
    const movedFile = join(testRig.sessionsDir, "--home-u-proj--", "archive", "old.jsonl");
    assert.ok(existsSync(movedFile));
    const movedContent = readFileSync(movedFile, "utf8");
    assert.equal(movedContent, '{"type":"session"}');
    assert.ok(!existsSync(file));
  });

  it("移動元が無ければ失敗に数えず、残りを続行する", () => {
    const testRig = rig(0);
    const removedFile = writeSession(testRig, "--home-u-proj--", "gone.jsonl", NOW);
    const keptFile = writeSession(testRig, "--home-u-proj--", "kept.jsonl", NOW - 1_000);
    writeFileSync(keptFile, '{"type":"session"}');

    const targets = collectArchiveTargets(testRig.sessionsDir, 0);
    rmSync(removedFile);
    const result = executeArchives(targets);

    assert.equal(result.archived, 1);
    assert.deepEqual(result.failureMessages, []);
    const archivedKeptFile = join(testRig.sessionsDir, "--home-u-proj--", "archive", "kept.jsonl");
    assert.ok(existsSync(archivedKeptFile));
  });

  it("退避に失敗した対象のエラーメッセージを返し、残りを続行する", () => {
    const testRig = rig(0);
    writeSession(testRig, "--home-u-a--", "blocked.jsonl", NOW);
    writeSession(testRig, "--home-u-b--", "movable.jsonl", NOW);
    blockArchiveDir(testRig, "--home-u-a--");

    const targets = collectArchiveTargets(testRig.sessionsDir, 0);
    const result = executeArchives(targets);

    assert.equal(result.archived, 1);
    assert.equal(result.failureMessages.length, 1);
    const failureMessage = result.failureMessages[0];
    assert.ok(failureMessage);
    const blockedArchiveDir = join(testRig.sessionsDir, "--home-u-a--", "archive");
    assert.ok(failureMessage.includes(blockedArchiveDir));
    const blockedFile = join(testRig.sessionsDir, "--home-u-a--", "blocked.jsonl");
    assert.ok(existsSync(blockedFile));
    const movableFile = join(testRig.sessionsDir, "--home-u-b--", "movable.jsonl");
    assert.ok(!existsSync(movableFile));
    const archivedMovableFile = join(
      testRig.sessionsDir,
      "--home-u-b--",
      "archive",
      "movable.jsonl",
    );
    assert.ok(existsSync(archivedMovableFile));
  });
});

describe("runSessionGc execution conditions", () => {
  it("leaves sessions untouched for every non-startup reason", () => {
    const testRig = rig(0);
    const file = writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW);
    const reasons = ["reload", "new", "resume", "fork"] as const;

    for (const reason of reasons) {
      const result = runSessionGc({ reason }, testRig.deps);
      assert.equal(result.archived, 0, reason);
      assert.ok(existsSync(file), reason);
    }
    const projectEntries = readdirSync(join(testRig.sessionsDir, "--home-u-proj--"));
    assert.deepEqual(projectEntries, ["old.jsonl"]);
  });

  it("archives on startup without creating a timestamp", () => {
    const testRig = rig(1);
    writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW - 1_000);
    writeSession(testRig, "--home-u-proj--", "new.jsonl", NOW);

    const result = runSessionGc(startupEvent(), testRig.deps);

    assert.equal(result.archived, 1);
    const agentEntries = readdirSync(testRig.agentDir);
    assert.deepEqual(agentEntries, ["sessions"]);
  });

  it("archives newly added sessions on consecutive startups and keeps the latest 50", () => {
    const testRig = rig();
    for (let index = 0; index <= KEEP_COUNT; index++) {
      writeSession(testRig, "--home-u-proj--", `s${index}.jsonl`, NOW + index * 1_000);
    }

    const firstResult = runSessionGc(startupEvent(), testRig.deps);
    assert.equal(firstResult.archived, 1);
    writeSession(testRig, "--home-u-proj--", "new.jsonl", NOW + (KEEP_COUNT + 1) * 1_000);

    const secondResult = runSessionGc(startupEvent(), testRig.deps);

    assert.equal(secondResult.archived, 1);
    const projectDir = join(testRig.sessionsDir, "--home-u-proj--");
    const remaining = readdirSync(projectDir).filter((name) => name.endsWith(".jsonl"));
    assert.equal(remaining.length, KEEP_COUNT);
    assert.ok(remaining.includes("new.jsonl"));
    const archived = readdirSync(join(projectDir, "archive")).sort();
    assert.deepEqual(archived, ["s0.jsonl", "s1.jsonl"]);
  });

  it("ignores and preserves a legacy timestamp", () => {
    const testRig = rig(1);
    const timestampFile = join(testRig.agentDir, ".session-gc-timestamp");
    const legacyTimestamp = String(Date.now());
    writeFileSync(timestampFile, legacyTimestamp);
    writeSession(testRig, "--home-u-proj--", "old.jsonl", NOW - 1_000);
    writeSession(testRig, "--home-u-proj--", "new.jsonl", NOW);

    const result = runSessionGc(startupEvent(), testRig.deps);

    assert.equal(result.archived, 1);
    const storedTimestamp = readFileSync(timestampFile, "utf8");
    assert.equal(storedTimestamp, legacyTimestamp);
  });
});

describe("runSessionGc の退避", () => {
  it("keep 件を残し、古いものだけ archive へ移動する", () => {
    const testRig = rig(2);
    for (let index = 0; index < 3; index++) {
      writeSession(testRig, "--home-u-proj--", `s${index}.jsonl`, NOW - (3 - index) * 1_000);
    }

    const result = runSessionGc(startupEvent(), testRig.deps);

    assert.equal(result.archived, 1);
    const remaining = readdirSync(join(testRig.sessionsDir, "--home-u-proj--"))
      .filter((name) => name.endsWith(".jsonl"))
      .sort();
    assert.deepEqual(remaining, ["s1.jsonl", "s2.jsonl"]);
    const archived = readdirSync(join(testRig.sessionsDir, "--home-u-proj--", "archive"));
    assert.deepEqual(archived, ["s0.jsonl"]);
  });

  it("returns zero without writing files when sessionsDir is missing", () => {
    const testRig = rig(2);
    rmSync(testRig.sessionsDir, { recursive: true, force: true });

    const result = runSessionGc(startupEvent(), testRig.deps);

    assert.equal(result.archived, 0);
    const agentEntries = readdirSync(testRig.agentDir);
    assert.deepEqual(agentEntries, []);
  });
});
