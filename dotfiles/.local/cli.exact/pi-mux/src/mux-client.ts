import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { dirname } from "node:path";
import { cliInvocation, configuration } from "./configuration";
import { platform } from "./platform";
import {
  isUnavailable,
  muxPath,
  prepareMuxDirectory,
  readEndpoint,
  type Endpoint,
} from "./mux-endpoint";
import {
  MuxError,
  proof,
  readFrames,
  sendFrame,
  SERVER_COMMAND,
  type ManagementRequest,
  type Request,
  type Results,
  type ServerIdentity,
  type Target,
  type ViewerEvent,
  type ViewerRequest,
} from "./mux-protocol";
import { isRecord, POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS, UUID } from "./session-model";
import { WindowsRedraw } from "./windows/windows-redraw";

export type MuxClient = ServerIdentity & {
  call<R extends ManagementRequest>(request: R): Promise<Results[R["op"]]>;
  close(): void;
  [Symbol.dispose](): void;
};
export type Attachment = { wait(): Promise<number>; disconnect(): Promise<void> };
const CONNECT_TIMEOUT_MS = 5000;
const ENTER_SCREEN =
  "\x1b[?1049h\x1b[?7l\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?1004h\x1b[?2004h\x1b[?25l\x1b[>7u";
const RESET_FRAME = "\x18\x1b[?2026l\x1b]8;;\x1b\\\x1b[0m";
const EXIT_SCREEN =
  RESET_FRAME +
  "\x1b[<u\x1b[>4;0m\x1b[?2004l\x1b[?1004l\x1b[?1006l\x1b[?1002l\x1b[?1000l\x1b[?7h\x1b[?25h\x1b[?1049l";

export async function findMux(socket: string): Promise<MuxClient | undefined> {
  const endpoint = readEndpoint(socket);
  if (!endpoint) return;
  const connection = await connect(endpoint);
  if (!connection) return;
  const { identity, call, peer } = connection;
  function close() {
    peer.destroy();
  }
  return { ...identity, call, close, [Symbol.dispose]: close };
}

export async function connectMux(socket: string, generation?: string): Promise<MuxClient> {
  const client = await findMux(socket);
  if (!client) throw new MuxError(`Dedicated server is not running: ${socket}`);
  if (generation && client.generation !== generation) {
    client.close();
    throw new MuxError("Dedicated server generation changed");
  }
  return client;
}

export async function startMux(socket: string, invocation = cliInvocation()): Promise<MuxClient> {
  const current = await findMux(socket);
  if (current) return current;
  return await launchMux(socket, invocation);
}

export async function launchMux(socket: string, invocation = cliInvocation()): Promise<MuxClient> {
  const config = configuration();
  prepareMuxDirectory(socket);
  const path = muxPath(socket);
  const logPath = `${path}.log`;
  const log = openSync(logPath, "a", 0o600);
  let failure: Error | undefined;
  let serverPid: number | undefined;
  try {
    const child = spawn(invocation[0]!, [...invocation.slice(1), SERVER_COMMAND, socket], {
      cwd: dirname(path),
      env: {
        ...config.env,
        PI_CODING_AGENT_DIR: config.agentDir,
        PI_TMUX_SOCKET: socket,
      },
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", log],
    });
    serverPid = child.pid;
    child.once("error", (error) => {
      failure = error;
    });
    child.once("exit", () => {
      failure = new Error(`Dedicated server exited during startup; see ${logPath}`);
    });
    child.unref();
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const client = await findMux(socket);
    if (client) {
      if (client.serverPid === serverPid) return client;
      client.close();
      throw new MuxError("Another dedicated server appeared during startup");
    }
    if (failure) throw failure;
    await Bun.sleep(POLL_INTERVAL_MS);
  }
  throw new MuxError(`Timed out starting dedicated server; see ${logPath}`);
}

export async function attachMux(
  socket: string,
  generation: string,
  target: Target,
): Promise<Attachment> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY)
    throw new MuxError("Interactive attachment requires a terminal");
  const endpoint = readEndpoint(socket);
  const connection = endpoint && (await connect(endpoint));
  if (!connection || connection.identity.generation !== generation) {
    connection?.peer.destroy();
    throw new MuxError("Dedicated server is missing or changed");
  }
  const { peer, call } = connection;
  let epoch = 0;
  let detached = false;
  let restored = false;
  const wasRaw = Boolean(stdin.isRaw);
  const done = Promise.withResolvers<number>();
  const signals = ["SIGHUP", "SIGTERM", "SIGINT"] as const;
  const redraw = process.platform === "win32" ? new WindowsRedraw(write) : undefined;

  function write(data: Buffer) {
    if (!stdout.write(data)) peer.pause();
  }

  function size() {
    return { cols: stdout.columns, rows: stdout.rows };
  }
  function resize() {
    if (epoch) sendFrame(peer, { seq: 0, op: "resize", epoch, ...size() });
  }
  function input(chunk: Buffer) {
    if (epoch) sendFrame(peer, { seq: 0, op: "input", epoch, bytes: chunk.toString("base64") });
  }
  function resume() {
    peer.resume();
  }
  function disconnect() {
    detached = true;
    peer.destroy();
  }
  function restore() {
    if (restored) return;
    restored = true;
    for (const signal of signals) process.off(signal, disconnect);
    process.off("exit", restore);
    stdin.off("data", input);
    stdout.off("resize", resize);
    stdout.off("drain", resume);
    stdin.pause();
    try {
      redraw?.flush();
      stdout.write(EXIT_SCREEN);
    } finally {
      stdin.setRawMode(wasRaw);
    }
  }
  function render(event: ViewerEvent) {
    if (event.event === "detached") {
      disconnect();
      return;
    }
    if (event.event === "display") {
      redraw?.flush();
      if (epoch) stdout.write(RESET_FRAME);
      epoch = event.epoch;
      resize();
      return;
    }
    if (event.epoch !== epoch) return;
    const data = Buffer.from(event.bytes, "base64");
    if (redraw) redraw.push(data);
    else write(data);
  }
  connection.viewer = render;
  peer.once("close", () => {
    try {
      restore();
      done.resolve(detached ? 0 : 1);
    } catch (error) {
      done.reject(error);
    }
  });
  try {
    stdin.setRawMode(true);
    process.once("exit", restore);
    for (const signal of signals) process.once(signal, disconnect);
    stdout.write(ENTER_SCREEN);
    stdout.on("resize", resize);
    stdout.on("drain", resume);
    await call({ op: "attach", pid: process.pid, parentPid: process.ppid, target, ...size() });
    if (!restored) stdin.on("data", input);
  } catch (error) {
    disconnect();
    restore();
    throw error;
  }
  return {
    async wait() {
      const status = await done.promise;
      if (status !== 0) throw new MuxError("Lost connection to the dedicated server");
      return status;
    },
    async disconnect() {
      disconnect();
      await done.promise;
    },
  };
}

type ClientRequest =
  | ManagementRequest
  | Extract<ViewerRequest, { op: "attach" }>
  | Extract<Request, { op: "hello" }>;
type Connection = {
  identity: ServerIdentity;
  peer: Socket;
  viewer?: (event: ViewerEvent) => void;
  call<R extends ClientRequest>(this: void, request: R): Promise<Results[R["op"]]>;
};

async function waitForServerExit(pid: number): Promise<void> {
  if (pid === process.pid) return;
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (platform.processIsRunning(pid)) {
    if (Date.now() >= deadline)
      throw new MuxError(`Timed out waiting for dedicated server ${pid} to exit`);
    await Bun.sleep(POLL_INTERVAL_MS);
  }
}

async function connect(endpoint: Endpoint): Promise<Connection | undefined> {
  const { address, secret } = endpoint;
  const peer = createConnection(address);
  const established = Promise.withResolvers<string | undefined>();
  const nonce = randomUUID();
  const pending = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (reason: Error) => void }
  >();
  let connected = false;
  let seq = 0;
  let connection: Connection | undefined;
  let failure: Error = new MuxError("Unexpected end of pi-mux connection");
  peer.setTimeout(CONNECT_TIMEOUT_MS, () =>
    peer.destroy(new MuxError("Dedicated server handshake timed out")),
  );
  peer.once("connect", () => {
    connected = true;
    if (secret) sendFrame(peer, { nonce });
    else established.resolve(undefined);
  });
  peer.on("error", (error) => {
    failure = error;
  });
  peer.once("close", () => {
    established.reject(failure);
    for (const request of pending.values()) request.reject(failure);
    pending.clear();
  });
  readFrames(peer, (frame) => {
    if (secret && frame.event === "challenge") {
      if (
        typeof frame.nonce !== "string" ||
        !UUID.test(frame.nonce) ||
        frame.proof !== proof(secret, `server:${nonce}:${frame.nonce}`)
      )
        throw new Error("Invalid server proof");
      established.resolve(proof(secret, `client:${frame.nonce}`));
      return;
    }
    if (frame.event && connection?.viewer) {
      if (frame.event === "detached") connection.viewer({ event: "detached" });
      else if (frame.event === "display" && typeof frame.epoch === "number")
        connection.viewer({ event: "display", epoch: frame.epoch });
      else if (
        frame.event === "output" &&
        typeof frame.epoch === "number" &&
        typeof frame.bytes === "string"
      )
        connection.viewer({ event: "output", epoch: frame.epoch, bytes: frame.bytes });
      else throw new Error("Invalid viewer event");
      return;
    }
    if (typeof frame.seq !== "number") throw new Error("Missing request number");
    const request = pending.get(frame.seq);
    if (!request) throw new Error("Unexpected pi-mux response");
    if (frame.ok === true && "result" in frame) request.resolve(frame.result);
    else if (
      frame.ok === false &&
      typeof frame.error === "string" &&
      typeof frame.code === "number"
    )
      request.reject(new MuxError(frame.error, frame.code));
    else throw new Error("Invalid pi-mux response");
    pending.delete(frame.seq);
  });
  async function call<R extends ClientRequest>(
    request: R,
    auth?: string,
  ): Promise<Results[R["op"]]> {
    if (peer.destroyed || peer.writableEnded) throw failure;
    const number = ++seq;
    const deadline =
      request.op === "switch"
        ? setTimeout(
            () => peer.destroy(new MuxError("Timed out confirming the display switch")),
            CONNECT_TIMEOUT_MS,
          )
        : undefined;
    try {
      const result = await new Promise<Results[R["op"]]>((resolve, reject) => {
        pending.set(number, { resolve: (result) => resolve(result as Results[R["op"]]), reject });
        sendFrame(peer, { ...request, seq: number, proof: auth });
      });
      if (request.op === "shutdown" && result === true && connection)
        await waitForServerExit(connection.identity.serverPid);
      return result;
    } finally {
      clearTimeout(deadline);
    }
  }
  try {
    const auth = await established.promise;
    const identity = await call({ op: "hello" }, auth);
    if (
      !isRecord(identity) ||
      typeof identity.generation !== "string" ||
      !UUID.test(identity.generation) ||
      !Number.isSafeInteger(identity.serverPid) ||
      identity.serverPid <= 0
    )
      throw new Error("Invalid dedicated server identity");
    peer.setTimeout(0);
    connection = { identity, peer, call };
    return connection;
  } catch (error) {
    peer.destroy();
    if (!connected && isUnavailable(error)) return;
    throw error;
  }
}
