import { spawn } from "node:child_process";
import { existsSync, globSync, lstatSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Readable, Writable } from "node:stream";
import { isPlatformCredentials, type PlatformCredentials } from "./openai-session";

const PLATFORM_HOME = "https://platform.openai.com/home";
const PLATFORM_ORIGIN = "https://platform.openai.com/";
const SHUTDOWN_GRACE_MS = 2_000;
const POLL_INTERVAL_MS = 1_000;
const COMMAND_TIMEOUT_MS = 5_000;
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

export const PLATFORM_AUTH_EXPRESSION = `(() => {
  if (location.origin !== "https://platform.openai.com") return null;
  let auth;
  try {
    auth = JSON.parse(localStorage.getItem("oai-auth:onboard") || "null");
  } catch {
    return null;
  }
  const accessToken = typeof auth?.accessToken === "string" ? auth.accessToken : "";
  const refreshToken = typeof auth?.refreshToken === "string" ? auth.refreshToken : "";
  if (!accessToken || !refreshToken) return null;
  const did = /(?:^|;\\s*)oai-did=([^;\\s]+)/.exec(document.cookie || "");
  return { accessToken, refreshToken, deviceId: did?.[1] ? decodeURIComponent(did[1]) : "" };
})()`;

type JsonObject = Record<string, unknown>;
type Pending = {
  done: (reply: JsonObject | undefined) => void;
  timer: ReturnType<typeof setTimeout>;
};
type PageTarget = { targetId: string; url: unknown };

interface BrowserConnection {
  pages(): Promise<PageTarget[]>;
  inPage(targetId: string, method: string, params: JsonObject): Promise<JsonObject | undefined>;
}

export interface BrowserLoginOptions {
  output?: Writable;
  signal?: AbortSignal;
  timeoutMs?: number;
  pollIntervalMs?: number;
  commandTimeoutMs?: number;
}

export async function readPlatformCredentials(
  profileDir: string,
  options: BrowserLoginOptions = {},
): Promise<PlatformCredentials> {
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
  const controller = new AbortController();
  const cancel = () => controller.abort();
  const signals = [controller.signal, ...(options.signal ? [options.signal] : [])];
  process.once("SIGINT", cancel);
  try {
    return await waitForPlatformCredentials(commands, messages, {
      ...options,
      signal: AbortSignal.any(signals),
    });
  } finally {
    process.off("SIGINT", cancel);
    const forceClose = setTimeout(() => browser.kill("SIGKILL"), SHUTDOWN_GRACE_MS);
    if (commands.writable) commands.end('{"id":0,"method":"Browser.close"}\0');
    await closed;
    clearTimeout(forceClose);
  }
}

export function waitForPlatformCredentials(
  commands: Writable,
  messages: Readable,
  options: BrowserLoginOptions = {},
): Promise<PlatformCredentials> {
  (options.output ?? process.stderr).write(
    "Sign in to OpenAI Platform in the opened browser window with the account Codex uses. Press Ctrl+C to cancel.\n",
  );
  const result = Promise.withResolvers<PlatformCredentials>();
  const connection = connectBrowser(
    commands,
    messages,
    result.reject,
    options.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
  );
  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  const timeout = setTimeout(
    () => result.reject(new Error("OpenAI Platform sign-in timed out.")),
    timeoutMs,
  );
  const abort = () => result.reject(new Error("OpenAI login cancelled."));
  const signal = options.signal;
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  let active = true;
  void (async () => {
    while (active) {
      const value = await poll(connection);
      if (value !== undefined) {
        if (!isPlatformCredentials(value)) throw new Error("Invalid OpenAI Platform sign-in.");
        return value;
      }
      await Bun.sleep(options.pollIntervalMs ?? POLL_INTERVAL_MS);
    }
    throw new Error("OpenAI login cancelled.");
  })().then(result.resolve, result.reject);
  return result.promise.finally(() => {
    active = false;
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
    messages.pause();
  });
}

async function poll(connection: BrowserConnection): Promise<unknown> {
  const pages = await connection.pages();
  const platform = pages.find((page) => String(page.url).startsWith(PLATFORM_ORIGIN));
  if (platform) {
    const reply = await connection.inPage(platform.targetId, "Runtime.evaluate", {
      expression: PLATFORM_AUTH_EXPRESSION,
      returnByValue: true,
    });
    return remoteObject(reply)?.value ?? undefined;
  }
  const blank = pages.find((page) => page.url === "about:blank");
  if (blank) await connection.inPage(blank.targetId, "Page.navigate", { url: PLATFORM_HOME });
  return undefined;
}

function remoteObject(reply: JsonObject | undefined): JsonObject | undefined {
  if (!reply || reply.error !== undefined || !isObject(reply.result)) return undefined;
  const outer = reply.result;
  return isObject(outer.result) && !("type" in outer) ? outer.result : outer;
}

function connectBrowser(
  commands: Writable,
  messages: Readable,
  reject: (error: Error) => void,
  commandTimeoutMs: number,
): BrowserConnection {
  const replies = new Map<number, Pending>();
  const pageReplies = new Map<string, Pending>();
  let commandId = 0;

  function command(method: string, params: JsonObject): Promise<JsonObject | undefined> {
    return new Promise((done) => {
      const id = ++commandId;
      replies.set(id, {
        done,
        timer: setTimeout(() => settle(replies, id, undefined), commandTimeoutMs),
      });
      commands.write(JSON.stringify({ id, method, params }) + "\0");
    });
  }

  function sendToPage(
    sessionId: string,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject | undefined> {
    return new Promise((done) => {
      const id = ++commandId;
      const key = `${sessionId}:${id}`;
      pageReplies.set(key, {
        done,
        timer: setTimeout(() => settle(pageReplies, key, undefined), commandTimeoutMs),
      });
      void command("Target.sendMessageToTarget", {
        sessionId,
        message: JSON.stringify({ id, method, params }),
      }).then((ack) => {
        if (ack === undefined) settle(pageReplies, key, undefined);
      });
    });
  }

  async function pages(): Promise<PageTarget[]> {
    const reply = await command("Target.getTargets", {});
    const infos = reply && Array.isArray(reply.targetInfos) ? reply.targetInfos : [];
    return infos.filter(
      (info): info is PageTarget =>
        isObject(info) && info.type === "page" && typeof info.targetId === "string",
    );
  }

  async function inPage(
    targetId: string,
    method: string,
    params: JsonObject,
  ): Promise<JsonObject | undefined> {
    const attached = await command("Target.attachToTarget", { targetId });
    const sessionId = attached?.sessionId;
    if (typeof sessionId !== "string") return undefined;
    try {
      return await sendToPage(sessionId, method, params);
    } finally {
      void command("Target.detachFromTarget", { sessionId });
    }
  }

  function settle(
    map: Map<number | string, Pending>,
    key: number | string,
    reply: JsonObject | undefined,
  ) {
    const pending = map.get(key);
    if (!pending) return;
    map.delete(key);
    clearTimeout(pending.timer);
    pending.done(reply);
  }

  function endSession(sessionId: string) {
    const prefix = `${sessionId}:`;
    for (const key of pageReplies.keys()) {
      if (key.startsWith(prefix)) settle(pageReplies, key, undefined);
    }
  }

  function disconnected() {
    reject(new Error("OpenAI sign-in browser disconnected."));
  }

  function onPageMessage(sessionId: string, raw: unknown) {
    let inner: JsonObject;
    try {
      inner = JSON.parse(String(raw)) as JsonObject;
    } catch {
      return;
    }
    if (inner.sessionId !== undefined && inner.sessionId !== sessionId) return;
    if (inner.method === "Inspector.detached") return endSession(sessionId);
    if (typeof inner.id !== "number") return;
    settle(pageReplies, `${sessionId}:${inner.id}`, inner);
  }

  function onMessage(message: JsonObject) {
    if (message.method === "Target.receivedMessageFromTarget" && isObject(message.params)) {
      onPageMessage(String(message.params.sessionId), message.params.message);
      return;
    }
    if (message.method === "Target.detachedFromTarget" && isObject(message.params)) {
      endSession(String(message.params.sessionId));
      return;
    }
    if (typeof message.id === "number")
      settle(replies, message.id, isObject(message.result) ? message.result : undefined);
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
      reject(new Error("Could not read the OpenAI sign-in from the browser."));
    }
  });
  return { pages, inPage };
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
  throw new Error("Chrome, Chromium or Edge is required for OpenAI login.");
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

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
