import { createHash, randomBytes } from "node:crypto";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  canonicalProviderId,
  hasConfiguredAuth,
  loadAuthContext,
  PROVIDER_ENV_VARS,
  resolveAuth,
  type AuthOptions,
} from "./auth";
import { subscriptionWriter } from "./local-channel";
import { projectResolution, QueryCache, REFRESH_MS } from "./query-cache";
import { KEY_BYTES } from "./query-rendezvous";
import { formatUsageResultJson } from "./summary";
import type { UsageProviderAdapter } from "./types";

const TICKET_LIFETIME_MS = 10_000;

export function subscriptionRequest(options: AuthOptions) {
  const variables = options.variables ?? process.env;
  return {
    homeDir: resolve(options.homeDir ?? variables.HOME ?? homedir()),
    variables: Object.fromEntries(
      Object.values(PROVIDER_ENV_VARS).map((name) => [name, variables[name]]),
    ),
  };
}

type Request = ReturnType<typeof subscriptionRequest>;

export function isSubscriptionRequest(request: unknown): request is Request {
  if (
    !request ||
    typeof request !== "object" ||
    !("homeDir" in request) ||
    !("variables" in request)
  )
    return false;
  const { homeDir, variables } = request;
  if (
    typeof homeDir !== "string" ||
    !isAbsolute(homeDir) ||
    !variables ||
    typeof variables !== "object" ||
    Array.isArray(variables)
  )
    return false;
  return Object.entries(variables).every(
    ([name, key]) =>
      Object.values(PROVIDER_ENV_VARS).includes(name) &&
      (key === undefined || typeof key === "string"),
  );
}

interface Ticket {
  request: Request;
  key: Buffer;
  expiresAtMs: number;
}

export class SubscriptionTickets {
  private readonly tickets = new Map<string, Ticket>();

  issue(request: Request) {
    const key = randomBytes(KEY_BYTES);
    const id = createHash("sha256").update(key).digest("hex");
    const expiresAtMs = Date.now() + TICKET_LIFETIME_MS;
    this.tickets.set(id, { request, key, expiresAtMs });
    setTimeout(() => this.tickets.delete(id), TICKET_LIFETIME_MS).unref();
    return { key: key.toString("hex"), expiresAtMs };
  }

  consume(nonce: Buffer) {
    const id = nonce.toString("hex");
    const ticket = this.tickets.get(id);
    if (!ticket) return;
    this.tickets.delete(id);
    if (Date.now() >= ticket.expiresAtMs) throw new Error("Expired subscription ticket.");
    return ticket;
  }
}

export async function streamUsage(
  socket: Socket,
  ticket: Ticket,
  adapters: readonly UsageProviderAdapter[],
  cache: QueryCache,
  queryDirectory?: string,
): Promise<void> {
  const write = subscriptionWriter(socket, ticket.key);
  const controller = new AbortController();
  socket.once("close", () => controller.abort());
  while (!socket.destroyed) {
    const context = await loadAuthContext({ ...ticket.request, queryDirectory });
    if (socket.destroyed) break;
    const current = canonicalProviderId(context.defaultProvider ?? "");
    const providers = adapters.filter(({ id }) => hasConfiguredAuth(id, context));
    const entries = providers.map(({ id }) => {
      const resolution = projectResolution(resolveAuth(id, context));
      if (resolution.status === "resolved" && resolution.type === "session")
        resolution.creditHomeDir = ticket.request.homeDir;
      const request = { providerId: id, resolution };
      const entry = cache.lookup(request);
      const authDeadline = resolution.status === "resolved" ? resolution.expiresAtMs : undefined;
      return { entry, request, deadline: Math.min(authDeadline ?? Infinity, entry.expiresAtMs) };
    });

    const pending = entries.filter(({ entry }) => !entry.result).map(({ entry }) => entry.outcome);
    if (pending.length === 0) {
      const rows = entries.map(({ entry, request }) =>
        formatUsageResultJson(cache.forDelivery(request, entry.result!)),
      );
      const index = rows.findIndex(({ provider }) => provider === current);
      if (index > 0) rows.unshift(...rows.splice(index, 1));
      write(rows);
    }

    const deadlineMs = Math.min(
      Date.now() + REFRESH_MS,
      ...entries.map(({ deadline }) => deadline),
    );
    await waitForUpdate(pending, deadlineMs, controller.signal);
  }
}

async function waitForUpdate(pending: Promise<unknown>[], deadlineMs: number, signal: AbortSignal) {
  const wake = Promise.withResolvers<void>();
  const timeout = setTimeout(wake.resolve, Math.max(0, Math.ceil(deadlineMs - Date.now())));
  function onAbort() {
    wake.resolve();
  }
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await Promise.race([wake.promise, ...pending]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", onAbort);
  }
}
