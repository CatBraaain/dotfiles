import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Config } from "../configuration";
import { connectMux, findMux } from "../mux-client";
import { stopSchedulerThen } from "../scheduler-worker";
import { writeWindowsNpmPiFixture } from "../windows/test-support/windows-npm-fixture";

const main = join(import.meta.dir, "..", "main.ts");
const pi = join(import.meta.dir, "pi.mjs");
const node = Bun.which("node")!;
const cliTimeoutMs = 15_000;
type Launch = {
  id: string;
  pid: number;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  tty: boolean;
};

export function installPi(directory: string, env: Record<string, string>) {
  const bin = join(directory, "bin");
  const home = env.HOME!;
  const extension = join(env.PI_CODING_AGENT_DIR!, "extensions", "pi-extensions");
  mkdirSync(extension, { recursive: true });
  writeFileSync(join(extension, "index.ts"), "");
  mkdirSync(bin, { recursive: true });
  mkdirSync(home, { recursive: true });
  env.FIXTURE_DIR = directory;
  env.PATH = [bin, dirname(node), env.PATH].join(delimiter);
  if (process.platform === "win32") {
    const prefix = join(directory, "npm");
    Object.assign(env, {
      USERPROFILE: home,
      APPDATA: join(home, "roaming"),
      LOCALAPPDATA: join(home, "local"),
      TEMP: directory,
      TMP: directory,
      npm_config_prefix: prefix,
      SystemRoot: process.env.SystemRoot,
      PATHEXT: process.env.PATHEXT,
    });
    writeWindowsNpmPiFixture(prefix, readFileSync(pi, "utf8"));
    const npm = join(bin, "node_modules", "npm", "bin");
    mkdirSync(npm, { recursive: true });
    writeFileSync(join(bin, "npm.cmd"), "");
    writeFileSync(
      join(npm, "npm-cli.js"),
      "console.log(" + JSON.stringify(join(prefix, "node_modules")) + ");",
    );
  } else {
    writeFileSync(
      join(bin, "pi"),
      "#!/usr/bin/env node\nimport(" + JSON.stringify(pathToFileURL(pi).href) + ");\n",
      { mode: 0o700 },
    );
  }
}

export class SessionFixture {
  readonly directory = realpathSync(mkdtempSync(join(tmpdir(), "mux-")));
  readonly socket = join(this.directory, "private", "mux.sock");
  readonly cwd = join(this.directory, "workspace");
  readonly agentDir = join(this.directory, "agent");
  readonly stateDirectory = join(this.agentDir, "pi-tmux");
  readonly snapshot = join(this.stateDirectory, "pi-mux-restore.json");
  readonly env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: join(this.directory, "home"),
    PI_CODING_AGENT_DIR: this.agentDir,
    PI_TMUX_SOCKET: this.socket,
    XDG_RUNTIME_DIR: join(this.directory, "run"),
    XDG_CACHE_HOME: join(this.directory, "cache"),
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
  };
  readonly config: Config = {
    socket: this.socket,
    agentDir: this.agentDir,
    stateDirectory: this.stateDirectory,
    env: this.env,
    agentStartOrigin: undefined,
    piCommand() {
      return [node, pi];
    },
  };
  private readonly children: Bun.Subprocess[] = [];

  constructor() {
    mkdirSync(this.cwd);
    mkdirSync(this.stateDirectory, { recursive: true, mode: 0o700 });
    installPi(this.directory, this.env);
    writeFileSync(
      this.snapshot,
      JSON.stringify({ version: 1, generation: "", workspaces: [{ cwd: this.cwd, sessions: [] }] }),
    );
  }

  private command(args: string[]) {
    const interceptBrowser = args[0] === "stop" || args[0] === "restart";
    const preload = interceptBrowser ? ["--preload", join(import.meta.dir, "browser.mjs")] : [];
    return [...preload, main, ...args];
  }

  run(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, this.command(args), {
      cwd: this.cwd,
      env: { ...this.env, ...env },
      encoding: "utf8",
      timeout: cliTimeoutMs,
      windowsHide: true,
    });
  }

  cli(...args: string[]) {
    const result = this.run(args);
    assert.ifError(result.error);
    assert.equal(result.status, 0, args[0] + ": " + result.stderr);
    return result.stdout;
  }

  start(...args: string[]) {
    const child = Bun.spawn([process.execPath, ...this.command(args)], {
      cwd: this.cwd,
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      windowsHide: true,
      timeout: cliTimeoutMs,
    });
    this.children.push(child);
    return child;
  }

  attach(...args: string[]) {
    const chunks: Buffer[] = [];
    const child = Bun.spawn([process.execPath, ...this.command(args)], {
      cwd: this.cwd,
      env: this.env,
      windowsHide: true,
      terminal: {
        cols: 100,
        rows: 40,
        data(_, chunk) {
          chunks.push(Buffer.from(chunk));
        },
      },
    });
    this.children.push(child);
    return {
      child,
      output: () => Buffer.concat(chunks).toString(),
    };
  }

  launches(): Launch[] {
    const path = join(this.directory, "launches.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  }

  async inventory() {
    using client = await connectMux(this.socket);
    return await client.call({ op: "inventory" });
  }

  async session(id: string) {
    const { sessions } = await this.inventory();
    const found = sessions.find((session) => session.id === id);
    assert.ok(found, "Missing session: " + id);
    return found;
  }

  async source(id: string) {
    const { serverPid, sessions } = await this.inventory();
    const session = sessions.find((item) => item.id === id);
    assert.ok(session, "Missing session: " + id);
    return { socket: this.socket, serverPid, pid: session.pid, token: session.token };
  }

  async shutdown() {
    using client = await findMux(this.socket);
    if (!client) return;
    const { sessions } = await client.call({ op: "inventory" });
    assert.ok(await client.call({ op: "shutdown", targets: sessions, force: true }));
  }

  async cleanup() {
    for (const child of this.children) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await child.exited;
      child.terminal?.close();
    }
    if (existsSync(dirname(this.socket)))
      await stopSchedulerThen(this.config, () => this.shutdown());
    rmSync(this.directory, { recursive: true, force: true, maxRetries: 5 });
  }

  async [Symbol.asyncDispose]() {
    await this.cleanup();
  }
}

export async function finish(child: ReturnType<SessionFixture["start"]>) {
  const [status, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { status, stdout, stderr };
}

export async function waitFor(description: string, condition: () => boolean | Promise<boolean>) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(15);
  }
  throw new Error("Timed out waiting for " + description);
}
