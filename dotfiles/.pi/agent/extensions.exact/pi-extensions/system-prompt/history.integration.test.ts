import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "bun:test";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import agentsExtension from "../agents/extension.ts";
import { fakeProvider, memoryRuntime } from "../recontext/test-fixture.ts";
import systemPromptExtension from "./extension.ts";

const TEST_PROMPT_TEMPLATE =
  "sections:\n  preamble: Custom instructions.\n  tools: Custom tools.\n  rules: Custom rules.\n  cwd: '{{CWD}}'\n  project_context: Test context.\n  skills: Test skills.\n";

async function historyFixture(systemPromptFirst: boolean) {
  const root = "/tmp/work/dotfiles";
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "prompt-history-"));
  const template = join(directory, "SYSTEM_PROMPT.yaml");
  writeFileSync(template, TEST_PROMPT_TEMPLATE);
  const previousAgent = process.env.PI_AGENT_NAME;
  try {
    const manager = SessionManager.create(directory, join(directory, "sessions"));
    manager.appendCustomEntry("session-title-state", {
      sessionId: manager.getSessionId(),
      firstHandled: true,
      replacementIds: [],
    });
    const savedSystemMessages = () =>
      SessionManager.open(manager.getSessionFile()!)
        .getBranch()
        .flatMap((entry) =>
          entry.type === "message" && entry.message.role === "system" ? [entry.message] : [],
        );
    let savedAtProvider: string | undefined;
    const runtime = await memoryRuntime();
    const fake = fakeProvider("prompt-history");
    runtime.registerNativeProvider(fake.provider);
    await runtime.refresh({ allowNetwork: false });
    const model = runtime.getModel(fake.provider.id, "physical")!;
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: false },
      cacheWarming: "off",
      enableInstallTelemetry: false,
      defaultTools: [],
    });
    let short = 100;
    let force: string | undefined;
    function loadAgents(pi: ExtensionAPI) {
      agentsExtension(
        pi,
        {
          config: {
            default: "main",
            defaultMode: "standard",
            fallbackModel: { provider: model.provider, model: model.id },
            modes: { standard: { middle: [{ provider: model.provider, model: model.id }] } },
            agents: {
              main: {
                class: "middle",
                tools: [],
                subagents: [],
                systemPrompt: ["Main instructions."],
              },
              senior: {
                class: "middle",
                tools: [],
                subagents: [],
                systemPrompt: ["Senior instructions."],
              },
              plain: { class: "middle", tools: [], subagents: [], systemPrompt: [] },
            },
          },
        },
        async () => ({
          exitCode: 0,
          stdout: JSON.stringify([
            {
              provider: model.provider,
              short,
              long: null,
              longResetsAt: null,
              longWindowMinutes: null,
            },
          ]),
        }),
      );
    }
    function loadSystemPrompt(pi: ExtensionAPI) {
      systemPromptExtension(pi, { templatePath: () => template });
    }
    const loader = new DefaultResourceLoader({
      cwd: directory,
      agentDir: directory,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        ...(systemPromptFirst ? [loadSystemPrompt, loadAgents] : [loadAgents, loadSystemPrompt]),
        (pi) => {
          pi.on("before_agent_start", () =>
            force === undefined ? undefined : { systemPrompt: force },
          );
          pi.on("before_provider_request", () => {
            savedAtProvider = getCurrentSystemPrompt(savedSystemMessages());
          });
        },
      ],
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
      tools: [],
    });
    const errors: unknown[] = [];
    await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error) });
    const context = session.extensionRunner.createCommandContext();
    return {
      model,
      session,
      savedSystemMessages,
      switchAgent: (agent: string) =>
        session.extensionRunner.getCommand(`agent:${agent}`)!.handler("", context),
      refresh: () =>
        session.extensionRunner.getCommand("refresh-system-prompt")!.handler("", context),
      setForce(next: string) {
        force = next;
      },
      exhaustNormalCandidates() {
        short = 0;
      },
      async sendTurn() {
        savedAtProvider = undefined;
        const requestCount = fake.state.requests.length;
        await session.prompt("Test prompt.");
        const request = fake.state.requests[requestCount];
        assert.ok(request, "Expected a request to the synthetic provider");
        const recorded = getCurrentSystemPrompt(savedSystemMessages());
        assert.equal(savedAtProvider, recorded);
        return getCurrentSystemPrompt(request.context.messages);
      },
      dispose() {
        try {
          session.dispose();
          assert.deepEqual(errors, []);
        } finally {
          cleanup();
        }
      },
    };
  } catch (error) {
    cleanup();
    throw error;
  }

  function cleanup() {
    if (previousAgent === undefined) delete process.env.PI_AGENT_NAME;
    else process.env.PI_AGENT_NAME = previousAgent;
    rmSync(directory, { recursive: true, force: true });
  }
}

it("retains the recorded agent instructions until the next normal refresh", async () => {
  const env = await historyFixture(false);
  try {
    const initial = await env.sendTurn();
    assert.match(initial, /^Custom instructions\./);
    assert.match(initial, /Main instructions\./);
    assert.doesNotMatch(initial, /<docs>/);
    assert.equal(env.savedSystemMessages().length, 1);
    const initialSystemMessage = env.savedSystemMessages()[0];

    await env.switchAgent("senior");
    assert.equal(await env.sendTurn(), initial);
    assert.equal(env.savedSystemMessages().length, 1);

    await env.refresh();
    assert.equal(env.savedSystemMessages().length, 1);
    const updated = await env.sendTurn();
    assert.match(updated, /Senior instructions\./);
    assert.doesNotMatch(updated, /Main instructions\./);
    assert.deepEqual(env.savedSystemMessages()[1]?.sections, {
      agent_instructions: "<agent_instructions>\nSenior instructions.\n</agent_instructions>",
    });

    assert.equal(await env.sendTurn(), updated);
    assert.equal(env.savedSystemMessages().length, 2);

    await env.switchAgent("plain");
    assert.equal(await env.sendTurn(), updated);
    await env.refresh();
    assert.doesNotMatch(await env.sendTurn(), /agent_instructions/);
    assert.deepEqual(env.savedSystemMessages()[2]?.sections, { agent_instructions: null });
    assert.deepEqual(env.savedSystemMessages()[0], initialSystemMessage);
  } finally {
    env.dispose();
  }
});

it.each(["agents", "system-prompt"])(
  "records current instructions when a later hook forces the prompt (%s first)",
  async (firstHook) => {
    const env = await historyFixture(firstHook === "system-prompt");
    try {
      const initial = await env.sendTurn();
      const initialSystemMessage = env.savedSystemMessages()[0];
      await env.switchAgent("senior");
      assert.equal(await env.sendTurn(), initial);
      assert.equal(env.savedSystemMessages().length, 1);

      env.setForce("Forced full text.");
      assert.equal(await env.sendTurn(), "Forced full text.");
      assert.deepEqual(env.savedSystemMessages()[1]?.sections, {
        agent_instructions: "<agent_instructions>\nSenior instructions.\n</agent_instructions>",
      });
      assert.deepEqual(env.savedSystemMessages()[0], initialSystemMessage);
    } finally {
      env.dispose();
    }
  },
);

it("uses the latest prompt on an explicit final fallback to the recently successful model", async () => {
  const env = await historyFixture(true);
  try {
    const initial = await env.sendTurn();
    await env.switchAgent("senior");
    assert.equal(await env.sendTurn(), initial);
    assert.equal(env.savedSystemMessages().length, 1);

    env.exhaustNormalCandidates();
    const fallback = await env.sendTurn();
    assert.equal(env.session.model?.id, env.model.id);
    assert.match(fallback, /Senior instructions\./);
    assert.deepEqual(env.savedSystemMessages()[1]?.sections, {
      agent_instructions: "<agent_instructions>\nSenior instructions.\n</agent_instructions>",
    });
  } finally {
    env.dispose();
  }
});
