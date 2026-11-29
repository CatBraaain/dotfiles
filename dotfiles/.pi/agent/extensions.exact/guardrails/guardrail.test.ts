import { describe, it, spyOn } from "bun:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fsSync from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import * as threads from "node:worker_threads";
import { parseGuardrailConfig, warmGlobCache } from "./config.ts";
import { Guardrail } from "./guardrail.ts";

const workerFactory = threads as unknown as {
  Worker(...args: ConstructorParameters<typeof threads.Worker>): threads.Worker;
};

function withConfig(test: (cwd: string, configPath: string) => Promise<void>) {
  return async () => {
    const cwd = mkdtempSync(join(tmpdir(), "guardrails-prepare-"));
    try {
      await test(cwd, join(cwd, "guardrails.yaml"));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

describe("Guardrail startup preparation", () => {
  it(
    "returns the same policy snapshot, and creates allowed directories before returning",
    withConfig(async (cwd, configPath) => {
      mkdirSync(join(cwd, "nested"));
      writeFileSync(join(cwd, "nested", "allowed.log"), "");
      writeFileSync(join(cwd, "nested", "private.log"), "");
      writeFileSync(
        configPath,
        JSON.stringify({
          write: [
            { allow: ["**/*.log", "cache/new", "cache/excluded"] },
            { ask: "${GIT_MAIN_WORKTREE_PATH}/cache/review" },
            { deny: "cache/excluded" },
          ],
          credentials: ["**/private.log"],
          commands: [{ "[": [{ allow: [] }] }],
        }),
      );

      const prepared = await Guardrail.prepare(cwd, configPath);
      assert.equal(existsSync(join(cwd, "cache", "new")), true);
      assert.equal(existsSync(join(cwd, "cache", "excluded")), false);
      assert.deepEqual(prepared.startupWritePaths, {
        allow: [join(cwd, "nested", "allowed.log"), join(cwd, "cache", "new")],
        ask: [join(cwd, "cache", "review")],
        deny: [join(cwd, "cache", "excluded")],
      });
      const synchronous = new Guardrail(cwd, configPath);
      assert.deepEqual(prepared.startupWritePaths, synchronous.startupWritePaths);
      assert.equal(prepared.invalidCommandPatterns.length, 1);
      assert.deepEqual(prepared.invalidCommandPatterns, synchronous.invalidCommandPatterns);
    }),
  );

  it(
    "preserves the config error when preparation rejects",
    withConfig(async (cwd, configPath) => {
      writeFileSync(configPath, "write: invalid\n");
      let synchronousMessage: string | undefined;
      assert.throws(
        () => new Guardrail(cwd, configPath),
        (error: Error) => {
          synchronousMessage = error.message;
          return true;
        },
      );
      await assert.rejects(Guardrail.prepare(cwd, configPath), (error: Error) => {
        assert.equal(error.message, synchronousMessage);
        assert.ok(error.message.startsWith(`guardrails.yaml (${configPath}): `));
        assert.match(error.message, /schema violation/);
        return true;
      });
    }),
  );

  it(
    "reports the config path and original glob expansion failure",
    withConfig(async (cwd, configPath) => {
      const target = join(cwd, "new");
      writeFileSync(
        configPath,
        JSON.stringify({ read: [{ deny: "[z-a].log" }], write: [{ allow: target }] }),
      );
      await assert.rejects(Guardrail.prepare(cwd, configPath), (error: Error) => {
        assert.ok(error.message.startsWith(`guardrails.yaml (${configPath}): `));
        assert.match(error.message, /Invalid regular expression/);
        assert.ok(error.cause instanceof Error);
        assert.ok(error.cause.cause instanceof Error);
        assert.match(error.cause.cause.message, /Invalid regular expression/);
        return true;
      });
      assert.equal(existsSync(target), false);
    }),
  );

  it(
    "reports the config path when a startup worker fails to initialize",
    withConfig(async (cwd, configPath) => {
      writeFileSync(configPath, JSON.stringify({ read: [{ deny: "*.log" }] }));
      const reason = new Error("Worker unavailable");
      const launch = spyOn(workerFactory, "Worker").mockImplementation(() => {
        throw reason;
      });
      try {
        await assert.rejects(Guardrail.prepare(cwd, configPath), (error: Error) => {
          assert.equal(error.message, `guardrails.yaml (${configPath}): ${reason.message}`);
          assert.equal(error.cause, reason);
          return true;
        });
      } finally {
        launch.mockRestore();
      }
    }),
  );

  it(
    "lets the event loop run while a startup worker is pending",
    withConfig(async (cwd, configPath) => {
      const nested = join(cwd, "nested");
      mkdirSync(nested);
      const allowed = join(nested, "allowed.log");
      writeFileSync(allowed, "");
      const source = JSON.stringify({ write: [{ allow: "**/*.log" }] });
      writeFileSync(configPath, source);
      const snapshot = warmGlobCache(parseGuardrailConfig(source), cwd, cwd);
      const workerStarted = Promise.withResolvers<void>();
      const worker = Object.assign(new EventEmitter(), { terminate: async () => 0 });
      const launch = spyOn(workerFactory, "Worker").mockImplementation(() => {
        workerStarted.resolve();
        return worker as unknown as threads.Worker;
      });
      let ready = false;
      const preparing = Guardrail.prepare(cwd, configPath).then((guardrail) => {
        ready = true;
        return guardrail;
      });
      try {
        await Promise.race([workerStarted.promise, preparing]);
        await setImmediate();
        assert.equal(launch.mock.calls.length, 1);
        assert.equal(ready, false);
        worker.emit("message", snapshot);
        worker.emit("exit", 0);
        assert.deepEqual((await preparing).startupWritePaths.allow, [allowed]);
      } finally {
        launch.mockRestore();
      }
    }),
  );

  it(
    "terminates a startup worker on cancellation without creating allowed directories",
    withConfig(async (cwd, configPath) => {
      const target = join(cwd, "new");
      writeFileSync(
        configPath,
        JSON.stringify({ read: [{ deny: "**/*.log" }], write: [{ allow: target }] }),
      );
      const controller = new AbortController();
      const reason = new Error("Startup generation ended");
      const workerExited = Promise.withResolvers<number>();
      const Worker = threads.Worker;
      const launch = spyOn(workerFactory, "Worker").mockImplementation((...args) => {
        const worker = new Worker(...args);
        worker.once("exit", workerExited.resolve);
        queueMicrotask(() => controller.abort(reason));
        return worker;
      });
      const create = spyOn(fs, "mkdir");
      try {
        await assert.rejects(
          Guardrail.prepare(cwd, configPath, { signal: controller.signal }),
          (error) => error === reason,
        );
        assert.equal(launch.mock.calls.length, 1);
        await workerExited.promise;
        assert.equal(
          create.mock.calls.some(([path]) => path === target),
          false,
        );
        assert.equal(existsSync(target), false);
      } finally {
        create.mockRestore();
        launch.mockRestore();
      }
    }),
  );

  it(
    "does not start mkdir when cancellation occurs during the existence check",
    withConfig(async (cwd, configPath) => {
      const target = join(cwd, "new");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: target }] }));
      const controller = new AbortController();
      const reason = new Error("Startup generation ended");
      const access = fs.access;
      const check = spyOn(fs, "access").mockImplementation(async (path, mode) => {
        try {
          await access(path, mode);
        } finally {
          if (path === target) controller.abort(reason);
        }
      });
      const create = spyOn(fs, "mkdir");
      try {
        await assert.rejects(
          Guardrail.prepare(cwd, configPath, { signal: controller.signal }),
          (error) => error === reason,
        );
        assert.equal(
          create.mock.calls.some(([path]) => path === target),
          false,
        );
        assert.equal(existsSync(target), false);
      } finally {
        create.mockRestore();
        check.mockRestore();
      }
    }),
  );

  it(
    "does not start another mkdir after a previously submitted mkdir returns",
    withConfig(async (cwd, configPath) => {
      const first = join(cwd, "first");
      const second = join(cwd, "second");
      writeFileSync(configPath, JSON.stringify({ write: [{ allow: [first, second] }] }));
      const controller = new AbortController();
      const reason = new Error("Startup generation ended");
      const mkdir = fs.mkdir;
      const create = spyOn(fs, "mkdir").mockImplementation((async (
        ...args: Parameters<typeof mkdir>
      ) => {
        const creating = mkdir(...args);
        if (args[0] === first) controller.abort(reason);
        return await creating;
      }) as typeof mkdir);
      try {
        await assert.rejects(
          Guardrail.prepare(cwd, configPath, { signal: controller.signal }),
          (error) => error === reason,
        );
        assert.equal(existsSync(first), true);
        assert.deepEqual(
          create.mock.calls.map(([path]) => path),
          [first],
        );
        assert.equal(existsSync(second), false);
      } finally {
        create.mockRestore();
      }
    }),
  );

  it.skipIf(process.platform === "win32")(
    "rescans later globs after a shared scan failed to read a branch",
    withConfig(async (cwd) => {
      const nested = join(cwd, "nested");
      mkdirSync(nested);
      writeFileSync(join(nested, ".hidden"), "");
      const credential = join(nested, ".private");
      writeFileSync(credential, "");
      const config = parseGuardrailConfig(
        JSON.stringify({ read: [{ deny: "**/.hidden" }], credentials: ["**/.private"] }),
      );
      const readdir = fsSync.readdirSync;
      let nestedReads = 0;
      const list = spyOn(fsSync, "readdirSync").mockImplementation(((...args) => {
        if (args[0] === nested && ++nestedReads === 1)
          throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
        return Reflect.apply(readdir, fsSync, args);
      }) as typeof readdir);
      try {
        const cache = warmGlobCache(config, cwd, cwd);
        assert.deepEqual(
          [...cache.values()].map(({ paths }) => paths),
          [[], [credential]],
        );
        assert.equal(nestedReads, 2);
      } finally {
        list.mockRestore();
      }
    }),
  );
});
