import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

export type Frame = Record<string, any>;
const windows = process.platform === "win32";
export async function until<T>(read: () => T | undefined, timeoutMs = 4000): Promise<T> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    const result = read();
    if (result !== undefined) return result;
    await delay(5);
  }
  throw new Error(`Timed out waiting for ${read}`);
}

export function createTemporaryRoot() {
  const parent = windows ? tmpdir() : "/tmp/work/dotfiles";
  mkdirSync(parent, { recursive: true });
  return realpathSync(mkdtempSync(join(parent, "bridge-")));
}

export async function createTestServer() {
  const root = createTemporaryRoot();
  const socket = join(root, "server.sock");
  const pipe = `\\\\.\\pipe\\pi-mux-${randomUUID()}`;
  const secret = "a".repeat(64);
  if (windows) writeFileSync(socket, JSON.stringify({ pipe, secret }));
  const token = randomUUID();
  const id = randomUUID();
  const launch = { PI_TMUX_SOCKET: socket, PI_TMUX_SESSION_ID: id, PI_TMUX_LAUNCH_TOKEN: token };
  const peers = new Set<Socket>();
  const packets: Frame[] = [];
  const hello = {
    generation: randomUUID(),
    serverPid: process.pid,
    source: { socket, serverPid: process.pid, pid: process.pid, token },
  };
  let peer: Socket;
  let respond: (request: Frame) => void = reply;
  function send(...frames: Frame[]) {
    peer.write(frames.map((frame) => JSON.stringify(frame) + "\n").join(""));
  }
  function reply({ seq, op }: Frame) {
    send({ seq, ok: true, result: op === "bridge" ? hello : null });
  }
  const server = createServer((socket) => {
    peer = socket;
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
    const challenge = randomUUID();
    function sign(message: string) {
      return createHmac("sha256", secret).update(message).digest("hex");
    }
    createInterface({ input: socket }).on("line", (line) => {
      const request = JSON.parse(line);
      if (windows && request.nonce) {
        send({
          event: "challenge",
          nonce: challenge,
          proof: sign(`server:${request.nonce}:${challenge}`),
        });
        return;
      }
      if (windows && request.op === "bridge")
        assert.equal(request.proof, sign(`client:${challenge}`));
      packets.push(request);
      respond(request);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(windows ? pipe : socket, resolve);
  });

  return {
    root,
    hello,
    launch,
    packets,
    send,
    reply,
    get peer() {
      return peer;
    },
    respond(handler: typeof respond) {
      respond = handler;
    },
    async close() {
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));

      rmSync(root, { recursive: true, force: true });
    },
  };
}
