import { extractErrorCodes } from "./zai-concurrency.ts";

const ZAI_QUOTA_EXHAUSTED_CODES: ReadonlySet<string> = new Set(["1113", "1308", "1310"]);

const GEMINI_SHORT_WINDOW_QUOTA_PATTERN =
  /\b(?:quota exceeded for metric|quotaId["']?)\s*:\s*["']?[\w./-]*per_?(?:minute|second)/i;
const RATE_LIMIT_WORDING_PATTERN =
  /(?:\bper[\s_-]*|\/[ \t]*)(?:min(?:ute)?|sec(?:ond)?)s?\b|\b(?:[rt]p[ms]|rate\s+limit)\b/i;

const PERIOD_PATTERN = /\b(?:weekly|monthly|daily)\b/i;
const QUOTA_OR_LIMIT_PATTERN = /\b(?:quota|limit)\b/i;
const QUOTA_EXHAUSTION_VERB_PATTERN = /\b(?:exhaust|exceed|reach)\w*\b/i;
const USAGE_LIMIT_PATTERN = /usage[\s_-]*limit/i;
const BALANCE_OR_BUDGET_PATTERN = /\b(?:balance|credits?|budget)\b/i;
const BALANCE_EXHAUSTION_PATTERN = /\b(?:insufficient|exhaust\w*|used\s+up|out\s+of|too\s+low)\b/i;

const GENERIC_QUOTA_EXHAUSTION_PATTERNS = [
  USAGE_LIMIT_PATTERN,
  /\bquota(?:\s+\w+){0,2}\s+(?:exceed\w*|exhaust\w*|reach\w*)\b/i,
  /\b(?:exceed\w*|exhaust\w*|reach\w*)(?:\s+\w+){0,2}\s+quota\b/i,
  /\binsufficient\b.{0,30}\bquota\b/i,
];

function hasExplicitQuotaExhaustion(sentence: string): boolean {
  const hasPeriodLimit =
    PERIOD_PATTERN.test(sentence) &&
    (USAGE_LIMIT_PATTERN.test(sentence) ||
      (QUOTA_OR_LIMIT_PATTERN.test(sentence) && QUOTA_EXHAUSTION_VERB_PATTERN.test(sentence)));
  return (
    hasPeriodLimit ||
    (BALANCE_OR_BUDGET_PATTERN.test(sentence) && BALANCE_EXHAUSTION_PATTERN.test(sentence))
  );
}

export function isQuotaExhaustedError(errorMessage: string | undefined): boolean {
  if (errorMessage === undefined || errorMessage === "") return false;
  const hasQuotaCode = [...extractErrorCodes(errorMessage)].some((code) =>
    ZAI_QUOTA_EXHAUSTED_CODES.has(code),
  );
  if (hasQuotaCode || /insufficient_quota/i.test(errorMessage)) return true;
  return errorMessage.split(/\.(?=\s|$)|[;\r\n]/).some((sentence) => {
    if (hasExplicitQuotaExhaustion(sentence)) return true;
    if (
      RATE_LIMIT_WORDING_PATTERN.test(sentence) ||
      GEMINI_SHORT_WINDOW_QUOTA_PATTERN.test(sentence)
    )
      return false;
    return GENERIC_QUOTA_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(sentence));
  });
}
