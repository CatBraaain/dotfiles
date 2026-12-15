import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, it } from "bun:test";
import * as pi from "@earendil-works/pi-coding-agent";
import type { AgentToolResult, ShellConfig } from "@earendil-works/pi-coding-agent";
import { quote } from "shell-quote";
import { WorkerPool } from "../guardrails/worker-pool.ts";
import {
  buildPrependPathDirs,
  composeSpawnEnv,
  createWorkerBashOperations,
  forgetBashShell,
  resolveBashShell,
  resolveGitBashDirectLaunch,
  MAX_STDERR_LINE_BYTES,
  StderrLineSplitter,
  waitForChildProcess,
  withCommandEnv,
  type ResolvedBashShell,
} from "./run-tools.ts";

const entrypoint = fileURLToPath(new URL("./run-tools.ts", import.meta.url));
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP1cAAAAASUVORK5CYII=";

type Tool = "read" | "write" | "edit" | "grep" | "find" | "ls" | "bash";
type ShellSdk = Parameters<typeof createWorkerBashOperations>[0];
type RunOptions = { session?: Record<string, string> };
type Run = (
  tool: Tool,
  params: Record<string, unknown>,
  options?: RunOptions,
) => Promise<AgentToolResult<unknown>>;

function withWorker(
  test: (fixture: { directory: string; pool: WorkerPool; run: Run }) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const directory = mkdtempSync(join(tmpdir(), "tools-worker-"));
    const pool = new WorkerPool(
      directory,
      () => [],
      () => false,
    );
    function run(tool: Tool, params: Record<string, unknown>, options: RunOptions = {}) {
      return pool.runTool(tool, params, {
        mode: tool === "bash" ? "bash" : "fs",
        executor: { entrypoint },
        session: options.session,
      });
    }
    try {
      await test({ directory, pool, run });
    } finally {
      await pool.shutdown();
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

describe("Tools read worker", () => {
  for (const body of [
    "日本語\r\n".repeat(12000),
    "\uFEFFfirst\r\nlast\r\n",
    "",
    "no final newline",
  ]) {
    it(
      `returns only the exact UTF-8 body of a ${body.length}-character SKILL.md`,
      withWorker(async ({ directory, run }) => {
        const path = join(directory, "SKILL.md");
        writeFileSync(path, body);
        const result = await run("read", { path, offset: 99999, limit: 0 });
        assert.deepEqual(result, {
          content: [{ type: "text", text: body }],
          structuredContent: body,
        });
      }),
    );
  }

  it(
    "reads an extensionless image without shell commands",
    withWorker(async ({ directory, run }) => {
      const path = join(directory, "photo");
      writeFileSync(path, Buffer.from(png, "base64"));
      const result = await run("read", { path, offset: 999, limit: 1 });
      assert.deepEqual(result.content, [{ type: "image", data: png, mimeType: "image/png" }]);
    }),
  );

  it(
    "returns SVG as text without an image block",
    withWorker(async ({ directory, run }) => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>';
      const path = join(directory, "icon.svg");
      writeFileSync(path, svg);
      const result = await run("read", { path });
      assert.deepEqual(result.content, [{ type: "text", text: svg }]);
    }),
  );

  it(
    "fails a read of a missing file with the error message",
    withWorker(async ({ directory, run }) => {
      await assert.rejects(run("read", { path: join(directory, "SKILL.md") }), /ENOENT/);
    }),
  );
});

describe("Tools standard definitions behind the worker", () => {
  it(
    "writes, edits, greps, finds, and lists through the pi definitions",
    withWorker(async ({ directory, run }) => {
      const config = join(directory, "config.yml");
      writeFileSync(config, "name: before\n");
      const written = join(directory, "created.txt");
      assert.equal(
        (await run("write", { path: written, content: "written by worker" })).isError,
        undefined,
      );
      assert.equal(readFileSync(written, "utf8"), "written by worker");
      assert.equal(
        (await run("edit", { path: config, edits: [{ oldText: "before", newText: "after" }] }))
          .isError,
        undefined,
      );
      assert.equal(readFileSync(config, "utf8"), "name: after\n");
      const grep = await run("grep", { pattern: "after", path: directory });
      assert.match((grep.content[0] as { text: string }).text, /config\.yml:1: name: after/);
      const find = await run("find", { pattern: "*.txt", path: directory });
      assert.match((find.content[0] as { text: string }).text, /created\.txt/);
      const ls = await run("ls", { path: directory });
      assert.match((ls.content[0] as { text: string }).text, /config\.yml/);
    }),
  );

  it(
    "exposes the session as PI_* environment variables to bash",
    withWorker(async ({ run }) => {
      const result = await run(
        "bash",
        { command: "echo session=$PI_SESSION_ID provider=$PI_PROVIDER model=$PI_MODEL" },
        { session: { sessionId: "test-session-42", provider: "fixture", modelId: "model-7" } },
      );
      assert.equal(
        (result.content[0] as { text: string }).text,
        "session=test-session-42 provider=fixture model=model-7\n",
      );
    }),
  );

  it(
    "returns the command's exit status and output",
    withWorker(async ({ run }) => {
      const result = await run("bash", { command: "printf out; printf err >&2; exit 7" });
      assert.equal(result.isError, true);
      assert.match((result.content[0] as { text: string }).text, /Command exited with code 7/);
      assert.equal((result.structuredContent as { exit_code: number }).exit_code, 7);
    }),
  );

  it.skipIf(process.platform !== "linux")(
    "reaps an orphaned process even when the whole command is one simple command",
    withWorker(async ({ directory, run }) => {
      const pidFile = join(directory, "orphan.pid");
      const probe = join(directory, "probe.ts");
      writeFileSync(
        probe,
        `
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
const pidFile = ${JSON.stringify(pidFile)};
spawnSync("sh", ["-c", "sleep 300 & echo $! > $1; exit", "sh", pidFile], { stdio: "ignore" });
const pid = Number(readFileSync(pidFile, "utf8"));
const statPath = "/proc/" + pid + "/stat";
process.kill(pid, "SIGKILL");
for (let attempt = 0; attempt < 40 && existsSync(statPath); attempt++) await Bun.sleep(50);
console.log(existsSync(statPath) ? "orphan=" + readFileSync(statPath, "utf8").split(" ")[2] : "orphan=reaped");
`,
      );
      const result = await run("bash", { command: quote(["bun", probe]) });
      assert.equal((result.content[0] as { text: string }).text, "orphan=reaped\n");
    }),
    10_000,
  );
});

describe("StderrLineSplitter", () => {
  function linesFrom(...chunks: Buffer[]): string[] {
    const lines: string[] = [];
    const splitter = new StderrLineSplitter((line) => lines.push(line));
    for (const chunk of chunks) splitter.push(chunk);
    return lines;
  }

  it("reassembles a multibyte UTF-8 line split into single bytes", () => {
    const bytes = Buffer.from("進行中\n", "utf8");
    const singleBytes = Array.from(bytes, (_, index) => bytes.subarray(index, index + 1));
    assert.deepEqual(linesFrom(...singleBytes), ["進行中"]);
  });

  it("strips the carriage return of CRLF lines", () => {
    assert.deepEqual(linesFrom(Buffer.from("first\r\nsecond\r\n")), ["first", "second"]);
  });

  it("skips empty lines", () => {
    assert.deepEqual(linesFrom(Buffer.from("\n\n\r\n\n")), []);
  });

  it("withholds a trailing fragment until its newline arrives", () => {
    assert.deepEqual(linesFrom(Buffer.from("par")), []);
    assert.deepEqual(linesFrom(Buffer.from("par"), Buffer.from("tial end\n")), ["partial end"]);
  });

  it("keeps a line at the configured limit", () => {
    assert.deepEqual(linesFrom(Buffer.alloc(MAX_STDERR_LINE_BYTES, 0x61), Buffer.from("\n")), [
      "a".repeat(MAX_STDERR_LINE_BYTES),
    ]);
  });

  it("drops a line over the configured limit until its next newline", () => {
    const lines: string[] = [];
    const splitter = new StderrLineSplitter((line) => lines.push(line));
    splitter.push(Buffer.alloc(MAX_STDERR_LINE_BYTES + 1, 0x61));
    splitter.push(Buffer.from("tail of the oversized line\n"));
    assert.deepEqual(lines, []);
    splitter.push(Buffer.from("next\n"));
    assert.deepEqual(lines, ["next"]);
  });

  it("drops an oversized line arriving in a single chunk with its newline and emits the next line", () => {
    const oversizedWithNext = Buffer.concat([
      Buffer.alloc(MAX_STDERR_LINE_BYTES + 1, 0x61),
      Buffer.from("\nnext\n"),
    ]);
    assert.deepEqual(linesFrom(oversizedWithNext), ["next"]);
  });

  it("drops an oversized line split across chunks and emits the next line", () => {
    const firstHalf = Buffer.alloc(Math.ceil(MAX_STDERR_LINE_BYTES / 2), 0x61);
    const secondHalfWithNext = Buffer.concat([
      Buffer.alloc(MAX_STDERR_LINE_BYTES, 0x62),
      Buffer.from("\nafter split\n"),
    ]);
    assert.deepEqual(linesFrom(firstHalf, secondHalfWithNext), ["after split"]);
  });

  it("discards multiple newline-free chunks while discarding an oversized line", () => {
    const lines = linesFrom(
      Buffer.alloc(MAX_STDERR_LINE_BYTES + 1, 0x61),
      Buffer.alloc(1024, 0x62),
      Buffer.alloc(1024, 0x63),
      Buffer.from("tail\nrecovered\n"),
    );
    assert.deepEqual(lines, ["recovered"]);
  });
});

describe("child process completion", () => {
  it("bounds output draining after a terminated shell exits", async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdout, stderr }) as unknown as ChildProcess;
    let shouldBoundDrain = false;
    const pending = waitForChildProcess(child, () => shouldBoundDrain);
    const started = Date.now();
    child.emit("exit", 0, null);
    const writer = setInterval(() => stdout.write("still writing"), 5);
    const timeout = setTimeout(() => {
      shouldBoundDrain = true;
    }, 150);

    try {
      assert.equal(await pending, 0);
      assert.ok(Date.now() - started < 1000);
      assert.equal(stdout.destroyed, true);
      assert.equal(stderr.destroyed, true);
    } finally {
      clearInterval(writer);
      clearTimeout(timeout);
    }
  });
});

describe("worker bash operations", () => {
  let cwd: string;
  beforeAll(() => {
    cwd = mkdtempSync(join(tmpdir(), "tools-bash-operations-"));
  });
  afterAll(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function operations(onStderrLine: (line: string) => void = () => {}) {
    return createWorkerBashOperations(pi, onStderrLine);
  }

  async function run(command: string, env: NodeJS.ProcessEnv = process.env) {
    const chunks: Buffer[] = [];
    const result = await operations().exec(command, cwd, {
      onData: (chunk) => chunks.push(chunk),
      env,
    });
    return { ...result, output: Buffer.concat(chunks).toString("utf8") };
  }

  it("rejects a missing working directory with the pi message", async () => {
    const missing = join(cwd, "missing");
    await assert.rejects(operations().exec("true", missing, { onData: () => {} }), {
      message: `Working directory does not exist: ${missing}\nCannot execute bash commands.`,
    });
  });

  it("rejects a timeout that is not a positive finite number of seconds", async () => {
    for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        operations().exec("true", cwd, { onData: () => {}, timeout }),
        { message: "Invalid timeout: must be a finite number of seconds" },
        `timeout: ${timeout}`,
      );
    }
  });

  it("rejects a timeout above the 32-bit millisecond limit", async () => {
    await assert.rejects(
      operations().exec("true", cwd, { onData: () => {}, timeout: 2_147_483.648 }),
      { message: "Invalid timeout: maximum is 2147483.647 seconds" },
    );
  });

  it("rejects an already aborted request without starting the shell", async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      operations().exec("echo started", cwd, { onData: () => {}, signal: controller.signal }),
      { message: "aborted" },
    );
  });

  it("passes the caller's environment, including PI_* variables, to the shell", async () => {
    const result = await run('printf "%s" "$PI_SESSION_ID"', {
      PATH: process.env.PATH,
      PI_SESSION_ID: "ops-session-7",
    });
    assert.deepEqual(result, { exitCode: 0, output: "ops-session-7" });
  });

  it("passes the command under the canonical PI_BASH_COMMAND name and drops case-variant keys", () => {
    const commandEnv = withCommandEnv(
      {
        PATH: "C:\\bin",
        pi_bash_command: "stale",
        Pi_Bash_Command: "also stale",
        HOME: "C:\\Users\\u",
      },
      pi,
      "echo ok",
    );
    assert.deepEqual(commandEnv, {
      PATH: "C:\\bin",
      HOME: "C:\\Users\\u",
      PI_BASH_COMMAND: "echo ok",
    });
  });

  it("forwards complete stderr lines to onStderrLine while the command runs", async () => {
    const lines: { text: string; at: number }[] = [];
    const result = await operations((text) => lines.push({ text, at: Date.now() })).exec(
      "echo one >&2; sleep 0.2; printf 'two\\ntail' >&2; echo done",
      cwd,
      { onData: () => {} },
    );
    assert.deepEqual(result, { exitCode: 0 });
    assert.deepEqual(
      lines.map((line) => line.text),
      ["one", "two"],
    );
    assert.ok(lines[1]!.at - lines[0]!.at >= 100, "stderr lines must arrive during execution");
  });

  it.skipIf(process.platform !== "linux")(
    "forgets the cached shell when spawning fails",
    async () => {
      forgetBashShell();
      let resolutions = 0;
      const sdk: ShellSdk = {
        getShellConfig: (): ShellConfig => {
          resolutions += 1;
          return pi.getShellConfig();
        },
        SHELL_COMMAND_ENV_VAR: pi.SHELL_COMMAND_ENV_VAR,
      };
      const env = { PATH: join(cwd, "no-bin") };
      await assert.rejects(
        createWorkerBashOperations(sdk, () => {}).exec("true", cwd, {
          onData: () => {},
          env,
        }),
        { code: "ENOENT" },
      );
      resolveBashShell(sdk.getShellConfig, env);
      assert.equal(resolutions, 2);
    },
  );

  it("forgets the cached shell when spawning throws ENOENT synchronously", async () => {
    forgetBashShell();
    let resolutions = 0;
    let shouldFail = false;
    const sdk: ShellSdk = {
      getShellConfig: (): ShellConfig => {
        resolutions += 1;
        if (shouldFail) {
          throw Object.assign(new Error("shell missing"), { code: "ENOENT" });
        }
        return { shell: "/bin/bash", args: ["-c"] };
      },
      SHELL_COMMAND_ENV_VAR: pi.SHELL_COMMAND_ENV_VAR,
    };
    const cachedEnv = { PATH: "/usr/bin:/bin" };
    resolveBashShell(sdk.getShellConfig, cachedEnv);
    assert.equal(resolutions, 1);
    shouldFail = true;
    await assert.rejects(
      createWorkerBashOperations(sdk, () => {}).exec("true", cwd, {
        onData: () => {},
        env: { PATH: "/missing" },
      }),
      { code: "ENOENT" },
    );
    shouldFail = false;
    resolveBashShell(sdk.getShellConfig, cachedEnv);
    assert.equal(resolutions, 3);
  });

  it.skipIf(process.platform !== "linux")(
    "reports a shell killed by a signal as 128 + the signal number",
    async () => {
      const marker = `rtw-signal-exit-probe-${randomUUID()}`;
      const pending = operations().exec(`sleep 30 # ${marker}`, cwd, { onData: () => {} });
      function withMarker(commandLine: string): boolean {
        return commandLine.includes(marker);
      }
      try {
        const unsharePid = await waitForPid(
          () =>
            hostProcessIds(
              (commandLine) => commandLine.startsWith("unshare\0") && withMarker(commandLine),
            )[0],
        );
        process.kill(unsharePid, "SIGKILL");
        assert.deepEqual(await pending, { exitCode: 128 + osConstants.signals.SIGKILL });
      } finally {
        for (const pid of hostProcessIds(withMarker)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
        }
        await pending.catch(() => {});
      }
    },
    20_000,
  );
});

describe("Windows Git Bash direct launch", () => {
  const gitRoot = "C:\\Program Files\\Git";
  const launcher = `${gitRoot}\\bin\\bash.exe`;
  const directBash = `${gitRoot}\\usr\\bin\\bash.exe`;
  const existingPaths = [
    launcher,
    directBash,
    `${gitRoot}\\ucrt64\\bin`,
    `${gitRoot}\\ucrt64\\bin\\git.exe`,
    `${gitRoot}\\mingw64\\bin`,
    `${gitRoot}\\usr\\bin`,
    `${gitRoot}\\bin`,
    `${gitRoot}\\cmd`,
  ];

  function existsIn(existing: readonly string[]): (path: string) => boolean {
    return (path) => existing.includes(win32.normalize(path));
  }

  function resolvedShell(overrides: Partial<ResolvedBashShell> = {}): ResolvedBashShell {
    return {
      shell: directBash,
      args: ["-c"],
      commandTransport: "env",
      prependPathDirs: [],
      defaultEnv: {},
      deriveHomeFromWindowsProfile: true,
      ...overrides,
    };
  }

  it("launches usr\\bin\\bash.exe directly instead of the Git launcher", () => {
    const resolved = resolveGitBashDirectLaunch(
      { shell: launcher, args: ["-c", "RUNNER"], commandTransport: "env" },
      existsIn(existingPaths),
    );
    assert.equal(resolved.shell, directBash);
    assert.equal(resolved.deriveHomeFromWindowsProfile, true);
  });

  it("keeps the SDK args and command transport of the launcher", () => {
    const resolved = resolveGitBashDirectLaunch(
      { shell: launcher, args: ["-c", "RUNNER"], commandTransport: "env" },
      existsIn(existingPaths),
    );
    assert.equal(resolved.commandTransport, "env");
    assert.deepEqual(resolved.args, ["-c", "RUNNER"]);
  });

  it("keeps the launcher when usr\\bin\\bash.exe does not exist", () => {
    const resolved = resolveGitBashDirectLaunch(
      { shell: launcher, args: ["-c"] },
      existsIn([launcher]),
    );
    assert.equal(resolved.shell, launcher);
    assert.deepEqual(resolved.prependPathDirs, []);
    assert.deepEqual(resolved.defaultEnv, {});
    assert.equal(resolved.deriveHomeFromWindowsProfile, false);
  });

  it("leaves a shell that is not a Git launcher unchanged", () => {
    for (const shellConfig of [
      {
        shell: "C:\\Windows\\System32\\bash.exe",
        args: ["-s"],
        commandTransport: "stdin" as const,
      },
      { shell: "C:\\Users\\u\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", args: ["-c"] },
    ]) {
      const resolved = resolveGitBashDirectLaunch(shellConfig, existsIn(existingPaths));
      assert.deepEqual(
        resolved,
        {
          ...shellConfig,
          commandTransport: shellConfig.commandTransport ?? "argv",
          prependPathDirs: [],
          defaultEnv: {},
          deriveHomeFromWindowsProfile: false,
        },
        shellConfig.shell,
      );
    }
  });

  it("normalizes a drive-root launcher path such as C:\\bin\\bash.exe to an absolute path", () => {
    const rootPaths = [
      "C:\\bin\\bash.exe",
      "C:\\usr\\bin\\bash.exe",
      "C:\\ucrt64\\bin",
      "C:\\ucrt64\\bin\\git.exe",
      "C:\\usr\\bin",
      "C:\\bin",
    ];
    const resolved = resolveGitBashDirectLaunch(
      { shell: "C:\\bin\\bash.exe", args: ["-c"] },
      existsIn(rootPaths),
    );
    assert.equal(resolved.shell, "C:\\usr\\bin\\bash.exe");
    assert.deepEqual(resolved.defaultEnv, { EXEPATH: "C:\\bin", MSYSTEM: "UCRT64" });
    assert.deepEqual(resolved.prependPathDirs, ["C:\\ucrt64\\bin", "C:\\usr\\bin"]);
  });

  it("leaves a root-relative launcher path such as \\bin\\bash.exe unchanged", () => {
    const resolved = resolveGitBashDirectLaunch(
      { shell: "\\bin\\bash.exe", args: ["-c"] },
      () => true,
    );
    assert.deepEqual(resolved, {
      shell: "\\bin\\bash.exe",
      args: ["-c"],
      commandTransport: "argv",
      prependPathDirs: [],
      defaultEnv: {},
      deriveHomeFromWindowsProfile: false,
    });
  });

  it("prepends the selected Git architecture and common directory", () => {
    const allArchitectures = [
      ...existingPaths,
      `${gitRoot}\\clang64\\bin`,
      `${gitRoot}\\clangarm64\\bin`,
      `${gitRoot}\\mingw32\\bin`,
      `${gitRoot}\\usr\\local\\bin`,
    ];
    assert.deepEqual(buildPrependPathDirs(gitRoot, existsIn(allArchitectures)), [
      `${gitRoot}\\ucrt64\\bin`,
      `${gitRoot}\\usr\\bin`,
    ]);
  });

  it("prefers the architecture directory that contains git.exe for MSYSTEM", () => {
    const ucrt64WithLeftoverMingw = [
      launcher,
      directBash,
      `${gitRoot}\\ucrt64\\bin`,
      `${gitRoot}\\ucrt64\\bin\\git.exe`,
      `${gitRoot}\\mingw64\\bin`,
    ];
    const mingw64WithLeftoverUcrt = [
      launcher,
      directBash,
      `${gitRoot}\\ucrt64\\bin`,
      `${gitRoot}\\mingw64\\bin`,
      `${gitRoot}\\mingw64\\bin\\git.exe`,
    ];
    const clang64Install = [
      launcher,
      directBash,
      `${gitRoot}\\clang64\\bin`,
      `${gitRoot}\\clang64\\bin\\git.exe`,
    ];
    assert.equal(
      resolveGitBashDirectLaunch(
        { shell: launcher, args: ["-c"] },
        existsIn(ucrt64WithLeftoverMingw),
      ).defaultEnv.MSYSTEM,
      "UCRT64",
    );
    assert.equal(
      resolveGitBashDirectLaunch(
        { shell: launcher, args: ["-c"] },
        existsIn(mingw64WithLeftoverUcrt),
      ).defaultEnv.MSYSTEM,
      "MINGW64",
    );
    assert.equal(
      resolveGitBashDirectLaunch({ shell: launcher, args: ["-c"] }, existsIn(clang64Install))
        .defaultEnv.MSYSTEM,
      "CLANG64",
    );
  });

  it("falls back to the first existing architecture bin directory when no git.exe is present", () => {
    const clangAnd32 = [
      launcher,
      directBash,
      `${gitRoot}\\clangarm64\\bin`,
      `${gitRoot}\\mingw32\\bin`,
    ];
    const resolved = resolveGitBashDirectLaunch(
      { shell: launcher, args: ["-c"] },
      existsIn(clangAnd32),
    );
    assert.equal(resolved.defaultEnv.MSYSTEM, "CLANGARM64");
  });

  it("sets EXEPATH to the Git bin directory alongside MSYSTEM", () => {
    const resolved = resolveGitBashDirectLaunch(
      { shell: launcher, args: ["-c"] },
      existsIn(existingPaths),
    );
    assert.deepEqual(resolved.defaultEnv, {
      EXEPATH: `${gitRoot}\\bin`,
      MSYSTEM: "UCRT64",
    });
  });

  it("derives HOME from USERPROFILE per request when HOME is unset", () => {
    const composed = composeSpawnEnv(
      { UserProfile: "C:\\Users\\u" },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
    );
    assert.equal(composed.HOME, "C:\\Users\\u");
  });

  it("derives HOME from HOMEDRIVE and HOMEPATH when USERPROFILE is unset", () => {
    const composed = composeSpawnEnv(
      { HomeDrive: "C:", HomePath: "\\Users\\u" },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
      () => true,
    );
    assert.equal(composed.HOME, "C:\\Users\\u");
  });

  it("prefers HOMEDRIVE and HOMEPATH over USERPROFILE when HOME is unset", () => {
    const composed = composeSpawnEnv(
      {
        HomeDrive: "C:",
        HomePath: "\\Users\\Public",
        UserProfile: "C:\\Users\\USERNAME",
      },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
      (path) => path === "C:\\Users\\Public",
    );

    assert.equal(composed.HOME, "C:\\Users\\Public");
    assert.equal(composed.PATH, `C:\\Users\\Public\\bin`);
  });

  it("falls back to USERPROFILE when HOMEPATH does not exist", () => {
    const composed = composeSpawnEnv(
      {
        HOMEDRIVE: "C:",
        HOMEPATH: "\\Users\\Missing",
        USERPROFILE: "C:\\Users\\USERNAME",
      },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
      () => false,
    );

    assert.equal(composed.HOME, "C:\\Users\\USERNAME");
    assert.equal(composed.PATH, "C:\\Users\\USERNAME\\bin");
  });

  it("ignores incomplete home-drive variables and missing profiles", () => {
    for (const env of [{ HOMEDRIVE: "C:" }, { HOMEPATH: "\\Users\\u" }]) {
      const composed = composeSpawnEnv(
        env,
        resolvedShell({ deriveHomeFromWindowsProfile: true }),
        "win32",
        () => true,
      );

      assert.equal(composed.HOME, undefined);
      assert.equal(composed.PATH, undefined);
    }
  });

  it("does not probe profile directories when HOME is already set", () => {
    const composed = composeSpawnEnv(
      { HOME: "C:\\Users\\custom", HOMEDRIVE: "C:", HOMEPATH: "\\Users\\u" },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
      () => {
        throw new Error("profile lookup should be skipped");
      },
    );

    assert.equal(composed.HOME, "C:\\Users\\custom");
  });

  it("converts an MSYS HOME to a Windows path before adding HOME\\bin", () => {
    const composed = composeSpawnEnv(
      { HOME: "/c/Users/Public", PATH: "C:\\Windows\\System32" },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
    );

    assert.equal(composed.PATH, "C:\\Users\\Public\\bin;C:\\Windows\\System32");
  });

  it("does not add HOME\\bin for a drive-less POSIX path", () => {
    const composed = composeSpawnEnv(
      { HOME: "/home/user", PATH: "C:\\Windows\\System32" },
      resolvedShell({ deriveHomeFromWindowsProfile: true }),
      "win32",
    );

    assert.equal(composed.PATH, "C:\\Windows\\System32");
  });

  it("prepends HOME\\bin after the Git directories", () => {
    const composed = composeSpawnEnv(
      { HOME: "C:\\Users\\u", PATH: "C:\\Windows\\System32" },
      resolvedShell({
        prependPathDirs: [`${gitRoot}\\ucrt64\\bin`, `${gitRoot}\\usr\\bin`],
        deriveHomeFromWindowsProfile: true,
      }),
      "win32",
    );

    assert.equal(
      composed.PATH,
      `${gitRoot}\\ucrt64\\bin;${gitRoot}\\usr\\bin;C:\\Users\\u\\bin;C:\\Windows\\System32`,
    );
  });

  it("does not synthesize HOME when direct launch profile derivation is disabled", () => {
    const composed = composeSpawnEnv(
      { USERPROFILE: "C:\\Users\\u" },
      resolvedShell({ deriveHomeFromWindowsProfile: false }),
      "win32",
    );
    assert.equal(composed.HOME, undefined);
  });

  it("prepends the Git directories ahead of Path and drops later duplicates including slash paths", () => {
    const composed = composeSpawnEnv(
      {
        Path: "c:\\program files\\git\\usr\\Bin\\;C:/Program Files/Git/ucrt64/bin/;C:\\Windows\\System32",
      },
      resolvedShell({ prependPathDirs: [`${gitRoot}\\ucrt64\\bin`, `${gitRoot}\\usr\\bin`] }),
      "win32",
    );
    assert.equal(
      composed.Path,
      `${gitRoot}\\ucrt64\\bin;${gitRoot}\\usr\\bin;C:\\Windows\\System32`,
    );
  });

  it("updates the existing PATH/Path key in its own case without creating duplicates", () => {
    for (const key of ["PATH", "Path", "path"]) {
      const composed = composeSpawnEnv(
        { [key]: "C:\\Windows\\System32" },
        resolvedShell({ prependPathDirs: [`${gitRoot}\\usr\\bin`] }),
        "win32",
      );
      assert.deepEqual(Object.keys(composed), [key], `path key: ${key}`);
      assert.equal(composed[key], `${gitRoot}\\usr\\bin;C:\\Windows\\System32`, `path key: ${key}`);
    }
  });

  it("respects existing case-variant MSYSTEM, HOME, and EXEPATH keys on Windows", () => {
    const composed = composeSpawnEnv(
      {
        msystem: "UCRT64",
        Home: "D:\\u",
        exepath: "D:\\Git\\bin",
        USERPROFILE: "C:\\Users\\u",
      },
      resolvedShell({
        defaultEnv: { EXEPATH: `${gitRoot}\\bin`, MSYSTEM: "MINGW64" },
        deriveHomeFromWindowsProfile: true,
      }),
      "win32",
    );
    assert.deepEqual(composed, {
      msystem: "UCRT64",
      Home: "D:\\u",
      exepath: "D:\\Git\\bin",
      USERPROFILE: "C:\\Users\\u",
      PATH: "D:\\u\\bin",
    });
  });

  it("fills EXEPATH, MSYSTEM, and HOME when the request leaves them unset", () => {
    const composed = composeSpawnEnv(
      { MSYSTEM: "MINGW64", HOME: "C:\\Users\\custom", USERPROFILE: "C:\\Users\\u" },
      resolvedShell({
        defaultEnv: { EXEPATH: `${gitRoot}\\bin`, MSYSTEM: "UCRT64" },
        deriveHomeFromWindowsProfile: true,
      }),
      "win32",
    );
    assert.deepEqual(composed, {
      MSYSTEM: "MINGW64",
      HOME: "C:\\Users\\custom",
      USERPROFILE: "C:\\Users\\u",
      EXEPATH: `${gitRoot}\\bin`,
      PATH: "C:\\Users\\custom\\bin",
    });
  });

  it("matches environment variable names case-sensitively outside Windows", () => {
    const composed = composeSpawnEnv(
      { msystem: "custom" },
      resolvedShell({
        defaultEnv: { MSYSTEM: "UCRT64" },
        deriveHomeFromWindowsProfile: false,
      }),
      "linux",
    );
    assert.deepEqual(composed, { msystem: "custom", MSYSTEM: "UCRT64" });
  });

  it("replaces a case-variant default key with the canonical name when its value is unset", () => {
    const composed = composeSpawnEnv(
      { msystem: undefined as unknown as string, USERPROFILE: "C:\\Users\\u" },
      resolvedShell({
        defaultEnv: { EXEPATH: `${gitRoot}\\bin`, MSYSTEM: "UCRT64" },
        deriveHomeFromWindowsProfile: true,
      }),
      "win32",
    );
    assert.deepEqual(composed, {
      USERPROFILE: "C:\\Users\\u",
      EXEPATH: `${gitRoot}\\bin`,
      MSYSTEM: "UCRT64",
      HOME: "C:\\Users\\u",
      PATH: "C:\\Users\\u\\bin",
    });
  });
});

describe("worker shell resolution cache", () => {
  beforeEach(() => forgetBashShell());

  function countingShellConfig() {
    let resolutions = 0;
    function getShellConfig(): ShellConfig {
      resolutions += 1;
      return { shell: "/bin/bash", args: ["-c"] };
    }
    return { getShellConfig, count: () => resolutions };
  }

  it("resolves the shell once for the same environment", () => {
    const { getShellConfig, count } = countingShellConfig();
    const env = { PATH: "/usr/bin:/bin" };
    const first = resolveBashShell(getShellConfig, env, "linux");
    assert.equal(resolveBashShell(getShellConfig, env, "linux"), first);
    assert.equal(count(), 1);
  });

  it("resolves the shell again when PATH changes", () => {
    const { getShellConfig, count } = countingShellConfig();
    resolveBashShell(getShellConfig, { PATH: "/usr/bin:/bin" }, "linux");
    resolveBashShell(getShellConfig, { PATH: "/usr/bin:/bin:/opt/bin" }, "linux");
    assert.equal(count(), 2);
  });

  it("matches PATH and ProgramFiles case-insensitively on Windows cache keys", () => {
    const { getShellConfig, count } = countingShellConfig();
    resolveBashShell(
      getShellConfig,
      { Path: "C:\\Windows", ProgramFiles: "C:\\Program Files" },
      "win32",
    );
    resolveBashShell(
      getShellConfig,
      { PATH: "C:\\Windows", PROGRAMFILES: "C:\\Program Files" },
      "win32",
    );
    assert.equal(count(), 1);
    resolveBashShell(
      getShellConfig,
      { PATH: "C:\\Windows", PROGRAMFILES: "D:\\Program Files" },
      "win32",
    );
    assert.equal(count(), 2);
  });

  it("ignores lowercase path changes outside Windows", () => {
    const { getShellConfig, count } = countingShellConfig();
    resolveBashShell(getShellConfig, { PATH: "/usr/bin", path: "/a" }, "linux");
    resolveBashShell(getShellConfig, { PATH: "/usr/bin", path: "/b" }, "linux");
    assert.equal(count(), 1);
  });
});

function hostProcessIds(whoseCommandLine: (commandLine: string) => boolean): number[] {
  const pids: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let commandLine: string;
    try {
      commandLine = readFileSync(`/proc/${entry}/cmdline`, "utf8");
    } catch {
      continue;
    }
    if (whoseCommandLine(commandLine)) pids.push(Number(entry));
  }
  return pids;
}

async function waitForPid(find: () => number | undefined): Promise<number> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const pid = find();
    if (pid !== undefined) return pid;
    assert.ok(Date.now() < deadline, "the shell process did not appear");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("Tools worker protocol", () => {
  function startWorker() {
    const child = spawn("bun", [entrypoint, "--worker"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GUARDRAIL_PI_PACKAGE_DIR: pi.getPackageDir() },
    });
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity, terminal: false });
    return { child, exited, lines };
  }

  it("answers malformed requests with an error envelope and keeps serving", async () => {
    const directory = mkdtempSync(join(tmpdir(), "tools-worker-protocol-"));
    const { child, exited, lines } = startWorker();
    const responses: { id: number; ok: boolean; error?: string }[] = [];
    lines.on("line", (line) => responses.push(JSON.parse(line)));
    try {
      child.stdin.write("not json\n");
      child.stdin.write(
        `${JSON.stringify({ id: 1, tool: "unknown-tool", request: { params: {} } })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({ id: 2, tool: "read", request: { params: "not an object" } })}\n`,
      );
      child.stdin.write(
        `${JSON.stringify({ id: 3, tool: "read", request: { params: { path: join(directory, "note.txt") } } })}\n`,
      );
      const deadline = Date.now() + 8_000;
      while (responses.length < 3) {
        assert.ok(Date.now() < deadline, "the worker must answer every well-formed id");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(
        responses.map((response) => [response.id, response.ok]),
        [
          [1, false],
          [2, false],
          [3, false],
        ],
      );
      assert.match(responses[0]!.error!, /Unknown tool/);
      assert.match(responses[1]!.error!, /Invalid tool request/);
      assert.match(responses[2]!.error!, /ENOENT/);
    } finally {
      child.stdin.end();
      assert.equal(await exited, 0);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("ignores a cancel for an unknown request id", async () => {
    const { child, exited, lines } = startWorker();
    const responses: string[] = [];
    lines.on("line", (line) => responses.push(line));
    try {
      child.stdin.write(`${JSON.stringify({ id: 41, cancel: true })}\n`);
      child.stdin.write(`${JSON.stringify({ id: 42, cancel: true })}\n`);
    } finally {
      child.stdin.end();
      assert.equal(await exited, 0);
    }
    assert.deepEqual(responses, [], "a cancel must not produce a response");
  });
});
