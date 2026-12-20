import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";

const { PI_TMUX_SOCKET: socket, PI_TMUX_SESSION_ID: id, PI_TMUX_LAUNCH_TOKEN: token } = process.env;
const cwd = realpathSync(process.cwd());
const file = join(process.env.PI_CODING_AGENT_SESSION_DIR || cwd, id + ".jsonl");
const endpoint =
  process.platform === "win32" ? JSON.parse(readFileSync(socket, "utf8")) : { pipe: socket };
const peer = createConnection(endpoint.pipe);
const nonce = randomUUID();

function sign(text) {
  return createHmac("sha256", endpoint.secret).update(text).digest("hex");
}

function send(frame) {
  peer.write(JSON.stringify(frame) + "\n");
}

function bind(proof) {
  send({ op: "bridge", seq: 1, id, token, pid: process.pid, proof });
}

peer.on("close", () => process.exit(0));
peer.on("connect", () => {
  if (endpoint.secret) send({ nonce });
  else bind();
});

await new Promise((resolve) => {
  createInterface({ input: peer }).on("line", (line) => {
    const frame = JSON.parse(line);
    if (frame.ok === false) throw new Error(frame.error);
    if (frame.event === "quit") process.exit(0);
    if (frame.event === "challenge") {
      assert.equal(frame.proof, sign(`server:${nonce}:${frame.nonce}`));
      bind(sign(`client:${frame.nonce}`));
    }
    if (frame.seq === 1) {
      assert.equal(frame.result.source.pid, process.pid);
      send({ op: "metadata", seq: 2, cwd, file, startup: "ready", reloadReadiness: "drained" });
    }
    if (frame.seq === 2) resolve();
  });
});
