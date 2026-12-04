import { setTimeout as sleep } from "node:timers/promises";

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
}

export class RetryExhaustedError extends Error {
  readonly attempts: number;

  constructor(attempts: number, options?: ErrorOptions) {
    super(`retry exhausted after ${attempts} attempts`, options);
    this.name = "RetryExhaustedError";
    this.attempts = attempts;
  }
}

export function backoffDelayMs(attempt: number, baseDelayMs: number): number {
  return baseDelayMs * 2 ** (attempt - 1);
}

export async function retry<T>(
  task: () => Promise<T>,
  policy: RetryPolicy,
): Promise<T> {
  for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
    try {
      return await task();
    } catch (error) {
      if (attempt === policy.maxAttempts) {
        throw new RetryExhaustedError(attempt, { cause: error });
      }
      await sleep(backoffDelayMs(attempt, policy.baseDelayMs));
    }
  }
  throw new Error("unreachable");
}
