import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  applyWorkspaceChanges,
  detectWorkspaceChanges,
  parseUnavailableDirectory,
  parseWorktreeSnapshot,
  WorktreeDirectoryUnavailable,
  retainLiveWorkspaces,
  type WorktreeSnapshot,
} from "./worktrees.ts";

const rootScope = { shellDirectories: [], gitDirectories: [] };

describe("Git snapshot changes", () => {
  const before: WorktreeSnapshot = {
    cwd: "/repo",
    paths: [],
    worktrees: [
      { path: "/repo", identity: "/repo/.git" },
      { path: "/a", identity: "/repo/.git/worktrees/a" },
    ],
  };

  it("finds additions from the observed list rather than an exit code", () => {
    const after = {
      ...before,
      worktrees: [...before.worktrees, { path: "/b", identity: "/repo/.git/worktrees/b" }],
    };
    assert.deepEqual(detectWorkspaceChanges(before, after, [{ action: "add", path: "/b" }]), {
      added: ["/b"],
      moved: [],
      removed: [],
    });
  });

  it("matches moves by stable Git identity even for detached worktrees", () => {
    const after = {
      ...before,
      worktrees: [before.worktrees[0]!, { path: "/b", identity: "/repo/.git/worktrees/a" }],
    };
    assert.deepEqual(
      detectWorkspaceChanges(before, after, [{ action: "move", from: "/a", to: "/b" }]),
      {
        added: [],
        moved: [{ from: "/a", to: "/b" }],
        removed: [],
      },
    );
  });

  it("ignores a concurrent addition that was not a command target", () => {
    const after = {
      ...before,
      worktrees: [
        ...before.worktrees,
        { path: "/foreign", identity: "/repo/.git/worktrees/foreign" },
      ],
    };
    assert.deepEqual(
      detectWorkspaceChanges(before, after, [{ action: "add", path: "/requested" }]),
      {
        added: [],
        moved: [],
        removed: [],
      },
    );
  });

  it("does not claim an unrelated worktree at the destination of a failed move", () => {
    const after = {
      ...before,
      worktrees: [
        ...before.worktrees,
        { path: "/own", identity: "/repo/.git/worktrees/own" },
        { path: "/foreign", identity: "/repo/.git/worktrees/foreign" },
      ],
    };
    const add = { action: "add", path: "/own" } as const;
    for (const from of ["/absent", "/own"]) {
      const changes = detectWorkspaceChanges(before, after, [
        add,
        { action: "move", from, to: "/foreign" },
      ]);
      assert.deepEqual(changes, { added: ["/own"], moved: [], removed: [] }, from);
    }
  });

  it("does not invent a change for a failed or cancelled mutation", () => {
    assert.deepEqual(
      detectWorkspaceChanges(before, before, [
        { action: "add", path: "/b" },
        { action: "move", from: "/a", to: "/b" },
        { action: "remove", path: "/a" },
      ]),
      { added: [], moved: [], removed: [] },
    );
  });

  it("replaces associations in order and does not register unrelated existing worktrees", () => {
    const current = ["/other", "/a"];
    const changes = { added: ["/c", "/c"], moved: [{ from: "/a", to: "/b" }], removed: [] };
    assert.deepEqual(applyWorkspaceChanges(current, changes), ["/other", "/b", "/c"]);
  });

  it("removes a disappeared worktree association", () => {
    const after = { ...before, worktrees: [before.worktrees[0]!] };
    const changes = detectWorkspaceChanges(before, after, [{ action: "remove", path: "/a" }]);
    assert.deepEqual(applyWorkspaceChanges(["/a", "/other"], changes), ["/other"]);
  });
});

describe("pi-mux snapshot responses", () => {
  const snapshot = {
    cwd: "/repo",
    worktrees: [{ path: "/repo", identity: "/repo/.git" }],
    paths: ["/target"],
  };

  it("accepts a snapshot with absolute resolved paths and stable identities", () => {
    assert.deepEqual(parseWorktreeSnapshot(JSON.stringify(snapshot), 1), snapshot);
  });

  it("rejects malformed replies instead of applying partial changes", () => {
    const invalidSnapshots = [
      { ...snapshot, cwd: "relative" },
      { ...snapshot, worktrees: [{ path: "relative", identity: "/repo/.git" }] },
      { ...snapshot, worktrees: [{ path: "/repo", identity: "bad\0identity" }] },
      { ...snapshot, worktrees: [...snapshot.worktrees, ...snapshot.worktrees] },
      { ...snapshot, paths: [] },
      { ...snapshot, paths: ["/a\0b"] },
    ];
    for (const invalid of invalidSnapshots)
      assert.throws(
        () => parseWorktreeSnapshot(JSON.stringify(invalid), 1),
        /Invalid pi-mux worktree snapshot/,
      );
  });

  it("only interprets the fixed unavailable-directory diagnostic", () => {
    assert.equal(parseUnavailableDirectory("Git failed", 1), undefined);
    const prefix = "pi-mux: Worktree directory unavailable: ";
    assert.throws(
      () =>
        parseUnavailableDirectory(
          prefix + JSON.stringify({ reason: "missing", directory: "/absent", paths: [] }),
          1,
        ),
      /Invalid pi-mux worktree directory error/,
    );
    const missing = { reason: "missing", directory: "/absent", paths: ["/target"] };
    const error = parseUnavailableDirectory(prefix + JSON.stringify(missing) + "\n", 1);
    assert.ok(error instanceof WorktreeDirectoryUnavailable);
    assert.equal(error.directory, missing.directory);
    assert.deepEqual(error.paths, missing.paths);
  });
});

describe("live workspace checks", () => {
  it("checks other registrations with pi-mux and drops missing paths", async () => {
    const queries: string[] = [];
    const retained = await retainLiveWorkspaces(
      ["/linked", "/missing", "/linked"],
      async (request) => {
        const path = request.gitDirectories[0]!;
        queries.push(path);
        assert.deepEqual(request, { ...rootScope, gitDirectories: [path], paths: [path] });
        if (path === "/missing") throw new WorktreeDirectoryUnavailable("missing", path, [path]);
        return {
          cwd: "/repo",
          worktrees: [{ path: "/linked", identity: "/repo/.git/worktrees/linked" }],
          paths: [path],
        };
      },
    );
    assert.deepEqual(retained, ["/linked"]);
    assert.deepEqual(queries, ["/linked", "/missing"]);
  });

  it("does not retain a directory absent from the Git listing", async () => {
    const retained = await retainLiveWorkspaces(["/repo/subdir"], async () => ({
      cwd: "/repo",
      worktrees: [{ path: "/repo", identity: "/repo/.git" }],
      paths: ["/repo/subdir"],
    }));
    assert.deepEqual(retained, []);
  });

  it("propagates real query errors instead of pruning the registration", async () => {
    await assert.rejects(
      retainLiveWorkspaces(["/linked"], async () => {
        throw new Error("fixture failure");
      }),
      /fixture failure/,
    );
  });
});
