import assert from "node:assert/strict";
import { describe, it, mock } from "bun:test";
import { ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import startupExtension, { updateCommand, type SpawnFn } from "./extension";

type SessionStartHandler = (event: { reason: string }, ctx: { hasUI: boolean }) => Promise<void>;

function loadExtension() {
  const child = new ChildProcess();
  const unref = mock(() => {});
  child.unref = unref;
  const spawnProcess = mock<SpawnFn>(() => child);
  let sessionStart: SessionStartHandler | undefined;
  startupExtension(
    {
      on: (name: string, handler: SessionStartHandler) => {
        if (name === "session_start") sessionStart = handler;
      },
    } as never,
    spawnProcess,
  );
  assert.ok(sessionStart);
  return { sessionStart, spawnProcess, child, unref };
}

describe("session start", () => {
  it("starts one detached update without waiting for it to finish", async () => {
    const { sessionStart, spawnProcess, unref } = loadExtension();
    await sessionStart({ reason: "startup" }, { hasUI: true });
    const { command, args } = updateCommand(process.platform, tmpdir());
    assert.deepEqual(spawnProcess.mock.calls, [
      [command, args, { detached: true, windowsHide: true, stdio: "ignore" }],
    ]);
    assert.equal(unref.mock.calls.length, 1);
  });

  it("skips startup without a UI", async () => {
    const { sessionStart, spawnProcess } = loadExtension();
    await sessionStart({ reason: "startup" }, { hasUI: false });
    assert.equal(spawnProcess.mock.calls.length, 0);
  });

  for (const reason of ["new", "resume", "fork", "reload"]) {
    it(`skips updates on ${reason}`, async () => {
      const { sessionStart, spawnProcess } = loadExtension();
      await sessionStart({ reason }, { hasUI: true });
      assert.equal(spawnProcess.mock.calls.length, 0);
    });
  }
});

describe("nonblocking update lock", () => {
  it("runs only pi.exe on Windows", () => {
    const tmpdir = join("C:", "temp");
    assert.deepEqual(updateCommand("win32", tmpdir), {
      command: "flock.exe",
      args: ["-n", join(tmpdir, "pi-update.lock"), "pi.exe", "update", "--all"],
    });
  });

  it("uses the temporary directory in the lock file path outside Windows", () => {
    assert.deepEqual(updateCommand("darwin", "/temp dir"), {
      command: "flock",
      args: ["-n", "/temp dir/pi-update.lock", "pi", "update", "--all"],
    });
  });
});

describe("update failures", () => {
  it("continues the session when spawn throws", async () => {
    const { sessionStart, spawnProcess } = loadExtension();
    spawnProcess.mockImplementation(() => {
      throw new Error("spawn failed");
    });
    await sessionStart({ reason: "startup" }, { hasUI: true });
    assert.equal(spawnProcess.mock.calls.length, 1);
  });

  it("handles asynchronous spawn errors when flock is missing", async () => {
    const { sessionStart, child } = loadExtension();
    await sessionStart({ reason: "startup" }, { hasUI: true });
    assert.doesNotThrow(() => child.emit("error", new Error("ENOENT")));
  });

  it("does not retry on lock contention or a failed update", async () => {
    const { sessionStart, spawnProcess, child } = loadExtension();
    await sessionStart({ reason: "startup" }, { hasUI: true });
    child.emit("exit", 1, null);
    assert.equal(spawnProcess.mock.calls.length, 1);
  });
});
