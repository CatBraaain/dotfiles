import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { RetryExhaustedError, backoffDelayMs, retry } from "./retry";

const policy = { maxAttempts: 3, baseDelayMs: 1 };

describe("backoffDelayMs", () => {
  it("doubles the base delay for each attempt", () => {
    assert.strictEqual(backoffDelayMs(1, 10), 10);
    assert.strictEqual(backoffDelayMs(2, 10), 20);
    assert.strictEqual(backoffDelayMs(3, 10), 40);
  });
});

describe("retry", () => {
  it("returns the result of the first attempt without retrying", async () => {
    let calls = 0;
    const result = await retry(
      async () => {
        calls++;
        return "ok";
      },
      policy,
    );
    assert.strictEqual(result, "ok");
    assert.strictEqual(calls, 1);
  });

  it("calls the task again until it succeeds", async () => {
    let calls = 0;
    const result = await retry(
      async () => {
        calls++;
        if (calls < 3) throw new Error(`fail ${calls}`);
        return "ok";
      },
      policy,
    );
    assert.strictEqual(result, "ok");
    assert.strictEqual(calls, 3);
  });

  it("throws RetryExhaustedError with the attempt count when every attempt fails", async () => {
    let calls = 0;
    const task = async () => {
      calls++;
      throw new Error(`fail ${calls}`);
    };
    await assert.rejects(retry(task, policy), (error: unknown) => {
      return error instanceof RetryExhaustedError && error.attempts === 3;
    });
    assert.strictEqual(calls, 3);
  });

  it("sets the last task error as the cause of RetryExhaustedError", async () => {
    await assert.rejects(
      retry(async () => {
        throw new Error("always fails");
      }, policy),
      (error: unknown) =>
        error instanceof RetryExhaustedError &&
        error.cause instanceof Error &&
        error.cause.message === "always fails",
    );
  });
});
