import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeWindowsNpmPiFixture } from "./test-support/windows-npm-fixture";

const tmux = process.platform === "win32" ? Bun.which("tmux.exe") : null;
const node = process.platform === "win32" ? Bun.which("node.exe") : null;
const npm = process.platform === "win32" ? Bun.which("npm.cmd") : null;
const cli = join(import.meta.dir, "..", "main.ts");
const waitTimeoutMs = 7_000;
const testTimeoutMs = 35_000;
const commandTimeoutMs = 2_500;
const pollIntervalMs = 30;
const paneText = "EARLY_PI_PANE";

test.skipIf(!tmux || !node || !npm)(
  "Windows new attaches to the direct Pi pane before ready and then registers the workspace",
  async () => {
    const fixture = new NativeFixture();
    try {
      const terminal = fixture.startNew();
      const { name, client, panePid, piParentPid } = await fixture.waitForAttachment(terminal);
      assert.match(panePid ?? "", /^[1-9]\d*$/);
      assert.equal(piParentPid, panePid);
      assert.equal(fixture.isWorkspaceRegistered(), false);

      fixture.publishReady("ready");
      await waitFor("workspace registration after ready", () => fixture.isWorkspaceRegistered());
      assert.deepEqual(fixture.clients(name), [client]);
      assert.equal(terminal.process.exitCode, null);

      fixture.query("detach-client", "-s", name, "-t", client.replace(/^\/dev\//, ""));
      await waitFor("pi-mux exit after detach", () => terminal.process.exitCode !== null);
      assert.equal(terminal.process.exitCode, 0, terminal.output);
    } finally {
      await fixture.close();
    }
  },
  testTimeoutMs,
);

test.skipIf(!tmux || !node || !npm)(
  "Windows new reports post-attach startup failure and restores only its own terminal",
  async () => {
    const fixture = new NativeFixture();
    try {
      const terminal = fixture.startNew();
      const { name, pane, client } = await fixture.waitForAttachment(terminal);
      const other = fixture.attach(name);
      const otherClient = `/dev/pts/${other.process.pid}`;
      assert.notEqual(client, otherClient);
      await waitFor("second client on the same named session", () =>
        fixture.clients(name).includes(otherClient),
      );

      fixture.publishReady("wrong-cwd");
      await waitFor(
        "pi-mux exit after invalid ready metadata",
        () => terminal.process.exitCode !== null,
      );
      assert.equal(terminal.process.exitCode, 1, terminal.output);
      const startupError =
        /pi-mux: Windows pi working directory differs from the requested directory/;
      await waitFor("the startup error on the original terminal", () =>
        startupError.test(terminal.output),
      );
      const { before, after } = JSON.parse(readFileSync(fixture.consoleModes, "utf8")) as {
        before: number[];
        after: number[];
      };
      assert.deepEqual(after, before, "Console input and output modes must be restored");
      assert.deepEqual(fixture.clients(name), [otherClient]);
      assert.equal(other.process.exitCode, null);
      assert.equal(
        fixture.query("list-panes", "-t", `=${name}`, "-F", "#{pane_id}:#{pane_dead}"),
        `${pane}:0`,
      );
      assert.equal(fixture.isWorkspaceRegistered(), false);
    } finally {
      await fixture.close();
    }
  },
  testTimeoutMs,
);

type Terminal = { process: Bun.Subprocess; readonly output: string };

class NativeFixture {
  private readonly root = mkdtempSync(join(tmpdir(), "pi-mux-early-"));
  private readonly workspace = join(this.root, "workspace");
  private readonly agent = join(this.root, "agent");
  private readonly conf = join(this.root, ".config", "psmux", "pi.conf");
  private readonly socket = join(this.root, ".local", "state", "pi-tmux", "server.sock");
  private readonly driver = join(this.root, "terminal-driver.ts");
  readonly consoleModes = join(this.root, "console-modes.json");
  private readonly terminals: Terminal[] = [];
  private readonly env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(TMUX(?:_PANE)?|PSMUX_.*|PI_.*|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMP|TEMP|PATH|NPM_CONFIG_.*|BUN_OPTIONS)$/i.test(
            key,
          ),
      ),
    ),
    HOME: this.root,
    USERPROFILE: this.root,
    APPDATA: this.root,
    LOCALAPPDATA: this.root,
    TMP: this.root,
    TEMP: this.root,
    PI_CODING_AGENT_DIR: this.agent,
    PI_CODING_AGENT_SESSION_DIR: join(this.root, "sessions"),
    PSMUX_DATA_DIR: join(this.root, "registry"),
    PSMUX_NO_WARM: "1",
    PSMUX_CONFIG_FILE: this.conf,
    npm_config_prefix: this.root,
    PATH: `${dirname(tmux || "")};${dirname(node || "")};${process.env.PATH ?? ""}`,
    FIXTURE_DIR: this.root,
  };

  constructor() {
    const extension = join(this.agent, "extensions", "pi-extensions");
    for (const directory of [
      dirname(this.conf),
      extension,
      this.workspace,
      this.env.PI_CODING_AGENT_SESSION_DIR,
      this.env.PSMUX_DATA_DIR,
    ])
      mkdirSync(directory, { recursive: true });
    writeFileSync(this.conf, "set -g exit-empty off\nset -g remain-on-exit on\n");
    writeFileSync(join(extension, "index.ts"), "export default () => {};\n");
    writeWindowsNpmPiFixture(this.root, fixturePi);
    writeFileSync(this.driver, terminalDriver);
  }

  startNew() {
    return this.spawnTerminal([
      process.execPath,
      this.driver,
      this.consoleModes,
      cli,
      this.workspace,
    ]);
  }

  attach(name: string) {
    return this.spawnTerminal([tmux!, "-S", this.socket, "attach-session", "-t", `=${name}`]);
  }

  private spawnTerminal(args: string[]): Terminal {
    let output = "";
    const decoder = new TextDecoder();
    const subprocess = Bun.spawn(args, {
      cwd: this.root,
      env: this.env,
      terminal: {
        cols: 120,
        rows: 30,
        data(_terminal, bytes) {
          output += decoder.decode(bytes, { stream: true });
        },
      },
      windowsHide: true,
    });
    const terminal = {
      process: subprocess,
      get output() {
        return output;
      },
    };
    this.terminals.push(terminal);
    return terminal;
  }

  async waitForAttachment(terminal: Terminal) {
    const identity = join(this.root, "pane");
    await waitFor(
      "fixture Pi to start",
      () => existsSync(identity) || terminal.process.exitCode !== null,
    );
    assert.equal(terminal.process.exitCode, null, terminal.output);
    const [name, pane, panePid, piParentPid] = readFileSync(identity, "utf8").split("\t") as [
      string,
      string,
      string,
      string,
    ];
    assert.match(name, /^pi-[a-f0-9-]+$/);
    assert.match(pane, /^%\d+$/);
    const expectedPane = `${name}:${pane}`;
    const visiblePane = this.query(
      "display-message",
      "-p",
      "-t",
      `=${name}`,
      "#{session_name}:#{pane_id}",
    );
    assert.equal(visiblePane, expectedPane);
    const observation = `a client on ${expectedPane} while ready is gated`;
    await waitFor(
      observation,
      () => terminal.output.includes(paneText) || terminal.process.exitCode !== null,
    );
    assert.equal(terminal.process.exitCode, null, terminal.output);
    const clients = this.clients(name);
    assert.equal(clients.length, 1, observation);
    return { name, pane, client: clients[0]!, panePid, piParentPid };
  }

  clients(name: string): string[] {
    const listing = this.query(
      "list-clients",
      "-t",
      `=${name}`,
      "-F",
      "#{client_tty}\t#{client_session}",
    );
    return listing
      .split(/\r?\n/)
      .filter(Boolean)
      .map((row) => {
        const [client, session] = row.split("\t");
        assert.equal(session, name);
        assert.match(client ?? "", /^\/dev\/pts\/\d+$/);
        return client!;
      });
  }

  publishReady(startup: "ready" | "wrong-cwd") {
    const gate = join(this.root, "publish-ready");
    writeFileSync(`${gate}.tmp`, startup);
    renameSync(`${gate}.tmp`, gate);
  }

  isWorkspaceRegistered(): boolean {
    const snapshot = join(this.agent, "pi-tmux", "pi-mux-restore.json");
    if (!existsSync(snapshot)) return false;
    const { workspaces } = JSON.parse(readFileSync(snapshot, "utf8")) as {
      workspaces: { cwd: string }[];
    };
    return workspaces.some(({ cwd }) => cwd === this.workspace);
  }

  query(...args: string[]): string {
    const result = this.control(args);
    assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  }

  private control(args: string[]) {
    return Bun.spawnSync([tmux!, "-S", this.socket, "-f", this.conf, ...args], {
      cwd: this.root,
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: commandTimeoutMs,
      windowsHide: true,
    });
  }

  async close() {
    const listed = this.control(["list-sessions", "-F", "#{session_name}"]);
    for (const name of listed.stdout.toString().trim().split(/\r?\n/).filter(Boolean))
      this.control(["kill-session", "-t", `=${name}`]);
    this.control(["kill-server"]);
    for (const terminal of this.terminals) {
      if (terminal.process.exitCode === null) terminal.process.kill();
      await terminal.process.exited;
      terminal.process.terminal?.close();
    }
    await waitFor("the fixture directory to be removable", () => {
      try {
        rmSync(this.root, { recursive: true, force: true });
        return true;
      } catch (error) {
        if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
        return false;
      }
    });
  }
}

async function waitFor(description: string, condition: () => boolean) {
  const deadline = performance.now() + waitTimeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(pollIntervalMs);
  }
}

const fixturePi = `
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

const { FIXTURE_DIR, PI_CODING_AGENT_SESSION_DIR, PI_TMUX_SESSION_ID, PI_TMUX_LAUNCH_TOKEN, TMUX, TMUX_PANE } = process.env;
const [socket] = TMUX.split(",");
function tmux(...args) {
  return execFileSync("tmux.exe", ["-S", socket, ...args], { encoding: "utf8", windowsHide: true }).trim();
}
const [name, pid] = tmux("display-message", "-p", "-t", TMUX_PANE, "#{session_name}\\t#{pane_pid}").split("\\t");
const identity = join(FIXTURE_DIR, "pane");
writeFileSync(identity + ".tmp", [name, TMUX_PANE, pid, process.ppid].join("\\t"));
renameSync(identity + ".tmp", identity);
console.log(${JSON.stringify(paneText)});
const gate = join(FIXTURE_DIR, "publish-ready");
while (!existsSync(gate)) await setTimeout(${pollIntervalMs});
const cwd = readFileSync(gate, "utf8") === "wrong-cwd" ? FIXTURE_DIR : process.cwd();
const metadata = Buffer.from(JSON.stringify({
  id: PI_TMUX_SESSION_ID, cwd, file: join(PI_CODING_AGENT_SESSION_DIR, PI_TMUX_SESSION_ID + ".jsonl"),
  pid: Number(pid), processPid: process.pid, startup: "ready", token: PI_TMUX_LAUNCH_TOKEN, warm: true,
})).toString("base64");
tmux("set-option", "-p", "-t", TMUX_PANE, "@pi-tmux-session", metadata);
setInterval(() => {}, 1_000);
`;

const terminalDriver = `
import { dlopen, ptr } from "bun:ffi";
import { writeFileSync } from "node:fs";
const { GetStdHandle, GetConsoleMode } = dlopen("kernel32.dll", {
  GetStdHandle: { args: ["i32"], returns: "ptr" },
  GetConsoleMode: { args: ["ptr", "ptr"], returns: "i32" },
}).symbols;
function modes() {
  return [-10, -11].map((stream) => {
    const mode = new Uint32Array(1);
    if (!GetConsoleMode(GetStdHandle(stream), ptr(mode))) throw new Error("Cannot read console mode: " + stream);
    return mode[0];
  });
}
const [report, cli, workspace] = process.argv.slice(2);
const before = modes();
const child = Bun.spawn([process.execPath, "--no-env-file", cli, "new", "--cwd", workspace], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: true,
});
const exitCode = await child.exited;
writeFileSync(report, JSON.stringify({ before, after: modes() }));
process.exitCode = exitCode;
`;
