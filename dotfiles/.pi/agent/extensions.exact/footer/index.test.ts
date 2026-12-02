import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { afterEach, describe, it, mock, spyOn } from "bun:test";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionEntry,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { STARTUP_MODEL_EVENT } from "../agents/startup-model";
import footerExtension, {
  buildFooterLines,
  formatCwdForFooter,
  formatTokens,
  sumSessionCostUsd,
  type FooterRenderData,
} from "./index";
import { visibleWidth } from "@earendil-works/pi-tui";

const plainTheme: Pick<Theme, "fg"> = {
  fg: (_color, text) => text,
};

const ansiCodes: Record<string, string> = {
  dim: "\x1B[2m",
  error: "\x1B[91m",
  warning: "\x1B[93m",
};

const taggingTheme: Pick<Theme, "fg"> = {
  fg: (color, text) => `${ansiCodes[color] ?? "\x1B[39m"}${text}\x1B[0m`,
};

const CURRENT_MODEL = {
  provider: "openai-codex",
  id: "gpt-5.6-luna",
  reasoning: true,
  contextWindow: 272000,
};

function renderData(overrides: Partial<FooterRenderData> = {}): FooterRenderData {
  return {
    cwd: "/workspace/project",
    home: undefined,
    branch: "main",
    sessionName: undefined,
    sessionId: "12345678-1234-1234-1234-abcdefabcdef",
    contextUsage: { tokens: 113500, contextWindow: 500000, percent: 22.7 },
    sessionCostUsd: 0.731,
    model: CURRENT_MODEL,
    thinkingLevel: "high",
    availableProviderCount: 2,
    extensionStatuses: new Map(),
    ...overrides,
  };
}

describe("formatting", () => {
  it("標準フッターと同じ単位でトークン数を短縮する", () => {
    assert.equal(formatTokens(999), "999");
    assert.equal(formatTokens(1234), "1.2k");
    assert.equal(formatTokens(12345), "12k");
    assert.equal(formatTokens(1234567), "1.2M");
    assert.equal(formatTokens(12345678), "12M");
  });

  it("ホームディレクトリ配下の作業ディレクトリを ~ で表示する", () => {
    assert.equal(formatCwdForFooter("/home/user/project", "/home/user"), "~/project");
    assert.equal(formatCwdForFooter("/workspace/project", "/home/user"), "/workspace/project");
  });
});

function usage(total: number) {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
  };
}

function compactionEntry(id: string, costUsd: number): SessionEntry {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: new Date(0).toISOString(),
    firstKeptEntryId: "kept",
    summary: "",
    tokensBefore: 0,
    usage: usage(costUsd),
  };
}

describe("session cost", () => {
  it("adds costs from assistant messages, tool results, branch summaries and compactions", () => {
    const timestamp = Date.now();
    const entry = { id: "entry", parentId: null, timestamp: new Date(timestamp).toISOString() };
    const entries: SessionEntry[] = [
      {
        ...entry,
        type: "message",
        message: {
          role: "assistant",
          content: [],
          api: "openai-responses",
          provider: "openai",
          model: "test-model",
          stopReason: "stop",
          timestamp,
          usage: usage(0.125),
        },
      },
      {
        ...entry,
        type: "message",
        message: {
          role: "toolResult",
          toolName: "test-tool",
          toolCallId: "test-call",
          content: [],
          isError: false,
          timestamp,
          usage: usage(0.25),
        },
      },
      { ...entry, type: "branch_summary", fromId: "old", summary: "", usage: usage(0.5) },
      compactionEntry("compaction", 1),
    ];

    assert.equal(sumSessionCostUsd(entries), 1.875);
  });
});

type FooterFactory = NonNullable<Parameters<ExtensionContext["ui"]["setFooter"]>[0]>;
type ExecResult = Awaited<ReturnType<ExtensionAPI["exec"]>>;

const SESSION_ID = "12345678-1234-1234-1234-abcdefabcdef";
const EMPTY_ASSIGNMENTS = { worktrees: [], ticket: null };
const TICKET_ASSIGNMENT = {
  worktrees: [],
  ticket: { project: "ticket-project", id: "20260608-123456" },
};
const TICKET_LABEL = `ticket: ${TICKET_ASSIGNMENT.ticket.project}/${TICKET_ASSIGNMENT.ticket.id}`;

function createFooterHarness(
  mode = "tui",
  sessionFile: string | null = "/sessions/saved.jsonl",
  model?: FooterRenderData["model"],
) {
  const events = createEventBus();
  const timers = new Map<ReturnType<typeof setInterval>, () => void>();
  const schedulePoll = spyOn(globalThis, "setInterval").mockImplementation(((
    callback: () => void,
  ) => {
    const timer = {} as ReturnType<typeof setInterval>;
    timers.set(timer, callback);
    return timer;
  }) as typeof setInterval);
  spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
    timers.delete(timer as ReturnType<typeof setInterval>);
  });
  const handlers = new Map<string, (event: unknown, ctx: unknown) => void | Promise<void>>();
  const queries: Array<{
    command: string;
    args: string[];
    signal: AbortSignal | undefined;
    complete: (response: unknown) => void;
    resolve: (result: ExecResult) => void;
    reject: (reason: Error) => void;
  }> = [];
  let footer: ReturnType<FooterFactory> | undefined;
  let renderRequests = 0;
  let sessionId = SESSION_ID;
  let entries: SessionEntry[] = [];
  const getEntries = mock(() => entries.slice());
  const sessionManager = {
    getSessionId: () => sessionId,
    getSessionFile: () => sessionFile,
    getSessionName: () => undefined,
    getCwd: () => "/workspace/project",
    getEntryCount: () => entries.length,
    getEntries,
  };
  const ctx = {
    mode,
    cwd: "/workspace/project",
    sessionManager,
    getContextUsage: () => undefined,
    model,
    thinkingLevel: "high",
    ui: {
      setFooter(factory: FooterFactory) {
        footer?.dispose?.();
        footer = factory({ requestRender: () => renderRequests++ } as never, plainTheme as Theme, {
          getGitBranch: () => null,
          getExtensionStatuses: () => new Map(),
          getAvailableProviderCount: () => 2,
          onBranchChange: () => () => {},
        });
      },
    },
  };

  const pi: Pick<ExtensionAPI, "events" | "on" | "exec"> = {
    events,
    on(event, handler) {
      handlers.set(event, handler as never);
      return () => {
        handlers.delete(event);
      };
    },
    exec(command, args, options) {
      const { promise, resolve, reject } = Promise.withResolvers<ExecResult>();
      queries.push({ command, args, signal: options?.signal, complete, resolve, reject });
      return promise;

      function complete(response: unknown): void {
        resolve({
          code: 0,
          killed: false,
          stdout: JSON.stringify(response),
          stderr: "",
        });
      }
    },
  };
  footerExtension(pi as ExtensionAPI);

  return {
    events,
    queries,
    getEntries,
    sessionManager,
    schedulePoll,
    poll: () => timers.forEach((callback) => callback()),
    timerCount: () => timers.size,
    emit: (event: string, payload: unknown = {}) => handlers.get(event)!(payload, ctx),
    render: () => footer?.render(120),
    renderRequests: () => renderRequests,
    setSessionId: (id: string) => {
      sessionId = id;
    },
    setEntries: (nextEntries: SessionEntry[]) => {
      entries = nextEntries;
    },
  };
}

function assignmentResponse(name: string) {
  return { worktrees: [`/worktrees/${name}`], ticket: null };
}

describe("extension lifecycle", () => {
  afterEach(() => mock.restore());
  it("loads the full session ID on TUI startup and redraws from the successful response", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start", { reason: "resume" });

    assert.equal(harness.render()?.length, 2);
    const query = harness.queries[0]!;
    assert.equal(query.command, "pi-mux");
    assert.deepEqual(query.args, ["metadata", SESSION_ID]);
    assert.equal(harness.schedulePoll.mock.calls[0]?.[1], 5000);
    query.complete({ ...assignmentResponse("saved"), unread: false, lastViewedAt: null });
    await setImmediate();
    assert.equal(harness.render()?.[1], "worktree: saved");
    assert.equal(harness.renderRequests(), 1);
    assert.equal(harness.queries.length, 1);
  });

  it("does not install the footer or make a query outside the TUI", () => {
    const harness = createFooterHarness("print");
    harness.emit("session_start");
    assert.equal(harness.render(), undefined);
    assert.equal(harness.queries.length, 0);
    assert.equal(harness.timerCount(), 0);
  });

  it("shows zero cost when the session has no usage", () => {
    const harness = createFooterHarness("tui", null);
    harness.emit("session_start");

    assert.match(harness.render()?.at(-1) ?? "", /^Context \? \/ 0 · Session \$0\.000 /);
  });

  it("reuses the displayed cost without reading unchanged history again", () => {
    const harness = createFooterHarness("tui", null);
    harness.setEntries([compactionEntry("first", 0.375)]);
    harness.emit("session_start");

    const firstRender = harness.render();
    assert.match(firstRender?.at(-1) ?? "", /Session \$0\.375 /);
    assert.deepEqual(harness.render(), firstRender);
    assert.equal(harness.getEntries.mock.calls.length, 1);
  });

  it("updates the displayed cost when the session manager does not expose an entry count", () => {
    const harness = createFooterHarness("tui", null);
    Reflect.deleteProperty(harness.sessionManager, "getEntryCount");
    const first = compactionEntry("first", 0.375);
    harness.setEntries([first]);
    harness.emit("session_start");
    assert.match(harness.render()?.at(-1) ?? "", /Session \$0\.375 /);

    harness.setEntries([first, compactionEntry("second", 0.25)]);
    assert.match(harness.render()?.at(-1) ?? "", /Session \$0\.625 /);
  });

  it("updates the displayed cost when an entry is appended", () => {
    const harness = createFooterHarness("tui", null);
    const first = compactionEntry("first", 0.375);
    harness.setEntries([first]);
    harness.emit("session_start");
    assert.match(harness.render()?.at(-1) ?? "", /Session \$0\.375 /);

    harness.setEntries([first, compactionEntry("second", 0.25)]);
    assert.match(harness.render()?.at(-1) ?? "", /Session \$0\.625 /);
    assert.equal(harness.getEntries.mock.calls.length, 2);
  });

  it.each([
    { reason: "resume", sessionId: "new-session" },
    { reason: "reload", sessionId: SESSION_ID },
  ])("recalculates cost after $reason even when the number of entries is unchanged", (next) => {
    const harness = createFooterHarness("tui", null);
    harness.setEntries([compactionEntry("first", 0.375)]);
    harness.emit("session_start");
    assert.match(harness.render()?.at(-1) ?? "", /Session \$0\.375 /);

    harness.emit("session_shutdown");
    harness.setSessionId(next.sessionId);
    harness.setEntries([compactionEntry("second", 0.625)]);
    harness.emit("session_start", { reason: next.reason });
    assert.match(harness.render()?.at(-1) ?? "", /Session \$0\.625 /);
    assert.equal(harness.getEntries.mock.calls.length, 2);
  });

  it("skips the CLI for an in-memory session", () => {
    const harness = createFooterHarness("tui", null);
    harness.emit("session_start");
    assert.equal(harness.render()?.length, 2);
    assert.equal(harness.queries.length, 0);
    assert.equal(harness.timerCount(), 0);
  });

  it("replaces displayed values on a timer, including when metadata becomes empty", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.queries[0]!.complete(assignmentResponse("saved"));
    await setImmediate();
    assert.equal(harness.render()?.[1], "worktree: saved");
    assert.equal(harness.queries.length, 1);

    harness.poll();
    harness.queries[1]!.complete(assignmentResponse("latest"));
    await setImmediate();
    assert.equal(harness.render()?.[1], "worktree: latest");

    harness.poll();
    harness.queries[2]!.complete(assignmentResponse("latest"));
    await setImmediate();
    assert.equal(harness.renderRequests(), 2);

    harness.poll();
    harness.queries[3]!.complete(EMPTY_ASSIGNMENTS);
    await setImmediate();
    assert.equal(harness.render()?.length, 2);
    assert.equal(harness.renderRequests(), 3);
  });

  it("updates the status of the assigned ticket on the existing polling cycle", async () => {
    const harness = createFooterHarness();
    const { id, project } = TICKET_ASSIGNMENT.ticket;
    harness.emit("session_start");
    harness.queries[0]!.complete(TICKET_ASSIGNMENT);
    await setImmediate();

    const statusQuery = harness.queries[1]!;
    const executable = process.platform === "win32" ? "ticket.exe" : "ticket";
    assert.equal(statusQuery.command, join(homedir(), ".agents", "cli", executable));
    assert.deepEqual(statusQuery.args, ["show", id, "--project", project, "--json"]);
    statusQuery.complete({ id, status: "open" });
    await setImmediate();
    assert.equal(harness.render()?.[1], `${TICKET_LABEL} (open)`);

    harness.poll();
    harness.queries[2]!.complete(TICKET_ASSIGNMENT);
    await setImmediate();
    harness.queries[3]!.complete({ id, status: "closed" });
    await setImmediate();
    assert.equal(harness.render()?.[1], `${TICKET_LABEL} (closed)`);
    assert.equal(harness.renderRequests(), 3);
  });

  it("keeps updating assignments while their ticket status is pending", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.queries[0]!.complete(TICKET_ASSIGNMENT);
    await setImmediate();
    assert.equal(harness.render()?.[1], TICKET_LABEL);

    harness.poll();
    assert.equal(harness.queries[2]?.command, "pi-mux");
    harness.queries[2]!.complete({ ...TICKET_ASSIGNMENT, worktrees: ["/worktrees/latest"] });
    await setImmediate();
    assert.equal(harness.render()?.[1], `worktree: latest  ${TICKET_LABEL}`);
    assert.equal(harness.queries.length, 3);

    harness.poll();
    harness.queries[3]!.complete(EMPTY_ASSIGNMENTS);
    await setImmediate();
    harness.queries[1]!.complete({ id: TICKET_ASSIGNMENT.ticket.id, status: "open" });
    await setImmediate();
    assert.equal(harness.render()?.length, 2);
  });

  it("drops only the status when the ticket store cannot return it", async () => {
    const harness = createFooterHarness();
    const metadata = { ...TICKET_ASSIGNMENT, worktrees: ["/worktrees/assigned"] };
    harness.emit("session_start");
    harness.queries[0]!.complete(metadata);
    await setImmediate();
    harness.queries[1]!.complete({ id: metadata.ticket.id, status: "locked" });
    await setImmediate();
    assert.equal(harness.render()?.[1], `worktree: assigned  ${TICKET_LABEL} (locked)`);

    harness.poll();
    harness.queries[2]!.complete(metadata);
    await setImmediate();
    harness.queries[3]!.resolve({ code: 1, killed: false, stdout: "", stderr: "ticket not found" });
    await setImmediate();
    assert.equal(harness.render()?.[1], `worktree: assigned  ${TICKET_LABEL}`);
    assert.equal(harness.renderRequests(), 3);
  });

  it.each([
    { ...TICKET_ASSIGNMENT.ticket, project: "../project" },
    { ...TICKET_ASSIGNMENT.ticket, id: "next" },
  ])("does not run a ticket lookup for an invalid reference %j", async (ticket) => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.queries[0]!.complete({ worktrees: [], ticket });
    await setImmediate();
    assert.equal(harness.queries.length, 1);
    assert.equal(harness.render()?.[1], `ticket: ${ticket.project}/${ticket.id}`);
  });

  it.each<{ id: string; status: string }>([
    { id: `${TICKET_ASSIGNMENT.ticket.id}-other`, status: "open" },
    { id: TICKET_ASSIGNMENT.ticket.id, status: "invalid" },
  ])("shows only the ticket reference for an unexpected ticket response %j", async (response) => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.queries[0]!.complete(TICKET_ASSIGNMENT);
    await setImmediate();
    harness.queries[1]!.complete(response);
    await setImmediate();
    assert.equal(harness.render()?.[1], TICKET_LABEL);
  });

  it("ignores a ticket status that arrives after switching sessions", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.queries[0]!.complete(TICKET_ASSIGNMENT);
    await setImmediate();
    const pending = harness.queries[1]!;

    harness.setSessionId("new-session");
    harness.emit("session_start", { reason: "resume" });
    assert.equal(pending.signal?.aborted, true);
    pending.complete({ id: TICKET_ASSIGNMENT.ticket.id, status: "open" });
    await setImmediate();
    assert.equal(harness.render()?.length, 2);
  });

  it("skips timer ticks while a query is pending", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.poll();
    harness.poll();
    assert.equal(harness.queries.length, 1);

    harness.queries[0]!.complete(assignmentResponse("first"));
    await setImmediate();
    assert.equal(harness.render()?.[1], "worktree: first");
    assert.equal(harness.queries.length, 1);

    harness.poll();
    harness.queries[1]!.complete(assignmentResponse("latest"));
    await setImmediate();
    assert.equal(harness.render()?.[1], "worktree: latest");
  });

  it("cancels a pending query on switch and never shows the old session's assignments in the next footer", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    harness.queries[0]!.complete(assignmentResponse("old"));
    await setImmediate();
    assert.equal(harness.render()?.[1], "worktree: old");
    harness.poll();
    const pending = harness.queries[1]!;
    harness.setSessionId("new-session");
    harness.emit("session_start", { reason: "fork" });
    assert.equal(pending.signal?.aborted, true);
    assert.equal(harness.timerCount(), 1);
    assert.deepEqual(harness.queries[2]!.args, ["metadata", "new-session"]);
    assert.equal(harness.render()?.length, 2);

    pending.complete(assignmentResponse("too-late"));
    await setImmediate();
    assert.equal(harness.renderRequests(), 1);
    assert.equal(harness.render()?.length, 2);

    harness.emit("session_shutdown");
    assert.equal(harness.timerCount(), 0);
    assert.equal(harness.queries[2]!.signal?.aborted, true);
    harness.poll();
    assert.equal(harness.queries.length, 3);
  });

  it("silently retains a valid response when later CLI invocations or payloads fail", async () => {
    const harness = createFooterHarness();
    harness.emit("session_start");
    const missingCli = harness.queries[0]!;
    missingCli.reject(new Error("command not found"));
    await setImmediate();
    assert.equal(harness.render()?.length, 2);

    harness.poll();
    harness.queries[1]!.complete(assignmentResponse("retained"));
    await setImmediate();

    const failures: Array<(query: (typeof harness.queries)[number]) => void> = [
      (query) => query.resolve({ code: 1, killed: false, stdout: "", stderr: "error" }),
      (query) => query.resolve({ code: 0, killed: false, stdout: "{", stderr: "" }),
      (query) => query.complete({ worktrees: [], ticket: { project: "project", id: 12 } }),
      (query) => query.complete({ worktrees: ["relative/path"], ticket: null }),
    ];
    for (const fail of failures) {
      harness.poll();
      fail(harness.queries.at(-1)!);
      await setImmediate();
      assert.equal(harness.render()?.[1], "worktree: retained");
    }
    assert.equal(harness.renderRequests(), 1);
  });
});

describe("startup model", () => {
  const startupModel = { provider: "prepared", id: "prepared-model" };
  const startupUpdate = { sessionId: SESSION_ID, model: startupModel };

  afterEach(() => mock.restore());

  it("updates the existing right-aligned model field without adding a label or changing context", () => {
    const harness = createFooterHarness("tui", null, CURRENT_MODEL);
    harness.emit("session_start");
    harness.events.emit(STARTUP_MODEL_EVENT, startupUpdate);

    const lines = harness.render()!;
    assert.equal(lines.length, 2);
    assert.match(
      lines[1]!,
      /^Context \? \/ 272k · Session \$0\.000 {2,}\(prepared\) prepared-model$/,
    );
    assert.equal(visibleWidth(lines[1]!), 120);
    assert.equal(harness.renderRequests(), 1);
  });

  it.each([
    { provider: CURRENT_MODEL.provider, id: CURRENT_MODEL.id, expected: /gpt-5\.6-luna • high$/ },
    { provider: "other", id: CURRENT_MODEL.id, expected: /\(other\) gpt-5\.6-luna$/ },
    { provider: CURRENT_MODEL.provider, id: "other", expected: /\(openai-codex\) other$/ },
  ])("only shows thinking for the current model ($provider/$id)", ({ provider, id, expected }) => {
    const harness = createFooterHarness("tui", null, CURRENT_MODEL);
    harness.emit("session_start");
    harness.events.emit(STARTUP_MODEL_EVENT, { sessionId: SESSION_ID, model: { provider, id } });

    assert.match(harness.render()!.at(-1)!, expected);
  });

  it.each([SESSION_ID, "other"])(
    "replays an early model only for the same session (%s)",
    (sessionId) => {
      const harness = createFooterHarness("tui", null, CURRENT_MODEL);
      harness.events.emit(STARTUP_MODEL_EVENT, { ...startupUpdate, sessionId });
      harness.emit("session_start");

      const model =
        sessionId === SESSION_ID ? /\(prepared\) prepared-model$/ : /gpt-5\.6-luna • high$/;
      assert.match(harness.render()!.at(-1)!, model);
    },
  );

  it("ignores updates and clears for other sessions and clears the matching model", () => {
    const harness = createFooterHarness("tui", null, CURRENT_MODEL);
    harness.emit("session_start");
    harness.events.emit(STARTUP_MODEL_EVENT, startupUpdate);
    harness.events.emit(STARTUP_MODEL_EVENT, { sessionId: "other", model: CURRENT_MODEL });
    harness.events.emit(STARTUP_MODEL_EVENT, { sessionId: "other" });
    assert.match(harness.render()!.at(-1)!, /\(prepared\) prepared-model$/);
    assert.equal(harness.renderRequests(), 1);

    harness.events.emit(STARTUP_MODEL_EVENT, { sessionId: SESSION_ID });
    assert.match(harness.render()!.at(-1)!, /\(openai-codex\) gpt-5\.6-luna • high$/);
    assert.equal(harness.renderRequests(), 2);
  });

  it("ignores invalid model data instead of rendering it or clearing the current display", () => {
    const harness = createFooterHarness("tui", null);
    harness.emit("session_start");
    harness.events.emit(STARTUP_MODEL_EVENT, startupUpdate);
    for (const model of [
      null,
      { ...startupModel, id: 123 },
      { ...startupModel, id: "a\n\u001b[2J" },
    ]) {
      harness.events.emit(STARTUP_MODEL_EVENT, { sessionId: SESSION_ID, model });
    }

    assert.match(harness.render()!.at(-1)!, /\(prepared\) prepared-model$/);
    assert.equal(harness.renderRequests(), 1);
  });

  it.each([
    { reason: "new", sessionId: "next-session" },
    { reason: "reload", sessionId: SESSION_ID },
  ])("does not retain the old model on $reason after shutdown", ({ reason, sessionId }) => {
    const harness = createFooterHarness("tui", null);
    harness.emit("session_start");
    harness.events.emit(STARTUP_MODEL_EVENT, startupUpdate);
    harness.emit("session_shutdown");
    harness.events.emit(STARTUP_MODEL_EVENT, startupUpdate);
    harness.setSessionId(sessionId);
    harness.emit("session_start", { reason });

    assert.match(harness.render()!.at(-1)!, /no-model$/);
    assert.equal(harness.renderRequests(), 1);
  });
});

describe("footer", () => {
  it("shows context and session cost on the left and the model on the right", () => {
    const lines = buildFooterLines(140, renderData(), plainTheme);

    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^\/workspace\/project \(main\)/);
    assert.match(lines[0]!, /session: 12345678-1234-1234-1234-abcdefabcdef$/);
    assert.doesNotMatch(lines[0]!, /title:/);
    assert.match(
      lines[1]!,
      /^Context 22\.7% \/ 500k · Session \$0\.731 {2,}\(openai-codex\) gpt-5\.6-luna • high$/,
    );
    assert.equal(visibleWidth(lines[0]!), 140);
    assert.equal(visibleWidth(lines[1]!), 140);
  });

  it("extension status をキーのアルファベット順に3行目へ表示する", () => {
    const lines = buildFooterLines(
      100,
      renderData({
        extensionStatuses: new Map([
          ["zeta", "zeta"],
          ["alpha", "alpha"],
        ]),
      }),
      plainTheme,
    );

    assert.equal(lines[2], "alpha zeta");
  });

  it("right-aligns the titled session and puts assignments on the next line even when they fit", () => {
    const width = 140;
    const lines = buildFooterLines(
      width,
      renderData({
        sessionName: "Example title",
        assignments: {
          worktrees: ["/worktrees/zeta", "/worktrees/alpha"],
          ticket: { project: "project", id: "ticket" },
        },
      }),
      plainTheme,
    );

    assert.equal(lines.length, 3);
    assert.match(
      lines[0]!,
      /^\/workspace\/project \(main\) {2,}session: 12345678-1234-1234-1234-abcdefabcdef \(Example title\)$/,
    );
    assert.equal(visibleWidth(lines[0]!), width);
    assert.equal(lines[1], "worktree: zeta, alpha  ticket: project/ticket");
    assert.match(lines[2]!, /^Context /);
  });

  it("puts assignments after the session when the titled session wraps", () => {
    const width = 80;
    const lines = buildFooterLines(
      width,
      renderData({
        sessionName: "新規作業",
        assignments: assignmentResponse("feature"),
      }),
      plainTheme,
    );

    assert.equal(lines[0], "/workspace/project (main)");
    assert.equal(lines[1]!.trimStart(), `session: ${SESSION_ID} (新規作業)`);
    assert.equal(visibleWidth(lines[1]!), width);
    assert.equal(lines[2], "worktree: feature");
    assert.match(lines[3]!, /^Context /);
  });

  it("shortens the title before the ID when the session label is wider than the terminal", () => {
    const lines = buildFooterLines(55, renderData({ sessionName: "Example title" }), plainTheme);

    assert.equal(lines[1], `session: ${SESSION_ID} (Exam...)`);
  });

  it.each([
    { width: 49, name: "Example title", shortened: "E" },
    { width: 52, name: "新規作業", shortened: "新規" },
  ])(
    "keeps part of the title without an ellipsis at $width columns",
    ({ width, name, shortened }) => {
      const lines = buildFooterLines(width, renderData({ sessionName: name }), plainTheme);

      assert.equal(lines[1], `session: ${SESSION_ID} (${shortened})`);
    },
  );

  it("shows the full ID alone when there is no room for the title", () => {
    const lines = buildFooterLines(45, renderData({ sessionName: "Example title" }), plainTheme);

    assert.equal(lines[1], `session: ${SESSION_ID}`);
  });

  it("wraps the ticket when it does not fit beside the worktree", () => {
    const worktree = "日本語".repeat(10);
    const lines = buildFooterLines(
      80,
      renderData({
        assignments: {
          worktrees: [`/worktrees/${worktree}`],
          ticket: { project: "project", id: "ticket" },
        },
      }),
      plainTheme,
    );

    assert.equal(lines[1], `worktree: ${worktree}`);
    assert.equal(lines[2], "ticket: project/ticket");
    assert.match(lines[3]!, /^Context /);
  });

  it("escapes assignment characters that could affect the terminal or break a line", () => {
    const lines = buildFooterLines(
      140,
      renderData({
        assignments: {
          worktrees: ["/worktrees/a\u001b[2J\nb"],
          ticket: { project: "p\u202e", id: "t\u2028" },
        },
      }),
      plainTheme,
    );
    assert.equal(lines[1], "worktree: a\\u001b[2J\\u000ab  ticket: p\\u202e/t\\u2028");
  });

  it("truncates a field that is too wide for a line of its own", () => {
    const width = 18;
    const lines = buildFooterLines(
      width,
      renderData({ sessionName: "Example title", assignments: assignmentResponse("日本語の担当") }),
      plainTheme,
    );
    assert.equal(stripVTControlCharacters(lines[1]!), "session: 123456...");
    assert.equal(stripVTControlCharacters(lines[2]!), "worktree: 日本...");
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  });

  it("context usage が不明な場合は ? と上限を表示する", () => {
    const lines = buildFooterLines(
      100,
      renderData({ contextUsage: { tokens: null, contextWindow: 272000, percent: null } }),
      plainTheme,
    );

    assert.match(lines[1]!, /^Context \? \/ 272k /);
  });

  it("shows the model's context window when usage data is unavailable", () => {
    const lines = buildFooterLines(100, renderData({ contextUsage: undefined }), plainTheme);

    assert.match(lines[1]!, /^Context \? \/ 272k /);
  });

  it("keeps context visible, omits the cost and shortens the model in a narrow terminal", () => {
    const width = 36;
    const lines = buildFooterLines(width, renderData(), plainTheme);

    assert.match(lines.at(-1)!, /^Context 22\.7% \/ 500k  gpt-5\.6-luna/);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
  });

  it("uses only dim on every line, including wrapped session fields", () => {
    const lines = buildFooterLines(
      65,
      renderData({ extensionStatuses: new Map([["alpha", "alpha status"]]) }),
      taggingTheme,
    );

    assert.equal(lines.length, 4);
    const dimCode = "\x1B[2m";
    for (const line of lines) {
      assert.ok(line.includes(dimCode), `dim color missing in: ${JSON.stringify(line)}`);
      const withoutDim = line.replaceAll(dimCode, "").replaceAll("\x1B[0m", "");
      assert.ok(!withoutDim.includes("\x1B"), `non-dim color used in: ${JSON.stringify(line)}`);
    }
  });
});
