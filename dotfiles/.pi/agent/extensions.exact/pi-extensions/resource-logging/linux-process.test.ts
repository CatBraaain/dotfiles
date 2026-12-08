import assert from "node:assert/strict";
import { readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "bun:test";
import {
  createLinuxProcessApi,
  imageNameFromExeTarget,
  LinuxProcessApi,
  parseBootEpochMs,
  parseIoCounters,
  parseStatLine,
  readProcfsUnits,
  type IoCounters,
  type ProcfsUnits,
  type StatSnapshot,
} from "./linux-process.ts";

const UNITS: ProcfsUnits = { clockTicksPerSecond: 100, pageSizeBytes: 4096 };
const BTIME_SECONDS = 1_796_598_035;
const LIVE_PID = 10;
const ZOMBIE_PID = 20;
const EXITED_PID = 30;
const UNREADABLE_IO_PID = 40;
const LIVE_STAT_FIELDS = {
  state: "S",
  parentPid: 1,
  userTicks: 7,
  systemTicks: 3,
  startTicks: 6_127_367,
  residentPages: 512,
};
const IO_TEXT =
  "rchar: 123\nwchar: 456\nsyscr: 9\nsyscw: 9\nread_bytes: 0\nwrite_bytes: 0\ncancelled_write_bytes: 0\n";

interface StatFields {
  state: string;
  parentPid: number;
  userTicks: number;
  systemTicks: number;
  startTicks: number;
  residentPages: number;
}

function statLine(pid: number, comm: string, fields: StatFields): string {
  const values: Record<number, string | number> = {
    3: fields.state,
    4: fields.parentPid,
    14: fields.userTicks,
    15: fields.systemTicks,
    22: fields.startTicks,
    24: fields.residentPages,
  };
  const tail: string[] = [];
  for (let field = 3; field <= 24; field++) tail.push(String(values[field] ?? 0));
  return `${pid} (${comm}) ${tail.join(" ")} 0 0 0 0 0 0 0 0\n`;
}

function snapshot(fields: StatFields): StatSnapshot {
  return {
    state: fields.state,
    parentPid: fields.parentPid,
    userTicks: BigInt(fields.userTicks),
    systemTicks: BigInt(fields.systemTicks),
    startTicks: BigInt(fields.startTicks),
    residentPages: BigInt(fields.residentPages),
  };
}

describe("parseStatLine", () => {
  it("parses the fields that follow a command name containing spaces and parentheses", () => {
    const snapshot = parseStatLine(
      statLine(123, "a (b) c", { ...LIVE_STAT_FIELDS, startTicks: 1 }),
    );

    assert.deepEqual(snapshot, {
      state: "S",
      parentPid: 1,
      userTicks: 7n,
      systemTicks: 3n,
      startTicks: 1n,
      residentPages: 512n,
    });
  });

  it("returns null when a required field is missing, not numeric, or the state is not a letter", () => {
    assert.equal(parseStatLine("123 (bun) S 1"), null);
    assert.equal(parseStatLine(statLine(123, "bun", { ...LIVE_STAT_FIELDS, parentPid: -1 })), null);
    assert.equal(parseStatLine(statLine(123, "bun", { ...LIVE_STAT_FIELDS, state: "" })), null);
    assert.equal(parseStatLine(""), null);
  });

  it.skipIf(process.platform !== "linux")("parses a stat line of the running kernel", () => {
    const snapshot = parseStatLine(readFileSync("/proc/self/stat", "utf8"));

    assert.equal(snapshot?.parentPid, process.ppid);
    assert.equal(snapshot?.state, "R");
    assert.ok(snapshot !== null && snapshot.startTicks > 0n);
    assert.ok(snapshot !== null && snapshot.residentPages > 0n);
  });
});

describe("parseIoCounters", () => {
  it("reads rchar and wchar", () => {
    assert.deepEqual(parseIoCounters(IO_TEXT), { readChars: 123n, writeChars: 456n });
  });

  it("returns null when either counter is missing or not numeric", () => {
    assert.equal(parseIoCounters("read_bytes: 1\nwrite_bytes: 2\n"), null);
    assert.equal(parseIoCounters("rchar: x\nwchar: 456\n"), null);
    assert.equal(parseIoCounters("rchar: 123\n"), null);
    assert.equal(parseIoCounters(""), null);
  });

  it.skipIf(process.platform !== "linux")("parses the I/O counters of the running process", () => {
    const counters: IoCounters | null = parseIoCounters(readFileSync("/proc/self/io", "utf8"));

    assert.ok(counters !== null && counters.readChars > 0n);
  });
});

describe("parseBootEpochMs", () => {
  it("reads the boot time in whole seconds from /proc/stat", () => {
    assert.equal(
      parseBootEpochMs(`cpu 1 2 3\nbtime ${BTIME_SECONDS}\nprocesses 5\n`),
      BTIME_SECONDS * 1_000,
    );
  });

  it("returns null without a valid btime line", () => {
    assert.equal(parseBootEpochMs("cpu 1 2 3\n"), null);
    assert.equal(parseBootEpochMs("btime soon\n"), null);
    assert.equal(parseBootEpochMs("btime 0\n"), null);
  });
});

describe("imageNameFromExeTarget", () => {
  it("takes the file name of the executable and drops the deleted marker", () => {
    assert.equal(imageNameFromExeTarget("/usr/bin/bun"), "bun");
    assert.equal(imageNameFromExeTarget("/opt/node/bin/node (deleted)"), "node");
  });

  it("returns null for an empty name", () => {
    assert.equal(imageNameFromExeTarget(""), null);
    assert.equal(imageNameFromExeTarget("/"), null);
  });
});

describe("LinuxProcessApi", () => {
  let procDir: string;

  beforeEach(async () => {
    procDir = await mkdtemp(join(tmpdir(), "resource-log-proc-"));
  });

  afterEach(async () => {
    await rm(procDir, { recursive: true, force: true });
  });

  async function writeProcess(pid: number, files: { stat?: string; io?: string; exe?: string }) {
    const dir = join(procDir, String(pid));
    await mkdir(dir, { recursive: true });
    if (files.stat !== undefined) await writeFile(join(dir, "stat"), files.stat);
    if (files.io !== undefined) await writeFile(join(dir, "io"), files.io);
    if (files.exe !== undefined) await symlink(files.exe, join(dir, "exe"));
    return dir;
  }

  async function writeLiveProcess(pid: number, io = IO_TEXT) {
    await writeFile(join(procDir, "stat"), `cpu 1 2 3\nbtime ${BTIME_SECONDS}\n`);
    return writeProcess(pid, {
      stat: statLine(pid, "bun", { ...LIVE_STAT_FIELDS, parentPid: 1 }),
      io,
      exe: process.execPath,
    });
  }

  it("lists every process directory that has a stat file with its parent PID and executable name", async () => {
    await writeLiveProcess(LIVE_PID);
    await writeProcess(ZOMBIE_PID, {
      stat: statLine(ZOMBIE_PID, "true", { ...LIVE_STAT_FIELDS, state: "Z" }),
    });
    await writeProcess(EXITED_PID, { exe: process.execPath });
    await mkdir(join(procDir, "self"));

    const api = new LinuxProcessApi(UNITS, procDir);

    assert.deepEqual(api.processTable(), [
      {
        pid: LIVE_PID,
        parentPid: 1,
        image: basename(realpathSync(process.execPath)),
        creationTime: 6_127_367n,
      },
      { pid: ZOMBIE_PID, parentPid: 1, image: null, creationTime: 6_127_367n },
    ]);
  });

  it("reads the cumulative CPU, RSS, start time, and I/O of a live process", async () => {
    await writeLiveProcess(LIVE_PID);
    const api = new LinuxProcessApi(UNITS, procDir);
    api.processTable();

    assert.deepEqual(api.readProcess(LIVE_PID), {
      creationTime: 6_127_367n,
      startedAt: new Date(BTIME_SECONDS * 1_000 + 61_273_670).toISOString(),
      cpuMs: 100,
      workingSetBytes: 512 * 4096,
      readBytes: 123,
      writeBytes: 456,
    });
  });

  it("leaves the start time null when the boot time is unavailable", async () => {
    await writeProcess(LIVE_PID, {
      stat: statLine(LIVE_PID, "bun", LIVE_STAT_FIELDS),
      io: IO_TEXT,
      exe: process.execPath,
    });
    const api = new LinuxProcessApi(UNITS, procDir);
    api.processTable();

    assert.equal(api.readProcess(LIVE_PID)?.startedAt, null);
  });

  it("returns null for a missing process and for a zombie", async () => {
    await writeLiveProcess(LIVE_PID);
    await writeProcess(ZOMBIE_PID, {
      stat: statLine(ZOMBIE_PID, "true", { ...LIVE_STAT_FIELDS, state: "Z" }),
    });
    const api = new LinuxProcessApi(UNITS, procDir);
    api.processTable();

    assert.equal(api.readProcess(EXITED_PID), null);
    assert.equal(api.readProcess(ZOMBIE_PID), null);
  });

  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "returns null I/O when the I/O file is not readable",
    async () => {
      const dir = await writeLiveProcess(UNREADABLE_IO_PID);
      await chmod(join(dir, "io"), 0o000);
      const api = new LinuxProcessApi(UNITS, procDir);
      api.processTable();

      assert.deepEqual(api.readProcess(UNREADABLE_IO_PID), {
        creationTime: 6_127_367n,
        startedAt: new Date(BTIME_SECONDS * 1_000 + 61_273_670).toISOString(),
        cpuMs: 100,
        workingSetBytes: 512 * 4096,
        readBytes: null,
        writeBytes: null,
      });
    },
  );

  it("discards the I/O when the identity changes between the two stat reads", async () => {
    await writeFile(join(procDir, "stat"), `btime ${BTIME_SECONDS}\n`);
    const api = new ChangingProcessApi(
      [
        { ...LIVE_STAT_FIELDS, startTicks: 100 },
        { ...LIVE_STAT_FIELDS, startTicks: 200 },
      ],
      procDir,
    );
    api.processTable();

    assert.deepEqual(api.readProcess(LIVE_PID), {
      creationTime: 100n,
      startedAt: new Date(BTIME_SECONDS * 1_000 + 1_000).toISOString(),
      cpuMs: 100,
      workingSetBytes: 512 * 4096,
      readBytes: null,
      writeBytes: null,
    });
  });

  it("discards the I/O when the process disappears between the two stat reads", async () => {
    await writeFile(join(procDir, "stat"), `btime ${BTIME_SECONDS}\n`);
    const api = new ChangingProcessApi([LIVE_STAT_FIELDS, null], procDir);
    api.processTable();

    assert.equal(api.readProcess(LIVE_PID)?.readBytes, null);
  });
});

describe("procfs units", () => {
  it.skipIf(process.platform !== "linux")(
    "reads the clock tick and page size once with getconf",
    () => {
      const units = readProcfsUnits();

      assert.ok(units !== null && units.clockTicksPerSecond > 0 && units.pageSizeBytes > 0);
      assert.ok(createLinuxProcessApi() instanceof LinuxProcessApi);
    },
  );
});

class ChangingProcessApi extends LinuxProcessApi {
  private readonly readings: Array<StatSnapshot | null>;
  private readCount = 0;

  constructor(statFields: Array<StatFields | null>, procDir: string) {
    super(UNITS, procDir);
    this.readings = statFields.map((fields) => (fields === null ? null : snapshot(fields)));
  }

  override readStat(): StatSnapshot | null {
    const reading = this.readings[this.readCount] ?? null;
    this.readCount++;
    return reading;
  }

  override readIo(): IoCounters {
    return { readChars: 123n, writeChars: 456n };
  }
}
