import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectMux, findMux, startMux, type MuxClient } from "./mux-client";
import { readEndpoint } from "./mux-endpoint";
import {
  MuxError,
  proof,
  readFrames,
  sendFrame,
  type BridgeHello,
  type BridgeRequest,
  type MuxSession,
  type PiLaunch,
  type Target,
} from "./mux-protocol";
import { runMuxServer } from "./mux-server";
import { platform } from "./platform";
import { metadataFileIdentity } from "./session-metadata";

const TEST_TIMEOUT_MS = 15000;
const windows = process.platform === "win32";
const node = Bun.which("node")!;
const fixture = `
const fs = require("node:fs");
const id = process.env.PI_TMUX_SESSION_ID;
const log = (event) => fs.appendFileSync(id + ".log", JSON.stringify(event) + "\\n");
log({ id, cwd:process.cwd(), token:process.env.PI_TMUX_LAUNCH_TOKEN, mode:process.env.PI_TMUX_STARTUP_MODE, request:process.argv[1], inherited:process.env.PI_SESSION_ID, group:process.env.PI_AGENT_GROUP_ID, tmux:process.env.TMUX });
process.stdin.setRawMode(true);
let received = Buffer.alloc(0);
process.stdin.on("data", chunk => {
  received = Buffer.concat([received, chunk]);
  process.stdout.write(id + ":" + received.toString("base64") + "\\r\\n");
});
function size() { log({ cols:process.stdout.columns,rows:process.stdout.rows }); }
process.stdout.on("resize",size);
process.on("SIGTERM",()=>process.exit(0));
size();
`;
let root: string;
let socket: string;
let client: MuxClient;
let server: Promise<void>;
let peers: Socket[];
let viewers: Bun.Subprocess[];
let snapshots: string[];
let conflict: boolean;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "pi-mux-"));
  socket = join(root, "private", "server.sock");
  peers = [];
  viewers = [];
  snapshots = [];
  conflict = false;
  server = runMuxServer(socket, {
    async snapshot(generation) {
      snapshots.push(generation);
    },
    async repair(generation, session) {
      assert.equal(generation, client.generation);
      if (conflict) throw new MuxError("Busy", 75);
      if (session.temporary) await client.call({ op: "promote", target: session });
    },
  });
  client = await waitFor(() => findMux(socket));
}, TEST_TIMEOUT_MS);

afterEach(async () => {
  try {
    for (const peer of peers) peer.destroy();
    for (const viewer of viewers) {
      if (viewer.exitCode === null) viewer.kill();
      await viewer.exited;
      viewer.terminal?.close();
    }
    const control = await findMux(socket);
    if (control) {
      const { sessions } = await control.call({ op: "inventory" });
      assert.ok(await control.call({ op: "shutdown", force: true, targets: sessions }));
      control.close();
    }
    client.close();
    await server;
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}, TEST_TIMEOUT_MS);

async function waitFor<T>(read: () => Promise<T | undefined> | T | undefined): Promise<T> {
  const deadline = performance.now() + 5000;
  while (performance.now() < deadline) {
    const result = await read();
    if (result !== undefined) return result;
    await Bun.sleep(10);
  }
  throw new Error("Timed out waiting for pi-mux fixture");
}

function launch(id: string): PiLaunch {
  return {
    id,
    cwd: root,
    command: [node, "-e", fixture, "--", "--request\n'日本語'"],
    env: { ...process.env, TMUX: "no", PI_SESSION_ID: "no", PI_AGENT_GROUP_ID: "no" } as Record<
      string,
      string
    >,
  };
}
async function start(id: string, options: Partial<PiLaunch> = {}) {
  const session = await client.call({ op: "start", launch: { ...launch(id), ...options } });
  await waitFor(() => (log(id).includes('"rows":') ? true : undefined));
  return session;
}
function log(id: string) {
  const path = join(root, id + ".log");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}
async function session(id: string) {
  const inventory = await client.call({ op: "inventory" });
  const task = inventory.sessions.find((item) => item.id === id);
  assert.ok(task);
  return task;
}

async function bridge(target: MuxSession, startup: "ready" | "accepted" = "ready") {
  const endpoint = readEndpoint(socket)!;
  const peer = createConnection(endpoint.address);
  peers.push(peer);
  const events: Record<string, unknown>[] = [];
  readFrames(peer, (frame) => {
    events.push(frame);
    if (frame.event === "quit") process.kill(target.pid, "SIGTERM");
  });
  await new Promise<void>((resolve, reject) => {
    peer.once("connect", resolve);
    peer.once("error", reject);
  });
  let auth: string | undefined;
  if (endpoint.secret) {
    const nonce = randomUUID();
    sendFrame(peer, { nonce });
    const challenge = await waitFor(() => events.find((item) => item.event === "challenge"));
    assert.ok(typeof challenge.nonce === "string");
    assert.equal(challenge.proof, proof(endpoint.secret, `server:${nonce}:${challenge.nonce}`));
    auth = proof(endpoint.secret, `client:${challenge.nonce}`);
  }
  let seq = 0;
  async function call(request: BridgeRequest) {
    const current = ++seq;
    sendFrame(peer, { ...request, seq: current, proof: auth });
    const response = await waitFor(() => events.find((event) => event.seq === current));
    if (response.ok !== true) throw new MuxError(String(response.error), Number(response.code));
    return response.result;
  }
  const hello = (await call({
    op: "bridge",
    id: target.id,
    pid: target.pid,
    token: target.token,
  })) as BridgeHello;
  const file = join(root, target.id + ".jsonl");
  await call({
    op: "metadata",
    startup,
    cwd: root,
    file,
    reloadReadiness: startup === "ready" ? "drained" : "pending",
  });
  async function idle(settledMessageId?: string) {
    await call({
      op: "publish",
      notification: { kind: "state", state: "waiting-user", title: "title", settledMessageId },
    });
  }
  return { call, events, hello, idle, peer, file };
}

async function attach(target: Target, cols: number, rows: number) {
  let output = "";
  const moduleUrl = new URL("./mux-client.ts", import.meta.url).href;
  const command = `import {attachMux} from ${JSON.stringify(moduleUrl)}; const client=await attachMux(${JSON.stringify(socket)},${JSON.stringify(client.generation)},${JSON.stringify(target)});process.exitCode=await client.wait();`;
  const proc = Bun.spawn([process.execPath, "-e", command], {
    terminal: {
      cols,
      rows,
      data(_, chunk) {
        output += Buffer.from(chunk).toString("utf8");
      },
    },
  });
  viewers.push(proc);
  await waitFor(async () => {
    if (proc.exitCode !== null) throw new Error(`Viewer exited: ${output}`);
    const matches = await client.call({ op: "displayed", clientPid: proc.pid });
    return matches.find((row) => row.id === target.id);
  });
  return { proc, output: () => output };
}

describe("dedicated server", () => {
  it("keeps the generation across CLI disconnects and rejects another server and stale generations", async () => {
    const generation = client.generation;
    client.close();
    client = await connectMux(socket, generation);
    await assert.rejects(runMuxServer(socket), /already running/);
    await assert.rejects(connectMux(socket, randomUUID()), /generation changed/);
    assert.equal((await client.call({ op: "inventory" })).generation, generation);
  });
  it.skipIf(windows)(
    "uses one owner-only endpoint through aliases and rejects unsafe paths",
    async () => {
      const alias = join(root, "alias.sock");
      symlinkSync(socket, alias);
      const other = await connectMux(alias);
      assert.equal(other.generation, client.generation);
      other.close();
      const unsafe = join(root, "unsafe");
      mkdirSync(unsafe);
      chmodSync(unsafe, 0o755);
      await assert.rejects(runMuxServer(join(unsafe, "other.sock")), /Unsafe runtime/);
      const existing = join(root, "private", "existing");
      writeFileSync(existing, "original");
      await assert.rejects(runMuxServer(existing), /Not an owned/);
      assert.equal(readFileSync(existing, "utf8"), "original");
    },
  );
  it(
    "starts a detached server and creates a fresh generation after shutdown",
    async () => {
      assert.ok(await client.call({ op: "shutdown", targets: [], force: false }));
      await server;
      const next = await startMux(socket, [
        process.execPath,
        join(import.meta.dir, "mux-server.ts"),
      ]);
      assert.notEqual(next.generation, client.generation);
      assert.notEqual(next.serverPid, process.pid);
      next.close();
      const same = await connectMux(socket, next.generation);
      assert.ok(await same.call({ op: "shutdown", targets: [], force: false }));
      same.close();
      await waitFor(() => (platform.processIsRunning(next.serverPid) ? undefined : true));
    },
    TEST_TIMEOUT_MS,
  );
  it("registers a single starting instance before metadata and preserves request bytes and caller isolation", async () => {
    const task = await start("A", { mode: "create", groupId: "Group" });
    assert.equal(task.metadata, undefined);
    await assert.rejects(client.call({ op: "start", launch: launch("A") }), /already running/);
    assert.deepEqual(JSON.parse(log("A").split("\n")[0]!), {
      id: "A",
      cwd: root,
      token: task.token,
      mode: "create",
      request: "--request\n'日本語'",
      group: "Group",
    });
    assert.deepEqual(snapshots, [client.generation]);
    await client.call({ op: "close", target: task });
    assert.deepEqual(snapshots, [client.generation, client.generation]);
    assert.deepEqual((await client.call({ op: "inventory" })).sessions, []);
  });
  it("reserves restore IDs and ticket identity and manages workers independently of conversations", async () => {
    await client.call({ op: "restore", restored: true, restoring: [{ id: "owner", cwd: root }] });
    const ticket = {
      name: "handle_20261212-121212",
      project: "project",
      ticketId: "20261212-121212",
    };
    await assert.rejects(
      client.call({ op: "start", launch: { ...launch("T"), ticket, ownerId: "owner" } }),
      /owner is present/,
    );
    await start("T", { ticket });
    await assert.rejects(
      client.call({ op: "start", launch: { ...launch("duplicate"), ticket } }),
      /name in use/,
    );
    const worker = await client.call({
      op: "worker",
      launch: {
        name: "ticket_dispatch_all",
        project: "",
        token: randomUUID(),
        settings: "settings",
        command: [node, "-e", "setInterval(()=>{},1000)"],
        cwd: root,
        env: launch("T").env,
      },
    });
    const inventory = await client.call({ op: "inventory" });
    assert.equal(inventory.restored, true);
    assert.deepEqual(inventory.restoring, [{ id: "owner", cwd: root }]);
    assert.deepEqual(inventory.workers, [worker]);
    assert.deepEqual(
      inventory.sessions.map(({ id }) => id),
      ["T"],
    );
    await assert.rejects(
      client.call({ op: "stopWorker", worker: { ...worker, token: randomUUID() } }),
      /worker changed/,
    );
    assert.ok(await client.call({ op: "stopWorker", worker }));
    assert.deepEqual((await client.call({ op: "inventory" })).workers, []);
  });
});

describe("bridge and lifecycle guards", () => {
  it(
    "accepts a Node bridge on the actual PTY process over standard net sockets",
    async () => {
      const script = String.raw`
const { createConnection } = require("node:net");
const { createHmac, randomUUID } = require("node:crypto");
const { PI_TMUX_SOCKET: path, PI_TMUX_SESSION_ID: id, PI_TMUX_LAUNCH_TOKEN: token } = process.env;
const endpoint = process.platform === "win32" ? JSON.parse(require("node:fs").readFileSync(path, "utf8")) : { pipe: path };
const nonce = randomUUID();
function sign(text) { return createHmac("sha256", endpoint.secret).update(text).digest("hex"); }
const socket = createConnection(endpoint.pipe);
function send(frame) { socket.write(JSON.stringify(frame) + "\n"); }
function bind(proof) { send({seq:1,op:"bridge",id,pid:process.pid,token,proof}); }
socket.on("connect", () => endpoint.secret ? send({nonce}) : bind());
require("node:readline").createInterface({input:socket}).on("line", line => {
  const frame = JSON.parse(line);
  if (frame.event === "challenge") {
    if (frame.proof !== sign("server:" + nonce + ":" + frame.nonce)) process.exit(1);
    bind(sign("client:" + frame.nonce));
  }
  if (frame.seq === 1 && frame.ok && frame.result.source.pid === process.pid)
    send({seq:2,op:"metadata",cwd:process.cwd(),file:require("node:path").resolve("node.jsonl"),startup:"ready",reloadReadiness:"drained"});
  if (frame.event === "message" && frame.message.text === "hello") send({seq:3,op:"consume",messageId:frame.message.id});
  if (frame.event === "quit") process.exit(0);
});
`;
      const target = await client.call({
        op: "start",
        launch: { ...launch("Node"), command: [node, "-e", script] },
      });
      await waitFor(async () => (await session("Node")).metadata);
      const id = await client.call({
        op: "send",
        target,
        from: "external",
        text: "hello",
        waitMs: 3000,
      });
      assert.ok(id);
      assert.ok(await client.call({ op: "close", target }));
    },
    TEST_TIMEOUT_MS,
  );

  it("pins notifications to a single launch, publishes lastRun and keeps pending separate from blocking", async () => {
    const task = await start("A", { temporary: true });
    await assert.rejects(bridge({ ...task, pid: process.pid }), { code: 2 });
    await assert.rejects(bridge({ ...task, token: randomUUID() }), { code: 2 });
    const b = await bridge(task);
    const { source } = b.hello;
    assert.deepEqual(source, { socket, serverPid: process.pid, pid: task.pid, token: task.token });
    await assert.rejects(
      client.call({
        op: "notify",
        id: task.id,
        source: { ...source, pid: process.pid },
        notification: { kind: "clear" },
      }),
      { code: 2 },
    );
    const lastRun = { atMs: Date.now(), aborted: true };
    writeFileSync(
      b.file,
      JSON.stringify({ type: "session", id: task.id }) +
        "\n" +
        JSON.stringify({
          type: "custom",
          customType: "pi-mux-last-run",
          data: { sessionId: task.id, ...lastRun },
        }) +
        "\n",
    );
    const state = { kind: "state", state: "running", title: "control\n'\"" } as const;
    conflict = true;
    await assert.rejects(b.call({ op: "publish", notification: state }), { code: 75 });
    const busy = await session("A");
    assert.equal(busy.title, state.title);
    assert.equal(busy.blocked, true);
    assert.ok(busy.publishPending);
    await b.idle();
    const idle = await session("A");
    assert.equal(idle.blocked, false);
    assert.deepEqual(idle.publishPending, busy.publishPending);
    assert.deepEqual(idle.lastRun, lastRun);
    conflict = false;
    await b.call({ op: "publish", notification: state });
    const promoted = await session("A");
    assert.equal(promoted.temporary, false);
    assert.equal(promoted.publishPending, null);
    assert.equal(promoted.lastRun, undefined);
    await b.call({ op: "publish", notification: { kind: "clear" } });
    assert.equal((await session("A")).state, null);
  });
  it("waits for the exact message, preserves FIFO delivery on reconnect and prevents stale idle publication", async () => {
    const task = await start("A");
    const b = await bridge(task);
    await b.idle();
    const send = { op: "send", target: task, from: "external", text: "  '日本語'\n" } as const;
    const first = await client.call(send);
    const second = client.call({ ...send, text: "second", waitMs: 3000 });
    await b.idle(first);
    assert.equal((await session("A")).state, null);
    assert.equal(await client.call({ op: "shutdown", force: false, targets: [task] }), false);
    const again = await bridge(task);
    const message = await waitFor(() => again.events.find((e) => e.event === "message"));
    assert.equal((message.message as { text: string }).text, send.text);
    await again.call({ op: "consume", messageId: first });
    const next = await waitFor(() => again.events.filter((e) => e.event === "message")[1]);
    const id = (next.message as { id: string }).id;
    await again.call({ op: "consume", messageId: id });
    assert.equal(await second, id);
    await again.idle(first);
    assert.equal((await session("A")).state, null);
    await again.idle(id);
    assert.equal((await session("A")).state, "waiting-user");
  });
  it("keeps timed-out sends but rejects waiters when the target exits", async () => {
    const task = await start("A");
    const b = await bridge(task);
    const send = { op: "send", target: task, from: "external", text: "message" } as const;
    await assert.rejects(
      client.call({ ...send, waitMs: 1 }),
      /Timed out waiting for message: [a-f0-9-]+/,
    );
    const first = await waitFor(() => b.events.find((item) => item.event === "message"));
    await b.call({ op: "consume", messageId: (first.message as { id: string }).id });
    const pending = assert.rejects(
      client.call({ ...send, waitMs: 3000 }),
      /exited before consuming message: [a-f0-9-]+/,
    );
    await client.call({ op: "close", target: task });
    await pending;
  });
  it("requires matching view identity and a positive recording acknowledgement", async () => {
    const task = await start("V");
    const b = await bridge(task);
    writeFileSync(b.file, "history");
    const receipt = {
      file: b.file,
      fileIdentity: metadataFileIdentity(b.file)!,
      responseId: null,
      viewedAt: new Date().toISOString(),
    };
    await assert.rejects(
      client.call({ op: "view", target: task, receipt: { ...receipt, fileIdentity: "1:1:1" } }),
      /does not match/,
    );
    const recorded = client.call({ op: "view", target: task, receipt });
    const event = await waitFor(() => b.events.find((item) => item.event === "view"));
    assert.deepEqual(event.receipt, receipt);
    await b.call({ op: "viewed", viewId: String(event.viewId), recorded: true });
    assert.equal(await recorded, null);
  });
  it("rechecks startup input, state and incarnation at replacement and shutdown", async () => {
    const old = await start("A", { mode: "create" });
    const b = await bridge(old, "accepted");
    await b.idle();
    await b.call({
      op: "metadata",
      startup: "ready",
      file: b.file,
      cwd: root,
      reloadReadiness: "pending",
    });
    await client.call({ op: "waiting", targets: [old] });
    assert.equal((await session("A")).reloadStatus, "waiting-reload");
    const replace = { op: "replace", target: old, launch: launch("A") } as const;
    assert.equal(await client.call(replace), null);
    assert.equal(await client.call({ op: "shutdown", targets: [old], force: false }), false);
    await b.call({ op: "publish", notification: { kind: "startup-input-drained" } });
    const next = await client.call(replace);
    assert.ok(next);
    assert.notEqual(next.token, old.token);
    assert.equal(next.instanceId, old.instanceId);
    assert.equal(next.state, null);
    assert.equal((await session("A")).reloadStatus, "reloading");
    await assert.rejects(client.call({ op: "promote", target: old }), { code: 2 });
    assert.equal(await client.call({ op: "shutdown", targets: [old], force: true }), false);
    await bridge(next);
    const at = await client.call({ op: "published", target: next });
    assert.equal((await session("A")).reloadedAt, at);
    assert.equal((await session("A")).reloadStatus, undefined);
  });
});

describe("interactive PTY client", () => {
  it(
    "protects an early connection before publication and identifies its direct parent",
    async () => {
      const task = await start("Early", { temporary: true });
      const pending = attach(task, 89, 28);
      await waitFor(() => (log("Early").includes('"cols":89,"rows":28') ? true : undefined));
      assert.deepEqual(await client.call({ op: "displayed" }), []);
      assert.equal(await client.call({ op: "close", target: task, ifTemporary: true }), false);
      await bridge(task);
      const viewer = await pending;
      const displays = await client.call({ op: "displayed", clientPid: process.pid });
      assert.equal(displays[0]?.clientPid, viewer.proc.pid);
      assert.ok(await client.call({ op: "shutdown", targets: [task], force: true }));
      assert.equal(await viewer.proc.exited, 0);
      assert.ok(viewer.output().includes("\x1b[?1002l"), viewer.output());
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "retains a connected client and its logical display across a warm reload",
    async () => {
      const old = await start("Warm", { mode: "warm" });
      const b = await bridge(old);
      await b.idle();
      const viewer = await attach(old, 87, 29);
      const displays = await client.call({ op: "displayed" });
      await assert.rejects(
        client.call({
          op: "replace",
          target: old,
          launch: { command: [join(root, "missing")], env: {} },
        }),
        /ENOENT|no such file/i,
      );
      assert.equal((await session("Warm")).token, old.token);
      const next = await client.call({ op: "replace", target: old, launch: launch("Warm") });
      assert.ok(next?.warm);
      assert.deepEqual(await client.call({ op: "displayed" }), []);
      await waitFor(() => (log("Warm").includes(next.token) ? true : undefined));
      const current = await bridge(next);
      await client.call({ op: "published", target: next });
      await waitFor(() => current.events.find((event) => event.event === "paint"));
      assert.deepEqual(await client.call({ op: "displayed" }), displays);
      viewer.proc.terminal!.write("after");
      await waitFor(() =>
        viewer.output().includes(`Warm:${Buffer.from("after").toString("base64")}`)
          ? true
          : undefined,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "mirrors input only to the selected pi, takes per-axis minima, and protects displayed temporary sessions",
    async () => {
      const a = await start("A", { temporary: true });
      const b = await start("B", { mode: "warm" });
      const first = await bridge(a);
      const second = await bridge(b);
      const one = await attach(a, 100, 20);
      const two = await attach(a, 80, 30);
      await waitFor(() => (log("A").includes('"cols":80,"rows":20') ? true : undefined));
      assert.equal(await client.call({ op: "close", target: a, ifTemporary: true }), false);
      const input = "\x1b[13;2u\x1b[200~日本語\x1b[201~\x1b[<64;4;5M";
      one.proc.terminal!.write(input);
      const mirrored = `A:${Buffer.from(input).toString("base64")}`;
      await waitFor(() =>
        one.output().includes(mirrored) && two.output().includes(mirrored) ? true : undefined,
      );
      await assert.rejects(client.call({ op: "switch", target: b }), /Multiple/);
      await client.call({ op: "switch", target: b, clientPid: one.proc.pid });
      await waitFor(() => (log("A").includes('"cols":80,"rows":30') ? true : undefined));
      await waitFor(() => (log("B").includes('"cols":100,"rows":20') ? true : undefined));
      one.proc.terminal!.write("only-B");
      const selected = `B:${Buffer.from("only-B").toString("base64")}`;
      await waitFor(() => (one.output().includes(selected) ? true : undefined));
      assert.ok(!two.output().includes(selected));
      assert.equal(
        first.events.some((e) => e.event === "paint"),
        !windows,
      );
      assert.equal(
        second.events.some((e) => e.event === "paint"),
        !windows,
      );
      two.proc.kill();
      await two.proc.exited;
      await waitFor(async () =>
        (await client.call({ op: "displayed" })).length === 1 ? true : undefined,
      );
      assert.equal(await client.call({ op: "close", target: a, ifTemporary: true }), true);
      assert.equal(await client.call({ op: "close", target: b, ifTemporary: true }), false);
      await client.call({ op: "close", target: b });
      assert.equal(await one.proc.exited, 0);
      assert.ok(one.output().includes("\x1b[?1049l"));
    },
    TEST_TIMEOUT_MS,
  );
});
