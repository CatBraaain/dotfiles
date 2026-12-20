import { createHmac, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const {
  FIXTURE_DIR: root,
  PI_TMUX_SOCKET: path,
  PI_TMUX_SESSION_ID: id,
  PI_TMUX_LAUNCH_TOKEN: token,
} = process.env;
const args = process.argv.slice(2);
const cwd = process.cwd();
const file = args.includes("--session")
  ? args[args.indexOf("--session") + 1]
  : join(process.env.PI_CODING_AGENT_SESSION_DIR || root, id + ".jsonl");
const log = { id, pid: process.pid, args, cwd, env: process.env, tty: process.stdin.isTTY };
appendFileSync(join(root, "launches.jsonl"), JSON.stringify(log) + "\n");
if (existsSync(join(root, "exit")) || existsSync(join(root, "exit-" + id))) process.exit(42);

const endpoint =
  process.platform === "win32" ? JSON.parse(readFileSync(path, "utf8")) : { pipe: path };
const socket = createConnection(endpoint.pipe);
const nonce = randomUUID();
let seq = 0;
function sign(text) {
  return createHmac("sha256", endpoint.secret).update(text).digest("hex");
}
function send(frame) {
  socket.write(JSON.stringify(frame) + "\n");
}
function call(op, fields) {
  send({ op, seq: ++seq, ...fields });
}
function bind(proof) {
  call("bridge", { id, token, pid: process.pid, proof });
}
function publishMetadata(startup) {
  const pending = process.env.FIXTURE_PENDING === "1";
  call("metadata", { cwd, file, startup, reloadReadiness: pending ? "pending" : "drained" });
}

process.stdin.setRawMode(true);
let input = "";
function paint() {
  process.stdout.write(id + ":" + input + "\r\n");
}
process.stdin.on("data", (chunk) => {
  input += chunk.toString();
  paint();
});
socket.once("close", () => process.exit(0));
socket.once("connect", () => {
  if (endpoint.secret) send({ nonce });
  else bind();
});
createInterface({ input: socket }).on("line", (line) => {
  const frame = JSON.parse(line);
  if (frame.ok === false) throw new Error(frame.error);
  if (frame.event === "challenge") {
    if (frame.proof !== sign("server:" + nonce + ":" + frame.nonce)) process.exit(1);
    bind(sign("client:" + frame.nonce));
  }
  if (frame.seq === 1) {
    if (frame.result.source.pid !== process.pid) process.exit(1);
    const gate = join(root, "hold-" + id);
    const all = join(root, "hold");
    function ready() {
      if (existsSync(join(root, "exit"))) process.exit(42);
      if (existsSync(gate) || existsSync(all)) {
        setTimeout(ready, 10);
        return;
      }
      publishMetadata("ready");
    }
    if (process.env.PI_TMUX_STARTUP_MODE === "create") publishMetadata("accepted");
    if (!process.env.FIXTURE_UNPUBLISHED) {
      call("publish", { notification: { kind: "state", state: "waiting-user", title: null } });
    }
    ready();
  }
  if (frame.event === "quit") {
    if (!process.env.FIXTURE_IGNORE_QUIT) process.exit(0);
    writeFileSync(join(root, "quit-" + id), String(process.pid));
  }
  if (frame.event === "paint") paint();
  if (frame.event === "message") {
    appendFileSync(join(root, "messages.jsonl"), JSON.stringify(frame.message) + "\n");
    if (!process.env.FIXTURE_HOLD_MESSAGES) call("consume", { messageId: frame.message.id });
  }
  if (frame.event === "view") {
    writeFileSync(join(root, "view.json"), JSON.stringify(frame.receipt));
    call("viewed", { viewId: frame.viewId, recorded: true });
  }
});
