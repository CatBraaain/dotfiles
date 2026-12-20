import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { clientProof, launchFor } from "./ipc.ts";
import { nextRetryMs } from "./extension.ts";

describe("bridge launch", () => {
  it("requires the launch ID, absolute socket path and issued token", () => {
    const id = "test-session";
    const socket = resolve("server.sock");
    const token = randomUUID();
    const env = { PI_TMUX_SOCKET: socket, PI_TMUX_SESSION_ID: id, PI_TMUX_LAUNCH_TOKEN: token };
    assert.deepEqual(launchFor(id, env), { socket, id, token });
    for (const override of [
      { PI_TMUX_SOCKET: "relative" },
      { PI_TMUX_SOCKET: socket + "\0" },
      { PI_TMUX_SESSION_ID: "other" },
      { PI_TMUX_LAUNCH_TOKEN: "missing" },
      { PI_TMUX_LAUNCH_TOKEN: undefined },
    ])
      assert.equal(launchFor(id, { ...env, ...override }), undefined);
  });

  it("authenticates the named pipe server before returning a proof bound to its challenge", () => {
    const nonce = randomUUID();
    const challenge = randomUUID();
    const secret = "b".repeat(64);
    function sign(message: string) {
      return createHmac("sha256", secret).update(message).digest("hex");
    }
    const frame = {
      event: "challenge",
      nonce: challenge,
      proof: sign(`server:${nonce}:${challenge}`),
    };
    assert.equal(clientProof(secret, nonce, frame), sign(`client:${challenge}`));
    assert.throws(() => clientProof(secret, randomUUID(), frame), /authentication/);
    for (const override of [
      { event: "paint" },
      { nonce: "" },
      { nonce: randomUUID() },
      { proof: "invalid" },
      { proof: "f".repeat(64) },
    ]) {
      assert.throws(() => clientProof(secret, nonce, { ...frame, ...override }), /authentication/);
    }
  });

  it("backs off to 30 seconds on Windows and uses one second on Linux", () => {
    for (const platform of ["win32", "linux"] as const) {
      const intervals = [1000];
      while (intervals.length < 7) intervals.push(nextRetryMs(intervals.at(-1)!, platform));
      assert.deepEqual(
        intervals,
        platform === "win32" ? [1000, 2000, 4000, 8000, 16000, 30000, 30000] : Array(7).fill(1000),
      );
    }
  });
});
