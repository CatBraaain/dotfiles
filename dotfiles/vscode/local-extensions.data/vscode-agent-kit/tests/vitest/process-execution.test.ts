import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PiMux } from "../../src/pi-mux";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, spawn: spawnMock };
});

function fakeChildWith(stdout: string) {
  const child = Object.assign(new EventEmitter(), {
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
  queueMicrotask(() => {
    child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", 0, null);
  });
  return child;
}

function succeedWithStdout(stdout: string): void {
  spawnMock.mockImplementation(() => fakeChildWith(stdout));
}

async function withPiMuxProcess(
  program: string,
  run: (cwd: string) => Promise<void>,
): Promise<void> {
  const parent = "/tmp/work/vscode-agent-kit";
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "pi-mux-process-"));
  writeFileSync(join(directory, "pi-mux"), `#!/usr/bin/env node\n${program}\n`, { mode: 0o700 });
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  spawnMock.mockImplementation(actual.spawn);
  vi.stubEnv("PATH", `${directory}:${process.env.PATH}`);
  vi.stubEnv("HOME", directory);
  try {
    await run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

beforeEach(() => {
  vi.stubEnv("PI_TMUX_SOCKET", "/fixture/server.sock");
});

afterEach(() => {
  vi.unstubAllEnvs();
  spawnMock.mockReset();
});

describe("external command environment", () => {
  it.each([
    [2, "target-missing"],
    [3, "client-missing"],
  ] as const)("reports switch exit %i as %s", async (exitCode, result) => {
    await withPiMuxProcess(`process.exit(${exitCode});`, async () => {
      expect(await new PiMux().switch("A")).toBe(result);
    });
  });

  it("propagates other switch failures with the command diagnostics", async () => {
    await withPiMuxProcess('console.error("switch failed"); process.exit(1);', async () => {
      await expect(new PiMux().switch("A")).rejects.toThrow("switch failed (pi-mux exited with 1)");
    });
  });

  it("calls pi-mux with argv, cwd, and the configured server without changing the parent", async () => {
    const parentEnv = { ...process.env };
    succeedWithStdout("Pi session A\nAttach with: pi-mux open A\n");
    expect(await new PiMux().newSession("/project with spaces")).toBe("A");
    expect(spawnMock).toHaveBeenCalledExactlyOnceWith("pi-mux", ["new", "--detached"], {
      cwd: "/project with spaces",
      timeout: 0,
      env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
    });
    expect(process.env).toEqual(parentEnv);
  });

  it.each([
    { inherited: undefined, expected: "truecolor" },
    { inherited: "", expected: "" },
    { inherited: "24bit", expected: "24bit" },
    { inherited: "truecolor", expected: "truecolor" },
    { inherited: "custom", expected: "custom" },
  ])(
    "passes COLORTERM=$expected to detached startup for $inherited",
    async ({ inherited, expected }) => {
      vi.stubEnv("COLORTERM", inherited);
      vi.stubEnv("PI_TRUE_COLOR", "0");
      const parentEnv = { ...process.env };
      succeedWithStdout("Pi session A\n");

      await new PiMux().newSession("/project");

      expect(spawnMock).toHaveBeenCalledExactlyOnceWith("pi-mux", ["new", "--detached"], {
        cwd: "/project",
        timeout: 0,
        env: expect.objectContaining({ COLORTERM: expected, PI_TRUE_COLOR: "0" }),
      });
      await new PiMux().openDetached({ sessionId: "A", cwd: "/project", temporary: true });
      expect(spawnMock).toHaveBeenLastCalledWith(
        "pi-mux",
        ["open", "--temporary", "--detached", "A"],
        {
          cwd: "/project",
          timeout: 0,
          env: expect.objectContaining({
            COLORTERM: expected,
            PI_TRUE_COLOR: "0",
            PI_TMUX_SOCKET: "/fixture/server.sock",
          }),
        },
      );
      expect(process.env).toEqual(parentEnv);
    },
  );

  it("keeps query commands bounded without applying their timeout to lifecycle operations", async () => {
    succeedWithStdout("[]\n");
    expect(await new PiMux().list()).toEqual([]);
    expect(spawnMock).toHaveBeenCalledExactlyOnceWith("pi-mux", ["list", "--active", "--json"], {
      cwd: undefined,
      timeout: 10_000,
      env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
    });
    succeedWithStdout("[]\n");
    expect(await new PiMux().current(123)).toBeUndefined();
    expect(spawnMock).toHaveBeenLastCalledWith(
      "pi-mux",
      ["list", "--displayed", "--json", "--client-pid", "123"],
      {
        cwd: undefined,
        timeout: 10_000,
        env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
      },
    );
    succeedWithStdout("");
    await new PiMux().switch("A");
    expect(spawnMock).toHaveBeenLastCalledWith("pi-mux", ["switch", "A"], {
      cwd: undefined,
      timeout: 10_000,
      env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
    });
  });

  it("allows extra time to rebuild the saved history cache", async () => {
    succeedWithStdout("[]\n");
    expect(await new PiMux().history()).toEqual([]);
    expect(spawnMock).toHaveBeenCalledExactlyOnceWith("pi-mux", ["list", "--json"], {
      cwd: undefined,
      timeout: 180_000,
      env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
    });
  });

  it("collects a history response larger than the old one-MiB execFile stdout cap", async () => {
    await withPiMuxProcess(
      "const { resolve } = require('node:path'); const cwd = resolve('project');" +
        " const history = { cwd, title: 'x'.repeat(200), source: 'normal' };" +
        " const sessions = Array.from({ length: 5000 }, (_, i) => ({ id: 'x' + i, file: resolve('x.jsonl'), active: false, saved: true, btime: 1, mtime: null, size: 1, history }));" +
        " process.stdout.write(JSON.stringify([{ cwd, sessions }]));",
      async () => {
        expect(await new PiMux().history()).toHaveLength(5000);
      },
    );
  });

  it("lets a real detached startup finish beyond the old ten-second limit", async () => {
    await withPiMuxProcess(
      'setTimeout(() => process.stdout.write("Pi session A\\n"), 11_000);',
      async (cwd) => {
        expect(await new PiMux().newSession(cwd)).toBe("A");
      },
    );
  }, 15_000);

  it("reports lifecycle CLI exit failure without retrying", async () => {
    await withPiMuxProcess(
      'process.stderr.write("startup failed\\n"); process.exit(7);',
      async (cwd) => {
        await expect(new PiMux().newSession(cwd)).rejects.toThrow("startup failed");
        expect(spawnMock).toHaveBeenCalledOnce();
      },
    );
  });

  it("executes close with an unchanged ID and accepts an empty successful response", async () => {
    await withPiMuxProcess(
      'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["close", "custom-ID"])) process.exit(2);',
      async () => {
        await expect(new PiMux().closeSession("custom-ID")).resolves.toBeUndefined();
        expect(spawnMock).toHaveBeenCalledExactlyOnceWith("pi-mux", ["close", "custom-ID"], {
          cwd: undefined,
          timeout: 0,
          env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
        });
      },
    );
  });

  it("passes the conditional close flag and complete ID to an isolated contract fixture", async () => {
    await withPiMuxProcess(
      'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["close", "--if-temporary", "custom-ID"])) process.exit(2);',
      async () => {
        await expect(new PiMux().closeTemporarySession("custom-ID")).resolves.toBeUndefined();
        expect(spawnMock).toHaveBeenCalledExactlyOnceWith(
          "pi-mux",
          ["close", "--if-temporary", "custom-ID"],
          {
            cwd: undefined,
            timeout: 0,
            env: expect.objectContaining({ PI_TMUX_SOCKET: "/fixture/server.sock" }),
          },
        );
      },
    );
  });

  it("reports a nonzero close exit without retry or fallback", async () => {
    await withPiMuxProcess(
      'process.stderr.write("restore candidate removal failed\\n"); process.exit(1);',
      async () => {
        await expect(new PiMux().closeSession("custom-ID")).rejects.toThrow(
          /pi-mux close custom-ID: .*restore candidate removal failed/s,
        );
        expect(spawnMock).toHaveBeenCalledOnce();
      },
    );
  });

  it("reports an unavailable close CLI without invoking a fallback", async () => {
    await withPiMuxProcess("", async (cwd) => {
      vi.stubEnv("PATH", join(cwd, "missing"));
      await expect(new PiMux().closeSession("custom-ID")).rejects.toThrow(
        "pi-mux close custom-ID: spawn pi-mux ENOENT",
      );
      expect(spawnMock).toHaveBeenCalledOnce();
    });
  });
});
