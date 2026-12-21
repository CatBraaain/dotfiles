import { afterEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import {
  accessExpiryMs,
  exchangeSession,
  fetchCreditGrants,
  isAccessTokenUsable,
  isOpenAILogin,
  isPlatformCredentials,
  refreshAccessToken,
} from "./openai-session";

const accessToken = "header.payload.signature";
const sessionKey = "sess-private";
const organization = "org-chosen";
const grantsUrl = "https://api.openai.com/v1/dashboard/billing/credit_grants";
const loginUrl = "https://api.openai.com/v1/dashboard/onboarding/login";
const tokenUrl = "https://auth.openai.com/api/accounts/oauth/token";
const body = { grants: { data: [] } };
const signal = () => new AbortController().signal;

interface Sent {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockOpenAi(respond: (sent: Sent) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  globalThis.fetch = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      const text = request.body === null ? null : await request.text();
      const entry = {
        url: String(url),
        method: request.method,
        headers: request.headers,
        body: text === null ? undefined : JSON.parse(text),
      };
      sent.push(entry);
      return respond(entry);
    },
    { preconnect: fetch.preconnect },
  ) as typeof fetch;
  return sent;
}

describe("OpenAI sign-in credentials", () => {
  it("accepts only header-safe, bounded tokens and an optional device ID", () => {
    const credentials = { accessToken, refreshToken: "refresh-private", deviceId: "did-private" };
    assert.equal(isPlatformCredentials(credentials), true);
    assert.equal(isPlatformCredentials({ ...credentials, deviceId: "" }), true);
    for (const patch of [
      { accessToken: "" },
      { accessToken: undefined },
      { accessToken: "token\r\nFake: abc" },
      { accessToken: "a b" },
      { accessToken: "é" },
      { accessToken: "x".repeat(8_193) },
      { refreshToken: "" },
      { refreshToken: 1 },
      { deviceId: "did\n" },
      { deviceId: "x".repeat(513) },
    ])
      assert.equal(
        isPlatformCredentials({ ...credentials, ...patch }),
        false,
        JSON.stringify(patch),
      );
    assert.equal(isPlatformCredentials("sess-private"), false);
  });

  it("requires a complete private login record bound to an account", () => {
    const login = {
      account: "a".repeat(64),
      session: "b".repeat(64),
      organization,
      accessToken,
      refreshToken: "refresh-private",
      accessExpiresAt: 5_000_000,
      deviceId: "did-private",
    };
    assert.equal(isOpenAILogin(login), true);
    assert.equal(isOpenAILogin({ ...login, accessExpiresAt: 0, deviceId: "" }), true);
    for (const patch of [
      { account: "wrong" },
      { session: undefined },
      { session: "b".repeat(63) },
      { organization: "user-test" },
      { organization: "org-invalid\n" },
      { accessToken: undefined },
      { refreshToken: 100 },
      { accessExpiresAt: undefined },
      { accessExpiresAt: -1 },
      { accessExpiresAt: Infinity },
      { deviceId: "did\n" },
    ])
      assert.equal(isOpenAILogin({ ...login, ...patch }), false, JSON.stringify(patch));
  });
});

describe("OpenAI sign-in exchange", () => {
  const signedIn = (orgs: unknown[]) =>
    Response.json({ user: { session: { sensitive_id: sessionKey }, orgs: { data: orgs } } });

  it("sends only the access token to the fixed onboarding endpoint and returns the session key and organization", async () => {
    const sent = mockOpenAi(() => signedIn([{ id: organization, personal: true }]));
    assert.deepEqual(await exchangeSession(accessToken, signal(), 15_000), {
      sessionKey,
      organization,
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, loginUrl);
    assert.equal(sent[0]!.method, "POST");
    assert.equal(sent[0]!.headers.get("Authorization"), `Bearer ${accessToken}`);
    assert.equal(sent[0]!.headers.get("Content-Type"), "application/json");
    assert.equal(sent[0]!.headers.get("OpenAI-Organization"), null);
    assert.equal(sent[0]!.headers.get("oai-did"), null);
    assert.deepEqual(sent[0]!.body, {});
  });

  it("prefers the personal organization, otherwise the first entry with an org- ID", async () => {
    const org = (id: unknown, personal?: unknown) => ({ id, personal });
    const cases: [unknown[], string][] = [
      [[org("org-first", false), org("org-personal", true)], "org-personal"],
      [[org("org-personal", true), org("org-last", true)], "org-personal"],
      [[org("user-acting", true), org("org-second", false)], "org-second"],
      [[org("org-a"), org("org-b")], "org-a"],
      [[org("org-a", "true"), org("org-b", true)], "org-b"],
      [[null, "org-x", { personal: true }, org("org-b")], "org-b"],
      [[org(42, true), org("org-b")], "org-b"],
    ];
    for (const [orgs, expected] of cases) {
      mockOpenAi(() => signedIn(orgs));
      const session = await exchangeSession(accessToken, signal(), 15_000);
      assert.equal(session.organization, expected, JSON.stringify(orgs));
    }
  });

  it("rejects refused, malformed or unverifiable sign-in responses without quoting them", async () => {
    for (const response of [
      new Response("private-response", { status: 401 }),
      new Response("private-response", { status: 403 }),
      Response.json({}),
      Response.json({ user: null }),
      Response.json({ user: { session: {}, orgs: { data: [{ id: organization }] } } }),
      Response.json({ user: { session: { sensitive_id: "sk-private" } } }),
      Response.json({
        user: {
          session: { sensitive_id: "sess-private\r\nFake: abc" },
          orgs: { data: [{ id: organization }] },
        },
      }),
      Response.json([]),
      new Error(`${accessToken} private-response`),
    ]) {
      mockOpenAi(() => {
        if (response instanceof Error) throw response;
        return response;
      });
      await assert.rejects(exchangeSession(accessToken, signal(), 15_000), {
        message: "Unable to sign in to OpenAI Platform.",
      });
    }
  });

  it("fails the sign-in when the organization list holds no usable org- organization", async () => {
    for (const orgs of [
      undefined,
      null,
      {},
      { data: "org-a" },
      { data: [] },
      { data: [{ title: "Personal" }] },
      { data: [{ id: "user-acting", personal: true }] },
      { data: [{ id: "org-invalid\n", personal: true }] },
    ]) {
      mockOpenAi(() => Response.json({ user: { session: { sensitive_id: sessionKey }, orgs } }));
      await assert.rejects(
        exchangeSession(accessToken, signal(), 15_000),
        {
          message: "Could not identify the receiving organization.",
        },
        JSON.stringify(orgs),
      );
    }
  });
});

describe("OpenAI sign-in refresh", () => {
  it("posts the refresh token with the device ID to the fixed OAuth endpoint", async () => {
    const sent = mockOpenAi(() =>
      Response.json({
        access_token: "new.access.token",
        refresh_token: "rotated",
        expires_in: 3600,
      }),
    );
    const nowMs = 1_000_000;
    const refreshed = await refreshAccessToken(
      "refresh-private",
      "did-private",
      signal(),
      15_000,
      nowMs,
    );
    assert.deepEqual(refreshed, {
      accessToken: "new.access.token",
      refreshToken: "rotated",
      accessExpiresAt: nowMs + 3_600_000,
    });
    assert.equal(sent[0]!.url, tokenUrl);
    assert.equal(sent[0]!.method, "POST");
    assert.equal(sent[0]!.headers.get("oai-did"), "did-private");
    assert.equal(sent[0]!.headers.get("Authorization"), null);
    assert.equal(sent[0]!.headers.get("Content-Type"), "application/json");
    assert.deepEqual(Object.keys(sent[0]!.body as object).sort(), [
      "client_id",
      "grant_type",
      "refresh_token",
      "resource",
    ]);
    const sentBody = sent[0]!.body as Record<string, unknown>;
    assert.equal(sentBody.refresh_token, "refresh-private");
    assert.equal(sentBody.grant_type, "refresh_token");
    assert.equal(typeof sentBody.client_id, "string");
    assert.ok(sentBody.client_id);
    assert.equal(sentBody.resource, "https://api.openai.com/v1");
  });

  it("omits the device header without a device ID and keeps the previous refresh token unless rotated", async () => {
    const sent = mockOpenAi(() =>
      Response.json({ access_token: "new.access.token", expires_in: 60 }),
    );
    const refreshed = await refreshAccessToken("refresh-private", "", signal(), 15_000, 0);
    assert.equal(sent[0]!.headers.has("oai-did"), false);
    assert.equal(refreshed.refreshToken, "refresh-private");
    assert.equal(refreshed.accessExpiresAt, 60_000);
  });

  it("derives the access token expiry from the JWT, then expires_in, else leaves it unknown", async () => {
    const jwt = (claims: object) =>
      `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
    assert.equal(accessExpiryMs(jwt({ exp: 900 }), 3600, 0), 900_000);
    assert.equal(accessExpiryMs(jwt({ exp: 1_700_000_000_000 }), 3600, 0), 1_700_000_000_000);
    assert.equal(accessExpiryMs(jwt({ exp: "900" }), 3600, 1_000), 3_601_000);
    assert.equal(accessExpiryMs("opaque", 0, 1_000), 0);
    assert.equal(accessExpiryMs("a.invalid.sig", 3600, 0), 3_600_000);
    assert.equal(isAccessTokenUsable(0, 1_000), true);
    assert.equal(isAccessTokenUsable(182_000, 2_000), false);
    assert.equal(isAccessTokenUsable(182_001, 2_000), true);
  });

  it("fails the refresh when the OAuth server refuses or omits the access token", async () => {
    for (const response of [
      new Response("private-response", { status: 400 }),
      Response.json({ error: "invalid_grant" }, { status: 401 }),
      Response.json({ error_description: "private-response" }, { status: 403 }),
      Response.json({ refresh_token: "rotated" }),
      Response.json({ access_token: "" }),
      Response.json({ access_token: "token\r\nFake: abc" }),
      new Response("private-response", {
        status: 302,
        headers: { location: "https://example.invalid" },
      }),
      new Error("refresh-private private-response"),
    ]) {
      mockOpenAi(() => {
        if (response instanceof Error) throw response;
        return response;
      });
      await assert.rejects(refreshAccessToken("refresh-private", "did-private", signal(), 15_000), {
        message: "Unable to refresh the OpenAI Platform sign-in.",
      });
    }
  });
});

describe("Credit grants HTTP", () => {
  function request() {
    return fetchCreditGrants(sessionKey, organization, signal(), 15_000);
  }

  it("sends only the session and receiving organization to the fixed endpoint and refuses redirects", async () => {
    const sent = mockOpenAi(() => Response.json(body));
    assert.deepEqual(await request(), body);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.url, grantsUrl);
    assert.equal(sent[0]!.method, "GET");
    assert.equal(sent[0]!.headers.get("Authorization"), `Bearer ${sessionKey}`);
    assert.equal(sent[0]!.headers.get("OpenAI-Organization"), organization);
    assert.equal(sent[0]!.headers.get("ChatGPT-Account-Id"), null);
    assert.equal(sent[0]!.headers.get("Cookie"), null);
    assert.equal(sent[0]!.headers.get("oai-did"), null);
    assert.equal(sent[0]!.body, undefined);
  });

  it("accepts an absent, matching or acting-user header with matching body IDs", async () => {
    for (const subject of [undefined, organization, "user-acting"]) {
      const headers = new Headers();
      if (subject) headers.set("OpenAI-Organization", subject);
      const response = {
        ...body,
        organization_id: organization,
        organization: { id: organization },
      };
      mockOpenAi(() => Response.json(response, { headers }));
      assert.deepEqual((await request()).grants, body.grants);
    }
  });

  it("rejects malformed, duplicate and conflicting organization headers", async () => {
    for (const subjects of [
      [""],
      ["invalid"],
      ["org-other"],
      ["user-"],
      ["user-acting", organization],
      [organization, organization],
      [organization, "org-other"],
    ]) {
      const headers = new Headers();
      for (const subject of subjects) headers.append("OpenAI-Organization", subject);
      mockOpenAi(() => Response.json(body, { headers }));
      await assert.rejects(request(), /Unable to verify/, JSON.stringify(subjects));
    }
  });

  it("checks all explicit organization IDs even with a matching response header", async () => {
    for (const conflict of [
      { organization_id: "org-other" },
      { organization: { id: "org-other" } },
      { organization_id: organization, organization: "org-other" },
      { organization_id: null },
      { organization: null },
      { organization: {} },
      { organization: { id: null } },
      { grants: { data: [{ organization_id: "org-other" }] } },
    ]) {
      mockOpenAi(() =>
        Response.json(
          { ...body, ...conflict },
          { headers: { "OpenAI-Organization": organization } },
        ),
      );
      await assert.rejects(request(), /Unable to verify/, JSON.stringify(conflict));
    }
  });

  it("does not disclose credentials or response text on request failures", async () => {
    for (const response of [
      new Response("private-response"),
      Response.json([]),
      Response.json(null),
      Response.json({ text: "x".repeat(65536) }),
      new Response("private-response", { status: 401 }),
      new Response(null, { status: 302, headers: { location: "https://example.invalid" } }),
      new Error("sess-private org-chosen"),
    ]) {
      mockOpenAi(() => {
        if (response instanceof Error) throw response;
        return response;
      });
      await assert.rejects(request(), { message: "Unable to verify OpenAI Credit grants." });
    }
  });
});
