import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it, jest } from "bun:test";
import {
  openProviderSlotStore,
  providerSlotStoreScope,
  slotPort,
  type ConcurrencySlot,
  type ProviderSlotStore,
} from "./provider-concurrency.ts";

const FIXTURE_PATH = fileURLToPath(new URL("./provider-concurrency.fixture.ts", import.meta.url));
const LOOPBACK_HOST = "127.0.0.1";
const POLL_WINDOW_MS = 250;
const PROBE_TIMEOUT_MS = 2_000;
const PROBE_RETRY_WINDOW_MS = 20;
const CHILD_TIMEOUT_MS = 8_000;
const SEARCH_LIMIT = 65_536;
const POLL_OBSERVATION_TURNS = 1_000;
const deferToNetwork = globalThis.setImmediate;
const stores = new Set<ProviderSlotStore>();
const stopServers = new Set<() => Promise<void>>();

function newScope(): string {
  return providerSlotStoreScope(join(tmpdir(), `provider-slots-${randomUUID()}`, "agents.yaml"));
}

function testSlots(limit = 1) {
  const provider = `test-${randomUUID()}`;
  for (;;) {
    const scope = newScope();
    const ports = Array.from({ length: limit }, (_, index) => slotPort(scope, provider, index));
    if (new Set(ports).size === limit) return { scope, provider, ports };
  }
}

function openStore(scope: string): ProviderSlotStore {
  const store = openProviderSlotStore(scope);
  stores.add(store);
  return store;
}

function trackAcquire(pending: Promise<ConcurrencySlot>) {
  let slot: ConcurrencySlot | undefined;
  void pending.then(
    (acquired) => {
      slot = acquired;
    },
    () => undefined,
  );
  return {
    pending,
    get slot() {
      return slot;
    },
  };
}

function usePollClock() {
  jest.useFakeTimers();
  const timers = jest.spyOn(globalThis, "setTimeout");
  function countScheduledPolls(): number {
    return timers.mock.calls.filter(([, ms]) => ms !== PROBE_TIMEOUT_MS).length;
  }
  return {
    async observeScheduledPolls(expected: number): Promise<number> {
      for (let turn = 0; turn < POLL_OBSERVATION_TURNS; turn++) {
        const count = countScheduledPolls();
        if (count >= expected) return count;
        await new Promise<void>((resolve) => deferToNetwork(resolve));
      }
      return countScheduledPolls();
    },
    advance(delayMs = POLL_WINDOW_MS) {
      timers.mockClear();
      jest.advanceTimersByTime(delayMs);
    },
    restore() {
      timers.mockRestore();
      jest.useRealTimers();
    },
  };
}

function unavailableSlot(provider: string, port: number, index = 0): { message: string } {
  return {
    message: `provider slot store: slot ${index} of ${provider} is occupied by another application (port ${port})`,
  };
}

async function serveOn(port: number, onConnection: (socket: Socket) => void) {
  const connections = new Set<Socket>();
  const server = createServer((socket) => {
    connections.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => connections.delete(socket));
    onConnection(socket);
  });
  server.listen({ host: LOOPBACK_HOST, port, exclusive: true });
  await once(server, "listening");
  async function stop(): Promise<void> {
    if (!stopServers.delete(stop)) return;
    const closed = once(server, "close");
    server.close();
    for (const socket of connections) socket.destroy();
    await closed;
  }
  stopServers.add(stop);
  return { server, stop };
}

async function connect(port: number): Promise<void> {
  const socket = createConnection({ host: LOOPBACK_HOST, port });
  try {
    await once(socket, "connect");
  } finally {
    socket.destroy();
  }
}

function launchSlotChild(
  command: string,
  scope: string,
  provider: string,
  startMode: "immediate" | "gated" = "immediate",
) {
  const args = [FIXTURE_PATH, scope, provider, "1"];
  if (startMode === "gated") args.push("--wait-for-start");
  const child = spawn(command, args, {
    stdio: [startMode === "gated" ? "pipe" : "ignore", "pipe", "inherit"],
    timeout: CHILD_TIMEOUT_MS,
    killSignal: "SIGKILL",
    windowsHide: true,
  });
  const exited = once(child, "close");
  void exited.catch(() => undefined);
  assert.ok(child.stdout);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  return {
    async readLine(): Promise<string> {
      const line = await lines.next();
      if (line.done) {
        const [code, signal] = await exited;
        throw new Error(`slot child exited before sending its next message (${code ?? signal})`);
      }
      return line.value;
    },
    start() {
      assert.ok(child.stdin);
      child.stdin.end("acquire\n");
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    },
  };
}

function directorySymlinkSkipReason(): string | undefined {
  const directory = mkdtempSync(join(tmpdir(), "provider-slot-symlink-"));
  try {
    symlinkSync(directory, join(directory, "alias"), "dir");
  } catch (error) {
    return `cannot create a directory symlink: ${error instanceof Error ? error.message : error}`;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

afterEach(async () => {
  for (const store of stores) store.close();
  stores.clear();
  await Promise.all(Array.from(stopServers, (stop) => stop()));
  stopServers.clear();
});

describe("provider slot store", () => {
  it("falls back to an absolute path without creating files or directories", async () => {
    const { scope, provider } = testSlots();
    const relativeConfigPath = relative(process.cwd(), scope);
    assert.equal(providerSlotStoreScope(relativeConfigPath), resolve(relativeConfigPath));
    const slot = await openStore(scope).acquire(provider, 1);
    assert.equal(slot.provider, provider);
    slot.release();
    assert.equal(existsSync(dirname(scope)), false);
  });

  const symlinkTitle = "shares scope and slot ports across aliases of the same agents.yaml";
  const skipReason = directorySymlinkSkipReason();
  if (skipReason !== undefined) {
    it.skip(`${symlinkTitle} (${skipReason})`, () => {});
  } else {
    it(symlinkTitle, () => {
      const directory = mkdtempSync(join(tmpdir(), "provider-slot-config-"));
      try {
        const target = join(directory, "target");
        const alias = join(directory, "alias");
        const configPath = join(target, "agents.yaml");
        mkdirSync(join(target, "child"), { recursive: true });
        writeFileSync(configPath, "{}\n");
        symlinkSync(target, alias, "dir");

        const aliasConfigPath = join(alias, "agents.yaml");
        const relativeChild = relative(process.cwd(), join(alias, "child"));
        const aliasedPaths = [aliasConfigPath, `${relativeChild}${sep}..${sep}agents.yaml`];
        const expectedScope = providerSlotStoreScope(configPath);
        const provider = `test-${randomUUID()}`;
        const expectedPort = slotPort(expectedScope, provider, 0);
        for (const path of aliasedPaths) {
          const scope = providerSlotStoreScope(path);
          assert.equal(scope, expectedScope);
          assert.equal(slotPort(scope, provider, 0), expectedPort);
        }

        const expectedFallbackScope = realpathSync(configPath);
        const nativeRealpath = jest.spyOn(realpathSync, "native").mockImplementation(() => {
          throw new Error("native realpath unavailable");
        });
        try {
          assert.equal(providerSlotStoreScope(aliasConfigPath), expectedFallbackScope);
        } finally {
          nativeRealpath.mockRestore();
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }

  it("reserves up to the limit and waits for a release beyond it", async () => {
    const { scope, provider } = testSlots(2);
    const store = openStore(scope);
    assert.equal(await store.hasFreeSlot(provider, 2), true);
    const first = await store.acquire(provider, 2);
    const second = await store.acquire(provider, 2);
    assert.equal(await store.hasFreeSlot(provider, 2), false);

    const clock = usePollClock();
    try {
      const third = trackAcquire(store.acquire(provider, 2));
      assert.equal(await clock.observeScheduledPolls(1), 1);
      assert.equal(third.slot, undefined);

      first.release();
      clock.advance();
      const next = await third.pending;
      assert.equal(await store.hasFreeSlot(provider, 2), false);
      second.release();
      next.release();
      assert.equal(await store.hasFreeSlot(provider, 2), true);
    } finally {
      clock.restore();
    }
  });

  it("gives the last slot to only one of three competing stores at a time", async () => {
    const { scope, provider } = testSlots();
    const clock = usePollClock();
    try {
      let held = 0;
      let peakHeld = 0;
      const contenders = new Map(
        Array.from({ length: 3 }, (_, index) => {
          const pending = openStore(scope)
            .acquire(provider, 1)
            .then((slot) => {
              held += 1;
              peakHeld = Math.max(peakHeld, held);
              return { index, slot };
            });
          return [index, pending] as const;
        }),
      );

      while (contenders.size > 0) {
        const { index, slot } = await Promise.race(contenders.values());
        contenders.delete(index);
        assert.equal(await clock.observeScheduledPolls(contenders.size), contenders.size);
        assert.equal(jest.getTimerCount(), contenders.size);
        assert.equal(held, 1);
        held -= 1;
        slot.release();
        clock.advance();
      }
      assert.equal(peakHeld, 1);
      assert.equal(await openStore(scope).hasFreeSlot(provider, 1), true);
    } finally {
      clock.restore();
    }
  });

  it("rejects with the abort reason while waiting and leaves no listener after release", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    const holder = openStore(scope);
    const waiter = openStore(scope);
    const held = await holder.acquire(provider, 1);
    const clock = usePollClock();
    try {
      const controller = new AbortController();
      const reason = new Error("stop waiting");
      const waiting = waiter.acquire(provider, 1, controller.signal);
      const rejected = assert.rejects(waiting, (error: unknown) => error === reason);
      assert.equal(await clock.observeScheduledPolls(1), 1);
      assert.equal(jest.getTimerCount(), 1);
      controller.abort(reason);
      await rejected;
      assert.equal(jest.getTimerCount(), 0);
    } finally {
      clock.restore();
    }
    assert.equal(await holder.hasFreeSlot(provider, 1), false);
    held.release();
    await assert.rejects(connect(port), { code: "ECONNREFUSED" });
  });

  it("rejects an immediate abort without leaving a pending listener", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    const controller = new AbortController();
    const pending = openStore(scope).acquire(provider, 1, controller.signal);
    const reason = new Error("abort during listen");
    controller.abort(reason);
    await assert.rejects(pending, (error: unknown) => error === reason);
    await assert.rejects(connect(port), { code: "ECONNREFUSED" });
  });

  it("releases idempotently without closing the next holder", async () => {
    const { scope, provider } = testSlots();
    const firstStore = openStore(scope);
    const nextStore = openStore(scope);
    const first = await firstStore.acquire(provider, 1);
    first.release();
    const next = await nextStore.acquire(provider, 1);
    first.release();
    assert.equal(await firstStore.hasFreeSlot(provider, 1), false);
    next.release();
    assert.equal(await firstStore.hasFreeSlot(provider, 1), true);
  });

  it("releases held slots on close and rejects future requests", async () => {
    const { scope, provider, ports } = testSlots(2);
    const store = openStore(scope);
    await store.acquire(provider, 2);
    await store.acquire(provider, 2);
    store.close();
    const closed = { message: "provider slot store: store is closed" };
    await assert.rejects(store.acquire(provider, 2), closed);
    await assert.rejects(store.hasFreeSlot(provider, 2), closed);
    for (const port of ports) await assert.rejects(connect(port), { code: "ECONNREFUSED" });
  });

  it("does not hand out a reservation after close races with acquire", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    const store = openStore(scope);
    const pending = store.acquire(provider, 1);
    store.close();
    await assert.rejects(pending, { message: "provider slot store: store is closed" });
    await assert.rejects(connect(port), { code: "ECONNREFUSED" });
  });

  it("rejects when a plain TCP server occupies the only slot", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    await serveOn(port, (socket) => socket.end("other service\n"));
    const store = openStore(scope);
    await assert.rejects(store.hasFreeSlot(provider, 1), unavailableSlot(provider, port));
    await assert.rejects(store.acquire(provider, 1), unavailableSlot(provider, port));
  });

  it("uses a different free slot but rejects when only held or foreign slots remain", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots(2);
    assert.ok(port !== undefined);
    await serveOn(port, (socket) => socket.end("other service\n"));
    const store = openStore(scope);
    assert.equal(await store.hasFreeSlot(provider, 2), true);
    await store.acquire(provider, 2);
    await assert.rejects(store.hasFreeSlot(provider, 2), unavailableSlot(provider, port));
    await assert.rejects(store.acquire(provider, 2), unavailableSlot(provider, port));
  });

  it("shares no capacity between scopes with different slot ports", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    let otherScope = newScope();
    while (slotPort(otherScope, provider, 0) === port) otherScope = newScope();
    await openStore(scope).acquire(provider, 1);
    const otherStore = openStore(otherScope);
    assert.equal(await otherStore.hasFreeSlot(provider, 1), true);
    const independent = await otherStore.acquire(provider, 1);
    assert.equal(independent.provider, provider);
  });

  it("rejects a port collision with a listener serving a different scope", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    let collidingScope: string | undefined;
    for (let index = 0; index < SEARCH_LIMIT; index++) {
      const candidate = `${scope}-${index}`;
      if (slotPort(candidate, provider, 0) === port) {
        collidingScope = candidate;
        break;
      }
    }
    assert.ok(collidingScope, "expected a different scope mapping to the same port");
    await openStore(collidingScope).acquire(provider, 1);
    const store = openStore(scope);
    await assert.rejects(store.hasFreeSlot(provider, 1), unavailableSlot(provider, port));
    await assert.rejects(store.acquire(provider, 1), unavailableSlot(provider, port));
  });

  it("rejects limits that are not positive safe integers", async () => {
    const { scope, provider } = testSlots();
    const store = openStore(scope);
    for (const limit of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(store.acquire(provider, limit), RangeError);
      await assert.rejects(store.hasFreeSlot(provider, limit), RangeError);
    }
    assert.equal(await store.hasFreeSlot(provider, Number.MAX_SAFE_INTEGER), true);
  });
});

describe("probe retries and cleanup", () => {
  it("acquires the slot when the listener closes during a probe", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    const { server, stop } = await serveOn(port, (socket) => socket.resume());
    const clock = usePollClock();
    try {
      const connected = once(server, "connection");
      const { pending } = trackAcquire(openStore(scope).acquire(provider, 1));
      await connected;
      await stop();
      assert.equal(await clock.observeScheduledPolls(1), 1);
      assert.equal(jest.getTimerCount(), 1);
      clock.advance(PROBE_RETRY_WINDOW_MS);
      const slot = await pending;
      slot.release();
      assert.equal(jest.getTimerCount(), 0);
    } finally {
      clock.restore();
    }
  });

  for (const { description, method, disconnect } of [
    {
      description: "resets the connection",
      method: "acquire",
      disconnect: (socket: Socket) => socket.resetAndDestroy(),
    },
    {
      description: "disconnects without replying",
      method: "hasFreeSlot",
      disconnect: (socket: Socket) => socket.end(),
    },
  ] as const) {
    it(`rejects after three retries when the peer repeatedly ${description}`, async () => {
      const {
        scope,
        provider,
        ports: [port],
      } = testSlots();
      assert.ok(port !== undefined);
      let probeCount = 0;
      await serveOn(port, (socket) => {
        probeCount += 1;
        disconnect(socket);
      });
      const clock = usePollClock();
      try {
        const store = openStore(scope);
        const rejected = assert.rejects(
          store[method](provider, 1),
          unavailableSlot(provider, port),
        );
        for (const expectedProbes of [1, 2, 3]) {
          assert.equal(await clock.observeScheduledPolls(1), 1);
          assert.equal(probeCount, expectedProbes);
          clock.advance(PROBE_RETRY_WINDOW_MS);
        }
        await rejected;
        assert.equal(probeCount, 4);
        assert.equal(jest.getTimerCount(), 0);
      } finally {
        clock.restore();
      }
    });
  }

  it("destroys a timed-out probe and retries on the same port", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    const { server, stop } = await serveOn(port, (socket) => socket.resume());
    const clock = usePollClock();
    try {
      const connected = once(server, "connection");
      const check = openStore(scope).hasFreeSlot(provider, 1);
      void check.catch(() => undefined);
      const [peer] = (await connected) as [Socket];
      assert.equal(jest.getTimerCount(), 1);
      const disconnected = once(peer, "close");
      clock.advance(PROBE_TIMEOUT_MS);
      await disconnected;
      assert.equal(await clock.observeScheduledPolls(1), 1);
      assert.equal(jest.getTimerCount(), 1);
      await stop();
      clock.advance(PROBE_RETRY_WINDOW_MS);
      assert.equal(await check, true);
      assert.equal(jest.getTimerCount(), 0);
    } finally {
      clock.restore();
    }
  });

  it("clears the retry timer when acquisition is aborted during the retry delay", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    let probeCount = 0;
    await serveOn(port, (socket) => {
      probeCount += 1;
      socket.end();
    });
    const clock = usePollClock();
    try {
      const controller = new AbortController();
      const reason = new Error("stop retrying");
      const pending = openStore(scope).acquire(provider, 1, controller.signal);
      const rejected = assert.rejects(pending, (error: unknown) => error === reason);
      assert.equal(await clock.observeScheduledPolls(1), 1);
      controller.abort(reason);
      await rejected;
      assert.equal(jest.getTimerCount(), 0);
      assert.equal(probeCount, 1);
    } finally {
      clock.restore();
    }
  });

  it("cancels an in-flight probe when acquisition is aborted", async () => {
    const {
      scope,
      provider,
      ports: [port],
    } = testSlots();
    assert.ok(port !== undefined);
    const { server } = await serveOn(port, (socket) => socket.resume());
    jest.useFakeTimers();
    try {
      const connected = once(server, "connection");
      const controller = new AbortController();
      const reason = new Error("stop probing");
      const pending = openStore(scope).acquire(provider, 1, controller.signal);
      const rejected = assert.rejects(pending, (error: unknown) => error === reason);
      const [peer] = (await connected) as [Socket];
      const disconnected = once(peer, "close");
      controller.abort(reason);
      await rejected;
      assert.equal(jest.getTimerCount(), 0);
      await disconnected;
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("real child process", () => {
  const nodeRuntime = systemNode();
  for (const runtime of [{ name: "Bun", command: process.execPath }, nodeRuntime]) {
    const title = `reuses the slot after killing a ${runtime.name} holder`;
    if ("skipReason" in runtime) {
      it.skip(`${title} (${runtime.skipReason})`, () => {});
      continue;
    }
    it(
      title,
      async () => {
        const {
          scope,
          provider,
          ports: [port],
        } = testSlots();
        assert.ok(port !== undefined);
        const child = launchSlotChild(runtime.command, scope, provider);
        try {
          assert.equal(await child.readLine(), `acquired ${provider}`);
          const store = openStore(scope);
          assert.equal(await store.hasFreeSlot(provider, 1), false);
          await child.stop();
          await assert.rejects(connect(port), { code: "ECONNREFUSED" });
          assert.equal(await store.hasFreeSlot(provider, 1), true);
          const slot = await store.acquire(provider, 1);
          slot.release();
        } finally {
          await child.stop();
        }
      },
      CHILD_TIMEOUT_MS + 2_000,
    );
  }

  const contentionTitle =
    "lets only one of two Bun and Node contenders acquire until the holder is killed";
  if ("skipReason" in nodeRuntime) {
    it.skip(`${contentionTitle} (${nodeRuntime.skipReason})`, () => {});
  } else {
    it(
      contentionTitle,
      async () => {
        const { scope, provider } = testSlots();
        const bunChild = launchSlotChild(process.execPath, scope, provider, "gated");
        const nodeChild = launchSlotChild(nodeRuntime.command, scope, provider, "gated");
        const contenders = [bunChild, nodeChild];
        try {
          const ready = await Promise.all(contenders.map((child) => child.readLine()));
          assert.deepEqual(ready, ["ready", "ready"]);
          for (const child of contenders) child.start();
          const started = await Promise.all(contenders.map((child) => child.readLine()));
          assert.deepEqual(started, ["started", "started"]);

          const bunAcquired = bunChild.readLine();
          const nodeAcquired = nodeChild.readLine();
          const first = await Promise.race([
            bunAcquired.then((line) => ({ line, winner: bunChild, nextAcquired: nodeAcquired })),
            nodeAcquired.then((line) => ({ line, winner: nodeChild, nextAcquired: bunAcquired })),
          ]);
          assert.equal(first.line, `acquired ${provider}`);
          assert.equal(await openStore(scope).hasFreeSlot(provider, 1), false);
          const acquiredBeforeKill = await Promise.race([
            first.nextAcquired.then(() => true),
            delay(POLL_WINDOW_MS, false),
          ]);
          assert.equal(acquiredBeforeKill, false);
          await first.winner.stop();
          assert.equal(await first.nextAcquired, `acquired ${provider}`);
        } finally {
          await Promise.all(contenders.map((child) => child.stop()));
        }
      },
      CHILD_TIMEOUT_MS + 2_000,
    );
  }
});

function systemNode(): { name: string; command: string } | { name: string; skipReason: string } {
  const name = "Node";
  const probe = spawnSync("node", ["--version"], { encoding: "utf8", windowsHide: true });
  if (probe.error !== undefined) return { name, skipReason: probe.error.message };
  if (probe.status !== 0) return { name, skipReason: `node --version exited with ${probe.status}` };
  const version = probe.stdout.trim();
  const [major, minor] = version.slice(1).split(".").map(Number);
  const supportsTypeScript =
    major !== undefined &&
    minor !== undefined &&
    (major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18));
  if (!supportsTypeScript)
    return { name, skipReason: `${version} does not strip .ts types by default` };
  return { name, command: "node" };
}
