import assert from "node:assert/strict";
import { beforeEach, describe, it } from "bun:test";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import providerErrorRetryExtension, {
  __random,
  __resetRetryState,
  __sleep,
  FINISH_ERROR_PREFIX,
  isConcurrencyError,
  isUnknownFinishErrorMessage,
  parseRetryAfterMs,
  realSleepMs,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  RETRY_MESSAGE_PREFIX,
  nextRetryDelayMs,
} from "./index.ts";

function createHarness(beforeAppendEntry?: (data: Record<string, unknown>) => void) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const sentMessages: Array<{ message: unknown; options: unknown }> = [];
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const notifications: string[] = [];
  const waitedMs: number[] = [];
  const entries: Array<{ customType: string; data: Record<string, unknown> }> = [];
  const session = SessionManager.inMemory("/test");

  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    appendEntry(customType: string, data: Record<string, unknown>) {
      beforeAppendEntry?.(data);
      entries.push({ customType, data });
      session.appendCustomEntry(customType, data);
    },
    sendMessage(message: unknown, options: unknown) {
      sentMessages.push({ message, options });
      return Promise.resolve();
    },
  } as unknown as ExtensionAPI;

  const abortController = new AbortController();
  let isIdle = true;
  let hasPendingMessages = false;
  let model = { provider: "zai", id: "glm-5.2" };
  const context = {
    hasUI: true,
    signal: abortController.signal,
    isIdle: () => isIdle,
    hasPendingMessages: () => hasPendingMessages,
    sessionManager: session,
    get model() {
      return model;
    },
    ui: {
      setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
      notify: (message: string) => notifications.push(message),
    },
  };

  providerErrorRetryExtension(pi);
  __sleep.current = async (ms: number, signal: AbortSignal | undefined) => {
    waitedMs.push(ms);
    return signal?.aborted !== true;
  };
  __random.current = () => 0.5;

  // Runs every handler registered for the event and returns the last defined
  // result (message_end replacements).
  const call = async (event: string, payload: unknown) => {
    let lastResult: unknown;
    for (const handler of handlers.get(event) ?? []) {
      const result = await handler(payload, context);
      if (result !== undefined) lastResult = result;
    }
    return lastResult;
  };

  return {
    call,
    entries,
    session,
    sentMessages,
    statuses,
    notifications,
    waitedMs,
    setIsIdle: (value: boolean) => (isIdle = value),
    setHasPendingMessages: (value: boolean) => (hasPendingMessages = value),
    setModel: (value: { provider: string; id: string }) => (model = value),
    abort: () => abortController.abort(),
  };
}

function concurrencyError(overrides: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    stopReason: "error",
    provider: "zai",
    model: "glm-5.2",
    errorMessage: "Rate limit reached for requests",
    ...overrides,
  };
}

function finishErrorMessage(reason: string, overrides: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    stopReason: "error",
    provider: "test-provider",
    model: "test-model",
    errorMessage: `${FINISH_ERROR_PREFIX}${reason}`,
    ...overrides,
  };
}

async function messageEnd(harness: ReturnType<typeof createHarness>, message: unknown) {
  const result = await harness.call("message_end", { type: "message_end", message });
  return result as { message: { errorMessage: string } } | undefined;
}

// Persists the final message and runs the events pi emits after a turn ends.
async function settleTurn(harness: ReturnType<typeof createHarness>, message: unknown) {
  const messageEntryId = harness.session.appendMessage(message as never);
  await harness.call("turn_end", { message, messageEntryId });
  await harness.call("agent_end", { messages: [message] });
}

describe("best-effort session observations", () => {
  const scenarios = [
    { kind: "turn_error", records: 1 },
    { kind: "turn_aborted", records: 1 },
    { kind: "unknown_finish", records: 1 },
    { kind: "concurrency", records: 3 },
    { kind: "aborted_wait", records: 2 },
    { kind: "settled", records: 4 },
    { kind: "pending", records: 2 },
    { kind: "busy", records: 4 },
  ] as const;

  async function runScenario(kind: (typeof scenarios)[number]["kind"], throwAt = -1) {
    __resetRetryState();
    const attempts: Record<string, unknown>[] = [];
    const harness = createHarness((data) => {
      attempts.push(data);
      if (attempts.length - 1 === throwAt) throw new Error("private storage failure");
    });
    let result: unknown;
    if (kind === "turn_error" || kind === "turn_aborted") {
      result = await harness.call("turn_end", {
        message: concurrencyError({ stopReason: kind === "turn_error" ? "error" : "aborted" }),
        messageEntryId: "saved-entry",
      });
    } else if (kind === "unknown_finish") {
      result = await messageEnd(harness, finishErrorMessage("unknown"));
    } else if (kind === "concurrency" || kind === "aborted_wait") {
      if (kind === "aborted_wait") harness.abort();
      result = await messageEnd(harness, concurrencyError());
    } else {
      harness.setHasPendingMessages(kind === "pending");
      harness.setIsIdle(kind !== "busy");
      await settleTurn(harness, concurrencyError());
      result = await harness.call("agent_settled", {});
    }
    return {
      attempts,
      entries: harness.entries,
      behavior: {
        result,
        sentMessages: harness.sentMessages,
        waitedMs: harness.waitedMs,
        statuses: harness.statuses,
        notifications: harness.notifications,
      },
    };
  }

  for (const { kind, records } of scenarios) {
    for (let throwAt = 0; throwAt < records; throwAt++) {
      it(`preserves ${kind} behavior when recording site ${throwAt + 1} throws`, async () => {
        const baseline = await runScenario(kind);
        const failedRecording = await runScenario(kind, throwAt);
        assert.equal(baseline.attempts.length, records);
        assert.equal(failedRecording.attempts.length, records);
        assert.equal(failedRecording.entries.length, records - 1);
        assert.deepEqual(failedRecording.behavior, baseline.behavior);
        assert.equal(
          JSON.stringify(failedRecording.entries).includes("private storage failure"),
          false,
        );
      });
    }
  }

  it("preserves the original wait exception when recording also throws", async () => {
    __resetRetryState();
    const harness = createHarness(() => {
      throw new Error("private storage failure");
    });
    const failure = new Error("original wait failure");
    __sleep.current = async () => {
      throw failure;
    };
    await assert.rejects(messageEnd(harness, concurrencyError()), (error) => error === failure);
    assert.deepEqual(harness.entries, []);
  });
});

describe("session observations", () => {
  beforeEach(() => __resetRetryState());

  for (const stopReason of ["error", "aborted"] as const) {
    it(`references the saved assistant ${stopReason} entry without copying its contents`, async () => {
      const harness = createHarness();
      const message = concurrencyError({
        stopReason,
        errorMessage: "secret-api-key in https://private.example/error",
        responseId: "not-a-session-entry",
        content: [{ type: "text", text: "private conversation" }],
        timestamp: 1,
      });
      await messageEnd(harness, message);
      assert.deepEqual(harness.entries, []);
      const messageEntryId = harness.session.appendMessage(message as never);
      const contextBefore = harness.session.buildSessionContext();
      await harness.call("turn_end", { message, messageEntryId });

      assert.deepEqual(harness.entries, [
        {
          customType: "provider-error-retry-event",
          data: { event: "assistant_failure", phase: "turn_end", messageEntryId, stopReason },
        },
      ]);
      assert.equal(harness.session.getEntry(messageEntryId)?.type, "message");
      assert.deepEqual(harness.session.buildSessionContext(), contextBefore);
      assert.equal(harness.sentMessages.length, 0);
    });
  }

  it("ignores successful assistant and non-assistant turn endings", async () => {
    const harness = createHarness();
    for (const message of [concurrencyError({ stopReason: "stop" }), { role: "user" }]) {
      await harness.call("turn_end", { message, messageEntryId: "entry" });
    }
    assert.deepEqual(harness.entries, []);
  });

  it("records only the unknown finish classification and does not request a resend", async () => {
    const harness = createHarness();
    const message = finishErrorMessage("private-reason-token");
    await messageEnd(harness, message);
    await harness.call("agent_end", { messages: [message] });
    await harness.call("agent_settled", {});
    assert.deepEqual(harness.entries, [
      {
        customType: "provider-error-retry-event",
        data: {
          event: "retryable_rewrite",
          phase: "message_end",
          classification: "unknown_finish_reason",
          provider: "test-provider",
          model: "test-model",
        },
      },
    ]);
    assert.deepEqual(harness.sentMessages, []);
    assert.deepEqual(harness.waitedMs, []);
  });

  it("records the selected delay and wait completion before the concurrency rewrite", async () => {
    const harness = createHarness();
    await harness.call("after_provider_response", {
      status: 429,
      headers: { "retry-after": "12", authorization: "secret" },
    });
    __sleep.current = async (ms) => {
      assert.equal(ms, 12_000);
      assert.equal(harness.entries.at(-1)?.data.event, "concurrency_wait_start");
      return true;
    };
    await messageEnd(harness, concurrencyError());
    const wait = {
      phase: "message_end",
      provider: "zai",
      model: "glm-5.2",
      concurrencyCount: 1,
      delayMs: 12_000,
      delaySource: "retry_after",
    };
    assert.deepEqual(
      harness.entries.map((entry) => entry.data),
      [
        { ...wait, event: "concurrency_wait_start" },
        { ...wait, event: "concurrency_wait_end", outcome: "completed" },
        {
          event: "retryable_rewrite",
          phase: "message_end",
          classification: "concurrency",
          provider: "zai",
          model: "glm-5.2",
          concurrencyCount: 1,
        },
      ],
    );
  });

  it("records an interrupted wait without recording a rewrite", async () => {
    const harness = createHarness();
    harness.abort();
    const replacement = await messageEnd(harness, concurrencyError());
    assert.equal(replacement, undefined);
    assert.deepEqual(
      harness.entries.map((entry) => entry.data.event),
      ["concurrency_wait_start", "concurrency_wait_end"],
    );
    assert.equal(harness.entries.at(-1)?.data.outcome, "interrupted");
  });

  it("records settled waits and resend requests without claiming a core retry", async () => {
    const harness = createHarness();
    await messageEnd(harness, concurrencyError());
    await settleTurn(harness, concurrencyError());
    harness.entries.length = 0;
    await harness.call("agent_settled", {});
    const wait = {
      phase: "agent_settled",
      provider: "zai",
      model: "glm-5.2",
      concurrencyCount: 2,
      delayMs: 10_000,
      delaySource: "backoff",
    };
    assert.deepEqual(
      harness.entries.map((entry) => entry.data),
      [
        { ...wait, event: "concurrency_wait_start" },
        { ...wait, event: "concurrency_wait_end", outcome: "completed" },
        {
          provider: "zai",
          model: "glm-5.2",
          phase: "agent_settled",
          event: "resend_requested",
          concurrencyCount: 2,
        },
      ],
    );
    assert.equal(harness.sentMessages.length, 1);
  });

  it("records an interrupted settled wait and the session change when the session shuts down", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    harness.entries.length = 0;
    __sleep.current = async (ms: number, signal: AbortSignal | undefined) => {
      harness.waitedMs.push(ms);
      await harness.call("session_shutdown", { type: "session_shutdown", reason: "new" });
      return signal?.aborted !== true;
    };
    await harness.call("agent_settled", {});

    const wait = {
      phase: "agent_settled",
      provider: "zai",
      model: "glm-5.2",
      concurrencyCount: 1,
      delayMs: 5_000,
      delaySource: "backoff",
    };
    assert.deepEqual(
      harness.entries.map((entry) => entry.data),
      [
        { ...wait, event: "concurrency_wait_start" },
        { ...wait, event: "concurrency_wait_end", outcome: "interrupted" },
        {
          provider: "zai",
          model: "glm-5.2",
          phase: "agent_settled",
          event: "resend_skipped",
          reason: "session_changed",
        },
      ],
    );
    assert.deepEqual(harness.sentMessages, []);
  });

  const resendSkips: ReadonlyArray<{
    reason: string;
    duringWait: (harness: ReturnType<typeof createHarness>) => unknown;
    beforeSettle: (harness: ReturnType<typeof createHarness>) => void;
  }> = [
    {
      reason: "pending_messages",
      duringWait: () => {},
      beforeSettle: (harness) => harness.setHasPendingMessages(true),
    },
    {
      reason: "busy",
      duringWait: () => {},
      beforeSettle: (harness) => harness.setIsIdle(false),
    },
    {
      reason: "model_changed",
      duringWait: (harness) => harness.setModel({ provider: "zai", id: "glm-5.1" }),
      beforeSettle: () => {},
    },
    {
      reason: "turn_changed",
      duringWait: (harness) =>
        harness.session.appendMessage({ role: "user", content: "next", timestamp: 2 } as never),
      beforeSettle: () => {},
    },
  ];

  for (const { reason, duringWait, beforeSettle } of resendSkips) {
    it(`records the ${reason} resend skip`, async () => {
      const harness = createHarness();
      await settleTurn(harness, concurrencyError());
      beforeSettle(harness);
      harness.entries.length = 0;
      __sleep.current = async (ms: number, signal: AbortSignal | undefined) => {
        harness.waitedMs.push(ms);
        await duringWait(harness);
        return signal?.aborted !== true;
      };
      await harness.call("agent_settled", {});
      assert.deepEqual(harness.entries.at(-1)?.data, {
        provider: "zai",
        model: "glm-5.2",
        phase: "agent_settled",
        event: "resend_skipped",
        reason,
      });
      assert.deepEqual(harness.sentMessages, []);
      assert.equal(
        harness.entries.some((entry) => entry.data.event === "resend_requested"),
        false,
      );
      if (reason === "pending_messages") assert.deepEqual(harness.waitedMs, []);
    });
  }
});

describe("isUnknownFinishErrorMessage", () => {
  it("matches unknown finish reasons", () => {
    assert.equal(isUnknownFinishErrorMessage(`${FINISH_ERROR_PREFIX}error`), true);
    assert.equal(isUnknownFinishErrorMessage(`${FINISH_ERROR_PREFIX}timeout_reached`), true);
  });

  it("does not match explicitly mapped finish reasons", () => {
    assert.equal(isUnknownFinishErrorMessage(`${FINISH_ERROR_PREFIX}content_filter`), false);
    assert.equal(isUnknownFinishErrorMessage(`${FINISH_ERROR_PREFIX}network_error`), false);
  });

  it("does not match finish_reason-unrelated messages", () => {
    assert.equal(isUnknownFinishErrorMessage("connection refused"), false);
    assert.equal(isUnknownFinishErrorMessage(""), false);
  });
});

describe("unknown finish_reason のエラー", () => {
  it("即座に retryable な文言へ書き換える（待機なし）", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(harness, finishErrorMessage("error"));

    assert.ok(replacement);
    assert.equal(
      replacement!.message.errorMessage,
      `${RETRY_MESSAGE_PREFIX}${FINISH_ERROR_PREFIX}error`,
    );
    assert.equal(isRetryableAssistantError(replacement!.message as never), true);
    assert.deepEqual(harness.waitedMs, []);
  });

  it("未知の finish_reason 値でも同様に書き換える", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(harness, finishErrorMessage("timeout_reached"));

    assert.ok(replacement);
    assert.match(replacement!.message.errorMessage, /provider returned error/);
  });

  it("元メッセージは書き換えない（コピーを返す）", async () => {
    const harness = createHarness();
    const message = finishErrorMessage("error");
    await messageEnd(harness, message);

    assert.equal(message.errorMessage, `${FINISH_ERROR_PREFIX}error`);
  });

  it("content_filter は書き換えない", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(harness, finishErrorMessage("content_filter"));

    assert.equal(replacement, undefined);
    assert.deepEqual(harness.waitedMs, []);
  });

  it("network_error は書き換えない（内蔵 auto-retry が発火する）", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(harness, finishErrorMessage("network_error"));

    assert.equal(replacement, undefined);
    assert.deepEqual(harness.waitedMs, []);
  });
});

describe("isConcurrencyError", () => {
  it("matches Z.AI concurrency codes in a raw JSON body", () => {
    const body1302 = '{"error":{"code":"1302","message":"Rate limit reached for requests"}}';
    const body1305 =
      '{"error":{"code":"1305","message":"The service may be temporarily overloaded, please try again later"}}';
    assert.equal(isConcurrencyError("zai", body1302), true);
    assert.equal(isConcurrencyError("zai", body1305), true);
  });

  it("matches the plain Z.AI message wording", () => {
    assert.equal(isConcurrencyError("zai", "Rate limit reached for requests"), true);
    assert.equal(
      isConcurrencyError(
        "zai",
        "The service may be temporarily overloaded, please try again later",
      ),
      true,
    );
    assert.equal(isConcurrencyError("zai-coding-cn", "Rate limit reached for requests"), true);
  });

  it("does not match Z.AI quota codes or quota wording", () => {
    const weekly =
      '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-01-01 00:00"}}';
    const balance =
      '{"error":{"code":"1113","message":"Insufficient balance or no resource package. Please recharge."}}';
    assert.equal(isConcurrencyError("zai", weekly), false);
    assert.equal(isConcurrencyError("zai", balance), false);
    assert.equal(isConcurrencyError("zai", "You have exceeded your monthly quota"), false);
  });

  it("lets quota exhaustion win over concurrency evidence", () => {
    const quotaCodeWithConcurrencyWording =
      '{"error":{"code":"1310","message":"Rate limit reached for requests"}}';
    assert.equal(isConcurrencyError("zai", quotaCodeWithConcurrencyWording), false);
    assert.equal(
      isConcurrencyError(
        "openai-codex",
        "Too many concurrent requests; you have exceeded your quota",
      ),
      false,
    );
  });

  it("matches concurrency evidence even when the message mentions a reset", () => {
    const zaiReset =
      '{"error":{"code":"1302","message":"Rate limit reached for requests. Your limit will reset at 2026-01-01 00:00"}}';
    assert.equal(isConcurrencyError("zai", zaiReset), true);
    assert.equal(
      isConcurrencyError("openai-codex", "concurrency limit reached; limit resets at 12:00"),
      true,
    );
  });

  it("does not exclude Z.AI codes outside the quota set", () => {
    const otherCode = '{"error":{"code":"1315","message":"Rate limit reached for requests"}}';
    assert.equal(isConcurrencyError("zai", otherCode), true);
  });

  it("does not apply the generic matcher to providers with a dedicated rule", () => {
    assert.equal(isConcurrencyError("zai", "Too many concurrent requests"), false);
  });

  it("matches generic concurrency wording for other providers", () => {
    assert.equal(isConcurrencyError("openai-codex", "Too many concurrent requests"), true);
    assert.equal(
      isConcurrencyError("openrouter", "connection limit reached for this account"),
      true,
    );
    assert.equal(isConcurrencyError("commandcode", "a concurrency limit has been reached"), true);
  });

  it("does not match non-concurrency or rate-limit-only wording for other providers", () => {
    assert.equal(isConcurrencyError("openai-codex", "Connection refused"), false);
    assert.equal(isConcurrencyError("openai-codex", "429 Too Many Requests"), false);
    assert.equal(isConcurrencyError("openai-codex", "rate limit exceeded"), false);
    assert.equal(
      isConcurrencyError("openrouter", "insufficient_quota: usage window exhausted"),
      false,
    );
  });

  it("returns false without an error message", () => {
    assert.equal(isConcurrencyError("zai", undefined), false);
    assert.equal(isConcurrencyError("zai", ""), false);
  });
});

describe("ターン内リトライ", () => {
  beforeEach(() => __resetRetryState());

  it("同時実行エラーを待機してから retryable な文言へ書き換える", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(harness, concurrencyError());

    const replacedError: string = replacement!.message.errorMessage;
    assert.ok(replacedError.startsWith(RETRY_MESSAGE_PREFIX), replacedError);
    assert.ok(replacedError.includes("Rate limit reached for requests"), replacedError);
    assert.deepEqual(harness.waitedMs, [5000]);
    // 待機開始でステータス表示、完了で消える
    assert.deepEqual(harness.statuses[0], {
      key: "provider-error-retry",
      text: "zai concurrency limit; retrying in 5s (attempt 1)",
    });
    assert.deepEqual(harness.statuses.at(-1), {
      key: "provider-error-retry",
      text: undefined,
    });
  });

  it("書き換え後の文言は pi-ai の retryable 判定を満たす", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(harness, concurrencyError());

    assert.equal(isRetryableAssistantError(replacement!.message as never), true);
  });

  it("他プロバイダの汎用 concurrency 文言も書き換える", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(
      harness,
      concurrencyError({
        provider: "openai-codex",
        model: "gpt-5.6",
        errorMessage: "Too many concurrent requests; please retry later",
      }),
    );

    assert.ok(replacement, "expected a replacement message");
    assert.equal(isRetryableAssistantError(replacement!.message as never), true);
    assert.deepEqual(harness.statuses[0], {
      key: "provider-error-retry",
      text: "openai-codex concurrency limit; retrying in 5s (attempt 1)",
    });
  });

  it("待機中に abort されたら書き換えず元のエラーを通す", async () => {
    const harness = createHarness();
    harness.abort();
    const replacement = await messageEnd(harness, concurrencyError());

    assert.equal(replacement, undefined);
  });

  it("finish_reason エラーは連続回数に影響しない", async () => {
    const harness = createHarness();
    await messageEnd(harness, concurrencyError());
    await messageEnd(harness, concurrencyError());
    await messageEnd(harness, finishErrorMessage("error"));

    await messageEnd(harness, concurrencyError());
    assert.deepEqual(harness.waitedMs, [5000, 10000, 20000]);
  });

  it("成功メッセージで連続回数がリセットされる", async () => {
    const harness = createHarness();
    await messageEnd(harness, concurrencyError());
    await messageEnd(harness, concurrencyError());
    await messageEnd(harness, concurrencyError({ stopReason: "stop", errorMessage: undefined }));

    await messageEnd(harness, concurrencyError());
    assert.deepEqual(harness.waitedMs.at(-1), 5000);
  });

  it("abort で確定したメッセージでも連続回数がリセットされる", async () => {
    const harness = createHarness();
    await messageEnd(harness, concurrencyError());
    await messageEnd(harness, concurrencyError({ stopReason: "aborted", errorMessage: undefined }));

    await messageEnd(harness, concurrencyError());
    assert.deepEqual(harness.waitedMs.at(-1), 5000);
  });

  it("quota 系エラーは対象外", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(
      harness,
      concurrencyError({
        errorMessage: '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted"}}',
      }),
    );

    assert.equal(replacement, undefined);
    assert.deepEqual(harness.waitedMs, []);
  });

  it("汎用 concurrency 文言のない他プロバイダは対象外", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(
      harness,
      concurrencyError({
        provider: "openai-codex",
        model: "gpt-5.6",
        errorMessage: "Connection refused",
      }),
    );

    assert.equal(replacement, undefined);
    assert.deepEqual(harness.waitedMs, []);
  });

  it("zai では汎用文言だけでは対象外", async () => {
    const harness = createHarness();
    const replacement = await messageEnd(
      harness,
      concurrencyError({ errorMessage: "Too many concurrent requests" }),
    );

    assert.equal(replacement, undefined);
    assert.deepEqual(harness.waitedMs, []);
  });
});

describe("待機時間", () => {
  beforeEach(() => __resetRetryState());

  it("連続回数に応じて待機が伸び、上限で頭打ちになる", async () => {
    const harness = createHarness();
    for (let attempt = 1; attempt <= 5; attempt++) {
      await messageEnd(harness, concurrencyError());
    }

    assert.deepEqual(harness.waitedMs, [5000, 10000, 20000, 40000, 60000]);
  });

  it("429 の Retry-After ヘッダーを次の待機に使う（プロバイダを問わない）", async () => {
    const harness = createHarness();
    await harness.call("after_provider_response", {
      status: 429,
      headers: { "retry-after": "30" },
    });
    await messageEnd(
      harness,
      concurrencyError({ provider: "openai-codex", errorMessage: "Too many concurrent requests" }),
    );

    assert.deepEqual(harness.waitedMs, [30_000]);
  });

  it("Retry-After なしの 429 は既定のバックオフに戻る", async () => {
    const harness = createHarness();
    await harness.call("after_provider_response", { status: 429, headers: {} });
    await messageEnd(harness, concurrencyError());

    assert.deepEqual(harness.waitedMs, [5000]);
  });
});

describe("nextRetryDelayMs", () => {
  it("returns the server-provided delay unchanged", () => {
    const delay = nextRetryDelayMs(1, 12_000, () => 0.5);
    assert.equal(delay, 12_000);
  });

  it("grows exponentially with consecutive errors", () => {
    const noJitter = () => 0.5;
    const first = nextRetryDelayMs(1, null, noJitter);
    const second = nextRetryDelayMs(2, null, noJitter);
    assert.equal(first, RETRY_BASE_DELAY_MS);
    assert.equal(second, RETRY_BASE_DELAY_MS * 2);
  });

  it("caps the exponential growth", () => {
    const delay = nextRetryDelayMs(20, null, () => 0.5);
    assert.equal(delay, RETRY_MAX_DELAY_MS);
  });

  it("applies jitter within ±20% of the unjittered delay", () => {
    const unjittered = 40_000;
    const shortest = nextRetryDelayMs(4, null, () => 0);
    const longest = nextRetryDelayMs(4, null, () => 1);
    assert.ok(shortest >= Math.round(unjittered * 0.8), `shortest ${shortest}`);
    assert.ok(longest <= Math.round(unjittered * 1.2), `longest ${longest}`);
  });
});

describe("parseRetryAfterMs", () => {
  const now = Date.parse("2026-01-01T00:00:00Z");

  it("parses delay seconds into ms", () => {
    assert.equal(parseRetryAfterMs("120", now), 120_000);
  });

  it("parses an HTTP-date into remaining ms", () => {
    assert.equal(parseRetryAfterMs("Wed, 01 Jan 2026 00:02:00 GMT", now), 120_000);
  });

  it("clamps negative remaining time to zero", () => {
    assert.equal(parseRetryAfterMs("Tue, 31 Dec 2025 23:58:00 GMT", now), 0);
  });

  it("returns null without a usable value", () => {
    assert.equal(parseRetryAfterMs(undefined, now), null);
    assert.equal(parseRetryAfterMs("", now), null);
    assert.equal(parseRetryAfterMs("soon", now), null);
  });
});

describe("realSleepMs", () => {
  it("abort されたら指定時間を待たずに中断する", async () => {
    const controller = new AbortController();
    const wait = realSleepMs(5000, controller.signal);
    setTimeout(() => controller.abort(), 10);

    assert.equal(await wait, false);
  });

  it("abort されずに時間が経過したら完了する", async () => {
    const result = await realSleepMs(1, undefined);

    assert.equal(result, true);
  });

  it("すでに abort されたシグナルでは即座に中断する", async () => {
    const result = await realSleepMs(5000, AbortSignal.abort());

    assert.equal(result, false);
  });
});

describe("agent_settled での turn 再実行", () => {
  beforeEach(() => __resetRetryState());

  it("同時実行エラーで終わった turn を待機後に再実行する", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    await harness.call("agent_settled", {});

    assert.equal(harness.sentMessages.length, 1);
    const { message, options } = harness.sentMessages[0] as {
      message: { customType: string; display: boolean };
      options: { triggerTurn: boolean };
    };
    assert.equal(message.customType, "provider-error-retry");
    assert.equal(message.display, false);
    assert.equal(options.triggerTurn, true);
  });

  it("他プロバイダの汎用 concurrency エラーでも再実行する", async () => {
    const harness = createHarness();
    harness.setModel({ provider: "openai-codex", id: "gpt-5.6" });
    await settleTurn(
      harness,
      concurrencyError({
        provider: "openai-codex",
        model: "gpt-5.6",
        errorMessage: "Too many concurrent requests; please retry later",
      }),
    );
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.notifications, [
      "openai-codex concurrency limit; retrying in 5s (attempt 1)",
    ]);
    assert.equal(harness.sentMessages.length, 1);
  });

  it("再実行の待機は turn 内の連続回数を引き継ぐ", async () => {
    const harness = createHarness();
    for (let attempt = 1; attempt <= 5; attempt++) {
      await messageEnd(harness, concurrencyError());
    }
    await settleTurn(harness, concurrencyError());
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.waitedMs.at(-1), 60000);
  });

  it("abort で終わった turn は再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError({ stopReason: "aborted", errorMessage: undefined }));
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.sentMessages, []);
  });

  it("他のエラーで終わった turn は再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError({ errorMessage: "Connection refused" }));
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.sentMessages, []);
  });

  it("保留メッセージがある場合は再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    harness.setHasPendingMessages(true);
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.sentMessages, []);
  });

  it("待機中に idle でなくなったら再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    harness.setIsIdle(false);
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.sentMessages, []);
  });

  it("待機中にモデルが変わったら再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    harness.setModel({ provider: "zai", id: "glm-5.1" });
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.sentMessages, []);
    assert.deepEqual(harness.notifications, ["zai concurrency limit; retrying in 5s (attempt 1)"]);
  });

  it("待機中にセッションが置き換わったら再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    __sleep.current = async (ms: number, signal: AbortSignal | undefined) => {
      harness.waitedMs.push(ms);
      await harness.call("session_shutdown", { type: "session_shutdown", reason: "new" });
      return signal?.aborted !== true;
    };
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.waitedMs, [5000]);
    assert.deepEqual(harness.sentMessages, []);
  });

  it("待機中に現在の枝が失敗した turn 以外へ進んだら再実行しない", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    harness.entries.length = 0;
    __sleep.current = async (ms: number) => {
      harness.waitedMs.push(ms);
      harness.session.appendMessage({ role: "user", content: "next", timestamp: 2 } as never);
      return true;
    };
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.sentMessages, []);
    assert.deepEqual(
      harness.entries.map((entry) => entry.data.event),
      ["concurrency_wait_start", "concurrency_wait_end", "resend_skipped"],
    );
  });

  it("待機中に custom entry が追加されても、失敗した turn が枝の続行対象なら再実行する", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    __sleep.current = async (ms: number) => {
      harness.waitedMs.push(ms);
      harness.session.appendCustomEntry("other-extension", { viewedAt: 2 });
      return true;
    };
    await harness.call("agent_settled", {});

    assert.equal(harness.sentMessages.length, 1);
  });

  it("待機中はステータスと通知で再試行を伝える", async () => {
    const harness = createHarness();
    await settleTurn(harness, concurrencyError());
    await harness.call("agent_settled", {});

    assert.deepEqual(harness.notifications, ["zai concurrency limit; retrying in 5s (attempt 1)"]);
  });
});
