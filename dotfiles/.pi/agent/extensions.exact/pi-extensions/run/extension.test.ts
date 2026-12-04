import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  createEventBus,
  SessionManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import runExtension from "./extension.ts";
import { __random, __sleep } from "./retry.ts";

const MODEL = { provider: "zai", id: "glm-5.2" };
const CONCURRENCY = {
  role: "assistant" as const,
  stopReason: "error" as const,
  provider: MODEL.provider,
  model: MODEL.id,
  errorMessage: '429 {"error":{"code":"1302","message":"Rate limit reached for requests"}}',
  content: [],
  timestamp: 1,
};

function setup(
  options: { enabled?: boolean; maxRetries?: number; baseDelayMs?: number } = {},
  failRecording = false,
) {
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
  const manager = SessionManager.inMemory("/test");
  let abort = new AbortController();
  const delays: number[] = [];
  const observations: Record<string, unknown>[] = [];
  const requested: unknown[] = [];
  const resend = Promise.withResolvers<unknown>();
  const context = {
    model: MODEL,
    sessionManager: manager,
    modelRegistry: { find: () => MODEL },
    get signal() {
      return abort.signal;
    },
    hasUI: false,
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort: () => abort.abort(),
  } as unknown as ExtensionContext;
  const pi = {
    on(event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) {
      handlers.set(event, handler);
    },
    events: createEventBus(),
    getSettings: () => ({ retry: options }),
    appendEntry(_customType: string, record: Record<string, unknown>) {
      if (failRecording) throw new Error("Cannot record retry observation");
      observations.push(record);
    },
    sendMessage(message: unknown) {
      requested.push(message);
      resend.resolve(message);
    },
  } as unknown as ExtensionAPI;
  runExtension(pi);

  function emit(name: string, event: unknown = {}) {
    return handlers.get(name)?.(event, context);
  }

  async function fail(overrides: Partial<typeof CONCURRENCY> = {}): Promise<string> {
    const message = { ...CONCURRENCY, ...overrides };
    const messageEntryId = manager.appendMessage(message as never);
    await emit("turn_end", {
      message,
      messageEntryId,
      entries: [],
      toolResultEntryIds: [],
      context: { pendingMessages: [] },
    });
    return messageEntryId;
  }

  const originalSleep = __sleep.current;
  const originalRandom = __random.current;
  __random.current = () => 0.5;
  __sleep.current = async (delayMs, signal) => {
    delays.push(delayMs);
    return !signal.aborted;
  };

  function restore(): void {
    __sleep.current = originalSleep;
    __random.current = originalRandom;
  }

  function startNewRun(): void {
    abort = new AbortController();
    emit("before_agent_start", { messageType: "user" });
  }

  return {
    delays,
    observations,
    requested,
    emit,
    fail,
    restore,
    abort,
    startNewRun,
    resend: resend.promise,
  };
}

async function receive429(fixture: ReturnType<typeof setup>, seconds: string): Promise<void> {
  await fixture.emit("before_provider_request");
  await fixture.emit("after_provider_response", {
    status: 429,
    headers: { "retry-after": seconds },
  });
}

describe("conversation retry waits", () => {
  it("still retries when diagnostic recording fails", async () => {
    const fixture = setup({ maxRetries: 1, baseDelayMs: 0 }, true);
    try {
      await fixture.fail();
      await fixture.emit("agent_settled", { aborted: true });
      assert.deepEqual(fixture.delays, [5_000]);
      assert.equal(fixture.requested.length, 1);
    } finally {
      fixture.restore();
    }
  });

  it("adds the bounded retry backoff after the request's concurrency delay", async () => {
    const fixture = setup({ maxRetries: 1, baseDelayMs: 200 });
    try {
      await receive429(fixture, "12");
      const failureId = await fixture.fail();
      assert.deepEqual(fixture.delays, [12_000, 200]);
      assert.deepEqual(fixture.observations[0], {
        event: "assistant_failure",
        phase: "turn_end",
        messageEntryId: failureId,
        stopReason: "error",
      });
      assert.equal(fixture.observations[1]?.delaySource, "retry_after");
      assert.equal(fixture.abort.signal.aborted, true);
    } finally {
      fixture.restore();
    }
  });

  it("does not carry Retry-After into a different request on the same model", async () => {
    const fixture = setup({ maxRetries: 1, baseDelayMs: 0 });
    try {
      await receive429(fixture, "12");
      await fixture.emit("before_provider_request");
      await fixture.fail();
      assert.deepEqual(fixture.delays, [5_000]);
      assert.equal(fixture.observations[1]?.delaySource, "backoff");
    } finally {
      fixture.restore();
    }
  });

  it("retries a settled concurrency failure with only the concurrency backoff even when bounded retry is disabled", async () => {
    const fixture = setup({ enabled: false, baseDelayMs: 200 });
    try {
      await receive429(fixture, "12");
      await fixture.fail();
      await fixture.emit("agent_settled", { aborted: fixture.abort.signal.aborted });
      await fixture.resend;
      assert.deepEqual(fixture.delays, [12_000, 10_000]);
      assert.equal(fixture.observations.at(-1)?.event, "resend_requested");
      assert.equal(fixture.requested.length, 1);
    } finally {
      fixture.restore();
    }
  });

  it("does not resend when interrupted during the first concurrency wait", async () => {
    const fixture = setup();
    try {
      __sleep.current = async () => {
        fixture.abort.abort();
        return false;
      };
      await fixture.fail();
      await fixture.emit("agent_settled", { aborted: true });
      assert.equal(fixture.observations.at(-1)?.outcome, "interrupted");
      assert.deepEqual(fixture.requested, []);
    } finally {
      fixture.restore();
    }
  });

  it("resets the concurrency backoff when the user interrupts the wait", async () => {
    const fixture = setup({ maxRetries: 1, baseDelayMs: 0 });
    const sleep = __sleep.current;
    try {
      __sleep.current = async (delayMs) => {
        fixture.delays.push(delayMs);
        fixture.abort.abort();
        return false;
      };
      await fixture.fail();
      fixture.startNewRun();
      __sleep.current = sleep;
      await fixture.fail();
      assert.deepEqual(fixture.delays, [5_000, 5_000]);
    } finally {
      fixture.restore();
    }
  });
});
