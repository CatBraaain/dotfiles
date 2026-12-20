import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { listenMux } from "./mux-endpoint";
import {
  MuxError,
  proof,
  readFrames,
  sendFrame,
  SERVER_COMMAND,
  type Packet,
  type Target,
} from "./mux-protocol";
import { MuxRuntime, type ServerHooks } from "./mux-runtime";
import { errorMessage, UUID } from "./session-model";

const HELLO_TIMEOUT_MS = 5000;

export async function runMuxServer(socket: string, hooks: ServerHooks = {}): Promise<void> {
  const runtime = new MuxRuntime(socket, hooks);
  const peers = new Set<Socket>();
  const done = Promise.withResolvers<void>();
  const close = await listenMux(socket, (peer, secret) => {
    peers.add(peer);
    peer.once("close", () => {
      peers.delete(peer);
      runtime.disconnected(peer);
    });
    serve(peer, secret, runtime, finish);
  });

  async function finish(requester?: Socket) {
    try {
      await close();
      for (const peer of peers) if (peer !== requester) peer.destroy();
      done.resolve();
    } catch (error) {
      done.reject(error);
      throw error;
    }
  }
  function stop() {
    if (runtime.stopping) return;
    void runtime
      .shutdown(runtime.inventory().sessions, true)
      .then(() => finish())
      .catch(done.reject);
  }
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  try {
    await done.promise;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

function serve(
  peer: Socket,
  secret: string | undefined,
  runtime: MuxRuntime,
  finish: (peer: Socket) => Promise<void>,
) {
  let role: "new" | "binding" | "bridge" | "cli" | "viewer" = "new";
  let target: Target | undefined;
  let challenge: string | undefined;
  let authenticated = !secret;
  peer.on("error", () => peer.destroy());
  peer.setTimeout(HELLO_TIMEOUT_MS, () => peer.destroy());
  readFrames(peer, (frame) => {
    if (secret && !authenticated) {
      if (!challenge) {
        if (typeof frame.nonce !== "string" || !UUID.test(frame.nonce)) return peer.destroy();
        challenge = randomUUID();
        sendFrame(peer, {
          event: "challenge",
          nonce: challenge,
          proof: proof(secret, `server:${frame.nonce}:${challenge}`),
        });
        return;
      }
      if (frame.proof !== proof(secret, `client:${challenge}`)) return peer.destroy();
      authenticated = true;
    }
    if (!Number.isSafeInteger(frame.seq) || typeof frame.op !== "string") return peer.destroy();
    void handle(frame as Packet);
  });

  async function handle(request: Packet) {
    const { seq } = request;
    try {
      if (runtime.stopping) throw new Error("Dedicated server is stopping");
      if (role === "new" && request.op === "bridge") {
        role = "binding";
        const result = await runtime.bind(peer, request);
        target = { id: request.id, token: request.token };
        role = "bridge";
        peer.setTimeout(0);
        sendFrame(peer, { seq, ok: true, result });
        const task = runtime.current(target);
        task.inbox.resume();
        runtime.terminals.paint(task);
        return;
      }
      if (role === "new" && request.op === "hello") {
        role = "cli";
        peer.setTimeout(0);
        sendFrame(peer, { seq, ok: true, result: runtime.identity });
        return;
      }
      if (
        role === "bridge" &&
        target &&
        (request.op === "metadata" ||
          request.op === "publish" ||
          request.op === "consume" ||
          request.op === "viewed")
      ) {
        const result = await runtime.bridge(peer, target, request);
        sendFrame(peer, { seq, ok: true, result });
        return;
      }
      if (role === "viewer" && (request.op === "input" || request.op === "resize")) {
        runtime.terminals.receive(peer, request);
        return;
      }
      if (role !== "cli") throw new Error("Invalid pi-mux connection role");
      switch (request.op) {
        case "attach":
          runtime.terminals.attach(peer, request, runtime.current(request.target));
          role = "viewer";
          sendFrame(peer, { seq, ok: true, result: null });
          return;
        case "hello":
        case "bridge":
        case "metadata":
        case "publish":
        case "consume":
        case "viewed":
        case "input":
        case "resize":
          throw new Error("Invalid management operation");
        default: {
          const result = await runtime.manage(peer, request);
          if (request.op === "shutdown" && result === true) {
            await finish(peer);
            sendFrame(peer, { seq, ok: true, result });
            peer.end();
          } else sendFrame(peer, { seq, ok: true, result });
        }
      }
    } catch (error) {
      const code = error instanceof MuxError ? error.code : 1;
      sendFrame(peer, { seq, ok: false, code, error: errorMessage(error) });
      if (role === "binding" || role === "viewer" || role === "new") peer.end();
    }
  }
}

if (import.meta.main && process.argv[2] === SERVER_COMMAND) {
  void runMuxServer(process.argv[3]!).catch((error: unknown) => {
    console.error(`pi-mux: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
