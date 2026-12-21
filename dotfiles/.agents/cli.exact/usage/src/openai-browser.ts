import { spawn } from "node:child_process";
import { existsSync, globSync, lstatSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import { MAX_SUCCESS_BODY_BYTES } from "./http";
import { remainingTimeout } from "./util";

const GRANTS_PAGE = "https://platform.openai.com/settings/organization/billing/credit-grants";
const GRANTS_API = "https://api.openai.com/v1/dashboard/billing/credit_grants";
const SHUTDOWN_TIMEOUT_MS = 2_000;
const ORGANIZATION_ID = /^org-[A-Za-z0-9_-]{1,128}$/;
const USER_ID = /^user-[A-Za-z0-9_-]{1,128}$/;

type Options = { mode: "login" } | { mode: "query"; organization: string; timeoutMs: number };
type JsonObject = Record<string, unknown>;
type CreditGrants = { organization: string; body: JsonObject };

export async function readCreditGrants(
  profileDir: string,
  options: Options,
): Promise<CreditGrants> {
  const startedAt = Date.now();
  if (options.mode === "query" && (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0)) {
    throw new Error("Credit grants deadline expired.");
  }
  const browser = spawn(
    browserExecutable(),
    [
      `--user-data-dir=${resolve(profileDir)}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-sync",
      "--remote-debugging-pipe",
      // --remote-debugging-pipe sets navigator.webdriver, which Google sign-in rejects as automation (https://support.google.com/accounts/answer/7675428)
      "--disable-blink-features=AutomationControlled",
      ...(options.mode === "query" ? ["--headless"] : []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], windowsHide: true },
  );

  const [, , , commands, messages] = browser.stdio;
  const closed = new Promise<void>((done) => browser.once("close", () => done()));
  browser.on("error", () => messages?.destroy());
  if (!(commands instanceof Writable) || !(messages instanceof Readable)) {
    browser.kill();
    throw new Error("Browser debugging pipes are unavailable.");
  }
  try {
    return await observeCreditGrants(commands, messages, options, startedAt);
  } finally {
    const graceMs =
      options.mode === "login"
        ? SHUTDOWN_TIMEOUT_MS
        : Math.min(SHUTDOWN_TIMEOUT_MS, remainingTimeout(options.timeoutMs, startedAt));
    const forceClose = setTimeout(() => browser.kill("SIGKILL"), graceMs);
    if (commands.writable) commands.end('{"id":0,"method":"Browser.close"}\0');
    await closed;
    clearTimeout(forceClose);
  }
}

function browserExecutable(): string {
  if (process.platform === "win32") {
    const roots = [
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
      process.env.LOCALAPPDATA,
    ];
    for (const relative of [
      "Google/Chrome/Application/chrome.exe",
      "Microsoft/Edge/Application/msedge.exe",
      "Chromium/Application/chrome.exe",
    ]) {
      for (const root of roots) {
        if (root && existsSync(join(root, relative))) return join(root, relative);
      }
    }
  } else {
    const chrome = Bun.which("google-chrome") ?? Bun.which("google-chrome-stable");
    if (chrome) return chrome;
    if (process.platform === "linux") {
      const cached = chromeForTesting();
      if (cached) return cached;
    }
  }
  const names =
    process.platform === "win32"
      ? ["chrome.exe", "msedge.exe", "chromium.exe"]
      : ["chromium", "chromium-browser", "microsoft-edge", "microsoft-edge-stable"];
  for (const name of names) {
    const path = Bun.which(name);
    if (path) return path;
  }
  throw new Error("Chrome, Chromium or Edge is required for Credit grants.");
}

function chromeForTesting(): string | undefined {
  const account = userInfo();
  const cache = join(account.homedir, ".cache", "ms-playwright");
  const builds = globSync("chromium-*/chrome-linux64/chrome", { cwd: cache })
    .filter((path) => /^chromium-\d+\//.test(path))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const build of builds) {
    const path = join(cache, build);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file?.isFile() && file.uid === account.uid && Bun.which(path)) return path;
  }
}

export async function observeCreditGrants(
  commands: Writable,
  messages: Readable,
  options: Options,
  startedAt: number,
  terminal: { input: Readable; output: Writable } = {
    input: process.stdin,
    output: process.stderr,
  },
): Promise<CreditGrants> {
  const result = Promise.withResolvers<CreditGrants>();
  let request: { id: string; organization?: string; success: boolean } | undefined;
  let candidate: CreditGrants | undefined;
  const send = connectBrowser(commands, messages, onNetworkEvent, result.reject);

  function onNetworkEvent(method: string, params: JsonObject) {
    const { requestId, response } = params;
    if (typeof requestId !== "string") return;
    if (method === "Network.requestWillBeSent") {
      if (requestId === request?.id) request = undefined;
      if (
        !isObject(params.request) ||
        params.request.url !== GRANTS_API ||
        params.request.method !== "GET"
      )
        return;
      request = undefined;
      candidate = undefined;
      if (params.redirectResponse || typeof params.documentURL !== "string") return;
      const page = new URL(params.documentURL);
      if (page.origin + page.pathname !== GRANTS_PAGE) return;
      const organization = subjectHeader(params.request.headers, ORGANIZATION_ID) ?? undefined;
      if (options.mode === "query" && options.organization !== organization) return;
      request = { id: requestId, organization, success: false };
      return;
    }
    if (!request || request.id !== requestId) return;
    if (method === "Network.responseReceived" && isObject(response)) {
      request.success =
        response.url === GRANTS_API &&
        typeof response.status === "number" &&
        response.status >= 200 &&
        response.status < 300 &&
        !response.fromDiskCache &&
        !response.fromServiceWorker &&
        !response.fromPrefetchCache;
      if (request.success && isConflictingOrganization(response.headers, request.organization)) {
        request = undefined;
        return result.reject(new Error("Conflicting Credit grants organization."));
      }
    }
    if (method === "Network.loadingFailed" || method === "Network.requestServedFromCache")
      request = undefined;
    if (method !== "Network.loadingFinished" || !request?.success) return;
    const current = request;
    const organization = current.organization;
    if (!organization)
      return result.reject(new Error("Could not identify the Credit grants organization."));
    send("Network.getResponseBody", { requestId }, (reply) => {
      if (current !== request) return;
      const body = parseGrantsBody(reply);
      const bodyOrganization = isObject(body.organization)
        ? body.organization.id
        : body.organization;
      if (
        (Object.hasOwn(body, "organization_id") && body.organization_id !== organization) ||
        (Object.hasOwn(body, "organization") && bodyOrganization !== organization)
      ) {
        return result.reject(new Error("Conflicting Credit grants organization."));
      }
      candidate = { organization, body };
      if (options.mode === "query") return result.resolve(candidate);
      terminal.output.write(
        `\nUse organization ${organization} for the current Codex account? [y/N] `,
      );
    });
  }

  const timeout =
    options.mode === "query"
      ? setTimeout(
          result.reject,
          remainingTimeout(options.timeoutMs, startedAt),
          new Error("Credit grants deadline expired."),
        )
      : undefined;
  const prompt = options.mode === "login" ? createInterface(terminal) : undefined;
  try {
    if (prompt) {
      terminal.output.write(
        `Sign in to OpenAI Platform for the current Codex account. Select the receiving organization and open ${GRANTS_PAGE} in this tab. Wait for the confirmation prompt.\n`,
      );
      prompt.on("line", (line) => {
        if (candidate && /^y(es)?$/i.test(line.trim())) result.resolve(candidate);
        else result.reject(new Error("Credit grants organization not confirmed."));
      });
      prompt.on("SIGINT", () => prompt.close());
      prompt.on("close", () => result.reject(new Error("Credit grants login cancelled.")));
    }
    return await result.promise;
  } finally {
    clearTimeout(timeout);
    prompt?.close();
    messages.pause();
  }
}

function connectBrowser(
  commands: Writable,
  messages: Readable,
  onNetworkEvent: (method: string, params: JsonObject) => void,
  reject: (error: Error) => void,
) {
  const replies = new Map<number, (reply: JsonObject) => void>();
  let commandId = 0;
  let sessionId: string | undefined;

  function send(method: string, params: JsonObject, onReply?: (reply: JsonObject) => void) {
    const id = ++commandId;
    if (onReply) replies.set(id, onReply);
    commands.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  }

  function attach({ targetInfos }: JsonObject) {
    const page =
      Array.isArray(targetInfos) &&
      targetInfos.find((target) => target.type === "page" && target.url === "about:blank");
    if (typeof page?.targetId !== "string") throw new Error("Missing browser tab.");
    send("Target.attachToTarget", { targetId: page.targetId, flatten: true }, (reply) => {
      if (typeof reply.sessionId !== "string") throw new Error("Missing browser session.");
      sessionId = reply.sessionId;
      send("Network.enable", { maxResourceBufferSize: MAX_SUCCESS_BODY_BYTES, maxPostDataSize: 1 });
      send("Network.setCacheDisabled", { cacheDisabled: true });
      send("Page.navigate", { url: GRANTS_PAGE });
    });
  }

  function onMessage(message: JsonObject) {
    if (message.error) throw new Error("Browser command failed.");
    if (
      sessionId &&
      message.method === "Target.detachedFromTarget" &&
      isObject(message.params) &&
      message.params.sessionId === sessionId
    ) {
      return disconnected();
    }
    if (typeof message.id === "number" && isObject(message.result)) {
      replies.get(message.id)?.(message.result);
      replies.delete(message.id);
      return;
    }
    if (
      sessionId &&
      message.sessionId === sessionId &&
      typeof message.method === "string" &&
      isObject(message.params)
    ) {
      if (message.method === "Inspector.detached") throw new Error("Browser tab closed.");
      onNetworkEvent(message.method, message.params);
    }
  }

  function disconnected() {
    reject(new Error("Credit grants browser disconnected."));
  }
  commands.on("error", disconnected);
  messages.on("error", disconnected).on("close", disconnected).on("end", disconnected);
  let buffer = "";
  messages.setEncoding("utf8").on("data", (chunk: string) => {
    const frames = (buffer + chunk).split("\0");
    buffer = frames.pop() ?? "";
    try {
      for (const frame of frames) onMessage(JSON.parse(frame));
    } catch {
      reject(new Error("Could not read the Credit grants response from the browser."));
    }
  });
  send("Target.getTargets", {}, attach);
  return send;
}

function subjectHeader(headers: unknown, pattern: RegExp): string | null | undefined {
  if (headers === undefined) return undefined;
  if (!isObject(headers)) return null;
  const keys = Object.keys(headers).filter((name) => name.toLowerCase() === "openai-organization");
  if (keys.length === 0) return undefined;
  if (keys.length !== 1) return null;
  const subject = headers[keys[0]!];
  return typeof subject === "string" && pattern.test(subject) ? subject : null;
}

function isConflictingOrganization(headers: unknown, organization: string | undefined): boolean {
  if (typeof subjectHeader(headers, USER_ID) === "string") return false;
  const responseOrganization = subjectHeader(headers, ORGANIZATION_ID);
  return responseOrganization !== undefined && responseOrganization !== organization;
}

function parseGrantsBody(reply: JsonObject): JsonObject {
  if (typeof reply.body !== "string") throw new Error("Missing Credit grants body.");
  const bytes = Buffer.from(reply.body, reply.base64Encoded ? "base64" : "utf8");
  if (bytes.length > MAX_SUCCESS_BODY_BYTES) throw new Error("Credit grants response too large.");
  const body: unknown = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes));
  if (!isObject(body)) throw new Error("Invalid Credit grants response.");
  return body;
}

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
