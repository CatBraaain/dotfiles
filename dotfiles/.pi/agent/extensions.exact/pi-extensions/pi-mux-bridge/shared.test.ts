import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, it, spyOn, type Mock } from "bun:test";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import { parse } from "shell-quote";
import * as executable from "./executable.ts";
import {
  attachCommand,
  inspectManagedPane,
  inspectTmuxPaths,
  resolvedTmuxPaths,
  resolveTmuxPaths,
  tmuxArgs,
  type TmuxPaths,
  type TmuxPathsSource,
} from "./shared.ts";

const PATHS: TmuxPaths = {
  socketPath: "/isolated/pi-tmux/server.sock",
  configPath: "/isolated/tmux/pi.conf",
};
const INSPECT_COMMAND = "pi-mux inspect --paths";

function pathsOutput(paths: TmuxPaths = PATHS): string {
  return `${JSON.stringify({ socket: paths.socketPath, config: paths.configPath })}\n`;
}

function completedResult(stdout: string, code = 0, stderr = ""): ExecResult {
  return { stdout, stderr, code, killed: false, truncated: false };
}

describe("dedicated tmux paths from pi-mux", () => {
  let resolver: Mock<typeof executable.resolvePiMuxExecutable>;

  beforeEach(() => {
    resolver = spyOn(executable, "resolvePiMuxExecutable").mockReturnValue("pi-mux");
  });

  afterEach(() => {
    resolver.mockRestore();
  });

  it("passes the socket and config reported by pi-mux inspect --paths to every tmux call", async () => {
    const calls: unknown[][] = [];
    const resolution = await inspectTmuxPaths(async (file, args, options) => {
      calls.push([file, args, options]);
      return completedResult(pathsOutput());
    });
    assert.deepEqual(resolution, { paths: PATHS });
    assert.deepEqual(calls, [["pi-mux", ["inspect", "--paths"], { timeout: 5_000 }]]);
    assert.deepEqual(tmuxArgs(PATHS, ["start-server"]), [
      "-S",
      PATHS.socketPath,
      "-f",
      PATHS.configPath,
      "start-server",
    ]);
  });

  for (const { name, result, failure } of [
    {
      name: "a nonzero exit",
      result: completedResult("", 1, "no such command: inspect"),
      failure: `${INSPECT_COMMAND} exited with code 1: no such command: inspect`,
    },
    {
      name: "a nonzero exit without output",
      result: completedResult("", 2),
      failure: `${INSPECT_COMMAND} exited with code 2`,
    },
    {
      name: "a timeout",
      result: { ...completedResult("", 143), killed: true },
      failure: `${INSPECT_COMMAND} was interrupted or timed out`,
    },
    {
      name: "truncated output",
      result: { ...completedResult(pathsOutput()), truncated: true },
      failure: `${INSPECT_COMMAND} output was truncated`,
    },
    {
      name: "invalid JSON",
      result: completedResult("not json"),
      failure: `${INSPECT_COMMAND} did not return JSON`,
    },
    {
      name: "a JSON array",
      result: completedResult('["/socket", "/config"]'),
      failure: `${INSPECT_COMMAND} did not return a JSON object`,
    },
    {
      name: "a relative socket path",
      result: completedResult(JSON.stringify({ socket: "relative/sock", config: "/c" })),
      failure: `${INSPECT_COMMAND} did not return absolute socket and config paths`,
    },
    {
      name: "a missing config path",
      result: completedResult(JSON.stringify({ socket: "/sock" })),
      failure: `${INSPECT_COMMAND} did not return absolute socket and config paths`,
    },
  ] as const) {
    it(`reports ${name} as a failure without paths`, async () => {
      assert.deepEqual(await inspectTmuxPaths(async () => result), { failure });
    });
  }

  it("reports a process that could not start", async () => {
    assert.deepEqual(
      await inspectTmuxPaths(async () => {
        throw new Error("spawn pi-mux ENOENT");
      }),
      { failure: `${INSPECT_COMMAND} could not run: spawn pi-mux ENOENT` },
    );
  });

  it("resolves once per extension and exposes the result synchronously", async () => {
    let runs = 0;
    const pi: TmuxPathsSource = {
      async exec() {
        runs++;
        return completedResult(pathsOutput());
      },
    };
    assert.equal(resolvedTmuxPaths(pi), undefined);
    assert.deepEqual(await resolveTmuxPaths(pi), { paths: PATHS });
    assert.deepEqual(resolvedTmuxPaths(pi), PATHS);
    assert.deepEqual(await resolveTmuxPaths(pi), { paths: PATHS });
    assert.equal(runs, 1);
    assert.equal(resolvedTmuxPaths({ exec: pi.exec }), undefined);
  });

  it("keeps a failed resolution unmanaged without running pi-mux again", async () => {
    let runs = 0;
    const pi: TmuxPathsSource = {
      async exec() {
        runs++;
        return completedResult("", 1, "denied");
      },
    };
    assert.deepEqual(await resolveTmuxPaths(pi), {
      failure: `${INSPECT_COMMAND} exited with code 1: denied`,
    });
    assert.equal(resolvedTmuxPaths(pi), undefined);
    await resolveTmuxPaths(pi);
    assert.equal(runs, 1);
  });

  it("quotes the reconnect target without interpreting shell characters", () => {
    const target = { socketPath: "/isolated runtime/socket", tmuxSessionId: "$2" };
    assert.deepEqual(parse(attachCommand(target)), [
      "tmux",
      "-S",
      target.socketPath,
      "attach-session",
      "-t",
      "$2",
    ]);
  });

  function reply(socketPath: string, launch: string, pid = "4242") {
    return async () => ({
      stdout: [socketPath, "123", "%1", launch, pid].join("\t"),
      stderr: "",
      code: 0,
      killed: false,
      truncated: false,
    });
  }

  function launchRecordOf(token: string): string {
    return JSON.stringify({ id: "session", pid: 4242, token });
  }

  it("adopts a pane whose launch record matches the environment token", async () => {
    const token = randomUUID();
    const identity = await inspectManagedPane(
      reply(PATHS.socketPath, launchRecordOf(token)),
      PATHS,
      {
        TMUX: PATHS.socketPath + ",123,0",
        TMUX_PANE: "%1",
        PI_TMUX_LAUNCH_TOKEN: token,
      },
    );
    assert.deepEqual(identity, { pane: "%1", pid: 4242, serverPid: 123 });
  });

  it("adopts a pane without a launch record when no environment token is set", async () => {
    const identity = await inspectManagedPane(reply(PATHS.socketPath, ""), PATHS, {
      TMUX: PATHS.socketPath + ",123,0",
      TMUX_PANE: "%1",
    });
    assert.deepEqual(identity, { pane: "%1", pid: 4242, serverPid: 123 });
  });

  it("does not recognize a pane whose launch record token differs", async () => {
    const identity = await inspectManagedPane(
      reply(PATHS.socketPath, launchRecordOf(randomUUID())),
      PATHS,
      { TMUX: PATHS.socketPath + ",123,0", TMUX_PANE: "%1", PI_TMUX_LAUNCH_TOKEN: randomUUID() },
    );
    assert.equal(identity, undefined);
  });

  it("does not inspect an unrelated server", async () => {
    const pane = await inspectManagedPane(
      async () => {
        assert.fail("An unrelated server must not be queried");
      },
      PATHS,
      { TMUX: "/other/socket,1,0", TMUX_PANE: "%1" },
    );
    assert.equal(pane, undefined);
  });

  it("identifies the same Windows socket when psmux uses a forward slash before its label", async () => {
    const socketPath = "C:\\Profile\\.local\\state\\pi-tmux\\server.sock";
    const paths = { socketPath, configPath: "C:\\Profile\\pi.conf" };
    const token = randomUUID();
    const env = { TMUX: `${socketPath},55123,0`, TMUX_PANE: "%1", PI_TMUX_LAUNCH_TOKEN: token };
    const identity = await inspectManagedPane(
      reply("c:\\profile\\.local\\state\\pi-tmux/server.sock", launchRecordOf(token)),
      paths,
      env,
      "win32",
    );
    assert.deepEqual(identity, { pane: "%1", pid: 4242, serverPid: 123 });
    assert.equal(
      await inspectManagedPane(reply("C:\\Other\\server.sock", ""), paths, env, "win32"),
      undefined,
    );
  });
});
