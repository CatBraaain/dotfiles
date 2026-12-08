import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import type { ProcessRow, ResourceRecord } from "./samples.ts";
import {
  addSample,
  emptySummary,
  pendingRows,
  type MinuteSummary,
  type SummaryRow,
} from "./summary.ts";

const STARTED_AT = "2026-01-01T00:00:00.000Z";
const MINUTE = "2026-01-01T00:00";
const NEXT_MINUTE = "2026-01-01T00:01";

type SummaryTestRecord = ResourceRecord & Pick<ProcessRow, "creationTime">;

function record(
  pid: number,
  at: string,
  extra: Partial<SummaryTestRecord> = {},
): SummaryTestRecord {
  return {
    at,
    sessionId: "s1",
    phase: "running",
    pid,
    startedAt: STARTED_AT,
    creationTime: "100",
    image: "node.exe",
    parentPid: 1,
    cpuMs: 100,
    workingSetBytes: 1000,
    readBytes: 10,
    writeBytes: 20,
    tool: null,
    invocationId: null,
    ...extra,
  };
}

function sampleAt(second: number): string {
  return `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
}

function add(
  summary: MinuteSummary,
  at: string,
  ...records: SummaryTestRecord[]
): { summary: MinuteSummary; flushed: SummaryRow[] } {
  return addSample(summary, { at, processes: records }, records);
}

describe("addSample", () => {
  it("returns no rows while the samples stay in the same minute", () => {
    const first = add(emptySummary(), sampleAt(10), record(1, sampleAt(10)));
    const second = add(first.summary, sampleAt(15), record(1, sampleAt(15)));

    assert.deepEqual(first.flushed, []);
    assert.deepEqual(second.flushed, []);
  });

  it("sums the CPU and I/O increases of consecutive observations and keeps the largest working set", () => {
    const first = add(
      emptySummary(),
      sampleAt(10),
      record(1, sampleAt(10), { cpuMs: 100, readBytes: 10, writeBytes: 20, workingSetBytes: 1000 }),
    );
    const second = add(
      first.summary,
      sampleAt(15),
      record(1, sampleAt(15), { cpuMs: 150, readBytes: 30, writeBytes: 25, workingSetBytes: 3000 }),
    );
    const third = add(
      second.summary,
      sampleAt(20),
      record(1, sampleAt(20), { cpuMs: 160, readBytes: 35, writeBytes: 40, workingSetBytes: 2000 }),
    );

    assert.deepEqual(pendingRows(third.summary), [
      {
        minute: MINUTE,
        sessionId: "s1",
        phase: "running",
        image: "node.exe",
        tool: null,
        cpuMs: 60,
        maxWorkingSetBytes: 3000,
        readBytes: 25,
        writeBytes: 20,
      },
    ]);
  });

  it("leaves CPU and I/O null when the minute has only the first observation of the entity", () => {
    const { summary } = add(emptySummary(), sampleAt(10), record(1, sampleAt(10)));

    assert.deepEqual(pendingRows(summary), [
      {
        minute: MINUTE,
        sessionId: "s1",
        phase: "running",
        image: "node.exe",
        tool: null,
        cpuMs: null,
        maxWorkingSetBytes: 1000,
        readBytes: null,
        writeBytes: null,
      },
    ]);
  });

  it("adds no increase when either of two consecutive samples lacks the value", () => {
    const first = add(
      emptySummary(),
      sampleAt(10),
      record(1, sampleAt(10), { cpuMs: 100, readBytes: 10 }),
    );
    const unreadableCpu = add(
      first.summary,
      sampleAt(15),
      record(1, sampleAt(15), { cpuMs: null, readBytes: 20 }),
    );
    const unreadableRead = add(
      unreadableCpu.summary,
      sampleAt(20),
      record(1, sampleAt(20), { cpuMs: 150, readBytes: null }),
    );
    const recovered = add(
      unreadableRead.summary,
      sampleAt(25),
      record(1, sampleAt(25), { cpuMs: 200, readBytes: 40 }),
    );

    assert.deepEqual(
      pendingRows(recovered.summary).map((row) => [row.cpuMs, row.readBytes, row.writeBytes]),
      [[50, 10, 0]],
    );
  });

  it("adds no increase when the entity was missing from the sample in between", () => {
    const first = add(emptySummary(), sampleAt(10), record(1, sampleAt(10)));
    const gap = add(first.summary, sampleAt(15), record(2, sampleAt(15)));
    const { summary } = add(gap.summary, sampleAt(20), record(1, sampleAt(20), { cpuMs: 150 }));

    assert.equal(pendingRows(summary)[0]!.cpuMs, null);
  });

  it("treats a reused PID as a new entity even when its displayed start time matches", () => {
    const first = add(emptySummary(), sampleAt(10), record(1, sampleAt(10)));
    const { summary } = add(
      first.summary,
      sampleAt(15),
      record(1, sampleAt(15), { creationTime: "101", cpuMs: 150 }),
    );

    assert.equal(pendingRows(summary)[0]!.cpuMs, null);
  });

  it("adds no increase for an entity whose creation time is unknown", () => {
    const unreadable = { creationTime: null };
    const first = add(emptySummary(), sampleAt(10), record(1, sampleAt(10), unreadable));
    const { summary } = add(first.summary, sampleAt(15), record(1, sampleAt(15), unreadable));

    assert.equal(pendingRows(summary)[0]!.cpuMs, null);
  });

  it("writes one row per session, phase, image, and tool", () => {
    const at = sampleAt(10);
    const { summary } = add(
      emptySummary(),
      at,
      record(1, at, { tool: "subagent", invocationId: "call-1" }),
      record(2, at, { tool: "subagent", invocationId: "call-2" }),
      record(3, at, { phase: "waiting-user", tool: "subagent" }),
      record(4, at, { image: "bash.exe", tool: "subagent" }),
      record(5, at),
      record(6, at, { sessionId: "s2", tool: "subagent" }),
    );

    assert.deepEqual(
      pendingRows(summary).map((row) => [row.sessionId, row.phase, row.image, row.tool]),
      [
        ["s1", "running", "node.exe", "subagent"],
        ["s1", "waiting-user", "node.exe", "subagent"],
        ["s1", "running", "bash.exe", "subagent"],
        ["s1", "running", "node.exe", null],
        ["s2", "running", "node.exe", "subagent"],
      ],
    );
  });
});

describe("addSample across minutes", () => {
  it("returns the previous minute and counts the sample in the new minute when the minute changes", () => {
    const first = add(emptySummary(), sampleAt(50), record(1, sampleAt(50)));
    const second = add(
      first.summary,
      "2026-01-01T00:01:10.000Z",
      record(1, "2026-01-01T00:01:10.000Z", { cpuMs: 130 }),
    );

    assert.deepEqual(first.flushed, []);
    assert.deepEqual(
      second.flushed.map((row: SummaryRow) => row.minute),
      [MINUTE],
    );
    assert.deepEqual(
      pendingRows(second.summary).map((row) => [row.minute, row.cpuMs]),
      [[NEXT_MINUTE, 30]],
    );
  });

  it("attributes the increase to the later dimensions when the session, phase, image, and tool change", () => {
    const firstAt = sampleAt(10);
    const nextAt = sampleAt(15);
    const first = add(emptySummary(), firstAt, record(1, firstAt));
    const { summary } = add(
      first.summary,
      nextAt,
      record(1, nextAt, {
        sessionId: "s2",
        phase: "waiting-user",
        image: "bun",
        tool: "subagent",
        cpuMs: 150,
      }),
    );

    assert.deepEqual(
      pendingRows(summary).map((row) => [row.sessionId, row.phase, row.image, row.tool, row.cpuMs]),
      [
        ["s1", "running", "node.exe", null, null],
        ["s2", "waiting-user", "bun", "subagent", 50],
      ],
    );
  });

  it("returns no rows when the previous minute collected none", () => {
    const first = add(emptySummary(), sampleAt(50), record(1, sampleAt(50)));
    const second = add(first.summary, "2026-01-01T00:01:10.000Z");
    const third = add(second.summary, "2026-01-01T00:02:10.000Z");

    assert.deepEqual(third.flushed, []);
  });
});

describe("pendingRows", () => {
  it("returns the rows of the current minute without changing the summary", () => {
    const { summary } = add(emptySummary(), sampleAt(10), record(1, sampleAt(10)));

    assert.equal(pendingRows(summary).length, 1);
    assert.equal(pendingRows(summary).length, 1);
    assert.equal(summary.minute, MINUTE);
  });
});
