import THIRD_PARTY_LICENSE from "../LICENSE" with { type: "text" };
import { ADAPTERS, adapterForProvider } from "./adapters";
import { canonicalProviderId, hasConfiguredAuth, loadAuthContext, resolveAuth } from "./auth";
import { renderUsageResults, renderUsageTable } from "./format";
import {
  formatUsageResultJson,
  summarizeProviderUsageJson,
  summarizeResult,
  type UsageResult,
} from "./summary";
import { loginOpenAI, openaiAdapter, type CreditLoginOptions } from "./openai-credits";
import { queryProviders } from "./query";
import { queryShared, subscribeShared, runQueryWorker, workerInvocation } from "./shared-query";
import { subscriptionRequest } from "./subscription";
import { canDeliverCredits, missingCredits, type ProviderRequest } from "./query-cache";
import type { ProviderUsageState, UsageProviderAdapter } from "./types";
import { errorMessage, redactUsageError } from "./util";

export { THIRD_PARTY_LICENSE };

const USAGE = `usage: usage [<provider> ...] [--json]
       usage list [--json]
       usage subscribe --json
       usage login openai`;

export interface RunEnv extends CreditLoginOptions {
  adapters?: readonly UsageProviderAdapter[];
  renderProviderState?: (state: ProviderUsageState) => string;
  query?: (requests: readonly ProviderRequest[]) => Promise<UsageResult[]>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

interface Options {
  positional: string[];
  json: boolean;
}

export async function run(argv: string[], env: RunEnv = {}): Promise<number> {
  const stdout = env.stdout ?? console.log;
  const stderr = env.stderr ?? console.error;
  const adapters = env.adapters ?? ADAPTERS;
  let options: Options;
  try {
    options = parseArgs(argv);
    validateProviders(options, adapters, env.adapters === undefined);
  } catch (error) {
    stderr(`usage: ${errorMessage(error)}`);
    stderr(USAGE);
    return 2;
  }
  try {
    if (options.positional[0] === "login") {
      await loginOpenAI(env, async () => resolveAuth("openai-codex", await loadAuthContext(env)));
      return 0;
    }
    const context = await loadAuthContext(env);
    if (options.positional[0] === "subscribe") {
      const connection = await subscribeShared(env, env.queryDirectory);
      stdout(JSON.stringify(connection, null, 2));
      return 0;
    }
    if (options.positional[0] === "list") {
      const rows = adapters.map((adapter) => {
        const resolution = resolveAuth(adapter.id, context);
        return {
          id: adapter.id,
          displayName: adapter.displayName,
          semantics: adapter.semantics.kind,
          authenticated: resolution.status === "resolved",
          authType: resolution.status === "resolved" ? resolution.type : null,
        };
      });
      const output = options.json
        ? JSON.stringify(rows, null, 2)
        : rows
            .map(
              (row) =>
                `${row.id}\t${row.displayName}\t${row.semantics}\t${row.authenticated ? row.authType : "unavailable"}`,
            )
            .join("\n");
      if (output) stdout(output);
      return 0;
    }

    const requested = new Map<string, string>();
    for (const providerId of options.positional) {
      const canonicalId = canonicalProviderId(providerId);
      if (!requested.has(canonicalId) || providerId === canonicalId)
        requested.set(canonicalId, providerId);
    }
    const selected = adapters.filter((adapter) =>
      requested.size > 0 ? requested.has(adapter.id) : hasConfiguredAuth(adapter.id, context),
    );
    const currentProvider = canonicalProviderId(context.defaultProvider ?? "");
    const requests = selected.map(({ id }) => {
      const resolution = resolveAuth(requested.get(id) ?? id, context);
      if (resolution.status === "resolved" && resolution.type === "session")
        resolution.creditHomeDir = subscriptionRequest(env).homeDir;
      return { providerId: id, resolution };
    });
    async function canDisplayCredits(result: UsageResult) {
      const original = requests.find(({ providerId }) => providerId === "openai")?.resolution;
      if (original?.status !== "resolved") return false;
      const latest = resolveAuth("openai", await loadAuthContext(env));
      return (
        latest.status === "resolved" &&
        canDeliverCredits(original, latest.auth.creditSession, result, context.now())
      );
    }
    const displayState = (id: string) => (id === currentProvider ? "current" : "configured");
    if (env.query && !env.renderProviderState && selected.length > 0) {
      const results = await env.query(requests);
      const index = results.findIndex((row) => row.provider === "openai" && row.status === "ready");
      if (index >= 0 && !(await canDisplayCredits(results[index]!)))
        results[index] = missingCredits();
      const currentIndex = results.findIndex(({ provider }) => provider === currentProvider);
      if (currentIndex > 0) results.unshift(...results.splice(currentIndex, 1));
      const output = options.json
        ? JSON.stringify(results.map(formatUsageResultJson), null, 2)
        : renderUsageResults(results);
      if (output) stdout(output);
      return results.every(({ status }) => status !== "ready") ? 1 : 0;
    }
    const local = selected.map((adapter) =>
      adapter.id === "openai" && !env.adapters
        ? openaiAdapter({ ...env, homeDir: subscriptionRequest(env).homeDir })
        : adapter,
    );
    const states = await queryProviders(local, {
      resolveAuth: (id) => requests.find(({ providerId }) => providerId === id)!.resolution,
      displayState,
    });
    const index = states.findIndex(
      (state) => state.providerId === "openai" && state.status === "ready",
    );
    if (index >= 0 && !(await canDisplayCredits(summarizeResult(states[index]!)))) {
      states[index] = {
        providerId: "openai",
        providerName: "OpenAI",
        displayState: displayState("openai"),
        status: "query-failed",
        message: "OpenAI credits unavailable.",
      };
    }
    const output = options.json
      ? JSON.stringify(
          states.map((state) => summarizeProviderUsageJson(state)),
          null,
          2,
        )
      : renderUsageTable(states, env.renderProviderState);
    if (output) stdout(output);
    return states.length > 0 && states.every((state) => state.status !== "ready") ? 1 : 0;
  } catch (error) {
    stderr(`usage: ${redactUsageError(errorMessage(error))}`);
    return 1;
  }
}

function parseArgs(argv: string[]): Options {
  const options: Options = { positional: [], json: false };
  for (const arg of argv) {
    if (arg === "--json") options.json = true;
    else if (arg.startsWith("-"))
      throw new Error(
        argv.includes("login") ? "login accepts no options" : `unknown option: ${arg}`,
      );
    else options.positional.push(arg);
  }
  if (options.positional[0] === "subscribe" && (!options.json || argv.length !== 2)) {
    throw new Error("subscribe requires --json and accepts no other arguments");
  }
  return options;
}

function validateProviders(
  options: Options,
  adapters: readonly UsageProviderAdapter[],
  useRegistry: boolean,
): void {
  if (options.positional[0] === "login") {
    if (options.json || options.positional.length !== 2 || options.positional[1] !== "openai")
      throw new Error("login requires openai and accepts no other arguments");
    return;
  }
  if (options.positional[0] === "subscribe") return;
  if (options.positional[0] === "list") {
    if (options.positional.length !== 1) throw new Error("list does not accept provider arguments");
    return;
  }
  for (const providerId of options.positional) {
    const adapter = useRegistry
      ? adapterForProvider(canonicalProviderId(providerId))
      : adapters.find((candidate) => candidate.id === canonicalProviderId(providerId));
    if (!adapter) throw new Error(`unknown provider: ${providerId}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cohort = workerInvocation(args);
  if (cohort) {
    try {
      await runQueryWorker(cohort);
      process.exit(0);
    } catch {
      process.exit(1);
    }
  }
  process.exit(await run(args, { query: queryShared }));
}
