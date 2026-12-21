import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS } from "./adapters";
import { openaiAdapter } from "./openai-credits";
import { run } from "./main";
import { networkFlags } from "./runtime-context";
import { queryShared, runQueryWorker, workerInvocation } from "./shared-query";
import type { UsageProviderAdapter } from "./types";

const directory = process.env.USAGE_TEST_DIRECTORY!;
const audit = join(directory, "test-audit");
const args = process.argv.slice(2);
const simulatedAdapters = ADAPTERS.map((adapter): UsageProviderAdapter => ({
  ...adapter,
  async query(auth, signal, timeoutMs, guard) {
    if (adapter.id === "openai")
      return openaiAdapter({ queryDirectory: directory }).query(auth, signal, timeoutMs, guard);
    if (process.env.ZAI_API_KEY) throw new Error("Fixture found an inherited provider secret.");
    if (auth.headers.Authorization === "Bearer failed-codex") throw new Error("Codex failed.");
    const token = auth.apiKey ?? auth.headers.Authorization ?? "";
    if (
      token === "Bearer oversized-refresh" &&
      auth.secrets.some((secret) => secret.startsWith("refresh-must-stay-local"))
    ) {
      throw new Error("Unexpected oversized refresh in worker.");
    }
    if (token === "Bearer carry-redaction" && !auth.secrets.includes("\ufffd".repeat(65_500))) {
      throw new Error("Response redaction was lost from the request.");
    }
    const http2 = networkFlags().includes("--experimental-http2-fetch");
    appendFileSync(audit, `${adapter.id} started\nhttp2 ${http2}\n`);
    if (token.startsWith("crash-")) process.exit(17);
    if (token.startsWith("slow-")) await Bun.sleep(1_200);
    if (token.startsWith("pending-")) await Bun.sleep(600);
    if (token.startsWith("capacity-")) {
      const deadlineMs = performance.now() + 8_000;
      const releasePath = join(directory, "test-release");
      while (!existsSync(releasePath) && performance.now() < deadlineMs) await Bun.sleep(15);
      if (!existsSync(releasePath)) throw new Error("Fixture was not released.");
    }
    if (token.startsWith("slow-fail-")) throw new Error("Fixture provider failed.");
    appendFileSync(audit, `${adapter.id} settled\n`);
    return {
      providerId: adapter.id,
      providerName: adapter.displayName,
      capturedAt: Date.now(),
      source: "fixture",
      semantics: adapter.semantics,
      buckets: token.startsWith("empty-")
        ? []
        : [
            {
              id: "week",
              label: "Weekly",
              unit: "percent",
              windowMinutes: 10_080,
              remaining: token.startsWith("alternate-") ? 25 : 75,
              resetsAt:
                token.startsWith("reset-") || token === "Bearer reset-codex"
                  ? (Date.now() + 500) / 1_000
                  : Date.parse("2026-06-21T00:00:00") / 1_000,
            },
          ],
      metrics: token.startsWith("large-")
        ? Array.from({ length: 12_000 }, (_, i) => ({
            id: String(i),
            label: "Not shared",
            value: "x".repeat(100),
          }))
        : [],
    };
  },
}));

function trace(event: string): void {
  appendFileSync(audit, `${event} ${Date.now()}\n`);
}

const cohort = workerInvocation(args);
let expiresAtMs: number | undefined;

async function simulatedGrants(url: string | URL | Request, init?: RequestInit) {
  const headers = new Headers(init?.headers);
  const authorization = headers.get("Authorization");
  const organization = headers.get("OpenAI-Organization");
  if (
    url === "https://api.openai.com/v1/dashboard/onboarding/login" &&
    authorization === "Bearer access-fixture"
  )
    return Response.json({
      user: {
        session: { sensitive_id: "sess-fixture" },
        orgs: { data: [{ id: "org-test", personal: true }] },
      },
    });
  if (
    url !== "https://api.openai.com/v1/dashboard/billing/credit_grants" ||
    authorization !== "Bearer sess-fixture"
  )
    throw new Error("Unexpected credit request.");
  if (organization !== "org-test") throw new Error("Unexpected credit organization.");
  if (!cohort) return Response.json({ grants: { data: [] } });

  appendFileSync(audit, "credits started\n");
  const gate = join(directory, "delay-credits");
  const deadline = performance.now() + 5_000;
  while (existsSync(gate) && performance.now() < deadline) await Bun.sleep(15);
  if (existsSync(gate)) throw new Error("Credit grants were not released.");
  const ttl = process.env.USAGE_TEST_CREDIT_TTL_MS;
  expiresAtMs ??= ttl ? Date.now() + Number(ttl) : new Date(2099, 6, 1, 9, 0, 15, 456).getTime();
  return Response.json({
    grants: {
      data: [
        {
          id: "chatgpt_api_credits_promo_fixture",
          grant_amount: 100,
          used_amount: 37,
          effective_at: 1,
          expires_at: expiresAtMs / 1000,
          is_scheduled: false,
          is_held_for_prepaid_transition: false,
        },
      ],
    },
  });
}

globalThis.fetch = Object.assign(simulatedGrants, { preconnect: fetch.preconnect });
if (cohort) {
  try {
    await runQueryWorker(cohort, directory, simulatedAdapters, 3_000);
    process.exit(0);
  } catch {
    process.exit(1);
  }
}
process.exit(
  await run(args, {
    queryDirectory: directory,
    readPlatformCredentials: async () => ({
      accessToken: "access-fixture",
      refreshToken: "refresh-fixture",
      deviceId: "",
    }),
    query: (requests) =>
      queryShared(requests, directory, {
        busy: () => trace("busy"),
      }),
  }),
);
