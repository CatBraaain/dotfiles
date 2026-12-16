import { COMMAND_PREVIEW_LIMIT, truncateText } from "../shared/tool-text.ts";
import assert from "node:assert/strict";
import { afterAll, afterEach, beforeAll, beforeEach, describe, it, spyOn } from "bun:test";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionToolContext,
  type SessionStartEvent,
  type KeybindingsManager,
  type ToolDefinition,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { execFileSync } from "node:child_process";
import * as childProcess from "node:child_process";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  getKeybindings,
  stripTerminalSequences,
  TuiMainScreen,
  type Component,
} from "@earendil-works/pi-tui";
import { MemoryTerminal } from "../chat-renderer/test-terminal.ts";
import toolsExtension from "../tools/extension";
import { executeGuardedTool } from "./execute.ts";
import { WorkerPool } from "./worker-pool.ts";
import { createGuardrailsAPI, getDirectoryWriteAccess } from "./api.ts";
import { Guardrail, writeApprovalNote } from "./guardrail.ts";

import {
  ASK_PERMISSION_TARGET_PREVIEW_LIMIT,
  classifyReadPath,
  countMatchLines,
  countResultLines,
  formatDuration,
  formatSize,
  renderersOf,
} from "../chat-renderer/extension.ts";
import {
  compileCommandRuleEntries,
  defaultGuardrailConfigPath,
  expandPathSection,
  expandPathSnapshot,
  parseGuardrailConfig,
  resolveCommandAction,
  resolveCommandActionMatch,
  resolveGitMainWorktreePath,
  resolvePathAction,
  resolvePathActionMatch,
  splitCommandSegments,
} from "./config.ts";
import * as guardrailConfig from "./config.ts";
import { realBwrapTest, WORKER_ENTRYPOINT } from "./bwrap-test-support.ts";
import { warmGlobCache, writePaths } from "./sandbox.ts";

function sourcePathFromSymlink(symlinkPath: URL): URL {
  const target = readFileSync(symlinkPath, "utf8").trim();
  const deployedPath = new URL(target, symlinkPath);
  return new URL(deployedPath.href.replace("/config/", "/config.exact/"));
}

function withGuardrail(
  configYaml: string,
  cwd: string,
  test: (guardrail: Guardrail) => Promise<void> | void,
): () => Promise<void> {
  return async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardrail-test-"));
    try {
      const configPath = join(tempDir, "config.yaml");
      writeFileSync(configPath, configYaml);
      await test(new Guardrail(cwd, configPath));
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  };
}

function createStartupFixture(mode: ExtensionContext["mode"]) {
  const tools = new Map<string, ToolDefinition>();
  const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
  const notifications: { message: string; level: string }[] = [];
  const runAbort = new AbortController();
  const ctx = {
    mode,
    sessionManager: { getSessionId: () => "startup-fixture" },
    ui: {
      setWidget() {},
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
    },
    abort: () => runAbort.abort(),
  } as unknown as ExtensionToolContext;
  const api = {
    events: createEventBus(),
    registerTool: (tool: ToolDefinition) => tools.set(tool.name, tool),
    on(type: string, handler: (event: unknown, ctx: unknown) => unknown) {
      handlers.set(type, [...(handlers.get(type) ?? []), handler]);
    },
  } as unknown as ExtensionAPI;
  toolsExtension(api);
  const preparation = Promise.withResolvers<Guardrail>();
  const prepare = spyOn(Guardrail, "prepare").mockReturnValue(preparation.promise);

  return {
    api,
    ctx,
    tools,
    notifications,
    runSignal: runAbort.signal,
    prepare,
    preparation,
    async emit(event: { type: string; [key: string]: unknown }) {
      let result: unknown;
      for (const handler of handlers.get(event.type) ?? []) result = await handler(event, ctx);
      return result;
    },
  };
}

function withStartupFixture(
  test: (fixture: ReturnType<typeof createStartupFixture>) => Promise<void>,
  mode: ExtensionContext["mode"] = "tui",
  startupMode = "warm",
): () => Promise<void> {
  return async () => {
    const fixture = createStartupFixture(mode);
    const previousStartupMode = process.env.PI_TMUX_STARTUP_MODE;
    process.env.PI_TMUX_STARTUP_MODE = startupMode;
    try {
      await test(fixture);
    } finally {
      await fixture.emit({ type: "session_shutdown" });
      if (fixture.prepare.mock.calls.length > 0)
        fixture.preparation.reject(new Error("Startup fixture closed"));
      fixture.prepare.mockRestore();
      if (previousStartupMode === undefined) delete process.env.PI_TMUX_STARTUP_MODE;
      else process.env.PI_TMUX_STARTUP_MODE = previousStartupMode;
    }
  };
}

function withTempDirectory(test: (directory: string) => Promise<void> | void): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), "guardrail-test-"));
    try {
      await test(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function runGit(cwd: string, args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "pipe" });
}

/** Dialog accent color stub matching the highlight terminator below. */
const ACCENT_START = "\u001b[34m";

/** Expected ANSI-wrapped dialog highlight (inverted region) for a matched command span. */
const highlighted = (text: string): string => `\u001b[7m\u001b[33m${text}\u001b[27m${ACCENT_START}`;

/** Any highlight SGR: the dialog must contain none of these when highlighting is off. */
const HIGHLIGHT_ANSI = ["\u001b[7m", "\u001b[33m"];

/** UI theme stub exposing the dialog accent color. */
const uiTheme = { getFgAnsi: () => ACCENT_START };

function withLinkedWorktree(
  test: (
    mainWorktreePath: string,
    linkedWorktreePath: string,
    workspacePath: string,
  ) => Promise<void> | void,
): () => Promise<void> {
  return async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "guardrail-git-"));
    const mainWorktreePath = join(workspacePath, "main");
    const linkedWorktreePath = join(workspacePath, "linked");
    try {
      runGit(workspacePath, ["init", mainWorktreePath]);
      runGit(mainWorktreePath, ["config", "user.email", "guardrail@example.com"]);
      runGit(mainWorktreePath, ["config", "user.name", "Guardrail"]);
      writeFileSync(join(mainWorktreePath, "README.md"), "initial\n");
      runGit(mainWorktreePath, ["add", "README.md"]);
      runGit(mainWorktreePath, ["commit", "-m", "initial"]);
      runGit(mainWorktreePath, ["worktree", "add", linkedWorktreePath]);
      await test(mainWorktreePath, linkedWorktreePath, workspacePath);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  };
}

const approvingUi = { confirm: async () => true };

/** Compile string-pattern command entries to the regex form used at runtime (§6). */
const compiled = (
  entries: {
    action: "allow" | "ask" | "deny" | "ask_with_reason";
    pattern: string;
    args: string[];
  }[],
) => compileCommandRuleEntries(entries).entries;

// 拡張 factory を stub API で読み込み、registerTool されたツールとイベントハンドラを取り出す
async function captureRegisteredTools(
  configPath?: string,
  handlers = new Map<string, (event: any, context?: any) => unknown>(),
): Promise<Map<string, any>> {
  const registered = new Map<string, any>();
  const sessionStartContext = {
    mode: "print",
    modelRegistry: {},
    sessionManager: { getSessionId: () => "test-session" },
    ui: { notify() {} },
  };
  function on(event: string, handler: (event: any, context?: any) => unknown): void {
    const previous = handlers.get(event);
    handlers.set(event, async (payload, context) => {
      await previous?.(payload, context);
      return handler(
        payload,
        event === "session_start" ? { ...sessionStartContext, ...context } : context,
      );
    });
  }
  const api = {
    events: createEventBus(),
    registerTool: (tool: any) => registered.set(tool.name, tool),
    on,
  } as any;
  toolsExtension(api, configPath);
  await handlers.get("session_start")?.({ type: "session_start", reason: "startup" });
  return registered;
}

async function runGuardedCall(
  tools: Map<string, any>,
  handlers: Map<string, (event: any, context?: any) => unknown>,
  toolName: string,
  params: Record<string, unknown>,
  context?: any,
): Promise<{ blocked?: boolean; reason?: string; result?: any }> {
  const toolCallId = `test-${toolName}-${runGuardedCall.nextId++}`;
  void handlers;
  try {
    const result = await tools
      .get(toolName)
      .execute(toolCallId, params, undefined, undefined, context);
    return { result };
  } catch (error) {
    return { blocked: true, reason: error instanceof Error ? error.message : String(error) };
  }
}
runGuardedCall.nextId = 1;

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

/** A TUI whose `ui.custom` renders the inline dialog into the main screen, then runs `answer`. */
function inlineDialogUi(answer: (dialog: Component, tui: TuiMainScreen) => void) {
  const tui = new TuiMainScreen(new MemoryTerminal());
  const ui = {
    confirm: async () => {
      throw new Error("unexpected dialog");
    },
    select: async () => {
      throw new Error("unexpected dialog");
    },
    input: async () => "",
    async custom<T>(
      factory: Parameters<ExtensionToolContext["ui"]["custom"]>[0],
      options?: { overlay?: boolean; blocked?: { kind: string } },
    ): Promise<T> {
      assert.equal(options?.overlay, false);
      assert.equal(options?.blocked?.kind, "permission");
      return new Promise<T>((resolve) => {
        const dialog = factory(
          tui,
          plainTheme as Theme,
          getKeybindings() as unknown as KeybindingsManager,
          (result) => resolve(result as T),
        ) as Component;
        tui.addChild(dialog);
        tui.renderNow();
        answer(dialog, tui);
      });
    },
  };
  return { ui, tui };
}

function renderedLines(dialog: Component): string[] {
  return dialog.render(100).map(stripTerminalSequences);
}

/**
 * Load the extension factory with a config file and run its session_start
 * handler, recording the UI notifications it issues (§6 startup warning).
 */
const runSessionStart = (configYaml: string): { message: string; level: string }[] => {
  const tempDir = mkdtempSync(join(tmpdir(), "guardrail-test-"));
  try {
    const configPath = join(tempDir, "config.yaml");
    writeFileSync(configPath, configYaml);
    const handlers = new Map<string, (event: unknown, ctx: unknown) => void>();
    createGuardrailsAPI(
      {
        events: createEventBus(),
        registerTool: () => {},
        on: (event: string, handler: (event: unknown, ctx: unknown) => void) =>
          handlers.set(event, handler),
      } as any,
      { configPath },
    );
    const notifications: { message: string; level: string }[] = [];
    handlers.get("session_start")?.(
      {},
      {
        ui: {
          notify: (message: string, level: string) => notifications.push({ message, level }),
        },
      },
    );
    return notifications;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
};

/** Launch workers through a fixed command instead of bwrap; restore via the return value. */
function stubWorkerLaunch(launch: () => { command: string; args: string[] }): () => void {
  const original = WorkerPool.prototype.launchCommand;
  WorkerPool.prototype.launchCommand = launch;
  return () => {
    WorkerPool.prototype.launchCommand = original;
  };
}

function renderToolCall(toolName: string, args: Record<string, unknown>): string {
  return renderersOf(toolName)!.renderCall!(args, plainTheme, undefined)
    .render(200)
    .join("\n")
    .trimEnd();
}

describe("Guardrails warm startup", () => {
  const startup = { type: "session_start", reason: "startup" } satisfies SessionStartEvent;
  const input = { type: "input", source: "interactive", text: "first message" };
  const guardedTools = ["read", "write", "edit", "grep", "find", "ls", "bash", "ask_permission"];

  function promptEvent() {
    const toolGuidelines: Record<string, string[]> = {};
    return { type: "before_agent_start", systemPromptOptions: { toolGuidelines } };
  }

  function settlesBeforeNextTick(promise: Promise<unknown>) {
    return Promise.race([promise.then(() => true), setImmediate(false)]);
  }

  it(
    "starts preparing without input and releases session start while protected calls still fail closed",
    withStartupFixture(async ({ api, ctx, emit, prepare, tools }) => {
      assert.equal(await settlesBeforeNextTick(emit(startup)), true);
      assert.equal(prepare.mock.calls.length, 1);

      for (const name of guardedTools) {
        await assert.rejects(
          tools.get(name)!.execute("pending", {}, undefined, undefined, ctx),
          /Guardrails is still initializing/,
          name,
        );
      }
      assert.throws(
        () => getDirectoryWriteAccess(api, "startup-fixture"),
        /Guardrails directory write access is unavailable/,
      );
    }),
  );

  for (const waitEvent of ["input", "before_agent_start"] as const) {
    it(
      `waits at ${waitEvent} for the same preparation and includes permissions on success`,
      withStartupFixture(async ({ api, emit, prepare, preparation, tools }) => {
        await withGuardrail("{}", process.cwd(), async (guardrail) => {
          const sessionStart = emit(startup);
          await setImmediate();
          const firstPrompt = promptEvent();
          const send = emit(waitEvent === "input" ? input : firstPrompt);
          assert.equal(await settlesBeforeNextTick(send), false);
          assert.equal(prepare.mock.calls.length, 1);

          preparation.resolve(guardrail);
          const result = await send;
          if (waitEvent === "input") {
            assert.deepEqual(result, { action: "continue" });
            await emit(firstPrompt);
          }
          await sessionStart;
          const guidelines = tools.get("ask_permission")?.promptGuidelines;
          assert.ok(guidelines?.length);
          assert.deepEqual(
            firstPrompt.systemPromptOptions.toolGuidelines.ask_permission,
            guidelines,
          );
          assert.ok(getDirectoryWriteAccess(api, "startup-fixture"));
        })();
      }),
    );
  }

  it(
    "adds permission guidance when preparation finishes after the prompt snapshot but before the Guardrails handler",
    withStartupFixture(async ({ emit, notifications, preparation, tools }) => {
      await withGuardrail(
        'commands:\n  - "*":\n      - allow: []\n',
        process.cwd(),
        async (guardrail) => {
          const sessionStart = emit(startup);
          await setImmediate();
          const firstPrompt = promptEvent();
          preparation.resolve(guardrail);
          await setImmediate();
          const guidelines = tools.get("ask_permission")?.promptGuidelines;
          assert.ok(guidelines?.length);
          assert.equal(notifications.length, 1);
          assert.equal(notifications[0]?.level, "warning");
          assert.match(notifications[0]!.message, /ignoring invalid command regex patterns/);

          await emit(firstPrompt);
          assert.deepEqual(
            firstPrompt.systemPromptOptions.toolGuidelines.ask_permission,
            guidelines,
          );
          const laterPrompt = promptEvent();
          await emit(laterPrompt);
          assert.deepEqual(laterPrompt.systemPromptOptions.toolGuidelines, {});
          await sessionStart;
        },
      )();
    }),
  );

  it(
    "releases the first send after reporting failure while all protected calls remain rejected",
    withStartupFixture(async ({ api, ctx, emit, notifications, preparation, tools }) => {
      const sessionStart = emit(startup);
      await setImmediate();
      const send = emit(input);
      assert.equal(await settlesBeforeNextTick(send), false);

      const error = new Error("Startup fixture configuration failed");
      preparation.reject(error);
      assert.deepEqual(await send, { action: "continue" });
      await sessionStart;
      const firstPrompt = promptEvent();
      await emit(firstPrompt);
      assert.deepEqual(firstPrompt.systemPromptOptions.toolGuidelines, {});
      assert.deepEqual(notifications, [{ message: error.message, level: "error" }]);
      assert.equal(tools.get("ask_permission")?.exposure, "hidden");
      for (const name of guardedTools) {
        await assert.rejects(
          tools.get(name)!.execute("failed", {}, undefined, undefined, ctx),
          (cause) => cause === error,
          name,
        );
      }
      assert.throws(
        () => getDirectoryWriteAccess(api, "startup-fixture"),
        /Guardrails directory write access is unavailable/,
      );
    }),
  );

  it(
    "aborts a stopped generation and ignores its late preparation result",
    withStartupFixture(async (fixture) => {
      const { api, ctx, emit, notifications, preparation, prepare, runSignal, tools } = fixture;
      await withGuardrail("{}", process.cwd(), async (guardrail) => {
        const permissionTool = tools.get("ask_permission")!;
        const sessionStart = emit(startup);
        await setImmediate();
        const send = emit(input);
        const firstPrompt = promptEvent();
        const beforeAgentStart = emit(firstPrompt);
        const signal = prepare.mock.calls[0]?.[2]?.signal;
        assert.equal(signal?.aborted, false);

        await emit({ type: "session_shutdown" });
        assert.equal(signal?.aborted, true);
        preparation.resolve(guardrail);
        assert.deepEqual(await send, { action: "handled" });
        await beforeAgentStart;
        assert.equal(runSignal.aborted, true);
        await sessionStart;
        assert.equal(tools.get("ask_permission"), permissionTool);
        assert.deepEqual(notifications, []);
        assert.deepEqual(firstPrompt.systemPromptOptions.toolGuidelines, {});
        await assert.rejects(
          permissionTool.execute("stale", {}, undefined, undefined, ctx),
          /guardrails API is no longer active/,
        );
        assert.throws(
          () => getDirectoryWriteAccess(api, "startup-fixture"),
          /Guardrails directory write access is unavailable/,
        );
      })();
    }),
  );

  for (const [mode, startupMode, reason] of [
    ["print", "warm", "startup"],
    ["tui", "cold", "startup"],
    ["tui", "warm", "new"],
    ["tui", "warm", "reload"],
    ["tui", "warm", "resume"],
    ["tui", "warm", "fork"],
  ] as const) {
    it(
      `keeps ${mode} ${startupMode} ${reason} startup blocking`,
      withStartupFixture(
        async ({ emit, prepare, preparation }) => {
          const sessionStart = emit({ ...startup, reason });
          assert.equal(await settlesBeforeNextTick(sessionStart), false);
          assert.equal(prepare.mock.calls.length, 1);
          preparation.reject(new Error("End of blocking startup fixture"));
          await sessionStart;
        },
        mode,
        startupMode,
      ),
    );
  }
});

describe("§1 ツールごとの扱い", () => {
  it("全 built-in fs ツールを置き換える", async () => {
    const toolNames = [...(await captureRegisteredTools()).keys()].sort();
    assert.deepEqual(toolNames, [
      "ask_permission",
      "bash",
      "edit",
      "find",
      "grep",
      "ls",
      ...(process.platform === "win32" ? ["powershell"] : []),
      "read",
      "write",
    ]);
  });

  it("grep は cwd 自体を . で表示する", () => {
    const call = renderToolCall("grep", { pattern: "TODO", path: process.cwd() });
    assert.equal(call, "grep TODO in .");
  });

  it("find は cwd 自体を . で表示する", () => {
    const call = renderToolCall("find", { pattern: "*.ts", path: process.cwd() });
    assert.equal(call, "find *.ts in .");
  });

  it("ls は cwd 自体を . で表示する", () => {
    const call = renderToolCall("ls", { path: process.cwd() });
    assert.equal(call, "ls .");
  });
});

describe("§2 パスのアクセス結果", () => {
  const projectRoot = "/workspace/project";

  it(
    "allow パスは確認なしで通る",
    withGuardrail(
      `
read:
  - {allow: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        await guardrail.authorizePath("read", "/workspace/project/file.txt", {
          cwd: projectRoot,
        });
      },
    ),
  );

  it.skipIf(process.platform === "win32")(
    "ask パスはユーザー承認で通る",
    withGuardrail(
      `
read:
  - {ask: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        const confirmedPaths: string[] = [];
        await guardrail.authorizePath("read", "/workspace/project/file.txt", {
          cwd: projectRoot,
          hasUI: true,
          ui: {
            confirm: async (_title, path) => {
              confirmedPaths.push(path);
              return true;
            },
          },
        });
        assert.deepEqual(confirmedPaths, [
          "/workspace/project/file.txt\nmatched: /workspace/project",
        ]);
      },
    ),
  );

  it(
    "未設定パスは承認後に同じ操作で再確認されない",
    withGuardrail(
      `
read: []
`,
      projectRoot,
      async (guardrail) => {
        let confirmationCount = 0;
        const context = {
          cwd: projectRoot,
          hasUI: true,
          ui: {
            confirm: async () => {
              confirmationCount++;
              return true;
            },
          },
        };
        await guardrail.authorizePath("read", "/workspace/project/file.txt", context);
        await guardrail.authorizePath("read", "/workspace/project/file.txt", context);
        assert.equal(confirmationCount, 1);
      },
    ),
  );

  it(
    "ask パスはユーザー拒否で失敗する",
    withGuardrail(
      `
read:
  - {ask: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizePath("read", "/workspace/project/file.txt", {
            cwd: projectRoot,
            hasUI: true,
            ui: { confirm: async () => false },
          });
        }, /Access denied by user/);
      },
    ),
  );

  it.skipIf(process.platform === "win32")(
    "ask パスで No を選び理由を入力するとエラーメッセージに含まれる",
    withGuardrail(
      `
read:
  - {ask: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizePath("read", "/workspace/project/file.txt", {
            cwd: projectRoot,
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async (_title, options) => options[1],
              input: async () => "なぜこのパスが必要か説明して",
            },
          });
        }, /Access denied by user: \/workspace\/project\/file\.txt\nUser reason: なぜこのパスが必要か説明して$/);
      },
    ),
  );

  it.skipIf(process.platform === "win32")(
    "ask パスで No を選び理由欄を空欄で確定すると理由なしで拒否される",
    withGuardrail(
      `
read:
  - {ask: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizePath("read", "/workspace/project/file.txt", {
            cwd: projectRoot,
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async (_title, options) => options[1],
              input: async () => "",
            },
          });
        }, /Access denied by user: \/workspace\/project\/file\.txt$/);
      },
    ),
  );

  it(
    "ask パスで Yes を選ぶと承認される",
    withGuardrail(
      `
read:
  - {ask: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        const selectionOptions: string[][] = [];
        await guardrail.authorizePath("read", "/workspace/project/file.txt", {
          cwd: projectRoot,
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title, options) => {
              selectionOptions.push(options);
              return options[0];
            },
          },
        });
        assert.deepEqual(selectionOptions, [["Yes, allow", "No, deny (reason next)"]]);
      },
    ),
  );

  it.skipIf(process.platform === "win32")(
    "ask パスの選択をキャンセルしたら理由入力のキャンセル後に理由なしで拒否される",
    withGuardrail(
      `
read:
  - {ask: [/workspace/project]}
`,
      projectRoot,
      async (guardrail) => {
        let inputCalled = false;
        await assert.rejects(async () => {
          await guardrail.authorizePath("read", "/workspace/project/file.txt", {
            cwd: projectRoot,
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async () => undefined,
              input: async () => {
                inputCalled = true;
                return undefined;
              },
            },
          });
        }, /Access denied by user: \/workspace\/project\/file\.txt$/);
        assert.equal(inputCalled, true);
      },
    ),
  );

  it(
    "明示 deny パスは許可要求なしで拒否される",
    withGuardrail(
      `
read:
  - {allow: [/workspace/project]}
  - {deny: [/workspace/project/secret]}
`,
      projectRoot,
      async (guardrail) => {
        let confirmCalled = false;
        await assert.rejects(async () => {
          await guardrail.authorizePath("read", "/workspace/project/secret/key", {
            cwd: projectRoot,
            hasUI: true,
            ui: {
              confirm: async () => {
                confirmCalled = true;
                return true;
              },
            },
          });
        }, /Access denied/);
        assert.equal(confirmCalled, false);
      },
    ),
  );

  it("edit は read.deny パスを read チェックで拒否する", async () => {
    const handlers = new Map();
    const editTool = (await captureRegisteredTools(undefined, handlers)).get("edit");
    const deniedFilePath = join(homedir(), ".pi/agent/auth.json");
    const outcome = await runGuardedCall(
      new Map([["edit", editTool]]),
      handlers,
      "edit",
      { path: deniedFilePath, edits: [] },
      { hasUI: false },
    );
    assert.equal(outcome.blocked, true);
    assert.match(outcome.reason ?? "", /Access denied/);
  });

  it("edit は read 許可後も write チェックで止まる", async () => {
    const handlers = new Map();
    const editTool = (await captureRegisteredTools(undefined, handlers)).get("edit");
    const homeNotePath = join(homedir(), "guardrail-edit-write-gate.txt");
    const outcome = await runGuardedCall(
      new Map([["edit", editTool]]),
      handlers,
      "edit",
      { path: homeNotePath, edits: [] },
      { hasUI: false },
    );
    assert.equal(outcome.blocked, true);
    assert.match(outcome.reason ?? "", /Access requires confirmation/);
  });

  it(
    "read deny の glob パターンはセッション中に作成されたパスも拒否する",
    withTempDirectory(async (directory) => {
      const configPath = join(directory, "config.yaml");
      writeFileSync(configPath, 'read:\n  - {allow: "*"}\n  - {deny: ["**/.env"]}\n');
      const guardrail = new Guardrail(directory, configPath);
      const secret = join(directory, ".env");
      const notes = join(directory, "notes.txt");
      writeFileSync(secret, "hidden");
      writeFileSync(notes, "visible");

      await assert.rejects(
        () => guardrail.authorizePath("read", secret, { cwd: directory }),
        /Access denied/,
      );
      await guardrail.authorizePath("read", notes, { cwd: directory });
    }),
  );

  it(
    "read deny の glob パターンでも後勝ちの allow が優先される",
    withGuardrail(
      `
read:
  - {deny: ["**/.env"]}
  - {allow: [/workspace/project/.env]}
`,
      projectRoot,
      async (guardrail) => {
        await guardrail.authorizePath("read", `${projectRoot}/.env`, {
          cwd: projectRoot,
        });
      },
    ),
  );
});

describe("registered Tools image read", () => {
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL0IAAAAABJRU5ErkJggg==",
    "base64",
  );

  function writeImage(directory: string): string {
    mkdirSync(directory, { recursive: true });
    const imagePath = join(directory, "image.png");
    writeFileSync(imagePath, pngBytes);
    return imagePath;
  }

  it("describes images as attachments in the read tool", async () => {
    const description = (await captureRegisteredTools()).get("read").description;
    assert.match(description, /画像は添付で返す/);
  });

  it(
    "read returns SVG as text for an image-capable model",
    withTempDirectory(async (directory) => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
      const svgPath = join(directory, "icon.svg");
      writeFileSync(svgPath, svg);
      const originalRunTool = WorkerPool.prototype.runTool;
      let didRunRead = false;
      WorkerPool.prototype.runTool = (async (toolName) => {
        didRunRead = toolName === "read";
        return { content: [{ type: "text", text: svg }], details: {} };
      }) as WorkerPool["runTool"];

      try {
        const result = await (
          await captureRegisteredTools()
        )
          .get("read")
          .execute("t", { path: svgPath }, undefined, undefined, {
            hasUI: false,
            model: { provider: "zai", id: "glm-5.3-flash", input: ["text", "image"] },
          });

        assert.equal(didRunRead, true);
        assert.equal(result.content[0]?.type, "text");
        assert.equal(result.content[0]?.text, svg);
        assert.equal(
          result.content.some((part: { type: string }) => part.type === "image"),
          false,
        );
      } finally {
        WorkerPool.prototype.runTool = originalRunTool;
      }
    }),
  );

  it(
    "許可されない画像パスへの read は §2 どおり拒否する",
    withTempDirectory(async () => {
      const handlers = new Map();
      const readTool = (await captureRegisteredTools(undefined, handlers)).get("read");
      const outcome = await runGuardedCall(
        new Map([["read", readTool]]),
        handlers,
        "read",
        { path: join(homedir(), ".pi/agent/auth.json") },
        { hasUI: false },
      );
      assert.equal(outcome.blocked, true);
      assert.match(outcome.reason ?? "", /Access denied/);
    }),
  );

  it(
    "画像入力対応モデルの read も許可されないパスは §2 どおり拒否する",
    withTempDirectory(async () => {
      const handlers = new Map();
      const readTool = (await captureRegisteredTools(undefined, handlers)).get("read");
      const outcome = await runGuardedCall(
        new Map([["read", readTool]]),
        handlers,
        "read",
        { path: join(homedir(), ".pi/agent/auth.json") },
        {
          hasUI: false,
          model: { provider: "zai", id: "glm-5.3-flash", input: ["text", "image"] },
        },
      );
      assert.equal(outcome.blocked, true);
      assert.match(outcome.reason ?? "", /Access denied/);
    }),
  );

  it(
    "画像入力対応モデルの read は許可済み画像を Vision 入力として返す",
    withTempDirectory(async (directory) => {
      const imagePath = writeImage(join(directory, "images"));

      const result = await (
        await captureRegisteredTools()
      )
        .get("read")
        .execute("t", { path: imagePath }, undefined, undefined, {
          hasUI: false,
          model: { provider: "zai", id: "glm-5.3-flash", input: ["text", "image"] },
        });

      assert.equal(result.isError, undefined);
      const imagePart = result.content.find((part: { type: string }) => part.type === "image");
      assert.ok(imagePart);
      assert.equal(imagePart.mimeType, "image/png");
      assert.equal(Buffer.from(imagePart.data, "base64").equals(pngBytes), true);
    }),
  );

  it(
    "画像入力対応モデルの read は offset・limit が指定されても画像をそのまま返す",
    withTempDirectory(async (directory) => {
      const imagePath = writeImage(join(directory, "images"));

      const result = await (
        await captureRegisteredTools()
      )
        .get("read")
        .execute("t", { path: imagePath, offset: 1, limit: 2 }, undefined, undefined, {
          hasUI: false,
          model: { provider: "zai", id: "glm-5.3-flash", input: ["text", "image"] },
        });

      assert.equal(result.isError, undefined);
      const imagePart = result.content.find((part: { type: string }) => part.type === "image");
      assert.ok(imagePart);
      assert.equal(Buffer.from(imagePart.data, "base64").equals(pngBytes), true);
    }),
  );

  for (const model of [{ provider: "zai", id: "text-only", input: ["text"] }, undefined]) {
    it(
      `returns the image from read for a ${model ? "text-only" : "missing"} model`,
      withTempDirectory(async (directory) => {
        const path = writeImage(directory);
        const result = await (
          await captureRegisteredTools()
        )
          .get("read")
          .execute("t", { path }, undefined, undefined, { hasUI: false, model });

        assert.equal(result.isError, undefined);
        assert.deepEqual(result.content, [
          { type: "image", mimeType: "image/png", data: pngBytes.toString("base64") },
        ]);
      }),
    );
  }
});

describe("§2.2 credentials の例外", () => {
  const projectRoot = "/workspace/project";

  it(
    "credentials パスは read の allow 設定でも拒否される",
    withGuardrail(
      `
read:
  - {allow: [/workspace/project]}
credentials:
  - /workspace/project/secret
`,
      projectRoot,
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizePath("read", "/workspace/project/secret/key", {
            cwd: projectRoot,
            hasUI: true,
            ui: approvingUi,
          });
        }, /Access denied for credential path/);
      },
    ),
  );
});

describe("§3.a パス文字列の解決", () => {
  const projectRoot = "/workspace/project";

  it("相対パスは cwd を起点に解決する", () => {
    const section = expandPathSection([{ action: "allow", patterns: ["./sub"] }], projectRoot);
    assert.equal(resolvePathAction(section, "/workspace/project/sub/file.txt"), "allow");
  });

  it("~ はホームディレクトリに解決する", () => {
    const section = expandPathSection([{ action: "allow", patterns: ["~/docs"] }], projectRoot);
    assert.equal(resolvePathAction(section, `${homedir()}/docs/file.txt`), "allow");
  });

  it("絶対パスはそのまま解決する", () => {
    const section = expandPathSection([{ action: "allow", patterns: ["/opt/data"] }], "/cwd");
    assert.equal(resolvePathAction(section, "/opt/data/file.txt"), "allow");
  });

  it(
    "${GIT_MAIN_WORKTREE_PATH} は linked worktree を cwd にしても main worktree への書き込みを許可する",
    withLinkedWorktree(async (mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const configPath = join(workspacePath, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}/.git"}\n');
      const guardrail = new Guardrail(linkedWorktreePath, configPath);
      const mainGitDirectory = join(mainWorktreePath, ".git", "refs", "heads", "topic");

      await guardrail.authorizePath("write", mainGitDirectory, { cwd: linkedWorktreePath });
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH} は linked worktree を cwd にしても main worktree へ展開される",
    withLinkedWorktree((mainWorktreePath, linkedWorktreePath) => {
      const section = expandPathSection(
        [{ action: "allow", patterns: ["${GIT_MAIN_WORKTREE_PATH}"] }],
        linkedWorktreePath,
      );

      assert.deepEqual(
        section.flatMap((entry) => entry.paths),
        [mainWorktreePath],
      );
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH} はパスエントリ内の任意の位置に記述できる",
    withLinkedWorktree((mainWorktreePath) => {
      const section = expandPathSection(
        [{ action: "allow", patterns: ["${GIT_MAIN_WORKTREE_PATH}/.git"] }],
        mainWorktreePath,
      );

      assert.deepEqual(
        section.flatMap((entry) => entry.paths),
        [join(mainWorktreePath, ".git")],
      );
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH} は Git repository 外ではセッション開始cwd へ解決する",
    withTempDirectory((directory) => {
      const section = expandPathSection(
        [{ action: "allow", patterns: ["${GIT_MAIN_WORKTREE_PATH}"] }],
        directory,
      );

      assert.deepEqual(
        section.flatMap((entry) => entry.paths),
        [directory],
      );
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH}-worktrees は main worktree の兄弟へ展開される",
    withLinkedWorktree((_mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const section = expandPathSection(
        [{ action: "allow", patterns: ["${GIT_MAIN_WORKTREE_PATH}-worktrees"] }],
        linkedWorktreePath,
      );

      assert.deepEqual(
        section.flatMap((entry) => entry.paths),
        [join(workspacePath, "main-worktrees")],
      );
    }),
  );

  it(
    "resolves the main worktree once while initializing Guardrails",
    withLinkedWorktree(async (mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const configPath = join(workspacePath, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}/cache"}\n');
      const cwd = spyOn(process, "cwd").mockReturnValue(linkedWorktreePath);
      const gitQueries = spyOn(guardrailConfig, "resolveGitMainWorktreePathAsync");
      const syncGitCalls = spyOn(childProcess, "execFileSync");
      try {
        const tools = await captureRegisteredTools(configPath);
        const cachePath = join(mainWorktreePath, "cache");
        assert.equal(existsSync(cachePath), true);
        assert.ok(
          tools.get("ask_permission").promptGuidelines[0].includes(JSON.stringify(cachePath)),
        );
        assert.equal(gitQueries.mock.calls.length, 1);
        assert.equal(gitQueries.mock.calls[0]?.[0], linkedWorktreePath);
        assert.equal(syncGitCalls.mock.calls.length, 0);
      } finally {
        gitQueries.mockRestore();
        syncGitCalls.mockRestore();
        cwd.mockRestore();
      }
    }),
  );

  it(
    "resolves the Git worktree once per path decision and once per sandbox build outside Git",
    withTempDirectory(async (directory) => {
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        'read:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}"}\nwrite:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}"}\n',
      );
      const path = join(directory, "note.md");
      const gitDiscoveryVariables = [
        "GIT_DIR",
        "GIT_COMMON_DIR",
        "GIT_WORK_TREE",
        "GIT_CEILING_DIRECTORIES",
        "GIT_DISCOVERY_ACROSS_FILESYSTEM",
        "GIT_OBJECT_DIRECTORY",
        "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      ] as const;
      const gitConfigurationVariables = Object.keys(process.env).filter(
        (name) => name.startsWith("GIT_CONFIG_") || name.startsWith("GIT_TEST_"),
      );
      const isolatedGitVariables = [
        ...new Set([...gitDiscoveryVariables, ...gitConfigurationVariables]),
      ];
      const previousGitDiscoveryEnvironment = new Map(
        isolatedGitVariables.map((name) => [name, process.env[name]]),
      );
      for (const name of isolatedGitVariables) delete process.env[name];
      try {
        const guardrail = new Guardrail(directory, configPath);
        const worktreeResolutions = spyOn(guardrailConfig, "resolveGitMainWorktreePath");
        const execCalls = spyOn(childProcess, "execFileSync");
        try {
          const expectedGitCliCalls = process.platform === "win32" ? 1 : 0;
          for (const operation of ["read", "write"] as const) {
            worktreeResolutions.mockClear();
            execCalls.mockClear();
            await guardrail.authorizePath(operation, path, { cwd: directory });
            assert.equal(worktreeResolutions.mock.calls.length, 1, operation);
            assert.equal(execCalls.mock.calls.length, expectedGitCliCalls, operation);
          }
          for (const mode of ["fs", "bash"] as const) {
            worktreeResolutions.mockClear();
            execCalls.mockClear();
            guardrail.buildArgs(mode, directory, mode === "fs");
            assert.equal(worktreeResolutions.mock.calls.length, 1, mode);
            assert.equal(execCalls.mock.calls.length, expectedGitCliCalls, mode);
          }
        } finally {
          worktreeResolutions.mockRestore();
          execCalls.mockRestore();
        }
      } finally {
        for (const [name, value] of previousGitDiscoveryEnvironment) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }
    }),
  );

  it(
    "recomputes credential denial and writable mounts after a repository is initialized",
    withTempDirectory(async (directory) => {
      const cwd = join(directory, "subdir");
      const previousWriteRoot = join(cwd, "writable");
      const newWriteRoot = join(directory, "writable");
      const credentialPath = join(directory, "protected.txt");
      mkdirSync(previousWriteRoot, { recursive: true });
      mkdirSync(newWriteRoot);
      writeFileSync(credentialPath, "protected");
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        'read:\n  - {allow: "*"}\nwrite:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}/writable"}\ncredentials:\n  - "${GIT_MAIN_WORKTREE_PATH}/protected.txt"\n',
      );
      const guardrail = new Guardrail(cwd, configPath);
      await guardrail.authorizePath("read", credentialPath, { cwd });
      const previousBashArgs = guardrail.buildArgs("bash");
      assert.ok(
        previousBashArgs.some(
          (arg, index) => arg === "--bind-try" && previousBashArgs[index + 1] === previousWriteRoot,
        ),
      );

      runGit(directory, ["init"]);

      await assert.rejects(
        () => guardrail.authorizePath("read", credentialPath, { cwd }),
        /Access denied for credential path/,
      );
      const bashArgs = guardrail.buildArgs("bash");
      assert.ok(
        bashArgs.some((arg, index) => arg === "--bind-try" && bashArgs[index + 1] === newWriteRoot),
      );
      assert.ok(!bashArgs.includes(previousWriteRoot));

      const readOnlyArgs = guardrail.buildArgs("fs", cwd, true);
      assert.ok(
        readOnlyArgs.some(
          (arg, index) => arg === "--ro-bind-try" && readOnlyArgs[index + 1] === newWriteRoot,
        ),
      );
      assert.ok(!readOnlyArgs.includes("--bind-try"));
    }),
  );

  it.skipIf(process.platform === "win32")(
    "resolves ${PROJECT_NAME} as plain text through the generic brace rules",
    () => {
      const section = expandPathSection(
        [{ action: "allow", patterns: ["/work/${PROJECT_NAME}/drafts"] }],
        "/cwd",
      );

      assert.deepEqual(
        section.flatMap((entry) => entry.paths),
        ["/work/$PROJECT_NAME/drafts"],
      );
    },
  );

  it(
    "shipped config allows worktrees and research by repository name",
    withLinkedWorktree((mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const config = parseGuardrailConfig(
        readFileSync(
          sourcePathFromSymlink(
            new URL("../../../config.exact/guardrails.yaml.symlink", import.meta.url),
          ),
          "utf8",
        ),
      );
      const name = basename(mainWorktreePath);
      const otherMain = join(workspacePath, "other", name);
      runGit(workspacePath, ["init", otherMain]);
      const worktreesRoot = join(homedir(), ".agents", "worktrees");
      const worktreeParent = join(worktreesRoot, name);
      const researchRoot = join(homedir(), ".agents", "research");
      const legacyWorkPath = join(homedir(), ".agents", "work", name);
      for (const cwd of [mainWorktreePath, linkedWorktreePath, otherMain]) {
        const writeSection = expandPathSection(config.write, cwd);
        assert.equal(resolvePathAction(writeSection, join(worktreeParent, "topic")), "allow");
        assert.equal(
          resolvePathAction(writeSection, join(researchRoot, name, "report.md")),
          "allow",
        );
        assert.notEqual(
          resolvePathAction(writeSection, join(researchRoot, `${name}-other`)),
          "allow",
        );
        assert.notEqual(resolvePathAction(writeSection, researchRoot), "allow");
        assert.notEqual(resolvePathAction(writeSection, legacyWorkPath), "allow");
        assert.notEqual(
          resolvePathAction(writeSection, join(worktreesRoot, `${name}-other`)),
          "allow",
        );
        assert.notEqual(resolvePathAction(writeSection, worktreesRoot), "allow");
      }
    }),
  );

  realBwrapTest(
    "creates a linked worktree through Bash in the repository name directory",
    withLinkedWorktree(async (mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const worktreeRoot = join(workspacePath, "worktrees");
      const worktreeParent = join(worktreeRoot, basename(mainWorktreePath));
      const configPath = join(workspacePath, "config.yaml");
      writeFileSync(
        configPath,
        JSON.stringify({
          read: [{ allow: "*" }],
          write: [
            { allow: ["${GIT_MAIN_WORKTREE_PATH}", join(worktreeRoot, "${REPOSITORY_NAME}")] },
          ],
          commands: [{ git: [{ allow: [] }] }],
        }),
      );
      const guardrail = new Guardrail(linkedWorktreePath, configPath);
      const pool = new WorkerPool(linkedWorktreePath, (mode, commandCwd) =>
        guardrail.buildArgs(mode, commandCwd),
      );
      const path = join(worktreeParent, "topic");
      const command = `git -C ${JSON.stringify(mainWorktreePath)} worktree add --detach ${JSON.stringify(path)} HEAD`;
      assert.equal(await guardrail.authorizeCommand(command, { cwd: linkedWorktreePath }), false);
      let result: Awaited<ReturnType<WorkerPool["runTool"]>>;
      try {
        result = await pool.runTool(
          "bash",
          { command },
          {
            mode: "bash",
            executor: { entrypoint: WORKER_ENTRYPOINT },
          },
        );
      } finally {
        pool.shutdown();
      }
      const output = result.structuredContent as { exit_code: number; output: string };
      assert.equal(output.exit_code, 0, output.output);
      assert.equal(existsSync(join(path, ".git")), true);
      assert.equal(guardrail.getDynamicPaths().size, 0);
    }),
  );

  it("allows writes to the Lazyweb token directory", () => {
    const config = parseGuardrailConfig(
      readFileSync(
        sourcePathFromSymlink(
          new URL("../../../config.exact/guardrails.yaml.symlink", import.meta.url),
        ),
        "utf8",
      ),
    );
    const writeSection = expandPathSection(config.write, process.cwd());

    assert.equal(
      resolvePathAction(writeSection, join(homedir(), ".lazyweb", "lazyweb_mcp_token")),
      "allow",
    );
  });

  it("出荷configは/mnt配下の書き込みと列挙したWindowsツールの変更操作をaskにする", () => {
    const config = parseGuardrailConfig(
      readFileSync(
        sourcePathFromSymlink(
          new URL("../../../config.exact/guardrails.yaml.symlink", import.meta.url),
        ),
        "utf8",
      ),
    );
    const readSection = expandPathSection(config.read, process.cwd(), true);
    const writeSection = expandPathSection(config.write, process.cwd());
    const commandEntries = compileCommandRuleEntries(config.commands).entries;

    assert.equal(resolvePathAction(readSection, "/mnt/c/Users/me/file.txt"), "allow");
    assert.equal(resolvePathAction(writeSection, "/mnt/c/Users/me/file.txt"), "ask");
    for (const [command, expected] of [
      ["/mnt/c/Windows/System32/reg.exe add HKCU\\Example /v Value /d Data", "ask"],
      ["/mnt/c/Windows/System32/reg.exe query HKCU\\Example", "allow"],
      ["/mnt/c/Windows/System32/CMD.EXE /c echo ok", "allow"],
      ["PowerShell.EXE -NoProfile -Command Get-Date", "allow"],
      ["printf '%s\\n' ok", "allow"],
    ] as const)
      assert.equal(resolveCommandAction(commandEntries, command), expected, command);
  });

  it("展開後は config ディレクトリの guardrails.yaml を既定設定にする", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "guardrail-default-config-"));
    try {
      const configPath = join(agentDir, "config", "guardrails.yaml");
      mkdirSync(join(agentDir, "config"));
      writeFileSync(configPath, "");
      assert.equal(defaultGuardrailConfigPath(agentDir), configPath);
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("既定Guardrailは集約された設定を読み込み自身の設定書き込みを拒否する", async () => {
    const guardrail = new Guardrail(process.cwd());
    const context = { cwd: process.cwd() };
    const workDirectory =
      process.platform === "win32"
        ? join(homedir(), "AppData", "Local", "Temp", "pi-work")
        : tmpdir();

    await assert.doesNotReject(() =>
      guardrail.authorizePath("write", join(workDirectory, "guardrail-config-probe"), context),
    );
    const configPath = join(homedir(), ".pi/agent/config/guardrails.yaml");
    const isWindowsLink =
      process.platform === "win32" &&
      fs.lstatSync(configPath, { throwIfNoEntry: false })?.isSymbolicLink();
    if (isWindowsLink) {
      await assert.rejects(() => guardrail.authorizePath("write", configPath, context), {
        message: `Cannot verify Windows path: ${configPath}`,
      });
    }
    const policyPath = isWindowsLink ? fs.realpathSync.native(configPath) : configPath;
    await assert.rejects(
      () => guardrail.authorizePath("write", policyPath, context),
      /Access denied|Access requires confirmation/,
    );
  });

  it(
    "${GIT_MAIN_WORKTREE_PATH} は Git repository 外で開始cwd へ解決して書き込みを許可し bind する",
    withTempDirectory(async (directory) => {
      const configPath = join(directory, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}"}\n');
      const guardrail = new Guardrail(directory, configPath);

      await guardrail.authorizePath("write", join(directory, "note.md"), { cwd: directory });
      const args = guardrail.buildArgs("fs");
      const bindTryIndex = args.indexOf("--bind-try");
      assert.notEqual(bindTryIndex, -1);
      assert.equal(args[bindTryIndex + 1], directory);
    }),
  );

  it(
    "${REPOSITORY_NAME} を含むパスは current repository の worktrees を作成して bind する",
    withLinkedWorktree((mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const configPath = join(workspacePath, "config.yaml");
      const currentWorktreesDirectory = join(
        workspacePath,
        "worktrees",
        basename(mainWorktreePath),
      );
      const otherWorktreesDirectory = join(workspacePath, "worktrees", "other");
      mkdirSync(otherWorktreesDirectory, { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({
          write: [{ allow: join(workspacePath, "worktrees", "${REPOSITORY_NAME}") }],
        }),
      );
      const guardrail = new Guardrail(linkedWorktreePath, configPath);

      assert.equal(existsSync(currentWorktreesDirectory), true);
      assert.equal(guardrail.buildArgs("fs").includes(currentWorktreesDirectory), true);
      assert.equal(guardrail.buildArgs("fs").includes(otherWorktreesDirectory), false);
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH}-worktrees は他リポジトリの worktree 置き場を許可しない",
    withLinkedWorktree(async (mainWorktreePath, _linkedWorktreePath, workspacePath) => {
      const otherRepoPath = join(workspacePath, "other");
      runGit(workspacePath, ["init", otherRepoPath]);
      try {
        const section = expandPathSection(
          [{ action: "allow", patterns: ["${GIT_MAIN_WORKTREE_PATH}-worktrees"] }],
          mainWorktreePath,
        );

        assert.deepEqual(
          section.flatMap((entry) => entry.paths),
          [join(workspacePath, "main-worktrees")],
        );
      } finally {
        rmSync(otherRepoPath, { recursive: true, force: true });
      }
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH}-worktrees を含むエントリは起動時に作成する",
    withLinkedWorktree((mainWorktreePath, _linkedWorktreePath, workspacePath) => {
      const configPath = join(workspacePath, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}-worktrees"}\n');
      new Guardrail(mainWorktreePath, configPath);

      assert.equal(existsSync(join(workspacePath, "main-worktrees")), true);
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH}-worktrees を含むエントリは Git repository 外でも作成する",
    withTempDirectory((directory) => {
      const configPath = join(directory, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}-worktrees"}\n');
      new Guardrail(directory, configPath);

      assert.equal(existsSync(`${directory}-worktrees`), true);
    }),
  );

  it(
    "${GIT_MAIN_WORKTREE_PATH}-worktrees は worktree の作成先への書き込みを許可し bind に含める",
    withLinkedWorktree(async (mainWorktreePath, _linkedWorktreePath, workspacePath) => {
      const configPath = join(workspacePath, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GIT_MAIN_WORKTREE_PATH}-worktrees"}\n');
      const guardrail = new Guardrail(mainWorktreePath, configPath);
      const worktreesDirectory = join(workspacePath, "main-worktrees");

      await guardrail.authorizePath("write", join(worktreesDirectory, "topic"), {
        cwd: mainWorktreePath,
      });
      assert.equal(guardrail.buildArgs("fs").includes(worktreesDirectory), true);
    }),
  );

  it(
    "${XDG_RUNTIME_DIR} は $XDG_RUNTIME_DIR へ展開される",
    withTempDirectory((directory) => {
      const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
      process.env.XDG_RUNTIME_DIR = directory;
      try {
        const config = parseGuardrailConfig('write: [{allow: "${XDG_RUNTIME_DIR}"}]');
        const section = expandPathSection(config.write, "/cwd");

        assert.deepEqual(
          section.flatMap((entry) => entry.paths),
          [directory],
        );
      } finally {
        if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
      }
    }),
  );

  it.each([undefined, ""])(
    "skips XDG_RUNTIME_DIR path entries when its value is %p",
    (runtimeDir) => {
      const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
      if (runtimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = runtimeDir;
      try {
        const cwd = process.cwd();
        const config = parseGuardrailConfig(
          'write: [{allow: ["${XDG_RUNTIME_DIR}", "${XDG_RUNTIME_DIR}/app", "./cache"]}]',
        );
        const section = expandPathSection(config.write, cwd);

        assert.deepEqual(
          section.flatMap((entry) => entry.paths),
          [join(cwd, "cache")],
        );
      } finally {
        if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
      }
    },
  );

  it(
    "${XDG_RUNTIME_DIR} は書き込みを許可し bind に含める",
    withTempDirectory(async (directory) => {
      const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
      process.env.XDG_RUNTIME_DIR = directory;
      try {
        const configPath = join(directory, "config.yaml");
        writeFileSync(configPath, 'write:\n  - {allow: "${XDG_RUNTIME_DIR}"}\n');
        const guardrail = new Guardrail(directory, configPath);

        await guardrail.authorizePath("write", join(directory, "app.sock"), { cwd: directory });
        assert.equal(guardrail.buildArgs("fs").includes(directory), true);
      } finally {
        if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
      }
    }),
  );

  it.skipIf(process.platform === "win32")(
    "creates and binds missing write directories resolved from XDG_RUNTIME_DIR",
    withTempDirectory((directory) => {
      const runtimeDir = join(directory, "runtime");
      const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
      process.env.XDG_RUNTIME_DIR = `${runtimeDir}/`;
      try {
        const configPath = join(directory, "config.yaml");
        writeFileSync(
          configPath,
          'write:\n  - {allow: ["${XDG_RUNTIME_DIR}", "${XDG_RUNTIME_DIR}/app", "./snapshots/${XDG_RUNTIME_DIR}"]}\n',
        );
        const args = new Guardrail(directory, configPath).buildArgs("fs");

        const expectedPaths = [
          runtimeDir,
          join(runtimeDir, "app"),
          join(directory, "snapshots", runtimeDir),
        ];
        for (const path of expectedPaths) {
          assert.equal(existsSync(path), true, path);
          assert.ok(
            args.some(
              (arg, index) =>
                arg === "--bind-try" && args[index + 1] === path && args[index + 2] === path,
            ),
            path,
          );
        }
      } finally {
        if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
        else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
      }
    }),
  );
});

it(
  "warns on a startup directory creation failure and prepares later write paths",
  withTempDirectory((directory) => {
    const configPath = join(directory, "config.yaml");
    const blockedParent = join(directory, "file");
    const failedPath = join(blockedParent, "child");
    const cachePath = join(directory, "cache");
    writeFileSync(configPath, 'write:\n  - {allow: ["./file/child", "./cache"]}\n');
    const createDirectory = fs.mkdirSync;
    const create = spyOn(fs, "mkdirSync").mockImplementation((...args) => {
      if (args[0] === failedPath) writeFileSync(blockedParent, "unchanged");
      return Reflect.apply(createDirectory, fs, args);
    });

    const warning = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const args = new Guardrail(directory, configPath).buildArgs("fs");

      assert.equal(warning.mock.calls.length, 1);
      const [warningText, errorText] = warning.mock.calls[0] ?? [];
      assert.equal(String(warningText).includes(JSON.stringify(failedPath)), true);
      assert.match(String(errorText), /mkdir/);
      assert.equal(existsSync(failedPath), false);
      assert.equal(args.includes(failedPath), false);
      assert.equal(readFileSync(blockedParent, "utf8"), "unchanged");
      assert.equal(existsSync(cachePath), true);
      assert.equal(args.includes(cachePath), true);
    } finally {
      create.mockRestore();
      warning.mockRestore();
    }
  }),
);

describe("write.allow environment variables", () => {
  const variableName = "GUARDRAILS_TEST_WRITE_DIRECTORY";
  let previousDirectory: string | undefined;

  beforeEach(() => {
    previousDirectory = process.env[variableName];
    delete process.env[variableName];
  });

  afterEach(() => {
    if (previousDirectory === undefined) delete process.env[variableName];
    else process.env[variableName] = previousDirectory;
  });

  it.each([undefined, ""])(
    "skips a path with an environment value of %p without skipping its neighbors",
    (directoryValue) =>
      withTempDirectory((directory) => {
        if (directoryValue !== undefined) process.env[variableName] = directoryValue;
        const configPath = join(directory, "config.yaml");
        writeFileSync(
          configPath,
          'write:\n  - {allow: ["./nested/${GUARDRAILS_TEST_WRITE_DIRECTORY}/app", "./fixed"]}\n',
        );

        const guardrail = new Guardrail(directory, configPath);
        assert.deepEqual(guardrail.startupWritePaths.allow, [join(directory, "fixed")]);
        assert.deepEqual(readdirSync(directory).sort(), ["config.yaml", "fixed"]);
      })(),
  );

  it(
    "creates, authorizes and binds the path named by a nonempty environment variable",
    withTempDirectory(async (directory) => {
      process.env[variableName] = join(directory, "cache");
      const configPath = join(directory, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GUARDRAILS_TEST_WRITE_DIRECTORY}/app"}\n');
      const allowedDirectory = join(directory, "cache", "app");
      const guardrail = new Guardrail(directory, configPath);

      assert.deepEqual(guardrail.startupWritePaths.allow, [allowedDirectory]);
      assert.equal(existsSync(allowedDirectory), true);
      await guardrail.authorizePath("write", join(allowedDirectory, "file"), { cwd: directory });
      assert.equal(guardrail.buildArgs("fs").includes(allowedDirectory), true);
    }),
  );

  it(
    "uses the startup environment value for later write decisions and binds",
    withTempDirectory(async (directory) => {
      const originalDirectory = join(directory, "original");
      const laterDirectory = join(directory, "later");
      process.env[variableName] = originalDirectory;
      const configPath = join(directory, "config.yaml");
      writeFileSync(configPath, 'write:\n  - {allow: "${GUARDRAILS_TEST_WRITE_DIRECTORY}"}\n');
      const guardrail = new Guardrail(directory, configPath);
      process.env[variableName] = laterDirectory;

      assert.deepEqual(guardrail.startupWritePaths.allow, [originalDirectory]);
      await guardrail.authorizePath("write", join(originalDirectory, "file"), { cwd: directory });
      assert.equal(guardrail.buildArgs("fs").includes(originalDirectory), true);
    }),
  );

  it(
    "keeps environment values literal inside configured brace choices",
    withTempDirectory((directory) => {
      process.env[variableName] = "chosen,${GUARDRAILS_TEST_WRITE_DIRECTORY}";
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        'write:\n  - {allow: "./{${GUARDRAILS_TEST_WRITE_DIRECTORY},fixed}"}\n',
      );
      const guardrail = new Guardrail(directory, configPath);

      assert.deepEqual(guardrail.startupWritePaths.allow, [
        join(directory, "chosen,${GUARDRAILS_TEST_WRITE_DIRECTORY}"),
        join(directory, "fixed"),
      ]);
    }),
  );

  it(
    "keeps environment values literal after a backslash inside a character class",
    withTempDirectory((directory) => {
      process.env[variableName] = "d";
      const literalMatch = join(directory, "d");
      mkdirSync(literalMatch);
      mkdirSync(join(directory, "1"));
      const config = parseGuardrailConfig(
        JSON.stringify({ write: [{ allow: "./[\\${GUARDRAILS_TEST_WRITE_DIRECTORY}]" }] }),
      );
      const section = writePaths(config, directory, new Map());

      assert.deepEqual(section[0]?.paths, [literalMatch]);
    }),
  );

  it(
    "does not form a variable reference from a value and neighboring config text",
    withTempDirectory((directory) => {
      process.env[variableName] = "$";
      const config = parseGuardrailConfig(
        'write:\n  - {allow: "./${GUARDRAILS_TEST_WRITE_DIRECTORY}{REPOSITORY_NAME}"}\n',
      );
      const section = writePaths(config, directory, new Map());

      assert.deepEqual(section[0]?.paths, [join(directory, "$REPOSITORY_NAME")]);
    }),
  );

  it.skipIf(process.platform === "win32")(
    "treats the home directory as literal when a value refers to it",
    withTempDirectory((directory) => {
      const literalHome = join(directory, "home[12]");
      mkdirSync(literalHome);
      mkdirSync(join(directory, "home1"));
      const configUrl = new URL("./config.ts", import.meta.url).href;
      const configYaml = 'write:\n  - {allow: "${GUARDRAILS_TEST_WRITE_DIRECTORY}"}\n';
      const script = `
        import { expandPathSection, parseGuardrailConfig } from ${JSON.stringify(configUrl)};
        const config = parseGuardrailConfig(${JSON.stringify(configYaml)});
        console.log(JSON.stringify(expandPathSection(config.write, process.cwd())[0].paths));
      `;
      const output = execFileSync(process.execPath, ["-e", script], {
        cwd: directory,
        env: { ...process.env, HOME: literalHome, [variableName]: "~" },
        encoding: "utf8",
      });

      assert.deepEqual(JSON.parse(output), [literalHome]);
    }),
  );

  it(
    "does not turn glob characters in a value into a broader write permission",
    withTempDirectory((directory) => {
      process.env[variableName] = "/**";
      const config = parseGuardrailConfig(
        'write:\n  - {allow: "${GUARDRAILS_TEST_WRITE_DIRECTORY}"}\n',
      );
      const section = writePaths(config, directory, new Map());

      assert.deepEqual(section[0]?.paths, [resolve("/**")]);
      assert.equal(resolvePathAction(section, join(directory, "unrelated")), "deny");
    }),
  );

  it(
    "expands local environment variables in restrictive rules",
    withTempDirectory(async (directory) => {
      process.env[variableName] = "ordinary";
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        'write:\n  - {allow: "./ordinary"}\n  - {deny: "./${GUARDRAILS_TEST_WRITE_DIRECTORY}"}\ncredentials: ["./${GUARDRAILS_TEST_WRITE_DIRECTORY}/credential"]\n',
      );
      const guardrail = new Guardrail(directory, configPath);

      await assert.rejects(
        guardrail.authorizePath("write", join(directory, "ordinary", "file"), { cwd: directory }),
        /Access denied:/,
      );
      await assert.rejects(
        guardrail.authorizePath("write", join(directory, "ordinary", "credential"), {
          cwd: directory,
        }),
        /Access denied for credential path:/,
      );
    }),
  );
});

describe("REPOSITORY_NAME work folder", () => {
  it(
    "resolves a non-Git repository name from the normalized session cwd",
    withTempDirectory((directory) => {
      const cwd = join(directory, "notes");
      mkdirSync(cwd);
      const workPattern = join(directory, "work", "${REPOSITORY_NAME}", "drafts");
      const section = expandPathSection(
        [{ action: "allow", patterns: [workPattern] }],
        join(cwd, "."),
      );
      assert.deepEqual(section[0]?.paths, [join(directory, "work", "notes", "drafts")]);
    }),
  );

  it(
    "creates and authorizes both non-Git work folders",
    withTempDirectory(async (directory) => {
      const cwd = join(directory, "notes");
      mkdirSync(cwd);
      const configPath = join(directory, "config.yaml");
      const workPath = join(directory, "work", "notes");
      const worktreesPath = join(directory, "worktrees", "notes");
      writeFileSync(
        configPath,
        JSON.stringify({
          write: [
            {
              allow: [
                join(directory, "work", "${REPOSITORY_NAME}"),
                join(directory, "worktrees", "${REPOSITORY_NAME}"),
              ],
            },
          ],
        }),
      );
      const guardrail = new Guardrail(cwd, configPath);
      assert.equal(existsSync(workPath), true);
      assert.equal(existsSync(worktreesPath), true);
      await guardrail.authorizePath("write", join(workPath, "note.md"), { cwd });
      await guardrail.authorizePath("write", join(worktreesPath, "note.md"), { cwd });
      await assert.rejects(
        () =>
          guardrail.authorizePath("write", join(directory, "work", "other", "note.md"), { cwd }),
        /Access requires confirmation/,
      );
      for (const path of [workPath, worktreesPath]) {
        for (const mode of ["fs", "bash"] as const) {
          const args = guardrail.buildArgs(mode);
          const mountIndex = args.indexOf(path);
          assert.equal(args[mountIndex - 1], "--bind-try");
          assert.equal(args[mountIndex + 1], path);
        }
      }
    }),
  );

  it(
    "uses one main-named work folder from both main and linked worktrees",
    withLinkedWorktree(async (mainWorktreePath, linkedWorktreePath, workspacePath) => {
      const configPath = join(workspacePath, "config.yaml");
      const workPath = join(workspacePath, "work", basename(mainWorktreePath));
      const linkedWorkPath = join(workspacePath, "work", basename(linkedWorktreePath));
      const worktreesPath = join(workspacePath, "worktrees", basename(mainWorktreePath));
      const linkedWorktreesPath = join(workspacePath, "worktrees", basename(linkedWorktreePath));
      writeFileSync(
        configPath,
        JSON.stringify({
          write: [
            {
              allow: [
                ".",
                "${GIT_MAIN_WORKTREE_PATH}",
                join(workspacePath, "work", "${REPOSITORY_NAME}"),
                join(workspacePath, "worktrees", "${REPOSITORY_NAME}"),
              ],
            },
          ],
        }),
      );
      for (const cwd of [mainWorktreePath, linkedWorktreePath]) {
        const guardrail = new Guardrail(cwd, configPath);
        assert.equal(existsSync(workPath), true);
        assert.equal(existsSync(worktreesPath), true);
        assert.equal(existsSync(linkedWorkPath), false);
        assert.equal(existsSync(linkedWorktreesPath), false);
        await guardrail.authorizePath("write", join(workPath, "note.md"), { cwd });
        await guardrail.authorizePath("write", join(worktreesPath, "note.md"), { cwd });
        for (const otherPath of [linkedWorkPath, linkedWorktreesPath]) {
          await assert.rejects(
            () => guardrail.authorizePath("write", join(otherPath, "note.md"), { cwd }),
            /Access requires confirmation/,
          );
        }
        const args = guardrail.buildArgs("bash");
        assert.equal(args.includes(workPath), true);
        assert.equal(args.includes(linkedWorkPath), false);
        assert.equal(args.includes(worktreesPath), true);
        assert.equal(args.includes(linkedWorktreesPath), false);
        assert.equal(args.includes(mainWorktreePath), true);
        assert.equal(args.includes(cwd), true);
      }
    }),
  );

  it(
    "keeps last-match-wins for repository work paths",
    withTempDirectory((directory) => {
      const workPath = join(directory, "work", basename(directory));
      const pattern = join(directory, "work", "${REPOSITORY_NAME}");
      const section = expandPathSection(
        [
          { action: "allow", patterns: [pattern] },
          { action: "ask", patterns: [join(pattern, "ask")] },
          { action: "deny", patterns: [join(pattern, "denied")] },
          { action: "allow", patterns: [join(pattern, "denied", "allowed")] },
        ],
        directory,
      );
      assert.equal(resolvePathAction(section, join(workPath, "note.md")), "allow");
      assert.equal(resolvePathAction(section, join(workPath, "ask", "note.md")), "ask");
      assert.equal(resolvePathAction(section, join(workPath, "denied", "note.md")), "deny");
      assert.equal(
        resolvePathAction(section, join(workPath, "denied", "allowed", "note.md")),
        "allow",
      );
    }),
  );

  it(
    "expands repository names for read rules and keeps credential paths denied",
    withTempDirectory(async (directory) => {
      const pattern = join(directory, "work", "${REPOSITORY_NAME}");
      const workPath = join(directory, "work", basename(directory));
      const credentialPath = join(workPath, "credential");
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        JSON.stringify({
          read: [{ allow: [pattern] }],
          write: [{ allow: [pattern] }],
          credentials: [join(pattern, "credential")],
        }),
      );
      const guardrail = new Guardrail(directory, configPath);
      writeFileSync(credentialPath, "secret");
      await guardrail.authorizePath("read", join(workPath, "note.md"), { cwd: directory });
      for (const operation of ["read", "write"] as const)
        await assert.rejects(
          () => guardrail.authorizePath(operation, credentialPath, { cwd: directory }),
          /Access denied for credential path/,
        );
    }),
  );
  const literalNames = [
    "*",
    "notes[1]",
    "{alpha,beta}",
    "draft?",
    "${XDG_RUNTIME_DIR}",
    "${REPOSITORY_NAME}",
    "${PROJECT_NAME}",
    "${GIT_MAIN_WORKTREE_PATH}",
    "$&",
    "a\\b",
  ];

  const posixOnlyName = /[*?\\\n]/;
  for (const name of literalNames) {
    const skipOnWindows = process.platform === "win32" && posixOnlyName.test(name);
    it.skipIf(skipOnWindows)(
      `creates and binds only the literal work folder for ${name}`,
      withTempDirectory(async (directory) => {
        const cwd = join(directory, name);
        mkdirSync(cwd);
        const workRoot = join(directory, "work");
        const workPath = join(workRoot, name);
        const otherPaths = ["other", "alpha", "beta", "notes1"].map((other) =>
          join(workRoot, other),
        );
        for (const otherPath of otherPaths) mkdirSync(otherPath, { recursive: true });
        const configPath = join(directory, "config.yaml");
        writeFileSync(
          configPath,
          JSON.stringify({
            write: [{ allow: [join(workRoot, "${REPOSITORY_NAME}")] }],
          }),
        );
        const guardrail = new Guardrail(cwd, configPath);
        assert.equal(existsSync(workPath), true);
        assert.deepEqual(
          readdirSync(workRoot).filter(
            (entry) => !otherPaths.some((other) => other === join(workRoot, entry)),
          ),
          [name],
        );
        assert.deepEqual(guardrail.startupWritePaths.allow, [workPath]);
        await guardrail.authorizePath("write", join(workPath, "note.md"), { cwd });
        for (const otherPath of otherPaths) {
          await assert.rejects(
            () => guardrail.authorizePath("write", join(otherPath, "note.md"), { cwd }),
            /Access requires confirmation/,
          );
          for (const mode of ["fs", "bash"] as const) {
            const args = guardrail.buildArgs(mode);
            assert.equal(args.includes(otherPath), false);
          }
        }
        for (const mode of ["fs", "bash"] as const) {
          const args = guardrail.buildArgs(mode);
          const mountIndex = args.indexOf(workPath);
          assert.equal(args[mountIndex - 1], "--bind-try");
          assert.equal(args[mountIndex + 1], workPath);
          assert.equal(
            args.some((arg) => arg.includes("\0")),
            false,
          );
        }
      }),
    );

    it.skipIf(skipOnWindows)(
      `keeps read deny and credentials inside the literal project ${name}`,
      withTempDirectory(async (directory) => {
        const cwd = join(directory, name);
        mkdirSync(cwd);
        const pattern = join(directory, "work", "${REPOSITORY_NAME}");
        const workPath = join(directory, "work", name);
        mkdirSync(workPath, { recursive: true });
        const hiddenPath = join(workPath, "secret.txt");
        const credentialPath = join(workPath, "credential");
        writeFileSync(hiddenPath, "hidden");
        writeFileSync(credentialPath, "credential");
        const configPath = join(directory, "config.yaml");
        writeFileSync(
          configPath,
          JSON.stringify({
            read: [{ allow: "*" }, { deny: [join(pattern, "secret.*")] }],
            write: [{ allow: [pattern] }],
            credentials: [join(pattern, "credential")],
          }),
        );
        const guardrail = new Guardrail(cwd, configPath);
        await assert.rejects(
          () => guardrail.authorizePath("read", hiddenPath, { cwd }),
          /Access denied/,
        );
        for (const operation of ["read", "write"] as const) {
          await assert.rejects(
            () => guardrail.authorizePath(operation, credentialPath, { cwd }),
            /Access denied for credential path/,
          );
        }
        const laterSecret = join(workPath, "secret.later");
        writeFileSync(laterSecret, "hidden later");
        await assert.rejects(
          () => guardrail.authorizePath("read", laterSecret, { cwd }),
          /Access denied/,
        );
        assert.equal(guardrail.buildArgs("fs").includes(hiddenPath), true);
        assert.equal(guardrail.buildArgs("bash").includes(credentialPath), true);
      }),
    );
  }

  const classCases = [
    { name: "a", pattern: "[${REPOSITORY_NAME}]", matches: ["a"], misses: ["[a]", "b"] },
    { name: "*", pattern: "[${REPOSITORY_NAME}]", matches: ["*"], misses: ["[*]", "b"] },
    { name: "]", pattern: "[${REPOSITORY_NAME}]", matches: ["]"], misses: ["[]]", "b"] },
    { name: "[", pattern: "[${REPOSITORY_NAME}]", matches: ["["], misses: ["[[]", "b"] },
    { name: "^", pattern: "[${REPOSITORY_NAME}]", matches: ["^"], misses: ["a", "[^]"] },
    { name: "-", pattern: "[${REPOSITORY_NAME}]", matches: ["-"], misses: ["b", "[-]"] },
    { name: "\\", pattern: "[${REPOSITORY_NAME}]", matches: ["\\"], misses: ["b", "[\\]"] },
    {
      name: "a-z",
      pattern: "[${REPOSITORY_NAME}]",
      matches: ["a", "-", "z"],
      misses: ["b", "a-z"],
    },
    {
      name: "a]^\\-",
      pattern: "[${REPOSITORY_NAME}]",
      matches: ["a", "]", "^", "\\", "-"],
      misses: ["b", "a]^\\-"],
    },
    { name: "ab", pattern: "[${REPOSITORY_NAME}]", matches: ["a", "b"], misses: ["ab", "c"] },
    { name: "a", pattern: "[^${REPOSITORY_NAME}]", matches: ["b", "^"], misses: ["a", "[a]"] },
    { name: "a", pattern: "[!${REPOSITORY_NAME}]", matches: ["a", "!"], misses: ["b", "[!a]"] },
    { name: "c", pattern: "[a-${REPOSITORY_NAME}]", matches: ["a", "b", "c"], misses: ["d", "-"] },
    { name: "a", pattern: "[${REPOSITORY_NAME}-c]", matches: ["a", "b", "c"], misses: ["d", "-"] },
    { name: "^", pattern: "[^${REPOSITORY_NAME}]", matches: ["a", "b"], misses: ["^", "[^^]"] },
    { name: "]", pattern: "[${REPOSITORY_NAME}]]", matches: ["]]"], misses: ["]", "[]]]"] },
    {
      name: "a",
      pattern: "[${REPOSITORY_NAME}${REPOSITORY_NAME}]",
      matches: ["a"],
      misses: ["aa", "[aa]"],
    },
    { name: "n", pattern: "[\\${REPOSITORY_NAME}]", matches: ["n"], misses: ["\\", "\n"] },
    { name: "n", pattern: "[\\\\${REPOSITORY_NAME}]", matches: ["n", "\\"], misses: ["a", "\n"] },
    { name: "a", pattern: "[${REPOSITORY_NAME}", matches: ["[a"], misses: ["a", "[b"] },
    {
      name: "a",
      pattern: "[${REPOSITORY_NAME}]suffix",
      matches: ["asuffix"],
      misses: ["[a]suffix", "bsuffix"],
    },
  ];

  for (const { name, pattern, matches, misses } of classCases) {
    const skipOnWindows =
      process.platform === "win32" &&
      [name, ...matches, ...misses].some((entry) => posixOnlyName.test(entry));
    it.skipIf(skipOnWindows)(
      `selects configured character classes with literal REPOSITORY_NAME ${JSON.stringify({ name, pattern })}`,
      withTempDirectory(async (directory) => {
        const cwd = join(directory, "cwd", name);
        mkdirSync(cwd, { recursive: true });
        const workRoot = join(directory, "work");
        const expectedPaths = matches.map((entry) => join(workRoot, entry));
        const excludedPaths = misses.map((entry) => join(workRoot, entry));
        for (const path of [...expectedPaths, ...excludedPaths])
          mkdirSync(path, { recursive: true });
        const configuredPattern = join(workRoot, pattern);
        const section = expandPathSection(
          [{ action: "allow", patterns: [configuredPattern] }],
          cwd,
        );
        assert.deepEqual(section[0]?.paths.slice().sort(), expectedPaths.slice().sort());
        const configPath = join(directory, "config.yaml");
        writeFileSync(configPath, JSON.stringify({ write: [{ allow: [configuredPattern] }] }));
        const guardrail = new Guardrail(cwd, configPath);
        for (const path of expectedPaths) {
          await guardrail.authorizePath("write", join(path, "note.md"), { cwd });
          for (const mode of ["fs", "bash"] as const) {
            const args = guardrail.buildArgs(mode);
            assert.equal(args[args.indexOf(path) - 1], "--bind-try");
          }
        }
        for (const path of excludedPaths) {
          await assert.rejects(
            () => guardrail.authorizePath("write", join(path, "note.md"), { cwd }),
            /Access requires confirmation/,
          );
          for (const mode of ["fs", "bash"] as const)
            assert.equal(guardrail.buildArgs(mode).includes(path), false);
        }
      }),
    );

    it.skipIf(skipOnWindows)(
      `protects character-class read deny and credentials for REPOSITORY_NAME ${JSON.stringify({ name, pattern })}`,
      withTempDirectory(async (directory) => {
        const cwd = join(directory, "cwd", name);
        mkdirSync(cwd, { recursive: true });
        const workRoot = join(directory, "work");
        const expectedPaths = matches.map((entry) => join(workRoot, entry));
        const excludedPaths = misses.map((entry) => join(workRoot, entry));
        for (const path of [...expectedPaths, ...excludedPaths]) {
          mkdirSync(path, { recursive: true });
          writeFileSync(join(path, "secret"), "hidden");
          writeFileSync(join(path, "credential"), "credential");
        }
        const configuredPattern = join(workRoot, pattern);
        const configPath = join(directory, "config.yaml");
        writeFileSync(
          configPath,
          JSON.stringify({
            read: [{ allow: "*" }, { deny: [join(configuredPattern, "secret*")] }],
            write: [{ allow: [workRoot] }],
            credentials: [join(configuredPattern, "credential")],
          }),
        );
        const guardrail = new Guardrail(cwd, configPath);
        for (const path of expectedPaths) {
          await assert.rejects(
            () => guardrail.authorizePath("read", join(path, "secret"), { cwd }),
            /Access denied/,
          );
          for (const operation of ["read", "write"] as const) {
            await assert.rejects(
              () => guardrail.authorizePath(operation, join(path, "credential"), { cwd }),
              /Access denied for credential path/,
            );
          }
          const args = guardrail.buildArgs("fs");
          assert.equal(args.includes(join(path, "secret")), true);
          assert.equal(args.includes(join(path, "credential")), true);
          const bashArgs = guardrail.buildArgs("bash");
          const credentialIndex = bashArgs.indexOf(join(path, "credential"));
          assert.equal(bashArgs[credentialIndex - 1], "--ro-bind-try");
          writeFileSync(join(path, "secret.later"), "later");
          await assert.rejects(
            () => guardrail.authorizePath("read", join(path, "secret.later"), { cwd }),
            /Access denied/,
          );
        }
        for (const path of excludedPaths) {
          await guardrail.authorizePath("read", join(path, "secret"), { cwd });
          await guardrail.authorizePath("read", join(path, "credential"), { cwd });
          for (const mode of ["fs", "bash"] as const) {
            const args = guardrail.buildArgs(mode);
            assert.equal(args.includes(join(path, "secret")), false);
            assert.equal(args.includes(join(path, "credential")), false);
          }
        }
      }),
    );
  }

  it.skipIf(process.platform === "win32")(
    "preserves configured glob and brace expansion around literal repository names",
    withTempDirectory((directory) => {
      const name = "{alpha,beta}[1]*";
      const cwd = join(directory, name);
      mkdirSync(cwd);
      const workRoot = join(directory, "work");
      const expectedPaths = ["a", "b"].map((parent) => join(workRoot, parent, name, "drafts"));
      for (const path of expectedPaths) mkdirSync(path, { recursive: true });
      mkdirSync(join(workRoot, "a", "alpha1", "drafts"), { recursive: true });
      const patterns = [
        join(workRoot, "{a,b}", "${REPOSITORY_NAME}", "*"),
        join(workRoot, "*", "${REPOSITORY_NAME}", "{drafts,absent}"),
      ];
      const section = expandPathSection([{ action: "allow", patterns }], cwd);
      assert.deepEqual([...new Set(section[0]?.paths)].sort(), expectedPaths.sort());
    }),
  );

  it.skipIf(process.platform === "win32")(
    "keeps a special cwd literal when resolving relative repository patterns",
    withTempDirectory((directory) => {
      const name = "*";
      const cwd = join(directory, name);
      const otherCwd = join(directory, "other");
      const workPath = join(cwd, "work", name);
      mkdirSync(cwd, { recursive: true });
      mkdirSync(join(otherCwd, "work", name), { recursive: true });
      const patterns = ["work/${REPOSITORY_NAME}", "work/${REPOSITORY_NAME}/*"];
      const section = expandPathSection([{ action: "allow", patterns }], cwd);
      assert.deepEqual(section[0]?.paths, [workPath]);
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ allow: ["work/${REPOSITORY_NAME}"] }] }),
      );
      const guardrail = new Guardrail(cwd, configPath);
      assert.equal(existsSync(workPath), true);
      assert.equal(guardrail.buildArgs("bash").includes(workPath), true);
      assert.equal(guardrail.buildArgs("bash").includes(join(otherCwd, "work", name)), false);
    }),
  );

  it(
    "creates configured brace branches around a literal repository name",
    withTempDirectory((directory) => {
      const name = "{alpha,beta}";
      const cwd = join(directory, name);
      mkdirSync(cwd);
      const configPath = join(directory, "config.yaml");
      writeFileSync(
        configPath,
        JSON.stringify({
          write: [{ allow: [join(directory, "work", "{a,b}", "${REPOSITORY_NAME}")] }],
        }),
      );
      const guardrail = new Guardrail(cwd, configPath);
      for (const branch of ["a", "b"]) {
        const workPath = join(directory, "work", branch, name);
        assert.equal(existsSync(workPath), true);
        assert.equal(guardrail.buildArgs("bash").includes(workPath), true);
        assert.equal(existsSync(join(directory, "work", branch, "alpha")), false);
        assert.equal(existsSync(join(directory, "work", branch, "beta")), false);
      }
      assert.equal(existsSync(join(directory, "work", "{a,b}")), false);
    }),
  );

  it(
    "does not grant the work parent for a root cwd",
    withTempDirectory((directory) => {
      const pattern = join(directory, "work", "${REPOSITORY_NAME}");
      assert.deepEqual(
        expandPathSection([{ action: "allow", patterns: [pattern] }], "/")[0]?.paths,
        [],
      );
      const configPath = join(directory, "config.yaml");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: [pattern] }] }));
      const guardrail = new Guardrail("/", configPath);
      assert.equal(existsSync(join(directory, "work")), false);
      assert.equal(guardrail.buildArgs("bash").includes(join(directory, "work")), false);
    }),
  );

  it(
    "does not treat a literal repository tilde as home expansion",
    withTempDirectory((directory) => {
      const cwd = join(directory, "~");
      mkdirSync(cwd);
      const section = expandPathSection(
        [{ action: "allow", patterns: ["${REPOSITORY_NAME}"] }],
        cwd,
      );
      assert.deepEqual(section[0]?.paths, [join(cwd, "~")]);
    }),
  );

  it(
    "lists repository work folders in the final allow guideline",
    withTempDirectory(async (directory) => {
      const configPath = join(directory, "config.yaml");
      const workPattern = join(directory, "work", "${REPOSITORY_NAME}");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: [workPattern] }] }));

      const guidance = (await captureRegisteredTools(configPath)).get("ask_permission")
        .promptGuidelines[0];
      const mainWorktreePath = resolveGitMainWorktreePath(process.cwd());
      const expectedWorkPath = join(directory, "work", basename(mainWorktreePath ?? process.cwd()));
      assert.ok(guidance.includes(JSON.stringify(expectedWorkPath)));
    }),
  );
});

describe("§3.b glob パターン", () => {
  const withGlobDir = (test: (dir: string) => Promise<void> | void) => async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardrail-glob-"));
    try {
      await test(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it(
    "* は直下の既存パスに展開される",
    withGlobDir((dir) => {
      mkdirSync(join(dir, "uv"));
      mkdirSync(join(dir, "pip"));
      const section = expandPathSection([{ action: "allow", patterns: [join(dir, "*")] }], "/cwd");
      assert.equal(resolvePathAction(section, join(dir, "uv")), "allow");
      assert.equal(resolvePathAction(section, join(dir, "pip")), "allow");
    }),
  );

  it(
    "** は再帰的な既存パスに展開される",
    withGlobDir((dir) => {
      mkdirSync(join(dir, "uv", "nested", "deep"), { recursive: true });
      const section = expandPathSection([{ action: "allow", patterns: [join(dir, "**")] }], "/cwd");
      assert.equal(resolvePathAction(section, join(dir, "uv", "nested", "deep")), "allow");
    }),
  );

  it.skipIf(process.platform === "win32")(
    "shares one startup walk and retains the ordered results for each glob",
    withGlobDir((dir) => {
      const nested = join(dir, "nested");
      const rootHidden = join(dir, ".hidden");
      const nestedHidden = join(nested, ".hidden");
      const nestedKeep = join(nested, ".keep");
      mkdirSync(nested);
      writeFileSync(rootHidden, "");
      writeFileSync(nestedHidden, "");
      writeFileSync(nestedKeep, "");

      const config = parseGuardrailConfig(
        JSON.stringify({
          read: [{ allow: "*" }, { deny: ["**/{.keep,.hidden}", "**/.keep"] }],
          write: [{ allow: "**/.hidden" }, { deny: "**/.hidd?n" }],
          credentials: ["**/.[hk]*"],
        }),
      );
      const listDirectory = fs.readdirSync;
      const list = spyOn(fs, "readdirSync").mockImplementation((...args) => {
        const [path, options] = args;
        if (
          (path === dir || path === nested) &&
          typeof options === "object" &&
          options?.withFileTypes
        ) {
          return listDirectory(path, { withFileTypes: true }).sort((a, b) =>
            b.name.localeCompare(a.name, "en"),
          );
        }
        return Reflect.apply(listDirectory, fs, args);
      });
      try {
        const cache = warmGlobCache(config, dir, dir);
        const read = expandPathSection(config.read, dir, true, dir, cache);
        const write = expandPathSection(config.write, dir, false, dir, cache);
        const credentials = expandPathSnapshot(config.credentials, dir, dir, false, cache);
        assert.deepEqual(read, [
          { action: "allow", paths: ["/"] },
          { action: "deny", paths: [nestedKeep, nestedHidden, rootHidden, nestedKeep] },
        ]);
        assert.deepEqual(write, [
          { action: "allow", paths: [nestedHidden, rootHidden] },
          { action: "deny", paths: [nestedHidden, rootHidden] },
        ]);
        assert.deepEqual(credentials.paths, [nestedKeep, nestedHidden, rootHidden]);
        assert.equal(resolvePathAction(write, rootHidden), "deny");
        assert.deepEqual(
          list.mock.calls.map(([path]) => path),
          [dir, nested],
        );
      } finally {
        list.mockRestore();
      }
    }),
  );

  it.skipIf(process.platform === "win32")(
    "retains later credential matches when the first startup scan cannot read a branch",
    withGlobDir((dir) => {
      const brieflyUnreadable = join(dir, "briefly-unreadable");
      const alwaysUnreadable = join(dir, "always-unreadable");
      mkdirSync(brieflyUnreadable);
      mkdirSync(alwaysUnreadable);
      writeFileSync(join(brieflyUnreadable, ".deny"), "");
      const credential = join(brieflyUnreadable, ".private");
      writeFileSync(credential, "");
      writeFileSync(join(alwaysUnreadable, ".private"), "");
      const config = parseGuardrailConfig(
        JSON.stringify({
          read: [{ deny: "**/.deny" }],
          credentials: ["**/.private"],
        }),
      );
      const listDirectory = fs.readdirSync;
      let transientReads = 0;
      const list = spyOn(fs, "readdirSync").mockImplementation((...args) => {
        const [path] = args;
        if (path === alwaysUnreadable || (path === brieflyUnreadable && ++transientReads === 1)) {
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        }
        return Reflect.apply(listDirectory, fs, args);
      });
      try {
        const cache = warmGlobCache(config, dir, dir);
        const read = expandPathSection(config.read, dir, true, dir, cache);
        const credentials = expandPathSnapshot(config.credentials, dir, dir, false, cache);
        assert.deepEqual(read, [{ action: "deny", paths: [] }]);
        assert.deepEqual(credentials.paths, [credential]);
        assert.equal(transientReads, 2);
      } finally {
        list.mockRestore();
      }
    }),
  );

  it(
    "? は任意1文字にマッチする",
    withGlobDir((dir) => {
      writeFileSync(join(dir, "a.txt"), "");
      const section = expandPathSection(
        [{ action: "allow", patterns: [join(dir, "?.txt")] }],
        "/cwd",
      );
      assert.equal(resolvePathAction(section, join(dir, "a.txt")), "allow");
    }),
  );

  it(
    "[...] は文字クラスにマッチする",
    withGlobDir((dir) => {
      writeFileSync(join(dir, "b.txt"), "");
      const section = expandPathSection(
        [{ action: "allow", patterns: [join(dir, "[abc].txt")] }],
        "/cwd",
      );
      assert.equal(resolvePathAction(section, join(dir, "b.txt")), "allow");
    }),
  );

  it(
    "{a,b} はカンマ区切りの選択肢に展開される",
    withGlobDir((dir) => {
      mkdirSync(join(dir, "git"));
      mkdirSync(join(dir, "npm"));
      const section = expandPathSection(
        [{ action: "allow", patterns: [join(dir, "{git,npm}")] }],
        "/cwd",
      );
      assert.equal(resolvePathAction(section, join(dir, "git")), "allow");
      assert.equal(resolvePathAction(section, join(dir, "npm")), "allow");
    }),
  );

  it('"*" 単体はすべてのパスを read 許可にする', () => {
    const section = expandPathSection([{ action: "allow", patterns: ["*"] }], "/cwd", true);
    assert.equal(resolvePathAction(section, "/etc/passwd"), "allow");
  });

  it(
    '"*" 単体は write の全パス許可にならない',
    withGlobDir((dir) => {
      const section = expandPathSection([{ action: "allow", patterns: ["*"] }], dir);
      assert.equal(resolvePathAction(section, "/etc/passwd"), "deny");
    }),
  );

  it(
    '"*" 単体は credentials の全パス制限にならない',
    withGlobDir((dir) => {
      writeFileSync(join(dir, "credential"), "secret");
      return withGuardrail(
        `
read:
  - {allow: [/]}
credentials: ["*"]
`,
        dir,
        async (guardrail) => {
          await guardrail.authorizePath("read", "/etc/passwd", { cwd: dir });
        },
      )();
    }),
  );

  it(
    "セッション中に新規作成されたパスは対象外",
    withGlobDir((dir) => {
      mkdirSync(join(dir, "existing"));
      return withGuardrail(
        JSON.stringify({ read: [{ allow: join(dir, "*") }] }),
        "/cwd",
        async (guardrail) => {
          mkdirSync(join(dir, "latecomer"));
          await assert.rejects(
            async () => guardrail.authorizePath("read", join(dir, "latecomer"), { cwd: "/cwd" }),
            /Access requires confirmation/,
          );
        },
      )();
    }),
  );

  it(
    "セッション中に新規作成された read.deny glob一致パスを隠さない",
    withGlobDir((dir) =>
      withGuardrail(JSON.stringify({ read: [{ deny: join(dir, "*") }] }), dir, (guardrail) => {
        const latePath = join(dir, "latecomer");
        writeFileSync(latePath, "secret");
        assert.equal(guardrail.buildArgs("fs").includes(latePath), false);
      })(),
    ),
  );

  it(
    "セッション中に新規作成された credentials glob一致パスを隠さない",
    withGlobDir((dir) =>
      withGuardrail(JSON.stringify({ credentials: [join(dir, "*")] }), dir, (guardrail) => {
        const latePath = join(dir, "latecomer");
        writeFileSync(latePath, "secret");
        assert.equal(guardrail.buildArgs("fs").includes(latePath), false);
      })(),
    ),
  );
});

describe("§3.c アクションの決定", () => {
  const projectRoot = "/workspace/project";

  const withProjectEnvFile = (test: (dir: string) => void) => () => {
    const dir = mkdtempSync(join(tmpdir(), "guardrail-action-"));
    try {
      writeFileSync(join(dir, ".env"), "");
      test(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it(
    "後の deny エントリが前の allow エントリを上書きする",
    withProjectEnvFile((dir) => {
      const section = expandPathSection(
        [
          { action: "allow", patterns: ["."] },
          { action: "deny", patterns: ["**/.env"] },
        ],
        dir,
      );
      assert.equal(resolvePathAction(section, join(dir, ".env")), "deny");
    }),
  );

  it(
    "後の deny エントリが前の ask エントリを上書きする",
    withProjectEnvFile((dir) => {
      const section = expandPathSection(
        [
          { action: "ask", patterns: ["."] },
          { action: "deny", patterns: ["**/.env"] },
        ],
        dir,
      );
      assert.equal(resolvePathAction(section, join(dir, ".env")), "deny");
    }),
  );

  it(
    "後の ask エントリが前の allow エントリを上書きする",
    withProjectEnvFile((dir) => {
      const section = expandPathSection(
        [
          { action: "allow", patterns: ["."] },
          { action: "ask", patterns: ["**/.env"] },
        ],
        dir,
      );
      assert.equal(resolvePathAction(section, join(dir, ".env")), "ask");
    }),
  );

  it(
    "後の allow エントリが前の ask エントリを上書きする",
    withProjectEnvFile((dir) => {
      const section = expandPathSection(
        [
          { action: "ask", patterns: ["."] },
          { action: "allow", patterns: ["**/.env"] },
        ],
        dir,
      );
      assert.equal(resolvePathAction(section, join(dir, ".env")), "allow");
    }),
  );

  it("一致しないパスは deny になる", () => {
    const section = expandPathSection([{ action: "allow", patterns: ["."] }], projectRoot);
    assert.equal(resolvePathAction(section, "/tmp/file.txt"), "deny");
  });
});

describe("§2.3 確認ダイアログの一致パターン表示", () => {
  it("コマンド ask は一致したパターンと一致範囲を返す", () => {
    const match = resolveCommandActionMatch(
      compiled([
        { action: "allow", pattern: ".*", args: [] },
        { action: "ask", pattern: "git", args: ["push"] },
        { action: "ask", pattern: "gh", args: ["pr", "create"] },
      ]),
      "git push -u origin main",
    );
    assert.deepEqual(match, {
      action: "ask",
      matched: '{"command":"git","args":["push"]}',
      matchSpan: {
        ranges: [
          { index: 0, length: 3 },
          { index: 4, length: 4 },
        ],
      },
    });
  });

  it("正規表現の一致範囲を返す", () => {
    const match = resolveCommandActionMatch(
      compiled([{ action: "ask", pattern: "(npm|pnpm)", args: ["publish"] }]),
      "npm publish",
    );
    assert.deepEqual(match, {
      action: "ask",
      matched: '{"command":"(npm|pnpm)","args":["publish"]}',
      matchSpan: {
        ranges: [
          { index: 0, length: 3 },
          { index: 4, length: 7 },
        ],
      },
    });
  });

  it("前方一致しない正規表現は一致位置を一致範囲として返す", () => {
    const match = resolveCommandActionMatch(
      compiled([{ action: "ask", pattern: "git", args: ["p"] }]),
      "git push",
    );
    assert.deepEqual(match, { action: "deny" });
  });

  it("複合コマンドは ask セグメントの一致パターンを返す", () => {
    const match = resolveCommandActionMatch(
      compiled([
        { action: "allow", pattern: "ls", args: [] },
        { action: "ask", pattern: "git", args: ["push"] },
      ]),
      "ls; git push -u origin main",
    );
    assert.deepEqual(match, {
      action: "ask",
      matched: '{"command":"git","args":["push"]}',
      matchSpan: {
        ranges: [
          { index: 4, length: 3 },
          { index: 8, length: 4 },
        ],
      },
    });
  });

  it("後の deny エントリが前のエントリを上書きするとき deny の一致パターンを返す", () => {
    const match = resolveCommandActionMatch(
      compiled([
        { action: "allow", pattern: ".*", args: [] },
        { action: "ask", pattern: "git", args: ["push"] },
        { action: "deny", pattern: "sudo", args: [] },
      ]),
      "sudo git push",
    );
    assert.deepEqual(match, {
      action: "deny",
      matched: '{"command":"sudo","args":[]}',
      matchSpan: { ranges: [{ index: 0, length: 4 }] },
    });
  });

  it("どのパターンにも一致しないコマンドは matched なしの deny", () => {
    const match = resolveCommandActionMatch(
      compiled([{ action: "allow", pattern: "git", args: ["status"] }]),
      "git push",
    );
    assert.deepEqual(match, { action: "deny" });
  });

  it.skipIf(process.platform === "win32")("パス ask は展開後の一致パスを返す", () => {
    const section = expandPathSection(
      [
        { action: "allow", patterns: ["."] },
        { action: "ask", patterns: ["/opt/data"] },
      ],
      "/workspace/project",
    );
    const match = resolvePathActionMatch(section, "/opt/data/file.txt");
    assert.deepEqual(match, { action: "ask", matched: "/opt/data" });
  });

  it("設定に一致しないパスは matched なしの deny", () => {
    const section = expandPathSection([{ action: "allow", patterns: ["."] }], "/workspace/project");
    const match = resolvePathActionMatch(section, "/tmp/file.txt");
    assert.deepEqual(match, { action: "deny" });
  });

  it(
    "コマンド確認ダイアログのタイトルに一致パターンを表示する",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizeCommand("git push -u origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
            theme: uiTheme,
          },
        });
        assert.ok(title.includes('matched: {"command":"git","args":["push"]}'), title);
        assert.ok(title.includes(`${highlighted("git")} ${highlighted("push")}`), title);
      },
    ),
  );

  it(
    "コマンド確認ダイアログは先頭の VAR= を読み飛ばした位置を強調する",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizeCommand("FOO=1 git push origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
            theme: uiTheme,
          },
        });
        assert.ok(
          title.includes(`FOO=1 ${`${highlighted("git")} ${highlighted("push")}`} origin main`),
          title,
        );
      },
    ),
  );

  it(
    "コマンド確認ダイアログは語境界にない部分一致を飛ばして次の出現を強調する",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizeCommand("echo mygit pushx; git push", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
            theme: uiTheme,
          },
        });
        assert.ok(
          title.includes(`echo mygit pushx; ${`${highlighted("git")} ${highlighted("push")}`}`),
          title,
        );
      },
    ),
  );

  it(
    "token ranges preserve multiple spaces in highlights",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizeCommand("git  push origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
            theme: uiTheme,
          },
        });
        assert.ok(
          title.includes(`${highlighted("git")}  ${highlighted("push")} origin main`),
          title,
        );
      },
    ),
  );

  it(
    "quoted matching tokens are highlighted at their original ranges",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizeCommand('git "push" origin main', {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
            theme: uiTheme,
          },
        });
        assert.ok(
          title.includes(`${highlighted("git")} ${highlighted('"push"')} origin main`),
          title,
        );
      },
    ),
  );

  it(
    "UI がテーマを提供しないときは強調しない",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizeCommand("git push origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
          },
        });
        assert.ok(title.includes("git push origin main"), title);
        for (const ansi of HIGHLIGHT_ANSI) assert.ok(!title.includes(ansi), title);
      },
    ),
  );

  it(
    "NO_COLOR が設定されているときは強調しない",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const previousNoColor = process.env.NO_COLOR;
        process.env.NO_COLOR = "1";
        let title = "";
        try {
          await guardrail.authorizeCommand("git push origin main", {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => true,
              select: async (dialogTitle) => {
                title = dialogTitle;
                return "Yes, allow";
              },
              theme: uiTheme,
            },
          });
        } finally {
          if (previousNoColor === undefined) delete process.env.NO_COLOR;
          else process.env.NO_COLOR = previousNoColor;
        }
        assert.ok(title.includes("git push origin main"), title);
        for (const ansi of HIGHLIGHT_ANSI) assert.ok(!title.includes(ansi), title);
      },
    ),
  );

  it(
    "ask パスの確認ダイアログは一致パターンを表示する",
    withGuardrail(
      `
read:
  - {ask: [~/guardrail-ask-dir]}
`,
      "/cwd",
      async (guardrail) => {
        let title = "";
        await guardrail.authorizePath("read", join(homedir(), "guardrail-ask-dir", "file.txt"), {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async (dialogTitle) => {
              title = dialogTitle;
              return "Yes, allow";
            },
          },
        });
        assert.ok(title.includes(`matched: ${join(homedir(), "guardrail-ask-dir")}`), title);
      },
    ),
  );

  it(
    "未設定パスの許可要求ダイアログは一致パターンなしを表示する",
    withGuardrail("read: []\nwrite: []\n", "/cwd", async (guardrail) => {
      let title = "";
      await guardrail.authorizePath("read", "/tmp/guardrail-unmatched.txt", {
        cwd: "/cwd",
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async (dialogTitle) => {
            title = dialogTitle;
            return "Yes, allow";
          },
        },
      });
      assert.ok(title.includes("no matching pattern (default ask)"), title);
    }),
  );
});

describe("§2.3 承認ノート", () => {
  let previousRtkDisabled: string | undefined;
  beforeAll(() => {
    previousRtkDisabled = process.env.RTK_DISABLED;
    process.env.RTK_DISABLED = "1";
  });
  afterAll(() => {
    if (previousRtkDisabled === undefined) delete process.env.RTK_DISABLED;
    else process.env.RTK_DISABLED = previousRtkDisabled;
  });

  const withApprovalGuardrail =
    (
      configYaml: string | ((dir: string) => string),
      test: (dir: string, guardrail: Guardrail) => Promise<void> | void,
    ) =>
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "guardrail-approval-"));
      try {
        const configPath = join(dir, "config.yaml");
        writeFileSync(configPath, typeof configYaml === "function" ? configYaml(dir) : configYaml);
        await test(dir, new Guardrail(dir, configPath));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

  /** Replace the worker run with a canned result; restore via the return value. */
  const stubWorkerRun = (resultText: string) => {
    const originalRunTool = WorkerPool.prototype.runTool;
    WorkerPool.prototype.runTool = async () => ({
      content: [{ type: "text", text: resultText }],
      details: {},
    });
    return () => {
      WorkerPool.prototype.runTool = originalRunTool;
    };
  };

  const resultTexts = (result: any): string[] => result.content.map((block: any) => block.text);

  it(
    "write のファイルスコープ承認は approval を返す",
    withApprovalGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const filePath = join(dir, "file.txt");
      const approval = await guardrail.authorizePath("write", filePath, {
        cwd: dir,
        hasUI: true,
        ui: { confirm: async () => true },
      });
      assert.deepEqual(approval, {
        operation: "write",
        scope: "file",
        grantedPath: filePath,
      });
    }),
  );

  it(
    "write のディレクトリスコープ承認は grant ディレクトリを返す",
    withApprovalGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const approval = await guardrail.authorizePath("write", join(dir, "file.txt"), {
        cwd: dir,
        hasUI: true,
        ui: { confirm: async () => true, select: async (_title, options) => options[1] },
      });
      assert.deepEqual(approval, {
        operation: "write",
        scope: "directory",
        grantedPath: dir,
      });
    }),
  );

  it(
    "read の承認も approval を返す",
    withApprovalGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const filePath = join(dir, "file.txt");
      const approval = await guardrail.authorizePath("read", filePath, {
        cwd: dir,
        hasUI: true,
        ui: { confirm: async () => true },
      });
      assert.deepEqual(approval, { operation: "read", scope: "file", grantedPath: filePath });
    }),
  );

  it(
    "approves ask-configured paths in Guardrails",
    withApprovalGuardrail(
      (dir) => JSON.stringify({ write: [{ ask: join(dir, "asked.txt") }] }),
      async (dir, guardrail) => {
        const approval = await guardrail.authorizePath("write", join(dir, "asked.txt"), {
          cwd: dir,
          hasUI: true,
          ui: { confirm: async () => true },
        });
        assert.deepEqual(approval, {
          operation: "write",
          scope: "file",
          grantedPath: join(dir, "asked.txt"),
        });
      },
    ),
  );

  it(
    "returns the directory scope for an approved ask-final file",
    withApprovalGuardrail(
      (dir) => JSON.stringify({ write: [{ allow: dir }, { ask: join(dir, "locked.txt") }] }),
      async (dir, guardrail) => {
        const filePath = join(dir, "locked.txt");
        writeFileSync(filePath, "original");
        const approval = await guardrail.authorizePath("write", filePath, {
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async () => "Directory (subtree)",
          },
        });
        assert.deepEqual(approval, {
          operation: "write",
          scope: "directory",
          grantedPath: dir,
        });
      },
    ),
  );

  it(
    "許可済みパスの再 authorize は approval を返さない",
    withApprovalGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const filePath = join(dir, "file.txt");
      const context = {
        cwd: dir,
        hasUI: true,
        ui: { confirm: async () => true },
      };
      await guardrail.authorizePath("write", filePath, context);
      const second = await guardrail.authorizePath("write", filePath, context);
      assert.equal(second, undefined);
    }),
  );

  it(
    "allow コマンドは approval なし、ask コマンドの承認は approval を返す",
    withApprovalGuardrail(
      `commands:
  - echo:
      - allow: []
  - git:
      - ask:
          - push`,
      async (dir, guardrail) => {
        const context = {
          cwd: dir,
          hasUI: true,
          ui: { confirm: async () => true },
        };
        assert.equal(await guardrail.authorizeCommand("echo hi", context), false);
        assert.equal(await guardrail.authorizeCommand("git push origin main", context), true);
      },
    ),
  );

  it("writeApprovalNote はスコープごとの承認ノート文言を返す", () => {
    assert.equal(
      writeApprovalNote({ operation: "write", scope: "file", grantedPath: "/tmp/a.txt" }),
      "User approved Guardrails write access via confirmation (scope: file /tmp/a.txt); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.",
    );
    assert.equal(
      writeApprovalNote({ operation: "write", scope: "directory", grantedPath: "/tmp/dir" }),
      "User approved Guardrails write access via confirmation (scope: directory /tmp/dir); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.",
    );
  });

  it("describes Guardrails write grants without a closed list of consuming tools", async () => {
    const tools = await captureRegisteredTools();
    const descriptions = ["ask_permission", "write", "edit", "bash"].map(
      (name) => tools.get(name).description,
    );
    for (const description of descriptions) {
      assert.match(description, /Guardrails の書き込み権限/);
      assert.match(description, /その権限を使うすべてのツールで共有/);
    }
    const note = writeApprovalNote({
      operation: "write",
      scope: "file",
      grantedPath: "/tmp/a.txt",
    });
    assert.match(note, /Guardrails write access/);
    assert.match(note, /all tools using Guardrails/);
  });

  it("write のディレクトリスコープ承認は subtree の承認ノートを付け、以降の同配下書き込みには付かない", async () => {
    // The grant directory must already exist so the dynamic grant performs no host-side writes.
    const filePath = join(homedir(), "projects", "guardrail-note-probe.txt");
    const restore = stubWorkerRun(`Successfully wrote 10 bytes to ${filePath}`);
    try {
      const handlers = new Map();
      const writeTool = (await captureRegisteredTools(undefined, handlers)).get("write");
      const first = await runGuardedCall(
        new Map([["write", writeTool]]),
        handlers,
        "write",
        { path: filePath, content: "x" },
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => options[1],
          },
        },
      ).then((o) => o.result);
      assert.deepEqual(resultTexts(first), [
        `Successfully wrote 10 bytes to ${filePath}`,
        `User approved Guardrails write access via confirmation (scope: directory ${dirname(filePath)}); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.`,
      ]);
      const second = await runGuardedCall(
        new Map([["write", writeTool]]),
        handlers,
        "write",
        { path: filePath, content: "x" },
        {
          cwd: process.cwd(),
          hasUI: true,
          // A dialog here would throw: the directory grant must suppress it, and no note is appended.
          ui: { confirm: async () => false, select: async () => "No, deny (reason next)" },
        },
      ).then((o) => o.result);
      assert.deepEqual(resultTexts(second), [`Successfully wrote 10 bytes to ${filePath}`]);
    } finally {
      restore();
    }
  });

  it("write のディレクトリスコープ承認は subtree の承認ノートを付ける", async () => {
    const filePath = join(homedir(), "projects", "guardrail-note-dir.txt");
    const restore = stubWorkerRun(`Successfully wrote 10 bytes to ${filePath}`);
    try {
      const handlers = new Map();
      const writeTool = (await captureRegisteredTools(undefined, handlers)).get("write");
      const result = await runGuardedCall(
        new Map([["write", writeTool]]),
        handlers,
        "write",
        { path: filePath, content: "x" },
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => options[1],
          },
        },
      ).then((o) => o.result);
      assert.deepEqual(resultTexts(result), [
        `Successfully wrote 10 bytes to ${filePath}`,
        `User approved Guardrails write access via confirmation (scope: directory ${dirname(filePath)}); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.`,
      ]);
    } finally {
      restore();
    }
  });

  it("edit の write 承認で結果末尾に承認ノートが付く", async () => {
    const filePath = join(homedir(), "projects", "guardrail-note-edit.txt");
    const restore = stubWorkerRun(`Successfully replaced 1 block(s) in ${filePath}.`);
    try {
      const handlers = new Map();
      const editTool = (await captureRegisteredTools(undefined, handlers)).get("edit");
      const result = await runGuardedCall(
        new Map([["edit", editTool]]),
        handlers,
        "edit",
        { path: filePath, edits: [] },
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => options[1],
          },
        },
      ).then((o) => o.result);
      assert.deepEqual(resultTexts(result), [
        `Successfully replaced 1 block(s) in ${filePath}.`,
        `User approved Guardrails write access via confirmation (scope: directory ${dirname(filePath)}); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.`,
      ]);
    } finally {
      restore();
    }
  });

  it("bash の ask 承認で結果末尾に承認ノートが付く", async () => {
    const restore = stubWorkerRun("1 file changed, 2 insertions(+)");
    try {
      const handlers = new Map();
      const bashTool = (await captureRegisteredTools(undefined, handlers)).get("bash");
      const result = await runGuardedCall(
        new Map([["bash", bashTool]]),
        handlers,
        "bash",
        { command: "git push origin main" },
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => options[0],
          },
        },
      ).then((o) => o.result);
      assert.deepEqual(resultTexts(result), [
        "1 file changed, 2 insertions(+)",
        "User approved this command via confirmation.",
      ]);
    } finally {
      restore();
    }
  });

  it("bash の EROFS ではヒント文の後に承認ノートが最終行に来る", async () => {
    const restore = stubWorkerRun("touch: cannot touch '/outside/x': Read-only file system");
    try {
      const handlers = new Map();
      const bashTool = (await captureRegisteredTools(undefined, handlers)).get("bash");
      const result = await runGuardedCall(
        new Map([["bash", bashTool]]),
        handlers,
        "bash",
        { command: "git push origin main" },
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => options[0],
          },
        },
      ).then((o) => o.result);
      assert.deepEqual(resultTexts(result), [
        "touch: cannot touch '/outside/x': Read-only file system",
        "Sandbox blocked this write. Do not rewrite the command and retry with bash. Request access with ask_permission only when the target's effective write action is ask or unset and it is not a credentials path; explicit deny cannot be granted. Approval updates Guardrails write permissions for the approved scope for all tools using those permissions; explicit deny and credentials remain protected.",
        "User approved this command via confirmation.",
      ]);
    } finally {
      restore();
    }
  });

  it("read の結果には承認ノートを付けない", async () => {
    const filePath = fileURLToPath(import.meta.url);
    const restore = stubWorkerRun("file body");
    try {
      const handlers = new Map();
      const readTool = (await captureRegisteredTools(undefined, handlers)).get("read");
      const result = await readTool.execute("t", { path: filePath }, undefined, undefined, {
        cwd: process.cwd(),
        hasUI: true,
        ui: { confirm: async () => true },
      });
      assert.deepEqual(resultTexts(result), ["file body"]);
    } finally {
      restore();
    }
  });
  it(
    "bash の ask 確認は TUI でインラインに表示し、長いコマンドでも選択肢を固定して Enter で許可する",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const command = [
          "git push origin main",
          ...Array.from({ length: 20 }, (_, index) => `# comment ${index} ${"y".repeat(60)}`),
        ].join("\n");
        const h = inlineDialogUi((dialog, tui) => {
          const before = renderedLines(dialog);
          assert.ok(before.length <= tui.terminal.rows, `rendered ${before.length} rows`);
          assert.ok(before.some((line) => line.includes("git push origin main")));
          assert.ok(!before.some((line) => line.includes("comment 19")));
          const options = ["Allow once", "Allow in this turn", "Allow in this session", "No, deny"];
          for (const option of options)
            assert.ok(
              before.some((line) => line.includes(option)),
              option,
            );
          dialog.handleInput?.("\x1b[6~");
          const after = renderedLines(dialog);
          assert.ok(!after.some((line) => line.includes("git push origin main")));
          assert.ok(after.some((line) => line.includes("comment 19")));
          for (const option of options)
            assert.ok(
              after.some((line) => line.includes(option)),
              option,
            );
          dialog.handleInput?.("\r");
        });
        assert.equal(
          await guardrail.authorizeCommand(command, {
            cwd: "/cwd",
            mode: "tui",
            hasUI: true,
            ui: h.ui,
          }),
          true,
        );
      },
    ),
  );

  it(
    "bash の ask 確認は TUI で Esc を拒否として扱い、理由を添えて拒否する",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const h = inlineDialogUi((dialog) => {
          dialog.render(100);
          dialog.handleInput?.("\x1b");
        });
        await assert.rejects(
          guardrail.authorizeCommand("git push", {
            cwd: "/cwd",
            mode: "tui",
            hasUI: true,
            ui: { ...h.ui, input: async () => "not now" },
          }),
          /Command denied by user: git push\nUser reason: not now/,
        );
      },
    ),
  );

  it(
    "write のパス承認は TUI でインラインに表示し、Directory (subtree) を選べる",
    withApprovalGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const h = inlineDialogUi((dialog) => {
        const rendered = renderedLines(dialog).join("\n");
        for (const option of ["File only", "Directory (subtree)", "No, deny (reason next)"])
          assert.ok(rendered.includes(option), option);
        dialog.handleInput?.("\x1b[B");
        dialog.handleInput?.("\r");
      });
      const approval = await guardrail.authorizePath("write", join(dir, "file.txt"), {
        cwd: dir,
        mode: "tui",
        hasUI: true,
        ui: h.ui,
      });
      assert.deepEqual(approval, { operation: "write", scope: "directory", grantedPath: dir });
    }),
  );
});

describe("§3 動的拡張のライフサイクル", () => {
  const withDynamicGuardrail =
    (configYaml: string, test: (dir: string, guardrail: Guardrail) => Promise<void> | void) =>
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "guardrail-dynamic-"));
      try {
        const configPath = join(dir, "config.yaml");
        writeFileSync(configPath, configYaml);
        await test(dir, new Guardrail(dir, configPath));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

  const confirmOnlyUi = { confirm: async () => true };
  const chooseDirectoryScopeUi = {
    confirm: async () => true,
    select: async (_title: string, scopeOptions: string[]) => scopeOptions[1],
  };

  it(
    "read の動的許可は write の許可にならない",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const notePath = join(dir, "file.txt");
      const confirmedOperations: string[] = [];
      const context = {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async (title: string) => {
            confirmedOperations.push(title);
            return true;
          },
        },
      };
      await guardrail.authorizePath("read", notePath, context);
      await guardrail.authorizePath("write", notePath, context);
      assert.deepEqual(confirmedOperations, ["Allow read access?", "Allow write access?"]);
    }),
  );

  it(
    "write のファイルスコープ承認は存在しないファイルをフェンス外で作成する",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const newFilePath = join(dir, "nested", "new.txt");
      await guardrail.authorizePath("write", newFilePath, {
        cwd: dir,
        hasUI: true,
        ui: confirmOnlyUi,
      });
      assert.equal(existsSync(newFilePath), true);
    }),
  );

  it(
    "write で File only を選ぶと存在しないファイルをフェンス外で作成する",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const newFilePath = join(dir, "nested", "new.txt");
      await guardrail.authorizePath("write", newFilePath, {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async () => false,
          select: async (_title, options) => options[0],
        },
      });
      assert.equal(existsSync(newFilePath), true);
    }),
  );

  it(
    "write の動的許可パスは書き込み可能 bind になる",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const filePath = join(dir, "new.txt");
      await guardrail.authorizePath("write", filePath, {
        cwd: dir,
        hasUI: true,
        ui: confirmOnlyUi,
      });
      const bindAt = guardrail.buildArgs("bash").indexOf(filePath);
      assert.deepEqual(guardrail.buildArgs("bash").slice(bindAt - 1, bindAt + 2), [
        "--bind-try",
        filePath,
        filePath,
      ]);
    }),
  );

  it(
    "write のディレクトリスコープ承認は親ディレクトリを作成しファイルは作らない",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const newFilePath = join(dir, "made", "sub", "new.txt");
      await guardrail.authorizePath("write", newFilePath, {
        cwd: dir,
        hasUI: true,
        ui: chooseDirectoryScopeUi,
      });
      assert.equal(existsSync(join(dir, "made", "sub")), true);
      assert.equal(existsSync(newFilePath), false);
    }),
  );

  it(
    "ディレクトリスコープの動的許可は配下の別ファイルで再確認しない",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      let selectCount = 0;
      const context = {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async (_title: string, scopeOptions: string[]) => {
            selectCount++;
            return scopeOptions[1];
          },
        },
      };
      await guardrail.authorizePath("write", join(dir, "pkg", "a.txt"), context);
      await guardrail.authorizePath("write", join(dir, "pkg", "b.txt"), context);
      assert.equal(selectCount, 1);
    }),
  );

  it(
    "write スコープ選択のキャンセルは拒否される",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      await assert.rejects(async () => {
        await guardrail.authorizePath("write", join(dir, "new.txt"), {
          cwd: dir,
          hasUI: true,
          ui: {
            confirm: async () => true,
            select: async () => undefined,
          },
        });
      }, /Access denied by user/);
    }),
  );

  it(
    "write で No を選び理由を入力するとエラーメッセージに含まれる",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const newFilePath = join(dir, "new.txt");
      const selectionOptions: string[][] = [];
      await assert.rejects(
        () =>
          guardrail.authorizePath("write", newFilePath, {
            cwd: dir,
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async (_title, options) => {
                selectionOptions.push(options);
                return options[2];
              },
              input: async () => "スコープをファイル単体にして",
            },
          }),
        (error: Error) =>
          error.message ===
          `Access denied by user: ${newFilePath}\nUser reason: スコープをファイル単体にして`,
      );
      assert.deepEqual(selectionOptions, [
        ["File only", "Directory (subtree)", "No, deny (reason next)"],
      ]);
    }),
  );

  it("明示 deny は動的許可のスコープ伝播より優先する", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardrail-dynamic-deny-"));
    try {
      writeFileSync(join(dir, ".env"), "");
      const configPath = join(dir, "config.yaml");
      writeFileSync(configPath, `read: []\nwrite:\n  - {deny: "**/.env"}\n`);
      const guardrail = new Guardrail(dir, configPath);
      let selectCount = 0;
      const context = {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async () => true,
          select: async (_title: string, scopeOptions: string[]) => {
            selectCount++;
            return scopeOptions[1];
          },
        },
      };
      await guardrail.authorizePath("write", join(dir, "note.txt"), context);
      await assert.rejects(
        async () => guardrail.authorizePath("write", join(dir, ".env"), context),
        /Access denied/,
      );
      assert.equal(selectCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    "read の動的許可はパスを作成しない",
    withDynamicGuardrail("read: []\nwrite: []\n", async (dir, guardrail) => {
      const missingPath = join(dir, "missing.txt");
      await guardrail.authorizePath("read", missingPath, {
        cwd: dir,
        hasUI: true,
        ui: confirmOnlyUi,
      });
      assert.equal(existsSync(missingPath), false);
    }),
  );
});

describe("§3 許可要求ツール", () => {
  const withAskPermissionGuardrail =
    (
      configYaml: (dir: string) => string,
      test: (dir: string, guardrail: Guardrail) => Promise<void> | void,
    ) =>
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "guardrail-ask-perm-"));
      try {
        const configPath = join(dir, "config.yaml");
        writeFileSync(configPath, configYaml(dir));
        await test(dir, new Guardrail(dir, configPath));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

  const grantUi = {
    confirm: async () => false,
    select: async (_title: string, options: string[]) => options[0],
    input: async () => "",
  };
  const denyUi = {
    confirm: async () => false,
    // Deny is the last option in every dialog (2-option paths and 3-option
    // commands), so selecting the last one always denies.
    select: async (_title: string, options: string[]) => options[options.length - 1],
    input: async () => "",
  };
  const noDialogUi = {
    confirm: async () => {
      throw new Error("unexpected dialog");
    },
    select: async () => {
      throw new Error("unexpected dialog");
    },
  };

  it(
    "write.deny に一致するパスは許可要求できない",
    withAskPermissionGuardrail(
      (dir) => JSON.stringify({ write: [{ deny: join(dir, "secret") }] }),
      async (dir, guardrail) => {
        await assert.rejects(
          () =>
            guardrail.requestWritePermission(join(dir, "secret"), "to edit the secret file", {
              cwd: dir,
              hasUI: true,
              ui: noDialogUi,
            }),
          /Access denied: /,
        );
      },
    ),
  );

  it(
    "credentials パスは許可要求できない",
    withAskPermissionGuardrail(
      (dir) => JSON.stringify({ write: [], credentials: [join(dir, "cred")] }),
      async (dir, guardrail) => {
        await assert.rejects(
          () =>
            guardrail.requestWritePermission(join(dir, "cred"), "to edit the credential file", {
              cwd: dir,
              hasUI: true,
              ui: noDialogUi,
            }),
          /Access denied for credential path/,
        );
      },
    ),
  );

  it(
    "write.allow のパスはダイアログなしで許可済みを返す",
    withAskPermissionGuardrail(
      (dir) => JSON.stringify({ write: [{ allow: dir }] }),
      async (dir, guardrail) => {
        const outcome = await guardrail.requestWritePermission(
          join(dir, "sub"),
          "to start editing",
          {
            cwd: dir,
            hasUI: true,
            ui: noDialogUi,
          },
        );
        assert.deepEqual(outcome, {
          status: "already granted",
          grantedPath: join(dir, "sub"),
        });
      },
    ),
  );

  it(
    "確認ダイアログを提供できない UI ではエラーになる",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        await assert.rejects(
          () =>
            guardrail.requestWritePermission(join(dir, "work"), "to start editing", {
              cwd: dir,
              hasUI: false,
            }),
          /Access requires confirmation: /,
        );
      },
    ),
  );

  it(
    "動的許可済みの配下はダイアログなしで許可済みを返す",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        await guardrail.authorizePath("write", join(dir, "file.txt"), {
          cwd: dir,
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title, options) => options[1],
          },
        });
        const outcome = await guardrail.requestWritePermission(
          join(dir, "sub"),
          "to start editing",
          {
            cwd: dir,
            hasUI: true,
            ui: noDialogUi,
          },
        );
        assert.deepEqual(outcome, {
          status: "already granted",
          grantedPath: join(dir, "sub"),
        });
      },
    ),
  );

  it(
    "未設定パスは選択肢2つの確認ダイアログを表示する",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const selectionOptions: string[][] = [];
        await guardrail.requestWritePermission(
          join(dir, "work"),
          "to edit files in the new worktree",
          {
            cwd: dir,
            hasUI: true,
            ui: {
              ...grantUi,
              select: async (_title, options) => {
                selectionOptions.push(options);
                return options[0];
              },
            },
          },
        );
        assert.deepEqual(selectionOptions, [["Yes, allow", "No, deny (reason next)"]]);
      },
    ),
  );

  it(
    "ask_permission のダイアログは問いかけ・理由・設定パターンを行順どおりに表示する",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        let title = "";
        await guardrail.requestWritePermission(
          join(dir, "work"),
          "to edit files in the new worktree",
          {
            cwd: dir,
            hasUI: true,
            ui: {
              ...grantUi,
              select: async (dialogTitle, options) => {
                title = dialogTitle;
                return options[0];
              },
            },
          },
        );
        assert.equal(
          title,
          [
            "Allow write access to directory subtree?",
            join(dir, "work"),
            "reason: to edit files in the new worktree",
            "no matching pattern (default ask)",
          ].join("\n"),
        );
      },
    ),
  );

  it(
    "ask_permission（path）のダイアログは TUI でインラインに表示し、Yes, allow を選べる",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const h = inlineDialogUi((dialog) => {
          const rendered = renderedLines(dialog).join("\n");
          for (const text of [
            "Allow write access to directory subtree?",
            join(dir, "work"),
            "reason: to edit files in the new worktree",
            "Yes, allow",
            "No, deny (reason next)",
          ])
            assert.ok(rendered.includes(text), text);
          dialog.handleInput?.("\r");
        });
        const outcome = await guardrail.requestWritePermission(
          join(dir, "work"),
          "to edit files in the new worktree",
          { cwd: dir, mode: "tui", hasUI: true, ui: h.ui },
        );
        assert.deepEqual(outcome, { status: "granted", grantedPath: join(dir, "work") });
      },
    ),
  );

  it(
    "write.ask に一致するダイアログは一致パターンを表示する",
    withAskPermissionGuardrail(
      (dir) => JSON.stringify({ write: [{ ask: join(dir, "asked") }] }),
      async (dir, guardrail) => {
        let title = "";
        await guardrail.requestWritePermission(
          join(dir, "asked"),
          "to edit files under the asked directory",
          {
            cwd: dir,
            hasUI: true,
            ui: {
              ...grantUi,
              select: async (dialogTitle, options) => {
                title = dialogTitle;
                return options[0];
              },
            },
          },
        );
        assert.ok(title.includes(`matched: ${join(dir, "asked")}`), title);
      },
    ),
  );

  it(
    "select を提供しない UI では confirm に置き換えて理由行を表示する",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const confirmed: { question: string; message: string }[] = [];
        const outcome = await guardrail.requestWritePermission(
          join(dir, "work"),
          "to edit files in the new worktree",
          {
            cwd: dir,
            hasUI: true,
            ui: {
              confirm: async (question, message) => {
                confirmed.push({ question, message });
                return true;
              },
            },
          },
        );
        assert.deepEqual(outcome, {
          status: "granted",
          grantedPath: join(dir, "work"),
        });
        assert.equal(confirmed.length, 1);
        assert.equal(confirmed[0]?.question, "Allow write access to directory subtree?");
        assert.equal(
          confirmed[0]?.message,
          [
            join(dir, "work"),
            "reason: to edit files in the new worktree",
            "no matching pattern (default ask)",
          ].join("\n"),
        );
      },
    ),
  );

  it(
    "承認は path 配下をセッション内で書き込み可にし bind に追加する",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const outcome = await guardrail.requestWritePermission(
          dir,
          "to start editing the repository",
          {
            cwd: dir,
            hasUI: true,
            ui: grantUi,
          },
        );
        assert.deepEqual(outcome, {
          status: "granted",
          grantedPath: dir,
        });
        await guardrail.authorizePath("write", join(dir, "any", "file.txt"), { cwd: dir });
        const args = guardrail.buildArgs("bash");
        const bindAt = args.indexOf(dir, args.indexOf(dir) + 2);
        assert.deepEqual(args.slice(bindAt - 1, bindAt + 2), ["--bind-try", dir, dir]);
      },
    ),
  );

  it(
    "承認時に存在しないディレクトリをフェンス外で作成する",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const target = join(dir, "made", "worktree");
        await guardrail.requestWritePermission(target, "to create a worktree", {
          cwd: dir,
          hasUI: true,
          ui: grantUi,
        });
        assert.equal(existsSync(target), true);
      },
    ),
  );

  it(
    "拒否はエラーにならず以降の write は従来どおり確認される",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const outcome = await guardrail.requestWritePermission(
          dir,
          "to start editing the repository",
          {
            cwd: dir,
            hasUI: true,
            ui: { ...denyUi, input: async () => "not now" },
          },
        );
        assert.deepEqual(outcome, { status: "denied", grantedPath: dir, reason: "not now" });
        let confirmCalls = 0;
        await assert.rejects(
          () =>
            guardrail.authorizePath("write", join(dir, "file.txt"), {
              cwd: dir,
              hasUI: true,
              ui: {
                confirm: async () => {
                  confirmCalls++;
                  return false;
                },
                input: async () => "",
              },
            }),
          /Access denied by user/,
        );
        assert.equal(confirmCalls, 1);
      },
    ),
  );

  it(
    "path がファイルのときは親ディレクトリ配下をスコープにする",
    withAskPermissionGuardrail(
      () => "read: []\nwrite: []\n",
      async (dir, guardrail) => {
        const filePath = join(dir, "existing.txt");
        writeFileSync(filePath, "");
        const outcome = await guardrail.requestWritePermission(
          filePath,
          "to edit the existing file",
          {
            cwd: dir,
            hasUI: true,
            ui: grantUi,
          },
        );
        assert.deepEqual(outcome, {
          status: "granted",
          grantedPath: dir,
        });
        await guardrail.authorizePath("write", join(dir, "other.txt"), { cwd: dir });
      },
    ),
  );

  it(
    "reports the common write grant after approving an ask-configured path",
    withAskPermissionGuardrail(
      (dir) => JSON.stringify({ read: [], write: [{ ask: join(dir, "asked") }] }),
      async (dir, guardrail) => {
        const outcome = await guardrail.requestWritePermission(
          join(dir, "asked"),
          "to edit the asked directory",
          {
            cwd: dir,
            hasUI: true,
            ui: grantUi,
          },
        );
        assert.deepEqual(outcome, {
          status: "granted",
          grantedPath: join(dir, "asked"),
        });
      },
    ),
  );

  for (const dialog of ["select", "confirm"] as const) {
    it(
      `reports the common grant for initial, queued, and repeated requests via ${dialog}`,
      withAskPermissionGuardrail(
        (dir) => JSON.stringify({ write: [{ allow: dir }, { ask: join(dir, "locked.txt") }] }),
        async (dir, guardrail) => {
          const filePath = join(dir, "locked.txt");
          writeFileSync(filePath, "original");
          let dialogCalls = 0;
          async function approve(): Promise<boolean> {
            dialogCalls++;
            return true;
          }
          async function selectApproval(): Promise<string> {
            await approve();
            return "Yes, allow";
          }
          const context = {
            hasUI: true,
            ui: {
              confirm: approve,
              ...(dialog === "select" ? { select: selectApproval } : {}),
            },
          };
          const firstRequest = guardrail.requestWritePermission(filePath, "edit the file", context);
          const queuedRequest = guardrail.requestWritePermission(
            filePath,
            "edit the file",
            context,
          );
          const [first, queued] = await Promise.all([firstRequest, queuedRequest]);
          assert.deepEqual(first, { status: "granted", grantedPath: dir });
          assert.deepEqual(queued, {
            status: "already granted",
            grantedPath: dir,
          });
          const repeated = await guardrail.requestWritePermission(filePath, "edit the file", {
            hasUI: true,
            ui: noDialogUi,
          });
          assert.deepEqual(repeated, queued);
          assert.equal(dialogCalls, 1);
        },
      ),
    );
  }

  for (const toolName of ["ask_permission", "write", "edit"] as const) {
    it(
      `${toolName} reports a common write grant for an ask-final file with a directory scope`,
      withTempDirectory(async (dir) => {
        const filePath = join(dir, "locked.txt");
        const configPath = join(dir, "config.yaml");
        writeFileSync(filePath, "original");
        writeFileSync(
          configPath,
          JSON.stringify({ read: [{ allow: "*" }], write: [{ allow: dir }, { ask: filePath }] }),
        );
        const tools = await captureRegisteredTools(configPath);
        const context = {
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async () =>
              toolName === "ask_permission" ? "Yes, allow" : "Directory (subtree)",
          },
        };
        const params = {
          path: filePath,
          reason: "edit the file",
          content: "updated",
          edits: [{ oldText: "original", newText: "updated" }],
        };
        const result = await tools
          .get(toolName)
          .execute("first", params, undefined, undefined, context);
        const note = result.content.at(-1).text;
        assert.equal(
          note,
          `User approved Guardrails write access via confirmation (scope: directory ${dir}); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.`,
        );
        if (toolName === "ask_permission") {
          const repeated = await tools
            .get(toolName)
            .execute("again", params, undefined, undefined, {
              hasUI: true,
              ui: noDialogUi,
            });
          assert.deepEqual(repeated.content, [
            {
              type: "text",
              text: `Already granted: Guardrails permits writes to the requested path ${filePath}. All tools using Guardrails write permissions share this permission. No new permission was added.`,
            },
          ]);
        } else {
          assert.equal(readFileSync(filePath, "utf8"), "updated");
        }
      }),
    );
  }

  it("ask_permission ツールの承認は動的許可と承認文言を返す", async () => {
    // The test runner itself is inside the bash sandbox, so the §6.1 host-side
    // directory creation is stubbed out (same pattern as stubWorkerRun).
    const probeDirectory = join(homedir(), "projects", "guardrail-ask-perm-probe");
    const createdGrants: { grantPath: string; scope: string }[] = [];
    const guardrailPrototype = Guardrail.prototype as unknown as {
      ensureGrantPathExists: (grantPath: string, scope: "file" | "directory") => void;
    };
    const originalEnsure = guardrailPrototype.ensureGrantPathExists;
    guardrailPrototype.ensureGrantPathExists = (grantPath, scope) => {
      createdGrants.push({ grantPath, scope });
    };
    try {
      const result = await (
        await captureRegisteredTools()
      )
        .get("ask_permission")
        .execute(
          "t",
          { path: probeDirectory, reason: "to edit files in the probe directory" },
          undefined,
          undefined,
          {
            cwd: process.cwd(),
            hasUI: true,
            ui: grantUi,
          },
        );
      assert.deepEqual(result.content, [
        {
          type: "text",
          text: `User approved Guardrails write access via confirmation (scope: directory ${probeDirectory}); valid for the rest of the session for all tools using Guardrails; explicit deny and credentials remain protected.`,
        },
      ]);
      assert.deepEqual(result.details, {
        status: "granted",
        grantedPath: probeDirectory,
      });
      assert.deepEqual(createdGrants, [{ grantPath: probeDirectory, scope: "directory" }]);
    } finally {
      guardrailPrototype.ensureGrantPathExists = originalEnsure;
    }
  });

  it("ask_permission ツールの拒否は拒否と理由を結果として返す", async () => {
    const deniedDirectory = join(homedir(), "projects", "guardrail-ask-perm-denied");
    const result = await (
      await captureRegisteredTools()
    )
      .get("ask_permission")
      .execute(
        "t",
        { path: deniedDirectory, reason: "to edit files in the denied directory" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: { ...denyUi, input: async () => "not now" },
        },
      );
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: `User denied write access to ${deniedDirectory}.\nUser reason: not now`,
      },
    ]);
    assert.deepEqual(result.details, {
      status: "denied",
      grantedPath: deniedDirectory,
      reason: "not now",
    });
  });

  it("ask_permission ツールの拒否で理由が空欄のときは理由行を付けない", async () => {
    const deniedDirectory = join(homedir(), "projects", "guardrail-ask-perm-denied-empty");
    const result = await (
      await captureRegisteredTools()
    )
      .get("ask_permission")
      .execute(
        "t",
        { path: deniedDirectory, reason: "to edit files in the denied directory" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: denyUi,
        },
      );
    assert.deepEqual(result.content, [
      { type: "text", text: `User denied write access to ${deniedDirectory}.` },
    ]);
    assert.deepEqual(result.details, { status: "denied", grantedPath: deniedDirectory });
  });

  it("ask_permission ツールは許可済みパスに許可済みを返す", async () => {
    const result = await (
      await captureRegisteredTools()
    )
      .get("ask_permission")
      .execute(
        "t",
        { path: process.cwd(), reason: "to edit files in the cwd" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: noDialogUi,
        },
      );
    assert.deepEqual(result.details, {
      status: "already granted",
      grantedPath: process.cwd(),
    });
    assert.match(result.content[0].text, /Already granted: /);
  });

  it("ask_permission は @・~・相対パスを cwd 基準で解決する", async () => {
    const requested: string[] = [];
    const originalRequest = Guardrail.prototype.requestWritePermission;
    Guardrail.prototype.requestWritePermission = async function (path: string, reason: string) {
      assert.equal(typeof reason, "string");
      requested.push(path);
      return { status: "denied", grantedPath: path };
    };
    const tool = (await captureRegisteredTools()).get("ask_permission");
    const context = {
      cwd: process.cwd(),
      hasUI: true,
      ui: denyUi,
    };
    try {
      await tool.execute(
        "t",
        { path: "@/abs/ask-permission-target", reason: "probe" },
        undefined,
        undefined,
        context,
      );
      await tool.execute(
        "t",
        { path: "~/guardrail-tilde-probe", reason: "probe" },
        undefined,
        undefined,
        context,
      );
      await tool.execute(
        "t",
        { path: "relative/probe", reason: "probe" },
        undefined,
        undefined,
        context,
      );
    } finally {
      Guardrail.prototype.requestWritePermission = originalRequest;
    }
    assert.deepEqual(requested, [
      resolve("/abs/ask-permission-target"),
      join(homedir(), "guardrail-tilde-probe"),
      resolve(process.cwd(), "relative/probe"),
    ]);
  });

  it(
    "command のダイアログは問いかけ・理由・設定パターンを行順どおりに表示する",
    withAskPermissionGuardrail(
      () => `
commands:
  - ".*":
      - allow: []
  - sudo:
      - ask_with_reason: []
`,
      async (_dir, guardrail) => {
        let title = "";
        await guardrail.requestCommandPermission("sudo reboot", "to restart the hung service", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            ...grantUi,
            select: async (dialogTitle, options) => {
              title = dialogTitle;
              return options[0];
            },
          },
        });
        assert.equal(
          title,
          [
            "Allow command execution?",
            "sudo reboot",
            "reason: to restart the hung service",
            'matched: {"command":"sudo","args":[]}',
          ].join("\n"),
        );
      },
    ),
  );

  it(
    "command の確認ダイアログは一致範囲を強調表示する",
    withAskPermissionGuardrail(
      () => `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      async (_dir, guardrail) => {
        const dialogTitles: string[] = [];
        await guardrail.requestCommandPermission("sudo reboot", "to restart the hung service", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (title, options) => {
              dialogTitles.push(title);
              return options[1];
            },
            theme: uiTheme,
          },
        });
        assert.deepEqual(dialogTitles, [
          [
            "Allow command execution?",
            `${highlighted("sudo")} reboot`,
            "reason: to restart the hung service",
            'matched: {"command":"sudo","args":[]}',
          ].join("\n"),
        ]);
      },
    ),
  );

  it(
    "command の拒否は拒否と理由を結果として返し以降も差し戻される",
    withAskPermissionGuardrail(
      () => `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      async (_dir, guardrail) => {
        const outcome = await guardrail.requestCommandPermission(
          "sudo reboot",
          "to restart the hung service",
          {
            cwd: "/cwd",
            hasUI: true,
            ui: { ...denyUi, input: async () => "not now" },
          },
        );
        assert.deepEqual(outcome, {
          status: "denied",
          command: "sudo reboot",
          reason: "not now",
        });
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("sudo reboot", {
            cwd: "/cwd",
            hasUI: true,
            ui: approvingUi,
          });
        }, /Command requires a reason: sudo reboot/);
      },
    ),
  );

  it(
    "allow コマンドはダイアログなしで許可済みを返す",
    withAskPermissionGuardrail(
      () => `commands:
  - ls:
      - allow: []`,
      async (_dir, guardrail) => {
        const outcome = await guardrail.requestCommandPermission("ls -la", "to list files", {
          cwd: "/cwd",
          hasUI: true,
          ui: noDialogUi,
        });
        assert.deepEqual(outcome, { status: "already granted", command: "ls -la" });
      },
    ),
  );

  it(
    "deny コマンドは許可要求できない",
    withAskPermissionGuardrail(
      () => `commands:
  - sudo:
      - deny: []`,
      async (_dir, guardrail) => {
        await assert.rejects(
          () =>
            guardrail.requestCommandPermission("sudo reboot", "to restart", {
              cwd: "/cwd",
              hasUI: true,
              ui: noDialogUi,
            }),
          /Command denied: sudo reboot/,
        );
      },
    ),
  );

  it(
    "ask_permission の Allow in this session はパターン単位のセッション承認を返す",
    withAskPermissionGuardrail(
      () => `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      async (_dir, guardrail) => {
        const sessionUi = {
          confirm: async () => false,
          select: async (_title: string, options: string[]) => options[2],
          input: async () => "",
        };
        const outcome = await guardrail.requestCommandPermission(
          "sudo reboot",
          "to restart the hung service",
          { cwd: "/cwd", hasUI: true, ui: sessionUi },
        );
        assert.deepEqual(outcome, {
          status: "granted",
          command: "sudo reboot",
          grant: "session",
          approvedPattern: '{"command":"sudo","args":[]}',
        });
        // Same-pattern commands other than the approved one pass unconfirmed.
        const approved = await guardrail.authorizeCommand("sudo rm /tmp/f", {
          cwd: "/cwd",
          hasUI: true,
          ui: noDialogUi,
        });
        assert.equal(approved, true);
        // Session grants are never consumed.
        const approvedAgain = await guardrail.authorizeCommand("sudo reboot", {
          cwd: "/cwd",
          hasUI: true,
          ui: noDialogUi,
        });
        assert.equal(approvedAgain, true);
        // A later ask_permission resolves without a dialog.
        const outcomeAgain = await guardrail.requestCommandPermission(
          "sudo shutdown -h now",
          "to shut down",
          { cwd: "/cwd", hasUI: true, ui: noDialogUi },
        );
        assert.deepEqual(outcomeAgain, {
          status: "already granted",
          command: "sudo shutdown -h now",
          approvedPattern: '{"command":"sudo","args":[]}',
        });
      },
    ),
  );

  it("ask_permission ツールのコマンド承認は1回限りの実行承認を返す", async () => {
    const result = await (
      await captureRegisteredTools()
    )
      .get("ask_permission")
      .execute(
        "t",
        { command: "sudo reboot", reason: "to restart the hung service" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          mode: "rpc",
          hasUI: true,
          ui: {
            ...grantUi,
            custom() {
              assert.fail("RPC must use the standard approval dialog");
            },
          },
        },
      );
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: "User approved this command via ask_permission; re-send the same bash call to run it (one-shot).",
      },
    ]);
    assert.deepEqual(result.details, {
      status: "granted",
      command: "sudo reboot",
      grant: "once",
    });
  });

  it(
    "renders terminal control characters as text without changing the approved command",
    withAskPermissionGuardrail(
      () => `commands:
  - sudo:
      - ask_with_reason: []`,
      async (_dir, guardrail) => {
        const command = "sudo 'first\x1b[2Jlast or literal ⟪U+001B⟫'";
        const reason = "Inspect\x9b2J the output\u202e";
        const h = inlineDialogUi((dialog) => {
          const rendered = dialog.render(200).map(stripTerminalSequences).join("\n");
          assert.ok(
            rendered.includes("sudo 'first⟪U+001B⟫[2Jlast or literal ⟪⟪U+001B⟫'"),
            rendered,
          );
          assert.ok(rendered.includes("reason: Inspect⟪U+009B⟫2J the output⟪U+202E⟫"), rendered);
          dialog.handleInput?.("\r");
        });
        const outcome = await guardrail.requestCommandPermission(command, reason, {
          mode: "tui",
          hasUI: true,
          ui: h.ui,
        });
        assert.deepEqual(outcome, { status: "granted", command, grant: "once" });
      },
    ),
  );

  it("asks for command approval inline in TUI and returns the selected scope", async () => {
    const execute = (await captureRegisteredTools()).get("ask_permission").execute;
    const result = await execute(
      "t",
      { command: "sudo reboot", reason: "to restart the hung service" },
      undefined,
      undefined,
      {
        mode: "tui",
        hasUI: true,
        ui: {
          ...noDialogUi,
          async custom(
            factory: Parameters<ExtensionToolContext["ui"]["custom"]>[0],
            options: { overlay?: boolean; blocked?: { kind: string } },
          ) {
            assert.equal(options.overlay, false);
            assert.equal(options.blocked?.kind, "permission");
            return await new Promise((resolve) => {
              const dialog = factory(
                { terminal: { rows: 24 }, requestRender() {}, mode: "fullscreen" } as Parameters<
                  typeof factory
                >[0],
                plainTheme as Parameters<typeof factory>[1],
                {
                  getKeys: () => [],
                  matches: (data: string, binding: string) => data === binding,
                } as unknown as Parameters<typeof factory>[2],
                resolve,
              );
              assert.ok(!(dialog instanceof Promise));
              assert.ok(dialog.render(80).join("\n").includes("to restart the hung service"));
              dialog.handleInput?.("tui.select.down");
              dialog.handleInput?.("tui.select.confirm");
            });
          },
        },
      },
    );
    assert.deepEqual(result.details, {
      status: "granted",
      command: "sudo reboot",
      grant: "turn",
      approvedPattern: '{"command":"sudo","args":[]}',
    });
  });

  it("ask_permission ツールのコマンド拒否は拒否と理由を結果として返す", async () => {
    const result = await (
      await captureRegisteredTools()
    )
      .get("ask_permission")
      .execute(
        "t",
        { command: "sudo reboot", reason: "to restart the hung service" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: { ...denyUi, input: async () => "not now" },
        },
      );
    assert.deepEqual(result.content, [
      { type: "text", text: "User denied this command.\nUser reason: not now" },
    ]);
    assert.deepEqual(result.details, {
      status: "denied",
      command: "sudo reboot",
      reason: "not now",
    });
  });

  it("ask_permission ツールのセッション承認はパターン単位の許可テキストを返す", async () => {
    const result = await (
      await captureRegisteredTools()
    )
      .get("ask_permission")
      .execute(
        "t",
        { command: "sudo reboot", reason: "to restart the hung service" },
        undefined,
        undefined,
        {
          cwd: process.cwd(),
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => options[2],
            input: async () => "",
          },
        },
      );
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: 'User approved this command via ask_permission (in this session). Every command matching the pattern {"command":"sudo","args":[]} now runs via bash without further confirmation for the rest of the session.',
      },
    ]);
    assert.deepEqual(result.details, {
      status: "granted",
      command: "sudo reboot",
      grant: "session",
      approvedPattern: '{"command":"sudo","args":[]}',
    });
  });

  it("ask_permission ツールはセッション承認済みパターンの再リクエストを許可済みで返す", async () => {
    const execute = (await captureRegisteredTools()).get("ask_permission").execute;
    const sessionUi = {
      confirm: async () => false,
      select: async (_title: string, options: string[]) => options[2],
      input: async () => "",
    };
    await execute(
      "t",
      { command: "sudo reboot", reason: "to restart the hung service" },
      undefined,
      undefined,
      { cwd: process.cwd(), hasUI: true, ui: sessionUi },
    );
    const result = await execute(
      "t",
      { command: "sudo shutdown -h now", reason: "to shut down" },
      undefined,
      undefined,
      { cwd: process.cwd(), hasUI: true, ui: noDialogUi },
    );
    assert.deepEqual(result.content, [
      {
        type: "text",
        text: 'No approval needed: every command matching the session-approved pattern {"command":"sudo","args":[]} runs via bash without confirmation.',
      },
    ]);
    assert.deepEqual(result.details, {
      status: "already granted",
      command: "sudo shutdown -h now",
      approvedPattern: '{"command":"sudo","args":[]}',
    });
  });

  it("ask_permission のパラメータは単一オブジェクトで reason を必須とする", async () => {
    const tool = (await captureRegisteredTools()).get("ask_permission");
    const schema = tool.parameters as {
      type?: string;
      anyOf?: unknown;
      properties?: Record<string, unknown>;
      required?: string[];
    };
    assert.equal(schema.type, "object");
    assert.equal(schema.anyOf, undefined);
    assert.ok(schema.properties?.path !== undefined);
    assert.ok(schema.properties?.command !== undefined);
    assert.deepEqual(schema.required, ["reason"]);
  });

  it("ask_permission は path と command の両方指定では排他エラーを返す", async () => {
    const tool = (await captureRegisteredTools()).get("ask_permission");
    await assert.rejects(
      tool.execute(
        "t",
        { path: "/some/dir", command: "git push", reason: "probe" },
        undefined,
        undefined,
        { cwd: process.cwd(), hasUI: true, ui: denyUi },
      ),
      /requires exactly one of "path" or "command"/,
    );
  });

  it("ask_permission は path も command も無い呼び出しで排他エラーを返す", async () => {
    const tool = (await captureRegisteredTools()).get("ask_permission");
    await assert.rejects(
      tool.execute("t", { reason: "probe" }, undefined, undefined, {
        cwd: process.cwd(),
        hasUI: true,
        ui: denyUi,
      }),
      /requires exactly one of "path" or "command"/,
    );
  });

  it("ツール説明と promptGuidelines は書き込み許可の境界を示す", async () => {
    const tools = await captureRegisteredTools();
    const permissionTool = tools.get("ask_permission");
    assert.match(permissionTool.description, /実効書き込みルールが `ask` または未設定/);
    assert.match(permissionTool.description, /明示的な `deny` と認証情報のパスは許可できない/);
    assert.match(permissionTool.description, /編集作業が多い場合は、着手前/);
    assert.match(permissionTool.description, /拒否されたコマンドをそのまま渡す/);
    assert.match(permissionTool.promptSnippet, /書き込み許可.*実行承認/);
    assert.equal(permissionTool.promptGuidelines?.length, 2);
    const [writeGuideline, commandGuideline] = permissionTool.promptGuidelines;
    assert.match(writeGuideline, /guardrails\.yaml の最終アクション別の実効書き込みパス/);
    assert.match(writeGuideline, /`allow` は許可申請不要/);
    assert.match(
      writeGuideline,
      /`ask` は承認が必要で、承認された範囲の Guardrails の書き込み権限が更新される/,
    );
    assert.match(writeGuideline, /`deny` は許可できない/);
    assert.match(
      writeGuideline,
      /一致する書き込みルールがないパスは、認証情報のパスでなければ申請できる/,
    );
    assert.match(writeGuideline, /着手前.*ask_permission/);
    assert.match(writeGuideline, /"Read-only file system".*申請可能なパスに限って許可を求める/);
    assert.match(writeGuideline, /コマンドを書き換えて再試行しない/);
    assert.match(
      writeGuideline,
      /認証情報のパスは一覧に載せず、一覧にある祖先パスのルールより優先/,
    );
    assert.match(writeGuideline, /パスの具体性ではなく、最後に一致したルールで決まる/);
    assert.match(
      commandGuideline,
      /"Command requires a reason".*コマンドを書き換えず、そのまま理由を添えて ask_permission/,
    );
    for (const toolName of ["write", "edit"]) {
      const description = tools.get(toolName).description;
      assert.match(description, /実効書き込みルールが `ask` または未設定/);
      assert.match(description, /明示的な `deny` と認証情報のパスは確認なしで拒否/);
    }
  });

  it(
    "promptGuidelines は write の実効 allow/ask/deny を示し credentials と commands を除く",
    withTempDirectory(async (directory) => {
      const allowedPath = join(directory, "allowed");
      const secondAllowedPath = join(directory, "second-allowed");
      const overriddenPath = join(directory, "overridden");
      const restrictedPath = join(allowedPath, "restricted");
      const deniedPath = join(directory, "denied");
      const credentialPath = join(allowedPath, "credential");
      const askCredentialPath = join(directory, "ask-credential");
      const denyCredentialPath = join(directory, "deny-credential");
      const credentialRoot = join(directory, "credential-root");
      const credentialDescendants = {
        allow: join(credentialRoot, "allow"),
        ask: join(credentialRoot, "ask"),
        deny: join(credentialRoot, "deny"),
      };
      const configPath = join(directory, "guardrails.yaml");
      writeFileSync(
        configPath,
        [
          "write:",
          `  - {allow: ${JSON.stringify(allowedPath)}}`,
          `  - {allow: ${JSON.stringify(secondAllowedPath)}}`,
          `  - {allow: ${JSON.stringify(credentialPath)}}`,
          `  - {allow: ${JSON.stringify(credentialDescendants.allow)}}`,
          `  - {ask: ${JSON.stringify(restrictedPath)}}`,
          `  - {ask: ${JSON.stringify(askCredentialPath)}}`,
          `  - {ask: ${JSON.stringify(credentialDescendants.ask)}}`,
          `  - {deny: ${JSON.stringify(deniedPath)}}`,
          `  - {deny: ${JSON.stringify(denyCredentialPath)}}`,
          `  - {deny: ${JSON.stringify(credentialDescendants.deny)}}`,
          `  - {ask: ${JSON.stringify(overriddenPath)}}`,
          `  - {allow: ${JSON.stringify(overriddenPath)}}`,
          `credentials: [${[credentialPath, askCredentialPath, denyCredentialPath, credentialRoot]
            .map((path) => JSON.stringify(path))
            .join(", ")}]`,
          `commands:
  - sudo:
      - ask_with_reason: []`,
          "",
        ].join("\n"),
      );

      const guidance = (await captureRegisteredTools(configPath)).get("ask_permission")
        .promptGuidelines[0];
      const allowSection = guidance.split("\nask:\n")[0] ?? "";
      const askSection = guidance.split("\nask:\n")[1]?.split("\ndeny:\n")[0] ?? "";
      const denySection = guidance.split("\ndeny:\n")[1] ?? "";
      assert.ok(allowSection.includes(JSON.stringify(allowedPath)));
      assert.ok(allowSection.includes(JSON.stringify(secondAllowedPath)));
      assert.ok(allowSection.includes(JSON.stringify(overriddenPath)));
      assert.ok(askSection.includes(JSON.stringify(restrictedPath)));
      assert.ok(!askSection.includes(JSON.stringify(overriddenPath)));
      assert.ok(denySection.includes(JSON.stringify(deniedPath)));
      for (const path of [
        credentialPath,
        askCredentialPath,
        denyCredentialPath,
        ...Object.values(credentialDescendants),
      ]) {
        assert.ok(!guidance.includes(JSON.stringify(path)), `credential path leaked: ${path}`);
      }
      assert.ok(!guidance.includes("sudo"));
      assert.ok(guidance.includes("パスの具体性ではなく、最後に一致したルールで決まる"));
      assert.ok(
        guidance.includes("認証情報のパスは一覧に載せず、一覧にある祖先パスのルールより優先"),
      );
      assert.ok(
        guidance.includes("一致する書き込みルールがないパスは、認証情報のパスでなければ申請できる"),
      );
      assert.match(
        guidance,
        /`ask` は承認が必要で、承認された範囲の Guardrails の書き込み権限が更新される/,
      );
    }),
  );

  it("ask_permission のコール行とサマリー表示", () => {
    const call = renderToolCall("ask_permission", { path: join(process.cwd(), "work") });
    assert.equal(call, "ask_permission ./work");
    const commandCall = renderToolCall("ask_permission", { command: "sudo reboot" });
    assert.equal(commandCall, "ask_permission sudo reboot");
    const longCommand = `sudo systemctl restart ${"x".repeat(100)}`;
    assert.equal(
      renderToolCall("ask_permission", { command: longCommand }),
      `ask_permission ${truncateText(longCommand, ASK_PERMISSION_TARGET_PREVIEW_LIMIT)}`,
    );
    const longPath = `${"d".repeat(100)}/file.txt`;
    assert.equal(
      renderToolCall("ask_permission", { path: longPath }),
      `ask_permission ${truncateText(`./${longPath}`, ASK_PERMISSION_TARGET_PREVIEW_LIMIT)}`,
    );
    const summary = (status: string) =>
      renderersOf("ask_permission")!.renderResult!(
        { content: [{ type: "text", text: status }], details: { status } },
        { isPartial: false },
        plainTheme,
        { isError: false, args: {} },
      )
        .render(200)
        .join("\n")
        .trimEnd();
    assert.equal(summary("granted"), "granted");
    assert.equal(summary("denied"), "denied");
    assert.equal(summary("already granted"), "already granted");
    const summaryWithReason = renderersOf("ask_permission")!.renderResult!(
      {
        content: [{ type: "text", text: "denied" }],
        details: { status: "denied", reason: "not now" },
      },
      { isPartial: false },
      plainTheme,
      { isError: false, args: {} },
    )
      .render(200)
      .join("\n")
      .trimEnd();
    assert.equal(summaryWithReason, "denied — not now");
  });
});

describe("§3 ツール引数パスの正規化", () => {
  it("@・~ 付き引数は審査パスと run-tools 実行パスを一致させる", async () => {
    const authorized: { operation: string; path: string }[] = [];
    const runToolCalls: { toolName: string; params: any }[] = [];
    const originalAuthorizePath = Guardrail.prototype.authorizePath;
    const originalRunTool = WorkerPool.prototype.runTool;
    Guardrail.prototype.authorizePath = async function (operation, path) {
      authorized.push({ operation, path });
      return undefined;
    };
    WorkerPool.prototype.runTool = async function (toolName, params, _options) {
      runToolCalls.push({ toolName, params });
      return { content: [{ type: "text", text: "stub" }], details: undefined };
    };
    try {
      const handlers = new Map();
      const tools = await captureRegisteredTools(undefined, handlers);
      const cases: {
        toolName: string;
        params: Record<string, unknown>;
        expectedPath: string;
      }[] = [
        {
          toolName: "read",
          params: { path: "@/abs/read-target.txt" },
          expectedPath: resolve("/abs/read-target.txt"),
        },
        {
          toolName: "write",
          params: { path: "@/abs/write-target.txt", content: "" },
          expectedPath: resolve("/abs/write-target.txt"),
        },
        {
          toolName: "edit",
          params: { path: "@/abs/edit-target.txt", edits: [] },
          expectedPath: resolve("/abs/edit-target.txt"),
        },
        {
          toolName: "grep",
          params: { pattern: "needle", path: "@/abs/grep-root" },
          expectedPath: resolve("/abs/grep-root"),
        },
        {
          toolName: "find",
          params: { pattern: "*.ts", path: "@/abs/find-root" },
          expectedPath: resolve("/abs/find-root"),
        },
        {
          toolName: "ls",
          params: { path: "@/abs/ls-root" },
          expectedPath: resolve("/abs/ls-root"),
        },
        {
          toolName: "read",
          params: { path: "~/normalized-note.txt" },
          expectedPath: join(homedir(), "normalized-note.txt"),
        },
        {
          toolName: "write",
          params: { path: "@~/normalized-note.txt", content: "" },
          expectedPath: join(homedir(), "normalized-note.txt"),
        },
      ];
      for (const testCase of cases) {
        authorized.length = 0;
        runToolCalls.length = 0;
        await runGuardedCall(tools, handlers, testCase.toolName, testCase.params, {
          hasUI: false,
        });
        assert.equal(runToolCalls.length, 1, testCase.toolName);
        assert.equal(runToolCalls[0]!.toolName, testCase.toolName);
        assert.equal(
          resolve(process.cwd(), runToolCalls[0]!.params.path),
          testCase.expectedPath,
          testCase.toolName,
        );
        assert.ok(authorized.length >= 1, testCase.toolName);
        for (const entry of authorized)
          assert.equal(entry.path, testCase.expectedPath, testCase.toolName);
      }
    } finally {
      Guardrail.prototype.authorizePath = originalAuthorizePath;
      WorkerPool.prototype.runTool = originalRunTool;
    }
  });

  it("正規化により ~ 付き引数は deny エントリに照合されブロックされる", async () => {
    for (const deniedPath of ["@~/.pi/agent/auth.json", "~/.pi/agent/auth.json"]) {
      const handlers = new Map();
      const readTool = (await captureRegisteredTools(undefined, handlers)).get("read");
      const outcome = await runGuardedCall(
        new Map([["read", readTool]]),
        handlers,
        "read",
        { path: deniedPath },
        { hasUI: false },
      );
      assert.equal(outcome.blocked, true, deniedPath);
      assert.match(outcome.reason ?? "", /Access denied/);
    }
  });
});

describe("tool path environment expansion", () => {
  const variableName = "GUARDRAIL_TEST_TOOL_PATH";
  const references = [`$${variableName}`, `\${${variableName}}`];
  const fsCases = [
    ["read", {}],
    ["write", { content: "fixture" }],
    ["edit", { edits: [] }],
    ["grep", { pattern: "needle" }],
    ["find", { pattern: "*.txt" }],
    ["ls", {}],
  ] as const;
  const pathCases = [...fsCases, ["ask_permission", { reason: "fixture" }] as const];
  const originalAuthorize = Guardrail.prototype.authorizePath;
  const originalRequest = Guardrail.prototype.requestWritePermission;
  const originalRun = WorkerPool.prototype.runTool;
  let previousPath: string | undefined;
  let directory: string;
  let tools: Map<string, any>;
  const handlers = new Map<string, (event: any, context?: any) => unknown>();

  beforeEach(async () => {
    handlers.clear();
    previousPath = process.env[variableName];
    directory = mkdtempSync(join(tmpdir(), "tool-path-env-"));
    const config = join(directory, "config.yaml");
    writeFileSync(
      config,
      JSON.stringify({
        read: [{ allow: directory }, { deny: join(directory, "denied") }],
        write: [
          { allow: directory },
          { ask: join(directory, "ask") },
          { deny: join(directory, "denied") },
        ],
        commands: [{ ".*": [{ allow: [] }] }],
      }),
    );
    tools = await captureRegisteredTools(config, handlers);
  });

  afterEach(() => {
    Guardrail.prototype.authorizePath = originalAuthorize;
    Guardrail.prototype.requestWritePermission = originalRequest;
    WorkerPool.prototype.runTool = originalRun;
    if (previousPath === undefined) delete process.env[variableName];
    else process.env[variableName] = previousPath;
    rmSync(directory, { recursive: true, force: true });
  });

  for (const [toolName, extraParams] of fsCases) {
    it(`shares expanded authorization and execution paths for ${toolName}`, async () => {
      const target = join(directory, "note.txt");
      const authorized: { operation: string; path: string }[] = [];
      const executed: string[] = [];
      Guardrail.prototype.authorizePath = async function (operation, path, context) {
        authorized.push({ operation, path });
        return originalAuthorize.call(this, operation, path, context);
      };
      WorkerPool.prototype.runTool = async (_name, params) => {
        executed.push((params as { path: string }).path);
        return { content: [], details: {} };
      };
      const expectedOperations =
        toolName === "write" ? ["write"] : toolName === "edit" ? ["read", "write"] : ["read"];
      for (const value of [target, relative(process.cwd(), target)]) {
        process.env[variableName] = value;
        for (const reference of references) {
          authorized.length = 0;
          executed.length = 0;
          const outcome = await runGuardedCall(
            tools,
            handlers,
            toolName,
            {
              ...extraParams,
              path: reference,
            },
            { hasUI: false },
          );
          assert.equal(outcome.blocked, undefined, outcome.reason ?? "Unexpected block");
          assert.deepEqual(
            authorized,
            expectedOperations.map((operation) => ({ operation, path: target })),
          );
          assert.deepEqual(executed, [target]);
        }
      }
    });
  }

  for (const prefix of ["@", "@~/"]) {
    realBwrapTest(
      `keeps ${prefix} values literal through real backend reads and writes`,
      async () => {
        const previousHome = process.env.HOME;
        const cwd = join(directory, "cwd");
        const home = join(directory, "home");
        mkdirSync(cwd);
        mkdirSync(home);
        process.env.HOME = home;
        try {
          const decoy =
            prefix === "@" ? join(directory, "denied", "note.txt") : join(home, "note.txt");
          mkdirSync(dirname(decoy), { recursive: true });
          writeFileSync(decoy, "other fixture");
          const value = prefix === "@" ? `@${decoy}` : "@~/note.txt";
          const target = resolve(cwd, value);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, "literal fixture");
          process.env[variableName] = value;
          const config = join(directory, "backend.yaml");
          writeFileSync(
            config,
            JSON.stringify({
              read: [{ allow: "*" }, { deny: decoy }],
              write: [{ allow: directory }, { deny: decoy }],
              commands: [{ file: [{ allow: [] }] }],
            }),
          );
          const guardrail = new Guardrail(cwd, config);
          const pool = new WorkerPool(cwd, (mode) => guardrail.buildArgs(mode));
          const authorized: { operation: string; path: string }[] = [];
          const executed: string[] = [];
          Guardrail.prototype.authorizePath = async function (operation, path, context) {
            authorized.push({ operation, path });
            return originalAuthorize.call(this, operation, path, context);
          };
          pool.runTool = async (toolName, params, options) => {
            executed.push((params as { path: string }).path);
            return originalRun.call(pool, toolName, params, options);
          };
          const context = { hasUI: false } as ExtensionToolContext;
          const executor = { entrypoint: WORKER_ENTRYPOINT };
          try {
            const result = await executeGuardedTool(guardrail, pool, cwd, {
              id: "literal-read",
              toolName: "read",
              params: { path: `\${${variableName}}` },
              context,
              executor,
            });
            assert.deepEqual(result.content, [{ type: "text", text: "literal fixture" }]);
            await executeGuardedTool(guardrail, pool, cwd, {
              id: "literal-write",
              toolName: "write",
              params: { path: `\${${variableName}}`, content: "updated fixture" },
              context,
              executor: { entrypoint: WORKER_ENTRYPOINT },
            });
            assert.equal(readFileSync(target, "utf8"), "updated fixture");
            assert.equal(readFileSync(decoy, "utf8"), "other fixture");
            assert.deepEqual(authorized, [
              { operation: "read", path: target },
              { operation: "write", path: target },
            ]);
            assert.deepEqual(executed, [target, target]);
            const denyConfig = join(directory, "deny-backend.yaml");
            writeFileSync(denyConfig, JSON.stringify({ read: [{ allow: "*" }, { deny: target }] }));
            const denyingGuardrail = new Guardrail(cwd, denyConfig);
            await assert.rejects(
              executeGuardedTool(denyingGuardrail, pool, cwd, {
                id: "literal-deny",
                toolName: "read",
                params: { path: `\${${variableName}}` },
                context,
                executor,
              }),
              /Access denied:/,
            );
            assert.deepEqual(executed, [target, target]);
          } finally {
            pool.shutdown();
          }
        } finally {
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
        }
      },
    );
  }

  it("keeps the authorized path when the environment changes during authorization", async () => {
    const target = join(directory, "note.txt");
    process.env[variableName] = target;
    Guardrail.prototype.authorizePath = async function (operation, path, context) {
      const approval = await originalAuthorize.call(this, operation, path, context);
      process.env[variableName] = join(directory, "denied");
      return approval;
    };
    const executed: string[] = [];
    WorkerPool.prototype.runTool = async (_name, params) => {
      executed.push((params as { path: string }).path);
      return { content: [], details: {} };
    };
    const outcome = await runGuardedCall(
      tools,
      handlers,
      "write",
      {
        path: `$${variableName}`,
        content: "fixture",
      },
      { hasUI: false },
    );
    assert.equal(outcome.blocked, undefined, outcome.reason ?? "Unexpected block");
    assert.deepEqual(executed, [target]);
  });

  for (const [toolName, extraParams] of pathCases) {
    for (const value of [undefined, ""]) {
      it(`stops ${toolName} before authorization or execution for ${JSON.stringify(value)} values`, async () => {
        if (value === undefined) delete process.env[variableName];
        else process.env[variableName] = value;
        const calls: string[] = [];
        Guardrail.prototype.authorizePath = async () => {
          calls.push("authorize");
          return undefined;
        };
        Guardrail.prototype.requestWritePermission = async (path) => {
          calls.push("request");
          return { status: "denied", grantedPath: path };
        };
        WorkerPool.prototype.runTool = async () => {
          calls.push("execute");
          return { content: [], details: {} };
        };
        for (const reference of references) {
          const outcome = await runGuardedCall(
            tools,
            handlers,
            toolName,
            {
              ...extraParams,
              path: `${reference}/note.txt`,
            },
            { hasUI: false },
          );
          assert.equal(outcome.blocked, true);
          assert.match(
            outcome.reason ?? "",
            /environment variable GUARDRAIL_TEST_TOOL_PATH is undefined or empty/,
          );
          assert.deepEqual(calls, []);
        }
      });
    }

    it(`applies deny rules to the expanded path for ${toolName}`, async () => {
      const target = join(directory, "denied", "note.txt");
      process.env[variableName] = target;
      let executions = 0;
      WorkerPool.prototype.runTool = async () => {
        executions++;
        return { content: [], details: {} };
      };
      for (const reference of references) {
        const outcome = await runGuardedCall(
          tools,
          handlers,
          toolName,
          {
            ...extraParams,
            path: reference,
          },
          { hasUI: false },
        );
        assert.equal(outcome.blocked, true);
        assert.match(outcome.reason ?? "", /Access denied:/);
        assert.ok(outcome.reason?.includes(target));
      }
      assert.equal(executions, 0);
    });
  }

  for (const toolName of ["write", "ask_permission"]) {
    it(`shows the expanded path in ${toolName} approval`, async () => {
      const target = join(directory, "ask", "note.txt");
      process.env[variableName] = target;
      const prompts: string[] = [];
      const executed: string[] = [];
      const requested: string[] = [];
      Guardrail.prototype.requestWritePermission = async function (path, reason, context) {
        requested.push(path);
        return originalRequest.call(this, path, reason, context);
      };
      WorkerPool.prototype.runTool = async (_name, params) => {
        executed.push((params as { path: string }).path);
        return { content: [], details: {} };
      };
      const outcome = await runGuardedCall(
        tools,
        handlers,
        toolName,
        {
          path: `\${${variableName}}`,
          content: "fixture",
          reason: "fixture",
        },
        {
          hasUI: true,
          ui: {
            confirm: async (_title: string, message: string) => {
              prompts.push(message);
              return true;
            },
          },
        },
      );
      assert.equal(outcome.blocked, undefined, outcome.reason ?? "Unexpected block");
      assert.equal(prompts.length, 1);
      assert.ok(prompts[0]?.includes(target));
      assert.equal(prompts[0]?.includes(variableName), false);
      if (toolName === "write") assert.deepEqual(executed, [target]);
      else {
        assert.deepEqual(requested, [target]);
        assert.equal(outcome.result.details.grantedPath, target);
        assert.deepEqual(executed, []);
      }
    });
  }

  it("leaves bash command environment references for the shell", async () => {
    delete process.env[variableName];
    const command = `printf '%s' "$${variableName}"`;
    const executed: unknown[] = [];
    WorkerPool.prototype.runTool = async (_name, params) => {
      executed.push(params);
      return { content: [], details: {} };
    };
    const outcome = await runGuardedCall(tools, handlers, "bash", { command }, { hasUI: false });
    assert.equal(outcome.blocked, undefined, outcome.reason ?? "Unexpected block");
    assert.deepEqual(executed, [{ command }]);
  });
});

describe("§4 bash コマンドの実行結果", () => {
  it("deny エントリにマッチしないコマンドは前の allow エントリのまま", () => {
    assert.equal(
      resolveCommandAction(
        compiled([
          { action: "allow", pattern: "git", args: ["status"] },
          { action: "deny", pattern: "sudo", args: [] },
        ]),
        "git status --short",
      ),
      "allow",
    );
  });

  it("後の deny エントリが前の allow エントリを上書きする", () => {
    assert.equal(
      resolveCommandAction(
        compiled([
          { action: "allow", pattern: ".*", args: [] },
          { action: "deny", pattern: "sudo", args: [] },
        ]),
        "sudo ls",
      ),
      "deny",
    );
  });

  it("後の allow エントリが前の ask エントリを上書きする（systemctl 3分類）", () => {
    const entries = compiled([
      { action: "allow", pattern: ".*", args: [] },
      { action: "ask", pattern: "systemctl", args: [] },
      {
        action: "allow",
        pattern: "systemctl",
        args: ["status|list-[\\s\\S]*"],
      },
      { action: "deny", pattern: "systemctl", args: ["(reboot|poweroff|halt|shutdown)"] },
      { action: "deny", pattern: "(shutdown|reboot|poweroff|halt)", args: [] },
    ]);
    assert.equal(resolveCommandAction(entries, "systemctl status nginx"), "allow");
    assert.equal(resolveCommandAction(entries, "systemctl list-units --all"), "allow");
    assert.equal(resolveCommandAction(entries, "systemctl restart nginx"), "ask");
    assert.equal(resolveCommandAction(entries, "systemctl reboot"), "deny");
    assert.equal(resolveCommandAction(entries, "reboot"), "deny");
  });

  it(
    "ask コマンドは承認で実行される",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const confirmedCommands: string[] = [];
        await guardrail.authorizeCommand("git push origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async (_title, command) => {
              confirmedCommands.push(command);
              return true;
            },
            theme: uiTheme,
          },
        });
        assert.deepEqual(confirmedCommands, [
          `${`${highlighted("git")} ${highlighted("push")}`} origin main
matched: {"command":"git","args":["push"]}`,
        ]);
      },
    ),
  );

  it(
    "ask コマンドで Yes を選ぶと承認される",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const selectionOptions: string[][] = [];
        await guardrail.authorizeCommand("git push origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title: string, options: string[]) => {
              selectionOptions.push(options);
              return options[0];
            },
          },
        });
        assert.deepEqual(selectionOptions, [
          ["Allow once", "Allow in this turn", "Allow in this session", "No, deny (reason next)"],
        ]);
      },
    ),
  );

  it(
    "ask コマンドで No を選び理由を入力するとエラーメッセージに含まれる",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("git push origin main", {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async (_title, options) => options[options.length - 1],
              input: async () => "force push は禁止",
            },
          });
        }, /Command denied by user: git push origin main\nUser reason: force push は禁止$/);
      },
    ),
  );

  it(
    "ask コマンドで Allow in this session を選ぶと同一パターン以降は無確認で通る",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const approved = await guardrail.authorizeCommand("git push origin main", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async (_title, options) => options[2],
          },
        });
        assert.equal(approved, true);
        // A same-pattern command passes without any dialog.
        const approvedAgain = await guardrail.authorizeCommand("git push origin develop", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => {
              throw new Error("unexpected dialog");
            },
            select: async () => {
              throw new Error("unexpected dialog");
            },
          },
        });
        assert.equal(approvedAgain, true);
      },
    ),
  );

  it(
    "ask コマンドの選択をキャンセルしたら理由入力のキャンセル後に理由なしで拒否される",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        let inputCalled = false;
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("git push origin main", {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async () => undefined,
              input: async () => {
                inputCalled = true;
                return undefined;
              },
            },
          });
        }, /Command denied by user: git push origin main$/);
        assert.equal(inputCalled, true);
      },
    ),
  );

  it(
    "select 非対応 UI のコマンド拒否で入力した理由はエラーメッセージに含まれる",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("git push origin main", {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => false,
              input: async () => "公開は承認後にして",
            },
          });
        }, /Command denied by user: git push origin main\nUser reason: 公開は承認後にして$/);
      },
    ),
  );

  it(
    "deny コマンドは許可要求なしでブロックされる",
    withGuardrail(
      `commands:
  - sudo:
      - deny: []`,
      "/cwd",
      async (guardrail) => {
        let confirmCalled = false;
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("sudo ls", {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => {
                confirmCalled = true;
                return true;
              },
            },
          });
        }, /Command denied/);
        assert.equal(confirmCalled, false);
      },
    ),
  );

  it("複合コマンド内の最も厳しいアクションを適用する", () => {
    const section = compiled([
      { action: "allow", pattern: ".*", args: [] },
      { action: "ask", pattern: "git", args: ["push"] },
      { action: "ask", pattern: "gh", args: ["pr", "create"] },
      { action: "deny", pattern: "sudo", args: [] },
    ]);
    assert.equal(
      resolveCommandAction(
        section,
        "git remote add fork https://example.test/repo.git; git remote -v | grep fork && git push -u fork feature | tail -4",
      ),
      "ask",
    );
    assert.equal(resolveCommandAction(section, "git status\ngit push -u origin main"), "ask");
    assert.equal(resolveCommandAction(section, "gh pr create --repo owner/repo 2>&1"), "ask");
    assert.equal(resolveCommandAction(section, "cat body.md | gh pr create --body-file -"), "ask");
    assert.equal(resolveCommandAction(section, "echo $(git push -u origin main)"), "ask");
    assert.equal(resolveCommandAction(section, "tee >(gh pr create --repo owner/repo)"), "ask");
    assert.equal(
      resolveCommandAction(section, "(cd /tmp && gh pr create --repo owner/repo)"),
      "ask",
    );
    assert.equal(resolveCommandAction(section, "ls; sudo reboot"), "deny");
  });

  it("heredoc 本文・コメント・クォート内の文字列をコマンドにしない", () => {
    const section = compiled([
      { action: "allow", pattern: ".*", args: [] },
      { action: "ask", pattern: "gh", args: ["pr", "create"] },
    ]);
    assert.equal(
      resolveCommandAction(section, "cat << 'EOF'\ngh pr create --repo owner/repo\nEOF"),
      "allow",
    );
    assert.equal(
      resolveCommandAction(section, "cat <<-EOF\ngh pr create --repo owner/repo\nEOF\necho done"),
      "allow",
    );
    assert.equal(resolveCommandAction(section, "echo 'gh pr create --repo owner/repo'"), "allow");
    assert.equal(
      resolveCommandAction(section, "git status # gh pr create --repo owner/repo"),
      "allow",
    );
  });

  it("env と環境変数代入の後ろにあるコマンドを照合する", () => {
    const section = compiled([
      { action: "allow", pattern: ".*", args: [] },
      { action: "ask", pattern: "git", args: ["push"] },
      { action: "ask", pattern: "gh", args: ["pr", "create"] },
    ]);
    assert.equal(
      resolveCommandAction(section, "GH_PAGER=cat gh pr create --repo owner/repo"),
      "ask",
    );
    assert.equal(resolveCommandAction(section, "env git push -u origin main"), "ask");
  });

  it("empty commands have no executable token and default to deny", () => {
    assert.equal(
      resolveCommandAction(compiled([{ action: "allow", pattern: ".*", args: [] }]), ""),
      "deny",
    );
  });

  it("ask_with_reason は deny > ask_with_reason > ask > allow の順序を適用する", () => {
    const entries = compiled([
      { action: "allow", pattern: ".*", args: [] },
      { action: "ask", pattern: "git", args: ["push"] },
      { action: "ask_with_reason", pattern: "sudo", args: [] },
    ]);
    assert.equal(resolveCommandAction(entries, "sudo reboot"), "ask_with_reason");
    assert.equal(resolveCommandAction(entries, "git push && sudo reboot"), "ask_with_reason");
    assert.equal(resolveCommandAction(entries, "git push"), "ask");
    const withDeny = [...entries, ...compiled([{ action: "deny", pattern: "mkfs", args: [] }])];
    assert.equal(resolveCommandAction(withDeny, "sudo reboot; mkfs /dev/sda"), "deny");
  });

  it(
    "ask_with_reason コマンドはダイアログを出さず理由必須で差し戻す",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      "/cwd",
      async (guardrail) => {
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("sudo reboot", {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => {
                throw new Error("unexpected dialog");
              },
            },
          });
        }, /Command requires a reason: sudo reboot\nThis command requires a reason\. Call ask_permission with this exact command and a reason; do not rewrite the command to bypass the gate\./);
      },
    ),
  );

  it(
    "ask_with_reason の承認は同一コマンドを1回だけ通す",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      "/cwd",
      async (guardrail) => {
        const outcome = await guardrail.requestCommandPermission(
          "sudo reboot",
          "to restart the hung service",
          { cwd: "/cwd", hasUI: true, ui: approvingUi },
        );
        assert.deepEqual(outcome, {
          status: "granted",
          command: "sudo reboot",
          grant: "once",
        });
        const approved = await guardrail.authorizeCommand("sudo reboot", {
          cwd: "/cwd",
          hasUI: true,
          ui: approvingUi,
        });
        assert.equal(approved, true);
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("sudo reboot", {
            cwd: "/cwd",
            hasUI: true,
            ui: approvingUi,
          });
        }, /Command requires a reason: sudo reboot/);
      },
    ),
  );

  it(
    "承認は引用の付け方の違いを同一コマンドとみなす",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      "/cwd",
      async (guardrail) => {
        await guardrail.requestCommandPermission(
          'sudo systemctl restart "foo bar"',
          "to restart the service",
          { cwd: "/cwd", hasUI: true, ui: approvingUi },
        );
        const approved = await guardrail.authorizeCommand("sudo systemctl restart 'foo bar'", {
          cwd: "/cwd",
          hasUI: true,
          ui: approvingUi,
        });
        assert.equal(approved, true);
      },
    ),
  );

  it(
    "承認済みコマンドの一部改変は再ゲートされる",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      "/cwd",
      async (guardrail) => {
        await guardrail.requestCommandPermission("sudo reboot", "to restart", {
          cwd: "/cwd",
          hasUI: true,
          ui: approvingUi,
        });
        await assert.rejects(async () => {
          await guardrail.authorizeCommand("sudo reboot now", {
            cwd: "/cwd",
            hasUI: true,
            ui: approvingUi,
          });
        }, /Command requires a reason: sudo reboot now/);
      },
    ),
  );

  it(
    "ask コマンドは事前承認の対象外",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        await assert.rejects(
          () =>
            guardrail.requestCommandPermission("git push origin main", "to publish", {
              cwd: "/cwd",
              hasUI: true,
              ui: approvingUi,
            }),
          /Command is confirmed when run via bash; no pre-approval needed: git push origin main/,
        );
      },
    ),
  );

  it(
    "ask_with_reason の許可要求は確認ダイアログを提供できない UI ではエラーになる",
    withGuardrail(
      `commands:
  - .*:
      - allow: []
  - sudo:
      - ask_with_reason: []`,
      "/cwd",
      async (guardrail) => {
        await assert.rejects(
          () =>
            guardrail.requestCommandPermission("sudo reboot", "to restart", {
              cwd: "/cwd",
              hasUI: false,
            }),
          /Access requires confirmation: sudo reboot/,
        );
      },
    ),
  );

  it("bash の説明文は許可要求の境界と理由必須ゲートを示す", async () => {
    const tool = (await captureRegisteredTools()).get("bash");
    assert.match(tool.description, /実効書き込みルールが `ask` または未設定/);
    assert.match(tool.description, /明示的な `deny` と認証情報のパスは許可できない/);
    assert.match(tool.description, /Command requires a reason/);
    assert.match(tool.description, /承認を迂回するためにコマンドを書き換えない/);
  });

  it(
    "未設定コマンドはブロックされる",
    withGuardrail("read: []\n", "/cwd", async (guardrail) => {
      await assert.rejects(async () => {
        await guardrail.authorizeCommand("rm -rf /", { cwd: "/cwd" });
      }, /Command denied/);
    }),
  );
});

describe("§2・§4 確認の直列化", () => {
  const withDialogSandbox =
    (test: (dir: string, guardrail: Guardrail) => Promise<void> | void) => async () => {
      const dir = mkdtempSync(join(tmpdir(), "guardrail-dialog-"));
      try {
        const configPath = join(dir, "config.yaml");
        writeFileSync(configPath, "read: []\nwrite: []\n");
        await test(dir, new Guardrail(dir, configPath));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

  const countOverlappingConfirmsUi = () => {
    let activeDialogCount = 0;
    let maxActiveDialogCount = 0;
    return {
      ui: {
        confirm: async () => {
          activeDialogCount++;
          maxActiveDialogCount = Math.max(maxActiveDialogCount, activeDialogCount);
          await new Promise((resolve) => setTimeout(resolve, 10));
          activeDialogCount--;
          return true;
        },
      },
      maxOverlappingDialogs: () => maxActiveDialogCount,
    };
  };

  it(
    "並行する2つのパス確認は一度に1つだけ表示する",
    withDialogSandbox(async (dir, guardrail) => {
      const { ui, maxOverlappingDialogs } = countOverlappingConfirmsUi();
      await Promise.all([
        guardrail.authorizePath("read", join(dir, "a.txt"), { cwd: dir, hasUI: true, ui }),
        guardrail.authorizePath("read", join(dir, "b.txt"), { cwd: dir, hasUI: true, ui }),
      ]);
      assert.equal(maxOverlappingDialogs(), 1);
    }),
  );

  it(
    "並行する同じパスへの確認は1回で済む",
    withDialogSandbox(async (dir, guardrail) => {
      let confirmCount = 0;
      const context = {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async () => {
            confirmCount++;
            return true;
          },
        },
      };
      await Promise.all([
        guardrail.authorizePath("read", join(dir, "same.txt"), context),
        guardrail.authorizePath("read", join(dir, "same.txt"), context),
      ]);
      assert.equal(confirmCount, 1);
    }),
  );

  it(
    "並行する2つのコマンド確認は一度に1つだけ表示する",
    withGuardrail(
      `commands:
  - git:
      - ask:
          - push`,
      "/cwd",
      async (guardrail) => {
        const { ui, maxOverlappingDialogs } = countOverlappingConfirmsUi();
        await Promise.all([
          guardrail.authorizeCommand("git push origin main", { cwd: "/cwd", hasUI: true, ui }),
          guardrail.authorizeCommand("git push origin topic", { cwd: "/cwd", hasUI: true, ui }),
        ]);
        assert.equal(maxOverlappingDialogs(), 1);
      },
    ),
  );
});

describe("§6 commands パターンの正規表現評価", () => {
  it("command and args patterns match whole tokens", () => {
    assert.equal(
      resolveCommandAction(
        compiled([{ action: "ask", pattern: "git", args: ["push"] }]),
        "git push",
      ),
      "ask",
    );
    assert.equal(
      resolveCommandAction(compiled([{ action: "ask", pattern: "push", args: [] }]), "git push"),
      "deny",
    );
  });

  it("正規表現の量指定子が使え、コマンドパターンのブレース展開はしない", () => {
    const section = compiled([{ action: "allow", pattern: "a{2}", args: [] }]);
    assert.equal(resolveCommandAction(section, "aa"), "allow");
    assert.equal(resolveCommandAction(section, "a{2}"), "deny");
    assert.equal(resolveCommandAction(section, "a2"), "deny");
  });

  it("splitCommandSegments preserves token boundaries and quoted whitespace", () => {
    assert.deepEqual(splitCommandSegments("  pi chat  "), [["pi", "chat"]]);
    assert.deepEqual(splitCommandSegments("env '  pi chat  '"), [["  pi chat  "]]);
  });

  it("セグメント先頭アンカーは引用符内のパイプ+コマンド名に誤マッチしない", () => {
    const section = compiled([
      { action: "allow", pattern: ".*", args: [] },
      { action: "ask", pattern: "pi", args: [] },
    ]);
    assert.equal(resolveCommandAction(section, "rtk grep -n 'a\\|pi b' x.md"), "allow");
    assert.equal(resolveCommandAction(section, "cat x | pi 'sum'"), "ask");
    assert.equal(resolveCommandAction(section, "cat x|pi 'sum'"), "ask");
  });

  it("無効な正規表現パターンだけが無視され、無効パターンとして報告される", () => {
    const { entries, invalidPatterns } = compileCommandRuleEntries([
      { action: "allow", pattern: "*", args: [] },
      { action: "ask", pattern: "git", args: ["push"] },
      { action: "ask", pattern: "[unclosed", args: [] },
    ]);
    assert.deepEqual(invalidPatterns, [
      JSON.stringify({ command: "*", args: [] }),
      JSON.stringify({ command: "[unclosed", args: [] }),
    ]);
    assert.equal(resolveCommandAction(entries, "git push origin main"), "ask");
  });

  it("Guardrail は無効パターンを重複なしで列挙し、有効なエントリは動く", async () => {
    await withGuardrail(
      `commands:
  - "*":
      - allow: []
      - allow: []
  - sudo:
      - deny: []`,
      "/cwd",
      async (guardrail) => {
        assert.deepEqual(guardrail.invalidCommandPatterns, [
          JSON.stringify({ command: "*", args: [] }),
        ]);
        await assert.rejects(
          async () =>
            guardrail.authorizeCommand("sudo ls", {
              cwd: "/cwd",
              hasUI: true,
              ui: { confirm: async () => true },
            }),
          /Command denied/,
        );
      },
    )();
  });

  it("session_start で無効パターンを warning で列挙する", () => {
    const notifications = runSessionStart(
      'commands:\n  - "*":\n      - allow: []\n  - sudo:\n      - deny: []\n',
    );
    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]!.level, "warning");
    assert.ok(
      notifications[0]!.message.includes("command") && notifications[0]!.message.includes("*"),
      notifications[0]!.message,
    );
  });

  it("無効パターンがなければ session_start で通知しない", () => {
    const notifications = runSessionStart(`commands:
  - sudo:
      - deny: []`);
    assert.deepEqual(notifications, []);
  });
});

describe("§6 設定", () => {
  it("全セクションを読み込む", () => {
    const config = parseGuardrailConfig(`read:
  - allow: "*"
write:
  - allow: .
  - deny: "**/.env"
credentials:
  - ~/.ssh
commands:
  - git:
      - allow:
          - status
  - sudo:
      - deny: []`);
    assert.deepEqual(config.read, [{ action: "allow", patterns: ["*"] }]);
    assert.deepEqual(config.write, [
      { action: "allow", patterns: ["."] },
      { action: "deny", patterns: ["**/.env"] },
    ]);
    assert.deepEqual(config.credentials, ["~/.ssh"]);
    assert.deepEqual(config.commands, [
      { action: "allow", pattern: "git", args: ["status"] },
      { action: "deny", pattern: "sudo", args: [] },
    ]);
  });

  it("各ファミリーは単一のコマンドパターンを宣言する", () => {
    const config = parseGuardrailConfig(`commands:
  - git:
      - ask:
          - push
  - gh:
      - ask:
          - pr
          - create`);
    assert.deepEqual(config.commands, [
      { action: "ask", pattern: "git", args: ["push"] },
      { action: "ask", pattern: "gh", args: ["pr", "create"] },
    ]);
  });

  it("path pattern lists and credentials reject non-strings and unknown sections are errors", () => {
    assert.throws(() => parseGuardrailConfig("commands: [{allow: [{command: ls}, 1, null]}]"));
    assert.throws(() => parseGuardrailConfig('read: [{allow: ["*", 2]}]'));
    assert.throws(() => parseGuardrailConfig("credentials: [~/.ssh, 1]\n"));
    assert.throws(() =>
      parseGuardrailConfig('read: [{allow: "*"}]\ncommand: [{allow: {command: ls}}]\n'),
    );
    const config = parseGuardrailConfig('read: [{allow: "*"}]');
    assert.deepEqual(config.read, [{ action: "allow", patterns: ["*"] }]);
  });

  it("commands は ask_with_reason を読み込む", () => {
    const config = parseGuardrailConfig(`commands:
  - sudo:
      - ask_with_reason: []
  - chmod:
      - ask_with_reason:
          - -R`);
    assert.deepEqual(config.commands, [
      { action: "ask_with_reason", pattern: "sudo", args: [] },
      { action: "ask_with_reason", pattern: "chmod", args: ["-R"] },
    ]);
  });

  it("read と write で ask_with_reason は設定エラーになる", () => {
    assert.throws(() => parseGuardrailConfig("read:\n  - {ask_with_reason: ~/.ssh}\n"));
    assert.throws(() => parseGuardrailConfig("write:\n  - {ask_with_reason: /tmp}\n"));
  });

  it("記法を満たさない config は throw する", () => {
    assert.throws(() => parseGuardrailConfig('read:\n  allow: ["."]\n'));
    assert.throws(() => parseGuardrailConfig('read:\n  - {allow: ".", deny: "x"}\n'));
    assert.throws(() => parseGuardrailConfig('read:\n  - {permit: "."}\n'));
    assert.throws(() => parseGuardrailConfig("read:\n  - {allow: 1}\n"));
  });

  it("記法を満たさない config では Guardrail の構築が失敗する", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "guardrail-test-"));
    try {
      const configPath = join(tempDir, "config.yaml");
      writeFileSync(configPath, 'read:\n  allow: ["."]\n');
      assert.throws(
        () => new Guardrail("/cwd", configPath),
        (error: unknown) =>
          error instanceof Error &&
          error.message ===
            `guardrails.yaml (${configPath}): guardrail config schema violation: /read must be array`,
      );
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("config が存在しなければ Guardrail の構築が失敗する", () => {
    const configPath = join(tmpdir(), "guardrail-missing-config", "guardrails.yaml");
    assert.throws(() => new Guardrail("/cwd", configPath), /ENOENT/);
  });
});

describe("§6.1 bind とパスの実在保証", () => {
  const withGuardrailDir =
    (test: (dir: string, configPath: string) => Promise<void> | void) => async () => {
      const dir = mkdtempSync(join(tmpdir(), "guardrail-bind-"));
      try {
        const configPath = join(dir, "config.yaml");
        writeFileSync(configPath, "");
        await test(dir, configPath);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

  it(
    "write.allow の固定パスは起動時に作成される",
    withGuardrailDir(async (dir, configPath) => {
      const targetDir = join(dir, "made", "dir");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: targetDir }] }));
      new Guardrail("/cwd", configPath);
      assert.equal(existsSync(targetDir), true);
    }),
  );

  it(
    "実在保証に失敗した write の動的許可は bind 対象に追加しない",
    withGuardrailDir(async (dir, configPath) => {
      writeFileSync(configPath, 'read:\n  - {allow: "*"}\nwrite: []\n');
      const guardrail = new Guardrail(dir, configPath);
      const failedGrantPath = join(dir, "uncreated", "file.txt");
      let confirmationCount = 0;
      const context = {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async (_title: string, _message: string) => {
            confirmationCount++;
            return true;
          },
        },
      };
      const mutableGuardrail = guardrail as unknown as { ensureGrantPathExists: () => void };
      mutableGuardrail.ensureGrantPathExists = () => {
        throw new Error("grant path unavailable");
      };

      await assert.rejects(
        () => guardrail.authorizePath("write", failedGrantPath, context),
        /grant path unavailable/,
      );
      await assert.rejects(
        () => guardrail.authorizePath("write", failedGrantPath, context),
        /grant path unavailable/,
      );
      assert.equal(confirmationCount, 2);
      assert.equal(guardrail.buildArgs("fs").includes(failedGrantPath), false);
    }),
  );

  it(
    "fs モードは deny ディレクトリを空ディレクトリで隠す",
    withGuardrailDir((dir, configPath) => {
      const secretDir = join(dir, "secret-dir");
      mkdirSync(secretDir);
      writeFileSync(configPath, JSON.stringify({ read: [{ deny: secretDir }] }));
      const args = new Guardrail("/cwd", configPath).buildArgs("fs");
      const tmpfsAt = args.indexOf(secretDir);
      assert.deepEqual(args.slice(tmpfsAt - 1, tmpfsAt + 1), ["--tmpfs", secretDir]);
    }),
  );

  it(
    "fs モードは後勝ちで allow が確定したパスも deny 宣言されていれば隠す",
    withGuardrailDir((dir, configPath) => {
      const secretDir = join(dir, "secret-dir");
      mkdirSync(secretDir);
      writeFileSync(
        configPath,
        JSON.stringify({ read: [{ deny: secretDir }, { allow: secretDir }] }),
      );
      const args = new Guardrail("/cwd", configPath).buildArgs("fs");
      // The allow entry adds --ro-bind-try first, but the deny-declared mask
      // (--tmpfs) mounts later in bwrap args and therefore hides the content.
      const tmpfsAt = args.lastIndexOf(secretDir);
      assert.deepEqual(args.slice(tmpfsAt - 1, tmpfsAt + 1), ["--tmpfs", secretDir]);
    }),
  );

  it(
    "fs モードは deny ファイルを空ファイルで隠す",
    withGuardrailDir((dir, configPath) => {
      const secretFile = join(dir, "secret.txt");
      writeFileSync(secretFile, "secret");
      writeFileSync(configPath, JSON.stringify({ read: [{ deny: secretFile }] }));
      const args = new Guardrail("/cwd", configPath).buildArgs("fs");
      const maskAt = args.indexOf(secretFile);
      assert.deepEqual(args.slice(maskAt - 2, maskAt + 1), [
        "--ro-bind-try",
        "/dev/null",
        secretFile,
      ]);
    }),
  );

  it(
    "fs モードは credentials パスを空ファイルで隠す",
    withGuardrailDir((dir, configPath) => {
      const credentialFile = join(dir, "cred.txt");
      writeFileSync(credentialFile, "token");
      writeFileSync(configPath, JSON.stringify({ credentials: [credentialFile] }));
      const args = new Guardrail("/cwd", configPath).buildArgs("fs");
      const maskAt = args.indexOf(credentialFile);
      assert.deepEqual(args.slice(maskAt - 2, maskAt + 1), [
        "--ro-bind-try",
        "/dev/null",
        credentialFile,
      ]);
    }),
  );

  it(
    "bash モードは credentials パスを実体として read-only bind し隠蔽しない",
    withGuardrailDir((dir, configPath) => {
      const credentialFile = join(dir, "cred.txt");
      writeFileSync(credentialFile, "token");
      writeFileSync(configPath, JSON.stringify({ credentials: [credentialFile] }));
      const args = new Guardrail("/cwd", configPath).buildArgs("bash");
      const bindAt = args.indexOf(credentialFile);
      assert.deepEqual(args.slice(bindAt - 1, bindAt + 1), ["--ro-bind-try", credentialFile]);
      assert.equal(args.includes("--tmpfs"), false);
      assert.equal(args.includes("/dev/null"), false);
    }),
  );

  it(
    "bash モードは write の deny に確定したパスを書き込み可能 bind より後に read-only bind する",
    withGuardrailDir((dir, configPath) => {
      const protectedFile = join(dir, "protected.txt");
      writeFileSync(protectedFile, "config");
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ allow: dir }, { deny: protectedFile }] }),
      );
      const args = new Guardrail("/cwd", configPath).buildArgs("bash");
      const writableBindAt = args.indexOf(dir);
      assert.deepEqual(args.slice(writableBindAt - 1, writableBindAt + 2), [
        "--bind-try",
        dir,
        dir,
      ]);
      const roBindAt = args.indexOf(protectedFile);
      assert.deepEqual(args.slice(roBindAt - 1, roBindAt + 1), ["--ro-bind-try", protectedFile]);
      assert.ok(roBindAt > writableBindAt, "deny re-bind must mount after the writable bind");
    }),
  );

  it(
    "fs モードは write の deny パスを bind し直さない",
    withGuardrailDir((dir, configPath) => {
      const protectedFile = join(dir, "protected.txt");
      writeFileSync(protectedFile, "config");
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ allow: dir }, { deny: protectedFile }] }),
      );
      const args = new Guardrail("/cwd", configPath).buildArgs("fs");
      assert.equal(args.includes(protectedFile), false);
    }),
  );

  it(
    "後勝ちで allow が確定したパスは read-only bind し直さない",
    withGuardrailDir((dir, configPath) => {
      const allowedFile = join(dir, "allowed.txt");
      writeFileSync(allowedFile, "x");
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ deny: allowedFile }, { allow: allowedFile }] }),
      );
      const args = new Guardrail("/cwd", configPath).buildArgs("bash");
      const bindAt = args.indexOf(allowedFile);
      assert.deepEqual(args.slice(bindAt - 1, bindAt + 2), [
        "--bind-try",
        allowedFile,
        allowedFile,
      ]);
      assert.equal(args.indexOf(allowedFile, bindAt + 2), -1, "no read-only re-bind after allow");
    }),
  );

  it(
    "書き込み可能 bind の対象外にある deny パスは bind しない",
    withGuardrailDir((dir, configPath) => {
      const deniedFile = join(dir, "denied.txt");
      writeFileSync(deniedFile, "x");
      writeFileSync(configPath, JSON.stringify({ write: [{ deny: deniedFile }] }));
      const args = new Guardrail("/cwd", configPath).buildArgs("bash");
      assert.equal(args.includes("--bind-try"), false);
      assert.equal(args.includes(deniedFile), false);
    }),
  );

  it(
    "同一パスを allow から deny へ上書きしたときは書き込み可能 bind しない",
    withGuardrailDir((dir, configPath) => {
      const file = join(dir, "same.txt");
      writeFileSync(file, "x");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: file }, { deny: file }] }));
      const args = new Guardrail("/cwd", configPath).buildArgs("bash");
      // The file resolves to deny (§3 last-match-wins), so it never becomes a
      // writable bind; no writable ancestor exists, so no read-only re-bind
      // is needed either — bash and fs tools agree it is not writable.
      assert.equal(args.includes("--bind-try"), false);
      assert.equal(args.includes(file), false);
    }),
  );

  it(
    "後勝ちで deny に確定した allow 宣言パスは書き込み可能 bind しない",
    withGuardrailDir(async (dir, configPath) => {
      const childDir = join(dir, "x", "y");
      mkdirSync(childDir, { recursive: true });
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ allow: childDir }, { deny: join(dir, "x") }] }),
      );
      const guardrail = new Guardrail("/cwd", configPath);
      // fs tools deny the child write (the later deny of the parent wins) …
      await assert.rejects(
        () => guardrail.authorizePath("write", join(childDir, "new.txt"), { cwd: "/cwd" }),
        /Access denied/,
      );
      // … and the bash sandbox mounts no writable bind for it either.
      const args = guardrail.buildArgs("bash");
      assert.equal(args.includes("--bind-try"), false);
      assert.equal(args.includes(childDir), false);
      assert.equal(args.includes(join(dir, "x")), false);
    }),
  );

  it(
    "後勝ちで deny に確定したパスは起動時に作成しない",
    withGuardrailDir((dir, configPath) => {
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ allow: join(dir, "x", "y") }, { deny: join(dir, "x") }] }),
      );
      new Guardrail("/cwd", configPath);
      assert.equal(existsSync(join(dir, "x", "y")), false);
    }),
  );

  it(
    "ask に確定したパスを書き込み可能 bind より後に read-only bind する",
    withGuardrailDir(async (dir, configPath) => {
      const askedFile = join(dir, "asked.txt");
      writeFileSync(askedFile, "x");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: dir }, { ask: askedFile }] }));
      const guardrail = new Guardrail("/cwd", configPath);
      // fs tools ask before the child write (no UI here, so confirmation
      // throws) …
      await assert.rejects(
        () => guardrail.authorizePath("write", askedFile, { cwd: "/cwd" }),
        /Access requires confirmation/,
      );
      // … and the bash sandbox keeps it read-only behind the allowed parent.
      const args = guardrail.buildArgs("bash");
      const writableBindAt = args.indexOf(dir);
      assert.deepEqual(args.slice(writableBindAt - 1, writableBindAt + 2), [
        "--bind-try",
        dir,
        dir,
      ]);
      const roBindAt = args.indexOf(askedFile);
      assert.deepEqual(args.slice(roBindAt - 1, roBindAt + 1), ["--ro-bind-try", askedFile]);
      assert.ok(roBindAt > writableBindAt, "ask re-bind must mount after the writable bind");
    }),
  );

  it(
    "keeps an approved ask path writable in the bash sandbox",
    withGuardrailDir(async (dir, configPath) => {
      const askedFile = join(dir, "asked.txt");
      writeFileSync(askedFile, "x");
      writeFileSync(
        configPath,
        JSON.stringify({ read: [{ allow: "*" }], write: [{ allow: dir }, { ask: askedFile }] }),
      );
      const guardrail = new Guardrail(dir, configPath);
      await guardrail.authorizePath("write", askedFile, {
        cwd: dir,
        hasUI: true,
        ui: {
          confirm: async () => false,
          select: async (_title, options) => options[0],
        },
      });
      const args = guardrail.buildArgs("bash");
      const grantBindAt = args.indexOf(askedFile);
      assert.deepEqual(args.slice(grantBindAt - 1, grantBindAt + 2), [
        "--bind-try",
        askedFile,
        askedFile,
      ]);
      assert.equal(args.indexOf(askedFile, grantBindAt + 2), -1);
    }),
  );

  it(
    "動的許可の配下でも write の deny パスは read-only bind する",
    withGuardrailDir(async (dir, configPath) => {
      const protectedFile = join(dir, "protected.txt");
      writeFileSync(protectedFile, "x");
      writeFileSync(
        configPath,
        JSON.stringify({ read: [{ allow: "*" }], write: [{ deny: protectedFile }] }),
      );
      const guardrail = new Guardrail(dir, configPath);
      await guardrail.authorizePath("write", join(dir, "note.txt"), {
        cwd: dir,
        hasUI: true,
        ui: { confirm: async () => true, select: async (_title, options) => options[1] },
      });
      const args = guardrail.buildArgs("bash");
      const grantBindAt = args.indexOf(dir);
      assert.deepEqual(args.slice(grantBindAt - 1, grantBindAt + 2), ["--bind-try", dir, dir]);
      const roBindAt = args.indexOf(protectedFile);
      assert.deepEqual(args.slice(roBindAt - 1, roBindAt + 1), ["--ro-bind-try", protectedFile]);
      assert.ok(roBindAt > grantBindAt, "deny re-bind must mount after the dynamic grant bind");
    }),
  );

  it(
    "write の glob deny は展開先を実体として read-only bind する",
    withGuardrailDir((dir, configPath) => {
      writeFileSync(join(dir, "a.yaml"), "x");
      writeFileSync(join(dir, "b.txt"), "x");
      writeFileSync(
        configPath,
        JSON.stringify({ write: [{ allow: dir }, { deny: join(dir, "*.yaml") }] }),
      );
      const args = new Guardrail("/cwd", configPath).buildArgs("bash");
      const yamlFile = join(dir, "a.yaml");
      const roBindAt = args.indexOf(yamlFile);
      assert.deepEqual(args.slice(roBindAt - 1, roBindAt + 1), ["--ro-bind-try", yamlFile]);
      assert.equal(args.includes(join(dir, "b.txt")), false);
    }),
  );

  it(
    'read.allow "*" はルート全体を read-only bind する',
    withGuardrailDir((_dir, configPath) => {
      writeFileSync(configPath, `read:\n  - {allow: "*"}\n`);
      const args = new Guardrail("/cwd", configPath).buildArgs("fs");
      const rootBindAt = args.indexOf("/");
      assert.deepEqual(args.slice(rootBindAt - 1, rootBindAt + 2), ["--ro-bind", "/", "/"]);
      const procMountAt = args.indexOf("--proc");
      assert.ok(
        procMountAt > rootBindAt,
        "the fresh proc mount must remain visible over the root bind",
      );
      assert.deepEqual(args.slice(procMountAt, procMountAt + 2), ["--proc", "/proc"]);
    }),
  );

  it(
    "bash sandbox は WSL の GPU デバイスを dev bind する",
    withGuardrailDir((_dir, configPath) => {
      writeFileSync(configPath, `read:\n  - {allow: "*"}\n`);
      const guardrail = new Guardrail("/cwd", configPath);
      const bashArgs = guardrail.buildArgs("bash");
      const devAt = bashArgs.indexOf("--dev");
      assert.deepEqual(bashArgs.slice(devAt, devAt + 8), [
        "--dev",
        "/dev",
        "--dev-bind-try",
        "/dev/dxg",
        "/dev/dxg",
        "--dev-bind-try",
        "/dev/dri",
        "/dev/dri",
      ]);
      const fsArgs = guardrail.buildArgs("fs");
      assert.equal(fsArgs.includes("/dev/dxg"), false);
      assert.equal(fsArgs.includes("/dev/dri"), false);
    }),
  );

  it(
    "cwd の read-only bind は write.allow の writable bind より前に出る",
    withGuardrailDir((dir, configPath) => {
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: dir }] }));
      const args = new Guardrail(dir, configPath).buildArgs("fs");
      const roBindAt = args.indexOf(dir);
      assert.deepEqual(args.slice(roBindAt - 1, roBindAt + 1), ["--ro-bind-try", dir]);
      const writableBindAt = args.indexOf(dir, roBindAt + 2);
      assert.deepEqual(args.slice(writableBindAt - 1, writableBindAt + 1), ["--bind-try", dir]);
      assert.ok(writableBindAt > roBindAt, "writable bind must mount after the cwd read-only bind");
      assert.equal(
        args.indexOf("--ro-bind-try", writableBindAt),
        -1,
        "no read-only bind may shadow the writable bind",
      );
    }),
  );

  it("cwd の read-only bind は write の動的許可より前に出る", async () => {
    const dir = mkdtempSync(join(tmpdir(), "guardrail-bind-"));
    try {
      const configPath = join(dir, "config.yaml");
      writeFileSync(configPath, "write: []\n");
      const guardrail = new Guardrail(dir, configPath);
      await guardrail.authorizePath("write", join(dir, "note.txt"), {
        cwd: dir,
        hasUI: true,
        ui: { confirm: async () => true },
      });
      const args = guardrail.buildArgs("fs");
      const roBindAt = args.indexOf(dir);
      assert.deepEqual(args.slice(roBindAt - 1, roBindAt + 1), ["--ro-bind-try", dir]);
      const notePath = join(dir, "note.txt");
      const grantBindAt = args.indexOf(notePath);
      assert.deepEqual(args.slice(grantBindAt - 1, grantBindAt + 1), ["--bind-try", notePath]);
      assert.ok(grantBindAt > roBindAt, "dynamic grant must mount after the cwd read-only bind");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("§7 bash の stderr 逐次表示", () => {
  it("stderr 行を onUpdate へ逐次流し、最終結果は完了時に一度に返る", async () => {
    // Simulate a slow worker: it answers progress lines with delays and the
    // response envelope only at completion. runTool and the bash execute stay real.
    const script = `
      import { createInterface } from "node:readline";
      import { setTimeout as delay } from "node:timers/promises";
      const lines = createInterface({ input: process.stdin });
      for await (const line of lines) {
        const { id } = JSON.parse(line);
        console.log(JSON.stringify({ id, stderr: "one" }));
        await delay(300);
        console.log(JSON.stringify({ id, stderr: "partial" }));
        await delay(300);
        console.log(JSON.stringify({ id, stderr: "two" }));
        const result = { content: [{ type: "text", text: "final output" }], details: {} };
        console.log(JSON.stringify({ id, ok: true, result }));
        break;
      }
    `;
    const restore = stubWorkerLaunch(() => ({ command: process.execPath, args: ["-e", script] }));
    try {
      const updates: { text: string; at: number }[] = [];
      const result = await (
        await captureRegisteredTools()
      )
        .get("bash")
        .execute(
          "t",
          { command: "simulated slow command" },
          undefined,
          (partial: any) => updates.push({ text: partial.content[0]?.text ?? "", at: Date.now() }),
          { hasUI: false },
        );
      assert.deepEqual(
        updates.map((update) => update.text),
        ["one", "partial", "two"],
      );
      assert.ok(
        updates[2]!.at - updates[0]!.at >= 200,
        `stderr lines must stream during execution (gap: ${updates[2]!.at - updates[0]!.at}ms)`,
      );
      assert.equal(result.content[0].text, "final output");
    } finally {
      restore();
    }
  });

  it("実行中の表示は直近の stderr 行、無ければ Running... になる", () => {
    const renderPartial = (result: unknown): string =>
      renderersOf("bash")!.renderResult!(result, { isPartial: true }, plainTheme, {})
        .render(200)
        .join("\\n")
        .trimEnd();
    assert.equal(renderPartial({ content: [] }), "Running...");
    assert.equal(renderPartial({ content: [{ type: "text", text: "one" }] }), "one");
  });

  it("実コマンドの stderr が行単位で onUpdate へ流れ、最終結果は envelope から一度に返る", async () => {
    // Full chain without bwrap (unavailable in every test environment): launch
    // the real worker directly, keeping runTool, execute, and the protocol real.
    // Inside the worker the bash operations pass the command's stderr to the
    // progress messages line by line, so stderr reaches onUpdate only through
    // them.
    const restore = stubWorkerLaunch(() => ({
      command: "bun",
      args: [WORKER_ENTRYPOINT, "--worker"],
    }));
    try {
      // Delayed stderr with a multibyte line split across two chunks, an empty
      // line, and a trailing partial line without a newline.
      const updates: { text: string; at: number }[] = [];
      const result = await (await captureRegisteredTools()).get("bash").execute(
        "t",
        {
          command:
            "echo first >&2; sleep 0.3; printf '進' >&2; sleep 0.15; printf '行中\\n' >&2; printf '\\n' >&2; echo done; printf 'tail' >&2",
        },
        undefined,
        (partial: any) => updates.push({ text: partial.content[0]?.text ?? "", at: Date.now() }),
        { hasUI: false },
      );
      assert.deepEqual(
        updates.map((update) => update.text),
        ["first", "進行中"],
      );
      assert.ok(
        updates[1]!.at - updates[0]!.at >= 200,
        `stderr lines must stream during execution (gap: ${updates[1]!.at - updates[0]!.at}ms)`,
      );
      // pi's accumulator interleaves stdout and stderr chunks in arrival
      // order, so characters of a stderr line may be separated by stdout in
      // the final text (e.g. "進done\n行中"); assert per-character presence
      // for the result and keep the reassembly check on onUpdate, which sees
      // the stderr stream alone.
      const finalText = result.content[0].text;
      assert.ok(finalText.includes("done"), `stdout missing from result: ${finalText}`);
      assert.ok(finalText.includes("first"), `stderr missing from result: ${finalText}`);
      assert.ok(finalText.includes("進"), `split multibyte broken in result: ${finalText}`);
      assert.ok(finalText.includes("行中"), `split multibyte broken in result: ${finalText}`);
      assert.ok(finalText.includes("tail"), `partial tail missing from result: ${finalText}`);
    } finally {
      restore();
    }
  });
});

describe("§7 concurrent sandbox execution", () => {
  const executor = { entrypoint: WORKER_ENTRYPOINT };

  it(
    "does not start a request cancelled while authorization is pending",
    withTempDirectory(async (directory) => {
      const config = join(directory, "config.yaml");
      writeFileSync(config, "commands:\n  - echo:\n      - allow: []\n");
      const api = createGuardrailsAPI(
        { events: createEventBus(), registerTool() {}, on() {} } as unknown as ExtensionAPI,
        { configPath: config },
      );
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const controller = new AbortController();
      const originalAuthorize = Guardrail.prototype.authorizeCommand;
      let launches = 0;
      const restore = stubWorkerLaunch(() => {
        launches++;
        return { command: "bun", args: [WORKER_ENTRYPOINT, "--worker"] };
      });
      Guardrail.prototype.authorizeCommand = async function (...args) {
        entered.resolve();
        await release.promise;
        return originalAuthorize.apply(this, args);
      };
      try {
        const request = api.execute({
          id: "cancel-during-authorization",
          toolName: "bash",
          params: { command: "echo late" },
          signal: controller.signal,
          executor,
          context: { hasUI: false } as ExtensionToolContext,
        });
        const rejected = assert.rejects(request, /cancelled during authorization/);
        await entered.promise;
        controller.abort(new Error("cancelled during authorization"));
        release.resolve();
        await rejected;
        assert.equal(launches, 0);
      } finally {
        release.resolve();
        Guardrail.prototype.authorizeCommand = originalAuthorize;
        restore();
      }
    }),
  );

  for (const toolName of ["bash", "write"]) {
    it(
      `does not start ${toolName} after shutdown during approval`,
      withTempDirectory(async (directory) => {
        const target = join(directory, "late.txt");
        const configPath = join(directory, "config.yaml");
        writeFileSync(
          configPath,
          JSON.stringify({
            write: [{ ask: target }],
            commands: [{ echo: [{ ask: [] }] }],
          }),
        );
        const api = createGuardrailsAPI({ registerTool() {}, on() {} } as unknown as ExtensionAPI, {
          configPath,
        });
        const entered = Promise.withResolvers<void>();
        const decision = Promise.withResolvers<boolean>();
        let launches = 0;
        const restore = stubWorkerLaunch(() => {
          launches++;
          throw new Error("Unexpected worker launch after shutdown");
        });
        try {
          const request = api.execute({
            id: "late-approval",
            toolName,
            params:
              toolName === "bash" ? { command: "echo late" } : { path: target, content: "late" },
            executor,
            context: {
              hasUI: true,
              model: undefined,
              thinkingLevel: "off",
              ui: {
                async confirm() {
                  entered.resolve();
                  return decision.promise;
                },
              },
            },
          });
          await Promise.race([entered.promise, request]);
          api.shutdown();
          decision.resolve(true);
          await assert.rejects(request, /guardrails API is no longer active/);
          assert.equal(launches, 0);
          assert.equal(existsSync(target), false);
        } finally {
          api.shutdown();
          decision.resolve(false);
          restore();
        }
      }),
    );
  }

  it(
    "hands all API requests to the worker before any of them finishes",
    withTempDirectory(async (directory) => {
      const config = join(directory, "config.yaml");
      writeFileSync(config, JSON.stringify({ write: [{ allow: directory }] }));
      const api = createGuardrailsAPI(
        {
          events: createEventBus(),
          registerTool() {},
          on() {},
        } as unknown as ExtensionAPI,
        { configPath: config },
      );
      const log = join(directory, "arrivals.log");
      const releasePath = join(directory, "release");
      const script = `
        import { appendFileSync, existsSync } from "node:fs";
        import { createInterface } from "node:readline";
        import { setTimeout as delay } from "node:timers/promises";
        const lines = createInterface({ input: process.stdin });
        lines.on("line", async (line) => {
          const { id } = JSON.parse(line);
          appendFileSync(${JSON.stringify(log)}, line + "\\n");
          while (!existsSync(${JSON.stringify(releasePath)})) await delay(20);
          const result = { content: [{ type: "text", text: "done" }], details: {} };
          console.log(JSON.stringify({ id, ok: true, result }));
        });
      `;
      let launches = 0;
      const restore = stubWorkerLaunch(() => {
        launches++;
        return { command: process.execPath, args: ["-e", script] };
      });
      const requests: ReturnType<typeof api.execute>[] = [];
      try {
        requests.push(
          ...Array.from({ length: 8 }, (_, index) =>
            api.execute({
              id: `parallel-${index}`,
              toolName: "write",
              params: { path: join(directory, `output-${index}.txt`), content: "fixture" },
              executor,
              context: { hasUI: false } as ExtensionToolContext,
            }),
          ),
        );
        const deadline = Date.now() + 8_000;
        while (!existsSync(log) || readFileSync(log, "utf8").trim().split("\n").length < 8) {
          assert.ok(Date.now() < deadline, "API requests waited for another request to finish");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        assert.equal(launches, 1, "all requests share one worker");
        writeFileSync(releasePath, "release");
        const results = await Promise.all(requests);
        assert.equal(results.length, 8);
        for (const result of results)
          assert.deepEqual(result.content, [{ type: "text", text: "done" }]);
      } finally {
        writeFileSync(releasePath, "release");
        await Promise.allSettled(requests);
        api.shutdown();
        restore();
      }
    }),
  );
});

describe("§8 表示", () => {
  it("read の成功サマリーは画像のとき image input、エラーは先頭3行", () => {
    const summary = renderersOf("read")!.renderResult!(
      { content: [{ type: "image", data: "aGk=", mimeType: "image/png" }] },
      { isPartial: false },
      plainTheme,
      { isError: false, args: {} },
    )
      .render(200)
      .join("\n")
      .trimEnd();
    assert.equal(summary, "image input");

    const errorResult = {
      content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4\n" }],
    };
    const renderedError = renderersOf("read")!.renderResult!(
      errorResult,
      { isPartial: false },
      plainTheme,
      {
        isError: true,
        args: {},
      },
    )
      .render(200)
      .map((line: string) => line.trimEnd())
      .join("\n");
    assert.equal(renderedError, "line 1\nline 2\nline 3\n…");
  });

  it("main agent の fs ツールは作業ディレクトリ内外でパスを表示し分ける", () => {
    const workspacePath = join(process.cwd(), "src", "a.ts");
    const parentPath = resolve(process.cwd(), "..", "README.md");
    const renderedCalls = [
      renderToolCall("read", { path: workspacePath }),
      renderToolCall("write", { path: parentPath, content: "" }),
      renderToolCall("edit", { path: workspacePath, edits: [] }),
    ];
    const displayedParentPath = parentPath.startsWith(`${homedir()}${sep}`)
      ? `~${parentPath.slice(homedir().length)}`
      : parentPath;
    assert.deepEqual(renderedCalls, [
      `read ./${join("src", "a.ts")}`,
      `write ${displayedParentPath}`,
      `edit ./${join("src", "a.ts")}`,
    ]);
  });

  it("all built-in tool errors show only the first three lines", () => {
    const errorResult = {
      content: [{ type: "text", text: "line 1\nline 2\nline 3\nline 4" }],
    };
    const expectedError = "line 1\nline 2\nline 3\n…";

    for (const toolName of [
      "ask_permission",
      "bash",
      "edit",
      "find",
      "grep",
      "ls",
      "read",
      "write",
    ]) {
      const renderedError = renderersOf(toolName)!.renderResult!(
        errorResult,
        { isPartial: false },
        plainTheme,
        {
          isError: true,
          args: {},
        },
      )
        .render(200)
        .map((line: string) => line.trimEnd())
        .join("\n");
      assert.equal(renderedError, expectedError);
    }
  });

  it("errors with exactly three lines do not show an ellipsis", () => {
    const errorResult = {
      content: [{ type: "text", text: "line 1\nline 2\nline 3\n" }],
    };

    const renderedError = renderersOf("read")!.renderResult!(
      errorResult,
      { isPartial: false },
      plainTheme,
      {
        isError: true,
        args: {},
      },
    )
      .render(200)
      .map((line: string) => line.trimEnd())
      .join("\n");
    assert.equal(renderedError, "line 1\nline 2\nline 3");
  });

  it("長いコマンドを300文字に切り詰める", () => {
    const longCommand = "a".repeat(COMMAND_PREVIEW_LIMIT + 1);
    assert.equal(truncateText(longCommand).length, COMMAND_PREVIEW_LIMIT);
  });

  it("実行時間を秒の小数一桁で表示する", () => {
    assert.equal(formatDuration(1200), "1.2s");
  });

  it("結果テキストの末尾改行を除いて行数を数える", () => {
    assert.equal(countResultLines("a\nb\n"), 2);
  });

  it("バイト数を適切な単位で表示する", () => {
    assert.equal(formatSize(1536), "1.5KB");
  });

  it("grep のマッチ行を context 行と区別して数える", () => {
    const grepOutputWithOneMatch = ["a.txt-1- before", "a.txt:2: match", "a.txt-3- after"].join(
      "\n",
    );
    assert.equal(countMatchLines(grepOutputWithOneMatch), 1);
  });

  it("grep の No matches found は 0 matches と数える", () => {
    assert.equal(countMatchLines("No matches found"), 0);
  });

  it("read が SKILL.md のとき skill 分類を返す", () => {
    const classification = classifyReadPath({ path: "/skills/my-skill/SKILL.md" }, "/cwd");
    assert.deepEqual(classification, { kind: "skill", label: "my-skill" });
  });

  it("read が SKILL.md 以外のファイルのとき undefined を返す", () => {
    const classification = classifyReadPath({ path: "/skills/my-skill/README.md" }, "/cwd");
    assert.equal(classification, undefined);
  });

  it("read の相対パスを cwd 起点で解決して SKILL.md を判定する", () => {
    const classification = classifyReadPath({ path: "skills/my-skill/SKILL.md" }, "/workspace");
    assert.deepEqual(classification, { kind: "skill", label: "my-skill" });
  });

  it("read の path が文字列でないとき undefined を返す", () => {
    const classification = classifyReadPath({ path: undefined }, "/cwd");
    assert.equal(classification, undefined);
  });

  it("read の path が空文字のとき undefined を返す", () => {
    const classification = classifyReadPath({ path: "" }, "/cwd");
    assert.equal(classification, undefined);
  });
});

describe("turn command approvals", () => {
  const turnConfig = `commands:
  - git:
      - ask: [push]
      - ask: [fetch]
  - sudo:
      - ask_with_reason: []
`;
  const turnUi = {
    confirm: async () => false,
    select: async () => "Allow in this turn",
  };
  const noUi = { cwd: "/cwd", hasUI: false };

  for (const route of ["bash", "permission"] as const) {
    function request(guardrail: Guardrail, context: Parameters<Guardrail["authorizeCommand"]>[1]) {
      return route === "bash"
        ? guardrail.authorizeCommand("git push origin main", context)
        : guardrail.requestCommandPermission("sudo reboot", "restart", context);
    }

    it(
      `${route} reuses its pattern until expiry and keeps other patterns gated`,
      withGuardrail(turnConfig, "/cwd", async (guardrail) => {
        await request(guardrail, { cwd: "/cwd", hasUI: true, ui: turnUi });
        const command = route === "bash" ? "git push origin develop" : "sudo shutdown";
        assert.equal(await guardrail.authorizeCommand(command, noUi), true);
        assert.equal(await guardrail.authorizeCommand(command, noUi), true);
        await assert.rejects(async () => guardrail.authorizeCommand("git fetch", noUi));
        guardrail.expireTurnCommandApprovals();
        await assert.rejects(async () => guardrail.authorizeCommand(command, noUi));
      }),
    );

    it(
      `${route} rejects a turn answer that crosses expiry`,
      withGuardrail(turnConfig, "/cwd", async (guardrail) => {
        const shown = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<string>();
        const pending = request(guardrail, {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async () => {
              shown.resolve();
              return answer.promise;
            },
          },
        });
        await shown.promise;
        guardrail.expireTurnCommandApprovals();
        answer.resolve("Allow in this turn");
        if (route === "bash") await assert.rejects(async () => pending, /Turn approval expired/);
        else
          assert.deepEqual(await pending, {
            status: "denied",
            command: "sudo reboot",
            reason: "Turn approval expired. Request approval again.",
          });
        await assert.rejects(async () =>
          guardrail.authorizeCommand(route === "bash" ? "git push" : "sudo reboot", noUi),
        );
      }),
    );

    it(
      `${route} rejects turn approval after waiting for the UI lock`,
      withGuardrail(turnConfig, "/cwd", async (guardrail) => {
        const shown = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<string>();
        const blocker = guardrail.authorizeCommand("git fetch", {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async () => {
              shown.resolve();
              return answer.promise;
            },
          },
        });
        await shown.promise;
        const pending = request(guardrail, { cwd: "/cwd", hasUI: true, ui: turnUi });
        guardrail.expireTurnCommandApprovals();
        answer.resolve("Allow once");
        await blocker;
        if (route === "bash") await assert.rejects(async () => pending, /Turn approval expired/);
        else assert.equal(((await pending) as { status: string }).status, "denied");
      }),
    );

    it(
      `${route} rechecks approvals granted while waiting for the UI lock`,
      withGuardrail(turnConfig, "/cwd", async (guardrail) => {
        const shown = Promise.withResolvers<void>();
        const answer = Promise.withResolvers<string>();
        let dialogs = 0;
        const context = {
          cwd: "/cwd",
          hasUI: true,
          ui: {
            confirm: async () => false,
            select: async () => {
              dialogs++;
              shown.resolve();
              return answer.promise;
            },
          },
        };
        const first = request(guardrail, context);
        await shown.promise;
        const second = request(guardrail, context);
        answer.resolve("Allow in this turn");
        await Promise.all([first, second]);
        assert.equal(dialogs, 1);
      }),
    );

    for (const choice of ["Allow once", "Allow in this session"]) {
      it(
        `${route} preserves ${choice} answers across user input`,
        withGuardrail(turnConfig, "/cwd", async (guardrail) => {
          const shown = Promise.withResolvers<void>();
          const answer = Promise.withResolvers<string>();
          const pending = request(guardrail, {
            cwd: "/cwd",
            hasUI: true,
            ui: {
              confirm: async () => false,
              select: async () => {
                shown.resolve();
                return answer.promise;
              },
            },
          });
          await shown.promise;
          guardrail.expireTurnCommandApprovals();
          answer.resolve(choice);
          const outcome = await pending;
          if (route === "bash") assert.equal(outcome, true);
          else assert.equal((outcome as { status: string }).status, "granted");
          if (choice === "Allow in this session") {
            guardrail.expireTurnCommandApprovals();
            assert.equal(
              await guardrail.authorizeCommand(route === "bash" ? "git push" : "sudo reboot", noUi),
              true,
            );
          }
        }),
      );
    }
  }

  it(
    "keeps multiple turn patterns and session grants independent",
    withGuardrail(turnConfig, "/cwd", async (guardrail) => {
      await guardrail.authorizeCommand("git push", { cwd: "/cwd", hasUI: true, ui: turnUi });
      await guardrail.authorizeCommand("git fetch", { cwd: "/cwd", hasUI: true, ui: turnUi });
      await guardrail.requestCommandPermission("sudo reboot", "restart", {
        cwd: "/cwd",
        hasUI: true,
        ui: { confirm: async () => false, select: async () => "Allow in this session" },
      });
      assert.equal(await guardrail.authorizeCommand("git push", noUi), true);
      assert.equal(await guardrail.authorizeCommand("git fetch", noUi), true);
      guardrail.expireTurnCommandApprovals();
      await assert.rejects(async () => guardrail.authorizeCommand("git push", noUi));
      await assert.rejects(async () => guardrail.authorizeCommand("git fetch", noUi));
      assert.equal(await guardrail.authorizeCommand("sudo shutdown", noUi), true);
    }),
  );

  const expiryEvents = [
    ["input", { source: "interactive", text: "next" }],
    ["input", { source: "rpc", text: "next", streamingBehavior: "steer" }],
    ["input", { source: "extension", text: "next", streamingBehavior: "followUp" }],
    ["message_start", { message: { role: "user", content: "next" } }],
    ["session_start", { type: "session_start", reason: "reload" } satisfies SessionStartEvent],
    ["session_shutdown", {}],
  ] as const;
  for (const [eventName, event] of expiryEvents) {
    it(
      `expires through ${eventName} ${JSON.stringify(event)}`,
      withTempDirectory(async (directory) => {
        const configPath = join(directory, "guardrails.yaml");
        writeFileSync(configPath, turnConfig);
        const handlers = new Map<string, (event: any, context?: any) => unknown>();
        const execute = (await captureRegisteredTools(configPath, handlers)).get(
          "ask_permission",
        ).execute;
        const params = { command: "sudo reboot", reason: "restart" };
        const granted = await execute("t", params, undefined, undefined, {
          cwd: directory,
          hasUI: true,
          ui: turnUi,
        });
        assert.equal(granted.details.grant, "turn");
        assert.match(granted.content[0].text, /until the next user message/);
        const already = await execute("t", params, undefined, undefined, noUi);
        assert.equal(already.details.grant, "turn");
        assert.match(already.content[0].text, /turn-approved pattern/);
        assert.ok(handlers.has(eventName));
        await handlers.get(eventName)!(event, { ui: { notify() {} } });
        const expectedError =
          eventName === "session_shutdown"
            ? /API is no longer active/
            : /Access requires confirmation/;
        await assert.rejects(
          async () => execute("t", params, undefined, undefined, noUi),
          expectedError,
        );
      }),
    );
  }

  it(
    "expires again when queued user input is delivered, but not during tool turns",
    withTempDirectory(async (directory) => {
      const configPath = join(directory, "guardrails.yaml");
      writeFileSync(configPath, turnConfig);
      const handlers = new Map<string, (event: any, context?: any) => unknown>();
      const execute = (await captureRegisteredTools(configPath, handlers)).get(
        "ask_permission",
      ).execute;
      const params = { command: "sudo reboot", reason: "restart" };
      await handlers.get("input")!({ source: "rpc", streamingBehavior: "followUp" });
      await execute("t", params, undefined, undefined, { cwd: directory, hasUI: true, ui: turnUi });
      for (const role of ["assistant", "toolResult"])
        await handlers.get("message_start")!({ message: { role } });
      handlers.get("turn_start")?.({});
      handlers.get("turn_end")?.({});
      assert.equal((await execute("t", params, undefined, undefined, noUi)).details.grant, "turn");
      await handlers.get("message_start")!({ message: { role: "user" } });
      await assert.rejects(
        async () => execute("t", params, undefined, undefined, noUi),
        /Access requires confirmation/,
      );
    }),
  );
});
