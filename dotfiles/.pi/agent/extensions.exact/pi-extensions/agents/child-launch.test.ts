import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it, spyOn, type Mock } from "bun:test";
import { parseStatLine } from "../resource-logging/linux-process.ts";
import {
  CHILD_LAUNCHED_EVENT,
  isUnderSubagentIpc,
  launchedChild,
  parentIpcChannel,
  parseChildLaunch,
  parseChildLaunchMessage,
  reportChildLaunched,
  type ChildLaunch,
  type ChildLaunchReporter,
  type ParentIpcChannel,
} from "./child-launch.ts";

const PID_ABOVE_PID_MAX = 2 ** 31 - 2;

let errorSpy: Mock<(message?: unknown, ...args: unknown[]) => void>;

beforeEach(() => {
  errorSpy = spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  errorSpy.mockRestore();
});

function ownStartTicks(): string {
  const stat = parseStatLine(readFileSync("/proc/self/stat", "utf8"));
  assert.ok(stat !== null);
  return stat.startTicks.toString();
}

function launchOf(childPid = 200): ChildLaunch {
  return {
    toolName: "subagent",
    invocationId: "call-1",
    launcherPid: 100,
    childPid,
    launchedAt: 1_700_000_000_000,
  };
}

function captureReporter(channel: ParentIpcChannel | undefined = undefined) {
  const emitted: ChildLaunch[] = [];
  const reporter = {
    events: {
      emit(channelName: string, data: unknown) {
        if (channelName === CHILD_LAUNCHED_EVENT) emitted.push(data as ChildLaunch);
      },
    },
    parentIpc: channel,
  } as unknown as ChildLaunchReporter;
  return { reporter, emitted };
}

describe("launchedChild", () => {
  it("describes the launch without a creation time outside Linux", () => {
    const launch = launchedChild("call-1", 4242, "win32");

    assert.deepEqual(launch, {
      toolName: "subagent",
      invocationId: "call-1",
      launcherPid: process.pid,
      childPid: 4242,
      launchedAt: launch?.launchedAt,
    });
  });

  it.skipIf(process.platform !== "linux")(
    "carries the /proc start tick of the child on Linux",
    () => {
      const launch = launchedChild("call-1", process.pid, "linux");

      assert.equal(launch?.creationTime, ownStartTicks());
    },
  );

  it.skipIf(process.platform !== "linux")(
    "returns null on Linux when the start tick of the child cannot be read",
    () => {
      assert.equal(launchedChild("call-1", PID_ABOVE_PID_MAX, "linux"), null);
    },
  );
});

describe("isUnderSubagentIpc", () => {
  const send = (() => true) as NonNullable<NodeJS.Process["send"]>;

  it("requires both an IPC channel to the parent and the subagent launch environment", () => {
    assert.equal(isUnderSubagentIpc({ send, env: { PI_AGENT_MODE: "mode" } }), true);
    assert.equal(isUnderSubagentIpc({ send: undefined, env: { PI_AGENT_MODE: "mode" } }), false);
    assert.equal(isUnderSubagentIpc({ send, env: {} }), false);
    assert.equal(isUnderSubagentIpc({ send: undefined, env: {} }), false);
  });

  it("returns the parent channel only under subagent IPC", () => {
    const withChannel = parentIpcChannel({ send, env: { PI_AGENT_MODE: "mode" } });
    const unrelatedIpc = parentIpcChannel({ send, env: {} });

    assert.equal(typeof withChannel?.send, "function");
    assert.equal(unrelatedIpc, undefined);
  });
});

describe("reportChildLaunched", () => {
  it("emits the launch on the event bus only, without a parent IPC channel", () => {
    const { reporter, emitted } = captureReporter();

    reportChildLaunched(reporter, launchOf());

    assert.deepEqual(emitted, [launchOf()]);
    assert.deepEqual(errorSpy.mock.calls, []);
  });

  it("sends the launch to the parent IPC in addition to the event bus", () => {
    const sent: unknown[] = [];
    const { reporter, emitted } = captureReporter({
      send(message, callback) {
        sent.push(message);
        callback(null);
        return true;
      },
    });

    reportChildLaunched(reporter, launchOf());

    assert.deepEqual(emitted, [launchOf()]);
    assert.deepEqual(sent, [{ type: CHILD_LAUNCHED_EVENT, launch: launchOf() }]);
    assert.deepEqual(errorSpy.mock.calls, []);
  });

  it("keeps going when the parent channel closed or the send throws", () => {
    const closed = captureReporter({
      send(_message, callback) {
        callback(Object.assign(new Error("channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }));
        return false;
      },
    });
    const throwing = captureReporter({
      send() {
        throw new Error("EPIPE");
      },
    });

    reportChildLaunched(closed.reporter, launchOf());
    reportChildLaunched(throwing.reporter, launchOf());

    assert.deepEqual(closed.emitted, [launchOf()]);
    assert.deepEqual(throwing.emitted, [launchOf()]);
    assert.deepEqual(
      errorSpy.mock.calls.map((call) => String(call[0])),
      [
        "[agents] child launch report to the parent failed: channel closed",
        "[agents] child launch report to the parent failed: EPIPE",
      ],
    );
  });
});

describe("parseChildLaunchMessage", () => {
  it("accepts a child-launched message and exposes only the launch", () => {
    const parsed = parseChildLaunchMessage({
      type: CHILD_LAUNCHED_EVENT,
      launch: { ...launchOf(4242), creationTime: "777", args: { command: "secret" } },
    });

    assert.deepEqual(parsed, { ...launchOf(4242), creationTime: "777" });
  });

  it("returns null for a message of another type or without a valid launch", () => {
    const invalid = [
      null,
      "launch",
      { type: "agents:other", launch: launchOf() },
      { type: CHILD_LAUNCHED_EVENT },
      { type: CHILD_LAUNCHED_EVENT, launch: { ...launchOf(), launcherPid: "100" } },
    ];

    for (const message of invalid) {
      assert.equal(parseChildLaunchMessage(message), null, `message: ${JSON.stringify(message)}`);
    }
  });
});

describe("parseChildLaunch", () => {
  it("omits the creation time when it is absent", () => {
    assert.deepEqual(parseChildLaunch(launchOf()), launchOf());
  });

  it("returns null for a payload that is not a subagent launch", () => {
    const invalid = [
      null,
      "launch",
      { ...launchOf(), toolName: "bash" },
      { ...launchOf(), invocationId: 7 },
      { ...launchOf(), launcherPid: 0 },
      { ...launchOf(), childPid: "200" },
      { ...launchOf(), launchedAt: "1700000000000" },
      { ...launchOf(), creationTime: 777 },
    ];

    for (const payload of invalid) {
      assert.equal(parseChildLaunch(payload), null, `payload: ${JSON.stringify(payload)}`);
    }
  });
});
