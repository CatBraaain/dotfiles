import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemPrompt, type ImageContent } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionError,
  type ExtensionUIContext,
  type RetrySettings,
} from "@earendil-works/pi-coding-agent";
import { describe, it } from "bun:test";
import runExtension from "../run/extension.ts";
import { __sleep } from "../run/retry.ts";
import { getRunRestartMarker, type RunRestartMarker } from "../run/restart.ts";
import { fakeModel, fakeProvider, memoryRuntime } from "../recontext/test-fixture.ts";
import systemPromptExtension from "../system-prompt/extension.ts";
import agents, { parseAgentConfig } from "./extension.ts";

const PROVIDER = "memory-final-fallback";
const NORMAL = "normal";
const TEXT_ONLY = "text-only";
const FINAL = "final";
const MANUAL = "manual";
const PROMPT = "Describe final fallback.";
const FOLLOW_UP = "Include the reason for the switch.";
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
    finalError = undefined as string | undefined,
    image = false,
    normalSupportsImages = true,
    finalSupportsImages = true,
    normalCandidates = [NORMAL],
    duringWait = undefined as "block" | "abort" | "manual" | undefined,
    manualAtSettle = false,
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
    const waitStarted = Promise.withResolvers<void>();
    const releaseWait = Promise.withResolvers<void>();
    if (finalConcurrency) __sleep.current = async (_delay, signal) => !signal.aborted;
    if (duringWait) {
      __sleep.current = async (_delay, signal) => {
        waitStarted.resolve();
        const onAbort = () => releaseWait.resolve();
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          await releaseWait.promise;
          return !signal.aborted;
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      };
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
      fakeModel({ id: MANUAL, provider: PROVIDER }),
    ];
    const failures = [QUOTA, finalConcurrency ? CONCURRENCY : finalError];
    let failureStart = 0;
    fake.state.beforeReply = () => {
      const failure = failures[fake.state.requests.length - 1 - failureStart];
      if (failure) throw new Error(failure);
    };
    const runtime = await memoryRuntime();
    runtime.registerNativeProvider(fake.provider);
    await runtime.refresh({ allowNetwork: false });
    const normal = runtime.getModel(PROVIDER, NORMAL);
    const final = runtime.getModel(PROVIDER, FINAL);
    const manual = runtime.getModel(PROVIDER, MANUAL);
    assert.ok(normal);
    assert.ok(final);
    assert.ok(manual);
    let selectManual: (() => Promise<void>) | undefined;
    const manager = SessionManager.inMemory(directory);
    manager.appendCustomEntry("session-title-state", {
      sessionId: manager.getSessionId(),
      firstHandled: true,
      replacementIds: [],
    });
    const settings = SettingsManager.inMemory({
      compaction: { enabled: false },
      images: { autoResize: false },
      retry: { ...retry, baseDelayMs: duringWait ? 10 : 0, provider: { maxRetries: 0 } },
      cacheWarming: "off",
      defaultTools: [],
    });
    const triggers: string[] = [];
    const restartMarkers: RunRestartMarker[] = [];
    let nextPromptSection: string | undefined;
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
          if (!manualAtSettle) return;
          pi.on("before_agent_start", ({ systemPromptOptions }) => {
            if (nextPromptSection) systemPromptOptions.sections.test_section = nextPromptSection;
          });
          systemPromptExtension(pi, { templatePath: () => join(directory, "missing.yaml") });
        },
        (pi) => {
          runExtension(pi);
          pi.on("before_agent_start", (event) => {
            triggers.push(event.messageType);
            if (event.messageType === "custom") {
              const marker = getRunRestartMarker(event.message);
              if (marker) restartMarkers.push(marker);
            }
          });
          pi.on("agent_settled", async ({ aborted }) => {
            if (aborted && manualAtSettle && triggers.length === 2) {
              nextPromptSection = "Do not record this canceled fallback.";
              await selectManual?.();
            }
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
    const restoredInputs: string[] = [];
    const uiContext = duringWait
      ? ({
          notify() {},
          setWidget() {},
          setStatus() {},
          onTerminalInput() {
            return () => {};
          },
          pasteToEditor(text: string) {
            restoredInputs.push(text);
          },
        } as unknown as ExtensionUIContext)
      : undefined;
    selectManual = () => session.setModel(manual);
    try {
      await session.bindExtensions({
        mode: "rpc",
        onError: (error) => errors.push(error),
        uiContext,
      });
      assert.equal(fake.state.requests.length, 0);
      if (manualAtSettle) {
        failureStart = 1;
        await session.setModel(final);
        await session.prompt("Prime the final model cache.");
        await session.setModel(normal);
      }
      const prompt = session.prompt(PROMPT, {
        source: "extension",
        ...(image ? { images: [IMAGE] } : {}),
      });
      if (duringWait) {
        await waitStarted.promise;
        assert.equal(await session.steer(FOLLOW_UP, undefined, { source: "rpc" }), "handled");
        assert.equal(session.pendingMessageCount, 0);
        if (duringWait === "abort") await session.abort();
        if (duringWait === "manual") await selectManual();
        releaseWait.resolve();
      }
      await prompt;
      const requests = fake.state.requests.slice(failureStart);
      const model = session.model?.id;
      const promptTriggers = triggers.slice(failureStart);
      const capturedMarkers = [...restartMarkers];
      if (manualAtSettle) {
        const canceledSection = manager
          .getBranch()
          .some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "system" &&
              entry.message.sections?.test_section?.includes(
                "Do not record this canceled fallback.",
              ),
          );
        assert.equal(canceledSection, false);
      }
      let retainedPrompt: string | undefined;
      let initialPrompt: string | undefined;
      if (manualAtSettle) {
        const initialRequest = fake.state.requests[0];
        assert.ok(initialRequest);
        initialPrompt = getCurrentSystemPrompt(initialRequest.context.messages);
        nextPromptSection = "Do not apply a canceled fallback to this ordinary prompt.";
        await session.setModel(final);
        await session.prompt("A new prompt on the manually selected final model.");
        const subsequentRequest = fake.state.requests[requests.length + failureStart];
        assert.ok(subsequentRequest);
        retainedPrompt = getCurrentSystemPrompt(subsequentRequest.context.messages);
      }
      assert.deepEqual(errors, []);
      const entries = manager.getEntries();
      const messages = entries.flatMap((entry) =>
        entry.type === "message" ? [entry.message] : [],
      );
      const modelChanges = entries.flatMap((entry) =>
        entry.type === "model_change" ? [entry.modelId] : [],
      );
      return {
        requests,
        model,
        modelChanges,
        messages,
        triggers: promptTriggers,
        restartMarkers: capturedMarkers,
        restoredInputs,
        initialPrompt,
        retainedPrompt,
      };
    } finally {
      try {
        await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session.dispose();
      }
    }
  } finally {
    __sleep.current = previousSleep;
    if (previousAgent === undefined) delete process.env.PI_AGENT_NAME;
    else process.env.PI_AGENT_NAME = previousAgent;
    rmSync(directory, { recursive: true, force: true });
  }
}

const userMessages = (messages: Awaited<ReturnType<typeof promptAfterQuota>>["messages"]) =>
  messages.filter((message) => message.role === "user");

describe("SDK final model selection after quota exhaustion", () => {
  it("starts a fresh run on the selected final model without adding a user message", async () => {
    const { messages, requests, triggers, restartMarkers } = await promptAfterQuota({
      enabled: true,
      maxRetries: 1,
    });
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, FINAL],
    );
    assert.deepEqual(triggers, ["user", "custom"]);
    assert.deepEqual(
      restartMarkers.map(({ latestPrompt }) => latestPrompt),
      [true],
    );
    const failure = messages.find(
      (message) => message.role === "assistant" && message.stopReason === "error",
    );
    assert.ok(failure?.role === "assistant");
    assert.equal(failure.errorMessage, `Error: ${QUOTA}`);
    assert.equal(
      requests[1]?.context.messages.some(
        (message) => message.role === "assistant" && message.stopReason === "error",
      ),
      false,
    );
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

  it.each([NORMAL, FINAL])("rejects new input while waiting to restart on %s", async (fallback) => {
    const { requests, messages, triggers, restartMarkers, restoredInputs } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { fallback, duringWait: "block" },
    );
    const expected = [[{ type: "text", text: PROMPT }]];
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, fallback],
    );
    assert.deepEqual(
      userMessages(requests[1]!.context.messages).map(({ content }) => content),
      expected,
    );
    assert.deepEqual(
      userMessages(messages).map(({ content }) => content),
      expected,
    );
    assert.deepEqual(triggers, ["user", "custom"]);
    assert.equal(restartMarkers.length, 1);
    assert.deepEqual(restoredInputs, []);
  });

  it.each(["abort", "manual"] as const)(
    "does not send rejected input or restart after %s during the wait",
    async (duringWait) => {
      const { requests, messages, restoredInputs, restartMarkers } = await promptAfterQuota(
        { enabled: true, maxRetries: 1 },
        { duringWait },
      );
      assert.equal(requests.length, 1);
      assert.equal(userMessages(messages).length, 1);
      assert.deepEqual(restoredInputs, []);
      assert.deepEqual(restartMarkers, []);
    },
  );

  it("cancels a dispatched restart before it can send or alter the next prompt after manual selection", async () => {
    const { requests, model, triggers, restartMarkers, initialPrompt, retainedPrompt } =
      await promptAfterQuota({ enabled: true, maxRetries: 1 }, { manualAtSettle: true });
    assert.equal(model, MANUAL);
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL],
    );
    assert.deepEqual(triggers, ["user", "custom"]);
    assert.equal(restartMarkers.length, 1);
    assert.ok(initialPrompt);
    assert.ok(retainedPrompt);
    assert.doesNotMatch(retainedPrompt, /Do not record this canceled fallback/);
    assert.match(
      retainedPrompt,
      /<model>\nYou are powered by the model Memory model \(id: final, provider: memory-final-fallback\)\.\n<\/model>/,
    );
    const withoutModelSection = (prompt: string) =>
      prompt.replace(/<model>[\s\S]*?<\/model>\n\n/, "");
    const nextSection =
      "<test_section>\nDo not apply a canceled fallback to this ordinary prompt.\n</test_section>";
    assert.equal(
      withoutModelSection(retainedPrompt).replace(`\n\n${nextSection}`, ""),
      withoutModelSection(initialPrompt),
    );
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

  it("keeps the retry budget across fallback and does not let Pi retry the final error", async () => {
    const finalError = "503 transient outage";
    const { requests, messages, triggers } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { finalError },
    );
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, FINAL],
    );
    assert.deepEqual(triggers, ["user", "custom"]);
    const last = messages.at(-1);
    assert.ok(last?.role === "assistant");
    assert.equal(last.errorMessage, "Error: " + finalError);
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
    assert.deepEqual(triggers, ["user", "custom", "custom"]);
    assert.equal(userMessages(messages).length, 1);
  });

  it("keeps an active final model without recording a second model selection", async () => {
    const { requests, modelChanges, restartMarkers } = await promptAfterQuota(
      { enabled: true, maxRetries: 1 },
      { fallback: NORMAL },
    );
    assert.deepEqual(
      requests.map(({ model }) => model.id),
      [NORMAL, NORMAL],
    );
    assert.deepEqual(modelChanges, [NORMAL]);
    assert.equal(restartMarkers.length, 1);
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
