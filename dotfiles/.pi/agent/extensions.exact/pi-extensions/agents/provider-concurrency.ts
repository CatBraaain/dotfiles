import { once } from "node:events";
import { realpathSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { userInfo } from "node:os";
import { resolve } from "node:path";

export interface ConcurrencySlot {
  readonly provider: string;
  release(): void;
}

export interface ProviderSlotStore {
  hasFreeSlot(provider: string, limit: number): Promise<boolean>;
  acquire(provider: string, limit: number, signal?: AbortSignal): Promise<ConcurrencySlot>;
  close(): void;
}

const LOOPBACK_HOST = "127.0.0.1";
const FIRST_SLOT_PORT = 61_000;
const SLOT_PORT_COUNT = 4_536;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_RETRY_LIMIT = 3;
const PROBE_RETRY_MIN_MS = 10;
const PROBE_RETRY_MAX_MS = 20;
const POLL_MIN_MS = 50;
const POLL_MAX_MS = 200;
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

type Release = () => void;
type SlotBinding = { release: Release };
type SlotResult = SlotBinding | "held" | "unavailable";
type ListenResult = SlotBinding | "address-in-use" | "retryable" | "unavailable";
type ProbeResult = "held" | "refused" | "retryable" | "unavailable";

export function providerSlotStoreScope(configPath: string): string {
  try {
    return realpathSync.native(configPath);
  } catch {
    try {
      return realpathSync(configPath);
    } catch {
      return resolve(configPath);
    }
  }
}

export function slotPort(scope: string, provider: string, index: number): number {
  const owner = process.getuid?.() ?? userInfo().username;
  return FIRST_SLOT_PORT + (fnv1a32(`${scope}\0${owner}\0${provider}\0${index}`) % SLOT_PORT_COUNT);
}

export function openProviderSlotStore(scope: string): ProviderSlotStore {
  const lifetime = new AbortController();
  const releases = new Set<Release>();
  const scopeHash = fnv1a32(scope).toString(16);

  async function scan(
    provider: string,
    limit: number,
    signal: AbortSignal,
  ): Promise<ConcurrencySlot | undefined> {
    let unavailable: { index: number; port: number } | undefined;
    for (let index = 0; index < limit; index++) {
      signal.throwIfAborted();
      const port = slotPort(scope, provider, index);
      const handshake = Buffer.from(`dotfiles-pi-slot v1 ${scopeHash} ${provider} ${index}\n`);
      const result = await trySlot(port, handshake, signal);
      if (typeof result === "object") {
        const releaseListener = result.release;
        function release(): void {
          if (releases.delete(release)) releaseListener();
        }
        if (signal.aborted) {
          releaseListener();
          signal.throwIfAborted();
        }
        releases.add(release);
        return { provider, release };
      }
      signal.throwIfAborted();
      if (result === "unavailable") unavailable ??= { index, port };
    }
    if (unavailable !== undefined) {
      const { index, port } = unavailable;
      throw new Error(
        `provider slot store: slot ${index} of ${provider} is occupied by another application (port ${port})`,
      );
    }
  }

  return {
    async hasFreeSlot(provider, limit) {
      assertLimit(limit);
      const slot = await scan(provider, limit, lifetime.signal);
      slot?.release();
      lifetime.signal.throwIfAborted();
      return slot !== undefined;
    },
    async acquire(provider, limit, signal) {
      assertLimit(limit);
      const stop =
        signal === undefined ? lifetime.signal : AbortSignal.any([signal, lifetime.signal]);
      for (;;) {
        const slot = await scan(provider, limit, stop);
        if (stop.aborted) {
          slot?.release();
          stop.throwIfAborted();
        }
        if (slot !== undefined) return slot;
        await waitWithJitter(stop, POLL_MIN_MS, POLL_MAX_MS);
      }
    },
    close() {
      if (lifetime.signal.aborted) return;
      lifetime.abort(new Error("provider slot store: store is closed"));
      for (const release of releases) release();
    },
  };
}

async function trySlot(port: number, handshake: Buffer, signal: AbortSignal): Promise<SlotResult> {
  for (let retries = 0; ; retries++) {
    const first = await listenAndProbe(port, handshake, signal);
    const result = first === "refused" ? await listenAndProbe(port, handshake, signal) : first;
    if (result !== "refused" && result !== "retryable") return result;
    if (retries === PROBE_RETRY_LIMIT) return "unavailable";
    await waitWithJitter(signal, PROBE_RETRY_MIN_MS, PROBE_RETRY_MAX_MS);
  }
}

async function listenAndProbe(
  port: number,
  handshake: Buffer,
  signal: AbortSignal,
): Promise<SlotBinding | ProbeResult> {
  signal.throwIfAborted();
  const result = await listenForSlot(port, handshake);
  return result === "address-in-use" ? probeSlot(port, handshake, signal) : result;
}

async function listenForSlot(port: number, handshake: Buffer): Promise<ListenResult> {
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (!server.listening) {
      socket.destroy();
      return;
    }
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
    socket.end(handshake);
  });
  try {
    server.listen({ host: LOOPBACK_HOST, port, exclusive: true });
    await once(server, "listening");
  } catch (error) {
    switch (errorCode(error)) {
      case "EADDRINUSE":
        return "address-in-use";
      case "ECONNREFUSED":
      case "ECONNRESET":
      case "ECONNABORTED":
      case "ENETRESET":
      case "EPIPE":
      case "ETIMEDOUT":
        return "retryable";
      default:
        return "unavailable";
    }
  }
  server.on("error", () => undefined);
  return {
    release() {
      server.close();
      for (const socket of connections) socket.destroy();
    },
  };
}

async function probeSlot(
  port: number,
  handshake: Buffer,
  signal: AbortSignal,
): Promise<ProbeResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: LOOPBACK_HOST, port });
    const timer = setTimeout(() => finish("retryable"), PROBE_TIMEOUT_MS);
    let matched = 0;
    function cleanup(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      socket.destroy();
    }
    function finish(result: ProbeResult): void {
      cleanup();
      resolve(result);
    }
    function abort(): void {
      cleanup();
      reject(signal.reason);
    }
    socket.on("data", (chunk: Buffer) => {
      const end = Math.min(matched + chunk.length, handshake.length);
      if (!chunk.subarray(0, end - matched).equals(handshake.subarray(matched, end))) {
        finish("unavailable");
        return;
      }
      matched = end;
      if (matched === handshake.length) finish("held");
    });
    socket.once("error", (error) => {
      finish(errorCode(error) === "ECONNREFUSED" ? "refused" : "retryable");
    });
    socket.once("close", () => finish(matched === 0 ? "retryable" : "unavailable"));
    signal.addEventListener("abort", abort, { once: true });
  });
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

function fnv1a32(text: string): number {
  let hash = FNV_OFFSET_BASIS;
  for (const byte of Buffer.from(text)) hash = Math.imul(hash ^ byte, FNV_PRIME);
  return hash >>> 0;
}

function assertLimit(limit: number): void {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError(`limit must be a positive safe integer, got ${limit}`);
  }
}

function waitWithJitter(signal: AbortSignal, minMs: number, maxMs: number): Promise<void> {
  const delayMs = minMs + Math.random() * (maxMs - minMs);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delayMs);
    function abort(): void {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}
