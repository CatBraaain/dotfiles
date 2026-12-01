import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "./configuration";
import { withLock } from "./locks";
import { livePanes } from "./pane-inventory";
import type { ScheduledAgentRun } from "./scheduled-agents";
import { runScheduledAgent } from "./scheduled-agent-run";

const scratch = "/tmp/work/dotfiles/pi-mux-scheduled-agent-run";
const tmuxBinary = process.platform === "linux" ? Bun.which("tmux") : null;
const waitTimeoutMs = 10_000;
const holdCheckMs = 1_500;
const abortGraceMs = 2_000;
const pollIntervalMs = 20;
const testTimeoutMs = 30_000;
const prompt = "- 'quote' \"double\" $(pwd) `id` ;\nsecond line\n";
const launchFailureMessage = "Cannot start the scheduled agent session";

const fixturePi = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { FIXTURE_DIR, PI_CODING_AGENT_DIR, PI_TMUX_LAUNCH_TOKEN, PI_TMUX_SESSION_ID, TMUX_PANE } = process.env;
const separator = process.argv.indexOf("--");
const file = join(PI_CODING_AGENT_DIR, "sessions", PI_TMUX_SESSION_ID + ".jsonl");
const metadata = {
  id: PI_TMUX_SESSION_ID,
  cwd: process.cwd(),
  file,
  pid: process.pid,
  startup: "accepted",
  token: PI_TMUX_LAUNCH_TOKEN,
  reloadReadiness: "pending",
};
writeFileSync(join(FIXTURE_DIR, "prompt"), process.argv.slice(separator + 1).join(" "));
writeFileSync(join(FIXTURE_DIR, "pane"), TMUX_PANE);
if (existsSync(join(FIXTURE_DIR, "exit"))) process.exit(42);
publish({ ...metadata, startup: "ready" });
writeFileSync(join(FIXTURE_DIR, "ready"), "");
let settled = false;
let drained = false;
while (true) {
  if (!settled && existsSync(join(FIXTURE_DIR, "settle"))) {
    settled = true;
    const aborted = readFileSync(join(FIXTURE_DIR, "settle"), "utf8") === "aborted";
    appendFileSync(file, JSON.stringify({ type: "session", id: PI_TMUX_SESSION_ID, cwd: process.cwd(), timestamp: new Date().toISOString() }) + "\\n");
    appendFileSync(file, JSON.stringify({ type: "custom", customType: "pi-mux-last-run", data: { sessionId: PI_TMUX_SESSION_ID, atMs: Date.now(), aborted } }) + "\\n");
  }
  if (!drained && existsSync(join(FIXTURE_DIR, "drain"))) {
    drained = true;
    publish({ ...metadata, startup: "ready", reloadReadiness: "drained" });
  }
  if (existsSync(join(FIXTURE_DIR, "exit"))) process.exit(0);
  await Bun.sleep(${pollIntervalMs});
}

function publish(value) {
  const result = Bun.spawnSync([
    ${JSON.stringify(tmuxBinary)}, "-S", join(FIXTURE_DIR, "run/pi-tmux/server.sock"),
    "set-option", "-p", "-t", TMUX_PANE, "@pi-tmux-session",
    Buffer.from(JSON.stringify(value)).toString("base64"),
  ]);
  if (!result.success) throw new Error(result.stderr.toString());
}
`;

describe.skipIf(!tmuxBinary)("scheduled agent run", () => {
  it(
    "passes the prompt as data and holds the frame until the initial request settles",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const controller = new AbortController();
        const run = runScheduledAgent(fixture.config, fixture.job(), controller.signal);
        await fixture.waitForReady();

        assert.equal(readFileSync(join(fixture.directory, "prompt"), "utf8"), prompt);
        const stateBeforeSettle = await Promise.race([
          run.then(() => "released"),
          Bun.sleep(holdCheckMs).then(() => "held"),
        ]);
        assert.equal(stateBeforeSettle, "held");

        writeFileSync(join(fixture.directory, "settle"), "");
        await run;
        assert.ok(await fixture.hasLivePane(), "the launched session must survive the release");
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "releases the frame when the startup input is drained without a settled run",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const run = runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal);
        await fixture.waitForReady();
        writeFileSync(join(fixture.directory, "drain"), "");
        await run;
        assert.ok(await fixture.hasLivePane());
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports an interrupted initial request without the prompt",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const run = runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal);
        await fixture.waitForReady();
        writeFileSync(join(fixture.directory, "settle"), "aborted");
        await assert.rejects(run, (error: Error) => {
          assert.equal(error.message, "The scheduled agent initial request was interrupted");
          return true;
        });
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports a session that ends before the initial request settles",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const run = runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal);
        await fixture.waitForReady();
        writeFileSync(join(fixture.directory, "exit"), "");
        await assert.rejects(run, (error: Error) => {
          assert.equal(
            error.message,
            "The scheduled agent session ended before the initial request settled",
          );
          return true;
        });
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "returns promptly on abort and leaves the launched session running",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const controller = new AbortController();
        const run = runScheduledAgent(fixture.config, fixture.job(), controller.signal);
        await fixture.waitForReady();

        const abortedAt = performance.now();
        controller.abort();
        await run;
        const returnedWithinMs = performance.now() - abortedAt;
        assert.ok(returnedWithinMs < abortGraceMs, `returned after ${returnedWithinMs}ms`);
        assert.ok(await fixture.hasLivePane());
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "starts nothing when aborted before the run",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const controller = new AbortController();
        controller.abort();
        await runScheduledAgent(fixture.config, fixture.job(), controller.signal);
        assert.deepEqual(await fixture.launchedPanes(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "starts nothing when the launch guard forbids the run",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        await runScheduledAgent(
          fixture.config,
          fixture.job(),
          new AbortController().signal,
          () => false,
        );
        assert.deepEqual(await fixture.launchedPanes(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "starts nothing when the launch guard is revoked while waiting for the lifecycle lock",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        let isLaunchPermitted = true;
        let releaseLock!: () => void;
        const held = withLock(fixture.config, async () => {
          await new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
        });
        const run = runScheduledAgent(
          fixture.config,
          fixture.job(),
          new AbortController().signal,
          () => isLaunchPermitted,
        );
        await Bun.sleep(300);

        isLaunchPermitted = false;
        releaseLock();
        await held;
        await run;
        assert.deepEqual(await fixture.launchedPanes(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "starts nothing when aborted while waiting for the lifecycle lock",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const controller = new AbortController();
        let releaseLock!: () => void;
        const held = withLock(fixture.config, async () => {
          await new Promise<void>((resolve) => {
            releaseLock = resolve;
          });
        });
        const run = runScheduledAgent(fixture.config, fixture.job(), controller.signal);
        await Bun.sleep(300);

        controller.abort();
        releaseLock();
        await held;
        await run;
        assert.deepEqual(await fixture.launchedPanes(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports a launch failure with a fixed message that excludes the prompt",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        writeFileSync(join(fixture.directory, "exit"), "");
        await assert.rejects(
          runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal),
          (error: Error) => {
            assert.equal(error.message, launchFailureMessage);
            return true;
          },
        );
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports why the session cannot start when the workspace does not exist",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        const job = { ...fixture.job(), cwd: join(fixture.directory, "missing") };
        await assert.rejects(runScheduledAgent(fixture.config, job, new AbortController().signal), {
          message: "The scheduled agent workspace is missing, inaccessible, or not a directory",
        });
      } finally {
        await fixture.close();
      }
    },
    testTimeoutMs,
  );
});

class ScheduledRunFixture {
  readonly directory: string;
  readonly socket: string;
  private readonly workspace: string;
  private readonly configValue: Config;

  get config(): Config {
    return this.configValue;
  }

  constructor() {
    mkdirSync(scratch, { recursive: true });
    this.directory = mkdtempSync(join(scratch, "test-"));
    const runDirectory = join(this.directory, "run");
    this.socket = join(runDirectory, "pi-tmux/server.sock");
    this.workspace = join(this.directory, "workspace");
    const agentDir = join(this.directory, "agent");
    for (const directory of [
      "bin",
      "home/.config/tmux",
      "run/pi-tmux",
      "agent/extensions/pi-mux-bridge",
      "agent/sessions",
      "agent/pi-tmux",
      "workspace",
    ])
      mkdirSync(join(this.directory, directory), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(this.directory, "home/.config/tmux/pi.conf"),
      "set -g exit-empty off\nset -g detach-on-destroy off\n",
    );
    writeFileSync(join(this.directory, "agent/extensions/pi-mux-bridge/index.ts"), "");
    writeFileSync(join(this.directory, "bin/pi"), fixturePi, { mode: 0o700 });
    this.configValue = {
      agentDir,
      stateDirectory: join(agentDir, "pi-tmux"),
      directory: join(runDirectory, "pi-tmux"),
      extension: join(agentDir, "extensions/pi-mux-bridge/index.ts"),
      tmuxConfig: join(this.directory, "home/.config/tmux/pi.conf"),
      env: {
        HOME: join(this.directory, "home"),
        XDG_RUNTIME_DIR: runDirectory,
        PI_CODING_AGENT_DIR: agentDir,
        PATH: process.env.PATH ?? "",
        FIXTURE_DIR: this.directory,
      },
      socket: this.socket,
      tmux: tmuxBinary!,
      piCommand: () => [join(this.directory, "bin/pi")],
    };
  }

  job(): ScheduledAgentRun {
    return { id: "fixture-agent", cwd: this.workspace, prompt, scheduledAtMs: Date.now() };
  }

  async waitForReady(): Promise<void> {
    await waitFor("the fixture pi to launch", () =>
      existsSync(join(this.directory, "prompt")) ? true : undefined,
    );
    await waitFor("the fixture pi to publish its metadata", () =>
      existsSync(join(this.directory, "ready")) ? true : undefined,
    );
    await waitFor("pi-mux to finish securing the session", () =>
      this.isWorkspaceRegistered() ? true : undefined,
    );
  }

  isWorkspaceRegistered(): boolean {
    const snapshot = join(this.configValue.stateDirectory, "pi-mux-restore.json");
    if (!existsSync(snapshot)) return false;
    const { workspaces } = JSON.parse(readFileSync(snapshot, "utf8")) as {
      workspaces: { cwd: string }[];
    };
    return workspaces.some(({ cwd }) => cwd === this.workspace);
  }

  launchedPanes(): Promise<string[]> {
    if (!existsSync(this.socket)) return Promise.resolve([]);
    const result = Bun.spawnSync(
      [tmuxBinary!, "-S", this.socket, "list-panes", "-a", "-F", "#{pane_id}\t#{pane_dead}"],
      { env: this.configValue.env, timeout: waitTimeoutMs },
    );
    if (result.exitCode !== 0) return Promise.resolve([]);
    return Promise.resolve(
      result.stdout
        .toString()
        .split("\n")
        .filter((row) => row.endsWith("\t0"))
        .map((row) => row.split("\t")[0]!),
    );
  }

  async hasLivePane(): Promise<boolean> {
    return (await livePanes(this.config, "list")).some((pane) => pane.cwd === this.workspace);
  }

  async close(): Promise<void> {
    if (existsSync(this.socket))
      Bun.spawnSync([tmuxBinary!, "-S", this.socket, "kill-server"], {
        env: this.configValue.env,
        timeout: waitTimeoutMs,
      });
    rmSync(this.directory, { recursive: true, force: true });
  }
}

async function waitFor<T>(
  description: string,
  sample: () => T | undefined | Promise<T | undefined>,
): Promise<T> {
  const deadline = performance.now() + waitTimeoutMs;
  while (performance.now() < deadline) {
    const result = await sample();
    if (result !== undefined) return result;
    await Bun.sleep(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for ${description}`);
}
