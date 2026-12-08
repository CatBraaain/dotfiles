import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type { ChildLaunch } from "../agents/child-launch.ts";
import {
  buildRecords,
  emptyAssignments,
  parseWorkerSample,
  type InvocationAssignments,
  type ProcessRow,
  type WorkerSample,
} from "./samples.ts";

const SESSION = { sessionId: "s1", phase: "running" } as const;
const ROOT_PID = 10;
const CHILD_PID = 20;
const GRANDCHILD_PID = 30;
const BASH_PID = 40;

function row(
  pid: number,
  parentPid: number | null,
  creationTime: string,
  extra: Partial<ProcessRow> = {},
): ProcessRow {
  return {
    pid,
    parentPid,
    image: "node.exe",
    startedAt: `2026-01-01T00:00:0${creationTime}.000Z`,
    creationTime,
    cpuMs: 100 * Number(creationTime),
    workingSetBytes: 1000,
    readBytes: 10,
    writeBytes: 20,
    ...extra,
  };
}

function sample(...processes: ProcessRow[]): WorkerSample {
  return { at: "2026-01-01T00:00:10.000Z", processes };
}

function launch(
  childPid: number,
  invocationId: string,
  launcherPid = ROOT_PID,
  launchedAtMs = Date.parse("2026-01-01T00:00:05.000Z"),
): ChildLaunch {
  return { toolName: "subagent", invocationId, launcherPid, childPid, launchedAt: launchedAtMs };
}

function withLaunches(...launches: ChildLaunch[]): InvocationAssignments {
  return { launches, invocations: new Map() };
}

describe("buildRecords", () => {
  it("records every process of the sample with the observed session and phase", () => {
    const { records } = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2")),
      SESSION,
      emptyAssignments(),
    );

    assert.deepEqual(
      records.map((record) => [record.pid, record.sessionId, record.phase, record.at]),
      [
        [ROOT_PID, "s1", "running", "2026-01-01T00:00:10.000Z"],
        [CHILD_PID, "s1", "running", "2026-01-01T00:00:10.000Z"],
      ],
    );
  });

  it("tags the launched child and its descendants with the invocation", () => {
    const rows = [
      row(ROOT_PID, 5, "1"),
      row(CHILD_PID, ROOT_PID, "2"),
      row(BASH_PID, CHILD_PID, "3"),
    ];

    const first = buildRecords(sample(...rows), SESSION, withLaunches(launch(CHILD_PID, "call-1")));

    assert.deepEqual(
      first.records.map((record) => [record.pid, record.tool, record.invocationId]),
      [
        [ROOT_PID, null, null],
        [CHILD_PID, "subagent", "call-1"],
        [BASH_PID, "subagent", "call-1"],
      ],
    );
  });

  it("keeps the matched invocation for the same entity in later samples", () => {
    const rows = [row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2")];
    const first = buildRecords(sample(...rows), SESSION, withLaunches(launch(CHILD_PID, "call-1")));

    const second = buildRecords(sample(...rows), SESSION, first.assignments);

    assert.equal(second.records[1]!.invocationId, "call-1");
    assert.deepEqual(second.assignments.launches, []);
  });

  it("does not inherit the invocation when the PID is reused by a new entity", () => {
    const first = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2")),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1")),
    );

    const reused = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "9")),
      SESSION,
      first.assignments,
    );

    assert.equal(reused.records[1]!.invocationId, null);
    assert.equal(reused.assignments.invocations.size, 0);
  });

  it("keeps the matched invocation when a later sample cannot read the creation time of the same PID", () => {
    const matched = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2"), row(BASH_PID, CHILD_PID, "3")),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1")),
    );

    const unreadable = buildRecords(
      sample(
        row(ROOT_PID, 5, "1"),
        row(CHILD_PID, ROOT_PID, "2", { creationTime: null, startedAt: null, cpuMs: null }),
        row(BASH_PID, CHILD_PID, "3"),
      ),
      SESSION,
      matched.assignments,
    );
    const recovered = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2"), row(BASH_PID, CHILD_PID, "3")),
      SESSION,
      unreadable.assignments,
    );

    assert.deepEqual(
      unreadable.records.map((record) => record.invocationId),
      [null, null, null],
    );
    assert.equal(unreadable.assignments.invocations.size, 1);
    assert.deepEqual(
      recovered.records.map((record) => record.invocationId),
      [null, "call-1", "call-1"],
    );
  });

  it("matches a launch with a start tick only to the entity that carries the same tick", () => {
    const rows = [
      row(ROOT_PID, 5, "1"),
      row(CHILD_PID, ROOT_PID, "2"),
      row(BASH_PID, CHILD_PID, "3"),
    ];
    const confirmed: ChildLaunch = {
      ...launch(CHILD_PID, "call-1"),
      creationTime: "2",
    };
    const reused: ChildLaunch = {
      ...launch(CHILD_PID, "call-2"),
      creationTime: "1",
    };

    const matched = buildRecords(sample(...rows), SESSION, withLaunches(confirmed));
    const rejected = buildRecords(sample(...rows), SESSION, withLaunches(reused));

    assert.deepEqual(
      matched.records.map((record) => record.invocationId),
      [null, "call-1", "call-1"],
    );
    assert.deepEqual(
      rejected.records.map((record) => record.invocationId),
      [null, null, null],
    );
    assert.deepEqual(rejected.assignments, emptyAssignments());
  });

  it("keeps a launch with a start tick pending until the tick of the PID becomes readable", () => {
    const unreadableRow = row(CHILD_PID, ROOT_PID, "2", {
      creationTime: null,
      startedAt: null,
      cpuMs: null,
    });
    const confirmed: ChildLaunch = {
      ...launch(CHILD_PID, "call-1"),
      creationTime: "2",
    };

    const pending = buildRecords(
      sample(row(ROOT_PID, 5, "1"), unreadableRow),
      SESSION,
      withLaunches(confirmed),
    );
    const matched = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2")),
      SESSION,
      pending.assignments,
    );

    assert.deepEqual(pending.assignments.launches, [confirmed]);
    assert.equal(pending.assignments.invocations.size, 0);
    assert.equal(matched.records[1]!.invocationId, "call-1");
  });

  it("leaves the entity unassigned when two calls claim the same launched process", () => {
    const rows = [
      row(ROOT_PID, 5, "1"),
      row(CHILD_PID, ROOT_PID, "2"),
      row(BASH_PID, CHILD_PID, "3"),
    ];
    const first = buildRecords(
      sample(...rows),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1"), launch(CHILD_PID, "call-2")),
    );
    const later = buildRecords(sample(...rows), SESSION, withLaunches(launch(CHILD_PID, "call-1")));
    const contested = buildRecords(sample(...rows), SESSION, {
      launches: [launch(CHILD_PID, "call-2")],
      invocations: later.assignments.invocations,
    });

    assert.deepEqual(
      first.records.map((record) => record.invocationId),
      [null, null, null],
    );
    assert.equal(first.assignments.invocations.size, 0);
    assert.deepEqual(
      contested.records.map((record) => record.invocationId),
      [null, null, null],
    );
    assert.equal(contested.assignments.invocations.size, 0);
    assert.deepEqual(contested.assignments.launches, []);
  });

  it("assigns the nearest invocation to a nested launch", () => {
    const rows = [
      row(ROOT_PID, 5, "1"),
      row(CHILD_PID, ROOT_PID, "2"),
      row(GRANDCHILD_PID, CHILD_PID, "3"),
      row(BASH_PID, GRANDCHILD_PID, "4"),
    ];

    const { records } = buildRecords(
      sample(...rows),
      SESSION,
      withLaunches(launch(CHILD_PID, "outer"), launch(GRANDCHILD_PID, "inner", CHILD_PID)),
    );

    assert.deepEqual(
      records.map((record) => [record.pid, record.invocationId]),
      [
        [ROOT_PID, null],
        [CHILD_PID, "outer"],
        [GRANDCHILD_PID, "inner"],
        [BASH_PID, "inner"],
      ],
    );
  });

  it("records a process as tool unknown when the launcher is not part of the session", () => {
    const rows = [row(ROOT_PID, 5, "1"), row(CHILD_PID, 999, "2")];

    const { records, assignments } = buildRecords(
      sample(...rows),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1", 999)),
    );

    assert.equal(records[1]!.invocationId, null);
    assert.deepEqual(assignments.launches, []);
  });

  it("discards the launch when the observed process has a different parent, whatever its start time", () => {
    const rows = [
      row(ROOT_PID, 5, "1"),
      row(CHILD_PID, BASH_PID, "5"),
      row(BASH_PID, ROOT_PID, "1"),
    ];

    const { records, assignments } = buildRecords(
      sample(...rows),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1")),
    );

    assert.equal(records[1]!.invocationId, null);
    assert.deepEqual(assignments.launches, []);
  });

  it("keeps a launch pending until the child appears in a sample", () => {
    const first = buildRecords(
      sample(row(ROOT_PID, 5, "1")),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1")),
    );
    assert.deepEqual(
      first.assignments.launches.map((pending) => pending.invocationId),
      ["call-1"],
    );

    const second = buildRecords(
      sample(row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "2")),
      SESSION,
      first.assignments,
    );

    assert.equal(second.records[1]!.invocationId, "call-1");
  });

  it("rejects a process that was created after the launch notification", () => {
    const launchedAt = Date.parse("2026-01-01T00:00:03.000Z");
    const rows = [row(ROOT_PID, 5, "1"), row(CHILD_PID, ROOT_PID, "5")];

    const { records, assignments } = buildRecords(
      sample(...rows),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1", ROOT_PID, launchedAt)),
    );

    assert.equal(records[1]!.invocationId, null);
    assert.deepEqual(assignments.launches, []);
  });

  it("keeps null for every value the worker could not read", () => {
    const unreadable: ProcessRow = {
      pid: CHILD_PID,
      parentPid: ROOT_PID,
      image: "node.exe",
      startedAt: null,
      creationTime: null,
      cpuMs: null,
      workingSetBytes: null,
      readBytes: null,
      writeBytes: null,
    };

    const { records } = buildRecords(
      sample(row(ROOT_PID, 5, "1"), unreadable),
      SESSION,
      withLaunches(launch(CHILD_PID, "call-1")),
    );

    assert.deepEqual(records[1], {
      at: "2026-01-01T00:00:10.000Z",
      sessionId: "s1",
      phase: "running",
      pid: CHILD_PID,
      startedAt: null,
      image: "node.exe",
      parentPid: ROOT_PID,
      cpuMs: null,
      workingSetBytes: null,
      readBytes: null,
      writeBytes: null,
      tool: null,
      invocationId: null,
    });
    assert.equal(records[1]!.invocationId, null);
  });
});

describe("parseWorkerSample", () => {
  it("accepts a worker line with nullable metrics", () => {
    const parsed = parseWorkerSample(
      JSON.stringify({
        at: "2026-01-01T00:00:00.000Z",
        processes: [
          {
            pid: 1,
            parentPid: 2,
            image: "pi.exe",
            startedAt: null,
            creationTime: null,
            cpuMs: null,
            workingSetBytes: null,
            readBytes: null,
            writeBytes: null,
          },
        ],
      }),
    );

    assert.deepEqual(parsed?.processes, [
      {
        pid: 1,
        parentPid: 2,
        image: "pi.exe",
        startedAt: null,
        creationTime: null,
        cpuMs: null,
        workingSetBytes: null,
        readBytes: null,
        writeBytes: null,
      },
    ]);
  });

  it("returns null for a non-JSON line, a line without processes, or a process without a PID", () => {
    assert.equal(parseWorkerSample("not json"), null);
    assert.equal(parseWorkerSample(JSON.stringify({ at: "x" })), null);
    assert.equal(parseWorkerSample(JSON.stringify({ at: "x", processes: [{ pid: "1" }] })), null);
  });

  it("exposes only the record fields and never a command line, arguments, or environment", () => {
    const line = JSON.stringify({
      at: "2026-01-01T00:00:00.000Z",
      processes: [
        {
          pid: 1,
          parentPid: 2,
          image: "bash.exe",
          command: "bash -c secret",
          args: ["-c", "secret"],
          env: { TOKEN: "secret" },
          cpuMs: 1,
        },
      ],
    });

    const parsed = parseWorkerSample(line);
    const record = buildRecords(parsed!, SESSION, emptyAssignments()).records[0]!;

    assert.equal("command" in parsed!.processes[0]!, false);
    assert.equal(JSON.stringify(record).includes("secret"), false);
    assert.deepEqual(Object.keys(record), [
      "at",
      "sessionId",
      "phase",
      "pid",
      "startedAt",
      "image",
      "parentPid",
      "cpuMs",
      "workingSetBytes",
      "readBytes",
      "writeBytes",
      "tool",
      "invocationId",
    ]);
  });
});
