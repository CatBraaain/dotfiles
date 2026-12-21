import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuthContext, resolveAuth } from "./auth";
import { run, type RunEnv } from "./main";
import { openaiAdapter, summarizeGrants } from "./openai-credits";
import { QueryCache, queryRequestedProvider, type ProviderRequest } from "./query-cache";
import type { UsageResult } from "./summary";

const promo = {
  id: "chatgpt_api_credits_promo_month",
  grant_amount: 100,
  used_amount: 36.4182,
  effective_at: 1.5,
  expires_at: 200.75,
  is_scheduled: false,
  is_held_for_prepaid_transition: false,
};

function grants(...rows: unknown[]) {
  return { grants: { data: rows } };
}

describe("OpenAI credit login", () => {
  it("refuses missing or switched Codex accounts and leaves provider auth untouched", async () => {
    await withAccount(async (env, authPath) => {
      const previous = await readFile(authPath, "utf8");
      assert.equal(await run(login, env), 0);
      assert.equal(await readFile(authPath, "utf8"), previous);
      const binding = await readFile(join(env.queryDirectory!, "openai-login.json"), "utf8");
      assert.doesNotMatch(binding, /fixture-|grant_amount|used_amount|promo_month/);
      let calls = 0;
      env.readGrants = async () => {
        calls++;
        await writeFile(authPath, "{}");
        return { organization: "org-test", body: grants(promo) };
      };
      assert.equal(await run(login, env), 1);
      assert.equal(await run(login, env), 1);
      assert.equal(calls, 1);
    });
  });

  it("confirms the organization even when a partial page prevents a balance query", async () => {
    await withAccount(async (env) => {
      env.readGrants = async () => ({
        organization: "org-test",
        body: { grants: { data: [promo], has_more: true } },
      });
      assert.equal(await run(login, env), 0);
      const { cache, requests } = await creditCache(
        env,
        env.now!,
        env.readGrants,
        async () => limits,
      );
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
    });
  });
});

describe("OpenAI grant balances", () => {
  it("includes spent grants in the denominator and returns the first active expiry", () => {
    const body = {
      total_available: 1000,
      ...grants(
        promo,
        {
          ...promo,
          id: "chatgpt_api_credits_promo_extra",
          grant_amount: 20,
          used_amount: 20,
          expires_at: 10.25,
        },
        { id: "paid" },
        { id: "another_promo" },
        { ...promo, effective_at: 2 },
        { ...promo, effective_at: 0, expires_at: 1.5 },
        { ...promo, is_scheduled: true },
        { ...promo, is_held_for_prepaid_transition: true },
      ),
    };
    assert.deepEqual(summarizeGrants(body, 1.5), {
      remaining: 53,
      expiresAt: 10.25,
      windowMinutes: undefined,
    });
  });

  it("distinguishes exhaustion from missing or expired credits", () => {
    const body = grants({ ...promo, used_amount: 100 });
    assert.equal(summarizeGrants(body, 1.499), null);
    assert.deepEqual(summarizeGrants(body, 200.749), {
      remaining: 0,
      expiresAt: 200.75,
      windowMinutes: (200.75 - 1.5) / 60,
    });
    assert.equal(summarizeGrants(body, 200.75), null);
    assert.equal(summarizeGrants(grants({ id: "purchased" }), 10), null);
  });

  it("keeps the actual window only when all grant periods match", () => {
    const month = { ...promo, effective_at: 0, expires_at: 31 * 86400 };
    const extra = { ...month, id: "chatgpt_api_credits_promo_extra" };
    assert.equal(summarizeGrants(grants(month, extra), 5)?.windowMinutes, 44640);
    assert.deepEqual(summarizeGrants(grants(month, { ...extra, effective_at: 1 }), 5), {
      remaining: 64,
      expiresAt: month.expires_at,
      windowMinutes: undefined,
    });
  });

  it("rounds once at decimal half-percent boundaries", () => {
    for (const amount of [140, 1.4e-8]) {
      const row = {
        ...promo,
        grant_amount: amount,
        used_amount: amount === 140 ? 139.3 : 1.393e-8,
      };
      assert.equal(summarizeGrants(grants(row), 5)?.remaining, 1);
    }
    const body = grants(
      { ...promo, used_amount: 99.6 },
      { ...promo, id: "chatgpt_api_credits_promo_extra", used_amount: 99.41 },
    );
    assert.equal(summarizeGrants(body, 5)?.remaining, 0);
  });

  it("does not fill gaps from totals or return a partial balance", () => {
    const malformed = [
      { id: null },
      { grant_amount: "100" },
      { grant_amount: Infinity },
      { grant_amount: 0 },
      { used_amount: NaN },
      { used_amount: -1 },
      { used_amount: 101 },
      { used_amount: undefined },
      { effective_at: "1" },
      { expires_at: 1e24 },
      { expires_at: 1 },
      { expires_at: null },
      { is_scheduled: undefined },
      { is_held_for_prepaid_transition: 0 },
    ];
    for (const patch of malformed) {
      assert.equal(
        summarizeGrants(grants(promo, { ...promo, ...patch }), 5),
        null,
        JSON.stringify(patch),
      );
    }
    for (const body of [
      { total_available: 100 },
      grants(),
      grants(null),
      { grants: { data: [promo], has_more: true } },
    ]) {
      assert.equal(summarizeGrants(body, 5), null);
    }
  });
});

async function withAccount(test: (env: RunEnv, authPath: string) => Promise<void>) {
  const homeDir = await mkdtemp(join(tmpdir(), "usage-credits-"));
  try {
    const dir = join(homeDir, ".pi", "agent");
    await mkdir(dir, { recursive: true });
    const authPath = join(dir, "auth.json");
    await writeFile(
      authPath,
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "fixture-token",
          refresh: "fixture-refresh",
          expires: 500_000,
          accountId: "fixture-id",
        },
      }),
    );
    await test(
      {
        homeDir,
        queryDirectory: join(homeDir, "private"),
        now: () => 2_000,
        stderr: () => {},
        readGrants: async () => ({ organization: "org-test", body: grants(promo) }),
      },
      authPath,
    );
  } finally {
    await rm(homeDir, { recursive: true, force: true });
  }
}

const login = ["login", "openai"];
const limits: UsageResult = {
  provider: "openai-codex",
  status: "ready",
  short: 2,
  shortResetsAt: null,
  long: 80,
  longResetsAt: null,
  longWindowMinutes: 10080,
};

const missingCredits: UsageResult = {
  provider: "openai",
  status: "query-failed",
  short: null,
  shortResetsAt: null,
  long: null,
  longResetsAt: null,
  longWindowMinutes: null,
};

async function creditCache(
  env: RunEnv,
  now: () => number,
  readGrants: RunEnv["readGrants"],
  other: (request: ProviderRequest) => Promise<UsageResult>,
) {
  const context = await loadAuthContext(env);
  const requests = [limits.provider, "openai"].map((providerId) => ({
    providerId,
    resolution: resolveAuth(providerId, context),
  }));
  const adapter = openaiAdapter({ queryDirectory: env.queryDirectory, now, readGrants });
  const cache = new QueryCache(
    (request) =>
      request.providerId === "openai"
        ? queryRequestedProvider(request, [adapter], now)
        : other(request),
    now,
    env.queryDirectory,
  );
  return { cache, requests };
}

describe("OpenAI credit cache", () => {
  it("shares the pending query and times credits from completion independently of low limits", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      let nowMs = 2_000;
      let regular = 0;
      let credits = 0;
      const pending = Promise.withResolvers<void>();
      const { cache, requests } = await creditCache(
        env,
        () => nowMs,
        async () => {
          credits++;
          await pending.promise;
          return { organization: "org-test", body: grants({ ...promo, used_amount: 100 }) };
        },
        async () => {
          regular++;
          return limits;
        },
      );
      const first = cache.queryAll(requests);
      const joined = cache.queryAll(requests);
      nowMs = 4_000;
      pending.resolve();
      assert.deepEqual(await first, [
        limits,
        {
          ...missingCredits,
          status: "ready",
          long: 0,
          longResetsAt: 200.75,
          longWindowMinutes: (200.75 - 1.5) / 60,
        },
      ]);
      assert.deepEqual(await joined, await first);
      nowMs = 63_999;
      await cache.queryAll(requests);
      assert.equal(regular, 2);
      assert.equal(credits, 1);
      nowMs++;
      await cache.queryAll(requests);
      assert.equal(credits, 2);
      assert.equal(regular, 2);
    });
  });

  for (const reason of ["expiry", "re-login"]) {
    it(
      "drops obsolete credits after " + reason + " while waiting for another provider",
      async () => {
        await withAccount(async (env) => {
          assert.equal(await run(login, env), 0);
          const pending = Promise.withResolvers<UsageResult>();
          let nowMs = 2_000;
          const { cache, requests } = await creditCache(
            env,
            () => nowMs,
            async () => ({ organization: "org-test", body: grants({ ...promo, expires_at: 3 }) }),
            async ({ providerId }) => (providerId === limits.provider ? limits : pending.promise),
          );
          const slow = { providerId: "zai", resolution: requests[0]!.resolution };
          const results = cache.queryAll([...requests, slow]);
          assert.equal((await cache.queryAll(requests))[1]!.long, 64);
          if (reason === "expiry") nowMs = 3_000;
          else assert.equal(await run(login, env), 0);
          const other = { ...limits, provider: slow.providerId };
          pending.resolve(other);
          assert.deepEqual(await results, [limits, missingCredits, other]);
        });
      },
    );
  }

  it("refreshes at the fractional expiry and caches browser failures without changing normal limits", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      let nowMs = 2_000;
      let credits = 0;
      let regular = 0;
      const { cache, requests } = await creditCache(
        env,
        () => nowMs,
        async () => {
          credits++;
          if (credits === 2) throw new Error("Browser unavailable.");
          return {
            organization: credits === 1 ? "org-test" : "org-other",
            body: grants({ ...promo, expires_at: credits === 1 ? 3.25 : 200 }),
          };
        },
        async () => {
          regular++;
          return limits;
        },
      );
      assert.equal((await cache.queryAll(requests))[1]!.long, 64);
      nowMs = 3_249;
      assert.equal(cache.lookup(requests[1]!).expiresAtMs, 3_250);
      nowMs++;
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
      assert.equal(regular, 1);
      assert.equal(credits, 2);
      nowMs = 63_249;
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
      assert.equal(credits, 2);
      nowMs++;
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
      assert.equal(credits, 3);
    });
  });
});

it("publishes the balance and earliest expiry even without a common monthly window", async () => {
  await withAccount(async (env) => {
    assert.equal(await run(login, env), 0);
    env.readGrants = async () => ({
      organization: "org-test",
      body: grants(promo, {
        ...promo,
        id: "chatgpt_api_credits_promo_extra",
        expires_at: 10.25,
        used_amount: 100,
      }),
    });
    const { cache } = await creditCache(env, env.now!, env.readGrants, async () => limits);
    const output: string[] = [];
    const code = await run(["openai", "--json"], {
      ...env,
      query: (requests) => cache.queryAll(requests),
      stdout: (line) => output.push(line),
    });
    assert.equal(code, 0);
    const [row] = JSON.parse(output[0]!);
    assert.deepEqual(row, {
      provider: "openai",
      short: null,
      shortResetsAt: null,
      long: 32,
      longResetsAt: row.longResetsAt,
      longWindowMinutes: null,
    });
    assert.equal(Date.parse(row.longResetsAt), 10_000);
  });
});
