import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { isQuotaExhaustedError } from "./quota-exhaustion.ts";

type Example = readonly [name: string, errorMessage: string | undefined];

const exhaustedQuota: readonly Example[] = [
  [
    "Z.AI code 1308 in a raw JSON body",
    '{"error":{"code":"1308","message":"The usage limit is reached for the model"}}',
  ],
  [
    "Z.AI code 1310 in a raw JSON body",
    '{"error":{"code":"1310","message":"Weekly/Monthly Limit Exhausted. Your limit will reset at 2026-01-01 00:00"}}',
  ],
  [
    "Z.AI code 1113 in a single-quoted JSON body",
    "{'error':{'code':'1113','message':'Insufficient balance or no resource package. Please recharge.'}}",
  ],
  ["a numeric Z.AI code", '{"error":{"code":1308}}'],
  [
    "Z.AI code 1310 with an RPM hint in the same sentence",
    '{"error":{"code":"1310","message":"Quota exceeded: 60 RPM"}}',
  ],
  [
    "Z.AI code 1310 beside a Gemini short-window quota ID",
    '{"error":{"code":"1310","quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}}',
  ],
  [
    "insufficient_quota",
    "OpenAI API error: 429 insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
  ],
  ["insufficient_quota with an RPM hint", "insufficient_quota: limit is 60 RPM"],
  [
    "insufficient_quota beside a Gemini short-window quota ID",
    '{"error":{"code":"insufficient_quota","quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}}',
  ],
  ["quota exceeded", "Quota exceeded for this project"],
  [
    "a quota error beside a requests/min hint",
    "Rate limit reached (requests/min). Quota exceeded.",
  ],
  ["a quota error beside an RPM hint", "Rate limit reached (60 RPM). Quota exceeded."],
  [
    "a quota error in a separate sentence from a generic rate limit",
    "Rate limit reached. Quota exceeded.",
  ],
  [
    "a quota error followed by a per-minute limit",
    "Quota exceeded. Limit: 60 requests per minute.",
  ],
  ["a quota error after a semicolon", "Limit reached (5 RPS); quota exceeded"],
  ["a quota error after a line break", "Limit reached (5 requests/sec)\nQuota exceeded."],
  ["exceeded your current quota", "You exceeded your current quota"],
  ["quota has been exhausted", "Your quota has been exhausted for this billing period"],
  ["exhausted your quota", "You've exhausted your quota"],
  ["quota limit reached", "429: QUOTA LIMIT REACHED for this account"],
  ["reached your quota", "You've reached your quota"],
  ["quota has been reached", "Your quota has been reached"],
  [
    "Gemini quota exceeded for metric",
    "Quota exceeded for metric: generate_content_free_tier_input_token_count with limit 250000. Rate limit reached (60 RPM).",
  ],
  [
    "Gemini metric followed by a per-minute hint outside the metric name",
    "Quota exceeded for metric: generate_content_requests. Current throughput: 60 requests per minute.",
  ],
  [
    "Gemini daily quota exceeded",
    'Quota exceeded for metric: generate_content_requests_per_day. {"quotaId":"GenerateRequestsPerDayPerProjectPerModel"}',
  ],
  [
    "Gemini daily quota with a short-window quota ID in a separate sentence",
    'Your quota has been reached. Please try again in 24h. {"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}',
  ],
  [
    "Gemini quota evidence after a separate short-window metric",
    "Quota exceeded for metric: generate_content_requests_per_minute_per_project. Your quota has been reached. Please try again in 24h.",
  ],
  ["usage limit", "Codex error: The usage limit has been reached"],
  ["monthly usage limit with an RPM hint", "Monthly usage limit reached, 60 RPM"],
  ["usage_limit_reached", '{"error":{"code":"usage_limit_reached"}}'],
  ["OpenCode Zen Go plan", "GoUsageLimitError"],
  ["OpenCode Zen free tier", "FreeUsageLimitError"],
  ["weekly limit", "Weekly Limit Exhausted"],
  ["monthly limit", "Monthly Limit Exhausted"],
  [
    "weekly quota with a rate-limit hint",
    "Weekly quota exhausted, current rate limit resets at noon",
  ],
  [
    "weekly quota after the exhaustion verb",
    "You have exceeded your weekly quota, current rate limit resets at noon",
  ],
  [
    "daily API quota with an RPM hint",
    "Daily API quota has been exceeded, current limit is 60 RPM",
  ],
  ["insufficient balance", "Insufficient Balance"],
  ["insufficient balance with an RPM hint", "Insufficient balance, your rate limit is 60 RPM"],
  ["insufficient credits", "Insufficient credits"],
  ["low credit balance", "Your credit balance is too low to access the Anthropic API"],
  ["out of credits", "You're out of credits"],
  [
    "monthly usage limit with a balance hint",
    "Monthly usage limit reached. Please enable available-balance usage",
  ],
  [
    "available balance used up",
    "The available balance for this account has been completely used up, current rate limit is 60 RPM",
  ],
  ["out of budget", "Out of budget for this model"],
  ["budget exhausted", "The budget for this model has been exhausted"],
];

const notExhaustedQuota: readonly Example[] = [
  ["HTTP 429", "429 Too Many Requests"],
  ["HTTP 402", "402 Payment Required"],
  ["rate limit", "Rate limit exceeded for gpt-5.6"],
  ["too many requests", "too many requests"],
  ["throttling", "ThrottlingException: Rate exceeded"],
  ["RESOURCE_EXHAUSTED", "429 RESOURCE_EXHAUSTED: Resource has been exhausted (e.g. check quota)."],
  ["overloaded", "Overloaded"],
  ["timeout", "Request timed out"],
  ["service unavailable", "503 Service Unavailable"],
  ["reset", "Your rate limit will reset at 12:00"],
  [
    "rate limit reached",
    "Rate limit reached for gpt-5.6 in organization org-abc on requests per min (RPM): Limit 60, Used 60",
  ],
  ["per-minute limit reached", "Requests per minute limit reached. Please retry later"],
  ["per-minute usage limit reached", "Per-minute usage limit reached"],
  ["usage limit with an RPM hint", "usage limit reached, 60 RPM"],
  ["usage limit with per-second wording", "Usage limit reached: 5 requests per second"],
  [
    "concurrency error with sufficient balance",
    "Too many concurrent requests; available balance is sufficient",
  ],
  [
    "balance and exhaustion wording in separate sentences",
    "Available balance is sufficient. Capacity exhausted.",
  ],
  ["quota exceeded with per-minute wording", "Quota exceeded: 60 requests per minute"],
  ["quota exceeded with a fractional per-second rate", "Quota exceeded: 0.5 requests per second"],
  ["quota exceeded with permin wording", "Quota exceeded: 60 requests permin"],
  ["quota exceeded with RPM wording", "Quota exceeded: 60 RPM"],
  ["quota exceeded with requests/min wording", "Quota exceeded (60 requests/min)"],
  ["quota exceeded with requests/sec wording", "Quota exceeded (5 requests/sec)"],
  ["an RPS hint before the quota phrase", "At 5 RPS, quota exceeded"],
  ["a weekly limit without exhaustion wording", "Your weekly limit is 1000 requests"],
  [
    "a rate-limit error followed by a quota hint",
    "429: Rate limit reached for requests. Check your quota.",
  ],
  ["rate limit and quota wording in the same sentence", "Rate limit reached for your quota"],
  ["a quota hint alone", "Please check your quota"],
  [
    "a rate-limit error with a distant quota mention",
    "Rate limit reached for requests check your quota",
  ],
  ["a quota mention followed by a separate limit error", "Check your quota. Rate limit reached."],
  [
    "Gemini per-minute metric",
    "Quota exceeded for metric: generate_content_requests_per_minute_per_project",
  ],
  [
    "Gemini per-minute quota ID",
    'Quota exceeded for metric: generate_content_requests, {"quotaId":"GenerateRequestsPerMinutePerProjectPerModel"}',
  ],
  [
    "Gemini camel-case per-minute metric",
    "Quota exceeded for metric: GenerateRequestsPerMinutePerProjectPerModel",
  ],
  [
    "Gemini per-second metric",
    "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_requests_per_second_per_project",
  ],
  [
    "Gemini per-second quota ID",
    "Quota exceeded, quotaId: GenerateRequestsPerSecondPerProjectPerModel",
  ],
  [
    "Z.AI concurrency code 1302",
    '{"error":{"code":"1302","message":"Rate limit reached for requests"}}',
  ],
  [
    "Z.AI concurrency code 1305",
    '{"error":{"code":"1305","message":"The service may be temporarily overloaded, please try again later"}}',
  ],
  [
    "Z.AI code outside the quota set",
    '{"error":{"code":"1315","message":"Rate limit reached for requests"}}',
  ],
  ["context length limit", "This model's maximum context length is 128000 tokens"],
  ["output length limit", "max_tokens must be at most 8192"],
  ["concurrency limit", "Too many concurrent requests"],
  ["no error message", undefined],
  ["empty error message", ""],
];

describe("isQuotaExhaustedError", () => {
  for (const [name, errorMessage] of exhaustedQuota) {
    it(`confirms ${name}`, () => {
      assert.equal(isQuotaExhaustedError(errorMessage), true);
    });
  }

  for (const [name, errorMessage] of notExhaustedQuota) {
    it(`does not confirm ${name}`, () => {
      assert.equal(isQuotaExhaustedError(errorMessage), false);
    });
  }
});
