import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { withLock } from "./locks";
import type { ScheduledAgentRun } from "./scheduled-agents";
import { runScheduledAgent } from "./scheduled-agent-run";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { SessionFixture, waitFor } from "./test-support/session-fixture";
const holdCheckMs = 1_500;
const abortGraceMs = 2_000;
const testTimeoutMs = 30_000;
const prompt = "- 'quote' \"double\" $(pwd) `id` ;\nsecond line\n";
const launchFailureMessage = "Cannot start the scheduled agent session";
describe("scheduled agent run", () => {
  it(
    "passes the prompt as data and holds the frame until the initial request settles",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        fixture.env.FIXTURE_PENDING = "1";
        fixture.cli("restore");
        const controller = new AbortController();
        const run = runScheduledAgent(fixture.config, fixture.job(), controller.signal);
        const target = await fixture.waitForReady();

        assert.deepEqual(fixture.launches()[0]!.args.slice(-2), ["--", prompt]);
        const stateBeforeSettle = await Promise.race([
          run.then(() => "released"),
          Bun.sleep(holdCheckMs).then(() => "held"),
        ]);
        assert.equal(stateBeforeSettle, "held");

        fixture.settle(target, false);
        await run;
        assert.ok(
          (await fixture.inventory()).sessions.length === 1,
          "the launched session must survive the release",
        );
      } finally {
        await fixture.cleanup();
      }
    },
    testTimeoutMs,
  );

  it(
    "releases the frame when the startup input is drained without a settled run",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        fixture.env.FIXTURE_PENDING = "1";
        fixture.cli("restore");
        const run = runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal);
        const target = await fixture.waitForReady();
        fixture.cli(
          "state",
          target.id,
          "--startup-input-drained",
          "--source",
          JSON.stringify(await fixture.source(target.id)),
        );
        await run;
        assert.ok((await fixture.inventory()).sessions.length === 1);
      } finally {
        await fixture.cleanup();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports an interrupted initial request without the prompt",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        fixture.env.FIXTURE_PENDING = "1";
        fixture.cli("restore");
        const run = runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal);
        const target = await fixture.waitForReady();
        fixture.settle(target, true);
        await assert.rejects(run, (error: Error) => {
          assert.equal(error.message, "The scheduled agent initial request was interrupted");
          return true;
        });
      } finally {
        await fixture.cleanup();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports a session that ends before the initial request settles",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        fixture.env.FIXTURE_PENDING = "1";
        fixture.cli("restore");
        const run = runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal);
        const target = await fixture.waitForReady();
        fixture.cli("close", "--force", target.id);
        await assert.rejects(run, (error: Error) => {
          assert.equal(
            error.message,
            "The scheduled agent session ended before the initial request settled",
          );
          return true;
        });
      } finally {
        await fixture.cleanup();
      }
    },
    testTimeoutMs,
  );

  it(
    "returns promptly on abort and leaves the launched session running",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        fixture.env.FIXTURE_PENDING = "1";
        fixture.cli("restore");
        const controller = new AbortController();
        const run = runScheduledAgent(fixture.config, fixture.job(), controller.signal);
        await fixture.waitForReady();

        const abortedAt = performance.now();
        controller.abort();
        await run;
        const returnedWithinMs = performance.now() - abortedAt;
        assert.ok(returnedWithinMs < abortGraceMs, `returned after ${returnedWithinMs}ms`);
        assert.ok((await fixture.inventory()).sessions.length === 1);
      } finally {
        await fixture.cleanup();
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
        assert.deepEqual(fixture.launches(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.cleanup();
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
        assert.deepEqual(fixture.launches(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.cleanup();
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
        await waitFor("the held lifecycle lock", () => typeof releaseLock === "function");
        const run = runScheduledAgent(
          fixture.config,
          fixture.job(),
          new AbortController().signal,
          () => isLaunchPermitted,
        );

        isLaunchPermitted = false;
        releaseLock();
        await held;
        await run;
        assert.deepEqual(fixture.launches(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.cleanup();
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
        await waitFor("the held lifecycle lock", () => typeof releaseLock === "function");
        const run = runScheduledAgent(fixture.config, fixture.job(), controller.signal);

        controller.abort();
        releaseLock();
        await held;
        await run;
        assert.deepEqual(fixture.launches(), []);
        assert.equal(existsSync(fixture.socket), false);
      } finally {
        await fixture.cleanup();
      }
    },
    testTimeoutMs,
  );

  it(
    "reports a launch failure with a fixed message that excludes the prompt",
    async () => {
      const fixture = new ScheduledRunFixture();
      try {
        fixture.env.FIXTURE_PENDING = "1";
        fixture.cli("restore");
        writeFileSync(join(fixture.directory, "exit"), "");
        await assert.rejects(
          runScheduledAgent(fixture.config, fixture.job(), new AbortController().signal),
          (error: Error) => {
            assert.equal(error.message, launchFailureMessage);
            return true;
          },
        );
      } finally {
        await fixture.cleanup();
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
        await fixture.cleanup();
      }
    },
    testTimeoutMs,
  );
});
class ScheduledRunFixture extends SessionFixture {
  job(): ScheduledAgentRun {
    return { id: "fixture-agent", cwd: this.cwd, prompt, scheduledAtMs: Date.now() };
  }

  async waitForReady() {
    await waitFor(
      "the scheduled session to start",
      async () => (await this.inventory()).sessions[0]?.metadata?.startup === "ready",
    );
    const [target] = await withLock(this.config, async () => (await this.inventory()).sessions);
    assert.ok(target?.metadata);
    return { id: target.id, file: target.metadata.file };
  }

  settle({ id, file }: { id: string; file: string }, aborted: boolean) {
    const entries = [
      { type: "session", id, cwd: this.cwd, timestamp: new Date().toISOString() },
      {
        type: "custom",
        customType: "pi-mux-last-run",
        data: { sessionId: id, atMs: Date.now(), aborted },
      },
    ];
    appendFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  }
}
