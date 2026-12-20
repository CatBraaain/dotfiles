import { test } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tryAcquireLock } from "./locks";
import { platform } from "./platform";
import { SessionFixture, finish } from "./test-support/session-fixture";
test("normal startup ensures one scheduler and stop revokes it until the next startup", async () => {
  const fixture = new SchedulerFixture();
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
    await fixture.cleanup();
  }
}, 30_000);

test("stop also ends a scheduler when the dedicated server is already absent", async () => {
  const fixture = new SchedulerFixture();
  try {
    await fixture.piMux("restore");
    const { address } = fixture.lease();
    await fixture.shutdown();

    await fixture.piMux("stop");

    assert.deepEqual(fixture.tokens(), []);
    await assertWorkerStopped(address);
  } finally {
    await fixture.cleanup();
  }
});

async function assertWorkerStopped(address: string): Promise<void> {
  const release = await tryAcquireLock(address);
  assert.ok(release, "scheduler still owns the worker lock");
  await release();
}
class SchedulerFixture extends SessionFixture {
  readonly runtimeState = dirname(this.socket);
  async piMux(...args: string[]) {
    const { status, stdout, stderr } = await finish(this.start(...args));
    assert.equal(status, 0, args.join(" ") + ": " + stdout + stderr);
    assert.equal(stderr, "");
  }
  tokens(): string[] {
    if (!existsSync(this.runtimeState)) return [];
    return readdirSync(this.runtimeState).filter((file) =>
      /^scheduler-[0-9a-f]{64}\.token$/.test(file),
    );
  }
  lease(): { address: string; token: string } {
    const files = this.tokens();
    assert.equal(files.length, 1);
    const file = files[0]!;
    return {
      address: platform.lockAddress(file.slice(0, -".token".length)),
      token: readFileSync(join(this.runtimeState, file), "utf8"),
    };
  }
}
