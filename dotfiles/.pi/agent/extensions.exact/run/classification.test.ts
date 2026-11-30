import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import {
  FINISH_ERROR_PREFIX,
  isConcurrencyError,
  isUnknownFinishErrorMessage,
  nextRetryDelayMs,
  parseRetryAfterMs,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
} from "./classification.ts";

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
