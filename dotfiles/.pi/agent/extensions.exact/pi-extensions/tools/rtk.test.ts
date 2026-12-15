import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import type { ChildProcess, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, it, spyOn } from "bun:test";
import {
  MAX_REWRITE_OUTPUT_BYTES,
  resetRtkAvailabilityCache,
  rewriteBashCommand,
  type SpawnRewriteProcess,
} from "./rtk.ts";

let previousDisabled: string | undefined;

beforeEach(() => {
  previousDisabled = process.env.RTK_DISABLED;
  delete process.env.RTK_DISABLED;
  resetRtkAvailabilityCache();
});

afterEach(() => {
  if (previousDisabled === undefined) delete process.env.RTK_DISABLED;
  else process.env.RTK_DISABLED = previousDisabled;
  resetRtkAvailabilityCache();
});

describe("RTK command rewriting", () => {
  for (const exitCode of [0, 3]) {
    it(`adopts trimmed stdout for exit code ${exitCode}`, async () => {
      const env = { PATH: "/usr/bin" };
      const spawnCalls: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];

      const rewritten = await rewriteBashCommand("git status", undefined, {
        spawn: (command, args, options) => {
          spawnCalls.push({ command, args, options });
          const child = createFakeChild();
          queueMicrotask(() => {
            child.stdout.end("  rtk git status\n");
            child.emit("close", exitCode, null);
          });
          return child;
        },
        env,
        platform: "linux",
      });

      assert.equal(rewritten, "rtk git status");
      assert.equal(spawnCalls.length, 1);
      assert.equal(spawnCalls[0]!.command, "rtk");
      assert.deepEqual(spawnCalls[0]!.args, ["rewrite", "git status"]);
      assert.deepEqual(spawnCalls[0]!.options, {
        shell: false,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
        env,
      });
    });
  }

  it("decodes multi-byte UTF-8 stdout split across chunks", async () => {
    const encoded = Buffer.from("  rtk printf '日本語テスト'\n", "utf8");
    const splitIndex = encoded.indexOf(Buffer.from("日", "utf8")) + 1;

    const rewritten = await rewriteBashCommand("printf '日本語テスト'", undefined, {
      spawn: () => {
        const child = createFakeChild();
        queueMicrotask(() => {
          child.stdout.write(encoded.subarray(0, splitIndex));
          child.stdout.end(encoded.subarray(splitIndex));
          child.emit("close", 0, null);
        });
        return child;
      },
      env: { PATH: "/usr/bin" },
      platform: "linux",
    });

    assert.equal(rewritten, "rtk printf '日本語テスト'");
  });

  for (const stdout of ["", " \n\t"]) {
    it(`keeps the original command when stdout is empty (${JSON.stringify(stdout)})`, async () => {
      const rewritten = await rewriteBashCommand("git status", undefined, {
        spawn: createStdoutSpawn(stdout, 0),
        env: { PATH: "/usr/bin" },
        platform: "linux",
      });

      assert.equal(rewritten, "git status");
    });
  }

  it("adopts stdout at the exact configured limit", async () => {
    const boundaryOutput = "a".repeat(MAX_REWRITE_OUTPUT_BYTES);

    const rewritten = await rewriteBashCommand("git status", undefined, {
      spawn: createStdoutSpawn(boundaryOutput, 0),
      env: { PATH: "/usr/bin" },
      platform: "linux",
    });

    assert.equal(rewritten, boundaryOutput);
  });

  for (const command of [
    "",
    " \n\t",
    "rtk git status",
    "rtk rewrite 'git status'",
    "git\0status",
  ]) {
    it(`does not spawn rtk for excluded input ${JSON.stringify(command)}`, async () => {
      let spawnCount = 0;

      const rewritten = await rewriteBashCommand(command, undefined, {
        spawn: () => {
          spawnCount++;
          return createFakeChild();
        },
        env: { PATH: "/usr/bin" },
      });

      assert.equal(rewritten, command);
      assert.equal(spawnCount, 0);
    });
  }

  it("does not spawn rtk when RTK_DISABLED is 1", async () => {
    process.env.RTK_DISABLED = "1";
    let spawnCount = 0;

    const rewritten = await rewriteBashCommand("git status", undefined, {
      spawn: () => {
        spawnCount++;
        return createFakeChild();
      },
    });

    assert.equal(rewritten, "git status");
    assert.equal(spawnCount, 0);
  });

  it("does not spawn rtk when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already aborted"));
    let spawnCount = 0;

    const rewritten = await rewriteBashCommand("git status", controller.signal, {
      spawn: () => {
        spawnCount++;
        return createFakeChild();
      },
      env: { PATH: "/usr/bin" },
    });

    assert.equal(rewritten, "git status");
    assert.equal(spawnCount, 0);
  });

  it("caches ENOENT without warning while PATH is unchanged and retries when PATH changes", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let spawnCount = 0;

    function spawnProcess(
      _command: string,
      _args: readonly string[],
      options: SpawnOptions,
    ): ChildProcess {
      spawnCount++;
      const child = createFakeChild();
      queueMicrotask(() => {
        if (options.env?.PATH === "/empty") {
          child.emit("error", createErrnoError("ENOENT"));
          return;
        }
        child.stdout.end("rtk git status\n");
        child.emit("close", 0, null);
      });
      return child;
    }

    try {
      const first = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: { PATH: "/empty" },
        platform: "linux",
      });
      const second = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: { PATH: "/empty" },
        platform: "linux",
      });
      const afterPathChange = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: { PATH: "/with-rtk" },
        platform: "linux",
      });

      assert.equal(first, "git status");
      assert.equal(second, "git status");
      assert.equal(afterPathChange, "rtk git status");
      assert.equal(spawnCount, 2);
      assert.equal(warning.mock.calls.length, 0);
    } finally {
      warning.mockRestore();
    }
  });

  it("caches ENOENT when PATH is unset and retries once PATH is provided", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let spawnCount = 0;

    function spawnProcess(
      _command: string,
      _args: readonly string[],
      options: SpawnOptions,
    ): ChildProcess {
      spawnCount++;
      const child = createFakeChild();
      queueMicrotask(() => {
        if (options.env?.PATH === undefined) {
          child.emit("error", createErrnoError("ENOENT"));
          return;
        }
        child.stdout.end("rtk git status\n");
        child.emit("close", 0, null);
      });
      return child;
    }

    try {
      const first = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: {},
        platform: "linux",
      });
      const second = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: {},
        platform: "linux",
      });
      const withPath = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: { PATH: "/with-rtk" },
        platform: "linux",
      });

      assert.equal(first, "git status");
      assert.equal(second, "git status");
      assert.equal(withPath, "rtk git status");
      assert.equal(spawnCount, 2);
      assert.equal(warning.mock.calls.length, 0);
    } finally {
      warning.mockRestore();
    }
  });

  it("matches Windows Path and PATH keys case-insensitively for the missing cache", async () => {
    let spawnCount = 0;

    function spawnProcess(
      _command: string,
      _args: readonly string[],
      options: SpawnOptions,
    ): ChildProcess {
      spawnCount++;
      const child = createFakeChild();
      const hasRtk = Object.entries(options.env ?? {}).some(
        ([key, value]) => key.toLowerCase() === "path" && value?.includes("C:\\Rtk"),
      );
      queueMicrotask(() => {
        if (!hasRtk) {
          child.emit("error", createErrnoError("ENOENT"));
          return;
        }
        child.stdout.end("rtk git status\n");
        child.emit("close", 0, null);
      });
      return child;
    }

    const first = await rewriteBashCommand("git status", undefined, {
      spawn: spawnProcess,
      env: { Path: "C:\\Windows\\System32" },
      platform: "win32",
    });
    const cachedHit = await rewriteBashCommand("git status", undefined, {
      spawn: spawnProcess,
      env: { PATH: "C:\\Windows\\System32" },
      platform: "win32",
    });
    const retried = await rewriteBashCommand("git status", undefined, {
      spawn: spawnProcess,
      env: { path: "C:\\Windows\\System32;C:\\Rtk" },
      platform: "win32",
    });

    assert.equal(first, "git status");
    assert.equal(cachedHit, "git status");
    assert.equal(retried, "rtk git status");
    assert.equal(spawnCount, 2);
  });

  it("warns and does not cache non-ENOENT spawn errors", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const permissionError = createErrnoError("EACCES");
    let spawnCount = 0;

    function spawnProcess(): ChildProcess {
      spawnCount++;
      const child = createFakeChild();
      queueMicrotask(() => {
        if (spawnCount === 1) {
          child.emit("error", permissionError);
          return;
        }
        child.stdout.end("rtk git status\n");
        child.emit("close", 0, null);
      });
      return child;
    }

    try {
      const first = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: { PATH: "/usr/bin" },
        platform: "linux",
      });
      const second = await rewriteBashCommand("git status", undefined, {
        spawn: spawnProcess,
        env: { PATH: "/usr/bin" },
        platform: "linux",
      });

      assert.equal(first, "git status");
      assert.equal(second, "rtk git status");
      assert.equal(spawnCount, 2);
      assert.equal(warning.mock.calls.length, 1);
      assert.equal(warning.mock.calls[0]![0], "[rtk] rewrite failed; passing through command");
      assert.strictEqual(warning.mock.calls[0]![1], permissionError);
    } finally {
      warning.mockRestore();
    }
  });

  it("warns and keeps the original command when spawn throws synchronously", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    const spawnFailure = createErrnoError("EACCES");

    try {
      const rewritten = await rewriteBashCommand("git status", undefined, {
        spawn: () => {
          throw spawnFailure;
        },
        env: { PATH: "/usr/bin" },
        platform: "linux",
      });

      assert.equal(rewritten, "git status");
      assert.equal(warning.mock.calls.length, 1);
      assert.strictEqual(warning.mock.calls[0]![1], spawnFailure);
    } finally {
      warning.mockRestore();
    }
  });

  for (const [label, exitCode, signalCode] of [
    ["exit code 1", 1, null],
    ["exit code 2", 2, null],
    ["signal kill", null, "SIGTERM"],
    ["null exit code without signal", null, null],
  ] as const) {
    it(`keeps the original command without warning or caching on ${label}`, async () => {
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      let spawnCount = 0;

      function spawnProcess(): ChildProcess {
        spawnCount++;
        const child = createFakeChild();
        queueMicrotask(() => {
          child.stdout.end("rtk git status\n");
          child.emit("close", exitCode, signalCode);
        });
        return child;
      }

      try {
        const first = await rewriteBashCommand("git status", undefined, {
          spawn: spawnProcess,
          env: { PATH: "/usr/bin" },
          platform: "linux",
        });
        const second = await rewriteBashCommand("git status", undefined, {
          spawn: spawnProcess,
          env: { PATH: "/usr/bin" },
          platform: "linux",
        });

        assert.equal(first, "git status");
        assert.equal(second, "git status");
        assert.equal(spawnCount, 2);
        assert.equal(warning.mock.calls.length, 0);
      } finally {
        warning.mockRestore();
      }
    });
  }

  for (const [platform, expectedKillSignal] of [
    ["linux", "SIGKILL"],
    ["win32", undefined],
  ] as const) {
    it(`stops the child on timeout (${platform}) and discards partial stdout`, async () => {
      const warning = spyOn(console, "warn").mockImplementation(() => {});
      let activeChild: FakeChildProcess | undefined;

      try {
        const rewritten = await rewriteBashCommand("git status", undefined, {
          spawn: () => {
            const child = createFakeChild({ closeOnKill: true });
            activeChild = child;
            queueMicrotask(() => {
              child.stdout.write("rtk partial");
            });
            return child;
          },
          timeoutMs: 25,
          env: { PATH: platform === "win32" ? "C:\\Rtk" : "/usr/bin" },
          platform,
        });

        assert.equal(rewritten, "git status");
        assert.deepEqual(activeChild?.killSignals, [expectedKillSignal]);
        assert.equal(activeChild?.stdout.destroyed, true);
        assert.equal(warning.mock.calls.length, 0);
      } finally {
        warning.mockRestore();
      }
    });
  }

  it("returns the original command when a stopped process never emits close", async () => {
    const started = Date.now();
    const rewritten = await rewriteBashCommand("git status", undefined, {
      spawn: () => createFakeChild(),
      timeoutMs: 10,
      env: { PATH: "/usr/bin" },
      platform: "linux",
    });

    assert.equal(rewritten, "git status");
    assert.ok(Date.now() - started < 1000);
  });

  it("ignores a process error that arrives after the stop grace expires", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let activeChild: FakeChildProcess | undefined;

    try {
      const rewritten = await rewriteBashCommand("git status", undefined, {
        spawn: () => {
          activeChild = createFakeChild();
          return activeChild;
        },
        timeoutMs: 10,
        env: { PATH: "/usr/bin" },
        platform: "linux",
      });

      assert.equal(rewritten, "git status");
      activeChild?.emit("error", Object.assign(new Error("late spawn failure"), { code: "EIO" }));
      assert.equal(warning.mock.calls.length, 0);
    } finally {
      warning.mockRestore();
    }
  });

  it("stops the child and discards partial stdout when output exceeds the configured limit", async () => {
    const warning = spyOn(console, "warn").mockImplementation(() => {});
    let activeChild: FakeChildProcess | undefined;

    try {
      const rewritten = await rewriteBashCommand("git status", undefined, {
        spawn: () => {
          const child = createFakeChild({ closeOnKill: true });
          activeChild = child;
          queueMicrotask(() => {
            const half = Math.floor(MAX_REWRITE_OUTPUT_BYTES / 2);
            child.stdout.write(Buffer.alloc(half, "a"));
            child.stdout.write(Buffer.alloc(MAX_REWRITE_OUTPUT_BYTES - half, "b"));
            child.stdout.write(Buffer.from("c"));
          });
          return child;
        },
        env: { PATH: "/usr/bin" },
        platform: "linux",
      });

      assert.equal(rewritten, "git status");
      assert.deepEqual(activeChild?.killSignals, ["SIGKILL"]);
      assert.equal(activeChild?.stdout.destroyed, true);
      assert.equal(warning.mock.calls.length, 0);
    } finally {
      warning.mockRestore();
    }
  });

  for (const [platform, expectedKillSignal] of [
    ["linux", "SIGKILL"],
    ["win32", undefined],
  ] as const) {
    it(`stops the child, waits for close, and discards results on abort (${platform})`, async () => {
      const controller = new AbortController();
      let activeChild: FakeChildProcess | undefined;

      let settled = false;
      const pending = rewriteBashCommand("git status", controller.signal, {
        spawn: () => {
          const child = createFakeChild();
          activeChild = child;
          return child;
        },
        env: { PATH: platform === "win32" ? "C:\\Rtk" : "/usr/bin" },
        platform,
      }).then((result) => {
        settled = true;
        return result;
      });

      assert.ok(activeChild);
      activeChild.stdout.write("rtk git status\n");
      controller.abort(new Error("user cancelled"));
      await new Promise((resolve) => setTimeout(resolve, 10));

      assert.deepEqual(activeChild.killSignals, [expectedKillSignal]);
      assert.equal(settled, false);

      activeChild.emit("close", 0, null);
      const rewritten = await pending;
      assert.equal(rewritten, "git status");
    });
  }

  it("stops the child and keeps the original command when aborted synchronously during spawn", async () => {
    const controller = new AbortController();
    let activeChild: FakeChildProcess | undefined;

    const rewritten = await rewriteBashCommand("git status", controller.signal, {
      spawn: () => {
        const child = createFakeChild({ closeOnKill: true });
        activeChild = child;
        controller.abort(new Error("aborted during spawn"));
        return child;
      },
      env: { PATH: "/usr/bin" },
      platform: "linux",
    });

    assert.equal(rewritten, "git status");
    assert.deepEqual(activeChild?.killSignals, ["SIGKILL"]);
  });

  it("passes bare rtk.exe to spawn on Windows without pre-resolving PATH", async () => {
    const spawnCalls: { command: string; args: readonly string[]; options: SpawnOptions }[] = [];
    const env = { Path: "relative;C:\\Tools" };
    const rewritten = await rewriteBashCommand("git status", undefined, {
      platform: "win32",
      env,
      spawn: (command, args, options) => {
        spawnCalls.push({ command, args, options });
        const child = createFakeChild();
        queueMicrotask(() => {
          child.stdout.end("rtk git status\n");
          child.emit("close", 0, null);
        });
        return child;
      },
    });

    assert.equal(rewritten, "rtk git status");
    assert.equal(spawnCalls[0]!.command, "rtk.exe");
    assert.deepEqual(spawnCalls[0]!.args, ["rewrite", "git status"]);
    assert.equal(spawnCalls[0]!.options.env, env);
    assert.equal(spawnCalls[0]!.options.shell, false);
  });

  it("uses child_process.spawn by default so spies can intercept calls", async () => {
    const env = { ...process.env };
    const spawnSpy = spyOn(childProcess, "spawn").mockImplementation((() => {
      const child = createFakeChild();
      queueMicrotask(() => {
        child.stdout.end("rtk git diff\n");
        child.emit("close", 0, null);
      });
      return child;
    }) as typeof childProcess.spawn);

    try {
      const rewritten = await rewriteBashCommand("git diff", undefined, { env });
      assert.equal(rewritten, "rtk git diff");
      assert.equal(spawnSpy.mock.calls.length, 1);
      assert.equal(spawnSpy.mock.calls[0]![0], process.platform === "win32" ? "rtk.exe" : "rtk");
      assert.deepEqual(spawnSpy.mock.calls[0]![1], ["rewrite", "git diff"]);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it("passes shell metacharacters, newlines, and Japanese as one argv to a real process without shell evaluation", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rtk-real-process-"));
    try {
      const marker = join(directory, "must-not-exist");
      const argvFile = join(directory, "argv.json");
      const scriptPath = join(directory, "fake-rtk.mjs");
      writeFileSync(
        scriptPath,
        [
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));`,
          'process.stderr.write("diagnostic stderr must be ignored\\n");',
          'process.stdout.write("  rtk rewritten-ok  \\n");',
          "process.exit(3);",
        ].join("\n"),
      );

      const command = `git log --format='日本語' "$HOME"\n$(touch '${marker}') | cat > '${marker}'`;
      let rewritten: string;
      if (process.platform === "win32") {
        const rtkBin = join(directory, "bin");
        mkdirSync(rtkBin);
        writeFileSync(join(rtkBin, "rtk.exe"), "");
        rewritten = await rewriteBashCommand(command, undefined, {
          spawn: (_file, args, options) =>
            childProcess.spawn(process.execPath, [scriptPath, ...args], options),
          env: { ...process.env, PATH: `${rtkBin};${process.env.PATH ?? ""}` },
        });
      } else {
        const rtkExecutable = join(directory, "rtk");
        writeFileSync(
          rtkExecutable,
          `#!/bin/sh\nexec ${quotePosixSingle(process.execPath)} ${quotePosixSingle(scriptPath)} "$@"\n`,
        );
        chmodSync(rtkExecutable, 0o755);
        const env = {
          ...process.env,
          PATH: `${directory}:${process.env.PATH ?? ""}`,
        };
        rewritten = await rewriteBashCommand(command, undefined, { env });
      }

      assert.equal(rewritten, "rtk rewritten-ok");
      assert.deepEqual(JSON.parse(readFileSync(argvFile, "utf8")), ["rewrite", command]);
      assert.equal(existsSync(marker), false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

type FakeChildProcess = ChildProcess & {
  stdout: PassThrough;
  killSignals: (NodeJS.Signals | number | undefined)[];
};

function createStdoutSpawn(stdout: string, exitCode: number): SpawnRewriteProcess {
  return () => {
    const child = createFakeChild();
    queueMicrotask(() => {
      child.stdout.end(stdout);
      child.emit("close", exitCode, null);
    });
    return child;
  };
}

function createFakeChild(options: { closeOnKill?: boolean } = {}): FakeChildProcess {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const killSignals: (NodeJS.Signals | number | undefined)[] = [];
  const child = Object.assign(emitter, {
    stdout,
    stderr: null,
    stdin: null,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    killSignals,
    kill(signal?: NodeJS.Signals | number) {
      killSignals.push(signal);
      child.killed = true;
      if (options.closeOnKill) {
        const closeSignal = typeof signal === "string" ? signal : "SIGTERM";
        queueMicrotask(() => child.emit("close", null, closeSignal));
      }
      return true;
    },
  });
  return child as unknown as FakeChildProcess;
}

function createErrnoError(code: string): NodeJS.ErrnoException {
  const error = new Error(`spawn rtk ${code}`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function quotePosixSingle(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}
