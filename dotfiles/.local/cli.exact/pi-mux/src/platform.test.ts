import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { platformFor } from "./platform";

const linux = platformFor("linux");
const windows = platformFor("win32");

describe("runtime paths", () => {
  it("derives the POSIX runtime root from XDG_RUNTIME_DIR", () => {
    assert.equal(
      linux.runtimeStateRoot({ XDG_RUNTIME_DIR: "/isolated runtime" }),
      "/isolated runtime",
    );
  });

  it.skipIf(process.platform === "win32")(
    "falls back to /run/user on POSIX without XDG_RUNTIME_DIR",
    () => {
      assert.equal(linux.runtimeStateRoot({}), `/run/user/${process.getuid!()}`);
    },
  );

  it("rejects a relative POSIX runtime root", () => {
    assert.throws(
      () => linux.runtimeStateRoot({ XDG_RUNTIME_DIR: "relative" }),
      /must be absolute/,
    );
  });

  it("uses ~/.local/state on Windows regardless of XDG_RUNTIME_DIR", () => {
    assert.equal(
      windows.runtimeStateRoot({ XDG_RUNTIME_DIR: "/isolated" }),
      join(homedir(), ".local", "state"),
    );
  });

  it.skipIf(process.platform === "win32")("uses an abstract socket on POSIX", () => {
    assert.equal(linux.lockAddress("abc123"), `\0pi-mux-${process.getuid!()}-abc123`);
  });

  it("uses a named pipe on Windows", () => {
    assert.equal(windows.lockAddress("abc123"), "\\\\.\\pipe\\pi-mux-abc123");
  });
});

describe("directory and file safety", () => {
  const uid = process.getuid?.() ?? 1000;
  const owned = { isDirectory: () => true, uid, mode: 0o700 };
  const foreign = { isDirectory: () => true, uid: uid + 1, mode: 0o700 };
  const groupReadable = { isDirectory: () => true, uid, mode: 0o750 };
  const notDirectory = { isDirectory: () => false, uid, mode: 0o700 };

  it.skipIf(process.platform === "win32")("enforces ownership and mode on POSIX", () => {
    linux.assertDirectorySafety(owned, "/runtime");
    for (const stat of [foreign, groupReadable, notDirectory])
      assert.throws(
        () => linux.assertDirectorySafety(stat, "/runtime"),
        /Unsafe runtime directory/,
      );
  });

  it("checks only the directory type on Windows", () => {
    for (const stat of [owned, foreign, groupReadable])
      windows.assertDirectorySafety(stat, "C:\\state");
    assert.throws(
      () => windows.assertDirectorySafety(notDirectory, "C:\\state"),
      /Unsafe runtime directory/,
    );
  });

  it.skipIf(process.platform === "win32")(
    "verifies cache entry ownership and mode on POSIX",
    () => {
      assert.equal(linux.ownedFileEntry(owned), true);
      assert.equal(linux.ownedFileEntry(groupReadable), false);
    },
  );

  it("accepts group-readable cache entries on Windows", () => {
    assert.equal(windows.ownedFileEntry(groupReadable), true);
  });
});

describe("process inspection", () => {
  const dead = (() => {
    const child = Bun.spawn([process.execPath, "-e", ""]);
    return { pid: child.pid, exited: child.exited };
  })();

  it("checks liveness on both platforms", async () => {
    assert.equal(linux.processIsAlive(process.pid), true);
    assert.equal(windows.processIsAlive(process.pid), true);
    await dead.exited;
    assert.equal(linux.processIsAlive(dead.pid), false);
    assert.equal(windows.processIsAlive(dead.pid), false);
  });

  it.skipIf(process.platform !== "linux")(
    "treats an exited process that its parent has not reaped as not running",
    async () => {
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          'const child = Bun.spawn(["/bin/sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });\nconsole.log(child.pid);\nawait Bun.sleep(60_000);',
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
      );
      try {
        const { value } = await holder.stdout.getReader().read();
        const pid = Number(new TextDecoder().decode(value));
        assert.ok(Number.isSafeInteger(pid) && pid > 0, `No child pid from the holder: ${pid}`);
        process.kill(holder.pid, "SIGSTOP");
        process.kill(pid, "SIGKILL");
        const deadline = Date.now() + 5_000;
        while (!linux.processHasExited(pid) && Date.now() < deadline) await Bun.sleep(10);
        assert.equal(linux.processHasExited(pid), true);
        assert.equal(linux.processIsRunning(pid), false);
      } finally {
        holder.kill("SIGCONT");
        holder.kill();
        await holder.exited;
      }
    },
    16_000,
  );
});
