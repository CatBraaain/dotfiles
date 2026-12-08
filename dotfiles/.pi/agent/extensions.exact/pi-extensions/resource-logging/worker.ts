import { dlopen, ptr } from "bun:ffi";
import { createLinuxProcessApi } from "./linux-process.ts";
import type { ProcessRow, WorkerSample } from "./samples.ts";

export const SAMPLE_INTERVAL_MS = 5_000;

const FILETIME_EPOCH_OFFSET = 11_644_473_600_000_000_0n;
const FILETIME_TICKS_PER_MILLISECOND = 10_000n;
const FILETIME_BYTES = 8;
const TH32CS_SNAPPROCESS = 0x0000_0002;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const PROCESS_VM_READ = 0x0010;
const SYNCHRONIZE = 0x0010_0000;
const WAIT_TIMEOUT = 0x102;
const PROCESSENTRY32W_BYTES = 568;
const PROCESSENTRY32W_PID_OFFSET = 8;
const PROCESSENTRY32W_PARENT_PID_OFFSET = 32;
const PROCESSENTRY32W_IMAGE_OFFSET = 44;
const PROCESSENTRY32W_IMAGE_CHARS = 260;
const IO_COUNTERS_BYTES = 48;
const IO_COUNTERS_READ_TRANSFER_OFFSET = 24;
const IO_COUNTERS_WRITE_TRANSFER_OFFSET = 32;
const PROCESS_MEMORY_COUNTERS_BYTES = 72;
const PROCESS_MEMORY_COUNTERS_WORKING_SET_OFFSET = 16;

export interface ProcessTableEntry {
  pid: number;
  parentPid: number;
  image: string | null;
  creationTime?: bigint;
}

export interface ProcessApi {
  processTable(): ProcessTableEntry[];
  readProcess(pid: number): ProcessMetrics | null;
}

export interface ProcessMetrics {
  creationTime: bigint;
  startedAt: string | null;
  cpuMs: number;
  workingSetBytes: number | null;
  readBytes: number | null;
  writeBytes: number | null;
}

type CreationTimeOf = (pid: number) => bigint | null;

export function selectSubtree(
  table: readonly ProcessTableEntry[],
  rootPid: number,
  creationTimeOf: CreationTimeOf,
): ProcessTableEntry[] {
  const root = table.find((entry) => entry.pid === rootPid);
  if (root === undefined || isReusedPid(root.creationTime, creationTimeOf(root.pid))) return [];
  const subtree = [root];
  const includedPids = new Set([rootPid]);
  for (let index = 0; index < subtree.length; index++) {
    const parent = subtree[index]!;
    const parentCreated = creationTimeOf(parent.pid);
    for (const candidate of table) {
      if (includedPids.has(candidate.pid) || candidate.parentPid !== parent.pid) continue;
      if (isUnconfirmedChild(candidate, parentCreated, creationTimeOf)) continue;
      includedPids.add(candidate.pid);
      subtree.push(candidate);
    }
  }
  return subtree;
}

function isUnconfirmedChild(
  candidate: ProcessTableEntry,
  parentCreated: bigint | null,
  creationTimeOf: CreationTimeOf,
): boolean {
  const candidateCreated = creationTimeOf(candidate.pid);
  if (isReusedPid(candidate.creationTime, candidateCreated)) return true;
  if (candidateCreated === null || parentCreated === null) return false;
  return candidateCreated < parentCreated;
}

function isReusedPid(tableCreated: bigint | undefined, created: bigint | null): boolean {
  return tableCreated !== undefined && created !== null && created !== tableCreated;
}

export function buildSample(
  at: string,
  entries: readonly ProcessTableEntry[],
  metricsOf: (pid: number) => ProcessMetrics | null,
): WorkerSample {
  const processes: ProcessRow[] = entries.map((entry) => {
    const metrics = metricsOf(entry.pid);
    return {
      pid: entry.pid,
      parentPid: entry.parentPid,
      image: entry.image,
      startedAt: metrics?.startedAt ?? null,
      creationTime: metrics?.creationTime.toString() ?? null,
      cpuMs: metrics?.cpuMs ?? null,
      workingSetBytes: metrics?.workingSetBytes ?? null,
      readBytes: metrics?.readBytes ?? null,
      writeBytes: metrics?.writeBytes ?? null,
    };
  });
  return { at, processes };
}

export function fileTimeToIso(ticks: bigint): string | null {
  if (ticks <= 0n) return null;
  const epochMs = (ticks - FILETIME_EPOCH_OFFSET) / FILETIME_TICKS_PER_MILLISECOND;
  return new Date(Number(epochMs)).toISOString();
}

if (import.meta.main) void runWorker(process.argv.slice(2));

async function runWorker(argv: readonly string[]): Promise<void> {
  const rootPid = Number(argv[0]);
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0) return;
  const api = createProcessApi(process.platform);
  if (api === null) return;
  const rootCreationTime = api.readProcess(rootPid)?.creationTime;
  if (rootCreationTime === undefined) return;
  exitWhenParentCloses();
  process.stdout.once("error", () => process.exit(0));
  for (;;) {
    if (api.readProcess(rootPid)?.creationTime !== rootCreationTime) process.exit(0);
    const sample = collectSample(api, rootPid);
    process.stdout.write(`${JSON.stringify(sample)}\n`);
    await Bun.sleep(SAMPLE_INTERVAL_MS);
  }
}

export function createProcessApi(platform: NodeJS.Platform): ProcessApi | null {
  if (platform === "win32") return new WindowsProcessApi();
  if (platform === "linux") return createLinuxProcessApi();
  return null;
}

function collectSample(api: ProcessApi, rootPid: number) {
  const metrics = new Map<number, ProcessMetrics | null>();
  function metricsOf(pid: number): ProcessMetrics | null {
    if (!metrics.has(pid)) metrics.set(pid, api.readProcess(pid));
    return metrics.get(pid) ?? null;
  }
  const creationTimeOf: CreationTimeOf = (pid) => metricsOf(pid)?.creationTime ?? null;
  const subtree = selectSubtree(api.processTable(), rootPid, creationTimeOf);
  return buildSample(new Date().toISOString(), subtree, metricsOf);
}

function exitWhenParentCloses(): void {
  process.stdin.resume();
  process.stdin.once("end", () => process.exit(0));
  process.stdin.once("error", () => process.exit(0));
}

type Handle = Pointer | bigint | null;
type Pointer = number & { __pointer__: null };

interface Kernel32 {
  OpenProcess(access: number, inherit: number, pid: number): Handle;
  CloseHandle(handle: Pointer | bigint): number;
  GetProcessTimes(
    handle: Pointer | bigint,
    created: number,
    exited: number,
    kernel: number,
    user: number,
  ): number;
  WaitForSingleObject(handle: Pointer | bigint, timeoutMs: number): number;
  CreateToolhelp32Snapshot(flags: number, pid: number): Handle;
  Process32FirstW(snapshot: Pointer | bigint, entry: number): number;
  Process32NextW(snapshot: Pointer | bigint, entry: number): number;
  GetProcessIoCounters(handle: Pointer | bigint, counters: number): number;
}

interface Psapi {
  GetProcessMemoryInfo(handle: Pointer | bigint, counters: number, bytes: number): number;
}

class WindowsProcessApi implements ProcessApi {
  private readonly kernel = dlopen("kernel32.dll", {
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
    GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
    WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
    CreateToolhelp32Snapshot: { args: ["u32", "u32"], returns: "ptr" },
    Process32FirstW: { args: ["ptr", "ptr"], returns: "i32" },
    Process32NextW: { args: ["ptr", "ptr"], returns: "i32" },
    GetProcessIoCounters: { args: ["ptr", "ptr"], returns: "i32" },
  }).symbols as Kernel32;
  private readonly psapi = dlopen("psapi.dll", {
    GetProcessMemoryInfo: { args: ["ptr", "ptr", "u32"], returns: "i32" },
  }).symbols as Psapi;

  processTable(): ProcessTableEntry[] {
    const snapshot = this.kernel.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (!isHandle(snapshot)) return [];
    try {
      const entry = Buffer.alloc(PROCESSENTRY32W_BYTES);
      entry.writeUInt32LE(PROCESSENTRY32W_BYTES, 0);
      const entries: ProcessTableEntry[] = [];
      let hasEntry = this.kernel.Process32FirstW(snapshot, ptr(entry)) !== 0;
      while (hasEntry) {
        entries.push({
          pid: entry.readUInt32LE(PROCESSENTRY32W_PID_OFFSET),
          parentPid: entry.readUInt32LE(PROCESSENTRY32W_PARENT_PID_OFFSET),
          image: readImageName(entry),
        });
        hasEntry = this.kernel.Process32NextW(snapshot, ptr(entry)) !== 0;
      }
      return entries;
    } finally {
      this.kernel.CloseHandle(snapshot);
    }
  }

  readProcess(pid: number): ProcessMetrics | null {
    const access = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_VM_READ | SYNCHRONIZE;
    const handle = this.kernel.OpenProcess(access, 0, pid);
    if (!isHandle(handle)) return null;
    try {
      const times = Buffer.alloc(FILETIME_BYTES * 4);
      const hasTimes = this.kernel.GetProcessTimes(
        handle,
        ptr(times),
        ptr(times, FILETIME_BYTES),
        ptr(times, FILETIME_BYTES * 2),
        ptr(times, FILETIME_BYTES * 3),
      );
      const io = Buffer.alloc(IO_COUNTERS_BYTES);
      const hasIo = this.kernel.GetProcessIoCounters(handle, ptr(io)) !== 0;
      const memory = Buffer.alloc(PROCESS_MEMORY_COUNTERS_BYTES);
      memory.writeUInt32LE(PROCESS_MEMORY_COUNTERS_BYTES, 0);
      const hasMemory =
        this.psapi.GetProcessMemoryInfo(handle, ptr(memory), PROCESS_MEMORY_COUNTERS_BYTES) !== 0;
      const isLive = this.kernel.WaitForSingleObject(handle, 0) === WAIT_TIMEOUT;
      if (!hasTimes || !isLive) return null;
      const creationTime = times.readBigUInt64LE(0);
      const kernelTime = times.readBigUInt64LE(FILETIME_BYTES * 2);
      const userTime = times.readBigUInt64LE(FILETIME_BYTES * 3);
      return {
        creationTime,
        startedAt: fileTimeToIso(creationTime),
        cpuMs: Number((kernelTime + userTime) / FILETIME_TICKS_PER_MILLISECOND),
        workingSetBytes: hasMemory
          ? Number(memory.readBigUInt64LE(PROCESS_MEMORY_COUNTERS_WORKING_SET_OFFSET))
          : null,
        readBytes: hasIo ? Number(io.readBigUInt64LE(IO_COUNTERS_READ_TRANSFER_OFFSET)) : null,
        writeBytes: hasIo ? Number(io.readBigUInt64LE(IO_COUNTERS_WRITE_TRANSFER_OFFSET)) : null,
      };
    } finally {
      this.kernel.CloseHandle(handle);
    }
  }
}

function readImageName(entry: Buffer): string | null {
  const end = PROCESSENTRY32W_IMAGE_OFFSET + PROCESSENTRY32W_IMAGE_CHARS * 2;
  const image = entry.toString("utf16le", PROCESSENTRY32W_IMAGE_OFFSET, end).split("\0", 1)[0];
  return image || null;
}

function isHandle(value: Handle): value is Pointer | bigint {
  if (value === null) return false;
  const handle = Number(value);
  return Number.isSafeInteger(handle) && handle > 0;
}
