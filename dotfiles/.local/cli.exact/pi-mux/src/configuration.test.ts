import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { configuration } from "./configuration";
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

describe("dedicated server configuration", () => {
  it("derives the POSIX socket from the runtime state root by default", () => {
    withEnvironment({ XDG_RUNTIME_DIR: "/isolated runtime", PI_TMUX_SOCKET: undefined }, () => {
      const config = configuration(linux);

      assert.equal(config.socket, join("/isolated runtime", "pi-tmux", "server.sock"));
    });
  });

  it("prefers PI_TMUX_SOCKET on POSIX", () => {
    withEnvironment(
      { XDG_RUNTIME_DIR: "/isolated runtime", PI_TMUX_SOCKET: "/custom/mux/server.sock" },
      () => {
        const config = configuration(linux);

        assert.equal(config.socket, "/custom/mux/server.sock");
      },
    );
  });

  it("derives the Windows socket from ~/.local/state by default", () => {
    withEnvironment({ XDG_RUNTIME_DIR: "/ignored", PI_TMUX_SOCKET: undefined }, () => {
      const config = configuration(windows);

      assert.equal(config.socket, join(homedir(), ".local", "state", "pi-tmux", "server.sock"));
    });
  });

  it("prefers PI_TMUX_SOCKET on Windows", () => {
    withEnvironment({ PI_TMUX_SOCKET: "/custom mux/server.sock" }, () => {
      const config = configuration(windows);

      assert.equal(config.socket, "/custom mux/server.sock");
    });
  });

  it("rejects a relative or empty PI_TMUX_SOCKET on both platforms", () => {
    for (const value of ["relative/server.sock", ""]) {
      withEnvironment({ PI_TMUX_SOCKET: value }, () => {
        for (const api of [linux, windows])
          assert.throws(() => configuration(api), /PI_TMUX_SOCKET must be absolute/, value);
      });
    }
  });

  it("removes the parent's terminal, conversation, group, ticket and launch identity", () => {
    const inherited = {
      PI_TMUX_SOCKET: "/custom/server.sock",
      PI_TMUX_SESSION_ID: "parent",
      PI_TMUX_LAUNCH_TOKEN: "old",
      PI_AGENT_GROUP_ID: "parent-group",
      PI_MUX_AGENT_ORIGIN: "machine",
      PI_SESSION_ID: "parent",
      TICKET_DISPATCH_ID: "ticket",
      TMUX: "parent",
      TMUX_PANE: "%1",
    };
    withEnvironment({ ...inherited, PI_CODING_AGENT_SESSION_DIR: "/custom/sessions" }, () => {
      const { agentStartOrigin, env, socket } = configuration();
      assert.equal(socket, inherited.PI_TMUX_SOCKET);
      assert.equal(agentStartOrigin, "machine");
      assert.equal(env.PI_CODING_AGENT_SESSION_DIR, "/custom/sessions");
      for (const name of Object.keys(inherited)) assert.equal(env[name], undefined, name);
    });
  });
});
