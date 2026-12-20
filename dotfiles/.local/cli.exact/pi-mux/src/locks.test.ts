import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configuration } from "./configuration";
import { canonicalSocketPath, LockBusyError, withLock } from "./locks";

test("keeps the same socket lock when a regular endpoint appears between realpath and readlink through a directory alias", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "mux-lock-")));
  try {
    const directory = join(root, "private");
    const alias = join(root, "alias");
    fs.mkdirSync(directory);
    fs.symlinkSync(directory, alias, process.platform === "win32" ? "junction" : "dir");
    const socket = join(directory, "server.sock");
    const linked = join(alias, "server.sock");
    const owner = { ...configuration(), socket, stateDirectory: join(root, "first") };
    const contender = { ...owner, socket: linked, stateDirectory: join(root, "second") };
    await withLock(owner, async () => {
      const readlink = fs.readlinkSync;
      const hook = spyOn(fs, "readlinkSync").mockImplementation((...args: unknown[]) => {
        if (args[0] === linked) fs.writeFileSync(socket, "{}", { flag: "wx" });
        return Reflect.apply(readlink, fs, args);
      });
      try {
        await assert.rejects(
          withLock(contender, async () => {}, "try"),
          LockBusyError,
        );
      } finally {
        hook.mockRestore();
      }
      assert.equal(fs.readFileSync(socket, "utf8"), "{}");
      assert.equal(canonicalSocketPath(linked), socket);
    });
    await withLock(contender, async () => {}, "try");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
