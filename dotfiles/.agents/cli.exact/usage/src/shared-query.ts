import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { ADAPTERS, adapterForProvider } from "./adapters";
import { authAt, PROVIDER_ENV_VARS, type AuthResolution } from "./auth";
import { MAX_SUCCESS_BODY_BYTES } from "./http";
import { connectToPeer, LOOPBACK, serveLocalQuery } from "./local-channel";
import { queryProviders } from "./query";
import { queryBatch } from "./query-batch";
import { isCompiled, networkFlags, runtimeContext } from "./runtime-context";
import { summarizeResult, type UsageResult } from "./summary";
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

const INTERNAL_ARG = "--usage-query-worker-v3";
const COHORT_VARIABLE = "USAGE_IPC_LOCAL_COHORT";
const HANDSHAKE_TIMEOUT_MS = 2_000;
const STARTUP_TIMEOUT_MS = 10_000;
const UNUSED_WORKER_TIMEOUT_MS = 5_000;
const WORKER_TIMEOUT_MS = 40_000;
const CLIENT_TIMEOUT_MS = 46_000;
const MAX_ACCEPTED = 64;
const MAX_PENDING = 16;
const BUSY_POLL_MS = 25;

export interface ProviderRequest {
  providerId: string;
  resolution: AuthResolution;
}

interface QueryObserver {
  settled?: () => void;
  accepted?: () => void;
  busy?: () => void;
}

export async function queryShared(
  requests: readonly ProviderRequest[],
  directoryOverride?: string,
  observer?: QueryObserver,
): Promise<UsageResult[]> {
  try {
    const deadlineMs = performance.now() + CLIENT_TIMEOUT_MS;
    const startupDeadlineMs = performance.now() + STARTUP_TIMEOUT_MS;
    const directory = openQueryDirectory(directoryOverride);
    const runtime = runtimeContext();
    let busy = false;
    while (performance.now() < (busy ? deadlineMs : startupDeadlineMs)) {
      const nowMs = Date.now();
      const resolved = requests.map(({ providerId, resolution }) => ({
        providerId,
        resolution: projectResolution(authAt(resolution, nowMs)),
      }));
      const id = requestCohort(directory, runtime, resolved);
      const paths = cohortPaths(directory, id);
      const admissionDeadlineMs = busy ? deadlineMs : startupDeadlineMs;
      const { peer, admission } = await submitQuery(paths, id, resolved, admissionDeadlineMs);
      switch (admission.status) {
        case "accepted":
          observer?.accepted?.();
          return parseResponse(await admission.result(deadlineMs), resolved);
        case "expired":
          if (resolved.every(({ resolution }) => authAt(resolution, Date.now()) === resolution)) {
            throw new Error("Unexpected expiration reported by the query helper.");
          }
          break;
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

async function submitQuery(
  paths: Cohort,
  id: string,
  requests: readonly ProviderRequest[],
  deadlineMs: number,
) {
  const gate = await acquireLock(paths.admissionPath, deadlineMs);
  try {
    const peer = await locatePeer(paths, id, deadlineMs);
    const handshakeDeadlineMs = Math.min(deadlineMs, performance.now() + HANDSHAKE_TIMEOUT_MS);
    const channel = await connectToPeer(peer, handshakeDeadlineMs);
    const admission = await channel.submit(requests, handshakeDeadlineMs);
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
  observer?: QueryObserver,
): Promise<void> {
  const directory = openQueryDirectory(directoryOverride);
  const paths = cohortPaths(directory, id);
  const runtime = runtimeContext();
  let lifetime = tryAcquireLock(paths.lifetimePath);
  if (!lifetime) return;

  const key = randomBytes(KEY_BYTES);
  const sockets = new Set<Socket>();
  const retirement = Promise.withResolvers<boolean>();
  const workerDeadlineMs = performance.now() + WORKER_TIMEOUT_MS;
  const hardStop = setTimeout(() => {
    for (const socket of sockets) socket.destroy();
    retirement.resolve(false);
  }, WORKER_TIMEOUT_MS);
  let acceptedSockets = 0;
  let retiring = false;
  let expiryTimer = setTimeout(retire, UNUSED_WORKER_TIMEOUT_MS);
  function retire() {
    retiring = true;
    retirement.resolve(true);
  }
  function scheduleRetirement(expiresAtMs: number) {
    observer?.settled?.();
    scheduleExpiry(expiresAtMs);
  }
  function scheduleExpiry(expiresAtMs: number) {
    const remainingMs = Math.ceil(expiresAtMs - performance.now());
    if (remainingMs <= 0) retire();
    else expiryTimer = setTimeout(() => scheduleExpiry(expiresAtMs), remainingMs);
  }
  const batch = queryBatch((requests: ProviderRequest[]) => {
    if (runtimeContext() !== runtime) throw new Error("Runtime context changed before the query.");
    clearTimeout(expiryTimer);
    return queryRequestedProviders(requests, adapters);
  }, scheduleRetirement);
  const server = createServer((socket) => {
    if (sockets.size >= MAX_ACCEPTED + MAX_PENDING) {
      socket.destroy();
      return;
    }
    let accepted = false;
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      if (accepted) acceptedSockets -= 1;
    });
    void serveLocalQuery(socket, key, performance.now() + HANDSHAKE_TIMEOUT_MS, (unsafeRequest) => {
      const requests = parseRequest(unsafeRequest);
      if (requestCohort(directory, runtime, requests) !== id) {
        throw new Error("Local query context does not match the helper.");
      }
      if (retiring) return "retired";
      const nowMs = Date.now();
      if (requests.some(({ resolution }) => authAt(resolution, nowMs) !== resolution))
        return "expired";
      if (acceptedSockets >= MAX_ACCEPTED) return "busy";
      const result = batch.accept(requests);
      if (result === "retired") return result;
      accepted = true;
      acceptedSockets += 1;
      return result;
    });
  });
  let draining: Promise<void> | undefined;
  function stopAccepting(): Promise<void> {
    draining ??= new Promise<void>((done) => server.close(() => done()));
    return draining;
  }

  try {
    const listening = once(server, "listening");
    server.listen(0, LOOPBACK);
    await listening;
    server.on("error", () => retirement.resolve(false));
    const { port } = server.address() as AddressInfo;
    publishPeer(paths.peerPath, { key, port });
    if (await retirement.promise) {
      const gate = await acquireLock(paths.admissionPath, workerDeadlineMs);
      try {
        stopAccepting();
        removePeer(paths.peerPath);
        lifetime.close();
        lifetime = undefined;
      } finally {
        gate.close();
      }
    }
  } finally {
    const closed = stopAccepting();
    lifetime?.close();
    clearTimeout(expiryTimer);
    await closed;
    clearTimeout(hardStop);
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

function projectResolution(resolution: AuthResolution): AuthResolution {
  if (resolution.status !== "resolved") return resolution;
  const { auth } = resolution;
  return {
    ...resolution,
    auth: {
      ...auth,
      secrets: auth.secrets.filter((secret) => secret.length <= MAX_SUCCESS_BODY_BYTES),
    },
  };
}

function requestCohort(
  directory: string,
  runtime: string,
  requests: readonly ProviderRequest[],
): string {
  return cohortId(directory, JSON.stringify([runtime, requests]));
}

export async function queryRequestedProviders(
  requests: readonly ProviderRequest[],
  adapters: readonly UsageProviderAdapter[],
  now: () => number = Date.now,
): Promise<UsageResult[]> {
  const resolutions = new Map(
    requests.map(({ providerId, resolution }) => [providerId, resolution]),
  );
  const states = await queryProviders(
    adapters.filter(({ id }) => resolutions.has(id)),
    {
      resolveAuth: (id) => resolutions.get(id)!,
      displayState: () => "configured",
      authClock: now,
    },
  );
  return states.map(summarizeResult);
}

function parseRequest(request: unknown): ProviderRequest[] {
  if (!Array.isArray(request) || request.length === 0 || request.length > ADAPTERS.length) {
    throw new Error("Invalid local query request.");
  }
  let previousProviderIndex = -1;
  for (const item of request) {
    if (!isRecord(item) || typeof item.providerId !== "string" || !isResolution(item.resolution)) {
      throw new Error("Invalid local query provider request.");
    }
    const adapter = adapterForProvider(item.providerId);
    const index = adapter ? ADAPTERS.indexOf(adapter) : -1;
    if (index <= previousProviderIndex) throw new Error("Invalid local query provider order.");
    previousProviderIndex = index;
  }
  return request as ProviderRequest[];
}

function isResolution(value: unknown): value is AuthResolution {
  if (!isRecord(value)) return false;
  if (value.status === "unavailable") return typeof value.message === "string";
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
