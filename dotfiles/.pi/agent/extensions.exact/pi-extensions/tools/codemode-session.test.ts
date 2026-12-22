import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, it } from "bun:test";
import {
  createAgentSession,
  createCodemodeExtension,
  DefaultResourceLoader,
  initTheme,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentToolResult,
  type CodemodeToolDetails,
  type ExtensionAPI,
  type ExtensionFactory,
  type ExtensionUIContext,
  type InlineExtension,
  type ModelRuntime,
  type Theme,
  type ToolCallEvent,
  type ToolDefinition,
  type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { getCurrentTools, toToolDeclaration } from "@earendil-works/pi-ai";
import { Type } from "typebox";

import toolsExtension from "./extension.ts";

initTheme("dark", false);

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
} as Theme;
const builtinCodemode: InlineExtension = {
  name: "codemode",
  builtin: true,
  replaceable: true,
  factory: createCodemodeExtension(),
};
const emptyModelRuntime = {
  getAvailableSnapshot: () => [],
  getModels: () => [],
  getModelsOfType: () => [],
  getProviders: () => [],
  getError: () => undefined,
  streamSimple: () => {
    throw new Error("Model requests are forbidden in this test");
  },
} as unknown as ModelRuntime;

function withTemporarySession(
  test: (directory: string, sessions: AgentSession[]) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), "codemode-session-"));
    const sessions: AgentSession[] = [];
    try {
      await test(directory, sessions);
    } finally {
      for (const session of sessions) session.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

function resourceLoader(
  directory: string,
  settingsManager: SettingsManager,
  extensionFactories: InlineExtension[] = [builtinCodemode],
): DefaultResourceLoader {
  return new DefaultResourceLoader({
    cwd: directory,
    agentDir: join(directory, "agent"),
    settingsManager,
    extensionFactories,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
}

async function createSession(
  directory: string,
  settingsManager: SettingsManager,
  loader: DefaultResourceLoader,
  sessions: AgentSession[],
): Promise<AgentSession> {
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: join(directory, "agent"),
    resourceLoader: loader,
    settingsManager,
    sessionManager: SessionManager.inMemory(directory),
    modelRuntime: emptyModelRuntime,
    noTools: "builtin",
  });
  sessions.push(session);
  await session.bindExtensions({});
  assert.deepEqual(session.modelRuntime.getAvailableSnapshot(), []);
  return session;
}

function renderLines(definition: ToolDefinition, result: AgentToolResult<unknown>): string[] {
  return definition.renderResult!(result, { expanded: false, isPartial: false }, plainTheme, {
    args: { code: "return 1;" },
    toolCallId: "script",
    invalidate: () => {},
    state: {},
    lastComponent: undefined,
    cwd: process.cwd(),
    executionStarted: true,
    durationMs: undefined,
    outputPad: 1,
    argsComplete: true,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    keyText: () => "",
    keyHint: () => "",
  })
    .render(200)
    .map((line) => stripVTControlCharacters(line).trimEnd());
}

async function executeScript(
  session: AgentSession,
  code: string,
): Promise<AgentToolResult<CodemodeToolDetails>> {
  const toolCall = {
    type: "toolCall" as const,
    id: "script",
    name: "codemode",
    arguments: { code },
  };
  session.agent.state.messages = [
    {
      role: "assistant",
      content: [toolCall],
      api: "openai-completions",
      provider: "test",
      model: "no-model-request",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse",
      timestamp: 0,
    },
  ];
  const tool = session.agent.state.tools.find((candidate) => candidate.name === "codemode");
  assert.ok(tool);
  return tool.execute(toolCall.id, toolCall.arguments) as Promise<
    AgentToolResult<CodemodeToolDetails>
  >;
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

async function guardrailSession(
  directory: string,
  sessions: AgentSession[],
  observer: ExtensionFactory,
): Promise<AgentSession> {
  const configPath = join(directory, "guardrails.yaml");
  writeFileSync(
    configPath,
    `read:\n  - deny: ${directory}/denied\nwrite:\n  - ask: ${directory}/requested
commands:
  - forbidden-command:
      - deny: []
  - reason-command:
      - ask_with_reason: []
`,
  );
  const settingsManager = SettingsManager.inMemory({ codemode: { mode: "on" } });
  const loader = resourceLoader(directory, settingsManager, [
    builtinCodemode,
    observer,
    { name: "tools", factory: (pi) => toolsExtension(pi, configPath) },
  ]);
  const session = await createSession(directory, settingsManager, loader, sessions);
  session.setActiveToolsByName([
    "codemode",
    "read",
    "write",
    "bash",
    "ask_permission",
    "safe_probe",
  ]);
  return session;
}

function observeNestedCalls(
  calls: ToolCallEvent[],
  results: ToolResultEvent[],
  executions: string[],
): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.registerTool({
      name: "safe_probe",
      label: "Safe probe",
      description: "In-memory probe for nested hooks",
      parameters: Type.Object({ value: Type.String() }),
      execute: async (_id, { value }) => {
        executions.push(value);
        return { content: [{ type: "text", text: `executed:${value}` }], details: {} };
      },
    });
    pi.on("tool_call", (event) => {
      calls.push(structuredClone(event));
      if (event.toolName === "safe_probe" && event.input.value === "blocked") {
        return { block: true, reason: "blocked by test hook" };
      }
    });
    pi.on("tool_result", (event) => {
      results.push(structuredClone(event));
      if (event.toolName === "safe_probe" && !event.isError) {
        return { content: [{ type: "text", text: "changed by result hook" }] };
      }
    });
  };
}

describe("codemode resource ownership through the standard loader", () => {
  it(
    "appends guidance to the fixed builtin codemode declaration without touching the prompt section",
    withTemporarySession(async (directory, sessions) => {
      const settings = SettingsManager.inMemory({ codemode: { mode: "only" } });
      const config = join(directory, "guardrails.yaml");
      writeFileSync(config, "write: []");
      const loader = resourceLoader(directory, settings, [
        builtinCodemode,
        { name: "tools", factory: (pi) => toolsExtension(pi, config) },
      ]);
      const session = await createSession(directory, settings, loader, sessions);
      for (const names of [["codemode"], ["codemode", "read"]]) {
        session.setActiveToolsByName(names);
        const toolsAdded = session.agent.state.tools.map(toToolDeclaration);
        const builtin = toolsAdded.find((tool) => tool.name === "codemode")!;
        assert.doesNotMatch(builtin.description, /### `/);
        const start = await session.extensionRunner.emitBeforeAgentStart(
          { messageType: "user", prompt: "fixture" },
          {
            customPrompt: undefined,
            selectedTools: session.getActiveToolNames(),
            hiddenTools: [],
            toolSnippets: {},
            toolGuidelines: {},
            promptGuidelines: [],
            appendSystemPrompt: "",
            sections: {},
            cwd: directory,
          },
        );
        const section = start.systemPromptOptions.sections.codemode ?? "";
        assert.equal(section.includes("### `read`"), names.includes("read"));
        assert.doesNotMatch(section, /結果を加工せずツールを1回呼ぶだけで足りる場合/);
        const messages = await session.extensionRunner.emitContext([
          { role: "system", content: "", timestamp: 0, toolsAdded },
        ]);
        const declarations = getCurrentTools(messages);
        const description = declarations.find((tool) => tool.name === "codemode")!.description;
        assert.ok(description.startsWith(builtin.description + "\n\n"));
        assert.ok(
          description.includes(
            "結果を加工せずツールを1回呼ぶだけで足りる場合、そのツールを直接呼び出せるなら直接使う。",
          ),
        );
        assert.match(
          description.slice(builtin.description.length),
          /\u30b9\u30af\u30ea\u30d7\u30c8\u5185\u3067\u7d5e\u308a\u8fbc\u307f/,
        );
        assert.deepEqual(
          declarations,
          toolsAdded.map((tool) => (tool.name === "codemode" ? { ...tool, description } : tool)),
        );
      }
    }),
  );

  it(
    "loads builtin codemode once with or without the tools extension and after reload",
    withTemporarySession(async (directory, sessions) => {
      const toolsDirectory = join(directory, "agent", "extensions", "tools");
      mkdirSync(toolsDirectory, { recursive: true });
      const extensionPath = join(import.meta.dir, "extension.ts");
      writeFileSync(
        join(toolsDirectory, "package.json"),
        JSON.stringify({ pi: { extensions: [extensionPath] } }),
      );
      const settingsManager = SettingsManager.inMemory({ codemode: { mode: "on" } });
      const loader = resourceLoader(directory, settingsManager);
      const session = await createSession(directory, settingsManager, loader, sessions);
      assert.ok(!session.getActiveToolNames().includes("codemode"));
      const result: AgentToolResult<CodemodeToolDetails> = {
        content: [
          { type: "text", text: "Script completed\nWall time 1.2 seconds\nOutput:\n" },
          { type: "text", text: "body" },
        ],
        details: { calls: [{ id: "script/1", name: "read", args: "file", status: "ok" }] },
      };
      for (const [loadIndex, enabled] of [true, false, true].entries()) {
        if (loadIndex > 0) {
          settingsManager.setExtensionPaths(enabled ? [] : [`-${extensionPath}`]);
          await session.reload();
        }
        assert.deepEqual(loader.getExtensions().errors, []);
        const owners = loader
          .getExtensions()
          .extensions.filter((extension) => extension.tools.has("codemode"));
        assert.deepEqual(
          owners.map((extension) => extension.path),
          ["builtin:codemode"],
        );
        assert.equal(
          loader
            .getExtensions()
            .extensions.some((extension) => extension.tools.has("ask_permission")),
          enabled,
        );
        assert.equal(
          loader
            .getExtensions()
            .extensions.some((extension) => extension.path.includes("/guardrails/")),
          false,
        );
        const definition = session.getToolDefinition("codemode")!;
        assert.equal(definition.defaultActive, false);
        assert.equal(definition.exposure, "model-only");
        session.setActiveToolsByName(["codemode"]);
        assert.ok(session.getActiveToolNames().includes("codemode"));
        const lines = renderLines(definition, result);
        assert.match(lines.join("\n"), /read file/);
        assert.doesNotMatch(lines.join("\n"), /^1\.2s/m);
        assert.match(lines.join("\n"), /body/);
      }
    }),
  );
});

describe("codemode nested AgentSession pipeline without a model request", () => {
  it(
    "returns the complete SKILL.md as a string through the real nested read",
    withTemporarySession(async (directory, sessions) => {
      const configPath = join(directory, "guardrails.yaml");
      writeFileSync(
        configPath,
        'read:\n  - allow: "*"\ncommands:\n  - file|bwrap:\n      - allow: []\n',
      );
      const path = join(directory, "SKILL.md");
      const body = "日本語\r\n".repeat(12000);
      writeFileSync(path, body);
      const settings = SettingsManager.inMemory({ codemode: { mode: "on" } });
      const loader = resourceLoader(directory, settings, [
        builtinCodemode,
        { name: "tools", factory: (pi) => toolsExtension(pi, configPath) },
      ]);
      const session = await createSession(directory, settings, loader, sessions);
      session.setActiveToolsByName(["read", "bash", "codemode"]);
      const result = await executeScript(
        session,
        `const body = await tools.read(${JSON.stringify({ path, offset: 99999, limit: 1 })}); text({isString: typeof body === "string", length: body.length, exact: body === ${JSON.stringify(body)}});`,
      );
      assert.equal(result.isError, undefined, resultText(result));
      assert.match(resultText(result), /"isString":true/);
      assert.match(resultText(result), new RegExp(`"length":${body.length}`));
      assert.match(resultText(result), /"exact":true/);
      assert.equal(result.details.calls[0]!.status, "ok");
    }),
  );

  for (const entry of ["rebind", "input"] as const) {
    it(
      `prepares the new Guardrails policy on ${entry} after a minimal SDK reload`,
      withTemporarySession(async (directory, sessions) => {
        const config = join(directory, "guardrails.yaml");
        const nextPath = join(directory, "reloaded");
        writeFileSync(config, "write: []");
        const settings = SettingsManager.inMemory();
        const loader = resourceLoader(directory, settings, [
          { name: "tools", factory: (pi) => toolsExtension(pi, config) },
          {
            name: "accept-input",
            factory: (pi) => {
              pi.on("input", () => ({ action: "handled" }));
            },
          },
        ]);
        const session = await createSession(directory, settings, loader, sessions);
        assert.ok(session.getToolDefinition("ask_permission")?.promptGuidelines?.length);
        writeFileSync(config, `write:\n  - allow: ${JSON.stringify(nextPath)}\n`);

        await session.reload();
        if (entry === "rebind") await session.bindExtensions({});
        else await session.prompt("Local fixture message");
        const guidelines = session.getToolDefinition("ask_permission")?.promptGuidelines;
        assert.ok(guidelines?.some((line) => line.includes(JSON.stringify(nextPath))));
        assert.equal(existsSync(nextPath), true);
      }),
    );
  }

  it(
    "recreates one authorization state on each SDK reload",
    withTemporarySession(async (directory, sessions) => {
      const session = await guardrailSession(directory, sessions, observeNestedCalls([], [], []));
      let prompts = 0;
      await session.bindExtensions({
        uiContext: {
          select: async (_title: string, options: string[]) => {
            prompts++;
            return options[0];
          },
          notify() {},
        } as unknown as ExtensionUIContext,
      });
      const target = join(directory, "requested");
      const script = `text(await tools.ask_permission(${JSON.stringify({ path: target, reason: "reload lifetime" })}));`;
      for (let generation = 0; generation < 3; generation++) {
        if (generation > 0) await session.reload();
        const granted = await executeScript(session, script);
        assert.match(resultText(granted), /User approved Guardrails write access/);
        const cached = await executeScript(session, script);
        assert.match(resultText(cached), /Already granted/);
        assert.equal(prompts, generation + 1);
        const names = session.agent.state.tools.map((tool) => tool.name);
        assert.equal(names.length, new Set(names).size);
      }
    }),
  );

  it(
    "runs before and after hooks with parent IDs and returns the after-hook content to the script",
    withTemporarySession(async (directory, sessions) => {
      const calls: ToolCallEvent[] = [];
      const results: ToolResultEvent[] = [];
      const executions: string[] = [];
      const session = await guardrailSession(
        directory,
        sessions,
        observeNestedCalls(calls, results, executions),
      );
      const result = await executeScript(
        session,
        'text(await tools.safe_probe({value:"allowed"}));',
      );
      assert.equal(result.isError, undefined);
      assert.deepEqual(executions, ["allowed"]);
      assert.equal(calls.length, 1);
      assert.equal(results.length, 1);
      assert.equal(calls[0]!.toolName, "safe_probe");
      assert.equal(calls[0]!.parentToolCallId, "script");
      assert.deepEqual(calls[0]!.input, { value: "allowed" });
      assert.equal(results[0]!.parentToolCallId, "script");
      assert.equal(results[0]!.toolCallId, calls[0]!.toolCallId);
      assert.deepEqual(results[0]!.content, [{ type: "text", text: "executed:allowed" }]);
      assert.equal(results[0]!.isError, false);
      assert.match(resultText(result), /changed by result hook/);
      assert.equal(result.details.calls[0]!.status, "ok");
      assert.equal(session.agent.state.messages.length, 1);
      assert.equal(
        session.sessionManager.getBranch().some((entry) => entry.type === "message"),
        false,
      );
    }),
  );

  it(
    "blocks a nested call in the before hook without executing it and preserves its error trace",
    withTemporarySession(async (directory, sessions) => {
      const calls: ToolCallEvent[] = [];
      const results: ToolResultEvent[] = [];
      const executions: string[] = [];
      const session = await guardrailSession(
        directory,
        sessions,
        observeNestedCalls(calls, results, executions),
      );
      const result = await executeScript(
        session,
        'try { await tools.safe_probe({value:"blocked"}); } catch (error) { text(error.message); }',
      );
      assert.equal(result.isError, undefined);
      assert.deepEqual(executions, []);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.parentToolCallId, "script");
      assert.deepEqual(results, []);
      assert.match(resultText(result), /blocked by test hook/);
      assert.equal(result.details.calls[0]!.status, "error");
      assert.deepEqual(
        renderLines(session.getToolDefinition("codemode")!, result),
        renderLines(createStandardDefinition(), result),
      );
    }),
  );

  for (const scenario of [
    {
      name: "read",
      args: (directory: string) => ({ path: join(directory, "denied", "file.txt") }),
      diagnostic: "Access denied:",
    },
    {
      name: "write",
      args: (directory: string) => ({
        path: join(directory, "requested", "file.txt"),
        content: "must not be written",
      }),
      diagnostic: "Access requires confirmation:",
    },
    {
      name: "bash",
      args: () => ({ command: "forbidden-command" }),
      diagnostic: "Command denied:",
    },
    {
      name: "bash",
      args: () => ({ command: "reason-command" }),
      diagnostic: "Command requires a reason:",
    },
    {
      name: "ask_permission",
      args: (directory: string) => ({
        path: join(directory, "requested"),
        reason: "test permission boundary",
      }),
      diagnostic: "Access requires confirmation:",
    },
  ]) {
    it(
      `reaches sandboxed ${scenario.name} authorization and reports ${scenario.diagnostic} through session hooks`,
      withTemporarySession(async (directory, sessions) => {
        const calls: ToolCallEvent[] = [];
        const results: ToolResultEvent[] = [];
        const executions: string[] = [];
        const session = await guardrailSession(
          directory,
          sessions,
          observeNestedCalls(calls, results, executions),
        );
        const args = scenario.args(directory);
        const result = await executeScript(
          session,
          `try { await tools.${scenario.name}(${JSON.stringify(args)}); } catch (error) { text(error.message); }`,
        );
        assert.equal(result.isError, undefined);
        assert.equal(calls.length, 1);
        assert.equal(calls[0]!.toolName, scenario.name);
        assert.deepEqual(calls[0]!.input, args);
        assert.equal(calls[0]!.parentToolCallId, "script");
        assert.equal(results.length, 1);
        const mainResult = results.find((result) => result.toolCallId === calls[0]!.toolCallId);
        assert.ok(mainResult);
        assert.equal(mainResult.parentToolCallId, "script");
        assert.equal(mainResult.isError, true);
        assert.ok(
          mainResult.content.some(
            (block) => block.type === "text" && block.text.includes(scenario.diagnostic),
          ),
        );
        assert.ok(resultText(result).includes(scenario.diagnostic));
        assert.equal(result.details.calls[0]!.status, "error");
        assert.deepEqual(executions, []);
        assert.equal(existsSync(join(directory, "requested", "file.txt")), false);
      }),
    );
  }
  for (const target of ["path", "command"] as const) {
    it(
      `requests nested ${target} permission through the session UI boundary and returns denial without a grant`,
      withTemporarySession(async (directory, sessions) => {
        const calls: ToolCallEvent[] = [];
        const results: ToolResultEvent[] = [];
        const executions: string[] = [];
        const prompts: { title: string; options: string[] }[] = [];
        const session = await guardrailSession(
          directory,
          sessions,
          observeNestedCalls(calls, results, executions),
        );
        const deniedUI = {
          select: async (title: string, options: string[]) => {
            prompts.push({ title, options });
            return undefined;
          },
          input: async () => "fixture denial",
          notify: () => {},
        } as unknown as ExtensionUIContext;
        await session.bindExtensions({ uiContext: deniedUI });
        const requestedTarget = target === "path" ? join(directory, "requested") : "reason-command";
        const args = { [target]: requestedTarget, reason: "fixture permission reason" };
        const result = await executeScript(
          session,
          `text(await tools.ask_permission(${JSON.stringify(args)}));`,
        );
        assert.equal(result.isError, undefined);
        assert.equal(prompts.length, 1);
        assert.ok(prompts[0]!.title.includes(requestedTarget));
        assert.match(prompts[0]!.title, /fixture permission reason/);
        assert.ok(prompts[0]!.options.some((option) => option.startsWith("No, deny")));
        assert.equal(calls.length, 1);
        assert.equal(results.length, 1);
        assert.equal(calls[0]!.parentToolCallId, "script");
        assert.equal(results[0]!.parentToolCallId, "script");
        assert.equal(results[0]!.isError, false);
        assert.equal((results[0]!.details as { status: string }).status, "denied");
        assert.match(resultText(result), /User denied[\s\S]*fixture denial/);
        assert.equal(result.details.calls[0]!.status, "ok");
        assert.deepEqual(executions, []);
        assert.equal(existsSync(join(directory, "requested")), false);
      }),
    );
  }
});

function createStandardDefinition(): ToolDefinition {
  let definition: ToolDefinition | undefined;
  createCodemodeExtension()({
    on() {},
    registerTool: (tool: ToolDefinition) => {
      definition = tool;
    },
  } as unknown as ExtensionAPI);
  assert.ok(definition);
  return definition;
}
