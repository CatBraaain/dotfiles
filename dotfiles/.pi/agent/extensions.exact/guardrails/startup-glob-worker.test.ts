import { describe, it, mock, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as threads from "node:worker_threads";
import {
  expandPathSection,
  parseGuardrailConfig,
  resolvePathActionMatch,
  warmGlobCache,
  warmGlobCacheInWorker,
} from "./config.ts";

const workerFactory = threads as unknown as {
  Worker(...args: ConstructorParameters<typeof threads.Worker>): threads.Worker;
};

function withDirectory(test: (cwd: string) => Promise<void>) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "guardrails-glob-worker-"));
    try {
      await test(cwd);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

describe("Guardrails startup glob worker", () => {
  it(
    "does not launch a worker for rules without resolved globs",
    withDirectory(async (cwd) => {
      const config = parseGuardrailConfig(
        JSON.stringify({ read: [{ allow: "*" }], write: [{ allow: "cache/{a,b}" }] }),
      );
      const launch = spyOn(workerFactory, "Worker").mockImplementation(() =>
        assert.fail("a settings plan without globs does not need a worker"),
      );
      try {
        assert.deepEqual(await warmGlobCacheInWorker(config, cwd, cwd), new Map());
        assert.equal(launch.mock.calls.length, 0);
      } finally {
        launch.mockRestore();
      }
    }),
  );

  it.skipIf(process.platform === "win32")(
    "preserves WSL path matches, cache order, and the matching rule",
    withDirectory(async (cwd) => {
      const nested = join(cwd, "nested");
      mkdirSync(nested);
      const allowed = join(nested, "allowed.log");
      const denied = join(nested, "denied.log");
      const credential = join(nested, ".private");
      for (const path of [allowed, denied, credential]) writeFileSync(path, "");
      const root = "${WINDOWS:TEST_ROOT}";
      const config = parseGuardrailConfig(
        JSON.stringify({
          write: [{ allow: root + "/**/*.log" }, { deny: root + "/**/denied.log" }],
          credentials: [root + "/**/.private", root + "/**/*.log"],
        }),
        {
          platform: "wsl",
          windowsCache: () => new Map([["TEST_ROOT", { status: "resolved", path: cwd }]]),
        },
      );

      const cache = await warmGlobCacheInWorker(config, cwd, cwd);
      const synchronous = warmGlobCache(config, cwd, cwd);
      assert.deepEqual([...cache.entries()], [...synchronous.entries()]);
      assert.equal(cache.size, 3);
      const write = expandPathSection(config.write, cwd, false, cwd, cache);
      assert.deepEqual(resolvePathActionMatch(write, allowed), {
        action: "allow",
        matched: allowed,
      });
      assert.deepEqual(resolvePathActionMatch(write, denied), { action: "deny", matched: denied });
      assert.deepEqual([...cache.values()][2]?.paths, [credential]);

      const later = join(nested, "later.log");
      writeFileSync(later, "");
      const afterStartup = expandPathSection(config.write, cwd, false, cwd, cache);
      assert.deepEqual(resolvePathActionMatch(afterStartup, later), { action: "deny" });
    }),
  );

  it.skipIf(process.platform !== "win32")(
    "preserves Windows uncertainty and its case-insensitive matcher",
    withDirectory(async (cwd) => {
      const real = join(cwd, "real");
      const junction = join(cwd, "junction");
      mkdirSync(real);
      symlinkSync(real, junction, "junction");
      const candidate = join(junction, "secret.LOG");
      const config = parseGuardrailConfig(
        JSON.stringify({
          write: [{ allow: cwd }, { deny: join(junction, "**", "*.log") }],
        }),
      );
      const cache = await warmGlobCacheInWorker(config, cwd, cwd);
      const synchronous = warmGlobCache(config, cwd, cwd);
      assert.deepEqual([...cache.entries()], [...synchronous.entries()]);
      const write = expandPathSection(config.write, cwd, false, cwd, cache);
      const branch = write[1]?.uncertainSubtrees?.[0];
      assert.ok(branch);
      assert.equal(branch.maxDepth, Infinity);
      assert.ok(branch.asciiCaseMatcher instanceof RegExp);
      assert.ok(branch.asciiCaseMatcher.test("secret.LOG"));
      assert.deepEqual(resolvePathActionMatch(write, candidate), {
        action: "deny",
        matched: branch.directory,
      });
    }),
  );

  it(
    "rejects with the same underlying glob error as the synchronous scan",
    withDirectory(async (cwd) => {
      const config = parseGuardrailConfig(JSON.stringify({ read: [{ deny: "[z-a].log" }] }));
      let scanError: string | undefined;
      assert.throws(
        () => warmGlobCache(config, cwd, cwd),
        (error: Error) => {
          scanError = error.message;
          return true;
        },
      );
      await assert.rejects(warmGlobCacheInWorker(config, cwd, cwd), (error: Error) => {
        assert.match(error.message, /startup glob worker failed/);
        assert.ok(error.cause instanceof Error);
        assert.equal(error.cause.message, scanError);
        return true;
      });
    }),
  );

  it(
    "does not fall back to a synchronous scan when worker construction fails",
    withDirectory(async (cwd) => {
      const failure = new Error("Worker could not start");
      const launch = spyOn(workerFactory, "Worker").mockImplementation(() => {
        throw failure;
      });
      try {
        const config = parseGuardrailConfig(JSON.stringify({ read: [{ deny: "*.log" }] }));
        await assert.rejects(warmGlobCacheInWorker(config, cwd, cwd), (error) => error === failure);
      } finally {
        launch.mockRestore();
      }
    }),
  );

  const failureCases = [
    {
      name: "malformed response",
      operation: (worker: EventEmitter, key: string) => {
        worker.emit("message", new Map([[key, { paths: ["relative"] }]]));
      },
      error: /invalid result/,
      terminates: true,
    },
    {
      name: "exit without response",
      operation: (worker: EventEmitter) => {
        worker.emit("exit", 0);
      },
      error: /exited without a result/,
      terminates: false,
    },
    {
      name: "nonzero exit after a valid response",
      operation: (worker: EventEmitter, key: string) => {
        worker.emit("message", new Map([[key, { paths: [] }]]));
        worker.emit("exit", 2);
      },
      error: /exited with code 2/,
      terminates: false,
    },
  ];

  it.each(failureCases)("rejects $name", ({ operation, error, terminates }) =>
    withDirectory(async (cwd) => {
      const config = parseGuardrailConfig(JSON.stringify({ read: [{ deny: "*.log" }] }));
      const [key] = warmGlobCache(config, cwd, cwd).keys();
      assert.ok(key);
      const terminate = mock(async () => 0);
      const worker = Object.assign(new EventEmitter(), { terminate });
      const launch = spyOn(workerFactory, "Worker").mockImplementation(() => {
        queueMicrotask(() => operation(worker, key));
        return worker as unknown as threads.Worker;
      });
      try {
        await assert.rejects(warmGlobCacheInWorker(config, cwd, cwd), error);
        assert.equal(terminate.mock.calls.length, Number(terminates));
      } finally {
        launch.mockRestore();
      }
    })(),
  );
});
