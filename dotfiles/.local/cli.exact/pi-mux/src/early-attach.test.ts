import { describe, it } from "bun:test";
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
import { join } from "node:path";

const scratch = "/tmp/work/dotfiles/pi-mux-early-attach";
const cliPath = join(import.meta.dir, "main.ts");
const tmuxBinary = process.platform === "linux" ? Bun.which("tmux") : null;
const waitTimeoutMs = 5_000;
const pollIntervalMs = 20;
const testTimeoutMs = 30_000;

const fixturePi = `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { FIXTURE_DIR, PI_CODING_AGENT_DIR, PI_TMUX_LAUNCH_TOKEN, PI_TMUX_SESSION_ID, TMUX_PANE } = process.env;
const gate = join(FIXTURE_DIR, "finish-startup");
writeFileSync(join(FIXTURE_DIR, "pane"), TMUX_PANE);
while (!existsSync(gate)) await Bun.sleep(${pollIntervalMs});
if (readFileSync(gate, "utf8") !== "ready") process.exit(42);

const metadata = {
  id: PI_TMUX_SESSION_ID,
  cwd: process.cwd(),
  file: join(PI_CODING_AGENT_DIR, "sessions", PI_TMUX_SESSION_ID + ".jsonl"),
  pid: process.pid,
  startup: "ready",
  token: PI_TMUX_LAUNCH_TOKEN,
};
const result = Bun.spawnSync([
  ${JSON.stringify(tmuxBinary)}, "-S", join(FIXTURE_DIR, "run/pi-tmux/server.sock"),
  "set-option", "-p", "-t", TMUX_PANE, "@pi-tmux-session",
  Buffer.from(JSON.stringify(metadata)).toString("base64"),
]);
if (!result.success) throw new Error(result.stderr.toString());
setInterval(() => {}, 1_000);
`;

describe.skipIf(!tmuxBinary)("new from a Linux terminal", () => {
  it(
    "attaches to the new pane before ready and registers the workspace after ready",
    async () => {
      const fixture = new EarlyAttachFixture();
      try {
        const cli = fixture.startNew();
        const { pane, client } = await fixture.waitForEarlyClient(cli);
        assert.equal(fixture.isWorkspaceRegistered(), false);

        fixture.finishStartup("ready");
        await waitFor("workspace registration after ready", () =>
          fixture.isWorkspaceRegistered() ? true : undefined,
        );
        assert.equal(fixture.clientInPane(pane), client);
        assert.equal(cli.exitCode, null);

        fixture.tmux("detach-client", "-t", client);
        const exitCode = await waitFor(
          "pi-mux to exit after detach",
          () => cli.exitCode ?? undefined,
        );
        assert.equal(exitCode, 0, fixture.output);
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it.each(["running", "stopped"] as const)(
    "reports startup failure in the original terminal and disconnects only the %s client",
    async (clientState) => {
      const fixture = new EarlyAttachFixture();
      try {
        const survivorPane = fixture.tmux(
          "new-session",
          "-d",
          "-s",
          "survivor",
          "-P",
          "-F",
          "#{pane_id}",
          "/bin/sleep",
          "300",
        );
        const survivor = fixture.spawnTerminal([
          tmuxBinary!,
          "-S",
          fixture.socket,
          "attach-session",
          "-t",
          "survivor",
        ]);
        const survivorClient = await waitFor("the existing client's attachment", () =>
          fixture.clientInPane(survivorPane),
        );
        const cli = fixture.startNew();
        const { client } = await fixture.waitForEarlyClient(cli);
        assert.notEqual(client, survivorClient);
        if (clientState === "stopped") await fixture.stopClient(client);

        fixture.finishStartup("fail");
        const exitCode = await waitFor(
          "pi-mux to exit after startup failure",
          () => cli.exitCode ?? undefined,
        );
        assert.equal(exitCode, 1, fixture.output);
        await waitFor("the terminal restoration check", () =>
          fixture.output.includes("Terminal settings restored") ? true : undefined,
        );
        assert.match(
          fixture.output,
          /pi exited before startup[^\r\n]*\r?\nTerminal settings restored/,
        );
        assert.deepEqual(fixture.clients(), [{ client: survivorClient, pane: survivorPane }]);
        assert.equal(survivor.exitCode, null);
        assert.equal(fixture.isWorkspaceRegistered(), false);
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );
});

class EarlyAttachFixture {
  readonly directory: string;
  readonly socket: string;
  private readonly workspace: string;
  private readonly config: string;
  private readonly env: Record<string, string>;
  private readonly processes: Bun.Subprocess[] = [];
  private stoppedClientPid?: number;
  private terminalOutput = "";

  get output(): string {
    return this.terminalOutput;
  }

  constructor() {
    mkdirSync(scratch, { recursive: true });
    this.directory = mkdtempSync(join(scratch, "test-"));
    this.socket = join(this.directory, "run/pi-tmux/server.sock");
    this.workspace = join(this.directory, "workspace");
    this.config = join(this.directory, "home/.config/tmux/pi.conf");
    this.env = {
      HOME: join(this.directory, "home"),
      XDG_RUNTIME_DIR: join(this.directory, "run"),
      PI_CODING_AGENT_DIR: join(this.directory, "agent"),
      PATH: `${join(this.directory, "bin")}:${process.env.PATH ?? ""}`,
      TERM: "xterm-256color",
      FIXTURE_DIR: this.directory,
    };
    for (const directory of [
      "bin",
      "home/.config/tmux",
      "run/pi-tmux",
      "agent/extensions/pi-extensions",
      "agent/sessions",
      "workspace",
    ])
      mkdirSync(join(this.directory, directory), { recursive: true, mode: 0o700 });
    writeFileSync(this.config, "set -g exit-empty off\nset -g detach-on-destroy off\n");
    writeFileSync(join(this.directory, "agent/extensions/pi-extensions/index.ts"), "");
    writeFileSync(join(this.directory, "bin/pi"), fixturePi, { mode: 0o700 });
  }

  startNew(): Bun.Subprocess {
    return this.spawnTerminal(
      [
        "/bin/sh",
        "-c",
        `before=$(stty -g) || exit 70
"$@"
status=$?
after=$(stty -g) || exit 70
if [ "$before" != "$after" ]; then
  printf 'Terminal settings changed\\n' >&2
  exit 71
fi
printf 'Terminal settings restored\\n'
exit "$status"`,
        "pi-mux",
        process.execPath,
        cliPath,
        "new",
        "--cwd",
        this.workspace,
      ],
      (data) => {
        this.terminalOutput += Buffer.from(data).toString("utf8");
      },
    );
  }

  spawnTerminal(command: string[], onData?: (data: Uint8Array) => void): Bun.Subprocess {
    const child = Bun.spawn(command, {
      cwd: this.workspace,
      env: this.env,
      terminal: { cols: 80, rows: 24, data: (_terminal, data) => onData?.(data) },
    });
    this.processes.push(child);
    return child;
  }

  async waitForEarlyClient(cli: Bun.Subprocess) {
    const marker = join(this.directory, "pane");
    const pane = await waitFor("fixture pi pane", () => {
      assert.equal(cli.exitCode, null, this.output);
      return existsSync(marker) ? readFileSync(marker, "utf8") || undefined : undefined;
    });
    const client = await waitFor(
      `a client attached to ${pane} while the fixture withholds ready`,
      () => {
        assert.equal(cli.exitCode, null, this.output);
        return this.clientInPane(pane);
      },
    );
    return { pane, client };
  }

  finishStartup(outcome: "ready" | "fail"): void {
    const pendingGate = join(this.directory, "finish-startup.tmp");
    writeFileSync(pendingGate, outcome);
    renameSync(pendingGate, join(this.directory, "finish-startup"));
  }

  isWorkspaceRegistered(): boolean {
    const snapshot = join(this.directory, "agent/pi-tmux/pi-mux-restore.json");
    if (!existsSync(snapshot)) return false;
    const { workspaces } = JSON.parse(readFileSync(snapshot, "utf8")) as {
      workspaces: { cwd: string }[];
    };
    return workspaces.some(({ cwd }) => cwd === this.workspace);
  }

  async stopClient(client: string): Promise<void> {
    const pid = Number(this.tmux("display-message", "-p", "-c", client, "#{client_pid}"));
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    process.kill(pid, "SIGSTOP");
    this.stoppedClientPid = pid;
    await waitFor("the tmux client to stop", () =>
      /^State:\s+T/m.test(readFileSync(`/proc/${pid}/status`, "utf8")) ? true : undefined,
    );
  }

  clients() {
    const clients = this.tmux("list-clients", "-F", "#{client_name}|#{pane_id}");
    return clients
      .split("\n")
      .filter(Boolean)
      .map((row) => {
        const [client, pane] = row.split("|");
        return { client, pane };
      });
  }

  clientInPane(pane: string): string | undefined {
    return this.clients().find((entry) => entry.pane === pane)?.client;
  }

  tmux(...args: string[]): string {
    const result = this.runTmux(...args);
    assert.equal(result.exitCode, 0, `${args[0]}: ${result.stderr.toString()}`);
    return result.stdout.toString().trimEnd();
  }

  private runTmux(...args: string[]) {
    return Bun.spawnSync([tmuxBinary!, "-S", this.socket, "-f", this.config, ...args], {
      env: this.env,
      timeout: waitTimeoutMs,
    });
  }

  async close(): Promise<void> {
    if (existsSync(this.socket)) {
      const clients = this.runTmux("list-clients", "-F", "#{client_pid}");
      if (
        this.stoppedClientPid &&
        clients.stdout.toString().split("\n").includes(String(this.stoppedClientPid))
      )
        process.kill(this.stoppedClientPid, "SIGCONT");
      this.runTmux("kill-server");
    }
    for (const child of this.processes) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await child.exited;
      child.terminal?.close();
    }
    rmSync(this.directory, { recursive: true, force: true });
  }
}

async function waitFor<T>(description: string, sample: () => T | undefined): Promise<T> {
  const deadline = performance.now() + waitTimeoutMs;
  while (performance.now() < deadline) {
    const result = sample();
    if (result !== undefined) return result;
    await Bun.sleep(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
