import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionError,
  type RetrySettings,
} from "@earendil-works/pi-coding-agent";
import { describe, it } from "bun:test";
import providerErrorRetry, { __resetRetryState, __sleep } from "../provider-error-retry/index.ts";
import { fakeModel, fakeProvider, memoryRuntime } from "../recontext/test-fixture.ts";
import agents, { parseAgentConfig } from "./index.ts";

const PROVIDER = "memory-final-fallback";
const NORMAL = "normal";
const TEXT_ONLY = "text-only";
const FINAL = "final";
const PROMPT = "Describe final fallback.";
const QUOTA = "insufficient_quota: normal allowance exhausted";
const CONCURRENCY = "Too many concurrent requests for the final model";
const IMAGE: ImageContent = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScL0IAAAAABJRU5ErkJggg==",
};

function routingConfig(fallback: string, normalCandidates: readonly string[]) {
  const candidates = normalCandidates
    .map((id) => `          - model: ${PROVIDER}/${id}`)
    .join("\n");
  return parseAgentConfig(`
    default: main
    defaultMode: integration
    fallbackModel: ${PROVIDER}/${fallback}
    modes:
      integration:
        low:
${candidates}
    agents:
      main:
        class: low
        tools: []
        subagents: []
        systemPrompt: []
  `);
}

async function promptAfterQuota(
  retry: RetrySettings,
  {
    fallback = FINAL,
    finalConcurrency = false,
    image = false,
    normalSupportsImages = true,
    finalSupportsImages = true,
    normalCandidates = [NORMAL],
  } = {},
) {
  const config = routingConfig(fallback, normalCandidates);
  assert.ok(config.config, config.error ?? "Invalid routing fixture");
  const root = join(tmpdir(), "work", "dotfiles");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "final-fallback-sdk-"));
  const previousAgent = process.env.PI_AGENT_NAME;
  const previousSleep = __sleep.current;
  try {
    if (finalConcurrency) {
      __resetRetryState();
      __sleep.current = async (_delay, signal) => !signal?.aborted;
    }
    const fake = fakeProvider(PROVIDER);
    fake.state.models = [
      fakeModel({
        id: NORMAL,
        provider: PROVIDER,
        input: normalSupportsImages ? ["text", "image"] : ["text"],
      }),
      fakeModel({ id: TEXT_ONLY, provider: PROVIDER, input: ["text"] }),
      fakeModel({
        id: FINAL,
        provider: PROVIDER,
        input: finalSupportsImages ? ["text", "image"] : ["text"],
      }),
    ];
    const failures = [QUOTA, finalConcurrency ? CONCURRENCY : undefined];
    fake.state.beforeReply = () => {
      const failure = failures[fake.state.requests.length - 1];
      if (failure) throw new Error(failure);
    };
    const runtime = await memoryRuntime();
    runtime.registerNativeProvider(fake.provider);
    await runtime.refresh({ allowNetwork: false });
    const normal = runtime.getModel(PROVIDER, NORMAL);
    assert.ok(normal);
    const manager = SessionManager.inMemory(directory);
    manager.appendCustomEntry("session-title-state", {
      sessionId: manager.getSessionId(),
      firstHandled: true,
      replacementIds: [],
    });
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      images: { autoResize: false },
      retry: { ...retry, baseDelayMs: 0, provider: { maxRetries: 0 } },
      cacheWarming: "off",
      enableInstallTelemetry: false,
      defaultTools: [],
    });
    const triggers: string[] = [];
    const errors: ExtensionError[] = [];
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
        (pi) => agents(pi, config, async () => ({ exitCode: 0, stdout: "[]" })),
        (pi) => {
          if (finalConcurrency) providerErrorRetry(pi);
          pi.on("before_agent_start", (event) => {
            triggers.push(event.messageType);
          });
        },
      ],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: directory,
      agentDir: directory,
      modelRuntime: runtime,
      model: normal,
      thinkingLevel: "off",
      settingsManager: settings,
      sessionManager: manager,
      resourceLoader: loader,
      tools: [],
    });
    try {
      await session.bindExtensions({ mode: "rpc", onError: (error) => errors.push(error) });
      assert.equal(fake.state.requests.length, 0);
      await session.prompt(PROMPT, { source: "extension", ...(image ? { images: [IMAGE] } : {}) });
      assert.deepEqual(errors, []);
      const entries = manager.getEntries();
      const messages = entries.flatMap((entry) =>
        entry.type === "message" ? [entry.message] : [],
      );
      const modelChanges = entries.flatMap((entry) =>
        entry.type === "model_change" ? [entry.modelId] : [],
      );
      return {
        requests: fake.state.requests,
        model: session.model?.id,
        modelChanges,
        messages,
        triggers,
      };
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  } finally {
    if (finalConcurrency) {
      __sleep.current = previousSleep;
      __resetRetryState();
    }
    if (previousAgent === undefined) delete process.env.PI_AGENT_NAME;
    else process.env.PI_AGENT_NAME = previousAgent;
    rmSync(directory, { recursive: true, force: true });
  }
}

const userMessages = (messages: Awaited<ReturnType<typeof promptAfterQuota>>["messages"]) =>
  messages.filter((message) => message.role === "user");

describe("SDK final model selection after quota exhaustion", () => {
  it("uses the final model for an existing SDK retry without adding a user message", async () => {
    const { messages, requests, triggers } = await promptAfterQuota({
      enabled: true,
      maxRetries: 1,
    });
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, FINAL],
    );
    assert.deepEqual(triggers, ["user"]);
    const expected = [{ type: "text", text: PROMPT }];
    assert.deepEqual(
      userMessages(requests[1]!.context.messages).map(({ content }) => content),
      [expected],
    );
    assert.deepEqual(
      userMessages(messages).map(({ content }) => content),
      [expected],
    );
    const last = messages.at(-1);
    assert.ok(last?.role === "assistant");
    assert.equal(last.stopReason, "stop");
  });

  it.each([
    { name: "disabled", retry: { enabled: false } },
    { name: "out of attempts", retry: { enabled: true, maxRetries: 0 } },
  ] as const)("selects but does not send when SDK retry is $name", async ({ retry }) => {
    const { requests, model, triggers } = await promptAfterQuota(retry);
    assert.equal(model, FINAL);
    assert.deepEqual(
      requests.map((request) => request.model.id),
      [NORMAL],
    );
    assert.deepEqual(triggers, ["user"]);
  });

  it("keeps the existing post-settlement concurrency resend on the final model", async () => {
    const { requests, triggers, messages } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { finalConcurrency: true },
    );
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, FINAL, FINAL],
    );
    assert.deepEqual(triggers, ["user", "custom"]);
    assert.equal(userMessages(messages).length, 1);
  });

  it("keeps an active final model without recording a second model selection", async () => {
    const { requests, modelChanges } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { fallback: NORMAL },
    );
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, NORMAL],
    );
    assert.deepEqual(modelChanges, [NORMAL]);
  });

  it("keeps the image on an existing retry with an image-capable final model", async () => {
    const { requests } = await promptAfterQuota({ enabled: true, maxRetries: 1 }, { image: true });
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, FINAL],
    );
    assert.deepEqual(userMessages(requests[1]!.context.messages)[0]?.content, [
      { type: "text", text: PROMPT },
      IMAGE,
    ]);
  });

  it("keeps the text-only ordinary candidate ahead of the image-capable final model on an image retry", async () => {
    const { requests } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { image: true, normalCandidates: [NORMAL, TEXT_ONLY] },
    );
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, TEXT_ONLY],
    );
    assert.deepEqual(userMessages(requests[1]!.context.messages)[0]?.content, [
      { type: "text", text: PROMPT },
      IMAGE,
    ]);
  });

  it("lets the SDK handle images on a retry with a text-only final model", async () => {
    const { requests, model } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { image: true, finalSupportsImages: false },
    );
    assert.equal(model, FINAL);
    assert.deepEqual(
      requests.map((request) => request.model.id),
      [NORMAL, FINAL],
    );
    assert.deepEqual(userMessages(requests[1]!.context.messages)[0]?.content, [
      { type: "text", text: PROMPT },
      IMAGE,
    ]);
  });

  it("lets the SDK handle an image prompt on the selected text-only model", async () => {
    const { requests } = await promptAfterQuota(
      { enabled: false },
      { image: true, normalSupportsImages: false },
    );
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL],
    );
    assert.deepEqual(userMessages(requests[0]!.context.messages)[0]?.content, [
      { type: "text", text: PROMPT },
      IMAGE,
    ]);
  });
});
