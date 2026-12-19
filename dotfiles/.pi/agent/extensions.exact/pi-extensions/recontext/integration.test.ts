import { Type } from "typebox";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { describe, it } from "bun:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import recontextExtension from "./extension.ts";
import { fakeProvider, memoryRuntime, seedConversation } from "./test-fixture.ts";
import { REPLACEMENT_STATE } from "./projection.ts";
import { AUTO_COMPACTION_REQUEST } from "./provider-gate.ts";
import { sumSessionCostUsd } from "../footer/extension.ts";

interface FixtureOptions {
  virtual?: boolean;
  transform?: boolean;
  transformBlocks?: boolean;
  warming?: boolean;
  counter?: number;
  largeTool?: boolean;
  loopTool?: boolean;
  emptySeed?: boolean;
  expandedInput?: boolean;
  legacySummary?: boolean;
}

async function fixture(options: FixtureOptions = {}) {
  const root = "/tmp/work/dotfiles/cache-preserving-compaction-qa";
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(`${root}/sdk-`);
  mkdirSync(`${directory}/.git`);
  const manager = SessionManager.inMemory(directory);
  const seed = options.emptySeed ? undefined : seedConversation(manager, 12_500);
  if (options.legacySummary && seed)
    manager.appendCompaction("LEGACY STANDARD SUMMARY", seed.old, 1);
  if (options.counter !== undefined)
    manager.appendCustomEntry("handoff-session-counter", {
      type: "handoff-session-counter",
      version: 1,
      count: options.counter,
    });
  const runtime = await memoryRuntime();
  const fake = fakeProvider(
    undefined,
    options.warming
      ? {
          contextWindow: 80_000,
          promptCache: { short: 11 },
          cost: { input: 10, output: 1, cacheRead: 0.01, cacheWrite: 0 },
        }
      : {},
  );
  runtime.registerNativeProvider(fake.provider);
  await runtime.refresh({ allowNetwork: false });
  const physical = runtime.getModel(fake.provider.id, "physical")!;
  const routes: string[] = [];
  let model = physical;
  if (options.virtual) {
    runtime.registerVirtualModel({
      provider: "memory-router",
      id: "auto",
      name: "Memory route",
      thinkingLevels: ["off"],
      route(request) {
        routes.push(request.reason);
        return { model: physical, thinkingLevel: "off" };
      },
    });
    await runtime.refresh({ allowNetwork: false });
    model = runtime.getModel("memory-router", "auto")!;
  }
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 1_000, reserveTokens: 512 },
    retry: { enabled: false },
    cacheWarming: options.warming ? "streaming" : "off",
    defaultTools: [],
  });
  const notices: string[] = [];
  const errors: unknown[] = [];
  const callbacks: string[] = [];
  const warmingDecision = Promise.withResolvers<void>();
  let api!: ExtensionAPI;
  let context!: ExtensionContext;
  let enabled = true;
  let contextCalls = 0;
  let systemCalls = 0;
  const loader = new DefaultResourceLoader({
    cwd: directory,
    agentDir: directory,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "Effective system instructions.",
    extensionFactories: [
      (pi) => {
        if (enabled) recontextExtension(pi);
      },
      (pi) => {
        api = pi;
        if (options.largeTool)
          pi.registerTool({
            name: "large_result",
            label: "Large result",
            description: "Return a synthetic large result.",
            parameters: Type.Object({}),
            async execute() {
              return {
                content: [
                  {
                    type: "text",
                    text: "LARGE_RESULT_BEGIN" + "x".repeat(150_000) + "LARGE_RESULT_END",
                  },
                ],
                details: undefined,
              };
            },
          });
        if (options.loopTool)
          pi.registerTool({
            name: "step_tool",
            label: "Step tool",
            description: "Return a medium-sized step result.",
            parameters: Type.Object({ step: Type.Number() }),
            async execute(_toolCallId, params) {
              return {
                content: [
                  {
                    type: "text",
                    text: `STEP_RESULT_${params.step}:` + "s".repeat(12_000),
                  },
                ],
                details: undefined,
              };
            },
          });
        pi.on("session_start", (_event, ctx) => {
          context = ctx;
        });
        pi.on("context", (event) => {
          contextCalls++;
          if (options.expandedInput)
            return {
              messages: event.messages.map((message) =>
                message.role === "user" && JSON.stringify(message.content).includes("EXPAND INPUT")
                  ? { ...message, content: "EXPANDED INPUT" + "x".repeat(150_000) }
                  : message,
              ),
            };
          if (options.transformBlocks)
            return {
              messages: event.messages.map((message) =>
                message.role === "user" && Array.isArray(message.content)
                  ? {
                      ...message,
                      content: message.content.map((block) =>
                        block.type === "text" && block.text.includes("LOOP_TASK")
                          ? { ...block, text: `HOOK_TRANSFORMED ${block.text}` }
                          : block,
                      ),
                    }
                  : message,
              ),
            };
          if (!options.transform) return;
          return {
            messages: event.messages.map((message) =>
              message.role === "user" && typeof message.content === "string"
                ? { ...message, content: `TRANSFORMED ${message.content}` }
                : message,
            ),
          };
        });
        pi.on("context_with_system", (event) => {
          systemCalls++;
          if (!options.transform) return;
          return {
            messages: event.messages.map((message, index) =>
              index === 0 && message.role === "system"
                ? {
                    ...message,
                    content: `${typeof message.content === "string" ? message.content : ""}\nFINAL SYSTEM TRANSFORM`,
                  }
                : message,
            ),
          };
        });
        pi.on("before_provider_request", () => {
          callbacks.push("payload");
        });
        pi.on("after_provider_response", (event) => {
          callbacks.push(`response:${event.status}`);
        });
        pi.on("provider_stream_event", () => {
          callbacks.push("stream");
        });
        pi.on("cache_warming_decision", () => {
          warmingDecision.resolve();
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
    tools: [
      ...(options.largeTool ? ["large_result"] : []),
      ...(options.loopTool ? ["step_tool"] : []),
    ],
  });
  await session.bindExtensions({
    mode: "rpc",
    uiContext: {
      ...session.extensionRunner.getUIContext(),
      notify(message) {
        notices.push(message);
      },
      async select() {
        return "Yes, recontext";
      },
    },
    onError(error) {
      errors.push(error);
    },
  });
  let didShutdown = false;
  async function shutdown(reason: "new" | "quit") {
    didShutdown = true;
    await session.extensionRunner.emit({ type: "session_shutdown", reason });
  }
  async function dispose() {
    try {
      if (!didShutdown) await shutdown("quit");
    } finally {
      session.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  }
  function disable() {
    enabled = false;
  }
  function getContext() {
    return context;
  }
  function getApi() {
    return api;
  }
  function hookCounts() {
    return { context: contextCalls, system: systemCalls };
  }
  return {
    ...fake,
    runtime,
    manager,
    physical,
    session,
    notices,
    errors,
    callbacks,
    warmingDecision,
    routes,
    dispose,
    shutdown,
    disable,
    getContext,
    getApi,
    hookCounts,
  };
}

function stateCount(h: Awaited<ReturnType<typeof fixture>>) {
  return h.manager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === REPLACEMENT_STATE).length;
}

function currentModelText(h: Awaited<ReturnType<typeof fixture>>) {
  return JSON.stringify(convertToLlm(h.manager.buildSessionProjection().messages));
}

describe("real AgentSession automatic compaction", () => {
  for (const summaryReason of ["stop", "error", "aborted"] as const) {
    it(`keeps summary ${summaryReason} usage out of standard totals and footer cost`, async () => {
      const h = await fixture({ virtual: true });
      try {
        h.state.summaryReason = summaryReason;
        h.state.summaryUsage = {
          input: 1200,
          output: 90,
          cacheRead: 300,
          cacheWrite: 40,
          totalTokens: 1630,
          cost: { input: 0.012, output: 0.009, cacheRead: 0.003, cacheWrite: 0.004, total: 0.028 },
        };
        const before = h.session.getSessionStats();
        const footerCostBefore = sumSessionCostUsd(h.manager.getEntries());
        await h.session.prompt("new user prompt", { source: "extension" });
        const after = h.session.getSessionStats();
        assert.deepEqual(after.tokens, before.tokens);
        assert.equal(after.cost, before.cost);
        assert.equal(sumSessionCostUsd(h.manager.getEntries()), footerCostBefore);
        const logs = h.manager
          .getEntries()
          .filter(
            (entry) => entry.type === "custom" && entry.customType === AUTO_COMPACTION_REQUEST,
          );
        assert.equal(logs.length, 1);
        assert.match(JSON.stringify(logs), /physical/);
        assert.match(JSON.stringify(logs), /0.028/);
        assert.doesNotMatch(
          currentModelText(h),
          /recontext-auto-compaction-request|finishedAt|requestId/,
        );
        assert.deepEqual(
          h.callbacks,
          summaryReason === "stop" ? ["payload", "response:200", "stream"] : [],
        );
        if (summaryReason === "stop") {
          await h.session.reload();
          await h.session.prompt("after reload", { source: "extension" });
          assert.equal(
            h.manager
              .getEntries()
              .filter(
                (entry) => entry.type === "custom" && entry.customType === AUTO_COMPACTION_REQUEST,
              ).length,
            1,
          );
        }
        assert.deepEqual(h.errors, []);
      } finally {
        await h.dispose();
      }
    });
  }

  it("records interruption in the shutdown hook before a replacement session and ignores late usage", async () => {
    const h = await fixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      h.state.beforeReply = async (capture) => {
        if (capture.kind !== "summary") return;
        started.resolve();
        await release.promise;
      };
      const pending = h.session.prompt("new user prompt", { source: "extension" });
      await started.promise;
      await h.shutdown("new");
      const logs = h.manager
        .getEntries()
        .filter((entry) => entry.type === "custom" && entry.customType === AUTO_COMPACTION_REQUEST);
      assert.equal(logs.length, 1);
      assert.match(JSON.stringify(logs), /owner_closed/);
      await pending;
      h.manager.newSession();
      release.resolve();
      for (let i = 0; i < 30; i++) await Promise.resolve();
      assert.deepEqual(h.manager.getEntries(), []);
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary"],
      );
      assert.deepEqual(h.errors, []);
    } finally {
      release.resolve();
      await h.dispose();
    }
  });
  it("uses physical routing and both context transformations once before the final provider fork", async () => {
    const h = await fixture({ virtual: true, transform: true });
    try {
      await h.session.prompt("new user prompt", { source: "extension" });
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      const [summary, normal] = h.state.requests;
      assert.equal(summary!.model.id, "physical");
      assert.equal(summary!.model.provider, h.provider.id);
      assert.strictEqual(summary!.model, normal!.model);
      assert.deepEqual(h.routes, ["user"]);
      assert.deepEqual(h.hookCounts(), { context: 1, system: 1 });
      assert.match(JSON.stringify(summary!.context), /FINAL SYSTEM TRANSFORM/);
      assert.match(JSON.stringify(summary!.context), /TRANSFORMED OLD /);
      assert.match(JSON.stringify(normal!.context), /TRANSFORMED RECENT/);
      assert.doesNotMatch(JSON.stringify(normal!.context), /OLD |old answer/);
      assert.equal(stateCount(h), 1);
      assert.ok(h.manager.getEntries().some((entry) => entry.type === "context_edit"));
      assert.doesNotMatch(currentModelText(h), /OLD |old answer/);
      assert.match(JSON.stringify(h.manager.getEntries()), /OLD |old answer/);
      assert.deepEqual(h.callbacks, ["payload", "response:200", "stream"]);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  for (const delivery of ["steer", "followUp"] as const) {
    it(`keeps ${delivery} input queued during summary and uses its full original content later`, async () => {
      const h = await fixture();
      try {
        let queued = false;
        h.state.beforeReply = async (capture) => {
          if (capture.kind !== "summary" || queued) return;
          queued = true;
          assert.equal(
            await h.session[delivery]("QUEUED ORIGINAL INPUT", undefined, { source: "extension" }),
            "queued",
          );
        };
        await h.session.prompt("new user prompt", { source: "extension" });
        assert.equal(stateCount(h), 1);
        assert.ok(
          h.state.requests.some(
            (request) =>
              request.kind === "normal" &&
              JSON.stringify(request.context.messages).includes("QUEUED ORIGINAL INPUT"),
          ),
        );
        assert.match(currentModelText(h), /QUEUED ORIGINAL INPUT/);
        assert.doesNotMatch(currentModelText(h), /OLD |old answer/);
        assert.deepEqual(h.session.getSteeringMessages(), []);
        assert.deepEqual(h.session.getFollowUpMessages(), []);
        assert.deepEqual(h.errors, []);
      } finally {
        await h.dispose();
      }
    });
  }

  it("checks a newly expanded request before any lower provider send", async () => {
    const h = await fixture({ expandedInput: true });
    try {
      await h.session.prompt("EXPAND INPUT", { source: "extension" });
      assert.deepEqual(h.state.requests, []);
      assert.equal(stateCount(h), 0);
      assert.match(JSON.stringify(h.manager.getEntries()), /EXPAND INPUT/);
      assert.equal(h.notices.length, 1);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("keeps an oversized new tool result whole and blocks the next lower ordinary stream", async () => {
    const h = await fixture({ largeTool: true });
    try {
      h.state.beforeReply = (capture) => {
        if (capture.kind !== "normal") return;
        if (h.state.requests.filter((request) => request.kind === "normal").length > 1) {
          h.state.normalReason = "stop";
          h.state.normalContent = undefined;
          return;
        }
        h.state.normalReason = "toolUse";
        h.state.normalContent = [
          { type: "toolCall", id: "large-call", name: "large_result", arguments: {} },
        ];
      };
      await h.session.prompt("produce the large fixture result", { source: "extension" });
      const result = h.manager
        .getBranch()
        .find(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "toolResult" &&
            entry.message.toolName === "large_result",
        );
      assert.ok(
        result?.type === "message" && result.message.role === "toolResult",
        JSON.stringify(
          h.manager
            .getBranch()
            .filter((entry) => entry.type === "message" && entry.message.role === "toolResult"),
        ),
      );
      const content = result.message.content[0];
      assert.ok(content?.type === "text");
      const expectedResult = "LARGE_RESULT_BEGIN" + "x".repeat(150_000) + "LARGE_RESULT_END";
      assert.equal(content.text.length, expectedResult.length);
      assert.equal(content.text, expectedResult);
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      assert.equal(stateCount(h), 1);
      assert.match(h.notices.at(-1)!, /context limit\. The request was not sent\./);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("persists successful summary edits even when the ordinary turn ends in error", async () => {
    const h = await fixture({ counter: 2 });
    try {
      h.state.normalReason = "error";
      await h.session.prompt("failed ordinary turn", { source: "extension" });
      assert.equal(stateCount(h), 1);
      assert.ok(h.manager.getEntries().some((entry) => entry.type === "context_edit"));
      assert.doesNotMatch(currentModelText(h), /OLD |old answer/);
      const counters = h.manager
        .getBranch()
        .filter(
          (entry) => entry.type === "custom" && entry.customType === "handoff-session-counter",
        );
      assert.equal(counters.length, 1);
      assert.equal((counters[0] as { data: { count: number } }).data.count, 2);
      h.state.normalReason = "stop";
      const before = h.state.requests.length;
      await h.session.prompt("retry as a new user request", { source: "extension" });
      assert.deepEqual(
        h.state.requests.slice(before).map((request) => request.kind),
        ["normal"],
      );
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("keeps summary 429 isolated from ordinary callbacks and sends no ordinary stream", async () => {
    const h = await fixture();
    try {
      h.state.summaryReason = "error";
      const raw = JSON.stringify(h.manager.getEntries());
      await h.session.prompt("new user prompt", { source: "extension" });
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary"],
      );
      assert.deepEqual(h.callbacks, []);
      assert.equal(stateCount(h), 0);
      assert.equal(
        h.manager.getEntries().filter((entry) => entry.type === "context_edit").length,
        0,
      );
      assert.match(JSON.stringify(h.manager.getEntries()), /OLD |old answer/);
      assert.ok(raw.includes("OLD "));
      assert.match(h.notices[0]!, /not accepted/);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("compacts an immutable prior summary without editing it and keeps it suppressed on the following request", async () => {
    const h = await fixture({ legacySummary: true });
    try {
      const legacy = structuredClone(
        h.manager.getBranch().find((entry) => entry.type === "compaction"),
      );
      await h.session.prompt("new user prompt", { source: "extension" });
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      assert.match(JSON.stringify(h.state.requests[0]!.context), /LEGACY STANDARD SUMMARY/);
      assert.doesNotMatch(
        JSON.stringify(h.state.requests[1]!.context),
        /LEGACY STANDARD SUMMARY|OLD |old answer/,
      );
      await h.session.prompt("following user prompt", { source: "extension" });
      assert.doesNotMatch(
        JSON.stringify(h.state.requests.at(-1)!.context),
        /LEGACY STANDARD SUMMARY|OLD |old answer/,
      );
      assert.deepEqual(h.manager.getEntry(legacy!.id), legacy);
      assert.equal(stateCount(h), 1);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("maintains state and a fresh provider gate after actual extension reload", async () => {
    const h = await fixture();
    try {
      await h.session.prompt("new user prompt", { source: "extension" });
      const oldGate = h.runtime.getRegisteredNativeProvider(h.provider.id);
      await h.session.reload();
      assert.notStrictEqual(h.runtime.getRegisteredNativeProvider(h.provider.id), oldGate);
      await h.session.prompt("after reload", { source: "extension" });
      assert.equal(stateCount(h), 1);
      assert.doesNotMatch(JSON.stringify(h.state.requests.at(-1)!.context), /OLD |old answer/);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("leaves the provider registration unchanged when Pi quits", async () => {
    const h = await fixture();
    try {
      await h.session.prompt("new user prompt", { source: "extension" });
      const gate = h.runtime.getRegisteredNativeProvider(h.provider.id);
      assert.ok(gate && gate !== h.provider);
      await h.shutdown("quit");
      assert.strictEqual(h.runtime.getRegisteredNativeProvider(h.provider.id), gate);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("restores the underlying provider when reload disables the extension", async () => {
    const h = await fixture();
    try {
      h.disable();
      await h.session.reload();
      assert.strictEqual(h.runtime.getRegisteredNativeProvider(h.provider.id), h.provider);
      assert.equal(stateCount(h), 0);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("leaves standard manual compaction available with its original entry type", async () => {
    const h = await fixture();
    try {
      const result = await h.session.compact();
      assert.match(result.summary, /Normal reply/);
      assert.equal(h.manager.getBranch().filter((entry) => entry.type === "compaction").length, 1);
      assert.equal(stateCount(h), 0);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("stops a real SDK cache-warming decision while summary owns the session affinity", async () => {
    const h = await fixture({ warming: true });
    try {
      for (const entry of h.manager.getBranch()) {
        if (entry.type === "message" && entry.message.role === "assistant")
          entry.message.usage = { ...entry.message.usage, input: 50_000, totalTokens: 50_000 };
      }
      h.state.beforeReply = async (capture) => {
        if (capture.kind === "summary") await h.warmingDecision.promise;
      };
      await h.session.prompt("new user prompt", { source: "extension" });
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      assert.equal(
        h.state.requests.some((request) => request.options.maxTokens === 1),
        false,
      );
      assert.equal(h.state.maxActive, 1);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("compacts and re-compacts mid-turn tool rounds in a single-turn AgentSession loop", async () => {
    const h = await fixture({ emptySeed: true, loopTool: true });
    try {
      let normalCount = 0;
      let summaryCount = 0;
      h.state.beforeReply = (capture) => {
        if (capture.kind === "summary") {
          summaryCount++;
          h.state.summaryText = `LOOP_SUMMARY_${summaryCount}`;
          return;
        }
        normalCount++;
        if (normalCount <= 4) {
          h.state.normalReason = "toolUse";
          h.state.normalContent = [
            {
              type: "toolCall",
              id: `step-${normalCount}`,
              name: "step_tool",
              arguments: { step: normalCount },
            },
          ];
          return;
        }
        h.state.normalReason = "stop";
        h.state.normalContent = undefined;
      };

      await h.session.prompt("SINGLE_TURN_TASK", { source: "extension" });
      const summaries = h.state.requests.filter((request) => request.kind === "summary");
      const normals = h.state.requests.filter((request) => request.kind === "normal");
      assert.ok(summaries.length >= 2, `expected at least 2 summaries, got ${summaries.length}`);
      assert.equal(normals.length, 5);
      const finalNormalText = JSON.stringify(normals.at(-1)!.context.messages);
      assert.match(finalNormalText, /SINGLE_TURN_TASK/);
      assert.match(finalNormalText, new RegExp(`LOOP_SUMMARY_${summaries.length}`));
      assert.doesNotMatch(finalNormalText, /LOOP_SUMMARY_1/);
      assert.match(finalNormalText, /STEP_RESULT_4:/);
      assert.doesNotMatch(finalNormalText, /STEP_RESULT_1:|STEP_RESULT_2:/);
      assert.equal(stateCount(h), summaries.length);
      assert.match(currentModelText(h), /SINGLE_TURN_TASK/);
      assert.match(currentModelText(h), new RegExp(`LOOP_SUMMARY_${summaries.length}`));
      assert.doesNotMatch(currentModelText(h), /LOOP_SUMMARY_1|STEP_RESULT_1:/);
      assert.match(JSON.stringify(h.manager.getEntries()), /STEP_RESULT_1:/);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });

  it("preserves context hook transformations on the ongoing input during tool-round compaction", async () => {
    const h = await fixture({ emptySeed: true, loopTool: true, transformBlocks: true });
    try {
      let normalCount = 0;
      h.state.beforeReply = (capture) => {
        if (capture.kind === "summary") {
          h.state.summaryText = "TRANSFORMED_LOOP_SUMMARY";
          return;
        }
        normalCount++;
        if (normalCount <= 2) {
          h.state.normalReason = "toolUse";
          h.state.normalContent = [
            {
              type: "toolCall",
              id: `step-${normalCount}`,
              name: "step_tool",
              arguments: { step: normalCount },
            },
          ];
          return;
        }
        h.state.normalReason = "stop";
        h.state.normalContent = undefined;
      };

      await h.session.prompt("LOOP_TASK", { source: "extension" });
      const summaries = h.state.requests.filter((request) => request.kind === "summary");
      const normals = h.state.requests.filter((request) => request.kind === "normal");
      assert.equal(summaries.length, 1);
      assert.equal(normals.length, 3);
      assert.match(JSON.stringify(summaries[0]!.context.messages), /HOOK_TRANSFORMED LOOP_TASK/);
      assert.match(JSON.stringify(normals[2]!.context.messages), /HOOK_TRANSFORMED LOOP_TASK/);
      assert.match(JSON.stringify(normals[2]!.context.messages), /TRANSFORMED_LOOP_SUMMARY/);
      assert.doesNotMatch(JSON.stringify(normals[2]!.context.messages), /STEP_RESULT_1:/);
      assert.match(JSON.stringify(normals[2]!.context.messages), /STEP_RESULT_2:/);
      assert.doesNotMatch(currentModelText(h), /HOOK_TRANSFORMED LOOP_TASK/);
      assert.match(currentModelText(h), /LOOP_TASK/);
      assert.match(currentModelText(h), /TRANSFORMED_LOOP_SUMMARY/);
      assert.deepEqual(h.errors, []);
    } finally {
      await h.dispose();
    }
  });
});
