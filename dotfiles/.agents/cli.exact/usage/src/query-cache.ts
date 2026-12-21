import { createHash } from "node:crypto";
import { authAt, type AuthResolution } from "./auth";
import { MAX_SUCCESS_BODY_BYTES } from "./http";
import { loadCreditLogin } from "./openai-credits";
import { queryProviders } from "./query";
import { summarizeResult, type UsageResult } from "./summary";
import type { UsageProviderAdapter } from "./types";

export const REFRESH_MS = 60_000;
const LOW_REMAINING_REFRESH_MS = 10_000;
const LOW_REMAINING_PERCENT = 2;
const MILLISECONDS_PER_SECOND = 1_000;

export interface ProviderRequest {
  providerId: string;
  resolution: AuthResolution;
}

interface Entry {
  outcome: Promise<UsageResult>;
  result?: UsageResult;
  expiresAtMs: number;
}

export class QueryCache {
  private readonly pending = new Map<string, Entry>();
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly query: (request: ProviderRequest) => Promise<UsageResult>,
    private readonly now = Date.now,
    private readonly queryDirectory?: string,
  ) {}

  async queryAll(requests: readonly ProviderRequest[]) {
    const entries = requests.map((request) => this.lookup(request, "once"));
    const results = await Promise.all(entries.map((entry) => entry.outcome));
    return results.map((result, index) => this.forDelivery(requests[index]!, result));
  }

  forDelivery(request: ProviderRequest, result: UsageResult): UsageResult {
    if (result.provider !== "openai" || result.status !== "ready") return result;
    const session = loadCreditLogin(this.queryDirectory)?.session;
    return canDeliverCredits(request.resolution, session, result, this.now())
      ? result
      : missingCredits();
  }

  lookup(
    { providerId, resolution: supplied }: ProviderRequest,
    mode: "once" | "subscription" = "subscription",
  ): Entry {
    const { creditHomeDir, ...resolution }: AuthResolution & { creditHomeDir?: string } = supplied;
    const nowMs = this.now();
    const request = { providerId, resolution: authAt(resolution, nowMs) };
    const key = createHash("sha256").update(JSON.stringify(request)).digest("hex");
    if (
      creditHomeDir &&
      request.resolution.status === "resolved" &&
      request.resolution.type === "session"
    ) {
      const auth = { ...request.resolution.auth, creditHomeDir };
      request.resolution.auth = auth;
    }
    const reuseResult = providerId !== "openai" || mode === "subscription";
    const pending = this.pending.get(key);
    if (pending) {
      if (reuseResult) this.entries.set(key, pending);
      return pending;
    }
    const cached = this.entries.get(key);
    if (reuseResult && cached && nowMs < cached.expiresAtMs) return cached;

    for (const [id, entry] of this.entries) {
      if (nowMs >= entry.expiresAtMs) this.entries.delete(id);
    }

    const entry: Entry = {
      expiresAtMs: Infinity,
      outcome: this.query(request).then(
        (result) => {
          this.pending.delete(key);
          entry.result = result;
          entry.expiresAtMs = nextDeadline(result, this.now());
          return result;
        },
        (error: unknown) => {
          this.pending.delete(key);
          if (this.entries.get(key) === entry) this.entries.delete(key);
          throw error;
        },
      ),
    };
    this.pending.set(key, entry);
    if (reuseResult) this.entries.set(key, entry);
    return entry;
  }
}

export function canDeliverCredits(
  original: AuthResolution,
  currentSession: string | undefined,
  result: UsageResult,
  nowMs: number,
): boolean {
  const resolution = authAt(original, nowMs);
  return (
    resolution.status === "resolved" &&
    currentSession !== undefined &&
    currentSession === resolution.auth.creditSession &&
    (result.longResetsAt === null || nowMs < result.longResetsAt * MILLISECONDS_PER_SECOND)
  );
}

export function missingCredits(): UsageResult {
  return {
    provider: "openai",
    status: "query-failed",
    short: null,
    shortResetsAt: null,
    long: null,
    longResetsAt: null,
    longWindowMinutes: null,
  };
}

function nextDeadline(result: UsageResult, nowMs: number): number {
  if (result.status !== "ready") return nowMs + REFRESH_MS;
  if (result.provider === "openai" && result.longResetsAt !== null)
    return Math.min(nowMs + REFRESH_MS, result.longResetsAt * MILLISECONDS_PER_SECOND);
  const low = [result.short, result.long].some(
    (remaining) => remaining !== null && remaining <= LOW_REMAINING_PERCENT,
  );
  const refreshAtMs = nowMs + (low ? LOW_REMAINING_REFRESH_MS : REFRESH_MS);
  const resets = [result.shortResetsAt, result.longResetsAt]
    .filter((seconds) => seconds !== null)
    .map((seconds) => seconds * MILLISECONDS_PER_SECOND)
    .filter((resetMs) => resetMs > nowMs);
  return Math.min(refreshAtMs, ...resets);
}

export function projectResolution(resolution: AuthResolution): AuthResolution {
  if (resolution.status !== "resolved") return resolution;
  const { auth } = resolution;
  return {
    ...resolution,
    auth: {
      ...auth,
      secrets: auth.secrets.filter((secret) => secret.length <= MAX_SUCCESS_BODY_BYTES),
    },
  };
}

export async function queryRequestedProvider(
  request: ProviderRequest,
  adapters: readonly UsageProviderAdapter[],
  now: () => number = Date.now,
): Promise<UsageResult> {
  const adapter = adapters.find(({ id }) => id === request.providerId);
  if (!adapter) throw new Error("Unknown usage provider.");
  const [state] = await queryProviders([adapter], {
    resolveAuth: () => request.resolution,
    displayState: () => "configured",
    authClock: now,
  });
  return summarizeResult(state!);
}
