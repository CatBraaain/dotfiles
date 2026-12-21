import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { PLATFORM_AUTH_EXPRESSION, waitForPlatformCredentials } from "./openai-browser";

const home = "https://platform.openai.com/home";
const credentials = {
  accessToken: "header.payload.signature",
  refreshToken: "refresh-private",
  deviceId: "did-private",
};
const remote = (object: object) => ({ result: { result: object } });
const evaluated = (value: object) => remote({ type: "object", value });
const standardRemote = (object: object) => ({ result: object });
const nullReply = { type: "object", subtype: "null", value: null };

describe("OpenAI login browser", () => {
  it("navigates the blank tab to the platform and resolves once the profile holds a sign-in", async () => {
    const browser = openTab();
    await browser.navigated;
    assert.equal(browser.navigationUrl, home);
    assert.match(browser.transcript(), /Sign in to OpenAI Platform/);
    await browser.evaluated(1);
    browser.reply(remote(nullReply));
    browser.reply(evaluated(credentials));
    assert.deepEqual(await browser.result, credentials);
    assert.doesNotMatch(browser.transcript(), /refresh-private|did-private/);
    assert.equal(browser.counts.attaches, 3);
    assert.equal(browser.counts.detaches, 3);
  });

  it("reads a standard single-result evaluation reply as well", async () => {
    const browser = openTab();
    await browser.navigated;
    browser.reply(standardRemote({ type: "object", value: credentials }));
    assert.deepEqual(await browser.result, credentials);
  });

  it("does not evaluate before the tab reaches the platform origin", async () => {
    const browser = openTab({ afterNavigate: () => "https://auth.openai.com/log-in" });
    await browser.navigated;
    await Bun.sleep(10);
    assert.equal(browser.counts.evaluates, 0);
    browser.setPageUrl("https://platform.openai.com/settings/organization/billing/credit-grants");
    browser.reply(evaluated(credentials));
    assert.deepEqual(await browser.result, credentials);
    assert.equal(browser.counts.navigations, 1);
  });

  it("navigates again while the tab stays blank", async () => {
    const browser = openTab({ afterNavigate: (count) => (count < 2 ? "about:blank" : home) });
    await browser.navigated;
    await browser.evaluated(1);
    assert.equal(browser.counts.navigations, 2);
    browser.reply(evaluated(credentials));
    assert.deepEqual(await browser.result, credentials);
  });

  it("keeps polling through evaluation errors while the user is still on the sign-in page", async () => {
    const browser = openTab();
    await browser.evaluated(1);
    browser.reply({ error: { code: -32000, message: "Execution context was destroyed." } });
    browser.reply(remote({ type: "object", subtype: "error", description: "TypeError: ..." }));
    browser.reply(remote({ type: "undefined" }));
    browser.reply(evaluated(credentials));
    assert.deepEqual(await browser.result, credentials);
    assert.equal(browser.counts.evaluates, 4);
  });

  for (const interrupt of ["detach", "inspectorDetached"] as const) {
    it(`reattaches on the next poll when a session ends mid-command (${interrupt})`, async () => {
      const browser = openTab();
      await browser.evaluated(1);
      const first = browser.evaluateCalls[0]!;
      browser[interrupt]();
      await browser.evaluated(2);
      assert.notEqual(browser.evaluateCalls[1]!.sessionId, first.sessionId);
      browser.reply(evaluated(credentials));
      assert.deepEqual(await browser.result, credentials);
      assert.equal(browser.counts.attaches, browser.counts.detaches);
    });
  }

  it("gives up on a command that gets no reply after the command timeout and continues", async () => {
    const browser = openTab({ commandTimeoutMs: 20 });
    await browser.evaluated(1);
    const startedAt = Date.now();
    await browser.evaluated(2);
    assert.ok(Date.now() - startedAt >= 15);
    browser.reply(evaluated(credentials));
    assert.deepEqual(await browser.result, credentials);
    assert.equal(browser.counts.attaches, browser.counts.detaches);
  });

  it("ignores replies addressed to another session", async () => {
    const browser = openTab({ commandTimeoutMs: 20 });
    await browser.evaluated(1);
    browser.replyTo("session-other", browser.evaluateCalls[0]!.id, evaluated(credentials));
    await browser.evaluated(2);
    browser.reply(evaluated(credentials));
    assert.deepEqual(await browser.result, credentials);
  });

  it("rejects malformed sign-in data from the page without echoing it", async () => {
    for (const value of [
      { ...credentials, accessToken: "" },
      { ...credentials, refreshToken: "" },
      { ...credentials, refreshToken: 100 },
      { ...credentials, accessToken: "token\r\nFake: abc" },
      { ...credentials, accessToken: "x".repeat(8_193) },
      { ...credentials, deviceId: "did\n" },
      { ...credentials, deviceId: "é" },
      "sess-private",
      [],
    ]) {
      const browser = openTab();
      await browser.evaluated(1);
      browser.reply(remote({ type: "object", value }));
      await assert.rejects(browser.result, { message: "Invalid OpenAI Platform sign-in." });
      assert.doesNotMatch(browser.transcript(), /refresh-private|did-private|Fake: abc|x{20}/);
    }
  });

  it("rejects when the browser or the debugging pipe goes away before sign-in", async () => {
    const closed = openTab();
    await closed.navigated;
    closed.messages.end();
    await assert.rejects(closed.result, /disconnected/);

    const broken = openTab();
    await broken.navigated;
    broken.commands.destroy(new Error("pipe closed"));
    await assert.rejects(broken.result, /disconnected/);

    const unreadable = openTab();
    await unreadable.navigated;
    unreadable.messages.write("not-json\0");
    await assert.rejects(unreadable.result, /Could not read the OpenAI sign-in/);
  });

  it("rejects on cancellation and when the sign-in does not complete in time", async () => {
    const cancelled = openTab();
    await cancelled.navigated;
    cancelled.controller.abort();
    await assert.rejects(cancelled.result, /cancelled/);

    const controller = new AbortController();
    controller.abort();
    const late = openTab({ signal: controller.signal });
    await assert.rejects(late.result, /cancelled/);

    const slow = openTab({ timeoutMs: 20 });
    await assert.rejects(slow.result, /timed out/);

    const tabless = openTab({ pageUrl: null, timeoutMs: 20 });
    await assert.rejects(tabless.result, /timed out/);
    assert.equal(tabless.counts.attaches, 0);
  });

  it("reads only the dedicated profile's platform sign-in and device cookie", () => {
    const read = pageScript();
    const origin = "https://platform.openai.com";
    assert.equal(
      read({
        origin: "https://auth.openai.com",
        storage: { "oai-auth:onboard": JSON.stringify(credentials) },
      }),
      null,
    );
    assert.equal(read({ origin, storage: {} }), null);
    assert.equal(read({ origin, storage: { "oai-auth:onboard": "not-json" } }), null);
    assert.equal(
      read({ origin, storage: { "oai-auth:onboard": JSON.stringify({ accessToken: "a" }) } }),
      null,
    );
    assert.equal(
      read({ origin, storage: { "oai-auth:onboard": JSON.stringify({ refreshToken: "r" }) } }),
      null,
    );
    assert.equal(read({ origin, storage: { other: JSON.stringify(credentials) } }), null);
    assert.deepEqual(
      read({
        origin,
        storage: { "oai-auth:onboard": JSON.stringify(credentials) },
        cookie: "session=abc; oai-did=did%2Dprivate; other=1",
      }),
      credentials,
    );
    assert.deepEqual(
      read({ origin, storage: { "oai-auth:onboard": JSON.stringify(credentials) } }),
      {
        ...credentials,
        deviceId: "",
      },
    );
  });
});

function pageScript() {
  const evaluate = new Function(
    "location",
    "localStorage",
    "document",
    `return ${PLATFORM_AUTH_EXPRESSION};`,
  ) as (location: unknown, localStorage: unknown, document: unknown) => unknown;
  return ({
    origin,
    storage,
    cookie = "",
  }: {
    origin: string;
    storage: Record<string, string>;
    cookie?: string;
  }) => evaluate({ origin }, { getItem: (key: string) => storage[key] ?? null }, { cookie });
}

interface TabSetup {
  pageUrl?: string | null;
  afterNavigate?: (count: number, url: string) => string;
  commandTimeoutMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

function openTab(setup: TabSetup = {}) {
  const commands = new PassThrough();
  const messages = new PassThrough();
  const output = new PassThrough();
  const controller = new AbortController();
  let transcript = "";
  output.on("data", (chunk) => {
    transcript += chunk;
  });
  let pageUrl = setup.pageUrl === undefined ? "about:blank" : setup.pageUrl;
  let navigationUrl: string | undefined;
  let sessions = 0;
  let latestSession: string | undefined;
  let pendingEvaluate: { sessionId: string; id: number } | undefined;
  const queuedReplies: object[] = [];
  const evaluateCalls: { sessionId: string; id: number }[] = [];
  const counts = { navigations: 0, attaches: 0, detaches: 0, evaluates: 0 };
  const navigated = Promise.withResolvers<void>();
  function receive(message: object) {
    const frame = JSON.stringify(message) + "\0";
    messages.write(frame.slice(0, 4));
    messages.write(frame.slice(4));
  }
  function replyTo(sessionId: string, id: number, reply: object) {
    receive({
      method: "Target.receivedMessageFromTarget",
      params: { sessionId, message: JSON.stringify({ id, ...reply }) },
    });
  }
  commands.on("data", (chunk) => {
    const { id, method, params } = JSON.parse(chunk.toString().slice(0, -1));
    if (method === "Target.getTargets") {
      const targetInfos = pageUrl === null ? [] : [{ type: "page", url: pageUrl, targetId: "tab" }];
      receive({ id, result: { targetInfos } });
    } else if (method === "Target.attachToTarget") {
      counts.attaches++;
      latestSession = `session-${++sessions}`;
      receive({ id, result: { sessionId: latestSession } });
    } else if (method === "Target.detachFromTarget") {
      counts.detaches++;
      receive({ id, result: {} });
    } else if (method === "Target.sendMessageToTarget") {
      const inner = JSON.parse(params.message);
      receive({ id, result: {} });
      if (inner.method === "Page.navigate") {
        counts.navigations++;
        navigationUrl = inner.params.url;
        pageUrl = setup.afterNavigate?.(counts.navigations, inner.params.url) ?? inner.params.url;
        navigated.resolve();
        replyTo(params.sessionId, inner.id, { result: { frameId: "frame" } });
      } else {
        assert.equal(inner.method, "Runtime.evaluate");
        assert.equal(params.sessionId, latestSession);
        counts.evaluates++;
        evaluateCalls.push({ sessionId: params.sessionId, id: inner.id });
        const queued = queuedReplies.shift();
        if (queued) replyTo(params.sessionId, inner.id, queued);
        else pendingEvaluate = { sessionId: params.sessionId, id: inner.id };
      }
    } else throw new Error(`Unexpected browser command: ${method}`);
  });
  const result = waitForPlatformCredentials(commands, messages, {
    output,
    pollIntervalMs: 1,
    commandTimeoutMs: 20,
    ...setup,
    signal: setup.signal ?? controller.signal,
  });
  return {
    result,
    controller,
    commands,
    messages,
    counts,
    evaluateCalls,
    navigated: navigated.promise,
    get navigationUrl() {
      return navigationUrl;
    },
    transcript: () => transcript,
    setPageUrl(url: string) {
      pageUrl = url;
    },
    async evaluated(count: number) {
      while (counts.evaluates < count) await Bun.sleep(1);
    },
    reply(reply: object) {
      if (pendingEvaluate) {
        replyTo(pendingEvaluate.sessionId, pendingEvaluate.id, reply);
        pendingEvaluate = undefined;
      } else queuedReplies.push(reply);
    },
    replyTo,
    detach() {
      receive({ method: "Target.detachedFromTarget", params: { sessionId: latestSession } });
    },
    inspectorDetached() {
      receive({
        method: "Target.receivedMessageFromTarget",
        params: {
          sessionId: latestSession,
          message: JSON.stringify({ method: "Inspector.detached", params: {} }),
        },
      });
    },
  };
}
