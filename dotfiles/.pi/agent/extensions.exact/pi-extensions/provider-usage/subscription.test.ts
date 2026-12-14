import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { subscribeUsage, type UsageEntry } from "./subscription.ts";

const entries = [
  {
    provider: "zai",
    short: 2,
    shortResetsAt: null,
    long: null,
    longResetsAt: null,
    longWindowMinutes: null,
  },
];

function encrypt(key: Buffer, sequence: bigint, plaintext: string | Buffer): Buffer {
  const iv = Buffer.alloc(12);
  iv.writeBigUInt64BE(sequence, 4);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([
    cipher.update(Buffer.from(plaintext)),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

function cliResult(stdout: string) {
  return { stdout, stderr: "", code: 0, killed: false, truncated: false };
}

async function openSubscription() {
  const key = randomBytes(32);
  const controller = new AbortController();
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const expiresAtMs = Date.now() + 10_000;
  const info = { port: address.port, key: key.toString("hex"), expiresAtMs };
  const calls: Parameters<ExtensionAPI["exec"]>[] = [];
  const pi: Pick<ExtensionAPI, "exec"> = {
    async exec(...args) {
      calls.push(args);
      return cliResult(JSON.stringify(info));
    },
  };
  const snapshots: UsageEntry[][] = [];
  const firstSnapshot = Promise.withResolvers<void>();
  const done = subscribeUsage(pi, controller.signal, (snapshot) => {
    snapshots.push(snapshot);
    firstSnapshot.resolve();
  });
  const [socket] = (await once(server, "connection")) as [Socket];
  server.close();
  const proof = Promise.withResolvers<Buffer>();
  let received = Buffer.alloc(0);
  socket.on("data", (data) => {
    received = Buffer.concat([received, Buffer.from(data)]);
    if (received.length >= 32) proof.resolve(received);
  });
  return {
    calls,
    key,
    expiresAtMs,
    controller,
    socket,
    done,
    snapshots,
    proof: await proof.promise,
    firstSnapshot: firstSnapshot.promise,
    close() {
      controller.abort();
      socket.destroy();
    },
  };
}

describe("usage subscription", () => {
  it("uses a single CLI handshake and authenticates split and combined frames in sequence", async () => {
    const session = await openSubscription();
    const clock = spyOn(Date, "now").mockReturnValue(session.expiresAtMs + 1);
    try {
      assert.deepEqual(session.proof, createHash("sha256").update(session.key).digest());
      assert.equal(session.calls.length, 1);
      const [command, args, options] = session.calls[0]!;
      const filename = process.platform === "win32" ? "usage.exe" : "usage";
      assert.equal(command, join(homedir(), ".agents", "cli", filename));
      assert.deepEqual(args, ["subscribe", "--json"]);
      assert.equal(options?.signal, session.controller.signal);
      const first = encrypt(session.key, 0n, JSON.stringify(entries));
      session.socket.write(first.subarray(0, 2));
      await setImmediate();
      session.socket.write(first.subarray(2, -1));
      await setImmediate();
      assert.equal(session.snapshots.length, 0);
      session.socket.write(first.subarray(-1));
      await session.firstSnapshot;
      assert.deepEqual(session.snapshots, [entries]);
      session.socket.end(
        Buffer.concat([
          encrypt(session.key, 1n, "[]"),
          encrypt(session.key, 2n, JSON.stringify(entries)),
        ]),
      );
      await session.done;
      assert.deepEqual(session.snapshots, [entries, [], entries]);
      assert.equal(session.calls.length, 1);
    } finally {
      clock.mockRestore();
      session.close();
    }
  });

  it("closes an active connection on shutdown without waiting for another frame", async () => {
    const session = await openSubscription();
    try {
      const closed = once(session.socket, "close");
      const done = Promise.allSettled([session.done]);
      session.controller.abort();
      await closed;
      await done;
      assert.deepEqual(session.snapshots, []);
    } finally {
      session.close();
    }
  });

  for (const { name, frame } of [
    { name: "missing ciphertext", frame: () => Buffer.from([0, 0, 0, 16]) },
    { name: "oversized frame", frame: () => Buffer.from([0, 8, 0, 17]) },
    { name: "truncated frame", frame: () => Buffer.from([0, 0, 0, 18, 1]) },
    { name: "wrong sequence", frame: (key: Buffer) => encrypt(key, 1n, "[]") },
    {
      name: "invalid tag",
      frame: (key: Buffer) => {
        const bytes = encrypt(key, 0n, "[]");
        bytes[bytes.length - 1] = bytes.at(-1)! ^ 1;
        return bytes;
      },
    },
    {
      name: "invalid UTF-8",
      frame: (key: Buffer) =>
        encrypt(key, 0n, Buffer.from(JSON.stringify(entries).replace("zai", "\xff"), "latin1")),
    },
    { name: "invalid JSON", frame: (key: Buffer) => encrypt(key, 0n, "[") },
    { name: "invalid entries", frame: (key: Buffer) => encrypt(key, 0n, "[{}]") },
  ]) {
    it(`rejects ${name} without dispatching an empty snapshot`, async () => {
      const session = await openSubscription();
      try {
        const rejected = assert.rejects(session.done);
        session.socket.end(frame(session.key));
        await rejected;
        assert.deepEqual(session.snapshots, []);
      } finally {
        session.close();
      }
    });
  }

  it("discards late connection details after shutdown", async () => {
    const request = Promise.withResolvers<ReturnType<typeof cliResult>>();
    const controller = new AbortController();
    const done = subscribeUsage({ exec: () => request.promise }, controller.signal, () =>
      assert.fail(),
    );
    controller.abort();
    request.resolve(cliResult("{}"));
    await assert.rejects(done, { name: "AbortError" });
  });

  it("rejects malformed or expired credentials without including the key in errors", async () => {
    const key = randomBytes(32).toString("hex");
    const info = { key, port: 1234, expiresAtMs: Date.now() + 10_000 };
    for (const stdout of [
      key,
      JSON.stringify({ ...info, expiresAtMs: Date.now() }),
      JSON.stringify({ ...info, port: 65536 }),
      JSON.stringify({ ...info, key: key.slice(1) }),
      JSON.stringify({ ...info, key: "G".repeat(64) }),
    ]) {
      const pi = { exec: async () => cliResult(stdout) };
      await assert.rejects(
        subscribeUsage(pi, new AbortController().signal, () => assert.fail()),
        {
          message: "Invalid or expired usage connection",
        },
      );
    }
  });
});
