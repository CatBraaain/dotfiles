import { authAt, type AuthResolution } from "./auth";
import { QUERY_TIMEOUT_MS } from "./http";
import type {
  ProviderUsageState,
  ResolvedAuth,
  UsageDisplayState,
  UsageProviderAdapter,
} from "./types";
import { errorMessage, redactUsageError } from "./util";

export interface QueryOptions {
  resolveAuth: (providerId: string) => AuthResolution | Promise<AuthResolution>;
  displayState: (providerId: string) => UsageDisplayState;
  authClock?: () => number;
}

export async function queryProviders(
  adapters: readonly UsageProviderAdapter[],
  options: QueryOptions,
): Promise<ProviderUsageState[]> {
  const { signal } = new AbortController();
  const results = await Promise.allSettled(
    adapters.map(async (adapter): Promise<ProviderUsageState> => {
      const base = {
        providerId: adapter.id,
        providerName: adapter.displayName,
        displayState: options.displayState(adapter.id),
      };
      let auth: ResolvedAuth | undefined;
      try {
        const resolved = await options.resolveAuth(adapter.id);
        const resolution = options.authClock ? authAt(resolved, options.authClock()) : resolved;
        if (resolution.status === "unavailable") {
          return {
            ...base,
            status: "auth-unavailable",
            message: redactUsageError(resolution.message),
          };
        }
        auth = resolution.auth;
        const report = await adapter.query(auth, signal, QUERY_TIMEOUT_MS, async () => {});
        return { ...base, status: "ready", report: redactReportStrings(report, auth.secrets) };
      } catch (error) {
        return {
          ...base,
          status: "query-failed",
          message: errorMessage(error, auth?.secrets),
        };
      }
    }),
  );
  const states = results.map((result, index): ProviderUsageState => {
    if (result.status === "fulfilled") return result.value;
    const adapter = adapters[index]!;
    return {
      providerId: adapter.id,
      providerName: adapter.displayName,
      displayState: "configured",
      status: "query-failed",
      message: errorMessage(result.reason),
    };
  });
  return [
    ...states.filter((state) => state.displayState === "current"),
    ...states.filter((state) => state.displayState !== "current"),
  ];
}

function redactReportStrings<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === "string") return redactUsageError(value, secrets) as T;
  if (Array.isArray(value)) return value.map((item) => redactReportStrings(item, secrets)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => [key, redactReportStrings(field, secrets)]),
    ) as T;
  }
  return value;
}
