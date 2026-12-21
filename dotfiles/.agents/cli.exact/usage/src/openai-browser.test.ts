import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { observeCreditGrants, readCreditGrants } from "./openai-browser";

const page = "https://platform.openai.com/settings/organization/billing/credit-grants";
const api = "https://api.openai.com/v1/dashboard/billing/credit_grants";
const query = { mode: "query", organization: "org-chosen", timeoutMs: 1_000 } as const;
const body = { grants: { data: [{ id: "grant-1" }] } };

describe("Credit grants browser", () => {
  it("binds login only after the user confirms the latest organization", async () => {
    const browser = await openTab({ mode: "login" });
    browser.exchange("first", { organization: "org-first" });
    browser.reply({ body: JSON.stringify({ old: true }) });
    assert.match(browser.prompt(), /org-first/);
    browser.exchange("second");
    browser.reply({ body: JSON.stringify(body) });
    assert.match(browser.prompt(), /org-chosen/);
    browser.input.write("y\n");
    assert.deepEqual(await browser.result, { organization: "org-chosen", body });
  });

  it("does not bind login if the user declines or ends input", async () => {
    for (const answer of ["n\n", "\n", ""]) {
      const browser = await openTab({ mode: "login" });
      browser.exchange("first");
      browser.reply({ body: JSON.stringify(body) });
      browser.input.end(answer);
      await assert.rejects(browser.result, /not confirmed|cancelled/);
    }
  });

  it("does not confirm an earlier organization while the next response is pending", async () => {
    const browser = await openTab({ mode: "login" });
    browser.exchange("first");
    browser.reply({ body: JSON.stringify(body) });
    browser.exchange("other", { organization: "org-other" });
    browser.input.write("yes\n");
    await assert.rejects(browser.result, /not confirmed/);
  });

  it("fails login without displaying an invalid organization", async () => {
    const browser = await openTab({ mode: "login" });
    browser.exchange("invalid", { organization: "org-bad\u001b[2J" });
    await assert.rejects(browser.result, /Could not identify/);
    assert.doesNotMatch(browser.prompt(), /org-bad/);
    assert.deepEqual(browser.bodyReads, []);
  });

  it("rejects malformed, repeated and conflicting response organization headers before reading the body", async () => {
    for (const headers of [
      null,
      { "OpenAI-Organization": null },
      { "OpenAI-Organization": "" },
      { "OpenAI-Organization": "org-other" },
      { "OpenAI-Organization": "org-chosen\norg-other" },
      { "OpenAI-Organization": "user-acting\norg-other" },
      { "OpenAI-Organization": "org-chosen", "openai-organization": "org-other" },
      { "OpenAI-Organization": "org-chosen", "openai-organization": "org-chosen" },
    ]) {
      const browser = await openTab(query);
      browser.exchange("conflict", { headers });
      assert.deepEqual(browser.bodyReads, [], JSON.stringify(headers));
      await assert.rejects(browser.result, /Conflicting/);
    }
  });

  it("accepts absent or matching response headers when all explicit body IDs match", async () => {
    for (const headers of [{}, { "OpenAI-Organization": query.organization }]) {
      const browser = await openTab(query);
      browser.exchange("match", { headers });
      const response = {
        ...body,
        organization_id: query.organization,
        organization: { id: query.organization },
      };
      browser.reply({ body: JSON.stringify(response) });
      assert.deepEqual(await browser.result, { organization: query.organization, body: response });
    }
  });

  it("accepts a response header that names the acting user instead of the organization", async () => {
    const browser = await openTab(query);
    browser.exchange("match", { headers: { "OpenAI-Organization": "user-acting" } });
    browser.reply({ body: JSON.stringify(body) });
    assert.deepEqual(await browser.result, { organization: query.organization, body });
  });

  it("refuses conflicting or unidentifiable organization fields in the body", async () => {
    for (const conflict of [
      { organization_id: "org-other" },
      { organization: { id: "org-other" } },
      { organization_id: "org-chosen", organization: "org-other" },
      { organization_id: null },
      { organization: null },
      { organization: {} },
      { organization: { id: null } },
      { organization_id: "org-chosen", organization: { name: "unknown" } },
    ]) {
      const browser = await openTab(query);
      browser.exchange("match");
      browser.reply({ body: JSON.stringify({ ...body, ...conflict }) });
      await assert.rejects(browser.result, /Conflicting/);
    }
  });

  it("only reads the chosen organization's completed GET from the Credit grants page", async () => {
    const browser = await openTab(query);
    for (const invalid of [
      { organization: "org-other" },
      { organization: "" },
      { documentURL: page + "-other" },
      { documentURL: "https://example.invalid/" },
      { sessionId: "other" },
      { url: api + "/other" },
      { method: "OPTIONS" },
      { method: "POST" },
      { status: 403 },
      { responseUrl: api + "/other" },
      { fromDiskCache: true },
      { fromPrefetchCache: true },
      { fromServiceWorker: true },
      { redirectResponse: {} },
      { failed: true },
    ]) {
      browser.exchange("ignored", invalid);
      assert.deepEqual(browser.bodyReads, [], JSON.stringify(invalid));
    }
    browser.exchange("match", { documentURL: page + "?tab=billing" });
    assert.deepEqual(browser.bodyReads, ["match"]);
    browser.reply({
      body: Buffer.from(JSON.stringify(body)).toString("base64"),
      base64Encoded: true,
    });
    assert.deepEqual(await browser.result, { organization: query.organization, body });
    assert.equal(browser.prompt(), "");
  });

  it("ignores stale body replies after an organization switch", async () => {
    const browser = await openTab(query);
    browser.exchange("match");
    browser.exchange("other", { organization: "org-other" });
    browser.reply({ body: JSON.stringify(body) });
    browser.messages.end();
    await assert.rejects(browser.result, /disconnected/);
  });

  it("rejects malformed, non-object and oversized JSON without quoting the body", async () => {
    for (const raw of [
      "private-response",
      "[]",
      "null",
      JSON.stringify({ text: "x".repeat(65536) }),
    ]) {
      const browser = await openTab(query);
      browser.exchange("match");
      browser.reply({ body: raw });
      await assert.rejects(browser.result, {
        message: "Could not read the Credit grants response from the browser.",
      });
    }
  });

  it("bounds the query wait even if the browser stays silent", async () => {
    const result = observeCreditGrants(
      new PassThrough(),
      new PassThrough(),
      { ...query, timeoutMs: 5 },
      Date.now(),
    );
    await assert.rejects(result, /deadline expired/);
  });

  it("does not launch a browser when no query time remains", async () => {
    await assert.rejects(
      readCreditGrants("unused", { ...query, timeoutMs: 0 }),
      /deadline expired/,
    );
  });
});

async function openTab(options: Parameters<typeof observeCreditGrants>[2]) {
  const commands = new PassThrough();
  const messages = new PassThrough();
  const input = new PassThrough();
  const output = new PassThrough();
  let transcript = "";
  output.on("data", (chunk) => {
    transcript += chunk;
  });
  const ready = Promise.withResolvers<void>();
  const bodyReads: string[] = [];
  let bodyCommandId: number | undefined;
  function receive(message: object) {
    const frame = JSON.stringify(message) + "\0";
    messages.write(frame.slice(0, 4));
    messages.write(frame.slice(4));
  }
  commands.on("data", (chunk) => {
    const { id, method, params } = JSON.parse(chunk.toString().slice(0, -1));
    if (method === "Target.getTargets") {
      receive({
        id,
        result: { targetInfos: [{ type: "page", url: "about:blank", targetId: "tab" }] },
      });
    } else if (method === "Target.attachToTarget") {
      receive({ id, result: { sessionId: "session" } });
    } else if (method === "Page.navigate") {
      assert.equal(params.url, page);
      ready.resolve();
    } else if (method === "Network.getResponseBody") {
      bodyCommandId = id;
      bodyReads.push(params.requestId);
    }
  });
  const result = observeCreditGrants(commands, messages, options, Date.now(), { input, output });
  await ready.promise;
  return {
    input,
    messages,
    result,
    bodyReads,
    prompt() {
      return transcript;
    },
    reply(response: object) {
      receive({ id: bodyCommandId, sessionId: "session", result: response });
    },
    exchange(requestId: string, overrides: Record<string, unknown> = {}) {
      const {
        sessionId = "session",
        documentURL = page,
        organization = "org-chosen",
        url = api,
        method = "GET",
        status = 200,
        responseUrl = api,
        headers,
        redirectResponse,
        fromPrefetchCache,
        fromDiskCache,
        fromServiceWorker,
        failed,
      } = overrides;
      receive({
        method: "Network.requestWillBeSent",
        sessionId,
        params: {
          requestId,
          documentURL,
          redirectResponse,
          request: { url, method, headers: { "openai-Organization": organization } },
        },
      });
      receive({
        method: "Network.responseReceived",
        sessionId,
        params: {
          requestId,
          response: {
            url: responseUrl,
            status,
            headers,
            fromDiskCache,
            fromServiceWorker,
            fromPrefetchCache,
          },
        },
      });
      receive({
        method: failed ? "Network.loadingFailed" : "Network.loadingFinished",
        sessionId,
        params: { requestId },
      });
    },
  };
}
