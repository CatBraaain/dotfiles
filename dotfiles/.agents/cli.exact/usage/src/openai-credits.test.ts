import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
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

const LOGIN_URL = "https://api.openai.com/v1/dashboard/onboarding/login";
const GRANTS_URL = "https://api.openai.com/v1/dashboard/billing/credit_grants";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const withOrg = (body: object) => ({ organization_id: "org-test", ...body });
const signedIn = (orgs: unknown[]) =>
  Response.json({ user: { session: { sensitive_id: "sess-private" }, orgs: { data: orgs } } });

function jwt(claims: object) {
  return `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.signature`;
}

const farExpiry = jwt({ exp: 5_000 });
const nearExpiry = jwt({ exp: 2 });
const credentials = {
  accessToken: farExpiry,
  refreshToken: "refresh-private",
  deviceId: "did-private",
};

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

type Route = (sent: Sent) => Response | Promise<Response>;

function mockApi(routes: { login?: Route; grants?: Route; token?: Route } = {}) {
  const calls = { login: 0, grants: 0, token: 0 };
  const defaults: Record<string, Route> = {
    [LOGIN_URL]: () => signedIn([{ id: "org-test", personal: true }]),
    [GRANTS_URL]: () => Response.json(withOrg(grants(promo))),
    [TOKEN_URL]: () => {
      throw new Error("Unexpected token refresh.");
    },
  };
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      const text = request.body === null ? null : await request.text();
      const sent = {
        url: String(url),
        method: request.method,
        headers: request.headers,
        body: text === null ? undefined : JSON.parse(text),
      };
      const key = Object.keys(defaults).find((candidate) => candidate === sent.url);
      if (!key) throw new Error("Unexpected OpenAI request.");
      const kind = key === LOGIN_URL ? "login" : key === GRANTS_URL ? "grants" : "token";
      calls[kind]++;
      return (routes[kind] ?? defaults[key]!)(sent);
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  return calls;
}

describe("OpenAI credit login", () => {
  it("saves the browser sign-in with the receiving organization and keeps credentials out of worker requests", async () => {
    await withAccount(async (env, authPath) => {
      const previous = await readFile(authPath, "utf8");
      const calls = mockApi({ grants: () => Response.json(withOrg(grants())) });
      const profiles: string[] = [];
      env.readPlatformCredentials = async (profileDir) => {
        profiles.push(profileDir);
        return credentials;
      };
      const signedIn = await invoke(env, login);
      assert.deepEqual(signedIn, { code: 0, stdout: "", stderr: [] });
      assert.equal(calls.login, 1);
      assert.equal(await readFile(authPath, "utf8"), previous);
      assert.deepEqual(await readdir(env.queryDirectory!), ["openai-login.json"]);
      assert.equal(profiles.length, 1);
      const path = join(env.queryDirectory!, "openai-login.json");
      const binding = JSON.parse(await readFile(path, "utf8"));
      assert.deepEqual(binding, {
        account: binding.account,
        session: binding.session,
        organization: "org-test",
        accessToken: farExpiry,
        refreshToken: "refresh-private",
        accessExpiresAt: 5_000_000,
        deviceId: "did-private",
      });
      assert.match(binding.account, /^[a-f0-9]{64}$/);
      assert.match(binding.session, /^[a-f0-9]{64}$/);
      if (process.platform !== "win32") {
        assert.equal((await stat(env.queryDirectory!)).mode & 0o777, 0o700);
        assert.equal((await stat(path)).mode & 0o777, 0o600);
      }
      const list = await invoke(env, ["list", "--json"]);
      assert.equal(JSON.parse(list.stdout)[1].authType, "session");
      assert.doesNotMatch(list.stdout, /refresh-private|did-private|org-test|signature/);
      const { cache, requests } = await creditCache(env, env.now!, async () => limits);
      assert.doesNotMatch(
        JSON.stringify(requests),
        /refresh-private|did-private|org-test|signature/,
      );
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
      assert.equal(calls.login, 2);
      assert.equal(calls.grants, 2);
    });
  });

  it("takes the receiving organization from the sign-in exchange and names it in every grants request", async () => {
    await withAccount(async (env) => {
      const requested: (string | null)[] = [];
      mockApi({
        login: () => signedIn([{ id: "org-header", personal: true }]),
        grants: (sent) => {
          requested.push(sent.headers.get("OpenAI-Organization"));
          return Response.json(grants(promo), {
            headers: { "OpenAI-Organization": "user-acting" },
          });
        },
      });
      assert.equal((await invoke(env, login)).code, 0);
      const binding = JSON.parse(
        await readFile(join(env.queryDirectory!, "openai-login.json"), "utf8"),
      );
      assert.equal(binding.organization, "org-header");
      assert.equal(JSON.parse((await invoke(env, ["openai", "--json"])).stdout)[0].long, 64);
      assert.deepEqual(requested, ["org-header", "org-header"]);
    });
  });

  it("does not accept or echo credentials supplied as login options", async () => {
    await withAccount(async (env) => {
      const flag = "--token=sess-private";
      for (const args of [
        [...login, flag],
        [flag, ...login],
      ]) {
        const result = await invoke(env, args);
        assert.equal(result.code, 2);
        assert.doesNotMatch(JSON.stringify(result), /sess-private/);
      }
    });
  });

  it("validates the sign-in on a partial page but never reports a partial balance", async () => {
    await withAccount(async (env) => {
      const calls = mockApi({
        grants: () => Response.json(withOrg({ grants: { data: [promo], has_more: true } })),
      });
      assert.equal(await run(login, env), 0);
      const { cache, requests } = await creditCache(env, env.now!, async () => limits);
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
      assert.equal(calls.grants, 2);
    });
  });

  it("keeps the old login on cancellation, malformed sign-in data, authentication failure or an invalid response", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const previous = await readFile(path, "utf8");
      const calls = mockApi({ login: () => new Response("private-response", { status: 401 }) });
      env.readPlatformCredentials = async () => {
        throw new Error("Cancelled.");
      };
      assert.equal(await run(login, env), 1);
      for (const patch of [
        { accessToken: "" },
        { accessToken: "token\r\nFake: abc" },
        { accessToken: "x".repeat(8_193) },
        { refreshToken: "" },
        { deviceId: "did\n" },
      ]) {
        env.readPlatformCredentials = async () => ({ ...credentials, ...patch });
        assert.equal(await run(login, env), 1, JSON.stringify(patch));
      }
      assert.deepEqual(calls, { login: 0, grants: 0, token: 0 });
      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: "access-new" });
      const failed = await invoke(env, login);
      assert.equal(failed.code, 1);
      assert.doesNotMatch(
        JSON.stringify(failed),
        /access-new|refresh-private|did-private|private-response/,
      );
      assert.deepEqual(calls, { login: 1, grants: 0, token: 0 });
      for (const response of [
        { organization_id: "org-test", grants: {} },
        { grants: {} },
        { organization_id: "org-other", organization: "org-test", grants: grants() },
      ]) {
        const attempted = mockApi({ grants: () => Response.json(response) });
        assert.equal(await run(login, env), 1, JSON.stringify(response));
        assert.deepEqual(attempted, { login: 1, grants: 1, token: 0 });
      }
      for (const orgs of [[], [{ id: "user-acting", personal: true }]]) {
        const attempted = mockApi({ login: () => signedIn(orgs) });
        const unidentified = await invoke(env, login);
        assert.equal(unidentified.code, 1, JSON.stringify(orgs));
        assert.deepEqual(attempted, { login: 1, grants: 0, token: 0 });
        assert.deepEqual(unidentified.stderr, [
          "usage: Could not identify the receiving organization.",
        ]);
      }
      assert.equal(await readFile(path, "utf8"), previous);
    });
  });

  it("refuses missing, expired or switched Codex accounts before and after validation", async () => {
    await withAccount(async (env, authPath) => {
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const previous = await readFile(path, "utf8");
      const auth = JSON.parse(await readFile(authPath, "utf8"));
      const calls = mockApi({
        grants: async () => {
          auth["openai-codex"].accountId = "other";
          await writeFile(authPath, JSON.stringify(auth));
          return Response.json(withOrg(grants(promo)));
        },
      });
      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: "access-new" });
      assert.equal(await run(login, env), 1);
      assert.equal((await invoke(env, ["openai"])).code, 1);
      env.readPlatformCredentials = async () => {
        await writeFile(authPath, "{}");
        return credentials;
      };
      assert.equal(await run(login, env), 1);
      assert.equal(await run(login, env), 1);
      auth["openai-codex"].expires = 2_000;
      await writeFile(authPath, JSON.stringify(auth));
      assert.equal(await run(login, env), 1);
      assert.deepEqual(calls, { login: 1, grants: 1, token: 0 });
      assert.equal(await readFile(path, "utf8"), previous);
    });
  });

  it.skipIf(process.platform === "win32")(
    "refuses unsafe storage and preserves an earlier binding on save failure",
    async () => {
      await withAccount(async (env) => {
        assert.equal(await run(login, env), 0);
        const path = join(env.queryDirectory!, "openai-login.json");
        const previous = await readFile(path, "utf8");
        env.readPlatformCredentials = async () => ({ ...credentials, accessToken: "access-new" });
        await chmod(env.queryDirectory!, 0o755);
        assert.equal(await run(login, env), 1);
        assert.equal(await readFile(path, "utf8"), previous);
        await chmod(env.queryDirectory!, 0o700);
        await chmod(path, 0o644);
        assert.equal((await invoke(env, ["openai"])).code, 1);
        assert.equal(JSON.parse((await invoke(env, ["list", "--json"])).stdout)[1].authType, null);
      });
    },
  );
});

async function invoke(env: RunEnv, argv: string[]) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await run(argv, {
    ...env,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
  });
  return { code, stdout: stdout.join("\n"), stderr };
}

describe("OpenAI credit queries", () => {
  it("requests a new balance for every display format and never falls back after failure", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const previous = await readFile(path, "utf8");
      const { cache } = await creditCache(env, env.now!, async () => limits);
      env.query = (requests) => cache.queryAll(requests);
      let calls = 0;
      mockApi({
        grants: async () => {
          calls++;
          if (calls === 3) return new Response("private-response", { status: 401 });
          return Response.json(withOrg(grants({ ...promo, used_amount: calls })));
        },
      });
      assert.equal(JSON.parse((await invoke(env, ["--json"])).stdout)[1].long, 99);
      assert.match((await invoke(env, ["openai", "openai"])).stdout, /OpenAI\s+—\s+—\s+98%/);
      const failed = await invoke(env, ["openai", "--json"]);
      assert.equal(failed.code, 1);
      assert.deepEqual(failed.stderr, []);
      assert.equal(JSON.parse(failed.stdout)[0].long, null);
      assert.match((await invoke(env, [])).stdout, /OpenAI\s+—\s+—\s+96%/);
      assert.equal(calls, 4);
      assert.equal(await readFile(path, "utf8"), previous);
    });
  });

  it("reports malformed saved logins as unavailable without trying a request", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const original = JSON.parse(await readFile(path, "utf8"));
      const calls = mockApi();
      const { cache } = await creditCache(env, env.now!, async () => limits);
      env.query = (requests) => cache.queryAll(requests);
      for (const patch of [
        { account: "wrong" },
        { session: "short" },
        { organization: "invalid" },
        { organization: "user-test" },
        { accessToken: undefined },
        { accessToken: 100 },
        { accessToken: "access-invalid\n" },
        { refreshToken: "" },
        { accessExpiresAt: -1 },
        { deviceId: "did\n" },
      ]) {
        await writeFile(path, JSON.stringify({ ...original, ...patch }));
        const list = await invoke(env, ["list", "--json"]);
        assert.equal(JSON.parse(list.stdout)[1].authenticated, false, JSON.stringify(patch));
        const rows = JSON.parse((await invoke(env, ["--json"])).stdout);
        assert.equal(rows[1].provider, "openai");
        assert.equal(rows[1].long, null);
      }
      assert.deepEqual(calls, { login: 0, grants: 0, token: 0 });
    });
  });

  it("checks the requesting account again before sending a queued credit request", async () => {
    await withAccount(async (env, authPath) => {
      assert.equal(await run(login, env), 0);
      const otherHome = join(env.homeDir!, "worker");
      const agent = join(otherHome, ".pi", "agent");
      await mkdir(agent, { recursive: true });
      const original = await readFile(authPath, "utf8");
      await writeFile(join(agent, "auth.json"), original);
      const { cache } = await creditCache(
        { ...env, homeDir: otherHome },
        env.now!,
        async () => limits,
      );
      const calls = mockApi();
      env.query = async (requests) => {
        const changed = JSON.parse(original);
        changed["openai-codex"].accountId = "different";
        await writeFile(authPath, JSON.stringify(changed));
        return cache.queryAll(requests);
      };
      const result = await invoke(env, ["openai", "--json"]);
      assert.equal(result.code, 1);
      assert.equal(JSON.parse(result.stdout)[0].long, null);
      assert.deepEqual(calls, { login: 0, grants: 0, token: 0 });

      await writeFile(authPath, original);
      await writeFile(join(agent, "auth.json"), "{}");
      env.query = (requests) => cache.queryAll(requests);
      const matched = await invoke(env, ["openai", "--json"]);
      assert.equal(matched.code, 0);
      assert.equal(JSON.parse(matched.stdout)[0].long, 64);
      assert.deepEqual(calls, { login: 1, grants: 1, token: 0 });
    });
  });

  it("discards a local response after the login changes", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      let grantsCalls = 0;
      let loginCode: number | undefined;
      mockApi({
        grants: async () => {
          grantsCalls++;
          if (grantsCalls === 1) {
            env.readPlatformCredentials = async () => ({
              ...credentials,
              accessToken: "access-new",
            });
            loginCode = await run(login, env);
          }
          return Response.json(withOrg(grants(promo)));
        },
      });
      const result = await invoke(env, ["openai", "--json"]);
      assert.equal(grantsCalls, 2);
      assert.equal(loginCode, 0);
      assert.equal(result.code, 1);
      assert.equal(JSON.parse(result.stdout)[0].long, null);
    });
  });

  it("drops the worker result if the Codex account changed before output", async () => {
    await withAccount(async (env, authPath) => {
      assert.equal(await run(login, env), 0);
      mockApi();
      const { cache } = await creditCache(env, env.now!, async () => limits);
      env.query = async (requests) => {
        const results = await cache.queryAll(requests);
        assert.equal(results[1]!.long, 64);
        const auth = JSON.parse(await readFile(authPath, "utf8"));
        auth["openai-codex"].accountId = "other";
        await writeFile(authPath, JSON.stringify(auth));
        return results;
      };
      const lookup = await invoke(env, ["--json"]);
      assert.equal(lookup.code, 0);
      const [codex, credits] = JSON.parse(lookup.stdout);
      assert.equal(codex.long, 80);
      assert.equal(credits.long, null);
    });
  });

  it("discards credits that expire after the worker responds", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      const clock = { ms: 2_000 };
      env.now = () => clock.ms;
      mockApi();
      const { cache } = await creditCache(env, env.now, async () => limits);
      env.query = async (requests) => {
        const results = await cache.queryAll(requests);
        assert.equal(results[0]!.long, 64);
        clock.ms = 200_750;
        return results;
      };
      const lookup = await invoke(env, ["openai", "--json"]);
      assert.equal(lookup.code, 1);
      assert.equal(JSON.parse(lookup.stdout)[0].long, null);
    });
  });
});

describe("OpenAI sign-in refresh", () => {
  it("refreshes a nearly expired access token, writes the rotated sign-in back and keeps the login identity", async () => {
    await withAccount(async (env) => {
      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: nearExpiry });
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const before = JSON.parse(await readFile(path, "utf8"));
      assert.equal(before.accessExpiresAt, 2_000);
      const renewed = jwt({ exp: 5_000 });
      const exchanged: string[] = [];
      const calls = mockApi({
        token: (sent) => {
          assert.equal(sent.headers.get("oai-did"), "did-private");
          assert.equal((sent.body as Record<string, unknown>).refresh_token, "refresh-private");
          return Response.json({ access_token: renewed, refresh_token: "refresh-rotated" });
        },
        login: (sent) => {
          exchanged.push(sent.headers.get("Authorization")!);
          return signedIn([{ id: "org-test", personal: true }]);
        },
      });
      const result = await invoke(env, ["openai", "--json"]);
      assert.equal(result.code, 0, result.stderr.join("\n"));
      assert.equal(JSON.parse(result.stdout)[0].long, 64);
      assert.deepEqual(calls, { login: 1, grants: 1, token: 1 });
      assert.deepEqual(exchanged, [`Bearer ${renewed}`]);
      const after = JSON.parse(await readFile(path, "utf8"));
      assert.deepEqual(after, {
        ...before,
        accessToken: renewed,
        refreshToken: "refresh-rotated",
        accessExpiresAt: 5_000_000,
      });
      assert.doesNotMatch(JSON.stringify(result), /renewed|refresh-rotated|signature/);
    });
  });

  it("fails the query and keeps the stored sign-in when the refresh is refused", async () => {
    await withAccount(async (env) => {
      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: nearExpiry });
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const previous = await readFile(path, "utf8");
      const calls = mockApi({ token: () => new Response("private-response", { status: 400 }) });
      const result = await invoke(env, ["openai", "--json"]);
      assert.equal(result.code, 1);
      assert.deepEqual(JSON.parse(result.stdout), [unavailableCredits]);
      assert.deepEqual(result.stderr, []);
      assert.deepEqual(calls, { login: 0, grants: 0, token: 1 });
      assert.equal(await readFile(path, "utf8"), previous);
    });
  });

  it("uses the stored access token while it is far from expiry or its expiry is unknown", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const previous = await readFile(path, "utf8");
      const exchanged: string[] = [];
      const calls = mockApi({
        login: (sent) => {
          exchanged.push(sent.headers.get("Authorization")!);
          return signedIn([{ id: "org-test", personal: true }]);
        },
      });
      assert.equal(JSON.parse((await invoke(env, ["openai", "--json"])).stdout)[0].long, 64);
      assert.deepEqual(exchanged, [`Bearer ${farExpiry}`]);
      assert.equal(calls.token, 0);
      assert.equal(await readFile(path, "utf8"), previous);

      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: "access-opaque" });
      assert.equal(await run(login, env), 0);
      exchanged.length = 0;
      assert.equal(JSON.parse((await invoke(env, ["openai", "--json"])).stdout)[0].long, 64);
      assert.deepEqual(exchanged, ["Bearer access-opaque"]);
      assert.equal(JSON.parse(await readFile(path, "utf8")).accessExpiresAt, 0);
      assert.equal(calls.token, 0);
    });
  });

  it("does not overwrite a newer login completed while the refresh was in flight", async () => {
    await withAccount(async (env) => {
      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: nearExpiry });
      assert.equal(await run(login, env), 0);
      const path = join(env.queryDirectory!, "openai-login.json");
      const calls = mockApi({
        token: async () => {
          env.readPlatformCredentials = async () => ({ ...credentials, accessToken: "access-new" });
          assert.equal(await run(login, env), 0);
          return Response.json({ access_token: jwt({ exp: 5_000 }) });
        },
      });
      const result = await invoke(env, ["openai", "--json"]);
      assert.equal(result.code, 1);
      assert.deepEqual(JSON.parse(result.stdout), [unavailableCredits]);
      assert.equal(calls.token, 1);
      assert.equal(JSON.parse(await readFile(path, "utf8")).accessToken, "access-new");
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
    assert.equal(summarizeGrants(grants(), 10), null);
  });

  it("ignores only fully spent positive finite grants with a null expiry", () => {
    const spent = { ...promo, expires_at: null, used_amount: 100 };
    assert.deepEqual(summarizeGrants(grants(spent, promo), 10), summarizeGrants(grants(promo), 10));
    assert.equal(summarizeGrants(grants(spent), 10), null);
    for (const amount of [0, -1, "100", Infinity]) {
      const row = { ...spent, grant_amount: amount, used_amount: amount };
      assert.equal(summarizeGrants(grants(row, promo), 10), null);
    }
  });

  it("counts grants without an expiry and takes the earliest dated expiry", () => {
    const open = { ...promo, expires_at: null, used_amount: 50 };
    assert.deepEqual(summarizeGrants(grants(open, promo), 10), {
      remaining: 57,
      expiresAt: 200.75,
      windowMinutes: undefined,
    });
    assert.deepEqual(summarizeGrants(grants(open), 10), {
      remaining: 50,
      expiresAt: undefined,
      windowMinutes: undefined,
    });
    assert.deepEqual(
      summarizeGrants(
        grants(open, { ...open, id: "chatgpt_api_credits_promo_extra", expires_at: 15 }),
        10,
      ),
      { remaining: 50, expiresAt: 15, windowMinutes: undefined },
    );
    assert.deepEqual(
      summarizeGrants(
        grants(
          { ...open, expires_at: 15 },
          { ...open, id: "chatgpt_api_credits_promo_extra", expires_at: 12.5 },
        ),
        10,
      ),
      { remaining: 50, expiresAt: 12.5, windowMinutes: undefined },
    );
    assert.equal(summarizeGrants(grants({ ...open, effective_at: 20 }), 10), null);
  });

  it("reports no window or expiry when every counted grant has a null expiry", () => {
    const open = { ...promo, expires_at: null };
    assert.deepEqual(
      summarizeGrants(grants(open, { ...open, id: "chatgpt_api_credits_promo_extra" }), 10),
      {
        remaining: 64,
        expiresAt: undefined,
        windowMinutes: undefined,
      },
    );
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
      { expires_at: undefined },
      { expires_at: "200" },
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
      grants(null),
      { grants: { data: [promo], has_more: true } },
    ]) {
      assert.equal(summarizeGrants(body, 5), null);
    }
  });
});

async function withAccount(test: (env: RunEnv, authPath: string) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const homeDir = await mkdtemp(join(tmpdir(), "usage-credits-"));
  try {
    mockApi();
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
        variables: {},
        stderr: () => {},
        stdout: () => {},
        readPlatformCredentials: async () => credentials,
      },
      authPath,
    );
  } finally {
    globalThis.fetch = originalFetch;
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

const unavailableCredits = {
  provider: "openai",
  short: null,
  shortResetsAt: null,
  long: null,
  longResetsAt: null,
  longWindowMinutes: null,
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
  other: (request: ProviderRequest) => Promise<UsageResult>,
) {
  const context = await loadAuthContext(env);
  const requests = [limits.provider, "openai"].map((providerId) => ({
    providerId,
    resolution: resolveAuth(providerId, context),
  }));
  const adapter = openaiAdapter({ ...env, now });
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
  it("shares in-flight credits and refreshes exhausted subscriptions after 60 seconds", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      let queries = 0;
      const pending = Promise.withResolvers<void>();
      mockApi({
        grants: async () => {
          queries++;
          await pending.promise;
          return Response.json(withOrg(grants({ ...promo, used_amount: 100 })));
        },
      });
      let nowMs = 2_000;
      let regular = 0;
      const { cache, requests } = await creditCache(
        env,
        () => nowMs,
        async () => {
          regular++;
          return limits;
        },
      );
      const first = cache.queryAll(requests);
      const entry = cache.lookup(requests[1]!);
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
      assert.equal(queries, 1);
      nowMs = 63_999;
      await cache.lookup(requests[0]!).outcome;
      assert.equal(regular, 2);
      assert.equal(cache.lookup(requests[1]!), entry);
      nowMs++;
      const update = cache.lookup(requests[1]!);
      assert.notEqual(update, entry);
      await update.outcome;
      assert.equal(queries, 2);
      assert.equal(regular, 2);
    });
  });

  it("keeps the subscription deadline independent of separate completed CLI calls", async () => {
    await withAccount(async (env) => {
      assert.equal(await run(login, env), 0);
      let nowMs = 2_000;
      let calls = 0;
      mockApi({
        grants: async () => Response.json(withOrg(grants({ ...promo, used_amount: ++calls }))),
      });
      const { cache, requests } = await creditCache(
        env,
        () => nowMs,
        async () => limits,
      );
      const request = requests[1]!;
      assert.equal((await cache.queryAll([request]))[0]!.long, 99);
      nowMs = 3_000;
      const subscription = cache.lookup(request);
      assert.equal((await subscription.outcome).long, 98);
      nowMs = 62_999;
      assert.equal((await cache.queryAll([request]))[0]!.long, 97);
      assert.equal(cache.lookup(request), subscription);
      nowMs++;
      assert.equal((await cache.lookup(request).outcome).long, 96);
    });
  });

  for (const reason of ["expiry", "re-login"]) {
    it(
      "drops obsolete credits after " + reason + " while waiting for another provider",
      async () => {
        await withAccount(async (env) => {
          mockApi({ grants: () => Response.json(withOrg(grants({ ...promo, expires_at: 3 }))) });
          assert.equal(await run(login, env), 0);
          const pending = Promise.withResolvers<UsageResult>();
          let nowMs = 2_000;
          const { cache, requests } = await creditCache(
            env,
            () => nowMs,
            async ({ providerId }) => (providerId === limits.provider ? limits : pending.promise),
          );
          const slow = { providerId: "zai", resolution: requests[0]!.resolution };
          const results = cache.queryAll([...requests, slow]);
          assert.equal((await cache.queryAll(requests))[1]!.long, 64);
          if (reason === "expiry") nowMs = 3_000;
          else {
            env.readPlatformCredentials = async () => ({
              ...credentials,
              accessToken: "access-new",
            });
            assert.equal(await run(login, env), 0);
          }
          const other = { ...limits, provider: slow.providerId };
          pending.resolve(other);
          assert.deepEqual(await results, [limits, missingCredits, other]);
        });
      },
    );
  }

  it("delivers credits without an expiry on the login match alone and refreshes them after 60 seconds", async () => {
    await withAccount(async (env) => {
      mockApi({ grants: () => Response.json(withOrg(grants({ ...promo, expires_at: null }))) });
      assert.equal(await run(login, env), 0);
      const clock = { ms: 2_000 };
      env.now = () => clock.ms;
      const { cache, requests } = await creditCache(env, env.now, async () => limits);
      const lookup = await invoke(env, ["openai", "--json"]);
      assert.equal(lookup.code, 0);
      assert.deepEqual(JSON.parse(lookup.stdout), [{ ...unavailableCredits, long: 64 }]);
      const entry = cache.lookup(requests[1]!);
      const credits = (await cache.queryAll(requests))[1]!;
      assert.deepEqual(cache.forDelivery(requests[1]!, credits), credits);
      assert.equal(entry.expiresAtMs, 62_000);
      clock.ms = 400_000;
      assert.deepEqual(cache.forDelivery(requests[1]!, credits), credits);
      env.readPlatformCredentials = async () => ({ ...credentials, accessToken: "access-new" });
      assert.equal(await run(login, env), 0);
      assert.deepEqual(cache.forDelivery(requests[1]!, credits), missingCredits);
    });
  });

  it("rejects fractional expiry at delivery and keeps other cached providers", async () => {
    await withAccount(async (env) => {
      mockApi({ grants: () => Response.json(withOrg(grants({ ...promo, expires_at: 3.25 }))) });
      assert.equal(await run(login, env), 0);
      let nowMs = 2_000;
      let regular = 0;
      const { cache, requests } = await creditCache(
        env,
        () => nowMs,
        async () => {
          regular++;
          return limits;
        },
      );
      const entry = cache.lookup(requests[1]!);
      const credits = (await cache.queryAll(requests))[1]!;
      assert.equal(entry.result, credits);
      assert.equal(credits.long, 64);
      nowMs = 3_249;
      assert.equal(cache.lookup(requests[1]!).expiresAtMs, 3_250);
      assert.equal(cache.forDelivery(requests[1]!, credits).long, 64);
      nowMs++;
      assert.deepEqual(cache.forDelivery(requests[1]!, credits), missingCredits);
      const update = cache.lookup(requests[1]!);
      assert.deepEqual(await cache.queryAll(requests), [limits, missingCredits]);
      assert.deepEqual(update.result, missingCredits);
      assert.equal(regular, 1);
      assert.equal(cache.lookup(requests[1]!).expiresAtMs, 63_250);
    });
  });
});

it("publishes the balance and earliest expiry even without a common monthly window", async () => {
  await withAccount(async (env) => {
    mockApi({
      grants: () =>
        Response.json(
          withOrg(
            grants(promo, {
              ...promo,
              id: "chatgpt_api_credits_promo_extra",
              expires_at: 10.25,
              used_amount: 100,
            }),
          ),
        ),
    });
    assert.equal(await run(login, env), 0);
    const { cache } = await creditCache(env, env.now!, async () => limits);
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
