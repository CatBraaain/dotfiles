import { createHash, randomUUID } from "node:crypto";
import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { AuthOptions, AuthResolution } from "./auth";
import { readCreditGrants } from "./openai-browser";
import {
  openQueryDirectory,
  queryDirectoryPath,
  readPrivateFile,
  stagePrivateFile,
} from "./query-rendezvous";
import type { UsageProviderAdapter } from "./types";

const LOGIN_FILE = "openai-login.json";
const PROFILE = "openai-browser";
const MAX_LOGIN_BYTES = 1024;
const MILLISECONDS_PER_SECOND = 1000;
const SECONDS_PER_MINUTE = 60;
const PROMO_PREFIX = "chatgpt_api_credits_promo_";

export interface CreditLoginOptions extends AuthOptions {
  readGrants?: typeof readCreditGrants;
}

export async function loginOpenAI(
  options: CreditLoginOptions,
  resolveCodex: () => Promise<AuthResolution>,
) {
  const account = accountHash(await resolveCodex());
  if (!account) throw new Error("A valid Codex OAuth account is required for login.");
  const directory = openQueryDirectory(options.queryDirectory);
  const path = join(directory, LOGIN_FILE);
  renameSync(stagePrivateFile(path, "null"), path);
  const read = options.readGrants ?? readCreditGrants;
  const { organization, body } = await read(join(directory, PROFILE), { mode: "login" });
  if (!grantPage(body)) throw new Error("Invalid Credit grants response.");
  if (accountHash(await resolveCodex()) !== account)
    throw new Error("The Codex account changed during login.");
  const login = JSON.stringify({ account, organization, session: randomUUID() });
  renameSync(stagePrivateFile(path, login), path);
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
    const file = readPrivateFile(join(directory, LOGIN_FILE), MAX_LOGIN_BYTES);
    if (!file) return;
    const login: unknown = JSON.parse(file.toString("utf8"));
    if (!isRecord(login)) return null;
    const { account, organization, session } = login;
    if (
      typeof account !== "string" ||
      !account ||
      typeof organization !== "string" ||
      !organization ||
      typeof session !== "string" ||
      !session
    )
      return null;
    return { directory, account, organization, session };
  } catch {
    return null;
  }
}

export function openaiAdapter(options: CreditLoginOptions = {}): UsageProviderAdapter {
  return {
    id: "openai",
    displayName: "OpenAI",
    semantics: { kind: "consumer-subscription", label: "Monthly OpenAI API credits" },
    async query(auth, _signal, timeoutMs) {
      const login = loadCreditLogin(options.queryDirectory);
      if (!login || login.session !== auth.creditSession) throw new Error("OpenAI login changed.");
      const read = options.readGrants ?? readCreditGrants;
      const response = await read(join(login.directory, PROFILE), {
        mode: "query",
        organization: login.organization,
        timeoutMs,
      });
      if (response.organization !== login.organization)
        throw new Error("Unexpected OpenAI organization.");
      const capturedAt = (options.now ?? Date.now)();
      const credits = summarizeGrants(response.body, capturedAt / MILLISECONDS_PER_SECOND);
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
  if (!page || page.hasMore) return null;
  let granted = 0n;
  let used = 0n;
  let expiresAt = Infinity;
  let windowStart: number | undefined;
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
    if (!isTimestamp(start) || !isTimestamp(end) || start >= end) return null;
    if (nowSeconds < start || nowSeconds >= end) continue;
    if (scheduled !== false || held !== false) return null;
    const { grant_amount: amount, used_amount: spent } = row;
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount <= 0) return null;
    if (typeof spent !== "number" || !Number.isFinite(spent) || spent < 0 || spent > amount)
      return null;
    if (!granted) windowStart = start;
    else if (windowStart !== start || expiresAt !== end) windowStart = undefined;
    granted += decimalUnits(amount);
    used += decimalUnits(spent);
    expiresAt = Math.min(expiresAt, end);
  }
  if (!granted) return null;
  const remaining = Number((100n * (granted - used) + granted / 2n) / granted);
  const windowMinutes =
    windowStart === undefined ? undefined : (expiresAt - windowStart) / SECONDS_PER_MINUTE;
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
