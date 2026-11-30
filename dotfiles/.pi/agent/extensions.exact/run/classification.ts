import {
  isContextOverflow,
  isRetryableAssistantError,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { isQuotaExhaustedError } from "../shared/quota-exhaustion.ts";
import {
  extractErrorCodes,
  isZaiConcurrencyEvidence,
  ZAI_PROVIDER_IDS,
} from "../shared/zai-concurrency.ts";

export const FINISH_ERROR_PREFIX = "Provider finish_reason: ";
const CONTENT_FILTER_FINISH_REASON = "content_filter";
const EXPLICIT_FINISH_REASONS = [CONTENT_FILTER_FINISH_REASON, "network_error"];

export function isUnknownFinishErrorMessage(errorMessage: string): boolean {
  if (!errorMessage.startsWith(FINISH_ERROR_PREFIX)) return false;
  const reason = errorMessage.slice(FINISH_ERROR_PREFIX.length);
  return !EXPLICIT_FINISH_REASONS.includes(reason);
}

const GENERIC_CONCURRENCY_PATTERN =
  /\b(?:concurrent\s+requests?|concurrency\s+limit|too\s+many\s+concurrent|connection\s+limit\s+reached)\b/i;

function isGenericConcurrencyEvidence(errorMessage: string): boolean {
  return GENERIC_CONCURRENCY_PATTERN.test(errorMessage);
}

type ConcurrencyDetector = (codes: Set<string>, errorMessage: string) => boolean;

const PROVIDER_DETECTORS = new Map<string, ConcurrencyDetector>(
  ZAI_PROVIDER_IDS.map((providerId) => [providerId, isZaiConcurrencyEvidence]),
);

export function isConcurrencyError(provider: string, errorMessage: string | undefined): boolean {
  if (errorMessage === undefined || errorMessage === "") return false;
  if (isQuotaExhaustedError(errorMessage)) return false;
  const detector = PROVIDER_DETECTORS.get(provider);
  if (detector) return detector(extractErrorCodes(errorMessage), errorMessage);
  return isGenericConcurrencyEvidence(errorMessage);
}

export const RETRY_BASE_DELAY_MS = 5_000;
export const RETRY_MAX_DELAY_MS = 60_000;
const JITTER_RATIO = 0.2;

export function nextRetryDelayMs(
  consecutiveErrors: number,
  retryAfterMs: number | null,
  random: () => number = Math.random,
): number {
  if (retryAfterMs !== null) return retryAfterMs;
  const exponential = RETRY_BASE_DELAY_MS * 2 ** (consecutiveErrors - 1);
  const capped = Math.min(exponential, RETRY_MAX_DELAY_MS);
  return Math.round(capped * (1 - JITTER_RATIO + random() * 2 * JITTER_RATIO));
}

export function parseRetryAfterMs(
  value: string | undefined,
  now: number = Date.now(),
): number | null {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === "") return null;
  if (/^\d+$/.test(trimmed)) {
    const delayMs = Number(trimmed) * 1000;
    return Number.isSafeInteger(delayMs) ? delayMs : null;
  }
  if (!/^[A-Z][a-z]{2}(?:[a-z]+)?,? /.test(trimmed)) return null;
  const resetAt = Date.parse(trimmed);
  return Number.isNaN(resetAt) ? null : Math.max(0, resetAt - now);
}

export type FailureKind = "quota" | "concurrency" | "temporary" | "unknown_finish";

export function classifyFailure(
  message: AssistantMessage,
  contextWindow: number,
): FailureKind | undefined {
  if (message.stopReason !== "error") return;
  if (isQuotaExhaustedError(message.errorMessage)) return "quota";
  if (isUnknownFinishErrorMessage(message.errorMessage ?? "")) return "unknown_finish";
  if (message.errorMessage === `${FINISH_ERROR_PREFIX}${CONTENT_FILTER_FINISH_REASON}`) return;
  if (isConcurrencyError(message.provider, message.errorMessage)) return "concurrency";
  if (!isContextOverflow(message, contextWindow) && isRetryableAssistantError(message))
    return "temporary";
}
