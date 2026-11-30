import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "bun:test";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createReadToolDefinition,
  DefaultResourceLoader,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { fakeProvider, memoryRuntime } from "../recontext/test-fixture.ts";
import { RUN_RESTART_MARKER } from "../run/restart.ts";
import systemPromptExtension from "./index.ts";
import { createGuardedDescriptionHook } from "./tool-descriptions.ts";

const piAiPackageUrl = new URL("../", import.meta.resolve("@earendil-works/pi-ai"));
const { convertResponsesMessages } = await import(
  new URL("dist/api/openai-responses-shared.js", piAiPackageUrl).href
);

const FIRST = "Initial prompt.";
const SECOND = "Updated prompt.";
const THIRD = "Another updated prompt.";
const TOOL_DESCRIPTION = "Original tool description";
const UPDATED_DESCRIPTION = "Updated tool description";

function template(preamble: string): string {
  return `sections:\n  preamble: ${preamble}\n  tools: Test tools.\n  rules: Test rules.\n  cwd: '{{CWD}}'\n  project_context: Test context.\n  skills: Test skills.\n`;
}

async function fixture({ tool = "managed" }: { tool?: "managed" | "unmanaged" } = {}) {
  const root = "/tmp/work/dotfiles";
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "prompt-version-"));
  const templatePath = join(directory, "SYSTEM_PROMPT.yaml");
  function writePrompt(preamble: string) {
    writeFileSync(templatePath, template(preamble));
  }
  writePrompt(FIRST);

  const manager = SessionManager.create(directory, join(directory, "sessions"));
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: { enabled: false },
    cacheWarming: "off",
    enableInstallTelemetry: false,
  });
  const runtime = await memoryRuntime();
  const first = fakeProvider("prompt-version-first", {
    compat: { supportsMidConvoSystemMessages: true },
  });
  const second = fakeProvider("prompt-version-second");
  runtime.registerNativeProvider(first.provider);
  runtime.registerNativeProvider(second.provider);
  await runtime.refresh({ allowNetwork: false });
  const model = runtime.getModel(first.provider.id, "physical")!;
  const secondModel = runtime.getModel(second.provider.id, "physical")!;
  let description = TOOL_DESCRIPTION;
  let parameters = Type.Object({ input: Type.String() });
  let force: string | undefined;
  let extraSection: string | undefined;
  let skillPath = join(directory, "initial", "SKILL.md");
  let api!: ExtensionAPI;
  const errors: unknown[] = [];
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    skillsOverride(base) {
      const skill: Skill = {
        name: "test",
        description: "Test skill",
        filePath: skillPath,
        baseDir: directory,
        sourceInfo: { path: skillPath, source: "probe", scope: "temporary", origin: "top-level" },
        disableModelInvocation: false,
      };
      return { ...base, skills: [skill] };
    },
    extensionFactories: [
      (pi) => {
        pi.on("before_agent_start", ({ systemPromptOptions }) => {
          if (extraSection) systemPromptOptions.sections.extra = extraSection;
        });
      },
      (pi) => systemPromptExtension(pi, { templatePath: () => templatePath }),
      {
        name: "tool-probe",
        factory(pi) {
          api = pi;
          pi.on("before_agent_start", () =>
            force === undefined ? undefined : { systemPrompt: force },
          );
          pi.registerTool({
            name: "read",
            label: "Read",
            description,
            parameters,
            constrainedSampling: createReadToolDefinition(directory).constrainedSampling,
            prepareLoadout:
              tool === "managed"
                ? createGuardedDescriptionHook(pi)
                : () => ({ descriptions: { read: description } }),
            async execute() {
              throw new Error("The probe must not execute tools");
            },
          });
        },
      },
    ],
    extensionsOverride(base) {
      if (tool === "managed") {
        const probe = base.extensions.find((extension) => extension.path === "<inline:tool-probe>");
        assert.ok(probe);
        probe.path = fileURLToPath(new URL("../tools/index.ts", import.meta.url));
      }
      return base;
    },
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: directory,
    agentDir: directory,
    modelRuntime: runtime,
    model,
    thinkingLevel: "off",
    settingsManager: settings,
    sessionManager: manager,
    resourceLoader: loader,
    tools: ["read", "write"],
  });
  await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error) });

  async function send(text = "Unmodified user input.", restartLatestPrompt?: boolean) {
    const provider = session.model?.provider === secondModel.provider ? second : first;
    const count = provider.state.requests.length;
    if (restartLatestPrompt === undefined) {
      await session.prompt(text);
    } else {
      await session.sendCustomMessage(
        {
          customType: RUN_RESTART_MARKER,
          content: "",
          display: false,
          details: { token: "prompt-version-test", latestPrompt: restartLatestPrompt },
        },
        { triggerTurn: true },
      );
    }
    const request = provider.state.requests[count];
    assert.ok(request, JSON.stringify(errors));
    const { messages } = request.context;
    assert.equal(messages.filter((message) => message.role === "system").length, 1);
    assert.equal(messages[0]?.role, "system");
    const payload = convertResponsesMessages(request.model, request.context, new Set(), {
      includeSystemPrompt: true,
      supportsMidConvoSystemMessages: true,
      supportsAdditionalTools: true,
    }) as { role?: string; type?: string; content?: unknown }[];
    const prompt = getCurrentSystemPrompt(messages);
    const textItems = payload.filter(
      ({ role, type }) =>
        type !== "additional_tools" && (role === "system" || role === "developer"),
    );
    assert.deepEqual(
      textItems.map(({ content }) => content),
      [prompt],
    );
    assert.equal(payload.filter(({ type }) => type === "additional_tools").length, 1);
    return { prompt, tools: getCurrentTools(messages), messages };
  }
  function recorded() {
    return parseSessionEntries(readFileSync(manager.getSessionFile()!, "utf8")).flatMap((entry) =>
      entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
    );
  }
  async function refresh() {
    const runner = session.extensionRunner;
    await runner.getCommand("refresh-system-prompt")!.handler("", runner.createCommandContext());
  }
  return {
    manager,
    session,
    first,
    model,
    secondModel,
    send,
    recorded,
    refresh,
    writePrompt,
    setToolDescription(next: string) {
      description = next;
    },
    changeSchema() {
      parameters = Type.Object({ input: Type.String({ minLength: 1 }) });
    },
    changeSkillPath() {
      skillPath = join(directory, "updated", "SKILL.md");
    },
    setForce(next?: string) {
      force = next;
    },
    setExtraSection(next: string) {
      extraSection = next;
    },
    reorderTools() {
      api.setActiveTools(["write", "read"]);
    },
    async selectVirtualModel() {
      runtime.registerVirtualModel({
        provider: model.provider,
        id: "virtual",
        name: "Test virtual model",
        route: () => ({ model, thinkingLevel: "off" }),
      });
      await runtime.refresh({ allowNetwork: false });
      const virtual = runtime.getModel(model.provider, "virtual");
      assert.ok(virtual);
      await session.setModel(virtual);
    },
    dispose() {
      try {
        assert.deepEqual(errors, []);
      } finally {
        session.dispose();
        rmSync(directory, { recursive: true, force: true });
      }
    },
  };
}

describe("system prompt versions in the Pi transcript", () => {
  it("keeps the old prompt after reload until refresh, without reading the template on refresh", async () => {
    const env = await fixture();
    try {
      const initial = await env.send();
      env.writePrompt(SECOND);
      await env.session.reload();
      const retained = await env.send("No prompt update in this input.");
      assert.equal(retained.prompt, initial.prompt);
      assert.deepEqual(retained.messages.at(-1)?.content, [
        { type: "text", text: "No prompt update in this input." },
      ]);
      assert.equal(env.recorded().length, 1);
      assert.doesNotMatch(readFileSync(env.manager.getSessionFile()!, "utf8"), /Updated prompt/);

      env.writePrompt(THIRD);
      await env.refresh();
      assert.equal(env.recorded().length, 1);
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.deepEqual(env.recorded()[1]?.sections, { preamble: SECOND });
      await env.session.reload();
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.equal(env.recorded().length, 2);
    } finally {
      env.dispose();
    }
  });

  it("restores managed tool descriptions and preserves the recorded declaration order", async () => {
    const env = await fixture();
    try {
      const initial = await env.send();
      env.setToolDescription(UPDATED_DESCRIPTION);
      await env.session.reload();
      env.reorderTools();
      const retained = await env.send();
      assert.deepEqual(retained.tools, initial.tools);
      assert.equal(
        retained.tools.find((tool) => tool.name === "read")?.description,
        TOOL_DESCRIPTION,
      );
      assert.equal(env.recorded().length, 1);
      assert.doesNotMatch(
        readFileSync(env.manager.getSessionFile()!, "utf8"),
        /Updated tool description/,
      );
    } finally {
      env.dispose();
    }
  });

  it("uses the latest prompt and declarations when a tool argument schema changes", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      env.changeSchema();
      await env.session.reload();
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.deepEqual(env.recorded()[1]?.toolsRemoved, [{ name: "read" }]);
      assert.equal(env.recorded()[1]?.toolsAdded?.length, 1);
    } finally {
      env.dispose();
    }
  });

  it("uses the latest prompt after a skill path changes even when the skills text is unchanged", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      env.changeSkillPath();
      await env.session.reload();
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.deepEqual(env.recorded()[1]?.sections, { preamble: SECOND });
    } finally {
      env.dispose();
    }
  });

  it("does not reuse a version through a tool with an unverified loadout hook", async () => {
    const env = await fixture({ tool: "unmanaged" });
    try {
      await env.send();
      env.writePrompt(SECOND);
      env.setToolDescription(UPDATED_DESCRIPTION);
      await env.session.reload();
      const latest = await env.send();
      assert.match(latest.prompt, /^Updated prompt\./);
      assert.equal(
        latest.tools.find((tool) => tool.name === "read")?.description,
        UPDATED_DESCRIPTION,
      );
      assert.equal(env.recorded().length, 2);
    } finally {
      env.dispose();
    }
  });

  it("uses the latest version only for the run triggered by its fallback marker", async () => {
    const env = await fixture();
    try {
      const initial = await env.send();
      env.writePrompt(SECOND);
      await env.session.reload();
      const retry = await env.send("", false);
      assert.equal(retry.prompt, initial.prompt);
      assert.equal(env.recorded().length, 1);

      const fallback = await env.send("", true);
      assert.match(fallback.prompt, /^Updated prompt\./);
      env.setExtraSection("Changed section after fallback.");
      assert.equal((await env.send()).prompt, fallback.prompt);
      assert.equal(env.recorded().length, 2);
    } finally {
      env.dispose();
    }
  });

  it("uses the latest version when the actual model differs from the last successful model", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      await env.session.reload();
      await env.session.setModel(env.secondModel);
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.equal(env.recorded().length, 2);
    } finally {
      env.dispose();
    }
  });

  it("uses the latest version when the physical destination will be resolved after recording", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      await env.session.reload();
      await env.selectVirtualModel();
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.equal(env.recorded().length, 2);
      assert.equal(env.first.state.requests.at(-1)?.model.id, env.model.id);
    } finally {
      env.dispose();
    }
  });

  it("does not roll back a recorded version after a failed request", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      await env.session.reload();
      await env.refresh();
      env.first.state.normalReason = "error";
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.equal(env.recorded().length, 2);
      env.first.state.normalReason = "stop";
      assert.match((await env.send()).prompt, /^Updated prompt\./);
      assert.equal(env.recorded().length, 2);
    } finally {
      env.dispose();
    }
  });

  it("sends forced text without replacing the structured record or consuming a normal refresh", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      await env.session.reload();
      await env.refresh();
      env.setForce("Forced full text.");
      assert.equal((await env.send()).prompt, "Forced full text.");
      assert.deepEqual(env.recorded()[1]?.sections, { preamble: SECOND });
      assert.doesNotMatch(readFileSync(env.manager.getSessionFile()!, "utf8"), /Forced full text/);
      env.setForce();
      assert.match((await env.send()).prompt, /^Updated prompt\./);
    } finally {
      env.dispose();
    }
  });

  it("keeps the latest structured record when a later hook forces the outgoing text", async () => {
    const env = await fixture();
    try {
      await env.send();
      env.writePrompt(SECOND);
      env.setToolDescription(UPDATED_DESCRIPTION);
      await env.session.reload();
      env.setForce("Forced full text.");
      const forced = await env.send();
      assert.equal(forced.prompt, "Forced full text.");
      assert.deepEqual(env.recorded()[1]?.sections, { preamble: SECOND });
      assert.equal(
        forced.tools.find((tool) => tool.name === "read")?.description,
        UPDATED_DESCRIPTION,
      );
    } finally {
      env.dispose();
    }
  });

  it("sends only one leading system message after a compaction checkpoint and a later update", async () => {
    const env = await fixture();
    try {
      await env.send();
      await env.send("Keep this turn.");
      const lastUser = env.manager
        .getBranch()
        .findLast((entry) => entry.type === "message" && entry.message.role === "user");
      assert.ok(lastUser);
      env.manager.appendCompaction("Earlier material summarized.", lastUser.id, 100);
      env.session.refreshContext();
      env.writePrompt(SECOND);
      await env.session.reload();
      await env.refresh();
      const compacted = await env.send();
      assert.match(compacted.prompt, /^Updated prompt\./);
      assert.match(JSON.stringify(compacted.messages), /Earlier material summarized/);
      assert.equal(env.recorded().length, 2);
    } finally {
      env.dispose();
    }
  });
});
