import assert from "node:assert/strict";
import { describe, it, spyOn } from "bun:test";
import * as executable from "./executable.ts";
import { inspectTmuxPaths } from "./shared.ts";

const resolvePiMuxExecutable = executable.resolvePiMuxExecutable;

describe("pi-mux bridge executable", () => {
  it("leaves executable lookup to the SDK on POSIX", () => {
    assert.equal(
      resolvePiMuxExecutable("linux", "", () => assert.fail("Windows file lookup must be skipped")),
      "pi-mux",
    );
  });

  it("passes the first available fully qualified Windows PATH candidate to the SDK", async () => {
    const expected = "D:\\Installed Tools\\pi-mux.exe";
    const checked: string[] = [];
    const resolver = spyOn(executable, "resolvePiMuxExecutable").mockImplementation(() =>
      resolvePiMuxExecutable(
        "win32",
        'relative;C:relative;\\root-relative;;C:\\Denied;"D:\\Installed Tools";E:\\Later',
        (candidate) => {
          checked.push(candidate);
          if (candidate === "C:\\Denied\\pi-mux.exe") throw new Error("Access denied");
          return candidate === expected;
        },
      ),
    );
    try {
      const socketPath = "/managed/server.sock";
      const configPath = "/managed/tmux.conf";
      const calls: string[] = [];
      const result = await inspectTmuxPaths(async (file) => {
        calls.push(file);
        return {
          code: 0,
          killed: false,
          stdout: JSON.stringify({ socket: socketPath, config: configPath }),
          stderr: "",
          truncated: false,
        };
      });
      assert.deepEqual(checked, ["C:\\Denied\\pi-mux.exe", expected]);
      assert.deepEqual(calls, [expected]);
      assert.deepEqual(result, { paths: { socketPath, configPath } });
    } finally {
      resolver.mockRestore();
    }
  });

  it("does not call the SDK if Windows PATH has no pi-mux.exe", async () => {
    const resolver = spyOn(executable, "resolvePiMuxExecutable").mockImplementation(() =>
      resolvePiMuxExecutable("win32", "C:\\Tools", () => false),
    );
    try {
      const result = await inspectTmuxPaths(async () => {
        assert.fail("The SDK must not be called without a resolved executable");
      });
      assert.deepEqual(result, {
        failure:
          "pi-mux inspect --paths could not run: pi-mux.exe not found on fully qualified Windows PATH directories",
      });
    } finally {
      resolver.mockRestore();
    }
  });
});
