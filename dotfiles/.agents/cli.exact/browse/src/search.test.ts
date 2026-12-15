import { afterEach, beforeEach, describe, it, mock, spyOn } from "bun:test";
import assert from "node:assert/strict";
import * as camoufox from "./camoufox";
import type { RenderFollowUp, RenderSession } from "./camoufox";
import {
  CAMOUFOX_SEARCH_SESSION_KEY,
  camoufoxSessionKey,
  GOTO_RETRY_WAIT_MS,
  openserpBaseUrl,
} from "./config";
import { searchOne } from "./search";
import * as server from "./server";
import * as util from "./util";

const html = "<html><body>Search results</body></html>";
const googleSearchUrl = "https://www.google.com/search?q=test+query&hl=ja&gl=jp";
const unresolvedSession: RenderSession = { redirectLocation: async () => undefined };

function gotoUrl(token: string): string {
  return `https://www.google.com/goto?url=${token}&gsessionid=session`;
}

function rendersHtml(html: string, session: RenderSession = unresolvedSession) {
  return async <T>(_url: string, _sessionKey: string, followUp?: RenderFollowUp<T>): Promise<T> =>
    followUp ? followUp(html, session) : (html as T);
}

beforeEach(() => {
  spyOn(camoufox, "camoufoxRender").mockImplementation(rendersHtml(html));
  spyOn(server, "ensureOpenserpServer").mockResolvedValue(undefined);
});

afterEach(() => mock.restore());

describe("searchOne result URLs", () => {
  it("absolutizes Google's relative result URLs other than /goto without extra requests", async () => {
    const relativeUrls = [
      ["article/page", "https://www.google.com/article/page"],
      ["../article", "https://www.google.com/article"],
      ["?page=2", "https://www.google.com/search?page=2"],
      ["#section", `${googleSearchUrl}#section`],
      ["//example.com/article", "https://example.com/article"],
    ];
    const results = relativeUrls.map(([url], index) => ({
      rank: index + 1,
      title: `Result ${index + 1}`,
      url,
      display_url: "example.com/article",
      type: "organic",
      snippet: "Example result",
    }));
    const parseRequest = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));
    const redirectLocation = spyOn(unresolvedSession, "redirectLocation");
    const renderRequest = spyOn(camoufox, "camoufoxRender");

    const outcome = await searchOne("test query", "JA");

    assert.equal(outcome.engine, "google");
    assert.deepEqual(
      outcome.results,
      results.map((result, index) => ({
        ...result,
        url: relativeUrls[index]?.[1],
      })),
    );
    assert.deepEqual(
      renderRequest.mock.calls.map(([url, sessionKey]) => [url, sessionKey]),
      [[googleSearchUrl, camoufoxSessionKey(CAMOUFOX_SEARCH_SESSION_KEY)]],
    );
    assert.equal(redirectLocation.mock.calls.length, 0);
    assert.equal(parseRequest.mock.calls.length, 1);
    const [endpoint, request] = parseRequest.mock.calls[0]!;
    assert.equal(endpoint, `${openserpBaseUrl()}/google/parse?format=json`);
    assert.equal(request?.method, "POST");
    assert.equal(request?.body, html);
  });

  it("replaces Google's /goto result URLs with the Location resolved in the rendered page's session", async () => {
    const results = [
      { rank: 1, title: "Relative goto", url: "/goto?url=TOKEN1" },
      { rank: 2, title: "Absolute goto", url: gotoUrl("TOKEN2") },
      { rank: 3, title: "Plain", url: "https://example.com/article" },
    ];
    const session: RenderSession = {
      redirectLocation: async (url) =>
        `https://example.test/target?url=${new URL(url).searchParams.get("url")}`,
    };
    const redirectLocation = spyOn(session, "redirectLocation");
    const delay = spyOn(util, "delay").mockResolvedValue(undefined);
    spyOn(camoufox, "camoufoxRender").mockImplementation(rendersHtml(html, session));
    spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));

    const outcome = await searchOne("test query");

    assert.equal(outcome.engine, "google");
    assert.deepEqual(outcome.results, [
      { rank: 1, title: "Relative goto", url: "https://example.test/target?url=TOKEN1" },
      { rank: 2, title: "Absolute goto", url: "https://example.test/target?url=TOKEN2" },
      results[2],
    ]);
    assert.deepEqual(
      redirectLocation.mock.calls.map(([url]) => url),
      ["https://www.google.com/goto?url=TOKEN1", gotoUrl("TOKEN2")],
    );
    assert.equal(delay.mock.calls.length, 0);
  });

  it("re-requests an unresolved /goto link once after 6 seconds and drops it with the remaining /goto links when it fails again", async () => {
    const results = [
      { rank: 1, title: "Resolved", url: gotoUrl("TOKEN1") },
      { rank: 2, title: "Unresolved", url: gotoUrl("TOKEN2") },
      { rank: 3, title: "Plain", url: "https://example.com/article" },
      { rank: 4, title: "Skipped", url: gotoUrl("TOKEN3") },
    ];
    const session: RenderSession = {
      redirectLocation: async (url) =>
        url === gotoUrl("TOKEN1") ? "https://example.test/target1" : undefined,
    };
    const redirectLocation = spyOn(session, "redirectLocation");
    const delay = spyOn(util, "delay").mockResolvedValue(undefined);
    spyOn(camoufox, "camoufoxRender").mockImplementation(rendersHtml(html, session));
    spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));

    const outcome = await searchOne("test query");

    assert.equal(outcome.engine, "google");
    assert.deepEqual(outcome.results, [
      { rank: 1, title: "Resolved", url: "https://example.test/target1" },
      results[2],
    ]);
    assert.deepEqual(
      redirectLocation.mock.calls.map(([url]) => url),
      [gotoUrl("TOKEN1"), gotoUrl("TOKEN2"), gotoUrl("TOKEN2")],
    );
    assert.deepEqual(delay.mock.calls, [[GOTO_RETRY_WAIT_MS]]);
  });

  it("keeps a /goto link that resolves on its second request", async () => {
    const results = [
      { rank: 1, title: "Second request", url: gotoUrl("TOKEN1") },
      { rank: 2, title: "First request", url: gotoUrl("TOKEN2") },
    ];
    const session: RenderSession = { redirectLocation: async () => undefined };
    const redirectLocation = spyOn(session, "redirectLocation")
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("https://example.test/target1")
      .mockResolvedValueOnce("https://example.test/target2");
    const delay = spyOn(util, "delay").mockResolvedValue(undefined);
    spyOn(camoufox, "camoufoxRender").mockImplementation(rendersHtml(html, session));
    spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));

    const outcome = await searchOne("test query");

    assert.deepEqual(outcome.results, [
      { rank: 1, title: "Second request", url: "https://example.test/target1" },
      { rank: 2, title: "First request", url: "https://example.test/target2" },
    ]);
    assert.deepEqual(
      redirectLocation.mock.calls.map(([url]) => url),
      [gotoUrl("TOKEN1"), gotoUrl("TOKEN1"), gotoUrl("TOKEN2")],
    );
    assert.deepEqual(delay.mock.calls, [[GOTO_RETRY_WAIT_MS]]);
  });

  it("falls back to the next engine when every Google /goto link stays unresolved", async () => {
    const googleResults = [
      { rank: 1, title: "Unresolved", url: gotoUrl("TOKEN1") },
      { rank: 2, title: "Skipped", url: gotoUrl("TOKEN2") },
    ];
    const duckResults = [{ rank: 1, title: "Duck result", url: "https://example.com/duck" }];
    const redirectLocation = spyOn(unresolvedSession, "redirectLocation");
    const delay = spyOn(util, "delay").mockResolvedValue(undefined);
    const parseRequest = spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ results: googleResults }))
      .mockResolvedValueOnce(Response.json({ results: duckResults }));

    const outcome = await searchOne("test query");

    assert.equal(outcome.engine, "duckduckgo");
    assert.deepEqual(outcome.results, duckResults);
    assert.deepEqual(
      parseRequest.mock.calls.map(([url]) => url),
      ["google", "duckduckgo"].map((engine) => `${openserpBaseUrl()}/${engine}/parse?format=json`),
    );
    assert.deepEqual(
      redirectLocation.mock.calls.map(([url]) => url),
      [gotoUrl("TOKEN1"), gotoUrl("TOKEN1")],
    );
    assert.deepEqual(delay.mock.calls, [[GOTO_RETRY_WAIT_MS]]);
  });

  it("preserves Google's absolute URLs byte-for-byte and keeps empty and missing URLs", async () => {
    const results = [
      { url: "https://EXAMPLE.com:443/a/../b?q=%2f#fragment" },
      { url: "http://example.com" },
      { url: "mailto:reader@example.com" },
      { url: "" },
      { title: "Missing URL" },
    ];
    spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ results }));

    const outcome = await searchOne("test query");

    assert.equal(outcome.engine, "google");
    assert.deepEqual(outcome.results, results);
  });

  for (const engine of ["duckduckgo", "bing"] as const) {
    it(`preserves ${engine}'s result URLs after falling back from Google`, async () => {
      const results = [
        { url: "/relative" },
        { url: "https://EXAMPLE.com:443" },
        { url: "" },
        { title: "Missing URL" },
      ];
      const parseRequest = spyOn(globalThis, "fetch")
        .mockResolvedValue(Response.json({ results }))
        .mockResolvedValueOnce(Response.json({ results: [] }));
      if (engine === "bing") {
        parseRequest.mockResolvedValueOnce(Response.json({ results: [] }));
      }

      const outcome = await searchOne("test query");

      assert.equal(outcome.engine, engine);
      assert.deepEqual(outcome.results, results);
      assert.equal(parseRequest.mock.calls.length, engine === "duckduckgo" ? 2 : 3);
    });
  }
});

describe("search pipeline contract", () => {
  it("tries Google, DuckDuckGo, then Bing, stopping at the first nonempty response", async () => {
    const rendered = spyOn(camoufox, "camoufoxRender");
    spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ results: [] }))
      .mockResolvedValueOnce(Response.json({ results: [] }))
      .mockResolvedValueOnce(Response.json({ results: [{ title: "Bing result" }] }));
    const result = await searchOne("query");
    assert.equal(result.engine, "bing");
    assert.deepEqual(
      rendered.mock.calls.map(([url]) => new URL(url).hostname),
      ["www.google.com", "duckduckgo.com", "www.bing.com"],
    );
  });

  const invalidOpenserpResponses = [
    ["non-array results", { results: { title: "Google result" } }],
    ["null result", { results: [null] }],
    ["array result", { results: [[]] }],
    ["primitive result", { results: ["Google result"] }],
    ["string rank", { results: [{ rank: "1" }] }],
    ["numeric title", { results: [{ title: "Valid result" }, { title: 42 }] }],
    ["numeric URL", { results: [{ url: 42 }] }],
    ["numeric display URL", { results: [{ display_url: 42 }] }],
    ["numeric type", { results: [{ type: 42 }] }],
    ["null snippet", { results: [{ snippet: null }] }],
  ] as const;

  for (const [description, invalidResponse] of invalidOpenserpResponses) {
    it(`falls back after an OpenSERP response with ${description}`, async () => {
      const results = [{ title: "Duck result" }];
      const parseRequest = spyOn(globalThis, "fetch")
        .mockResolvedValueOnce(Response.json(invalidResponse))
        .mockResolvedValueOnce(Response.json({ results }));

      const outcome = await searchOne("query");

      assert.equal(outcome.engine, "duckduckgo");
      assert.deepEqual(outcome.results, results);
      assert.deepEqual(
        parseRequest.mock.calls.map(([url]) => url),
        ["google", "duckduckgo"].map(
          (engine) => `${openserpBaseUrl()}/${engine}/parse?format=json`,
        ),
      );
    });
  }

  it("retries a challenged engine before falling back to the next engine", async () => {
    const rendered = spyOn(camoufox, "camoufoxRender")
      .mockRejectedValueOnce(new Error("render: challenge detected"))
      .mockRejectedValueOnce(new Error("render: challenge detected"))
      .mockImplementation(rendersHtml(html));
    const prepare = spyOn(camoufox, "recoverCamoufoxBeforeRetry").mockResolvedValue({
      shouldRetry: true,
      consumesRecoveryBudget: false,
    });
    spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ results: [{ title: "Duck result" }] }),
    );
    const result = await searchOne("query");
    assert.equal(result.engine, "duckduckgo");
    assert.deepEqual(
      rendered.mock.calls.map(([url]) => new URL(url).hostname),
      ["www.google.com", "www.google.com", "duckduckgo.com"],
    );
    assert.equal(prepare.mock.calls.length, 1);
  });

  it("uses only the successful final attempt for tookMs and applies 15-second parse deadlines", async () => {
    let now = 0;
    spyOn(Date, "now").mockImplementation(() => now);
    spyOn(camoufox, "camoufoxRender").mockImplementation(
      async <T>(_url: string, _key: string, followUp?: RenderFollowUp<T>) => {
        now += 70;
        return followUp ? followUp(html, unresolvedSession) : (html as T);
      },
    );
    let parses = 0;
    const parseRequest = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(
        async () => {
          now += 30;
          return Response.json({ results: ++parses === 1 ? [] : [{ title: "Found" }] });
        },
        { preconnect: fetch.preconnect },
      ),
    );
    const deadline = spyOn(AbortSignal, "timeout");
    const result = await searchOne("query");
    assert.equal(result.engine, "duckduckgo");
    assert.equal(result.tookMs, 100);
    assert.deepEqual(deadline.mock.calls, [[15000], [15000], [15000], [15000]]);
    const requestSignals = parseRequest.mock.calls.map(([, options]) => options?.signal);
    assert.equal(new Set(requestSignals).size, 2);
    for (const [index, signal] of requestSignals.entries()) {
      assert.ok(signal instanceof AbortSignal);
      assert.strictEqual(signal, deadline.mock.results[index * 2 + 1]!.value);
    }
  });
});
