import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, it } from "bun:test";
import { runToolCall, type AgentToolCall } from "@earendil-works/pi-agent-core";
import { parse } from "shell-quote";
import { PARENT_PI_ENV_KEYS } from "../pi-mux-bridge/shared.ts";
import {
  registerAgentTool,
  buildCreateCommand,
  buildSendCommand,
  validateInput,
  type AgentInput,
} from "./agent.ts";

type DialogOptions = { signal?: AbortSignal };

type ApprovalUI = {
  confirm(title: string, message: string, options?: DialogOptions): Promise<boolean>;
  select?(
    title: string,
    options: string[],
    dialogOptions?: DialogOptions,
  ): Promise<string | undefined>;
  input?(title: string, placeholder?: string, options?: DialogOptions): Promise<string | undefined>;
};

type ExecuteTool = (
  name: string,
  args: unknown,
) => Promise<{
  isError: boolean;
  result: {
    content: { type: string; text: string }[];
    isError: boolean;
    structuredContent: unknown;
  };
}>;

type CapturedHandlers = Map<string, (event: any, context?: any) => unknown>;

function captureTool(
  handlers?: CapturedHandlers,
  currentMode = () => "standard",
  appendEntry?: (customType: string, data: unknown) => void,
): any {
  const tools: any[] = [];
  registerAgentTool(
    {
      registerTool: (tool: any) => tools.push(tool),
      appendEntry,
      on: (event: string, handler: (event: any, context?: any) => unknown) =>
        handlers?.set(event, handler),
    } as any,
    currentMode,
  );
  assert.equal(tools.length, 1);
  return tools[0];
}

const CREATE_OUTPUT = "Pi session fixture-id\nAttach with: pi-mux open fixture-id";

function bashOutcome(exitCode = 0, output = CREATE_OUTPUT) {
  return {
    isError: exitCode !== 0,
    result: {
      content: [{ type: "text", text: output }],
      isError: exitCode !== 0,
      structuredContent: { output, exit_code: exitCode, truncated: false },
    },
  };
}

type ApprovalAnswer = "once" | "deny";
const ANSWER_LABELS: Record<ApprovalAnswer, string> = {
  once: "Allow once",
  deny: "No, deny (reason next)",
};

type UiCalls = {
  selections: { title: string; options: string[]; signal?: AbortSignal }[];
  confirmations: { title: string; message: string; signal?: AbortSignal }[];
  inputTitles: string[];
  inputSignals: (AbortSignal | undefined)[];
};

function approvalUi(answer: {
  dialog?: ApprovalAnswer | Promise<ApprovalAnswer | undefined>;
  confirm?: boolean;
  input?: string | Promise<string | undefined>;
}): {
  ui: ApprovalUI;
  calls: UiCalls;
} {
  const calls: UiCalls = { selections: [], confirmations: [], inputTitles: [], inputSignals: [] };
  return {
    calls,
    ui: {
      async select(title, options, dialogOptions) {
        calls.selections.push({ title, options, signal: dialogOptions?.signal });
        const selected = await answer.dialog;
        return selected === undefined ? undefined : ANSWER_LABELS[selected];
      },
      async confirm(title, message, options) {
        calls.confirmations.push({ title, message, signal: options?.signal });
        return answer.confirm ?? false;
      },
      async input(title, _placeholder, options) {
        calls.inputTitles.push(title);
        calls.inputSignals.push(options?.signal);
        return answer.input;
      },
    },
  };
}

const windows = process.platform === "win32";
const projectCwd = windows ? "C:\\project" : "/project";

function commandTokens(command: string) {
  const tokens = parse(command);
  return tokens[0] === "bash" ? parse(tokens[2] as string) : tokens;
}

function mockContext(
  ui: ApprovalUI,
  executeTool: ExecuteTool,
  cwd = projectCwd,
  mode: "tui" | "rpc" = "tui",
): any {
  return { cwd, hasUI: true, mode, ui, executeTool };
}

const recordingExecutor = (
  output = CREATE_OUTPUT,
): { executeTool: ExecuteTool; commands: string[] } => {
  const commands: string[] = [];
  return {
    commands,
    async executeTool(name: string, args: unknown) {
      assert.equal(name, "bash");
      commands.push((args as { command: string }).command);
      return bashOutcome(0, output);
    },
  };
};

function withAgentName(
  name: string | undefined,
  test: () => Promise<void> | void,
): () => Promise<void> {
  return async () => {
    const previous = process.env.PI_AGENT_NAME;
    if (name === undefined) delete process.env.PI_AGENT_NAME;
    else process.env.PI_AGENT_NAME = name;
    try {
      await test();
    } finally {
      if (previous === undefined) delete process.env.PI_AGENT_NAME;
      else process.env.PI_AGENT_NAME = previous;
    }
  };
}

const request: AgentInput = { message: "fix the failing build" };
const sendRequest: AgentInput = { message: "report the current status", "session-id": "abc123" };

const previousAgentName = process.env.PI_AGENT_NAME;
beforeAll(() => {
  process.env.PI_AGENT_NAME = "main";
});
afterAll(() => {
  if (previousAgentName === undefined) delete process.env.PI_AGENT_NAME;
  else process.env.PI_AGENT_NAME = previousAgentName;
});

describe("入力の検証", () => {
  it("空白の message を拒否する", () => {
    assert.match(validateInput({ message: "  " })!, /message must not be empty/);
  });

  it("NUL を含む message を拒否する", () => {
    assert.match(validateInput({ message: "a\0b" })!, /message cannot contain NUL/);
  });

  it("rejects a blank session id", () => {
    assert.match(
      validateInput({ message: "x", "session-id": " " })!,
      /session-id must not be empty/,
    );
  });

  it("rejects a session id containing NUL", () => {
    assert.match(validateInput({ message: "x", "session-id": "a\0b" })!, /NUL/);
  });

  it("rejects wait without a session id", () => {
    assert.match(validateInput({ message: "x", wait: 5 })!, /wait is only valid with session-id/);
  });

  for (const wait of [0, -1, 1.5]) {
    it(`rejects a non-positive-integer wait: ${wait}`, () => {
      assert.match(
        validateInput({ message: "x", "session-id": "abc", wait })!,
        /wait must be a positive integer/,
      );
    });
  }

  it("rejects a working directory containing NUL", () => {
    assert.equal(validateInput({ ...request, cwd: "a\0b" }), "agent cwd cannot contain NUL");
  });

  it("accepts a message alone and a send with session id and wait", () => {
    assert.equal(validateInput({ message: "x" }), undefined);
    assert.equal(validateInput({ message: "x", "session-id": "abc", wait: 1 }), undefined);
    assert.equal(validateInput({ ...request, mode: "max" }), undefined);
  });

  it("rejects mode on sends and mode values other than max", () => {
    assert.equal(
      validateInput({ ...sendRequest, mode: "max" }),
      "agent mode is only valid when creating a session",
    );
    assert.equal(
      validateInput({ ...request, mode: "standard" as "max" }),
      'agent mode must be "max"',
    );
  });
});

describe.skipIf(windows)("common independent startup command", () => {
  it("leaves the runtime directory to pi-mux and calls the common CLI without touching tmux", () => {
    const command = buildCreateCommand({ message: "fix it", cwd: "/repo" });
    const tokens = parse(command);
    assert.deepEqual(tokens.slice(0, 2), ["bash", "-lc"]);
    const script = tokens[2] as string;
    const inner = parse(script);
    assert.ok(inner.includes("PI_MUX_AGENT_ORIGIN=machine"));
    assert.equal(
      inner.some((token) => String(token).startsWith("XDG_RUNTIME_DIR=")),
      false,
    );
    assert.deepEqual(inner.slice(inner.indexOf("exec")), [
      "exec",
      "pi-mux",
      "new",
      "--detached",
      "--cwd",
      "/repo",
      "fix it",
    ]);
    assert.equal(inner.includes("tmux"), false);
    assert.equal(inner.includes("attach-session"), false);
    assert.equal(command.includes("TMUX_TMPDIR"), false);
  });

  it("places --max right before the initial request when mode is max", () => {
    const command = buildCreateCommand({ message: "fix it", cwd: "/repo", mode: "max" });
    const inner = parse(parse(command)[2] as string);
    assert.ok(inner.includes("PI_MUX_AGENT_ORIGIN=machine"));
    assert.deepEqual(inner.slice(inner.indexOf("exec")), [
      "exec",
      "pi-mux",
      "new",
      "--detached",
      "--cwd",
      "/repo",
      "--max",
      "fix it",
    ]);
  });

  it("removes parent conversation state without dropping the inherited socket", () => {
    const command = buildCreateCommand({ message: "x", cwd: "/r" });
    const script = parse(command)[2] as string;
    const tokens = parse(script);
    assert.deepEqual(tokens.slice(1, 1 + PARENT_PI_ENV_KEYS.length), [...PARENT_PI_ENV_KEYS]);
    assert.equal(PARENT_PI_ENV_KEYS.includes("PI_TMUX_SOCKET"), false);
    assert.equal(script.includes("PI_TMUX_SOCKET"), false);
    assert.equal(script.includes("unset TERM"), false);
  });

  for (const message of [
    "fix it",
    'it\'s $(x) `y` "z"',
    "--session option-like\nnext line",
    "--detached",
    "--",
    "@/file with spaces.txt",
  ]) {
    it(`preserves a literal message argument: ${JSON.stringify(message)}`, () => {
      const cwd = "/dir with space/quote's\nnext line";
      const command = buildCreateCommand({ message, cwd });
      const decoded = spawnSync("bash", ["-c", `bash() { printf '%s' "$2"; }\n${command}`]);
      assert.equal(decoded.status, 0, String(decoded.stderr));
      const script = decoded.stdout.toString();
      const tokens = parse(script);
      assert.deepEqual(tokens.slice(tokens.indexOf("--cwd"), tokens.indexOf("--cwd") + 2), [
        "--cwd",
        cwd,
      ]);
      const invocation = script.slice(script.indexOf("exec ") + "exec ".length);
      const expanded = spawnSync("bash", ["-c", `set -- ${invocation}\nprintf '%s\\0' "$@"`]);
      assert.equal(expanded.status, 0, String(expanded.stderr));
      const argumentsPassed = expanded.stdout.toString().split("\0").slice(0, -1);
      assert.deepEqual(argumentsPassed, ["pi-mux", "new", "--detached", "--cwd", cwd, message]);
    });
  }
});

describe.skipIf(windows)("send command", () => {
  it("leaves the runtime directory to pi-mux and keeps the sender environment", () => {
    const command = buildSendCommand({ sessionId: "abc123", message: "the current status" });
    const tokens = parse(command);
    assert.deepEqual(tokens.slice(0, 2), ["bash", "-lc"]);
    const script = tokens[2] as string;
    const inner = parse(script);
    assert.equal(
      inner.some((token) => String(token).startsWith("XDG_RUNTIME_DIR=")),
      false,
    );
    assert.deepEqual(inner.slice(inner.indexOf("exec")), [
      "exec",
      "pi-mux",
      "send",
      "abc123",
      "the current status",
    ]);
    assert.equal(script.includes("unset"), false);
    assert.equal(script.includes("PI_SESSION_ID"), false);
  });

  it("places --wait immediately after send when waiting is requested", () => {
    const command = buildSendCommand({
      sessionId: "abc123",
      message: "the current status",
      wait: 7,
    });
    const inner = parse(parse(command)[2] as string);
    assert.deepEqual(inner.slice(inner.indexOf("send")), [
      "send",
      "--wait",
      "7",
      "abc123",
      "the current status",
    ]);
  });

  for (const message of [
    "status?",
    'it\'s $(x) `y` "z"',
    "--wait 5\nnext line",
    "@/file with spaces.txt",
  ]) {
    it(`preserves a literal message argument: ${JSON.stringify(message)}`, () => {
      const command = buildSendCommand({ sessionId: "abc123", message, wait: 9 });
      const decoded = spawnSync("bash", ["-c", `bash() { printf '%s' "$2"; }\n${command}`]);
      assert.equal(decoded.status, 0, String(decoded.stderr));
      const script = decoded.stdout.toString();
      const invocation = script.slice(script.indexOf("exec ") + "exec ".length);
      const expanded = spawnSync("bash", ["-c", `set -- ${invocation}\nprintf '%s\\0' "$@"`]);
      assert.equal(expanded.status, 0, String(expanded.stderr));
      const argumentsPassed = expanded.stdout.toString().split("\0").slice(0, -1);
      assert.deepEqual(argumentsPassed, ["pi-mux", "send", "--wait", "9", "abc123", message]);
    });
  }
});

describe("Windows commands", () => {
  const message = "--literal ' \" \\ \\\\ /path $(not-a-command)\n日本語";

  for (const cwd of ["C:\\作業 場所\\O'Brien", "\\\\server\\share\\作業 場所"]) {
    it(`clears parent state and passes the native cwd and initial request for ${cwd}`, () => {
      const command = buildCreateCommand({ cwd, message }, "win32");
      assert.deepEqual(parse(command), [
        "unset",
        ...PARENT_PI_ENV_KEYS,
        { op: "&&" },
        "PI_MUX_AGENT_ORIGIN=machine",
        "MSYS2_ARG_CONV_EXCL=*",
        "pi-mux.exe",
        "new",
        "--detached",
        "--cwd",
        cwd,
        message,
      ]);
    });
  }

  it("passes the send inputs without changing the sender environment", () => {
    const sessionId = "exact \\ ' \"\nID";
    const command = buildSendCommand({ sessionId, message, wait: 4 }, "win32");
    assert.deepEqual(parse(command), [
      "MSYS2_ARG_CONV_EXCL=*",
      "pi-mux.exe",
      "send",
      "--wait",
      "4",
      sessionId,
      message,
    ]);
  });

  it("places --max after the cwd and before the initial request when mode is max", () => {
    const command = buildCreateCommand(
      { cwd: "C:\\work", message: "fix it", mode: "max" },
      "win32",
    );
    const tokens = parse(command) as (string | { op: string })[];
    assert.deepEqual(tokens.slice(tokens.indexOf("pi-mux.exe")), [
      "pi-mux.exe",
      "new",
      "--detached",
      "--cwd",
      "C:\\work",
      "--max",
      "fix it",
    ]);
  });

  it("places --cwd right after new --detached on both platforms", () => {
    const expected = ["new", "--detached", "--cwd", projectCwd];
    const posix = parse(
      parse(buildCreateCommand({ cwd: projectCwd, message: "fix it" }, "linux"))[2] as string,
    );
    assert.deepEqual(posix.slice(posix.indexOf("new"), posix.indexOf("new") + 4), expected);
    const win32 = parse(buildCreateCommand({ cwd: projectCwd, message: "fix it" }, "win32"));
    assert.deepEqual(win32.slice(win32.indexOf("new"), win32.indexOf("new") + 4), expected);
  });
});

describe("ツールの登録", () => {
  it("agent として登録し、bash に到達する", () => {
    const tool = captureTool();
    assert.equal(tool.name, "agent");
    assert.deepEqual(tool.reachesTools(), ["bash"]);
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
      "cwd",
      "message",
      "mode",
      "same-group",
      "session-id",
      "wait",
    ]);
    assert.deepEqual(Object.keys(tool.outputSchema.properties).sort(), ["error", "status"]);
  });
});

describe("session groups", () => {
  const peer = { ...request, "same-group": true };

  function conversation(id: string, output = CREATE_OUTPUT) {
    const handlers: CapturedHandlers = new Map();
    const entries: { type: string; customType: string; data: unknown }[] = [];
    const tool = captureTool(handlers, undefined, (customType, data) => {
      entries.push({ type: "custom", customType, data });
    });
    const answer: { dialog: ApprovalAnswer } = { dialog: "once" };
    const { ui, calls } = approvalUi(answer);
    const executor = recordingExecutor(output);
    const context = mockContext(ui, executor.executeTool);
    context.sessionManager = { getSessionId: () => id, getEntries: () => entries };
    return {
      entries,
      calls,
      answer,
      context,
      commands: executor.commands,
      run: (input: AgentInput) => tool.execute("test", input, undefined, undefined, context),
      start(reason: string) {
        handlers.get("session_start")!({ reason }, context);
      },
    };
  }

  it("creates independent sessions by default; only confirmed peer creation joins the caller once", async () => {
    const parent = conversation("A-1");
    for (const independent of [request, { ...request, "same-group": false }]) {
      await parent.run(independent);
      assert.ok(!commandTokens(parent.commands.at(-1)!).includes("--group-id"));
    }
    assert.deepEqual(parent.entries, []);
    for (let i = 0; i < 2; i++) {
      await parent.run(peer);
      assert.deepEqual(commandTokens(parent.commands.at(-1)!).slice(-3), [
        "--group-id",
        "A-1",
        request.message,
      ]);
      assert.match(parent.calls.selections.at(-1)!.title, /same-group: true/);
    }
    assert.deepEqual(parent.entries, [
      { type: "custom", customType: "agents.group", data: { sessionId: "A-1", groupId: "A-1" } },
    ]);
    await parent.run(request);
    assert.ok(!commandTokens(parent.commands.at(-1)!).includes("--group-id"));
    assert.equal(parent.calls.selections.length, 5);
  });

  it("does not join the caller on denial, missing UI or a failed launch", async () => {
    const parent = conversation("A", "Usage: pi-mux new");
    parent.answer.dialog = "deny";
    assert.equal((await parent.run(peer)).structuredContent.status, "denied");
    parent.context.hasUI = false;
    await assert.rejects(parent.run(peer), /requires interactive approval/);
    assert.equal(parent.commands.length, 0);
    parent.context.hasUI = true;
    parent.answer.dialog = "once";
    assert.equal((await parent.run(peer)).structuredContent.status, "error");
    assert.equal(parent.commands.length, 1);
    assert.deepEqual(parent.entries, []);
  });

  it("rejects raw same-group values before SDK normalization but still normalizes wait", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const context = mockContext(ui, executor.executeTool);
    function run(args: AgentToolCall["arguments"]) {
      const call: AgentToolCall = { type: "toolCall", name: "agent", id: "test", arguments: args };
      return runToolCall(call, {
        tools: [
          {
            ...tool,
            execute: (id, input, signal, update) =>
              tool.execute(id, input, signal, update, context),
          },
        ],
        context: { messages: [] },
        assistantMessage: {
          role: "assistant",
          content: [call],
          stopReason: "toolUse",
          timestamp: 0,
          api: "openai-responses",
          provider: "openai",
          model: "test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        },
      });
    }
    const invalid: AgentToolCall["arguments"][] = [
      { ...request, "same-group": "true" },
      { ...request, "same-group": "false" },
      { ...request, "same-group": null },
      { ...sendRequest, "same-group": null },
    ];
    for (const args of invalid) {
      const outcome = await run(args);
      assert.equal(outcome.isError, true);
      assert.match(
        outcome.result.content[0]?.type === "text" ? outcome.result.content[0].text : "",
        /same-group/,
      );
    }
    assert.equal(calls.selections.length, 0);
    assert.deepEqual(executor.commands, []);

    const valid = await run({ message: "send", "session-id": "abc", wait: "3" });
    assert.equal(valid.isError, false);
    assert.equal(calls.selections.length, 1);
    assert.deepEqual(commandTokens(executor.commands[0]!).slice(-4), [
      "--wait",
      "3",
      "abc",
      "send",
    ]);
  });

  it("rejects either boolean on send and an explicit group ID before confirmation", async () => {
    const parent = conversation("A");
    for (const input of [
      { ...sendRequest, "same-group": true },
      { ...sendRequest, "same-group": false },
    ])
      await assert.rejects(parent.run(input), /same-group/);
    await assert.rejects(
      parent.run({ ...request, groupId: "other" } as AgentInput),
      /Invalid agent parameters/,
    );
    assert.equal(parent.calls.selections.length, 0);
    assert.equal(parent.commands.length, 0);
  });

  it("does not create a peer without a valid current conversation ID", async () => {
    const parent = conversation("invalid/id");
    await assert.rejects(parent.run(peer), /Invalid current session ID/);
    assert.equal(parent.calls.selections.length, 0);
    assert.equal(parent.commands.length, 0);
  });

  it("joins at startup, reuses the same group after resume and isolates switched and forked conversations", async () => {
    const previous = {
      PI_AGENT_GROUP_ID: process.env.PI_AGENT_GROUP_ID,
      PI_TMUX_SESSION_ID: process.env.PI_TMUX_SESSION_ID,
    };
    try {
      process.env.PI_AGENT_GROUP_ID = "A-1";
      process.env.PI_TMUX_SESSION_ID = "B-2";
      const b = conversation("B-2");
      b.start("startup");
      b.start("startup");
      assert.deepEqual(b.entries, [
        { type: "custom", customType: "agents.group", data: { sessionId: "B-2", groupId: "A-1" } },
      ]);
      await b.run(peer);
      assert.deepEqual(commandTokens(b.commands.at(-1)!).slice(-3), [
        "--group-id",
        "A-1",
        request.message,
      ]);
      const fork = conversation("D");
      fork.entries.push(...b.entries);
      fork.start("fork");
      fork.start("startup");
      assert.deepEqual(fork.entries, b.entries);
      await fork.run(peer);
      assert.deepEqual(commandTokens(fork.commands.at(-1)!).slice(-3), [
        "--group-id",
        "D",
        request.message,
      ]);
      assert.equal(fork.entries.length, 2);
      const invalid = conversation("B-2");
      process.env.PI_AGENT_GROUP_ID = "invalid/id";
      invalid.start("startup");
      assert.equal(invalid.entries.length, 0);
      invalid.entries.push({
        type: "custom",
        customType: "agents.group",
        data: { sessionId: "B-2", groupId: "bad/id" },
      });
      await invalid.run(peer);
      assert.deepEqual(commandTokens(invalid.commands.at(-1)!).slice(-3), [
        "--group-id",
        "B-2",
        request.message,
      ]);

      const independent = conversation("E");
      independent.start("new");
      assert.deepEqual(independent.entries, []);

      delete process.env.PI_AGENT_GROUP_ID;
      delete process.env.PI_TMUX_SESSION_ID;
      const resumed = conversation("B-2");
      resumed.entries.push(...b.entries);
      resumed.start("resume");
      await resumed.run(peer);
      assert.deepEqual(commandTokens(resumed.commands.at(-1)!).slice(-3), [
        "--group-id",
        "A-1",
        request.message,
      ]);
      assert.equal(resumed.entries.length, 1);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("combines a peer group with max mode and a native Windows working directory", () => {
    const cwd = "C:\\working directory";
    const tokens = commandTokens(
      buildCreateCommand({ cwd, message: request.message, groupId: "A-1", mode: "max" }, "win32"),
    );
    assert.deepEqual(tokens.slice(tokens.indexOf("new")), [
      "new",
      "--detached",
      "--cwd",
      cwd,
      "--group-id",
      "A-1",
      "--max",
      request.message,
    ]);
  });
});

describe("machine-start agent gate", () => {
  function conversation(entries: { type: string; customType: string; data: unknown }[] = []) {
    const handlers: CapturedHandlers = new Map();
    const tool = captureTool(handlers, undefined, (customType, data) => {
      entries.push({ type: "custom", customType, data });
    });
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const context = mockContext(ui, executor.executeTool);
    context.sessionManager = { getSessionId: () => "machine-session", getEntries: () => entries };
    return {
      entries,
      calls,
      commands: executor.commands,
      start(reason: string) {
        handlers.get("session_start")!({ reason }, context);
      },
      end(outcome: "completed" | "aborted" | "error") {
        handlers.get("turn_end")!({ outcome }, context);
      },
      run(input: AgentInput) {
        return tool.execute("test", input, undefined, undefined, context);
      },
    };
  }

  async function withStartEnvironment(
    changes: Record<string, string | undefined>,
    run: () => Promise<void>,
  ) {
    const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
    for (const [key, value] of Object.entries(changes)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      await run();
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it("blocks creation and sending before the first completed turn without approval or bash", async () => {
    await withStartEnvironment(
      { PI_AGENT_START_ORIGIN: "machine", TICKET_DISPATCH_ROLE: undefined },
      async () => {
        const session = conversation();
        session.start("startup");
        for (const input of [request, sendRequest])
          await assert.rejects(session.run(input), /first completed turn/);
        assert.equal(session.calls.selections.length, 0);
        assert.equal(session.commands.length, 0);
      },
    );
  });

  it("keeps the gate after aborted and error outcomes and across resume", async () => {
    await withStartEnvironment(
      { PI_AGENT_START_ORIGIN: "machine", TICKET_DISPATCH_ROLE: undefined },
      async () => {
        const initial = conversation();
        initial.start("startup");
        initial.end("aborted");
        initial.end("error");
        assert.equal(initial.entries.length, 1);

        delete process.env.PI_AGENT_START_ORIGIN;
        const resumed = conversation(initial.entries);
        resumed.start("resume");
        await assert.rejects(resumed.run(sendRequest), /first completed turn/);
        assert.equal(resumed.calls.selections.length, 0);
        assert.equal(resumed.commands.length, 0);
      },
    );
  });

  it("unlocks after completion and preserves the unlocked state on resume", async () => {
    await withStartEnvironment(
      { PI_AGENT_START_ORIGIN: "machine", TICKET_DISPATCH_ROLE: undefined },
      async () => {
        const initial = conversation();
        initial.start("startup");
        initial.end("completed");
        assert.deepEqual(initial.entries.at(-1), {
          type: "custom",
          customType: "agents.machine-start-completed",
          data: { sessionId: "machine-session" },
        });
        delete process.env.PI_AGENT_START_ORIGIN;

        const resumed = conversation(initial.entries);
        resumed.start("resume");
        for (const input of [request, sendRequest]) await resumed.run(input);
        assert.equal(resumed.calls.selections.length, 2);
        assert.equal(resumed.commands.length, 2);
      },
    );
  });

  it("blocks ticket Pi sessions before approval or bash", async () => {
    await withStartEnvironment(
      { PI_AGENT_START_ORIGIN: undefined, TICKET_DISPATCH_ROLE: "pi" },
      async () => {
        const session = conversation();
        session.start("startup");
        await assert.rejects(session.run(request), /first completed turn/);
        assert.equal(session.calls.selections.length, 0);
        assert.equal(session.commands.length, 0);
      },
    );
  });

  it("does not gate dispatcher workers", async () => {
    await withStartEnvironment(
      { PI_AGENT_START_ORIGIN: undefined, TICKET_DISPATCH_ROLE: "dispatcher" },
      async () => {
        const session = conversation();
        session.start("startup");
        await session.run(request);
        assert.equal(session.calls.selections.length, 1);
        assert.equal(session.commands.length, 1);
      },
    );
  });

  it("does not gate direct Pi sessions", async () => {
    await withStartEnvironment(
      { PI_AGENT_START_ORIGIN: undefined, TICKET_DISPATCH_ROLE: undefined },
      async () => {
        const session = conversation();
        session.start("startup");
        await session.run(request);
        assert.equal(session.calls.selections.length, 1);
        assert.equal(session.commands.length, 1);
      },
    );
  });
});

describe("承認", () => {
  for (const [action, input, status] of [
    ["creation", request, "created"],
    ["sending", sendRequest, "delivered"],
  ] as const) {
    it(`allows ${action} once and prompts on the next call`, async () => {
      const tool = captureTool();
      const { ui, calls } = approvalUi({ dialog: "once" });
      const executor = recordingExecutor();
      const context = mockContext(ui, executor.executeTool);
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await tool.execute("t", input, undefined, undefined, context);
        assert.equal(result.structuredContent.status, status);
      }
      assert.equal(calls.selections.length, 2);
      assert.equal(executor.commands.length, 2);
    });
  }

  it("Deny は理由なしで実行を中止する", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "deny" });
    const executor = recordingExecutor();
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, "denied");
    assert.match(result.content[0].text, /denied by user/);
    assert.equal(executor.commands.length, 0);
    assert.equal(calls.selections.length, 1);
  });

  it("Deny の理由入力を結果に含める", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "deny", input: "too many sessions" });
    const executor = recordingExecutor();
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.match(result.content[0].text, /denied by user: too many sessions/);
    assert.equal(executor.commands.length, 0);
  });

  it("confirm ダイアログの許可は1回限りで、次の呼び出しは再度確認する", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ confirm: true });
    const uiWithoutSelect: ApprovalUI = { confirm: ui.confirm, input: ui.input };
    const executor = recordingExecutor();
    await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(uiWithoutSelect, executor.executeTool, "/project", "rpc"),
    );
    await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(uiWithoutSelect, executor.executeTool, "/project", "rpc"),
    );
    assert.equal(calls.confirmations.length, 2);
    assert.equal(executor.commands.length, 2);
  });

  it("uses confirm when select is unavailable in TUI mode", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ confirm: true });
    const uiWithoutSelect: ApprovalUI = { confirm: ui.confirm, input: ui.input };
    const executor = recordingExecutor();
    await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(uiWithoutSelect, executor.executeTool),
    );
    assert.equal(calls.confirmations.length, 1);
    assert.equal(executor.commands.length, 1);
  });

  it("UI を持たない環境では承認できず fail-closed になる", async () => {
    const tool = captureTool();
    const executor = recordingExecutor();
    const context = {
      cwd: "/project",
      hasUI: false,
      mode: "tui",
      executeTool: executor.executeTool,
    };
    await assert.rejects(
      async () => tool.execute("t", request, undefined, undefined, context),
      /requires interactive approval/,
    );
    assert.equal(executor.commands.length, 0);
  });

  it("uses the standard select with two approval labels and cancellation signal", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    await tool.execute(
      "t",
      request,
      controller.signal,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.deepEqual(calls.selections, [
      {
        title: "Allow creating a new main-agent session?\nmessage: fix the failing build",
        options: ["Allow once", "No, deny (reason next)"],
        signal: controller.signal,
      },
    ]);
    assert.equal(calls.confirmations.length, 0);
  });

  it("offers two approval choices on each call in RPC mode", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const context = mockContext(ui, executor.executeTool, "/project", "rpc");
    await tool.execute("t", request, undefined, undefined, context);
    await tool.execute("t", request, undefined, undefined, context);
    assert.equal(calls.selections.length, 2);
    for (const selection of calls.selections) {
      assert.deepEqual(selection.options, ["Allow once", "No, deny (reason next)"]);
    }
    assert.equal(calls.confirmations.length, 0);
    assert.equal(executor.commands.length, 2);
  });

  it("passes the full multiline message to the create approval", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const message = "x".repeat(100) + "\n\nlast line\n";
    await tool.execute(
      "t",
      { message },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool, "/repo"),
    );
    assert.equal(
      calls.selections[0]?.title,
      `Allow creating a new main-agent session?\nmessage: ${message}`,
    );
    assert.equal(commandTokens(executor.commands[0]!).at(-1), message);
  });

  it("shows the destination session id and wait in the send approval", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor("delivered");
    const message = "x".repeat(100) + "\n\nlast line\n";
    await tool.execute(
      "t",
      { message, "session-id": "abc123", wait: 7 },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool, "/repo"),
    );
    assert.equal(
      calls.selections[0]?.title,
      `Allow sending a message to another session?\nmessage: ${message}\nsession-id: abc123\nwait: 7 seconds`,
    );
    assert.equal(commandTokens(executor.commands[0]!).at(-1), message);
  });

  it("passes the full multiline message to confirm without a session id", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ confirm: true });
    const executor = recordingExecutor();
    const message = "x".repeat(100) + "\n\nlast line\n";
    const uiWithoutSelect: ApprovalUI = { confirm: ui.confirm };
    await tool.execute(
      "t",
      { message },
      undefined,
      undefined,
      mockContext(uiWithoutSelect, executor.executeTool),
    );
    assert.deepEqual(calls.confirmations, [
      {
        title: "Allow creating a new main-agent session?",
        message: `message: ${message}`,
        signal: undefined,
      },
    ]);
    assert.equal(calls.selections.length, 0);
    assert.equal(commandTokens(executor.commands[0]!).at(-1), message);
  });

  it("treats selection cancellation as denial and requests an optional reason", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({});
    const executor = recordingExecutor();
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.deepEqual(result.structuredContent, {
      status: "denied",
      error: "agent denied by user",
    });
    assert.deepEqual(calls.inputTitles, ["Denied. Optional reason for the agent:"]);
    assert.equal(executor.commands.length, 0);
  });

  it("does not require a reason input dialog for denial", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "deny" });
    const executor = recordingExecutor();
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext({ confirm: ui.confirm, select: ui.select }, executor.executeTool),
    );
    assert.equal(result.structuredContent.status, "denied");
    assert.equal(executor.commands.length, 0);
  });

  for (const reason of ["", "   ", undefined]) {
    it(`treats an empty or cancelled reason as no reason: ${JSON.stringify(reason)}`, async () => {
      const tool = captureTool();
      const { ui } = approvalUi({ dialog: "deny", input: reason });
      const executor = recordingExecutor();
      const result = await tool.execute(
        "t",
        request,
        undefined,
        undefined,
        mockContext(ui, executor.executeTool),
      );
      assert.equal(result.structuredContent.error, "agent denied by user");
      assert.equal(executor.commands.length, 0);
    });
  }

  it("does not retain a denied choice for the next invocation", async () => {
    const tool = captureTool();
    const executor = recordingExecutor();
    const denied = approvalUi({ dialog: "deny" });
    await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(denied.ui, executor.executeTool),
    );
    const allowed = approvalUi({ dialog: "once" });
    await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(allowed.ui, executor.executeTool),
    );
    assert.equal(allowed.calls.selections.length, 1);
    assert.equal(executor.commands.length, 1);
  });
});

describe("interrupted approval", () => {
  it("passes cancellation to the reason input and stops an aborted denial", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    const pendingReason = Promise.withResolvers<string | undefined>();
    const { ui, calls } = approvalUi({ dialog: "deny", input: pendingReason.promise });
    const executor = recordingExecutor();
    const reasonStarted = Promise.withResolvers<void>();
    const context = mockContext(
      {
        ...ui,
        async input(title, placeholder, options) {
          const pending = ui.input!(title, placeholder, options);
          reasonStarted.resolve();
          return pending;
        },
      },
      executor.executeTool,
    );
    const pending = tool.execute("t", request, controller.signal, undefined, context);
    await reasonStarted.promise;
    controller.abort();
    pendingReason.resolve("reason after abort");
    await assert.rejects(pending, { name: "AbortError" });
    assert.deepEqual(calls.inputSignals, [controller.signal]);
    assert.equal(executor.commands.length, 0);
  });

  it("passes cancellation to the confirm fallback without executing", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    const { ui, calls } = approvalUi({ confirm: true });
    const executor = recordingExecutor();
    const context = mockContext(
      {
        async confirm(title, message, options) {
          const pending = ui.confirm(title, message, options);
          controller.abort();
          return pending;
        },
      },
      executor.executeTool,
    );
    await assert.rejects(tool.execute("t", request, controller.signal, undefined, context), {
      name: "AbortError",
    });
    assert.equal(calls.confirmations[0]?.signal, controller.signal);
    assert.equal(executor.commands.length, 0);
  });

  for (const answer of ["once"] as const) {
    it(`does not execute or retain approval after aborting ${answer}`, async () => {
      const tool = captureTool();
      const controller = new AbortController();
      const pendingAnswer = Promise.withResolvers<ApprovalAnswer>();
      const { ui, calls } = approvalUi({ dialog: pendingAnswer.promise });
      const executor = recordingExecutor();
      const context = mockContext(ui, executor.executeTool);
      const pending = tool.execute("t", request, controller.signal, undefined, context);
      controller.abort();
      pendingAnswer.resolve(answer);
      await assert.rejects(pending, { name: "AbortError" });
      assert.equal(executor.commands.length, 0);
      await tool.execute("t", request, undefined, undefined, context);
      assert.equal(calls.selections.length, 2);
      assert.equal(executor.commands.length, 1);
    });
  }

  it("does not call bash when aborted between approval and execution", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    const executor = recordingExecutor();
    const { ui } = approvalUi({
      dialog: new Promise<ApprovalAnswer>((resolve) => {
        queueMicrotask(() => {
          controller.abort();
          resolve("once");
        });
      }),
    });
    await assert.rejects(
      tool.execute(
        "t",
        request,
        controller.signal,
        undefined,
        mockContext(ui, executor.executeTool),
      ),
      { name: "AbortError" },
    );
    assert.equal(executor.commands.length, 0);
  });

  it("does not show approval or execute when already aborted", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    controller.abort();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    await assert.rejects(
      tool.execute(
        "t",
        request,
        controller.signal,
        undefined,
        mockContext(ui, executor.executeTool),
      ),
      { name: "AbortError" },
    );
    assert.equal(calls.selections.length, 0);
    assert.equal(executor.commands.length, 0);
  });

  it("passes cancellation to the registered bash", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    const signals: unknown[] = [];
    const { ui } = approvalUi({ dialog: "once" });
    const context = mockContext(
      ui,
      async (_name: string, _args: unknown, options?: { signal?: AbortSignal }) => {
        signals.push(options?.signal);
        return bashOutcome();
      },
    );
    await tool.execute("t", request, controller.signal, undefined, context);
    assert.deepEqual(signals, [controller.signal]);
  });
});

describe("呼び出し元の制限", () => {
  it(
    "main 以外の agent からの呼び出しを拒否する",
    withAgentName("senior", async () => {
      const tool = captureTool();
      const { ui } = approvalUi({ dialog: "once" });
      const executor = recordingExecutor();
      await assert.rejects(
        async () =>
          tool.execute("t", request, undefined, undefined, mockContext(ui, executor.executeTool)),
        /restricted to the main agent/,
      );
      assert.equal(executor.commands.length, 0);
    }),
  );

  it(
    "agent 名が未設定の環境でも拒否する",
    withAgentName(undefined, async () => {
      const tool = captureTool();
      const { ui } = approvalUi({ dialog: "once" });
      const executor = recordingExecutor();
      await assert.rejects(
        async () =>
          tool.execute("t", request, undefined, undefined, mockContext(ui, executor.executeTool)),
        /restricted to the main agent/,
      );
    }),
  );
});

describe("実行", () => {
  it("keeps a received Bash result when cancelled during execution", async () => {
    const tool = captureTool();
    const controller = new AbortController();
    const { ui } = approvalUi({ dialog: "once" });
    const original = bashOutcome();
    const result = await tool.execute(
      "t",
      request,
      controller.signal,
      undefined,
      mockContext(ui, async () => {
        controller.abort(new Error("cancelled"));
        return original;
      }),
    );
    assert.equal(result.isError, true);
    assert.strictEqual(result.details.bash, original.result);
  });

  it("propagates the SDK exception without a process fallback", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const failure = new Error("Expired context");
    await assert.rejects(
      tool.execute(
        "t",
        request,
        undefined,
        undefined,
        mockContext(ui, async () => {
          throw failure;
        }),
      ),
      (error) => error === failure,
    );
  });
  it("calls the registered bash once and keeps the CLI identity and connection guidance", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const result = await tool.execute(
      "t",
      { message: "fix it" },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool, "/repo"),
    );
    assert.equal(executor.commands.length, 1);
    const tokens = commandTokens(executor.commands[0]!);
    const cli = windows ? "pi-mux.exe" : "pi-mux";
    assert.deepEqual(tokens.slice(tokens.indexOf(cli), tokens.indexOf(cli) + 3), [
      cli,
      "new",
      "--detached",
    ]);
    assert.equal(
      tokens.some((token) => String(token).startsWith("XDG_RUNTIME_DIR=")),
      false,
    );
    assert.equal(result.structuredContent.status, "created");
    assert.deepEqual(result.structuredContent, { status: "created" });
    assert.equal(result.content[0].text.includes("window"), false);
    assert.ok(result.content[0].text.includes(CREATE_OUTPUT));
  });

  it("does not report created when pi-mux prints help instead of a session id", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor("Usage: pi-mux new");
    const result = await tool.execute(
      "t",
      { message: "--help" },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, {
      status: "error",
      error: "agent create failed:\nUsage: pi-mux new",
    });
  });

  it("passes an exact --detached message through the registered bash", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const input = { message: "--detached" };
    assert.equal(validateInput(input), undefined);
    const result = await tool.execute(
      "t",
      input,
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.equal(executor.commands.length, 1);
    const tokens = commandTokens(executor.commands[0]!);
    assert.deepEqual(tokens.slice(tokens.indexOf("new")), [
      "new",
      "--detached",
      "--cwd",
      projectCwd,
      "--detached",
    ]);
    assert.deepEqual(result.structuredContent, { status: "created" });
  });

  it("runs the new session from ctx.cwd", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const cwd = windows ? "C:\\from\\ctx" : "/from/ctx";
    const result = await tool.execute(
      "t",
      { message: "fix it" },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool, cwd),
    );
    const command = commandTokens(executor.commands[0]!);
    assert.equal(command[command.indexOf("--cwd") + 1], cwd);
    assert.deepEqual(result.structuredContent, { status: "created" });
  });

  it("launches the new session in max mode when the caller is in max mode", async () => {
    const tool = captureTool(undefined, () => "max");
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const result = await tool.execute(
      "t",
      { ...request, mode: "max" },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.equal(
      calls.selections[0]?.title,
      `Allow creating a new main-agent session?\nmessage: ${request.message}\nmode: max`,
    );
    const tokens = commandTokens(executor.commands[0]!);
    assert.deepEqual(tokens.slice(tokens.indexOf("new")), [
      "new",
      "--detached",
      "--cwd",
      projectCwd,
      "--max",
      request.message,
    ]);
    assert.deepEqual(result.structuredContent, { status: "created" });
  });

  it("rejects max mode when the caller is not in max mode before approval", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    await assert.rejects(
      tool.execute(
        "t",
        { ...request, mode: "max" },
        undefined,
        undefined,
        mockContext(ui, executor.executeTool),
      ),
      /agent mode "max" requires the current session to be in max mode/,
    );
    assert.equal(calls.selections.length, 0);
    assert.equal(executor.commands.length, 0);
  });

  const directoryCases = windows
    ? [
        ["../other repo", "C:\\other repo"],
        ["D:\\absolute repo", "D:\\absolute repo"],
      ]
    : [
        ["../other repo", "/other repo"],
        ["/absolute repo", "/absolute repo"],
      ];
  for (const [cwd, resolvedCwd] of directoryCases) {
    it(`shows and uses the resolved working directory for ${cwd}`, async () => {
      const tool = captureTool();
      const { ui, calls } = approvalUi({ dialog: "once" });
      const executor = recordingExecutor();
      const context = mockContext(ui, executor.executeTool);
      const result = await tool.execute("t", { ...request, cwd }, undefined, undefined, context);
      assert.equal(
        calls.selections[0]?.title,
        `Allow creating a new main-agent session?\nmessage: ${request.message}\ncwd: ${resolvedCwd}`,
      );
      const command = commandTokens(executor.commands[0]!);
      assert.equal(command[command.indexOf("--cwd") + 1], resolvedCwd);
      assert.deepEqual(result.structuredContent, { status: "created" });
    });
  }

  it("rejects cwd on sends before asking for approval or running bash", async () => {
    const tool = captureTool();
    const { ui, calls } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor();
    const context = mockContext(ui, executor.executeTool);
    await assert.rejects(
      tool.execute("t", { ...sendRequest, cwd: "" }, undefined, undefined, context),
      /cwd is only valid when creating a session/,
    );
    assert.equal(calls.selections.length, 0);
    assert.equal(executor.commands.length, 0);
  });

  it("reports command errors without requiring a prestarted service", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executeTool: ExecuteTool = async () => bashOutcome(94, "pi-mux failed");
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(ui, executeTool),
    );
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.status, "error");
    assert.match(result.content[0].text, /agent create failed/);
    assert.equal(result.content[0].text.includes("systemctl"), false);
  });

  it("sends the message to the live session without waiting for consumption", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor("");
    const result = await tool.execute(
      "t",
      sendRequest,
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    assert.equal(executor.commands.length, 1);
    const tokens = commandTokens(executor.commands[0]!);
    const cli = windows ? "pi-mux.exe" : "pi-mux";
    assert.deepEqual(tokens.slice(tokens.indexOf(cli)), [
      cli,
      "send",
      "abc123",
      "report the current status",
    ]);
    assert.deepEqual(result.structuredContent, { status: "delivered" });
    assert.equal(result.details.status, "delivered");
    assert.equal(
      result.content[0].text,
      "Sent the message to session abc123 without waiting for consumption.",
    );
  });

  it("passes wait through to pi-mux send", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executor = recordingExecutor("delivered");
    const result = await tool.execute(
      "t",
      { ...sendRequest, wait: 30 },
      undefined,
      undefined,
      mockContext(ui, executor.executeTool),
    );
    const tokens = commandTokens(executor.commands[0]!);
    assert.deepEqual(tokens.slice(tokens.indexOf("send")), [
      "send",
      "--wait",
      "30",
      "abc123",
      "report the current status",
    ]);
    assert.deepEqual(result.structuredContent, { status: "delivered" });
    assert.equal(result.content[0].text, "Session abc123 consumed the message.");
  });

  for (const reason of ["Timed out waiting for message", "Pi exited before consuming message"]) {
    it(`reports a failed send with --wait: ${reason}`, async () => {
      const tool = captureTool();
      const { ui } = approvalUi({ dialog: "once" });
      const error = `pi-mux: send abc123: ${reason}: message-id`;
      const executeTool: ExecuteTool = async () => bashOutcome(1, error);
      const result = await tool.execute(
        "t",
        { ...sendRequest, wait: 5 },
        undefined,
        undefined,
        mockContext(ui, executeTool),
      );
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.status, "error");
      assert.equal(result.content[0].text, `agent send failed:\n${error}`);
    });
  }

  it("reports the pi-mux error if the pi executable is missing", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executeTool: ExecuteTool = async () =>
      bashOutcome(1, "pi-mux: Executable not found on PATH: pi");
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(ui, executeTool),
    );
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /agent create failed/);
    assert.match(result.content[0].text, /pi-mux: Executable not found on PATH: pi/);
  });

  it("bash の拒否・失敗をエラーとして扱う", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const executeTool: ExecuteTool = async () => ({
      isError: true,
      result: bashOutcome(0, "Command denied by user").result,
    });
    const result = await tool.execute(
      "t",
      request,
      undefined,
      undefined,
      mockContext(ui, executeTool),
    );
    assert.equal(result.isError, true);
  });

  it("uses the bash registered in each execution context", async () => {
    const tool = captureTool();
    const { ui } = approvalUi({ dialog: "once" });
    const first = recordingExecutor();
    const second = recordingExecutor();
    await tool.execute("t", request, undefined, undefined, mockContext(ui, first.executeTool));
    await tool.execute("t", request, undefined, undefined, mockContext(ui, second.executeTool));
    assert.equal(first.commands.length, 1);
    assert.equal(second.commands.length, 1);
  });
});
