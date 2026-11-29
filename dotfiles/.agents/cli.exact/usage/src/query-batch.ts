import type { UsageResult } from "./summary";

const REUSE_MS = 1_000;

export function queryBatch<T>(
  query: (input: T) => Promise<UsageResult[]>,
  onExpiry: (expiresAtMs: number) => void,
  now: () => number = () => performance.now(),
) {
  let outcome: Promise<UsageResult[]> | undefined;
  let expiresAtMs = Infinity;

  return {
    accept(input: T): Promise<UsageResult[]> | "retired" {
      if (now() >= expiresAtMs) return "retired";
      outcome ??= query(input).then(
        (results) => {
          expiresAtMs = now() + (results.every(({ status }) => status === "ready") ? REUSE_MS : 0);
          onExpiry(expiresAtMs);
          return results;
        },
        (error: unknown) => {
          expiresAtMs = now();
          onExpiry(expiresAtMs);
          throw error;
        },
      );
      return outcome;
    },
  };
}
