// routing — class-based model routing core (candidate selection, cooldown,
// Retry-After, manual-select tracking). Ported from the former model-router
// extension. Every routing decision lives in these dependency-injected pure
// functions so tests need neither the pi runtime nor bash.

import { type CronSchedule } from "./cron.ts";

export interface NamespaceUrgencyMultiply {
  readonly provider: string;
}

export interface SettingsRule {
  readonly cron?: CronSchedule;
  readonly multiply: number | NamespaceUrgencyMultiply;
}

export interface ModelCandidate {
  readonly provider: string;
  readonly model: string;
  readonly weight?: number;
  readonly settings?: readonly SettingsRule[];
}

export const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;

export function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`;
}

// Parse Retry-After: integer seconds ("120") or HTTP-date. Returns ms duration or null.
export function parseRetryAfter(value: string | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = parseInt(trimmed, 10);
    return Number.isFinite(seconds) ? Math.max(0, seconds * 1000) : null;
  }
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? null : Math.max(0, ms - Date.now());
}

// True if `key` is still cooling down at `now`. Lazily evicts expired entries
// so a stale cooldown never silently blocks a model forever.
export function isCoolingDown(key: string, cooldowns: Map<string, number>, now: number): boolean {
  const expiry = cooldowns.get(key);
  if (!expiry) return false;
  if (now >= expiry) {
    cooldowns.delete(key);
    return false;
  }
  return true;
}

// Put `key` in the rate-limit doghouse until now + ms.
export function recordCooldown(
  cooldowns: Map<string, number>,
  key: string,
  ms: number,
  now: number,
): void {
  cooldowns.set(key, now + ms);
}

export const LATEST_TOKEN = "<LATEST>";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Compare "."-separated numeric version strings segment by segment. When all
// common segments are equal, the string with more segments is greater.
export function compareVersionStrings(left: string, right: string): number {
  const leftSegments = left.split(".").map(Number);
  const rightSegments = right.split(".").map(Number);
  const commonLength = Math.min(leftSegments.length, rightSegments.length);
  for (let index = 0; index < commonLength; index++) {
    const difference = leftSegments[index]! - rightSegments[index]!;
    if (difference !== 0) return difference;
  }
  return leftSegments.length - rightSegments.length;
}

// Resolve a model template containing <LATEST> against concrete registry
// ids. The token becomes (\d+(?:\.\d+)*), the pattern must match a whole
// id, and the id with the greatest captured version wins. Returns null when
// nothing matches, leaving the candidate unavailable for this resolution.
export function resolveLatestModel(template: string, modelIds: readonly string[]): string | null {
  const pattern = new RegExp(
    `^${escapeRegExp(template).replaceAll(LATEST_TOKEN, "(\\d+(?:\\.\\d+)*)")}$`,
  );
  let best: { id: string; version: string } | null = null;
  for (const id of modelIds) {
    const match = pattern.exec(id);
    if (match === null) continue;
    const version = match[1] ?? "";
    if (best === null || compareVersionStrings(version, best.version) > 0) {
      best = { id, version };
    }
  }
  return best?.id ?? null;
}

// Resolve <LATEST> templates once per routing resolution. Candidates whose
// token matches no registry model are dropped for this resolution and
// retried on the next one.
export function resolveCandidates(
  candidates: readonly ModelCandidate[],
  listChatModelIds: (provider: string) => readonly string[],
): ModelCandidate[] {
  const resolved: ModelCandidate[] = [];
  for (const candidate of candidates) {
    if (!candidate.model.includes(LATEST_TOKEN)) {
      resolved.push(candidate);
      continue;
    }
    const model = resolveLatestModel(candidate.model, listChatModelIds(candidate.provider));
    if (model === null) continue;
    resolved.push({ ...candidate, model });
  }
  return resolved;
}

export async function pickCandidates<M extends { provider: string; id: string }>(
  candidates: readonly ModelCandidate[],
  cooldowns: Map<string, number>,
  find: (provider: string, id: string) => M | undefined,
  now: number,
  sortByScore?: (
    candidates: readonly ModelCandidate[],
  ) => Promise<readonly ModelCandidate[] | null>,
): Promise<M[]> {
  const evaluated = await Promise.all(
    candidates.map(async (candidate) => {
      const model = find(candidate.provider, candidate.model);
      if (!model) return null;
      if (isCoolingDown(modelKey(model), cooldowns, now)) return null;
      return candidate;
    }),
  );
  const survivors = evaluated.filter(
    (candidate): candidate is ModelCandidate => candidate !== null,
  );
  const ordered =
    survivors.length > 0 && sortByScore ? ((await sortByScore(survivors)) ?? survivors) : survivors;
  return ordered
    .map((candidate) => find(candidate.provider, candidate.model))
    .filter((model): model is M => model !== undefined);
}

// pi-ai models declare their input modalities as ("text" | "image")[]. A
// model supports image input exactly when "image" is present.
export { modelSupportsImages } from "../shared/image-input.ts";

// A model_select event suspends auto-routing only when it is a genuine user
// pick — not our own setModel in flight (switching), nor a session restore.
export function isManualSelect(source: string | undefined, switching: boolean): boolean {
  return !switching && (source === "set" || source === "cycle");
}
