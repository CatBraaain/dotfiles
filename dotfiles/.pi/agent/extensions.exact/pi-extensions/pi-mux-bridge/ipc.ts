import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import type { SessionState } from "./session-state-tmux.ts";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SESSION_ID = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const REQUEST_TIMEOUT_MS = 1_000;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const BIND_SEQUENCE = 1;

export type Launch = { socket: string; token: string; id: string };
export type Server = { generation: string; serverPid: number };
export type Notification =
  | { kind: "state"; state: SessionState; title: string | null; settledMessageId?: string }
  | { kind: "send-delay"; deadlineMs: number | null }
  | { kind: "startup-input-drained" | "clear" };
export type Request =
  | {
      op: "metadata";
      startup: "accepted" | "ready";
      cwd: string;
      file: string;
      reloadReadiness?: "pending";
    }
  | { op: "publish"; notification: Notification }
  | { op: "consume"; messageId: string; discarded?: true }
  | { op: "viewed"; viewId: string; recorded: boolean };

type Frame = Record<string, unknown>;
type Endpoint = { address: string; secret?: string };
type Handlers = {
  bound(server: Server, acceptedMessageId?: string): void;
  receive(frame: Frame): void;
  disconnected(reason: Failure): void;
};

export class Failure extends Error {
  constructor(
    readonly kind:
      | "absent"
      | "mismatch"
      | "timeout"
      | "disconnected"
      | "protocol"
      | "rejected"
      | "authentication",
  ) {
    super(kind);
  }
}

export function launchFor(id: string, env = process.env): Launch | undefined {
  const { PI_TMUX_SOCKET: socket, PI_TMUX_LAUNCH_TOKEN: token, PI_TMUX_SESSION_ID } = env;
  if (id !== PI_TMUX_SESSION_ID || !SESSION_ID.test(id) || !token || !UUID.test(token)) return;
  if (!socket || !isAbsolute(socket) || socket.includes("\0")) return;
  return { socket, token, id };
}

export function isRecord(frame: unknown): frame is Frame {
  return typeof frame === "object" && frame !== null && !Array.isArray(frame);
}

function endpoint(path: string): Endpoint {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) throw new Failure("absent");
  if (process.platform !== "win32") {
    const directory = lstatSync(dirname(path));
    const uid = process.getuid!();
    if (
      !directory.isDirectory() ||
      directory.uid !== uid ||
      (directory.mode & 0o077) !== 0 ||
      !stat.isSocket() ||
      stat.uid !== uid
    )
      throw new Failure("authentication");
    return { address: path };
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Failure("authentication");
  const descriptor: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    !isRecord(descriptor) ||
    typeof descriptor.pipe !== "string" ||
    !/^\\\\\.\\pipe\\pi-mux-[a-f0-9-]{36}$/.test(descriptor.pipe) ||
    typeof descriptor.secret !== "string" ||
    !/^[a-f0-9]{64}$/.test(descriptor.secret)
  )
    throw new Failure("authentication");
  return { address: descriptor.pipe, secret: descriptor.secret };
}

function sign(secret: string, text: string): string {
  return createHmac("sha256", secret).update(text).digest("hex");
}

export function clientProof(secret: string, nonce: string, challenge: Frame): string {
  if (
    challenge.event !== "challenge" ||
    typeof challenge.nonce !== "string" ||
    !UUID.test(challenge.nonce) ||
    typeof challenge.proof !== "string" ||
    !/^[0-9a-f]{64}$/.test(challenge.proof)
  )
    throw new Failure("authentication");
  const expected = sign(secret, `server:${nonce}:${challenge.nonce}`);
  if (!timingSafeEqual(Buffer.from(challenge.proof), Buffer.from(expected)))
    throw new Failure("authentication");
  return sign(secret, `client:${challenge.nonce}`);
}

function verifyHello(result: unknown, launch: Launch, previous?: Server) {
  if (!isRecord(result) || !isRecord(result.source)) throw new Failure("protocol");
  const { generation, serverPid, source, acceptedMessageId } = result;
  if (
    typeof generation !== "string" ||
    !UUID.test(generation) ||
    typeof serverPid !== "number" ||
    !Number.isSafeInteger(serverPid) ||
    serverPid <= 0 ||
    typeof source.socket !== "string" ||
    typeof source.token !== "string" ||
    !UUID.test(source.token) ||
    !Number.isSafeInteger(source.pid) ||
    !Number.isSafeInteger(source.serverPid) ||
    (acceptedMessageId !== undefined &&
      (typeof acceptedMessageId !== "string" || !UUID.test(acceptedMessageId)))
  )
    throw new Failure("protocol");
  if (
    source.socket !== launch.socket ||
    source.pid !== process.pid ||
    source.token !== launch.token ||
    source.serverPid !== serverPid ||
    (previous && (previous.generation !== generation || previous.serverPid !== serverPid))
  )
    throw new Failure("mismatch");
  return { server: { generation, serverPid }, acceptedMessageId };
}

export class BridgeConnection {
  private readonly socket: Socket;
  private sequence = BIND_SEQUENCE;
  private bound = false;
  private closed = false;
  private readonly pending = new Map<
    number,
    { timer: NodeJS.Timeout; resolve(): void; reject(reason: Failure): void }
  >();
  private readonly bindTimer: NodeJS.Timeout;

  constructor(
    launch: Launch,
    previous: Server | undefined,
    private readonly handlers: Handlers,
  ) {
    const { address, secret } = endpoint(launch.socket);
    const socket = (this.socket = createConnection(address));
    let nonce: string | undefined;
    let buffer = "";
    this.bindTimer = this.timeout();
    socket.once("error", (error: NodeJS.ErrnoException) => {
      const absent = error.code === "ENOENT" || error.code === "ECONNREFUSED";
      this.close(new Failure(absent ? "absent" : "disconnected"));
    });
    socket.once("close", () => this.close(new Failure("disconnected")));
    socket.once("connect", () => {
      if (secret) {
        nonce = randomUUID();
        this.send({ nonce });
      } else this.bind(launch);
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      try {
        const lines = (buffer + chunk).split("\n");
        buffer = lines.pop()!;
        if (buffer.length > MAX_FRAME_BYTES) throw new Failure("protocol");
        for (const line of lines) {
          if (this.closed) return;
          if (Buffer.byteLength(line) >= MAX_FRAME_BYTES) throw new Failure("protocol");
          const frame: unknown = JSON.parse(line);
          if (!isRecord(frame)) throw new Failure("protocol");
          if (nonce && secret) {
            this.bind(launch, clientProof(secret, nonce, frame));
            nonce = undefined;
          } else if (!this.bound) {
            if (frame.seq !== BIND_SEQUENCE) throw new Failure("protocol");
            const hello = verifyHello(resultOf(frame), launch, previous);
            clearTimeout(this.bindTimer);
            this.bound = true;
            handlers.bound(hello.server, hello.acceptedMessageId);
          } else if (typeof frame.event === "string") handlers.receive(frame);
          else this.reply(frame);
        }
      } catch (error) {
        this.close(error instanceof Failure ? error : new Failure("protocol"));
      }
    });
  }

  request(request: Request): Promise<void> {
    if (this.closed || !this.bound) return Promise.reject(new Failure("disconnected"));
    const seq = ++this.sequence;
    return new Promise<void>((resolve, reject) => {
      this.pending.set(seq, { timer: this.timeout(), resolve, reject });
      this.send({ ...request, seq });
    });
  }

  close(reason?: Failure): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    clearTimeout(this.bindTimer);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(reason ?? new Failure("disconnected"));
    }
    this.pending.clear();
    if (reason) this.handlers.disconnected(reason);
  }

  private bind({ id, token }: Launch, proof?: string): void {
    this.send({ op: "bridge", id, token, pid: process.pid, seq: BIND_SEQUENCE, proof });
  }

  private timeout() {
    return setTimeout(() => this.close(new Failure("timeout")), REQUEST_TIMEOUT_MS);
  }

  private send(frame: Frame): void {
    const line = JSON.stringify(frame) + "\n";
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES || this.socket.writableLength > MAX_FRAME_BYTES) {
      this.close(new Failure("protocol"));
      return;
    }
    this.socket.write(line);
  }

  private reply(frame: Frame): void {
    if (typeof frame.seq !== "number") throw new Failure("protocol");
    const pending = this.pending.get(frame.seq);
    if (!pending) throw new Failure("protocol");
    try {
      if (resultOf(frame) !== null) throw new Failure("protocol");
      pending.resolve();
    } catch (error) {
      if (!(error instanceof Failure) || error.kind !== "rejected") throw error;
      pending.reject(error);
    }
    clearTimeout(pending.timer);
    this.pending.delete(frame.seq);
  }
}

function resultOf(frame: Frame): unknown {
  if (frame.ok === true && "result" in frame) return frame.result;
  if (frame.ok === false && Number.isSafeInteger(frame.code) && typeof frame.error === "string")
    throw new Failure(frame.code === 2 ? "mismatch" : "rejected");
  throw new Failure("protocol");
}
