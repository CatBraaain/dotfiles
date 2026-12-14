import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createServer } from "node:net";
import { describe, it } from "bun:test";
import type { ExecResult } from "@earendil-works/pi-coding-agent";
import {
  detectManagedPane,
  stateOptionValue,
  publishState,
  unsetStateOption,
  stateCommandArgs,
  tmuxCommandArgs,
  type CommandRunner,
  type ManagedPaneBinding,
} from "./session-state-tmux.ts";

interface CommandCall {
  file: string;
  args: string[];
}

const DEDICATED_SOCKET = "/run/user/dedicated/pi-tmux/server.sock";
const TEST_TOKEN = randomUUID();

const verifiedBinding: ManagedPaneBinding = {
  socketPath: DEDICATED_SOCKET,
  serverPid: process.pid,
  paneId: "%0",
  token: TEST_TOKEN,
  pid: process.pid,
};
function completedResult(stdout: string, code = 0, stderr = ""): ExecResult {
  return { stdout, stderr, code, killed: false, truncated: false };
}

type TmuxKeywordResponse = () => ExecResult | Promise<ExecResult>;

class FakeTmuxServer {
  readonly commands: CommandCall[] = [];
  launchRecord = "";
  private readonly paneOptions = new Map<string, string>();

  constructor(
    private readonly responses: Partial<Record<string, TmuxKeywordResponse>> = {},
    private readonly socketPath: string = DEDICATED_SOCKET,
  ) {}

  setPaneOption(paneId: string, value: string | undefined): void {
    if (value === undefined) this.paneOptions.delete(paneId);
    else this.paneOptions.set(paneId, value);
  }

  paneOptionOf(paneId: string): string | undefined {
    return this.paneOptions.get(paneId);
  }

  readonly run: CommandRunner = async (file, args) => {
    this.commands.push({ file, args });
    const keyword = file === "pi-mux" ? "state" : args[2]!;
    const custom = this.responses[keyword]?.();
    if (custom) return custom;
    if (keyword === "display-message") return completedResult(this.verifiedFieldsLine());
    if (keyword === "state") {
      const source = JSON.parse(args[args.indexOf("--source") + 1]!);
      if (args.includes("--clear")) this.paneOptions.delete(source.pane);
      else
        this.paneOptions.set(
          source.pane,
          stateOptionValue(
            args[1]!,
            args[2] as "running",
            JSON.parse(args[args.indexOf("--title") + 1]!),
          ),
        );
      return completedResult("");
    }
    return completedResult(`unexpected tmux keyword: ${keyword}`, 1);
  };

  private verifiedFieldsLine(): string {
    const fields = [
      this.socketPath,
      String(process.pid),
      "%0",
      this.launchRecord,
      String(process.pid),
    ];
    return fields.join("\t");
  }
}

function dedicatedEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    TMUX: `${DEDICATED_SOCKET},${process.pid}`,
    TMUX_PANE: "%0",
    PI_TMUX_LAUNCH_TOKEN: TEST_TOKEN,
    ...overrides,
  };
}

function launchRecordOf(token: string): string {
  return JSON.stringify({ id: "session", pid: process.pid, token });
}

async function createDedicatedCandidate() {
  mkdirSync("/tmp/work/dotfiles", { recursive: true });
  const runtimeDir = mkdtempSync("/tmp/work/dotfiles/session-state-tmux-unit-");
  const socketPath = join(runtimeDir, "pi-tmux", "server.sock");
  mkdirSync(dirname(socketPath), { recursive: true });
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(socketPath, resolve);
  });
  const env = {
    TMUX: `${socketPath},${process.pid}`,
    TMUX_PANE: "%0",
    PI_TMUX_LAUNCH_TOKEN: TEST_TOKEN,
  };
  return {
    env,
    socketPath,
    async cleanup() {
      await new Promise<void>((resolve) => socket.close(() => resolve()));
      rmSync(runtimeDir, { recursive: true, force: true });
    },
  };
}

describe("state option value", () => {
  it("builds one JSON object with a null title when no name is set", () => {
    assert.equal(
      stateOptionValue("s1", "running"),
      '{"version":1,"sessionId":"s1","state":"running","title":null}',
    );
  });

  it("preserves title text through JSON and direct argv passing", async () => {
    const title = "Quoted 'title' \"\n; $(touch /unsafe) #{pane_id}";
    const server = new FakeTmuxServer();
    assert.deepEqual(await publishState(server.run, verifiedBinding, "s1", "running", title), {
      status: "published",
    });
    assert.deepEqual(JSON.parse(server.paneOptionOf("%0")!), {
      version: 1,
      sessionId: "s1",
      state: "running",
      title,
    });
    assert.equal(server.commands[0]!.args.includes("-F"), false);
  });
});

describe("state command builder", () => {
  it("passes source and title as single JSON arguments without tmux expansion", () => {
    const title = "Quoted 'title' \"\n; $(touch /unsafe) #{pane_id}";
    const args = stateCommandArgs(verifiedBinding, "s1", [
      "running",
      "--title",
      JSON.stringify(title),
    ]);
    assert.deepEqual(args.slice(0, 3), ["state", "s1", "running"]);
    assert.equal(JSON.parse(args[args.indexOf("--title") + 1]!), title);
    assert.deepEqual(JSON.parse(args[args.indexOf("--source") + 1]!), {
      socket: DEDICATED_SOCKET,
      serverPid: process.pid,
      pane: "%0",
      pid: process.pid,
      token: TEST_TOKEN,
    });
    assert.equal(args.includes("-F"), false);
  });
});

describe("detectManagedPane", () => {
  it("does not run and treats the environment as unmanaged when TMUX is missing", async () => {
    const server = new FakeTmuxServer();
    const detection = await detectManagedPane(server.run, DEDICATED_SOCKET, {});
    assert.deepEqual(detection, { status: "unmanaged" });
    assert.deepEqual(server.commands, []);
  });

  it("does not run and treats a non-dedicated TMUX or missing TMUX_PANE as unmanaged", async () => {
    for (const overrides of [
      { TMUX: "/other/socket,4242" },
      { TMUX_PANE: undefined },
      { TMUX: undefined },
    ] as const) {
      const server = new FakeTmuxServer();
      const detection = await detectManagedPane(
        server.run,
        DEDICATED_SOCKET,
        dedicatedEnv(overrides),
      );
      assert.deepEqual(
        detection,
        { status: "unmanaged" },
        `overrides: ${JSON.stringify(overrides)}`,
      );
      assert.deepEqual(server.commands, []);
    }
  });

  it("does not run for a candidate without a socket file", async () => {
    const runtimeDir = mkdtempSync("/tmp/work/dotfiles/session-state-tmux-unit-");
    try {
      const socketPath = join(runtimeDir, "pi-tmux/server.sock");
      const env = { TMUX: `${socketPath},${process.pid}`, TMUX_PANE: "%0" };
      const server = new FakeTmuxServer();
      const detection = await detectManagedPane(server.run, socketPath, env);
      assert.deepEqual(detection, { status: "unmanaged" });
      assert.deepEqual(server.commands, []);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "does not run or retry when the socket check throws",
    async () => {
      const runtimeDir = mkdtempSync("/tmp/work/dotfiles/session-state-tmux-unit-");
      try {
        const socketPath = join(runtimeDir, "server.sock");
        symlinkSync(socketPath, socketPath);
        const server = new FakeTmuxServer();
        const env = dedicatedEnv({ TMUX: `${socketPath},${process.pid}` });
        const detection = await detectManagedPane(server.run, socketPath, env);
        assert.equal(detection.status, "failed");
        assert.deepEqual(server.commands, []);
      } finally {
        rmSync(runtimeDir, { recursive: true, force: true });
      }
    },
  );

  it("returns a binding as managed when all initial verification fields match", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const server = new FakeTmuxServer({}, candidate.socketPath);
      const detection = await detectManagedPane(server.run, candidate.socketPath, candidate.env);
      assert.deepEqual(detection, {
        status: "managed",
        binding: { ...verifiedBinding, socketPath: candidate.socketPath },
      });
      assert.equal(server.commands.length, 1);
      const call = server.commands[0]!;
      assert.equal(call.file, "tmux");
      assert.deepEqual(call.args.slice(0, 3), ["-S", candidate.socketPath, "display-message"]);
      assert.ok(call.args.join(" ").includes("#{socket_path}"));
      assert.ok(call.args.join(" ").includes("#{pane_pid}"));
    } finally {
      await candidate.cleanup();
    }
  });

  it("does not mark the pane as managed when the server PID, pane ID, or launch token does not match", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const selfPid = process.pid;
      const socketPath = candidate.socketPath;
      const launch = launchRecordOf(TEST_TOKEN);
      const matching = [socketPath, String(process.pid), "%0", launch, String(selfPid)].join("\t");
      const mismatchedReplies = [
        ["serverPid", [socketPath, "not-a-pid", "%0", launch, String(selfPid)].join("\t")],
        ["paneId", [socketPath, String(process.pid), "%9", launch, String(selfPid)].join("\t")],
        [
          "launchToken",
          [
            socketPath,
            String(process.pid),
            "%0",
            launchRecordOf(randomUUID()),
            String(selfPid),
          ].join("\t"),
        ],
        [
          "socket",
          ["/other/socket", String(process.pid), "%0", launch, String(selfPid)].join("\t"),
        ],
      ] as const;
      for (const [field, reply] of mismatchedReplies) {
        const server = new FakeTmuxServer(
          { "display-message": () => completedResult(reply) },
          socketPath,
        );
        const detection = await detectManagedPane(
          server.run,
          candidate.socketPath,
          candidate.env,
          selfPid,
        );
        assert.deepEqual(detection, { status: "unmanaged" }, `field: ${field}`);
      }

      const verified = new FakeTmuxServer(
        { "display-message": () => completedResult(matching) },
        socketPath,
      );
      assert.deepEqual(
        await detectManagedPane(verified.run, candidate.socketPath, candidate.env, selfPid),
        {
          status: "managed",
          binding: { ...verifiedBinding, socketPath },
        },
      );
    } finally {
      await candidate.cleanup();
    }
  });

  it("adopts a pane without a launch record only when no launch token is set", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const socketPath = candidate.socketPath;
      const server = new FakeTmuxServer(
        {
          "display-message": () =>
            completedResult(
              [socketPath, String(process.pid), "%0", "", String(process.pid)].join("\t"),
            ),
        },
        socketPath,
      );
      const detection = await detectManagedPane(server.run, candidate.socketPath, {
        ...candidate.env,
        PI_TMUX_LAUNCH_TOKEN: undefined,
      });
      assert.equal(detection.status, "managed");
      assert.match(
        detection.status === "managed" ? detection.binding.token : "",
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    } finally {
      await candidate.cleanup();
    }
  });

  it("captures the reply server PID instead of the TMUX environment value", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const socketPath = candidate.socketPath;
      const server = new FakeTmuxServer({}, socketPath);
      const detection = await detectManagedPane(server.run, candidate.socketPath, {
        ...candidate.env,
        TMUX: `${socketPath},9999`,
      });
      assert.deepEqual(detection, {
        status: "managed",
        binding: { ...verifiedBinding, socketPath },
      });
    } finally {
      await candidate.cleanup();
    }
  });

  it("verifies a Windows pane without a socket file", async () => {
    const socketPath = join(homedir(), ".local", "state", "pi-tmux", "server.sock");
    const server = new FakeTmuxServer({}, socketPath);
    const detection = await detectManagedPane(
      server.run,
      socketPath,
      { TMUX: `${socketPath},7`, TMUX_PANE: "%0" },
      process.pid,
      "win32",
    );
    assert.equal(detection.status, "managed");
    if (detection.status === "managed") {
      assert.equal(detection.binding.socketPath, socketPath);
      assert.equal(detection.binding.serverPid, process.pid);
      assert.equal(detection.binding.paneId, "%0");
      assert.equal(detection.binding.pid, process.pid);
      assert.match(
        detection.binding.token,
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      );
    }
  });

  it("retries a rejected verification command", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const failed = new FakeTmuxServer(
        { "display-message": () => Promise.reject(new Error("worker rejected")) },
        candidate.socketPath,
      );
      assert.deepEqual(await detectManagedPane(failed.run, candidate.socketPath, candidate.env), {
        status: "retry",
        message: "worker rejected",
      });
    } finally {
      await candidate.cleanup();
    }
  });

  it("retries empty, short and overlong replies", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const { socketPath, env } = candidate;
      const prefix = [socketPath, process.pid, "%0", ""].join("\t");
      for (const reply of ["", prefix, `${prefix}\t42\textra`, `${prefix}\t42\t\r\n`]) {
        const detection = await detectManagedPane(
          async () => completedResult(reply),
          socketPath,
          env,
        );
        assert.equal(detection.status, "retry", JSON.stringify(reply));
      }
    } finally {
      await candidate.cleanup();
    }
  });

  it("accepts an empty fifth field when the first four fields match", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const { socketPath, env } = candidate;
      const reply = [socketPath, process.pid, "%0", "", ""].join("\t");
      const emptyPanePid = await detectManagedPane(
        async () => completedResult(`${reply}\r\n`),
        socketPath,
        env,
      );
      assert.equal(emptyPanePid.status, "managed");
    } finally {
      await candidate.cleanup();
    }
  });

  it("stops only on clear server or pane errors from stderr on a normal nonzero exit", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const { socketPath, env } = candidate;
      for (const stderr of [
        "no such server",
        "no server running",
        `no server running on ${socketPath}\n`,
        "psmux: no server running on default\r\n",
        "can't find pane: %0",
        "tmux: no such pane: %0",
        `error connecting to ${socketPath} (No such file or directory)\n`,
      ]) {
        const detection = await detectManagedPane(
          async () => completedResult("", 1, stderr),
          socketPath,
          env,
        );
        assert.deepEqual(detection, { status: "failed", message: stderr }, stderr);
      }
    } finally {
      await candidate.cleanup();
    }
  });

  it("retries unknown exits and does not infer a missing server from stdout or a spawn error", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const { socketPath, env } = candidate;
      for (const result of [
        completedResult("", 1, "spawn tmux ENOENT"),
        completedResult("", 1, "spawn tmux: No such file or directory"),
        completedResult("", 75, "temporarily unavailable"),
        completedResult("no server running", 1),
        completedResult("", 1, `error connecting to ${socketPath} (Permission denied)`),
        completedResult("", 1, "error connecting to /no server running (Permission denied)"),
      ]) {
        const detection = await detectManagedPane(async () => result, socketPath, env);
        assert.equal(detection.status, "retry", JSON.stringify(result));
      }
    } finally {
      await candidate.cleanup();
    }
  });

  it("retries an interrupted verification even with a missing-server diagnostic", async () => {
    const candidate = await createDedicatedCandidate();
    try {
      const server = new FakeTmuxServer(
        {
          "display-message": () => ({ ...completedResult("", 1, "no such server"), killed: true }),
        },
        candidate.socketPath,
      );
      assert.deepEqual(await detectManagedPane(server.run, candidate.socketPath, candidate.env), {
        status: "retry",
        message: "Process was interrupted or timed out",
      });
    } finally {
      await candidate.cleanup();
    }
  });
});

describe("publishState", () => {
  for (const state of ["running", "waiting-approval", "waiting-user"] as const) {
    it(`publishes ${state} with one set and no read`, async () => {
      const server = new FakeTmuxServer();
      assert.deepEqual(await publishState(server.run, verifiedBinding, "s1", state), {
        status: "published",
      });
      assert.equal(server.commands.length, 1);
      assert.equal(server.paneOptionOf("%0"), stateOptionValue("s1", state));
      assert.equal(server.commands[0]!.args.includes("-F"), false);
    });
  }
  for (const [outcome, expected] of [
    [completedResult("", 1, "cannot set"), { status: "failed", message: "cannot set" }],
    [
      { ...completedResult("", 1, "interrupted"), killed: true },
      { status: "failed", message: "Process was interrupted or timed out" },
    ],
  ] as const) {
    it("propagates process failure without another command", async () => {
      const server = new FakeTmuxServer({ state: () => outcome });
      assert.deepEqual(await publishState(server.run, verifiedBinding, "s1", "running"), expected);
      assert.equal(server.commands.length, 1);
    });
  }
});

describe("unsetStateOption", () => {
  it("removes the pane-local value", async () => {
    const server = new FakeTmuxServer();
    server.setPaneOption("%0", stateOptionValue("s1", "running"));

    const outcome = await unsetStateOption(server.run, verifiedBinding, "s1");

    assert.deepEqual(outcome, { status: "published" });
    assert.equal(server.paneOptionOf("%0"), undefined);
  });

  it("returns a failure for a non-zero process exit", async () => {
    const failed = new FakeTmuxServer({
      state: () => completedResult("", 1, "cannot unset option"),
    });
    assert.deepEqual(await unsetStateOption(failed.run, verifiedBinding, "s1"), {
      status: "failed",
      message: "cannot unset option",
    });

    const thrown = new FakeTmuxServer({
      state: () => Promise.reject(new Error("process spawn failed")),
    });
    assert.deepEqual(await unsetStateOption(thrown.run, verifiedBinding, "s1"), {
      status: "failed",
      message: "process spawn failed",
    });
  });
});

describe("pane publication failure boundaries", () => {
  it("rejects a relative socket path before dispatch", () => {
    assert.throws(() => tmuxCommandArgs("relative/socket", []), /must be absolute/);
  });

  it("does not trust a regular file as a managed socket", async () => {
    const runtimeDir = mkdtempSync("/tmp/work/dotfiles/session-state-file-marker-");
    const socketPath = join(runtimeDir, "pi-tmux", "server.sock");
    mkdirSync(dirname(socketPath), { recursive: true });
    writeFileSync(socketPath, "not a socket");
    const server = new FakeTmuxServer({}, socketPath);
    try {
      const env = { TMUX: `${socketPath},${process.pid}`, TMUX_PANE: "%0" };
      assert.deepEqual(await detectManagedPane(server.run, socketPath, env), {
        status: "unmanaged",
      });
      assert.deepEqual(server.commands, []);
    } finally {
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  });

  it("treats a nonzero process exit code as failure", async () => {
    const server = new FakeTmuxServer({
      state: () => completedResult("", 1, "nonzero"),
    });
    assert.deepEqual(await publishState(server.run, verifiedBinding, "s1", "running"), {
      status: "failed",
      message: "nonzero",
    });
  });

  it("rejects truncated inspection output", async () => {
    const candidate = await createDedicatedCandidate();
    const server = new FakeTmuxServer(
      {
        "display-message": () => ({
          stdout: "partial output",
          stderr: "can't find pane: %0",
          code: 1,
          killed: false,
          truncated: true,
        }),
      },
      candidate.socketPath,
    );
    try {
      assert.deepEqual(await detectManagedPane(server.run, candidate.socketPath, candidate.env), {
        status: "retry",
        message: "Process output was truncated",
      });
    } finally {
      await candidate.cleanup();
    }
  });
});
