import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { isZaiProvider } from "./zai-concurrency.ts";

describe("isZaiProvider", () => {
  it("accepts the Z.AI global and China coding-plan providers", () => {
    assert.equal(isZaiProvider("zai"), true);
    assert.equal(isZaiProvider("zai-coding-cn"), true);
  });

  it("rejects other providers", () => {
    assert.equal(isZaiProvider("openai-codex"), false);
    assert.equal(isZaiProvider("openrouter"), false);
    assert.equal(isZaiProvider(undefined), false);
  });
});
