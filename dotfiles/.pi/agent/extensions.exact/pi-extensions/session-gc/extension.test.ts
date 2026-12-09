import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it, spyOn } from "bun:test";
import type {
  ExecResult,
  ExtensionAPI,
  ExtensionContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import sessionGcExtension, { findWindowsPiMux } from "./extension.ts";

const SESSION_ID = "session-1";

type SessionStartHandler = (event: SessionStartEvent, ctx: ExtensionContext) => void;
type Exec = ExtensionAPI["exec"];
type ScheduledCallback = () => unknown;

interface Rig {
  execCalls: Array<{ command: string; args: string[] }>;
  notifications: Array<{ message: string; type: string | undefined }>;
  scheduledCallbacks: ScheduledCallback[];
  start(reason?: SessionStartEvent["reason"]): void;
  shutdown(): void;
  invalidateContext(): void;
  runScheduled(): Promise<void>;
}

function startupEvent(reason: SessionStartEvent["reason"] = "startup"): SessionStartEvent {
  return { type: "session_start", reason };
}

function execResult(stdout: string, code = 0): ExecResult {
  return { stdout, stderr: "", code, killed: false, truncated: false };
}

function gcJson(movedCount: number, ...errors: string[]): string {
  const moved = Array.from({ length: movedCount }, (_, index) => ({
    from: `/sessions/${index}.jsonl`,
    to: `/sessions/archive/${index}.jsonl`,
  }));
  const failed = errors.map((error, index) => ({ file: `/sessions/failed-${index}.jsonl`, error }));
  return `${JSON.stringify({ moved, failed })}\n`;
}

function captureSetTimeout(callbacks: ScheduledCallback[]): typeof setTimeout {
  function capture(callback: unknown): ReturnType<typeof setTimeout> {
    callbacks.push(callback as ScheduledCallback);
    return {} as ReturnType<typeof setTimeout>;
  }
  return capture as unknown as typeof setTimeout;
}

function register(exec: Exec, hasUI = true, resolveExecutable?: () => string | undefined): Rig {
  let startHandler: SessionStartHandler | undefined;
  let shutdownHandler: (() => void) | undefined;
  let invalidated = false;
  const execCalls: Rig["execCalls"] = [];
  const notifications: Rig["notifications"] = [];
  const scheduledCallbacks: ScheduledCallback[] = [];
  const pi = {
    on(name: string, handler: SessionStartHandler | (() => void)) {
      if (name === "session_start") startHandler = handler;
      if (name === "session_shutdown") shutdownHandler = handler as () => void;
    },
    exec(command: string, args: string[]) {
      execCalls.push({ command, args });
      return exec(command, args);
    },
  };
  const ctx = {
    hasUI,
    get sessionManager() {
      if (invalidated) throw new Error("stale context");
      return { getSessionId: () => SESSION_ID };
    },
    get ui() {
      if (invalidated) throw new Error("stale context");
      return {
        notify(message: string, type?: string) {
          notifications.push({ message, type });
        },
      };
    },
  };
  sessionGcExtension(pi as unknown as ExtensionAPI, resolveExecutable);
  return {
    execCalls,
    notifications,
    scheduledCallbacks,
    start(reason = "startup") {
      const scheduleSpy = spyOn(globalThis, "setTimeout").mockImplementation(
        captureSetTimeout(scheduledCallbacks),
      );
      try {
        assert.ok(startHandler);
        startHandler(startupEvent(reason), ctx as unknown as ExtensionContext);
      } finally {
        scheduleSpy.mockRestore();
      }
    },
    shutdown() {
      assert.ok(shutdownHandler);
      shutdownHandler();
    },
    invalidateContext() {
      invalidated = true;
    },
    async runScheduled() {
      const callback = scheduledCallbacks[0];
      assert.ok(callback, "session-gc schedules one detached callback");
      await callback();
    },
  };
}

describe("session-gc", () => {
  let expectedExecutable = "pi-mux";
  if (process.platform === "win32") {
    const originalPath = process.env.PATH;
    let directory: string;
    beforeAll(() => {
      directory = mkdtempSync(join(tmpdir(), "session-gc-"));
      expectedExecutable = join(directory, "pi-mux.exe");
      writeFileSync(expectedExecutable, "");
      process.env.PATH = `${directory};${originalPath ?? ""}`;
    });
    afterAll(() => {
      if (originalPath === undefined) delete process.env.PATH;
      else process.env.PATH = originalPath;
      rmSync(directory, { recursive: true, force: true });
    });
  }

  it("excludes the startup session even if its context expires before the timer runs", async () => {
    const rig = register(async () => execResult(gcJson(0)));

    rig.start();
    rig.invalidateContext();
    await rig.runScheduled();

    assert.deepEqual(rig.execCalls, [
      { command: expectedExecutable, args: ["gc", "--exclude", SESSION_ID, "--json"] },
    ]);
  });

  it.each(["reload", "new", "resume", "fork"] as const)(
    "does not call pi-mux when the session starts by %s",
    (reason) => {
      const rig = register(async () => execResult(gcJson(1)));

      rig.start(reason);

      assert.equal(rig.scheduledCallbacks.length, 0);
      assert.equal(rig.execCalls.length, 0);
    },
  );

  it("does not call pi-mux when the session has no UI", () => {
    const rig = register(async () => execResult(gcJson(1)), false);

    rig.start();

    assert.equal(rig.scheduledCallbacks.length, 0);
    assert.equal(rig.execCalls.length, 0);
  });

  it("returns from the session_start handler before pi-mux runs", () => {
    const rig = register(async () => execResult(gcJson(1)));

    rig.start();

    assert.equal(rig.scheduledCallbacks.length, 1);
    assert.equal(rig.execCalls.length, 0);
  });

  it.each([0, 2])(
    "does not notify when %i sessions were archived without failure",
    async (count) => {
      const rig = register(async () => execResult(gcJson(count)));

      rig.start();
      await rig.runScheduled();

      assert.deepEqual(rig.notifications, []);
    },
  );

  it.each([
    {
      errors: ["permission denied"],
      message: "session-gc: could not archive 1 old session: permission denied",
    },
    {
      errors: ["permission denied", "read-only file system"],
      message:
        "session-gc: could not archive 2 old sessions: permission denied; read-only file system",
    },
  ])("warns once with the archive errors: $errors", async ({ errors, message }) => {
    const rig = register(async () => execResult(gcJson(1, ...errors)));

    rig.start();
    await rig.runScheduled();

    assert.deepEqual(rig.notifications, [{ message, type: "warning" }]);
  });

  it.each(["shutdown", "invalidateContext"] as const)(
    "finishes without notifying if %s occurs before pi-mux returns",
    async (endSession) => {
      const pending = Promise.withResolvers<ExecResult>();
      const rig = register(() => pending.promise);
      rig.start();
      const finished = rig.runScheduled();
      assert.equal(rig.execCalls.length, 1);

      rig[endSession]();
      pending.resolve(execResult(gcJson(0, "permission denied")));
      await finished;

      assert.deepEqual(rig.notifications, []);
    },
  );

  it("ignores archive failures when pi-mux exits with a non-zero code", async () => {
    const rig = register(async () => execResult(gcJson(0, "permission denied"), 1));

    rig.start();
    await rig.runScheduled();

    assert.deepEqual(rig.notifications, []);
  });

  it.each([
    { stdout: "not json\n", scenario: "stdout is not JSON" },
    { stdout: "{}\n", scenario: "JSON has no failed field" },
    { stdout: '{"failed":1}\n', scenario: "failed is not an array" },
    { stdout: '{"failed":[{}]}\n', scenario: "a failure has no error message" },
  ])("does not notify when $scenario", async ({ stdout }) => {
    const rig = register(async () => execResult(stdout));

    rig.start();
    await rig.runScheduled();

    assert.deepEqual(rig.notifications, []);
  });

  it("resolves pi-mux.exe only from fully qualified Windows PATH entries", () => {
    const installed = "C:\\Program Files\\bin\\pi-mux.exe";
    const checked: string[] = [];
    const executable = findWindowsPiMux(
      '.;;bin;C:bin;\\bin;"C:\\Program Files\\bin";D:\\bin',
      (candidate) => {
        checked.push(candidate);
        return candidate === installed;
      },
    );

    assert.equal(executable, installed);
    assert.deepEqual(checked, [installed]);
  });

  it("runs pi-mux.exe from the next Windows PATH directory after access is denied", async () => {
    const denied = "C:\\Denied\\pi-mux.exe";
    const installed = "D:\\Tools\\pi-mux.exe";
    const checked: string[] = [];
    const rig = register(
      async () => execResult(gcJson(0)),
      true,
      () =>
        findWindowsPiMux("C:\\Denied;D:\\Tools", (candidate) => {
          checked.push(candidate);
          if (candidate === denied)
            throw Object.assign(new Error("access denied"), { code: "EACCES" });
          return candidate === installed;
        }),
    );

    rig.start();
    await rig.runScheduled();

    assert.deepEqual(checked, [denied, installed]);
    assert.deepEqual(rig.execCalls, [
      { command: installed, args: ["gc", "--exclude", SESSION_ID, "--json"] },
    ]);
  });

  it("does not fall back to a bare command when pi-mux.exe is missing", () => {
    assert.equal(
      findWindowsPiMux("C:\\bin", () => false),
      undefined,
    );
  });

  it("does not notify or reject when pi.exec throws", async () => {
    const rig = register(async () => {
      throw new Error("spawn pi-mux ENOENT");
    });

    rig.start();
    await rig.runScheduled();

    assert.deepEqual(rig.notifications, []);
  });
});
