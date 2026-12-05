import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { tmuxConfiguration } from "./configuration";
import { platformFor } from "./platform";

const linux = platformFor("linux");
const windows = platformFor("win32");

function withEnvironment<T>(changes: Record<string, string | undefined>, run: () => T): T {
  const previous = Object.fromEntries(Object.keys(changes).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("tmux configuration paths", () => {
  it("derives the POSIX socket from the runtime state root by default", () => {
    withEnvironment({ XDG_RUNTIME_DIR: "/isolated runtime", PI_TMUX_SOCKET: undefined }, () => {
      const config = tmuxConfiguration(linux);
      assert.equal(config.directory, "/isolated runtime/pi-tmux");
      assert.equal(config.socket, "/isolated runtime/pi-tmux/server.sock");
      assert.equal(config.tmuxConfig, join(homedir(), ".config", "tmux", "pi.conf"));
    });
  });

  it("prefers PI_TMUX_SOCKET and derives the POSIX directory from it", () => {
    withEnvironment(
      { XDG_RUNTIME_DIR: "/isolated runtime", PI_TMUX_SOCKET: "/custom/mux/server.sock" },
      () => {
        const config = tmuxConfiguration(linux);
        assert.equal(config.directory, "/custom/mux");
        assert.equal(config.socket, "/custom/mux/server.sock");
        assert.equal(config.tmuxConfig, join(homedir(), ".config", "tmux", "pi.conf"));
      },
    );
  });

  it("derives the Windows socket from ~/.local/state and the psmux configuration by default", () => {
    withEnvironment({ XDG_RUNTIME_DIR: "/ignored", PI_TMUX_SOCKET: undefined }, () => {
      const config = tmuxConfiguration(windows);
      assert.equal(config.directory, join(homedir(), ".local", "state", "pi-tmux"));
      assert.equal(config.socket, join(homedir(), ".local", "state", "pi-tmux", "server.sock"));
      assert.equal(config.tmuxConfig, join(homedir(), ".config", "psmux", "pi.conf"));
    });
  });

  it("prefers PI_TMUX_SOCKET on Windows without changing the psmux configuration", () => {
    withEnvironment({ PI_TMUX_SOCKET: "/custom mux/server.sock" }, () => {
      const config = tmuxConfiguration(windows);
      assert.equal(config.directory, "/custom mux");
      assert.equal(config.socket, "/custom mux/server.sock");
      assert.equal(config.tmuxConfig, join(homedir(), ".config", "psmux", "pi.conf"));
    });
  });

  it("rejects a relative or empty PI_TMUX_SOCKET on both platforms", () => {
    for (const value of ["relative/server.sock", ""]) {
      withEnvironment({ PI_TMUX_SOCKET: value }, () => {
        for (const api of [linux, windows])
          assert.throws(() => tmuxConfiguration(api), /PI_TMUX_SOCKET must be absolute/, value);
      });
    }
  });

  it("keeps PI_TMUX_SOCKET in the environment handed to tmux and panes", () => {
    withEnvironment({ PI_TMUX_SOCKET: "/custom/server.sock" }, () => {
      assert.equal(tmuxConfiguration(linux).env.PI_TMUX_SOCKET, "/custom/server.sock");
      assert.equal(tmuxConfiguration(windows).env.PI_TMUX_SOCKET, "/custom/server.sock");
    });
  });
});
