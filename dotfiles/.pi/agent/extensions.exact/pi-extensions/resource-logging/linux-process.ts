import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, readlinkSync } from "node:fs";
import { basename } from "node:path";
import type { ProcessApi, ProcessMetrics, ProcessTableEntry } from "./worker.ts";

const PROC_DIR = "/proc";
const ZOMBIE_STATE = "Z";
const STATE_PATTERN = /^[A-Za-z]$/;
const COUNTER_PATTERN = /^\d+$/;
const EXE_DELETED_SUFFIX = " (deleted)";
const BTIME_PREFIX = "btime ";
const MS_PER_SECOND = 1_000n;
const STAT_FIRST_FIELD = 3;
const STAT_STATE_FIELD = 3;
const STAT_PARENT_PID_FIELD = 4;
const STAT_USER_TIME_FIELD = 14;
const STAT_SYSTEM_TIME_FIELD = 15;
const STAT_START_TIME_FIELD = 22;
const STAT_RESIDENT_PAGES_FIELD = 24;

export interface ProcfsUnits {
  readonly clockTicksPerSecond: number;
  readonly pageSizeBytes: number;
}

export interface StatSnapshot {
  readonly state: string;
  readonly parentPid: number;
  readonly userTicks: bigint;
  readonly systemTicks: bigint;
  readonly startTicks: bigint;
  readonly residentPages: bigint;
}

export interface IoCounters {
  readonly readChars: bigint;
  readonly writeChars: bigint;
}

export function createLinuxProcessApi(procDir = PROC_DIR): LinuxProcessApi | null {
  const units = readProcfsUnits();
  if (units === null) {
    console.error("cannot read CLK_TCK and PAGESIZE with getconf, so no process is sampled");
    return null;
  }
  return new LinuxProcessApi(units, procDir);
}

export function readProcfsUnits(): ProcfsUnits | null {
  const clockTicksPerSecond = getconf("CLK_TCK");
  const pageSizeBytes = getconf("PAGESIZE");
  if (clockTicksPerSecond === null || pageSizeBytes === null) return null;
  return { clockTicksPerSecond, pageSizeBytes };
}

export class LinuxProcessApi implements ProcessApi {
  private bootEpochMs: number | null = null;

  constructor(
    readonly units: ProcfsUnits,
    readonly procDir: string = PROC_DIR,
  ) {}

  processTable(): ProcessTableEntry[] {
    const procStat = readTextFile(`${this.procDir}/stat`);
    const table: ProcessTableEntry[] = [];
    for (const pid of listPids(this.procDir)) {
      const stat = this.readStat(pid);
      if (stat === null) continue;
      table.push({
        pid,
        parentPid: stat.parentPid,
        image: this.readImageName(pid),
        creationTime: stat.startTicks,
      });
    }
    this.bootEpochMs = procStat === null ? null : parseBootEpochMs(procStat);
    return table;
  }

  readProcess(pid: number): ProcessMetrics | null {
    const first = this.readStat(pid);
    if (first === null || first.state === ZOMBIE_STATE) return null;
    const io = this.readIo(pid);
    const isSameEntity = this.readStat(pid)?.startTicks === first.startTicks;
    const confirmedIo = isSameEntity ? io : null;
    return {
      creationTime: first.startTicks,
      startedAt: this.startedAtOf(first.startTicks),
      cpuMs: ticksToMs(first.userTicks + first.systemTicks, this.units.clockTicksPerSecond),
      workingSetBytes: Number(first.residentPages * BigInt(this.units.pageSizeBytes)),
      readBytes: confirmedIo === null ? null : Number(confirmedIo.readChars),
      writeBytes: confirmedIo === null ? null : Number(confirmedIo.writeChars),
    };
  }

  protected readStat(pid: number): StatSnapshot | null {
    const line = readTextFile(`${this.procDir}/${pid}/stat`);
    return line === null ? null : parseStatLine(line);
  }

  protected readIo(pid: number): IoCounters | null {
    const text = readTextFile(`${this.procDir}/${pid}/io`);
    return text === null ? null : parseIoCounters(text);
  }

  protected readImageName(pid: number): string | null {
    try {
      return imageNameFromExeTarget(readlinkSync(`${this.procDir}/${pid}/exe`));
    } catch {
      return null;
    }
  }

  private startedAtOf(startTicks: bigint): string | null {
    if (this.bootEpochMs === null) return null;
    const startMs = this.bootEpochMs + ticksToMs(startTicks, this.units.clockTicksPerSecond);
    return new Date(startMs).toISOString();
  }
}

export function parseStatLine(line: string): StatSnapshot | null {
  const commEnd = line.lastIndexOf(")");
  if (commEnd === -1) return null;
  const fields = line
    .slice(commEnd + 1)
    .trimStart()
    .split(" ");
  const state = statField(fields, STAT_STATE_FIELD) ?? "";
  if (!STATE_PATTERN.test(state)) return null;
  const parentPid = parseCounter(statField(fields, STAT_PARENT_PID_FIELD));
  const userTicks = parseCounter(statField(fields, STAT_USER_TIME_FIELD));
  const systemTicks = parseCounter(statField(fields, STAT_SYSTEM_TIME_FIELD));
  const startTicks = parseCounter(statField(fields, STAT_START_TIME_FIELD));
  const residentPages = parseCounter(statField(fields, STAT_RESIDENT_PAGES_FIELD));
  if (
    parentPid === null ||
    userTicks === null ||
    systemTicks === null ||
    startTicks === null ||
    residentPages === null
  )
    return null;
  return {
    state,
    parentPid: Number(parentPid),
    userTicks,
    systemTicks,
    startTicks,
    residentPages,
  };
}

export function parseIoCounters(text: string): IoCounters | null {
  const readChars = ioCounter(text, "rchar");
  const writeChars = ioCounter(text, "wchar");
  if (readChars === null || writeChars === null) return null;
  return { readChars, writeChars };
}

export function parseBootEpochMs(procStatText: string): number | null {
  const line = procStatText.split("\n").find((candidate) => candidate.startsWith(BTIME_PREFIX));
  const seconds = line === undefined ? NaN : Number(line.slice(BTIME_PREFIX.length));
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  return seconds * Number(MS_PER_SECOND);
}

export function imageNameFromExeTarget(target: string): string | null {
  const path = target.endsWith(EXE_DELETED_SUFFIX)
    ? target.slice(0, -EXE_DELETED_SUFFIX.length)
    : target;
  return basename(path) || null;
}

function statField(fields: readonly string[], field: number): string | undefined {
  return fields[field - STAT_FIRST_FIELD];
}

function ioCounter(text: string, name: string): bigint | null {
  const prefix = `${name}: `;
  const line = text.split("\n").find((candidate) => candidate.startsWith(prefix));
  return line === undefined ? null : parseCounter(line.slice(prefix.length));
}

function parseCounter(text: string | undefined): bigint | null {
  if (text === undefined || !COUNTER_PATTERN.test(text)) return null;
  return BigInt(text);
}

function listPids(procDir: string): number[] {
  let names: string[];
  try {
    names = readdirSync(procDir);
  } catch {
    return [];
  }
  return names.flatMap((name) => {
    const pid = Number(name);
    return COUNTER_PATTERN.test(name) && pid > 0 ? [pid] : [];
  });
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function ticksToMs(ticks: bigint, clockTicksPerSecond: number): number {
  return Number((ticks * MS_PER_SECOND) / BigInt(clockTicksPerSecond));
}

function getconf(name: string): number | null {
  const result = spawnSync("getconf", [name], { encoding: "utf8" });
  if (result.error !== undefined || result.status !== 0) return null;
  const value = Number(result.stdout.trim());
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
