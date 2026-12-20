import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseOperation } from "./cli-arguments";

const id = "startup-input-test";
const token = randomUUID();
const flag = "--startup-input-drained";
describe("startup input notification arguments", () => {
  const source = {
    socket: join(process.cwd(), "server.sock"),
    serverPid: 100,
    pid: 101,
    token,
  };
  const encoded = JSON.stringify(source);

  it("accepts only the source for startup input and keeps ordinary state routing", () => {
    assert.deepEqual(parseOperation(["state", id, flag, "--source", encoded]), {
      kind: "state",
      notification: { kind: "startup-input-drained" },
      id,
      source,
    });
    assert.deepEqual(parseOperation(["state", id, "--clear", "--source", encoded]), {
      kind: "state",
      id,
      source,
      notification: { kind: "clear" },
    });
    assert.deepEqual(
      parseOperation(["state", id, "waiting-user", "--source", encoded, "--title", "null"]),
      {
        kind: "state",
        id,
        source,
        notification: {
          kind: "state",
          settledMessageId: undefined,
          state: "waiting-user",
          title: null,
        },
      },
    );
  });

  it("rejects missing, malformed, or combined arguments", () => {
    for (const argv of [
      [flag],
      [flag, "--source"],
      [flag, "--source", "null"],
      [flag, "--source", encoded, "--source", encoded],
      [flag, "--source", encoded, "--title", "null"],
      [flag, "--clear", "--source", encoded],
      ["waiting-user", "--source", encoded, "--title", "null", flag],
      ["--clear", "--source", encoded, flag],
    ]) {
      assert.throws(() => parseOperation(["state", id, ...argv]), /state startup-input-test:/);
    }
  });
});
