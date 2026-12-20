import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Displayed } from "./mux-protocol";
import { SessionFixture, waitFor } from "./test-support/session-fixture";

const timeoutMs = 30_000;
function displayed(fixture: SessionFixture, pid?: number): Displayed[] {
  const filter = pid === undefined ? [] : ["--client-pid", String(pid)];
  return JSON.parse(fixture.cli("list", "--displayed", "--json", ...filter));
}

describe("interactive attachment", () => {
  it(
    "keeps typed input and the same client across early attachment and readiness",
    async () => {
      await using fixture = new SessionFixture();
      rmSync(fixture.snapshot);
      const gate = join(fixture.directory, "hold");
      writeFileSync(gate, "");
      const { child, output } = fixture.attach("new");
      await waitFor("the first paint", () =>
        fixture.launches().some(({ id }) => output().includes(id + ":")),
      );
      const [launch] = fixture.launches();
      assert.ok(launch, output());
      assert.ok(launch.tty);
      assert.equal((await fixture.session(launch.id)).metadata, undefined);
      assert.deepEqual(JSON.parse(readFileSync(fixture.snapshot, "utf8")).workspaces, []);
      assert.deepEqual(displayed(fixture), []);
      child.terminal!.write("draft");
      await waitFor("typed input", () => output().includes(launch.id + ":draft"));
      rmSync(gate);
      await waitFor("the registered client", () => displayed(fixture).length === 1);
      const session = await fixture.session(launch.id);
      assert.equal(session.metadata?.startup, "ready");
      assert.equal(session.pid, launch.pid);
      assert.deepEqual(JSON.parse(readFileSync(fixture.snapshot, "utf8")).workspaces, [
        { cwd: fixture.cwd, sessions: [launch.id] },
      ]);
      assert.deepEqual(displayed(fixture, process.pid), [
        {
          clientPid: child.pid,
          id: launch.id,
          cwd: fixture.cwd,
          file: session.metadata!.file,
          target: session.instanceId,
        },
      ]);
      assert.equal(child.exitCode, null);
      child.terminal!.write("-after");
      await waitFor("input continuity", () => output().includes(launch.id + ":draft-after"));
      fixture.cli("close", launch.id);
      assert.equal(await child.exited, 0, output());
      assert.ok(output().includes("\x1b[?1049l"));
    },
    timeoutMs,
  );

  it(
    "reports a failed early startup to its client and leaves the other client attached",
    async () => {
      await using fixture = new SessionFixture();
      const survivor = fixture.attach("new");
      await waitFor("the first attachment", () => displayed(fixture).length === 1);
      const before = displayed(fixture);
      const cwd = join(fixture.directory, "second");
      mkdirSync(cwd);
      writeFileSync(join(fixture.directory, "hold"), "");
      const { child, output } = fixture.attach("new", "--cwd", cwd);
      await waitFor("early attachment", () =>
        fixture
          .launches()
          .some((launch) => launch.cwd === cwd && output().includes(launch.id + ":")),
      );
      writeFileSync(join(fixture.directory, "exit"), "");
      assert.equal(await child.exited, 1, output());
      assert.match(output(), /Pi exited or changed during startup/);
      assert.ok(output().includes("\x1b[?1049l"));
      assert.equal(survivor.child.exitCode, null);
      assert.deepEqual(displayed(fixture), before);
    },
    timeoutMs,
  );

  it(
    "switches only the chosen client, keeps its display across reload and guards a displayed temporary session",
    async () => {
      await using fixture = new SessionFixture();
      const id = "temporary";
      const saved = join(fixture.directory, "saved");
      mkdirSync(saved);
      const file = join(saved, "temporary.jsonl");
      fixture.env.PI_CODING_AGENT_SESSION_DIR = saved;
      writeFileSync(
        file,
        JSON.stringify({
          type: "session",
          id,
          cwd: fixture.cwd,
          version: 1,
          timestamp: new Date().toISOString(),
        }) + "\n",
      );
      const first = fixture.attach("open", "--temporary", id);
      await waitFor("the first attachment", () => displayed(fixture).length === 1);
      const original = displayed(fixture);
      const second = fixture.attach("open", "--temporary", id);
      await waitFor("both attachments", () => displayed(fixture).length === 2);
      const both = displayed(fixture);
      assert.deepEqual(both, [original[0], { ...original[0], clientPid: second.child.pid }]);
      assert.equal(
        fixture.run(["list", "--displayed", "--json", "--client-pid", String(process.pid)]).status,
        1,
      );
      assert.equal(fixture.run(["switch", id]).status, 1);
      assert.equal(fixture.run(["switch", "unknown"]).status, 2);
      assert.equal(fixture.run(["switch", id, "--client-pid", "2147483647"]).status, 3);
      const failed = fixture.run(["new", "--client-pid", "2147483647"]);
      assert.equal(failed.status, 1);
      assert.equal(failed.stdout, "");
      assert.deepEqual(displayed(fixture), both);
      const warm = (await fixture.inventory()).sessions.find((session) => session.warm)!;
      assert.ok(warm);
      assert.equal(
        fixture.cli("new", "--client-pid", String(second.child.pid)),
        "Pi session " + warm.id + "\nAttach with: pi-mux open " + warm.id + "\n",
      );
      assert.deepEqual(displayed(fixture, first.child.pid), original);
      assert.equal(displayed(fixture, second.child.pid)[0]!.id, warm.id);
      assert.equal(fixture.cli("close", "--if-temporary", id), "");
      assert.equal((await fixture.session(id)).temporary, true);
      fixture.cli("switch", id, "--client-pid", String(second.child.pid));
      assert.deepEqual(displayed(fixture), both);
      const prior = await fixture.session(id);
      fixture.cli("reload", id);
      assert.notEqual((await fixture.session(id)).token, prior.token);
      assert.equal((await fixture.session(id)).temporary, true);
      assert.deepEqual(displayed(fixture), both);
      fixture.cli("switch", warm.id, "--client-pid", String(second.child.pid));
      fixture.cli("switch", warm.id, "--client-pid", String(first.child.pid));
      fixture.cli("close", "--if-temporary", id);
      assert.deepEqual(
        (await fixture.inventory()).sessions.map((s) => s.id),
        [warm.id],
      );
      assert.equal(displayed(fixture).length, 2);
      fixture.cli("close", warm.id);
      assert.deepEqual(await Promise.all([first.child.exited, second.child.exited]), [0, 0]);
    },
    timeoutMs,
  );
});
