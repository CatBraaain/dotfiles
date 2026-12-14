import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "bun:test";
import { convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream,
  getCurrentSystemPrompt,
  getCurrentTools,
  normalizeContext,
  type Api,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import {
  AUTO_COMPACTION_REQUEST,
  installProviderGates,
  registerProviderDispatchLayer,
  type AutoCompactionRequest,
} from "./provider-gate.ts";
import { createReplacement, pendingProjection, REPLACEMENT_STATE } from "./projection.ts";
import { SUMMARY_INSTRUCTION, estimateInput, remainingTokens } from "./auto-compaction.ts";
import {
  appendToolRound,
  assistant,
  commitDrafts,
  fakeProvider,
  gateFixture,
  seedConversation,
  withTotalTokens,
} from "./test-fixture.ts";

async function send(
  h: Awaited<ReturnType<typeof gateFixture>>,
  options: SimpleStreamOptions = {},
  simple = true,
) {
  const context = normalizeContext({
    messages: convertToLlm(h.manager.buildSessionProjection().messages),
  });
  const effective = { sessionId: h.manager.getSessionId(), ...options };
  const stream = simple
    ? h.registry.streamSimple(h.model, context, effective)
    : h.registry.stream(h.model, context, effective);
  return stream.result();
}

function states(h: Awaited<ReturnType<typeof gateFixture>>) {
  return h.manager
    .getBranch()
    .filter((entry) => entry.type === "custom" && entry.customType === REPLACEMENT_STATE);
}

describe("final provider preflight", () => {
  it("forks the captured physical model and exact prefix, isolates callbacks, then sends the compressed request", async () => {
    const h = await gateFixture();
    try {
      const ids = seedConversation(h.manager, 10_000);
      const oldUser = h.manager.getEntry(ids.old);
      assert.ok(oldUser?.type === "message" && oldUser.message.role === "user");
      oldUser.message.content = [
        { type: "text", text: "OLD " + "x".repeat(10_000) },
        { type: "image", data: "opaque-image-data", mimeType: "image/png" },
      ];
      const oldAssistant = h.manager
        .getBranch()
        .find((entry) => entry.type === "message" && entry.message.role === "assistant");
      assert.ok(oldAssistant?.type === "message" && oldAssistant.message.role === "assistant");
      oldAssistant.message.content.push({
        type: "thinking",
        thinking: "retained thought",
        thinkingSignature: "opaque-signature",
      });
      const normalContext = { messages: convertToLlm(h.manager.buildSessionProjection().messages) };
      const callbackKinds: string[] = [];
      const options = {
        sessionId: h.manager.getSessionId(),
        apiKey: "resolved-request-key",
        headers: { "X-Request": "keep" },
        env: { SYNTHETIC: "keep" },
        transport: "websocket" as const,
        cacheRetention: "long" as const,
        identity: { name: "test-client", version: "1" },
        metadata: { affinity: "keep" },
        timeoutMs: 1_000,
        maxRetryDelayMs: 42,
        maxRetries: 0,
        onPayload(payload: unknown) {
          callbackKinds.push(`payload:${(payload as { kind: string }).kind}`);
        },
        onResponse(response: { status: number }) {
          callbackKinds.push(`response:${response.status}`);
        },
        onProviderStreamEvent(data: unknown) {
          callbackKinds.push(`stream:${(data as { kind: string }).kind}`);
        },
      };
      const result = await h.registry.streamSimple(h.model, normalContext, options).result();
      assert.equal(result.stopReason, "stop");
      const [summary, normal] = h.state.requests;
      assert.deepEqual(h.state.timeline, [
        "summary:start",
        "summary:end",
        "normal:start",
        "normal:end",
      ]);
      assert.equal(h.state.maxActive, 1);
      assert.strictEqual(summary!.model, normal!.model);
      assert.deepEqual(summary!.context.messages.slice(0, 3), normalContext.messages.slice(0, 3));
      assert.strictEqual(summary!.context.messages[2], normalContext.messages[2]);
      assert.equal(summary!.context.messages.at(-1)?.content, SUMMARY_INSTRUCTION);
      for (const key of [
        "sessionId",
        "apiKey",
        "headers",
        "env",
        "transport",
        "cacheRetention",
        "identity",
        "metadata",
        "timeoutMs",
        "maxRetryDelayMs",
        "maxRetries",
      ] as const)
        assert.deepEqual(summary!.options[key], normal!.options[key], key);
      assert.equal(summary!.options.onPayload, undefined);
      assert.equal(summary!.options.onResponse, undefined);
      assert.equal(summary!.options.onProviderStreamEvent, undefined);
      assert.equal(summary!.options.telemetry, undefined);
      assert.deepEqual(callbackKinds, ["payload:normal", "response:200", "stream:normal"]);
      assert.doesNotMatch(JSON.stringify(normal!.context), /OLD |old answer/);
      assert.match(JSON.stringify(normal!.context), /Saved goals|RECENT|PENDING/);
      assert.strictEqual(normal!.context.messages.at(-1), normalContext.messages.at(-1));
      assert.match(JSON.stringify(h.manager.getEntries()), /OLD |old answer/);
      assert.equal(states(h).length, 1);
      assert.equal(
        h.manager.getEntries().filter((entry) => entry.type === "context_edit").length,
        0,
      );
      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      assert.deepEqual(
        convertToLlm(h.manager.buildSessionProjection().messages),
        normal!.context.messages,
      );
      assert.deepEqual(h.notices, []);
    } finally {
      h.gates.close();
    }
  });

  it("passes a fitting request through without summarization", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 100);
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["normal"],
      );
      assert.deepEqual(states(h), []);
    } finally {
      h.gates.close();
    }
  });

  for (const reason of ["error", "aborted", "length", "toolUse"] as const) {
    it(`keeps raw and performs zero lower normal streams after summary ${reason}`, async () => {
      const h = await gateFixture();
      try {
        seedConversation(h.manager, 12_500);
        const raw = h.manager.getEntries();
        h.state.summaryReason = reason;
        const callbacks: unknown[] = [];
        const result = await send(h, {
          onPayload(payload) {
            callbacks.push(payload);
          },
          onResponse(response) {
            callbacks.push(response);
          },
          onProviderStreamEvent(data) {
            callbacks.push(data);
          },
        });
        assert.equal(result.stopReason, "aborted");
        assert.deepEqual(
          h.state.requests.map((request) => request.kind),
          ["summary"],
        );
        assert.deepEqual(
          h.manager
            .getEntries()
            .filter(
              (entry) => entry.type !== "custom" || entry.customType !== AUTO_COMPACTION_REQUEST,
            ),
          raw,
        );
        assert.deepEqual(callbacks, []);
        assert.equal(h.notices.length, 1);
      } finally {
        h.gates.close();
      }
    });
  }

  it("rejects an empty summary without any normal stream or replacement", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.state.summaryText = " \n";
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary"],
      );
      assert.deepEqual(states(h), []);
    } finally {
      h.gates.close();
    }
  });

  it("checks the actual summary again and refuses an over-budget result", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.state.summaryText = "x".repeat(150_000);
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary"],
      );
      assert.deepEqual(states(h), []);
    } finally {
      h.gates.close();
    }
  });

  it("does not call even the summary provider after an initial abort", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.controller.abort();
      const result = await h.registry
        .getProvider(h.provider.id)!
        .streamSimple(
          h.model,
          normalizeContext({ messages: convertToLlm(h.manager.buildSessionProjection().messages) }),
          { sessionId: h.manager.getSessionId(), signal: h.controller.signal },
        )
        .result();
      assert.equal(result.stopReason, "aborted");
      assert.deepEqual(h.state.requests, []);
    } finally {
      h.gates.close();
    }
  });

  it("adopts a summary after only the session name and extension metadata were appended", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.state.beforeReply = (capture) => {
        if (capture.kind !== "summary") return;
        h.manager.appendSessionInfo("New name");
        h.manager.appendCustomEntry("example-extension-state", { ready: true });
      };
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      assert.equal(states(h).length, 1);
      assert.equal(h.manager.getSessionName(), "New name");
    } finally {
      h.gates.close();
    }
  });

  for (const change of ["abort", "branch", "session", "new-input", "projection"] as const) {
    it(`discards an unapplied summary after ${change} during generation`, async () => {
      const h = await gateFixture();
      try {
        const ids = seedConversation(h.manager, 12_500);
        h.state.beforeReply = (capture) => {
          if (capture.kind !== "summary") return;
          if (change === "abort") h.controller.abort();
          if (change === "branch") h.manager.branch(ids.old);
          if (change === "session") h.manager.newSession();
          if (change === "new-input")
            h.manager.appendMessage({ role: "user", content: "NEW INPUT", timestamp: 100 });
          if (change === "projection") h.manager.appendCustomEntry(REPLACEMENT_STATE, {});
        };
        const result = await send(h, { signal: h.controller.signal });
        assert.equal(result.stopReason, "aborted");
        assert.deepEqual(
          h.state.requests.map((request) => request.kind),
          ["summary"],
        );
        assert.equal(states(h).length, change === "projection" ? 1 : 0);
      } finally {
        h.gates.close();
      }
    });
  }

  it("stops without sending and explains manual recovery when no compaction candidate fits", async () => {
    const h = await gateFixture();
    try {
      h.manager.appendMessage({
        role: "user",
        content: "new input" + "x".repeat(150_000),
        timestamp: 1,
      });
      const raw = h.manager.getEntries();
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(h.state.requests, []);
      assert.deepEqual(h.manager.getEntries(), raw);
      const [warning] = h.notices;
      assert.ok(warning);
      assert.match(warning, /context limit\. The request was not sent\./);
      assert.match(
        warning,
        /Use \/model to select a model with a larger context window and run \/compact\. If compaction succeeds, use \/model to switch back and retry\./,
      );
    } finally {
      h.gates.close();
    }
  });

  it("keeps a successful summary when the subsequent ordinary request fails", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.state.normalReason = "error";
      assert.equal((await send(h)).stopReason, "error");
      assert.equal(states(h).length, 1);
      assert.ok(pendingProjection(h.manager).drafts.length > 0);
      assert.match(JSON.stringify(h.manager.getEntries()), /OLD /);
    } finally {
      h.gates.close();
    }
  });

  it("uses the finite request timeout as a summary abort boundary", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.state.beforeReply = async (capture) => {
        if (capture.kind !== "summary") return;
        await new Promise<void>((resolve) =>
          capture.options.signal!.addEventListener("abort", () => resolve(), { once: true }),
        );
      };
      assert.equal((await send(h, { timeoutMs: 20 })).stopReason, "aborted");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary"],
      );
      assert.deepEqual(states(h), []);
    } finally {
      h.gates.close();
    }
  });
});

describe("model-independent compaction", () => {
  const model = { api: "anthropic-messages", contextWindow: 24_000, maxTokens: 8_000 } as const;

  for (const fits of [true, false]) {
    it(`checks the actual summary for reply room: ${fits ? "applies" : "rejects"}`, async () => {
      const h = await gateFixture(model);
      try {
        seedConversation(h.manager, 14_800);
        h.manager.appendMessage({ role: "user", content: "p".repeat(24_500), timestamp: 7 });
        h.state.summaryText = "s".repeat(fits ? 10_000 : 31_500);
        const options = { maxTokens: 7_000, samplingParams: { max_output_tokens: 6_500 } };
        const result = await send(h, options);
        assert.deepEqual(
          h.state.requests.map((request) => request.kind),
          fits ? ["summary", "normal"] : ["summary"],
        );
        const [summary, normal] = h.state.requests;
        assert.ok(remainingTokens(h.model, summary!.context.messages) < 32_768);
        assert.equal(summary!.options.maxTokens, options.maxTokens);
        assert.deepEqual(summary!.options.samplingParams, options.samplingParams);
        assert.equal(result.stopReason, fits ? "stop" : "aborted");
        assert.equal(states(h).length, fits ? 1 : 0);
        if (normal) {
          assert.strictEqual(summary!.model, normal.model);
          assert.equal(normal.options.maxTokens, options.maxTokens);
          assert.ok(remainingTokens(h.model, normal.context.messages) < 32_768);
          assert.doesNotMatch(JSON.stringify(normal.context), /OLD /);
          assert.match(JSON.stringify(normal.context), /RECENT/);
        }
      } finally {
        h.gates.close();
      }
    });
  }

  it("accepts a summary longer than 32,768 tokens without adding output limits to either request", async () => {
    const h = await gateFixture({ ...model, contextWindow: 80_000, maxTokens: 64_000 });
    try {
      seedConversation(h.manager, 75_000);
      h.manager.appendMessage({ role: "user", content: "p".repeat(35_000), timestamp: 7 });
      h.state.summaryText = "s".repeat(33_000 * 3.5);
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      for (const { options } of h.state.requests) {
        assert.equal(options.maxTokens, undefined);
        assert.equal(options.samplingParams, undefined);
      }
      assert.ok(JSON.stringify(h.state.requests[1]!.context).includes(h.state.summaryText));
      assert.equal(states(h).length, 1);
    } finally {
      h.gates.close();
    }
  });

  for (const failure of ["context_length_exceeded", "length"] as const) {
    it(`keeps the original messages and does not retry or send normally after summary ${failure}`, async () => {
      const h = await gateFixture(model);
      try {
        seedConversation(h.manager);
        h.manager.appendMessage(assistant(h.model, "finished", "stop", 7));
        const original = h.manager.buildSessionProjection().messages;
        if (failure === "length") h.state.summaryReason = "length";
        else
          h.state.beforeReply = () => {
            throw new Error(failure);
          };
        assert.equal((await send(h)).stopReason, "aborted");
        assert.deepEqual(
          h.state.requests.map((request) => request.kind),
          ["summary"],
        );
        assert.deepEqual(states(h), []);
        assert.deepEqual(h.manager.buildSessionProjection().messages, original);
        assert.equal(h.notices.length, 1);
        assert.ok(h.notices[0]!.includes(failure));
        assert.equal(
          requestLogs(h)[0]?.reason,
          failure === "length" ? "stop_length" : "stop_error",
        );
      } finally {
        h.gates.close();
      }
    });
  }

  for (const error of [
    undefined,
    "context_length_exceeded: input exceeds the context window",
    "insufficient_quota: You exceeded your current quota",
  ]) {
    it(`sends the original just-under-limit input once and forwards ${error ?? "success"}`, async () => {
      const h = await gateFixture(model);
      try {
        const content = "x".repeat((model.contextWindow - 1) * 3.5);
        h.manager.appendMessage({ role: "user", content, timestamp: 1 });
        if (error)
          h.state.beforeReply = () => {
            throw new Error(error);
          };
        const result = await send(h, { maxTokens: 7_000 });
        assert.deepEqual(
          h.state.requests.map((request) => request.kind),
          ["normal"],
        );
        const normal = h.state.requests[0]!;
        assert.equal(normal.context.messages.at(-1)?.content, content);
        assert.equal(normal.options.maxTokens, 7_000);
        assert.equal(result.stopReason, error ? "error" : "stop");
        assert.equal(result.errorMessage, error ? `Error: ${error}` : undefined);
        assert.deepEqual(h.notices, []);
        assert.deepEqual(requestLogs(h), []);
      } finally {
        h.gates.close();
      }
    });
  }

  for (const excess of [0, 1]) {
    it(`does not send candidate-free input at context limit + ${excess}`, async () => {
      const h = await gateFixture(model);
      try {
        h.manager.appendMessage({
          role: "user",
          content: "x".repeat(model.contextWindow * 3.5 + excess),
          timestamp: 1,
        });
        assert.equal((await send(h)).stopReason, "aborted");
        assert.deepEqual(h.state.requests, []);
        assert.equal(h.notices.length, 1);
        assert.match(h.notices[0]!, /context limit/);
      } finally {
        h.gates.close();
      }
    });
  }

  it("does not send the candidate-free fallback if the session is cancelled just before dispatch", async () => {
    const h = await gateFixture(model);
    const unregister = registerProviderDispatchLayer({
      name: "cancel-fallback",
      appliesTo: (_, options) => options.sessionId === h.manager.getSessionId(),
      wrap: (_model, _options, next) => {
        h.controller.abort();
        return next();
      },
    });
    try {
      h.manager.appendMessage({ role: "user", content: "x".repeat(30_000), timestamp: 1 });
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(h.state.requests, []);
      assert.match(h.notices[0]!, /cancelled before normal dispatch/);
    } finally {
      unregister();
      h.gates.close();
    }
  });
});

describe("model-independent compaction threshold", () => {
  for (const [api, maxTokens] of [
    ["openai-codex-responses", 128_000],
    ["openai-responses", 16_384],
    ["anthropic-messages", 64_000],
  ] as const) {
    for (const remaining of [32_767, 32_768]) {
      it(`${api} with ${remaining} remaining tokens ${remaining < 32_768 ? "compacts" : "passes through"}`, async () => {
        const h = await gateFixture({ api, contextWindow: 272_000, maxTokens });
        try {
          seedConversation(h.manager);
          const messages = convertToLlm(h.manager.buildSessionProjection().messages);
          const padding = h.model.contextWindow - remaining - estimateInput(messages);
          h.manager.appendMessage({
            role: "user",
            content: "x".repeat(Math.floor(padding * 3.5)),
            timestamp: 7,
          });
          const options = { maxTokens: 1_000, samplingParams: { max_output_tokens: 500 } };
          assert.equal((await send(h, options, api !== "openai-responses")).stopReason, "stop");
          assert.deepEqual(
            h.state.requests.map(({ kind }) => kind),
            remaining < 32_768 ? ["summary", "normal"] : ["normal"],
          );
          for (const capture of h.state.requests) {
            assert.equal(capture.options.maxTokens, options.maxTokens);
            assert.deepEqual(capture.options.samplingParams, options.samplingParams);
            assert.equal(capture.model.maxTokens, maxTokens);
          }
        } finally {
          h.gates.close();
        }
      });
    }
  }
});

describe("session serialization and provider wrapper restoration", () => {
  it("serializes warming, summary, normal dispatch and unmarked requests with a different ID", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      h.state.beforeReply = async (capture) => {
        if (capture.kind === "normal" && capture.options.maxTokens === 1) {
          started.resolve();
          await release.promise;
        }
      };
      const warm = h.registry
        .streamSimple(
          h.model,
          { messages: [{ role: "system", content: "cache prefix", timestamp: 1 }] },
          { maxTokens: 1, sessionId: h.manager.getSessionId() },
        )
        .result();
      await started.promise;
      const normal = send(h);
      const unmarked = send(h, { sessionId: "unmarked-request" });
      await Promise.resolve();
      const requestsWhileWarm = h.state.requests.length;
      release.resolve();
      await Promise.all([warm, normal, unmarked]);
      assert.equal(requestsWhileWarm, 1);
      assert.deepEqual(h.state.timeline, [
        "normal:start",
        "normal:end",
        "summary:start",
        "summary:end",
        "normal:start",
        "normal:end",
        "normal:start",
        "normal:end",
      ]);
      assert.equal(h.state.requests.at(-1)?.options.sessionId, "unmarked-request");
      assert.equal(h.state.maxActive, 1);
      assert.equal(h.gates.isBusy(), false);
    } finally {
      h.gates.close();
    }
  });

  it("keeps the affinity leased after timeout until an uncooperative summary stream ends, including reload", async () => {
    const h = await gateFixture();
    const release = Promise.withResolvers<void>();
    let reloaded: ReturnType<typeof installProviderGates> | undefined;
    try {
      seedConversation(h.manager, 12_500);
      h.state.beforeReply = async (capture) => {
        if (capture.kind === "summary") await release.promise;
      };
      assert.equal((await send(h, { timeoutMs: 20 })).stopReason, "aborted");
      assert.equal(h.gates.isBusy(), true);
      h.gates.close();
      reloaded = installProviderGates(h.pi, () => h.ctx);
      await reloaded.ensure();
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary"],
      );
      release.resolve();
      for (let index = 0; index < 20 && reloaded.isBusy(); index++) await Promise.resolve();
      assert.equal(reloaded.isBusy(), false);
      assert.equal((await send(h)).stopReason, "stop");
      assert.equal(h.state.maxActive, 1);
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "summary", "normal"],
      );
    } finally {
      release.resolve();
      reloaded?.close();
      h.gates.close();
    }
  });

  it("blocks a reentrant registry call instead of deadlocking or wrapping the summary again", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      let nestedReason: string | undefined;
      h.state.beforeReply = async (capture) => {
        if (capture.kind !== "normal") return;
        const nested = await send(h);
        nestedReason = nested.stopReason;
      };
      assert.equal((await send(h)).stopReason, "stop");
      assert.equal(nestedReason, "aborted");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
      assert.equal(h.state.maxActive, 1);
    } finally {
      h.gates.close();
    }
  });

  it("does not double-wrap during repeated ensure calls", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      await h.gates.ensure();
      await h.gates.ensure();
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("delegates catalog publication and uses current auth and updated model limits", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      h.state.pendingModels = [{ ...h.model, id: "physical-v2", contextWindow: 16_100 }];
      h.state.authRevision = "synthetic-v2";
      await h.runtime.setRuntimeApiKey(h.provider.id, "runtime-key-v2");
      await h.registry.refresh({ providers: [h.provider.id], allowNetwork: false });
      const model = h.registry.find(h.provider.id, "physical-v2")!;
      assert.ok(model);
      const result = await h.registry
        .streamSimple(
          model,
          { messages: convertToLlm(h.manager.buildSessionProjection().messages) },
          { sessionId: h.manager.getSessionId() },
        )
        .result();
      assert.equal(result.stopReason, "stop");
      assert.equal(h.state.requests[0]!.model.id, "physical-v2");
      assert.equal(h.state.requests[0]!.model.contextWindow, 16_100);
      assert.equal(h.state.requests[0]!.options.apiKey, "runtime-key-v2");
      assert.equal(h.state.requests[0]!.options.headers?.["X-Auth-Revision"], "synthetic-v2");
    } finally {
      h.gates.close();
    }
  });

  it("wraps both APIs of a mixed native chat provider and raw stream dispatch", async () => {
    const h = await gateFixture();
    try {
      h.state.models.push({ ...h.model, id: "other-api", api: "openai-completions" as Api });
      await h.registry.refresh({ allowNetwork: false });
      seedConversation(h.manager, 12_500);
      const model = h.registry.find(h.provider.id, "other-api")!;
      const result = await h.registry
        .stream(
          model,
          { messages: convertToLlm(h.manager.buildSessionProjection().messages) },
          { sessionId: h.manager.getSessionId() },
        )
        .result();
      assert.equal(result.stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map((request) => request.model.api),
        ["openai-completions", "openai-completions"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("restores its predecessor on close and installs a fresh gate on reload", async () => {
    const h = await gateFixture();
    h.gates.close();
    assert.strictEqual(h.registry.getRegisteredNativeProvider(h.provider.id), h.provider);
    const reloaded = installProviderGates(h.pi, () => h.ctx);
    await reloaded.ensure();
    try {
      seedConversation(h.manager, 12_500);
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
    } finally {
      reloaded.close();
    }
  });

  it("does not restore an old provider over a newer registration", async () => {
    const h = await gateFixture();
    const foreign = fakeProvider(h.provider.id).provider;
    h.registry.registerProvider(foreign);
    h.gates.close();
    assert.strictEqual(h.registry.getRegisteredNativeProvider(h.provider.id), foreign);
  });
});

const returnedUsage = {
  input: 1_200,
  output: 90,
  cacheRead: 300,
  cacheWrite: 40,
  totalTokens: 1_630,
  cost: { input: 0.012, output: 0.009, cacheRead: 0.003, cacheWrite: 0.004, total: 0.028 },
};

function requestLogs(h: Awaited<ReturnType<typeof gateFixture>>): AutoCompactionRequest[] {
  return h.manager
    .getEntries()
    .flatMap((entry) =>
      entry.type === "custom" && entry.customType === AUTO_COMPACTION_REQUEST
        ? [entry.data as AutoCompactionRequest]
        : [],
    );
}

describe("automatic compaction request history", () => {
  for (const [stopReason, outcome, reason] of [
    ["stop", "success", "applied"],
    ["error", "error", "stop_error"],
    ["aborted", "aborted", "stop_aborted"],
    ["length", "error", "stop_length"],
    ["toolUse", "error", "stop_toolUse"],
  ] as const) {
    it(`records the returned usage and safe result for ${stopReason}`, async () => {
      const h = await gateFixture();
      try {
        seedConversation(h.manager, 12_500);
        const originalLeaf = h.manager.getLeafId();
        const rawMessages = h.manager.getEntries().filter((entry) => entry.type === "message");
        h.state.summaryReason = stopReason;
        h.state.summaryUsage = returnedUsage;
        await send(h, { apiKey: "secret-request-key" });
        const logs = requestLogs(h);
        assert.equal(logs.length, 1);
        const log = logs[0]!;
        assert.deepEqual(
          {
            outcome: log.outcome,
            reason: log.reason,
            stopReason: log.stopReason,
            usage: log.usage,
          },
          { outcome, reason, stopReason, usage: returnedUsage },
        );
        assert.equal(log.version, 1);
        assert.match(log.requestId, /^[0-9a-f-]{36}$/);
        assert.ok(Date.parse(log.finishedAt) >= Date.parse(log.startedAt));
        assert.equal(log.provider, h.model.provider);
        assert.equal(log.model, h.model.id);
        assert.equal(log.api, h.model.api);
        assert.equal(log.sessionId, h.manager.getSessionId());
        assert.equal(log.leafId, originalLeaf);
        assert.doesNotMatch(
          JSON.stringify(log),
          /OLD |Saved goals|secret-request-key|Synthetic summary|payload|content/,
        );
        assert.deepEqual(
          h.manager.getEntries().filter((entry) => entry.type === "message"),
          rawMessages,
        );
        assert.equal(states(h).length, outcome === "success" ? 1 : 0);
      } finally {
        h.gates.close();
      }
    });
  }

  for (const [text, reason] of [
    [" \n", "empty_summary"],
    ["x".repeat(150_000), "summary_over_budget"],
  ]) {
    it(`keeps usage when the summary is not adopted: ${reason}`, async () => {
      const h = await gateFixture();
      try {
        seedConversation(h.manager, 12_500);
        h.state.summaryUsage = returnedUsage;
        h.state.summaryText = text!;
        assert.equal((await send(h)).stopReason, "aborted");
        const [log] = requestLogs(h);
        assert.equal(log!.outcome, "error");
        assert.equal(log!.reason, reason);
        assert.deepEqual(log!.usage, returnedUsage);
      } finally {
        h.gates.close();
      }
    });
  }

  for (const failure of ["throw", "reject"] as const) {
    it(`records ${failure} without inventing usage or saving the provider error text`, async () => {
      const h = await gateFixture();
      try {
        seedConversation(h.manager, 12_500);
        h.state.summaryFailure = failure;
        assert.equal((await send(h)).stopReason, "aborted");
        const logs = requestLogs(h);
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.outcome, "error");
        assert.equal(logs[0]!.reason, failure === "throw" ? "provider_throw" : "stream_rejected");
        assert.equal(logs[0]!.usage, undefined);
        assert.equal(logs[0]!.stopReason, undefined);
        assert.doesNotMatch(JSON.stringify(logs), /secret-key|request-payload/);
      } finally {
        h.gates.close();
      }
    });
  }

  for (const change of ["branch", "new-input"] as const) {
    it(`records returned usage on ${change} without applying the summary`, async () => {
      const h = await gateFixture();
      try {
        const ids = seedConversation(h.manager, 12_500);
        h.state.summaryUsage = returnedUsage;
        h.state.beforeReply = (capture) => {
          if (capture.kind !== "summary") return;
          if (change === "branch") h.manager.branch(ids.old);
          else h.manager.appendMessage({ role: "user", content: "NEW", timestamp: 100 });
        };
        await send(h);
        const [log] = requestLogs(h);
        assert.equal(log!.reason, "branch_changed");
        assert.equal(log!.leafId, ids.pending);
        assert.deepEqual(log!.usage, returnedUsage);
        assert.equal(states(h).length, 0);
      } finally {
        h.gates.close();
      }
    });
  }

  for (const cancellation of ["abort", "timeout", "shutdown"] as const) {
    it(`finalizes ${cancellation} once and ignores a late summary result`, async () => {
      const h = await gateFixture();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      try {
        seedConversation(h.manager, 12_500);
        h.state.summaryUsage = returnedUsage;
        h.state.beforeReply = async (capture) => {
          if (capture.kind !== "summary") return;
          started.resolve();
          await release.promise;
        };
        const pending = send(h, {
          signal: h.controller.signal,
          timeoutMs: cancellation === "timeout" ? 20 : 10_000,
        });
        await started.promise;
        if (cancellation === "abort") h.controller.abort();
        if (cancellation === "shutdown") h.gates.close();
        assert.equal((await pending).stopReason, "aborted");
        const logs = requestLogs(h);
        assert.equal(logs.length, 1);
        assert.equal(logs[0]!.outcome, "aborted");
        assert.equal(
          logs[0]!.reason,
          cancellation === "shutdown"
            ? "owner_closed"
            : cancellation === "timeout"
              ? "timeout"
              : "aborted",
        );
        assert.equal(logs[0]!.usage, undefined);
        const entryCount = h.manager.getEntries().length;
        release.resolve();
        for (let i = 0; i < 30 && h.gates.isBusy(); i++) await Promise.resolve();
        assert.equal(h.gates.isBusy(), false);
        assert.deepEqual(requestLogs(h), logs);
        assert.equal(h.manager.getEntries().length, entryCount);
      } finally {
        release.resolve();
        h.gates.close();
      }
    });
  }

  it("does not recreate history on normal retry or reload, but gives a new dispatch a new ID", async () => {
    const h = await gateFixture();
    let reloaded: ReturnType<typeof installProviderGates> | undefined;
    try {
      const ids = seedConversation(h.manager, 12_500);
      h.state.normalReason = "error";
      await send(h);
      const original = requestLogs(h);
      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      await send(h);
      h.gates.close();
      reloaded = installProviderGates(h.pi, () => h.ctx);
      await reloaded.ensure();
      await send(h);
      assert.deepEqual(requestLogs(h), original);
      h.manager.branch(ids.pending);
      assert.deepEqual(requestLogs(h), original);
      await send(h);
      const retried = requestLogs(h);
      assert.equal(retried.length, 2);
      assert.notEqual(retried[0]!.requestId, retried[1]!.requestId);
    } finally {
      reloaded?.close();
      h.gates.close();
    }
  });

  it("keeps a successful compression and normal dispatch when request logging fails", async () => {
    const h = await gateFixture();
    try {
      seedConversation(h.manager, 12_500);
      const append = h.pi.appendEntry.bind(h.pi);
      h.pi.appendEntry = (customType, data) => {
        if (customType === AUTO_COMPACTION_REQUEST) throw new Error("Synthetic write failure");
        return append(customType, data);
      };
      assert.equal((await send(h)).stopReason, "stop");
      assert.equal(states(h).length, 1);
      assert.match(h.notices[0]!, /could not save/);
      assert.deepEqual(
        h.state.requests.map((request) => request.kind),
        ["summary", "normal"],
      );
    } finally {
      h.gates.close();
    }
  });
});

describe("provider dispatch layers", () => {
  it("calls an applicable layer once immediately before dispatching to the provider", async () => {
    const h = await gateFixture();
    const sessionId = h.manager.getSessionId();
    registerProviderDispatchLayer({
      name: "recording dispatch layer",
      appliesTo(providerId, options) {
        return providerId === h.provider.id && options.sessionId === sessionId;
      },
      wrap(model, options, next) {
        assert.equal(model.id, h.model.id);
        assert.equal(options.sessionId, sessionId);
        assert.ok(options.signal);
        h.state.timeline.push("layer:wrap");
        return next();
      },
    });
    try {
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(h.state.timeline, ["layer:wrap", "normal:start", "normal:end"]);
    } finally {
      h.gates.close();
    }
  });

  it("dispatches without calling a layer that does not apply to the request", async () => {
    const h = await gateFixture();
    const sessionId = h.manager.getSessionId();
    registerProviderDispatchLayer({
      name: "session-scoped test layer",
      appliesTo(providerId, options) {
        return providerId === h.provider.id && options.sessionId === sessionId;
      },
      wrap() {
        throw new Error("layer must not wrap another session");
      },
    });
    try {
      assert.equal((await send(h, { sessionId: "other-session" })).stopReason, "stop");
      assert.equal(h.state.requests.length, 1);
      assert.deepEqual(h.notices, []);
    } finally {
      h.gates.close();
    }
  });

  it("forwards a layer's terminal error event without sending to the provider", async () => {
    const h = await gateFixture();
    const sessionId = h.manager.getSessionId();
    const error = assistant(h.model, "", "error");
    error.errorMessage = "synthetic slot error";
    const event = { type: "error", reason: "error", error } as const;
    registerProviderDispatchLayer({
      name: "rejecting dispatch layer",
      appliesTo(providerId, options) {
        return providerId === h.provider.id && options.sessionId === sessionId;
      },
      wrap() {
        const stream = createAssistantMessageEventStream();
        stream.push(event);
        stream.end();
        return stream;
      },
    });
    try {
      const stream = h.registry.streamSimple(h.model, { messages: [] }, { sessionId });
      const events = [];
      for await (const received of stream) events.push(received);
      assert.deepEqual(events, [event]);
      assert.deepEqual(h.state.requests, []);
    } finally {
      h.gates.close();
    }
  });

  it("uses the existing pre-dispatch failure path when a layer throws", async () => {
    const h = await gateFixture();
    const sessionId = h.manager.getSessionId();
    registerProviderDispatchLayer({
      name: "throwing dispatch layer",
      appliesTo(providerId, options) {
        return providerId === h.provider.id && options.sessionId === sessionId;
      },
      wrap() {
        throw new Error("synthetic layer failure");
      },
    });
    try {
      const result = await send(h);
      const message = "recontext extension: synthetic layer failure";
      assert.equal(result.stopReason, "aborted");
      assert.equal(result.errorMessage, message);
      assert.deepEqual(h.notices, [message]);
      assert.deepEqual(h.state.requests, []);
    } finally {
      h.gates.close();
    }
  });
});

describe("observed usage and summary output room regressions", () => {
  const codexModel = {
    api: "openai-codex-responses" as const,
    contextWindow: 272_000,
    maxTokens: 128_000,
  };

  it("triggers auto-compaction from same-model observed usage even when character estimate is low", async () => {
    const h = await gateFixture(codexModel);
    try {
      h.manager.appendMessage({ role: "user", content: "old task", timestamp: 1 });
      h.manager.appendMessage(withTotalTokens(assistant(h.model, "old reply", "stop", 2), 120_000));
      h.manager.appendMessage({ role: "user", content: "recent task", timestamp: 3 });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "recent reply", "stop", 4), 245_000),
      );
      h.manager.appendMessage({ role: "user", content: "next step", timestamp: 5 });
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("avoids premature auto-compaction when same-model observed usage has sufficient room despite many images", async () => {
    const h = await gateFixture(codexModel);
    try {
      const images = Array.from({ length: 58 }, () => ({
        type: "image" as const,
        mimeType: "image/png",
        data: "opaque",
      }));
      h.manager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "x".repeat(560_000) }, ...images],
        timestamp: 1,
      });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "analyzed images", "stop", 2), 180_000),
      );
      h.manager.appendMessage({ role: "user", content: "follow up", timestamp: 3 });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "second reply", "stop", 4), 204_062),
      );
      h.manager.appendMessage({ role: "user", content: "continue", timestamp: 5 });
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["normal"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("aborts an uncompactable single exchange when same-model observed usage exceeds the context window", async () => {
    const h = await gateFixture(codexModel);
    try {
      h.manager.appendMessage({ role: "user", content: "x".repeat(700_000), timestamp: 1 });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "large reply", "stop", 2), 320_184),
      );
      h.manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(h.state.requests, []);
      assert.equal(h.notices.length, 1);
      assert.match(h.notices[0]!, /context limit/);
    } finally {
      h.gates.close();
    }
  });

  it("skips a tight summary prefix that leaves no usable output room and expands retention", async () => {
    const h = await gateFixture(codexModel);
    try {
      const oldChars = Math.floor(200_000 * 3.5);
      const middleChars = Math.floor(70_000 * 3.5);
      h.manager.appendMessage({
        role: "user",
        content: "OLD " + "x".repeat(oldChars),
        timestamp: 1,
      });
      h.manager.appendMessage(assistant(h.model, "old reply", "stop", 2));
      h.manager.appendMessage({
        role: "user",
        content: "MIDDLE " + "m".repeat(middleChars),
        timestamp: 3,
      });
      h.manager.appendMessage(assistant(h.model, "middle reply", "stop", 4));
      h.manager.appendMessage({ role: "user", content: "RECENT", timestamp: 5 });
      h.manager.appendMessage(assistant(h.model, "recent reply", "stop", 6));
      h.manager.appendMessage({ role: "user", content: "pending", timestamp: 7 });
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal"],
      );
      const [summary, normal] = h.state.requests;
      assert.ok(remainingTokens(h.model, summary!.context.messages) >= 12_288);
      assert.doesNotMatch(JSON.stringify(summary!.context), /MIDDLE /);
      assert.match(JSON.stringify(normal!.context), /MIDDLE /);
    } finally {
      h.gates.close();
    }
  });

  it("rejects a generated summary whose compressed request leaves no usable reply room", async () => {
    const h = await gateFixture(codexModel);
    try {
      const oldChars = Math.floor(100_000 * 3.5);
      const recentChars = Math.floor(200_000 * 3.5);
      h.manager.appendMessage({
        role: "user",
        content: "OLD " + "x".repeat(oldChars),
        timestamp: 1,
      });
      h.manager.appendMessage(assistant(h.model, "old reply", "stop", 2));
      h.manager.appendMessage({
        role: "user",
        content: "RECENT " + "r".repeat(recentChars),
        timestamp: 3,
      });
      h.manager.appendMessage(assistant(h.model, "recent reply", "stop", 4));
      h.manager.appendMessage({ role: "user", content: "pending", timestamp: 5 });
      h.state.summaryText = "s".repeat(Math.floor(68_000 * 3.5));
      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary"],
      );
      assert.deepEqual(states(h), []);
      assert.equal(requestLogs(h)[0]?.reason, "summary_over_budget");
    } finally {
      h.gates.close();
    }
  });

  it("reuses post-compaction usage on the next turn after turn_end commits the replacement", async () => {
    const h = await gateFixture(codexModel);
    try {
      const images = Array.from({ length: 58 }, () => ({
        type: "image" as const,
        mimeType: "image/png",
        data: "opaque",
      }));
      h.manager.appendMessage({
        role: "user",
        content: "OLD " + "x".repeat(200_000),
        timestamp: 1,
      });
      h.manager.appendMessage(withTotalTokens(assistant(h.model, "old reply", "stop", 2), 120_000));
      h.manager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "r".repeat(560_000) }, ...images],
        timestamp: 3,
      });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "recent reply", "stop", 4), 245_000),
      );
      h.manager.appendMessage({ role: "user", content: "next step", timestamp: 5 });
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal"],
      );
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "post-compact reply", "stop", 6), 190_000),
      );
      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      h.manager.appendMessage({ role: "user", content: "follow up", timestamp: 7 });
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal", "normal"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("clears cross-model assistant usage on normal dispatch so pi-ai does not clamp output tokens", async () => {
    const h = await gateFixture(codexModel);
    try {
      const otherModel = { ...h.model, provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 };
      h.manager.appendMessage({ role: "user", content: "old task", timestamp: 1 });
      const otherReplyId = h.manager.appendMessage(
        withTotalTokens(assistant(otherModel, "other model reply", "stop", 2), 269_007),
      );
      h.manager.appendMessage({ role: "user", content: "continue on codex", timestamp: 3 });

      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["normal"],
      );
      const dispatched = h.state.requests[0]!.context;
      assert.ok(clampMaxTokensToContext(h.model, dispatched, h.model.maxTokens) >= 32_768);
      const dispatchedReply = dispatched.messages.find((message) => message.role === "assistant");
      assert.ok(dispatchedReply && dispatchedReply.role === "assistant");
      assert.equal(dispatchedReply.usage.totalTokens, 0);
      assert.equal(dispatchedReply.usage.input, 0);

      const persisted = h.manager.getBranch().find((entry) => entry.id === otherReplyId);
      assert.ok(persisted?.type === "message" && persisted.message.role === "assistant");
      assert.equal(persisted.message.usage.totalTokens, 269_007);
    } finally {
      h.gates.close();
    }
  });

  it("clears cross-model assistant usage exposed in a summary prefix before lower dispatch", async () => {
    const h = await gateFixture(codexModel);
    try {
      const otherModel = { ...h.model, provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 };
      h.manager.appendMessage({ role: "user", content: "old task", timestamp: 1 });
      const otherReplyId = h.manager.appendMessage(
        withTotalTokens(assistant(otherModel, "other model reply", "stop", 2), 269_007),
      );
      h.manager.appendMessage({ role: "user", content: "recent task", timestamp: 3 });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "same model reply", "stop", 4), 245_000),
      );
      h.manager.appendMessage({ role: "user", content: "next step", timestamp: 5 });

      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal"],
      );
      const summaryContext = h.state.requests[0]!.context;
      assert.ok(clampMaxTokensToContext(h.model, summaryContext, h.model.maxTokens) >= 32_768);
      const summaryReply = summaryContext.messages.find((message) => message.role === "assistant");
      assert.ok(summaryReply && summaryReply.role === "assistant");
      assert.equal(summaryReply.usage.totalTokens, 0);

      const persisted = h.manager.getBranch().find((entry) => entry.id === otherReplyId);
      assert.ok(persisted?.type === "message" && persisted.message.role === "assistant");
      assert.equal(persisted.message.usage.totalTokens, 269_007);
    } finally {
      h.gates.close();
    }
  });

  it("preserves same-model assistant usage while zeroing later different-model assistant usage", async () => {
    const h = await gateFixture(codexModel);
    try {
      const otherModel = { ...h.model, provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 };
      h.manager.appendMessage({ role: "user", content: "turn one", timestamp: 1 });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "same model reply", "stop", 2), 120_000),
      );
      h.manager.appendMessage({ role: "user", content: "turn two", timestamp: 3 });
      h.manager.appendMessage(
        withTotalTokens(assistant(otherModel, "other model reply", "stop", 4), 269_007),
      );
      h.manager.appendMessage({ role: "user", content: "turn three", timestamp: 5 });

      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["normal"],
      );
      const dispatched = h.state.requests[0]!.context;
      const replies = dispatched.messages.filter((message) => message.role === "assistant");
      assert.equal(replies.length, 2);
      assert.equal(replies[0]!.usage.totalTokens, 120_000);
      assert.equal(replies[1]!.usage.totalTokens, 0);
      assert.ok(clampMaxTokensToContext(h.model, dispatched, h.model.maxTokens) >= 100_000);
    } finally {
      h.gates.close();
    }
  });

  it("clears same-provider different-model usage with cache and cost while keeping the persisted usage", async () => {
    const h = await gateFixture(codexModel);
    try {
      const sameProviderModel = { ...h.model, id: "gpt-6.2-sol", contextWindow: 500_000 };
      h.manager.appendMessage({ role: "user", content: "old task", timestamp: 1 });
      const reply = assistant(sameProviderModel, "sol reply", "stop", 2);
      reply.usage = {
        ...reply.usage,
        cacheRead: 260_000,
        output: 40,
        totalTokens: 0,
        cost: { ...reply.usage.cost, input: 1.5, output: 0.25, total: 1.75 },
      };
      const replyId = h.manager.appendMessage(reply);
      h.manager.appendMessage({ role: "user", content: "next", timestamp: 3 });

      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["normal"],
      );
      const dispatched = h.state.requests[0]!.context;
      const dispatchedReply = dispatched.messages.find((message) => message.role === "assistant");
      assert.ok(dispatchedReply && dispatchedReply.role === "assistant");
      assert.deepEqual(dispatchedReply.usage, {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      });
      assert.ok(clampMaxTokensToContext(h.model, dispatched, h.model.maxTokens) >= 32_768);
      const persisted = h.manager.getBranch().find((entry) => entry.id === replyId);
      assert.ok(persisted?.type === "message" && persisted.message.role === "assistant");
      assert.equal(persisted.message.usage.cacheRead, 260_000);
      assert.equal(persisted.message.usage.cost.total, 1.75);
    } finally {
      h.gates.close();
    }
  });

  it("clears cross-model assistant usage on raw stream dispatch without mutating the caller context", async () => {
    const h = await gateFixture(codexModel);
    try {
      const otherModel = { ...h.model, provider: "zai", id: "glm-5.4", contextWindow: 1_000_000 };
      h.manager.appendMessage({ role: "user", content: "old task", timestamp: 1 });
      h.manager.appendMessage(
        withTotalTokens(assistant(otherModel, "other model reply", "stop", 2), 269_007),
      );
      h.manager.appendMessage({ role: "user", content: "next", timestamp: 3 });
      const callerContext = normalizeContext({
        messages: convertToLlm(h.manager.buildSessionProjection().messages),
      });
      const callerReply = callerContext.messages.find((message) => message.role === "assistant");
      assert.ok(callerReply && callerReply.role === "assistant");

      const stream = h.registry.stream(h.model, callerContext, {
        sessionId: h.manager.getSessionId(),
      });
      assert.equal((await stream.result()).stopReason, "stop");
      const dispatched = h.state.requests[0]!.context;
      assert.ok(clampMaxTokensToContext(h.model, dispatched, h.model.maxTokens) >= 32_768);
      assert.strictEqual(
        callerContext.messages.find((message) => message.role === "assistant"),
        callerReply,
      );
      assert.notStrictEqual(dispatched.messages, callerContext.messages);
      assert.equal(callerReply.usage.totalTokens, 269_007);
    } finally {
      h.gates.close();
    }
  });
});

function resumeFromMemory(manager: SessionManager): {
  resumed: SessionManager;
  cleanup: () => void;
} {
  const root = join(tmpdir(), "work", "dotfiles", "cache-preserving-compaction-qa");
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, "tool-round-resume-"));
  const file = join(directory, "session.jsonl");
  try {
    writeFileSync(
      file,
      [manager.getHeader(), ...manager.getBranch()]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
    return {
      resumed: SessionManager.open(file),
      cleanup: () => rmSync(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

describe("completed tool-round fallback preflight", () => {
  const loopModel = {
    api: "openai-codex-responses" as const,
    contextWindow: 272_000,
    maxTokens: 128_000,
  };

  it("compacts older tool rounds with zero completed exchanges, preserves image, resumes cleanly, and reuses post-compaction usage", async () => {
    const h = await gateFixture(loopModel);
    try {
      const images = Array.from({ length: 58 }, () => ({
        type: "image" as const,
        mimeType: "image/png",
        data: "opaque-image-bytes",
      }));
      h.manager.appendMessage({ role: "system", content: "SYSTEM_BASE", timestamp: 1 });
      h.manager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "USER_TASK_WITH_IMAGE" }, ...images],
        timestamp: 2,
      });
      appendToolRound(h.manager, {
        callIds: ["c1"],
        resultChars: 12_000,
        label: "ROUND_1",
        timestamp: 3,
        model: h.model,
        totalTokens: 100_000,
      });
      appendToolRound(h.manager, {
        callIds: ["c2"],
        resultChars: 12_000,
        label: "ROUND_2",
        timestamp: 5,
        model: h.model,
        totalTokens: 180_000,
      });
      appendToolRound(h.manager, {
        callIds: ["c3"],
        resultChars: 1_000,
        label: "ROUND_3",
        timestamp: 7,
        model: h.model,
        totalTokens: 250_000,
      });
      h.state.summaryText = "TOOL_SUMMARY_1";

      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal"],
      );
      const [summary, normal] = h.state.requests;
      assert.match(JSON.stringify(summary!.context.messages), /USER_TASK_WITH_IMAGE/);
      assert.match(JSON.stringify(summary!.context.messages), /ROUND_1:c1:/);
      assert.match(JSON.stringify(summary!.context.messages), /ROUND_2:c2:/);
      assert.doesNotMatch(JSON.stringify(summary!.context.messages), /ROUND_3:c3:/);
      assert.equal(summary!.context.messages.at(-1)?.content, SUMMARY_INSTRUCTION);

      const normalUser = normal!.context.messages.find((message) => message.role === "user");
      assert.ok(normalUser && normalUser.role === "user" && Array.isArray(normalUser.content));
      assert.deepEqual(normalUser.content[0], { type: "text", text: "USER_TASK_WITH_IMAGE" });
      assert.deepEqual(normalUser.content[1], images[0]);
      assert.equal(normalUser.content.at(-1)?.type, "text");
      assert.match(
        (normalUser.content.at(-1) as { type: "text"; text: string }).text,
        /TOOL_SUMMARY_1/,
      );
      const normalText = JSON.stringify(normal!.context.messages);
      assert.doesNotMatch(normalText, /ROUND_1:c1:|ROUND_2:c2:/);
      assert.match(normalText, /ROUND_3:c3:/);
      assert.match(JSON.stringify(h.manager.getEntries()), /ROUND_1:c1:|ROUND_2:c2:/);

      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      assert.deepEqual(
        convertToLlm(h.manager.buildSessionProjection().messages),
        normal!.context.messages,
      );
      const { resumed, cleanup } = resumeFromMemory(h.manager);
      try {
        assert.deepEqual(
          convertToLlm(resumed.buildSessionProjection().messages),
          normal!.context.messages,
        );
      } finally {
        cleanup();
      }
      assert.equal(requestLogs(h)[0]?.outcome, "success");
      assert.equal(requestLogs(h)[0]?.reason, "applied");

      appendToolRound(h.manager, {
        callIds: ["c4"],
        resultChars: 1_000,
        label: "ROUND_4",
        timestamp: 9,
        model: h.model,
        totalTokens: 120_000,
      });
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal", "normal"],
      );
    } finally {
      h.gates.close();
    }
  });

  it("keeps the latest completed exchange and ongoing prompt when falling back to tool rounds after one exchange", async () => {
    const h = await gateFixture(loopModel);
    try {
      h.manager.appendMessage({ role: "user", content: "FIRST_USER", timestamp: 1 });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "FIRST_ANSWER", "stop", 2), 60_000),
      );
      h.manager.appendMessage({ role: "user", content: "SECOND_ONGOING_TASK", timestamp: 3 });
      appendToolRound(h.manager, {
        callIds: ["c1"],
        resultChars: 12_000,
        label: "ROUND_1",
        timestamp: 4,
        model: h.model,
        totalTokens: 160_000,
      });
      appendToolRound(h.manager, {
        callIds: ["c2"],
        resultChars: 1_000,
        label: "ROUND_2",
        timestamp: 6,
        model: h.model,
        totalTokens: 250_000,
      });
      h.state.summaryText = "SECOND_TURN_TOOLS_SUMMARY";

      assert.equal((await send(h)).stopReason, "stop");
      const [summary, normal] = h.state.requests;
      assert.match(JSON.stringify(summary!.context.messages), /FIRST_USER.*FIRST_ANSWER/);
      assert.doesNotMatch(JSON.stringify(summary!.context.messages), /ROUND_2:c2:/);
      const normalText = JSON.stringify(normal!.context.messages);
      assert.match(normalText, /FIRST_USER/);
      assert.match(normalText, /FIRST_ANSWER/);
      assert.match(normalText, /SECOND_ONGOING_TASK/);
      assert.match(normalText, /SECOND_TURN_TOOLS_SUMMARY/);
      assert.doesNotMatch(normalText, /ROUND_1:c1:/);
      assert.match(normalText, /ROUND_2:c2:/);

      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      assert.deepEqual(
        convertToLlm(h.manager.buildSessionProjection().messages),
        normal!.context.messages,
      );
    } finally {
      h.gates.close();
    }
  });

  it("inherits and replaces the previous tool-round summary on re-compaction without accumulating or resurrecting raw", async () => {
    const h = await gateFixture(loopModel);
    try {
      const originalUserId = h.manager.appendMessage({
        role: "user",
        content: "RAW_SECRET_OLD_TASK",
        timestamp: 1,
      });
      const handoffState = createReplacement(
        h.manager,
        h.manager.buildSessionProjection().entries,
        new Set([originalUserId]),
        "PHASE_TWO_HANDOFF",
      );
      h.manager.appendCustomEntry(REPLACEMENT_STATE, handoffState);
      commitDrafts(h.manager, pendingProjection(h.manager).drafts);

      appendToolRound(h.manager, {
        callIds: ["c1"],
        resultChars: 10_000,
        label: "ROUND_1",
        timestamp: 2,
        model: h.model,
        totalTokens: 150_000,
      });
      appendToolRound(h.manager, {
        callIds: ["c2"],
        resultChars: 1_000,
        label: "ROUND_2",
        timestamp: 4,
        model: h.model,
        totalTokens: 250_000,
      });
      h.state.summaryText = "FIRST_TOOL_SUMMARY";
      assert.equal((await send(h)).stopReason, "stop");
      commitDrafts(h.manager, pendingProjection(h.manager).drafts);

      appendToolRound(h.manager, {
        callIds: ["c3"],
        resultChars: 10_000,
        label: "ROUND_3",
        timestamp: 6,
        model: h.model,
        totalTokens: 160_000,
      });
      appendToolRound(h.manager, {
        callIds: ["c4"],
        resultChars: 1_000,
        label: "ROUND_4",
        timestamp: 8,
        model: h.model,
        totalTokens: 250_000,
      });
      h.state.summaryText = "SECOND_TOOL_SUMMARY";
      assert.equal((await send(h)).stopReason, "stop");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary", "normal", "summary", "normal"],
      );

      const secondSummaryText = JSON.stringify(h.state.requests[2]!.context.messages);
      assert.match(secondSummaryText, /PHASE_TWO_HANDOFF/);
      assert.match(secondSummaryText, /FIRST_TOOL_SUMMARY/);
      assert.doesNotMatch(secondSummaryText, /RAW_SECRET_OLD_TASK|ROUND_4:c4:/);

      const secondNormal = h.state.requests[3]!;
      const secondNormalText = JSON.stringify(secondNormal.context.messages);
      assert.match(secondNormalText, /PHASE_TWO_HANDOFF/);
      assert.match(secondNormalText, /SECOND_TOOL_SUMMARY/);
      assert.match(secondNormalText, /ROUND_4:c4:/);
      assert.doesNotMatch(
        secondNormalText,
        /RAW_SECRET_OLD_TASK|FIRST_TOOL_SUMMARY|ROUND_1:c1:|ROUND_2:c2:|ROUND_3:c3:/,
      );
      const anchorUser = secondNormal.context.messages.find((message) => message.role === "user");
      assert.ok(anchorUser && anchorUser.role === "user" && Array.isArray(anchorUser.content));
      assert.equal(anchorUser.content.length, 2);

      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      const { resumed, cleanup } = resumeFromMemory(h.manager);
      try {
        assert.deepEqual(
          convertToLlm(resumed.buildSessionProjection().messages),
          secondNormal.context.messages,
        );
      } finally {
        cleanup();
      }
    } finally {
      h.gates.close();
    }
  });

  it("handles custom_message input, parallel out-of-order tool results, and interleaved system messages", async () => {
    const h = await gateFixture(loopModel);
    try {
      h.manager.appendMessage({
        role: "system",
        content: "SYS_0",
        toolsAdded: [{ name: "old_tool", description: "old", parameters: {} }],
        timestamp: 1,
      });
      h.manager.appendCustomMessageEntry(
        "recontext-handoff",
        [
          { type: "text", text: "CUSTOM_ONGOING" },
          { type: "image", mimeType: "image/png", data: "custom-img" },
        ],
        false,
      );
      h.manager.appendMessage({ role: "system", content: "SYS_1", timestamp: 2 });
      appendToolRound(h.manager, {
        callIds: ["a", "b"],
        resultOrder: ["b", "a"],
        resultChars: 10_000,
        label: "PARALLEL_1",
        timestamp: 3,
        model: h.model,
        totalTokens: 160_000,
      });
      h.manager.appendMessage({
        role: "system",
        content: "SYS_2",
        toolsAdded: [{ name: "new_tool", description: "new", parameters: {} }],
        toolsRemoved: [{ name: "old_tool" }],
        timestamp: 6,
      });
      appendToolRound(h.manager, {
        callIds: ["c", "d"],
        resultOrder: ["d", "c"],
        resultChars: 1_000,
        label: "PARALLEL_2",
        timestamp: 7,
        model: h.model,
        totalTokens: 250_000,
      });
      h.state.summaryText = "PARALLEL_SUMMARY";
      const beforeMessages = convertToLlm(h.manager.buildSessionProjection().messages);

      assert.equal((await send(h)).stopReason, "stop");
      const [summary, normal] = h.state.requests;
      assert.equal(
        getCurrentSystemPrompt(summary!.context.messages),
        getCurrentSystemPrompt(beforeMessages),
      );
      assert.deepEqual(getCurrentTools(summary!.context.messages), getCurrentTools(beforeMessages));
      const normalText = JSON.stringify(normal!.context.messages);
      assert.match(normalText, /SYS_0.*SYS_1.*SYS_2/);
      assert.match(normalText, /CUSTOM_ONGOING/);
      assert.match(normalText, /custom-img/);
      assert.match(normalText, /PARALLEL_SUMMARY/);
      assert.doesNotMatch(normalText, /PARALLEL_1:a:|PARALLEL_1:b:/);
      assert.match(normalText, /PARALLEL_2:c:.*PARALLEL_2:d:|PARALLEL_2:d:.*PARALLEL_2:c:/);

      commitDrafts(h.manager, pendingProjection(h.manager).drafts);
      assert.deepEqual(
        convertToLlm(h.manager.buildSessionProjection().messages),
        normal!.context.messages,
      );
    } finally {
      h.gates.close();
    }
  });

  it("rejects a tool-round summary when an earlier preserved prefix entry changes during summarization", async () => {
    const h = await gateFixture(loopModel);
    try {
      const firstUserId = h.manager.appendMessage({
        role: "user",
        content: "EARLIER_USER",
        timestamp: 1,
      });
      h.manager.appendMessage(
        withTotalTokens(assistant(h.model, "EARLIER_ANSWER", "stop", 2), 60_000),
      );
      h.manager.appendMessage({ role: "user", content: "ONGOING_USER", timestamp: 3 });
      appendToolRound(h.manager, {
        callIds: ["c1"],
        resultChars: 10_000,
        label: "ROUND_1",
        timestamp: 4,
        model: h.model,
        totalTokens: 160_000,
      });
      appendToolRound(h.manager, {
        callIds: ["c2"],
        resultChars: 1_000,
        label: "ROUND_2",
        timestamp: 6,
        model: h.model,
        totalTokens: 250_000,
      });
      h.state.beforeReply = (capture) => {
        if (capture.kind !== "summary") return;
        h.manager.appendContextEdit(firstUserId, { content: "MUTATED_EARLIER_USER" });
      };

      assert.equal((await send(h)).stopReason, "aborted");
      assert.deepEqual(
        h.state.requests.map(({ kind }) => kind),
        ["summary"],
      );
      assert.deepEqual(states(h), []);
    } finally {
      h.gates.close();
    }
  });
});
