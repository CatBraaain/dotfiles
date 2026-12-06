import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TmuxConfig } from "./configuration";
import { HistorySummaryCache } from "./history-summary";
import { mergeSessionLists, renderTable } from "./list-output";
import { ACTIVE_JSON_PANE_FORMAT, LIST_PANE_FORMAT } from "./pane-inventory";
import { platform } from "./platform";
import type { HistoryEntry } from "./saved-sessions";
import { listWorkspaces, type ListedWorkspace } from "./session-list";

const cwd = "/workspace";

describe("Windows active list", () => {
  it("reads pane options and the temporary marker in one launch per saved pane", async () => {
    await withWindowsListFixture(async ({ config, sessions, launchCount }) => {
      const workspaces = await listWorkspaces(config, new HistorySummaryCache());
      assert.deepEqual(workspaces, [{ cwd: config.stateDirectory, sessions, empty: [] }]);
      assert.equal(launchCount(), 1 + sessions.length);
    });
  });

  it("includes only completion times bound to the published Windows launch without more queries", async () => {
    await withWindowsListFixture(async ({ config, sessions, launchCount }) => {
      const workspaces = await listWorkspaces(config, new HistorySummaryCache(), "include-reload");
      assert.deepEqual(workspaces, [
        {
          cwd: config.stateDirectory,
          sessions: sessions.map((session, index) =>
            index === 0 ? { ...session, reloadedAt: 1700000000000 } : session,
          ),
          empty: [],
        },
      ]);
      assert.equal(launchCount(), 1 + sessions.length);
    });
  });

  it.each([
    { failure: "pane-error", message: /tmux show-options failed: can't find pane/ },
    { failure: "pane-truncated", message: /incomplete pane option response/ },
    { failure: "wrong-owner", message: /incomplete pane option response/ },
    { failure: "replaced-owner", message: /incomplete pane option response/ },
    { failure: "environment-truncated", message: /incomplete temporary session response/ },
    { failure: "environment-invalid", message: /invalid temporary session response/ },
    { failure: "environment-error", message: /Cannot inspect temporary session.*connection lost/ },
    {
      failure: "other-session-gone",
      message: /Cannot inspect temporary session.*can't find session: other/,
    },
  ] as const)(
    "rejects $failure instead of returning a partial list",
    async ({ failure, message }) => {
      await withWindowsListFixture(async ({ config }) => {
        await assert.rejects(listWorkspaces(config, new HistorySummaryCache()), message);
      }, failure);
    },
  );

  it("keeps a completed pane reply if the session disappears during the temporary query", async () => {
    await withWindowsListFixture(async ({ config, sessions }) => {
      const workspaces = await listWorkspaces(config, new HistorySummaryCache());
      assert.deepEqual(workspaces, [{ cwd: config.stateDirectory, sessions, empty: [] }]);
    }, "session-gone");
  });
});

async function withWindowsListFixture(
  check: (fixture: {
    config: TmuxConfig;
    sessions: ListedWorkspace["sessions"];
    launchCount: () => number;
  }) => Promise<void>,
  queryFailure?:
    | "pane-error"
    | "pane-truncated"
    | "wrong-owner"
    | "replaced-owner"
    | "environment-truncated"
    | "environment-invalid"
    | "environment-error"
    | "other-session-gone"
    | "session-gone",
) {
  const root = mkdtempSync(join(tmpdir(), "pi-mux-windows-list-"));
  const psmuxRoot = process.platform === "win32" ? root : `C:${root}`;
  const config: TmuxConfig = {
    tmux: "psmux-fixture",
    agentDir: root,
    stateDirectory: root,
    directory: root,
    extension: join(root, "index.ts"),
    tmuxConfig: join(root, "pi.conf"),
    env: { PSMUX_DATA_DIR: psmuxRoot },
    socket: join(psmuxRoot, "server.sock"),
  };
  const metadataOption = "@pi_session_state";
  const pendingOption = "@pi_session_state_pending";
  const completionMarker = "pi-mux-pane-options-complete";
  const launchToken = "00000000-0000-0000-0000-000000000001";
  const previousToken = "00000000-0000-0000-0000-000000000002";
  const completion = `${launchToken}:1700000000000`;
  const completions = [
    completion,
    `${previousToken}:1700000000000`,
    `${launchToken}:0`,
    `${launchToken}:-1`,
    `${launchToken}:1.5`,
    `${launchToken}:9007199254740992`,
    completion,
    completion,
    completion,
    "",
  ];
  const panes = Array.from({ length: 10 }, (_, index) => {
    const id = `session-${index}`;
    const file = join(root, `${id}.jsonl`);
    writeFileSync(file, '{"type":"session_info","name":"Saved title"}\n');
    const title = `  "引用" 'quotes'\t#{pane_id} %Y\n${completionMarker}\n${index}  `;
    const state = { version: 1, sessionId: id, state: "running" as const, title };
    const publishPending = { attemptAt: index + 1 };
    const values = new Map([
      ...(index === 0 ? [] : [[metadataOption, JSON.stringify(state)] as const]),
      [
        pendingOption,
        index === 1 ? "" : JSON.stringify({ version: 1, sessionId: id, ...publishPending }),
      ],
    ]);
    const session = {
      id,
      file,
      title: index === 0 ? "Saved title" : title,
      state: index === 0 ? null : state.state,
      publishPending: index === 1 ? null : publishPending,
      ...(index === 2 ? { temporary: true as const } : {}),
    };
    const pane = `%${index + 1}`;
    const name = `pi-${index}`;
    const sessionTarget = `$${index + 1}`;
    const pid = index + 100;
    const metadata = Buffer.from(
      JSON.stringify({ id, file, cwd: root, pid, token: index === 6 ? undefined : launchToken }),
    );
    const row = [pane, sessionTarget, name, metadata.toString("base64"), pid, 0, 1, 1].join("\t");
    const launch = JSON.stringify({
      id: index === 7 ? "other-conversation" : id,
      pid: index === 8 ? pid + 1 : pid,
      token: launchToken,
    });
    const listRow = [row, launch, ""].join("\t");
    const activeJsonRow = [listRow, completions[index]].join("\t");
    const owner = `=${name}:`;
    return {
      session,
      name,
      pane,
      owner,
      sessionTarget,
      target: `${owner}.${pane}`,
      listRow,
      activeJsonRow,
      values,
    };
  });
  writeFileSync(
    join(root, "pi-mux-restore.json"),
    JSON.stringify({ version: 1, generation: "", workspaces: [{ cwd: root, sessions: [] }] }),
  );
  const originalPlatform = platform.windows;
  platform.windows = true;
  const spawn = spyOn(Bun, "spawn").mockImplementation((argv) => {
    assert.ok(Array.isArray(argv));
    const args = argv.slice(5);
    if (args[0] === "list-panes") {
      const format = args[3];
      assert.ok(format === LIST_PANE_FORMAT || format === ACTIVE_JSON_PANE_FORMAT);
      assert.deepEqual(args, ["list-panes", "-a", "-F", format]);
      const rows = panes.map(({ listRow, activeJsonRow }) =>
        format === LIST_PANE_FORMAT ? listRow : activeJsonRow,
      );
      return windowsListReply(rows.join("\r\n") + "\r\n");
    }
    const owner = args[1];
    const entry = panes.find((pane) => pane.owner === owner);
    assert.ok(entry, `unexpected psmux query: ${JSON.stringify(args)}`);
    const { name, pane, target, session, sessionTarget, values } = entry;
    const environmentComplete = "pi-mux-temporary-session-complete";
    assert.deepEqual(args, [
      "-t",
      owner,
      "show-options",
      "-pq",
      "-t",
      target,
      metadataOption,
      ";",
      "show-options",
      "-pq",
      "-t",
      target,
      pendingOption,
      ";",
      "display-message",
      "-p",
      "-t",
      target,
      `${completionMarker}:#{session_name}:#{session_id}:#{pane_id}`,
      ";",
      "show-environment",
      "-t",
      owner,
      "PI_TMUX_TEMPORARY",
      ";",
      "display-message",
      "-p",
      "-t",
      owner,
      `${environmentComplete}:#{session_name}:#{session_id}`,
    ]);
    const options = [...values].map(([key, value]) => `${key} ${value}\r\n`).join("");
    const paneReply = `${options}${completionMarker}:${name}:${sessionTarget}:${pane}\r\n`;
    const environmentEnd = `${environmentComplete}:${name}:${sessionTarget}\r\n`;
    if (entry === panes[2]) {
      if (queryFailure === "pane-error") return windowsListReply(options, "can't find pane: %3", 1);
      if (queryFailure === "pane-truncated") return windowsListReply(options);
      if (queryFailure === "wrong-owner")
        return windowsListReply(`${options}${completionMarker}:other:${sessionTarget}:${pane}\r\n`);
      if (queryFailure === "replaced-owner")
        return windowsListReply(`${options}${completionMarker}:${name}:$99:${pane}\r\n`);
      if (queryFailure === "environment-truncated")
        return windowsListReply(`${paneReply}PI_TMUX_TEMPORARY=${session.id}\r\n`);
      if (queryFailure === "environment-invalid")
        return windowsListReply(`${paneReply}wrong variable\r\n${environmentEnd}`);
      if (queryFailure === "environment-error")
        return windowsListReply(paneReply, "connection lost", 1);
      if (queryFailure === "other-session-gone")
        return windowsListReply(paneReply, "psmux: can't find session: other", 1);
    }
    if (entry === panes[3] && queryFailure === "session-gone")
      return windowsListReply(paneReply, `psmux: can't find session: ${name}`, 1);
    const routeLog = `[route] send_control_with_response target=${JSON.stringify(name)}\r\n`;
    if (session.temporary)
      return windowsListReply(
        `${paneReply}PI_TMUX_TEMPORARY=${session.id}\r\n${environmentEnd}`,
        routeLog,
      );
    if (entry === panes[4]) return windowsListReply(paneReply + environmentEnd);
    if (entry === panes[5])
      return windowsListReply(`${paneReply}-PI_TMUX_TEMPORARY\r\n${environmentEnd}`);
    if (entry === panes[6])
      return windowsListReply(`${paneReply}PI_TMUX_TEMPORARY=\r\n${environmentEnd}`);
    if (entry === panes[7])
      return windowsListReply(`${paneReply}PI_TMUX_TEMPORARY=wrong-id\r\n${environmentEnd}`);
    return windowsListReply(paneReply, `${routeLog}psmux: unknown variable: PI_TMUX_TEMPORARY`, 1);
  });
  try {
    await check({
      config,
      sessions: panes.map(({ session }) => session),
      launchCount: () => spawn.mock.calls.length,
    });
  } finally {
    spawn.mockRestore();
    platform.windows = originalPlatform;
    rmSync(root, { recursive: true, force: true });
  }
}

function windowsListReply(stdout: string, stderr = "", exitCode = 0) {
  return {
    stdout: new Blob([stdout]).stream(),
    stderr: new Blob([stderr]).stream(),
    exited: Promise.resolve(exitCode),
  } as ReturnType<typeof Bun.spawn>;
}

describe("mergeSessionLists", () => {
  it("combines live state with the first matching saved entry", () => {
    const active: ListedWorkspace[] = [
      {
        cwd,
        sessions: [
          {
            id: "shared",
            file: `${cwd}/live.jsonl`,
            title: "Live title",
            state: "waiting-user",
            publishPending: null,
          },
        ],
        empty: [],
      },
    ];
    const saved: HistoryEntry = {
      id: "shared",
      cwd,
      file: `${cwd}/saved.jsonl`,
      title: "Saved title",
      btime: 100,
      mtime: 200,
      size: 300,
    };
    const duplicate = { ...saved, file: `${cwd}/archive/saved.jsonl` };

    assert.deepEqual(mergeSessionLists(active, [saved, duplicate]), [
      {
        cwd,
        sessions: [
          {
            id: "shared",
            file: saved.file,
            title: "Live title",
            state: "waiting-user",
            publishPending: null,
            active: true,
            saved: true,
            btime: 100,
            mtime: 200,
            size: 300,
            history: { cwd, title: "Saved title", source: "normal" },
          },
        ],
      },
    ]);
  });
});

describe("renderTable", () => {
  it("aligns columns by display width, not string length", () => {
    assert.equal(
      renderTable(
        ["ID", "TITLE"],
        [
          ["界", "One"],
          ["a", "Two"],
        ],
      ),
      "ID  TITLE\n界  One\na   Two",
    );
  });
});
