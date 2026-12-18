import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { compileScore } from "./score.ts";

describe("CEL scores", () => {
  const variables = {
    urgency: 1.5,
    providers: new Map([["a.b", { urgency: 0.5 }]]),
  };
  const now = new Date("2026-10-30T06:00:00Z");

  it("uses double arithmetic, exact provider IDs and integer comparisons", () => {
    const score = compileScore('urgency > 1 ? urgency / 2.0 * providers["a.b"].urgency : 0.0');
    assert.equal(score(variables, now), 0.375);
  });

  it("uses the supplied UTC clock on every evaluation of a compiled expression", () => {
    const score = compileScore('!cron("*/15,1-5/2 6 * * 1-5") ? urgency : 0.0');
    assert.equal(score(variables, now), 0);
    assert.equal(score(variables, new Date("2026-10-30T06:03:00Z")), 0);
    assert.equal(score(variables, new Date("2026-10-30T06:04:00Z")), 1.5);
  });

  it("validates cron literals even in nested, unevaluated expressions", () => {
    for (const condition of [
      '!cron("*/0 * * * *")',
      '[cron("@daily")].exists(x, x)',
      '{"active": cron("60 * * * *")}.active',
      'cron("* * * " + "* *")',
      '["* * * * *"].exists(x, cron(x))',
    ]) {
      assert.throws(() => compileScore(`true || ${condition} ? urgency : 0.0`), /cron/, condition);
    }
  });
});
