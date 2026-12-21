import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { ADAPTERS, adapterForProvider } from "../adapters";
import type { ResolvedAuth } from "../types";

const auth: ResolvedAuth = {
  apiKey: "test-token",
  headers: { Authorization: "Bearer test-token" },
  secrets: ["test-token"],
};

describe("adapter registry", () => {
  it("contains exactly the four supported providers", () => {
    assert.deepEqual(
      ADAPTERS.map((adapter) => adapter.id),
      ["openai-codex", "openai", "commandcode", "zai"],
    );
    assert.equal(adapterForProvider("unsupported"), undefined);
  });
});

describe("fixed provider transports", () => {
  it("fetches Z.AI usage with a single quota request", async () => {
    const originalFetch = globalThis.fetch;
    const requests: string[] = [];
    async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      requests.push(String(input));
      assert.equal(init?.redirect, "error");
      assert.equal(new Headers(init?.headers).get("authorization"), "test-token");
      return Response.json({
        data: {
          limits: [
            { type: "TOKENS_LIMIT", unit: 3, percentage: 20, nextResetTime: 1_700_000_000_000 },
          ],
        },
      });
    }
    globalThis.fetch = Object.assign(fakeFetch, { preconnect: originalFetch.preconnect });
    try {
      const report = await adapterForProvider("zai")!.query(
        auth,
        new AbortController().signal,
        1_000,
        async () => {},
      );
      assert.deepEqual(requests, ["https://api.z.ai/api/monitor/usage/quota/limit"]);
      assert.equal(report.buckets[0]?.remaining, 80);
      assert.equal(report.buckets[0]?.resetsAt, 1_700_000_000);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("starts Command Code usage summary before credits finish and uses both results", async () => {
    const originalFetch = globalThis.fetch;
    const credits = Promise.withResolvers<Response>();
    const summaryStarted = Promise.withResolvers<
      { url: URL; creditsStarted: boolean } | undefined
    >();
    const periodStart = "2026-06-01T00:00:00Z";
    let creditsStarted = false;
    async function fakeFetch(input: RequestInfo | URL): Promise<Response> {
      const url = new URL(String(input));
      switch (url.pathname) {
        case "/alpha/whoami":
          return Response.json({ user: { userName: "tester" }, org: { id: "org-1" } });
        case "/alpha/billing/credits":
          creditsStarted = true;
          return credits.promise;
        case "/alpha/billing/subscriptions":
          return Response.json({ data: { currentPeriodStart: periodStart } });
        case "/alpha/usage/summary":
          summaryStarted.resolve({ url, creditsStarted });
          return Response.json({ totalCost: 2 });
        default:
          return assert.fail(`Unexpected request: ${url.pathname}`);
      }
    }
    globalThis.fetch = Object.assign(fakeFetch, { preconnect: originalFetch.preconnect });
    try {
      const pending = adapterForProvider("commandcode")!.query(
        auth,
        new AbortController().signal,
        3_000,
        async () => {},
      );
      const startDeadline = setTimeout(summaryStarted.resolve, 1_000, undefined);
      try {
        const summary = await Promise.race([summaryStarted.promise, pending.then(() => undefined)]);
        assert.ok(summary, "Usage summary must start while credits are pending");
        assert.equal(summary.creditsStarted, true);
        assert.equal(summary.url.searchParams.get("orgId"), "org-1");
        assert.equal(summary.url.searchParams.get("since"), periodStart);
      } finally {
        clearTimeout(startDeadline);
        credits.resolve(Response.json({ credits: { monthlyCredits: 8 } }));
        await pending;
      }
      const report = await pending;
      const monthly = report.buckets.find(({ id }) => id === "monthly");
      assert.equal(monthly?.remaining, 8);
      assert.equal(monthly?.limit, 10);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("does not copy optional Command Code error bodies into notes", async () => {
    const originalFetch = globalThis.fetch;
    async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      assert.equal(init?.redirect, "error");
      assert.equal(new URL(String(input)).origin, "https://api.commandcode.ai");
      if (String(input).endsWith("/whoami")) return Response.json({ user: { userName: "tester" } });
      if (String(input).includes("/usage/summary")) return Response.json({ totalCost: 2 });
      return new Response("test-token private failure", { status: 500 });
    }
    globalThis.fetch = Object.assign(fakeFetch, { preconnect: originalFetch.preconnect });
    try {
      const report = await adapterForProvider("commandcode")!.query(
        auth,
        new AbortController().signal,
        1000,
        async () => {},
      );
      assert.equal(report.metrics[0]?.value, 2);
      assert.ok(report.notes?.includes("Command Code credits were unavailable."));
      assert.equal(JSON.stringify(report).includes("test-token"), false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
