import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { ADAPTERS, adapterForProvider } from "./adapters";
import { PROVIDER_ENV_VARS, type AuthOptions, type AuthResolution } from "./auth";
import { connectToPeer, LOOPBACK, serveLocalQuery } from "./local-channel";
import {
  projectResolution,
  QueryCache,
  queryRequestedProvider,
  type ProviderRequest,
} from "./query-cache";
import { isCompiled, networkFlags, runtimeContext } from "./runtime-context";
import {
  subscriptionRequest,
  isSubscriptionRequest,
  streamUsage,
  SubscriptionTickets,
} from "./subscription";
import type { UsageResult } from "./summary";
import {
  acquireLock,
  cohortId,
  cohortPaths,
  COHORT_ID_PATTERN,
  KEY_BYTES,
  openQueryDirectory,
  publishPeer,
  readPeer,
  removePeer,
  tryAcquireLock,
  waitFor,
  type Cohort,
} from "./query-rendezvous";
import type { UsageProviderAdapter } from "./types";

const INTERNAL_ARG = "--usage-query-worker-v4";
const COHORT_VARIABLE = "USAGE_IPC_LOCAL_COHORT";
const HANDSHAKE_TIMEOUT_MS = 2_000;
const STARTUP_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 60_000;
const CLIENT_TIMEOUT_MS = 46_000;
const MAX_ACCEPTED = 64;
const MAX_PENDING = 16;
const BUSY_POLL_MS = 25;

interface QueryObserver {
  busy?: () => void;
}

export async function queryShared(
  requests: readonly ProviderRequest[],
  directoryOverride?: string,
  observer?: QueryObserver,
): Promise<UsageResult[]> {
  const projected = requests.map(({ providerId, resolution }) => ({
    providerId,
    resolution: projectResolution(resolution),
  }));
  const { response } = await requestShared(projected, directoryOverride, observer);
  return parseResponse(response, requests);
}

export async function subscribeShared(options: AuthOptions, directoryOverride?: string) {
  const { port, response } = await requestShared(subscriptionRequest(options), directoryOverride);
  if (
    !isRecord(response) ||
    typeof response.key !== "string" ||
    !COHORT_ID_PATTERN.test(response.key) ||
    typeof response.expiresAtMs !== "number" ||
    !Number.isSafeInteger(response.expiresAtMs) ||
    response.expiresAtMs <= Date.now()
  ) {
    throw new Error("Invalid usage subscription ticket.");
  }
  return { port, key: response.key, expiresAtMs: response.expiresAtMs };
}

async function requestShared(
  request: unknown,
  directoryOverride?: string,
  observer?: QueryObserver,
) {
  try {
    const deadlineMs = performance.now() + CLIENT_TIMEOUT_MS;
    const startupDeadlineMs = performance.now() + STARTUP_TIMEOUT_MS;
    const directory = openQueryDirectory(directoryOverride);
    const id = cohortId(directory, runtimeContext());
    const paths = cohortPaths(directory, id);
    let busy = false;
    while (performance.now() < (busy ? deadlineMs : startupDeadlineMs)) {
      const admissionDeadlineMs = busy ? deadlineMs : startupDeadlineMs;
      const { peer, admission } = await submitQuery(paths, id, request, admissionDeadlineMs);
      switch (admission.status) {
        case "accepted":
          return { port: peer.port, response: await admission.result(deadlineMs) };
        case "busy":
          observer?.busy?.();
          busy = true;
          await Bun.sleep(BUSY_POLL_MS);
          break;
        case "retired":
          await waitFor(() => {
            const current = readPeer(paths.peerPath);
            return !current || !current.key.equals(peer.key) ? true : undefined;
          }, admissionDeadlineMs);
          break;
      }
    }
    throw new Error("Local query startup deadline expired.");
  } catch {
    throw new Error("Unable to receive a result from the usage query helper.");
  }
}

async function submitQuery(paths: Cohort, id: string, request: unknown, deadlineMs: number) {
  const gate = await acquireLock(paths.admissionPath, deadlineMs);
  try {
    const peer = await locatePeer(paths, id, deadlineMs);
    const handshakeDeadlineMs = Math.min(deadlineMs, performance.now() + HANDSHAKE_TIMEOUT_MS);
    const channel = await connectToPeer(peer, handshakeDeadlineMs);
    const admission = await channel.submit(request, handshakeDeadlineMs);
    return { peer, admission };
  } finally {
    gate.close();
  }
}

export function workerInvocation(argv: string[]): string | undefined {
  const id = process.env[COHORT_VARIABLE];
  if (argv.length === 1 && argv[0] === INTERNAL_ARG && id && COHORT_ID_PATTERN.test(id)) {
    return id;
  }
  return undefined;
}

export async function runQueryWorker(
  id: string,
  directoryOverride?: string,
  adapters: readonly UsageProviderAdapter[] = ADAPTERS,
  idleTimeoutMs = IDLE_TIMEOUT_MS,
): Promise<void> {
  const directory = openQueryDirectory(directoryOverride);
  const paths = cohortPaths(directory, id);
  const runtime = runtimeContext();
  if (cohortId(directory, runtime) !== id) throw new Error("Unexpected usage server context.");
  const lifetime = tryAcquireLock(paths.lifetimePath);
  if (!lifetime) return;

  const key = randomBytes(KEY_BYTES);
  const tickets = new SubscriptionTickets();
  const sockets = new Set<Socket>();
  const retirement = Promise.withResolvers<void>();
  let retiring = false;
  let active = 0;
  let subscribers = 0;
  let idleTimer = setTimeout(retire, idleTimeoutMs);

  function retire() {
    retiring = true;
    retirement.resolve();
  }

  async function track<T>(action: () => Promise<T>): Promise<T> {
    clearTimeout(idleTimer);
    active++;
    try {
      return await action();
    } finally {
      active--;
      if (active === 0) idleTimer = setTimeout(retire, idleTimeoutMs);
    }
  }

  const cache = new QueryCache(
    (request) =>
      track(async () => {
        if (runtimeContext() !== runtime)
          throw new Error("Runtime context changed before the query.");
        return queryRequestedProvider(request, adapters);
      }),
    Date.now,
    directoryOverride,
  );

  let accepted = 0;
  function admit(request: unknown) {
    if (retiring) return "retired";
    if (accepted >= MAX_ACCEPTED) return "busy";
    return track(async () => {
      if (isSubscriptionRequest(request)) return tickets.issue(request);
      const requests = parseRequest(request);
      accepted++;
      try {
        return await cache.queryAll(requests);
      } finally {
        accepted--;
      }
    });
  }

  const server = createServer((socket) => {
    if (sockets.size >= MAX_ACCEPTED + MAX_PENDING + subscribers) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void serveLocalQuery(socket, key, performance.now() + HANDSHAKE_TIMEOUT_MS, admit, (nonce) => {
      const ticket = tickets.consume(nonce);
      if (!ticket || retiring) return false;
      subscribers++;
      void track(() => streamUsage(socket, ticket, adapters, cache, directoryOverride))
        .catch(() => socket.destroy())
        .finally(() => {
          subscribers--;
        });
      return true;
    });
  });

  let gate: ReturnType<typeof tryAcquireLock>;
  try {
    const listening = once(server, "listening");
    server.listen(0, LOOPBACK);
    await listening;
    server.on("error", retire);
    const { port } = server.address() as AddressInfo;
    publishPeer(paths.peerPath, { key, port });
    await retirement.promise;
    gate = await acquireLock(paths.admissionPath, performance.now() + STARTUP_TIMEOUT_MS);
    removePeer(paths.peerPath);
  } finally {
    clearTimeout(idleTimer);
    server.close();
    for (const socket of sockets) socket.destroy();
    lifetime.close();
    gate?.close();
  }
}

async function locatePeer(paths: Cohort, id: string, deadlineMs: number) {
  const vacant = tryAcquireLock(paths.lifetimePath);
  if (vacant) {
    try {
      removePeer(paths.peerPath);
    } finally {
      vacant.close();
    }
    await startWorker(id);
  }
  return waitFor(() => readPeer(paths.peerPath), deadlineMs);
}

async function startWorker(id: string): Promise<void> {
  const args = isCompiled() ? [] : ["--no-env-file", ...networkFlags(), Bun.main];
  const excluded = new Set([COHORT_VARIABLE, ...Object.values(PROVIDER_ENV_VARS)]);
  if (!isCompiled()) excluded.add("BUN_OPTIONS");
  const env: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !excluded.has(name.toUpperCase())),
  );
  env[COHORT_VARIABLE] = id;
  const child = spawn(process.execPath, [...args, INTERNAL_ARG], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
    env,
  });
  await once(child, "spawn");
  child.unref();
}

function parseRequest(request: unknown): ProviderRequest[] {
  if (!Array.isArray(request) || request.length === 0 || request.length > ADAPTERS.length) {
    throw new Error("Invalid local query request.");
  }
  let previousProviderIndex = -1;
  for (const item of request) {
    if (
      !isRecord(item) ||
      typeof item.providerId !== "string" ||
      !isResolution(item.resolution, item.providerId)
    ) {
      throw new Error("Invalid local query provider request.");
    }
    const adapter = adapterForProvider(item.providerId);
    const index = adapter ? ADAPTERS.indexOf(adapter) : -1;
    if (index <= previousProviderIndex) throw new Error("Invalid local query provider order.");
    previousProviderIndex = index;
  }
  return request as ProviderRequest[];
}

function isResolution(value: unknown, providerId: string): value is AuthResolution {
  if (!isRecord(value)) return false;
  if (value.status === "unavailable") return typeof value.message === "string";
  if (providerId === "openai") {
    const auth = value.auth;
    return (
      value.status === "resolved" &&
      value.type === "session" &&
      typeof value.creditHomeDir === "string" &&
      isSubscriptionRequest({ homeDir: value.creditHomeDir, variables: {} }) &&
      Number.isFinite(value.expiresAtMs) &&
      isRecord(auth) &&
      typeof auth.creditSession === "string" &&
      /^[0-9a-f]{64}$/.test(auth.creditSession) &&
      isRecord(auth.headers) &&
      Object.keys(auth.headers).length === 0 &&
      Array.isArray(auth.secrets) &&
      auth.secrets.length === 0
    );
  }
  if (value.status !== "resolved" || (value.type !== "api_key" && value.type !== "oauth"))
    return false;
  if (
    value.type === "oauth" ? !Number.isFinite(value.expiresAtMs) : value.expiresAtMs !== undefined
  )
    return false;
  const auth = value.auth;
  if (!isRecord(auth) || !isRecord(auth.headers) || !Array.isArray(auth.secrets)) return false;
  return (
    (auth.apiKey === undefined || typeof auth.apiKey === "string") &&
    Object.entries(auth.headers).every(
      ([key, header]) =>
        (key === "Authorization" || key === "ChatGPT-Account-Id") && typeof header === "string",
    ) &&
    typeof auth.headers.Authorization === "string" &&
    auth.secrets.length <= 4 &&
    auth.secrets.every((secret: unknown) => typeof secret === "string")
  );
}

function parseResponse(response: unknown, requests: readonly ProviderRequest[]): UsageResult[] {
  if (
    !Array.isArray(response) ||
    response.length !== requests.length ||
    !response.every(isUsageResult) ||
    response.some((row, index) => row.provider !== requests[index]?.providerId)
  ) {
    throw new Error("Invalid local query response.");
  }
  return response;
}

function isUsageResult(row: unknown): row is UsageResult {
  if (!isRecord(row) || typeof row.provider !== "string") return false;
  if (row.status !== "ready" && row.status !== "auth-unavailable" && row.status !== "query-failed")
    return false;
  const values = [row.short, row.long, row.shortResetsAt, row.longResetsAt, row.longWindowMinutes];
  return (
    Object.keys(row).length === 7 &&
    values.every((value) => value === null || (typeof value === "number" && Number.isFinite(value)))
  );
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
