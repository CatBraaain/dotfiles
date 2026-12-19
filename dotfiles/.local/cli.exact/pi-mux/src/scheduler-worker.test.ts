import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tryAcquireLock } from "./locks";
import { platform } from "./platform";

const tmux = Bun.which("tmux");
const testOnLinux = process.platform === "linux" && tmux ? test : test.skip;
const main = fileURLToPath(new URL("./main.ts", import.meta.url));
const CLI_TIMEOUT_MS = 10_000;

testOnLinux(
  "normal startup ensures one scheduler and stop revokes it until the next startup",
  async () => {
    const fixture = makeFixture();
    try {
      assert.deepEqual(fixture.tokens(), []);
      await fixture.piMux("restore");
      const lease = fixture.lease();
      assert.equal(await tryAcquireLock(lease.address), undefined);

      await Promise.all([fixture.piMux("restore"), fixture.piMux("restore")]);
      assert.deepEqual(fixture.lease(), lease);

      await fixture.piMux("stop");
      assert.deepEqual(fixture.tokens(), []);
      await assertWorkerStopped(lease.address);

      await fixture.piMux("reload");
      const nextLease = fixture.lease();
      assert.equal(nextLease.address, lease.address);
      assert.notEqual(nextLease.token, lease.token);
    } finally {
      await fixture.dispose();
    }
  },
  30_000,
);

testOnLinux("stop also ends a scheduler when the dedicated server is already absent", async () => {
  const fixture = makeFixture();
  try {
    await fixture.piMux("restore");
    const { address } = fixture.lease();
    fixture.killFixtureServer();

    await fixture.piMux("stop");

    assert.deepEqual(fixture.tokens(), []);
    await assertWorkerStopped(address);
  } finally {
    await fixture.dispose();
  }
});

async function assertWorkerStopped(address: string): Promise<void> {
  const release = await tryAcquireLock(address);
  assert.ok(release, "scheduler still owns the worker lock");
  await release();
}

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "pi-mux-scheduler-"));
  const home = join(root, "home");
  const runtime = join(root, "run");
  const runtimeState = join(runtime, "pi-tmux");
  const agentDir = join(home, ".pi", "agent");
  const config = join(home, ".config", "tmux");
  const extension = join(agentDir, "extensions", "pi-extensions");
  const socket = join(runtimeState, "server.sock");
  mkdirSync(runtime, { mode: 0o700 });
  mkdirSync(runtimeState, { mode: 0o700 });
  mkdirSync(config, { recursive: true });
  mkdirSync(extension, { recursive: true });
  writeFileSync(join(extension, "index.ts"), "");
  writeFileSync(join(config, "pi.conf"), "set-option -s exit-empty off\n");
  writeFileSync(join(root, "uvx"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  const env = {
    PATH: `${root}:${process.env.PATH}`,
    HOME: home,
    XDG_RUNTIME_DIR: runtime,
    PI_CODING_AGENT_DIR: agentDir,
  };
  function tokens(): string[] {
    return readdirSync(runtimeState).filter((file) => /^scheduler-[0-9a-f]{64}\.token$/.test(file));
  }
  function lease(): { address: string; token: string } {
    const files = tokens();
    assert.equal(files.length, 1);
    const file = files[0]!;
    return {
      address: platform.lockAddress(file.slice(0, -".token".length)),
      token: readFileSync(join(runtimeState, file), "utf8"),
    };
  }
  async function piMux(...args: string[]): Promise<void> {
    const child = Bun.spawn([process.execPath, main, ...args], {
      cwd: root,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: CLI_TIMEOUT_MS,
    });
    const [code, output, diagnostics] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    assert.equal(code, 0, `${args.join(" ")}: ${output}${diagnostics}`);
    assert.equal(diagnostics, "");
  }
  function killFixtureServer(): void {
    Bun.spawnSync([tmux!, "-S", socket, "-N", "kill-server"], { cwd: root, env });
  }
  async function dispose(): Promise<void> {
    try {
      await piMux("stop", "--force");
    } finally {
      killFixtureServer();
      rmSync(root, { recursive: true, force: true });
    }
  }
  return { tokens, lease, piMux, killFixtureServer, dispose };
}
