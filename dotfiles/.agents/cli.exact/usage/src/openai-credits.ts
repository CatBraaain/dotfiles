import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, renameSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { AuthOptions, AuthResolution } from "./auth";
import { loadAuthContext, resolveAuth } from "./auth";
import { QUERY_TIMEOUT_MS } from "./http";
import { readPlatformCredentials } from "./openai-browser";
import {
  accessExpiryMs,
  exchangeSession,
  fetchCreditGrants,
  isAccessTokenUsable,
  isOpenAILogin,
  isPlatformCredentials,
  refreshAccessToken,
  type OpenAILogin,
  type PlatformCredentials,
} from "./openai-session";
import {
  openQueryDirectory,
  queryDirectoryPath,
  readPrivateFile,
  stagePrivateFile,
} from "./query-rendezvous";
import type { UsageProviderAdapter } from "./types";
import { remainingTimeout } from "./util";

const LOGIN_FILE = "openai-login.json";
const PROFILE_PREFIX = "openai-login-";
const MAX_LOGIN_BYTES = 64 * 1024;
const MILLISECONDS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const PROMO_PREFIX = "chatgpt_api_credits_promo_";

export interface CreditLoginOptions extends AuthOptions {
  readPlatformCredentials?: typeof readPlatformCredentials;
}

interface StoredOpenAILogin extends OpenAILogin {
  path: string;
}

export async function loginOpenAI(
  options: CreditLoginOptions,
  resolveCodex: () => Promise<AuthResolution>,
) {
  const account = accountHash(await resolveCodex());
  if (!account) throw new Error("A valid Codex OAuth account is required for login.");
  const directory = openQueryDirectory(options.queryDirectory);
  const path = join(directory, LOGIN_FILE);
  const profileDir = mkdtempSync(join(directory, PROFILE_PREFIX));
  let credentials: PlatformCredentials;
  try {
    credentials = await (options.readPlatformCredentials ?? readPlatformCredentials)(profileDir);
  } finally {
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
  }
  if (!isPlatformCredentials(credentials)) throw new Error("Invalid OpenAI Platform sign-in.");
  if (accountHash(await resolveCodex()) !== account)
    throw new Error("The Codex account changed during login.");

  const signal = new AbortController().signal;
  const { sessionKey, organization } = await exchangeSession(
    credentials.accessToken,
    signal,
    QUERY_TIMEOUT_MS,
  );
  const body = await fetchCreditGrants(sessionKey, organization, signal, QUERY_TIMEOUT_MS);
  if (!grantPage(body)) throw new Error("Invalid Credit grants response.");
  if (accountHash(await resolveCodex()) !== account)
    throw new Error("The Codex account changed during login.");

  writeCreditLogin(path, {
    account,
    session: randomBytes(32).toString("hex"),
    organization,
    accessToken: credentials.accessToken,
    refreshToken: credentials.refreshToken,
    accessExpiresAt: accessExpiryMs(credentials.accessToken, 0, (options.now ?? Date.now)()),
    deviceId: credentials.deviceId,
  });
}

export function accountHash(resolution: AuthResolution) {
  if (resolution.status !== "resolved" || resolution.type !== "oauth") return;
  const account = resolution.auth.headers["ChatGPT-Account-Id"];
  if (account) return createHash("sha256").update(account).digest("hex");
}

export function loadCreditLogin(queryDirectory?: string) {
  try {
    if (!existsSync(queryDirectoryPath(queryDirectory))) return;
    const directory = openQueryDirectory(queryDirectory);
    const path = join(directory, LOGIN_FILE);
    const file = readPrivateFile(path, MAX_LOGIN_BYTES);
    if (!file) return;
    const login: unknown = JSON.parse(file.toString("utf8"));
    return isOpenAILogin(login) ? { ...login, path } : null;
  } catch {
    return null;
  }
}

function writeCreditLogin(path: string, login: OpenAILogin) {
  const contents = JSON.stringify(login);
  if (!isOpenAILogin(login) || Buffer.byteLength(contents) > MAX_LOGIN_BYTES)
    throw new Error("Invalid OpenAI login record.");
  const staged = stagePrivateFile(path, contents);
  try {
    if (readPrivateFile(staged, MAX_LOGIN_BYTES)?.toString("utf8") !== contents)
      throw new Error("Could not verify the saved OpenAI login.");
    renameSync(staged, path);
  } catch (error) {
    unlinkSync(staged);
    throw error;
  }
}

export function openaiAdapter(options: AuthOptions = {}): UsageProviderAdapter {
  return {
    id: "openai",
    displayName: "OpenAI",
    semantics: { kind: "consumer-subscription", label: "Monthly OpenAI API credits" },
    async query(auth, signal, timeoutMs) {
      const startedAt = Date.now();
      const now = options.now ?? Date.now;
      const homeDir = "creditHomeDir" in auth ? auth.creditHomeDir : options.homeDir;
      if (typeof homeDir !== "string") throw new Error("Missing OpenAI account context.");
      const context = await loadAuthContext({ homeDir, now });
      const account = accountHash(resolveAuth("openai-codex", context));
      const login = loadCreditLogin(options.queryDirectory);
      if (!login || login.session !== auth.creditSession) throw new Error("OpenAI login changed.");
      if (account !== login.account) throw new Error("The Codex account changed before dispatch.");
      const accessToken = await usableAccessToken(login, {
        queryDirectory: options.queryDirectory,
        signal,
        timeoutMs: remainingTimeout(timeoutMs, startedAt),
        nowMs: now(),
      });
      const { sessionKey } = await exchangeSession(
        accessToken,
        signal,
        remainingTimeout(timeoutMs, startedAt),
      );
      const body = await fetchCreditGrants(
        sessionKey,
        login.organization,
        signal,
        remainingTimeout(timeoutMs, startedAt),
      );
      const capturedAt = now();
      const credits = summarizeGrants(body, capturedAt / MILLISECONDS_PER_SECOND);
      if (!credits) throw new Error("No verifiable monthly API credits.");
      return {
        providerId: this.id,
        providerName: this.displayName,
        capturedAt,
        source: "Credit grants",
        semantics: this.semantics,
        buckets: [
          {
            id: "monthly",
            label: "Monthly API credits",
            unit: "percent",
            remaining: credits.remaining,
            resetsAt: credits.expiresAt,
            windowMinutes: credits.windowMinutes,
          },
        ],
        metrics: [],
      };
    },
  };
}

async function usableAccessToken(
  login: StoredOpenAILogin,
  context: {
    queryDirectory?: string;
    signal: AbortSignal;
    timeoutMs: number;
    nowMs: number;
  },
): Promise<string> {
  if (isAccessTokenUsable(login.accessExpiresAt, context.nowMs)) return login.accessToken;
  const refreshed = await refreshAccessToken(
    login.refreshToken,
    login.deviceId,
    context.signal,
    context.timeoutMs,
    context.nowMs,
  );
  const current = loadCreditLogin(context.queryDirectory);
  if (current?.session !== login.session) throw new Error("OpenAI login changed.");
  const { path, ...record } = login;
  writeCreditLogin(path, { ...record, ...refreshed });
  return refreshed.accessToken;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input);
}

function grantPage(body: Record<string, unknown>) {
  const grants = body.grants;
  if (isRecord(grants) && Array.isArray(grants.data))
    return { rows: grants.data, hasMore: grants.has_more };
}

export function summarizeGrants(body: Record<string, unknown>, nowSeconds: number) {
  const page = grantPage(body);
  if (!page || (page.hasMore !== undefined && page.hasMore !== false)) return null;
  let granted = 0n;
  let used = 0n;
  let expiresAt: number | undefined;
  let period: { start: number; end: number | null } | undefined;
  for (const row of page.rows) {
    if (!isRecord(row) || typeof row.id !== "string" || !row.id.trim()) return null;
    if (!row.id.startsWith(PROMO_PREFIX)) continue;
    const {
      effective_at: start,
      expires_at: end,
      is_scheduled: scheduled,
      is_held_for_prepaid_transition: held,
    } = row;
    if (scheduled === true || held === true) continue;
    const { grant_amount: amount, used_amount: spent } = row;
    const validAmount = typeof amount === "number" && Number.isFinite(amount) && amount > 0;
    if (end === null && validAmount && spent === amount) continue;
    if (!isTimestamp(start) || !(end === null || isTimestamp(end))) return null;
    if (end !== null && start >= end) return null;
    if (nowSeconds < start || (end !== null && nowSeconds >= end)) continue;
    if (scheduled !== false || held !== false) return null;
    if (!validAmount) return null;
    if (typeof spent !== "number" || !Number.isFinite(spent) || spent < 0 || spent > amount)
      return null;
    if (!granted) period = { start, end };
    else if (period && (period.start !== start || period.end !== end)) period = undefined;
    granted += decimalUnits(amount);
    used += decimalUnits(spent);
    if (end !== null) expiresAt = expiresAt === undefined ? end : Math.min(expiresAt, end);
  }
  if (!granted) return null;
  const remaining = Number((100n * (granted - used) + granted / 2n) / granted);
  const windowMinutes =
    period?.end === undefined || period.end === null
      ? undefined
      : (period.end - period.start) / SECONDS_PER_MINUTE;
  return { remaining, expiresAt, windowMinutes };
}

function isTimestamp(seconds: unknown): seconds is number {
  return (
    typeof seconds === "number" &&
    Number.isFinite(new Date(seconds * MILLISECONDS_PER_SECOND).getTime())
  );
}

const MAX_DECIMAL_PLACES = 324;

function decimalUnits(amount: number): bigint {
  const [mantissa, exponent = "0"] = String(amount).split("e");
  const [whole, fraction = ""] = mantissa!.split(".");
  const scale = MAX_DECIMAL_PLACES + Number(exponent) - fraction.length;
  return BigInt(whole + fraction) * 10n ** BigInt(scale);
}
