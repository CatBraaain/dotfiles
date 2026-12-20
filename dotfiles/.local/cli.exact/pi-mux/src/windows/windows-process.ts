import { dlopen, ptr } from "bun:ffi";
export type WindowsProcessIdentity = { pid: number; creationTime: string };
type ProcessUnavailable = { state: "ended" } | { state: "unknown" };
type ProcessObservation<T> = { state: "live"; process: T } | ProcessUnavailable;
export type WindowsProcessObservation =
  | { state: "live"; identity: WindowsProcessIdentity }
  | ProcessUnavailable;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const SYNCHRONIZE = 0x100000;
const ERROR_INVALID_PARAMETER = 87;
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 258;
const UINT32_MAX = 0xffffffff;
const symbols = {
  OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
  CloseHandle: { args: ["ptr"], returns: "i32" },
  GetProcessTimes: { args: ["ptr", "ptr", "ptr", "ptr", "ptr"], returns: "i32" },
  WaitForSingleObject: { args: ["ptr", "u32"], returns: "u32" },
  GetLastError: { args: [], returns: "u32" },
} as const;
function loadKernel() {
  return dlopen("kernel32.dll", symbols).symbols;
}

type Kernel = ReturnType<typeof loadKernel>;
type ProcessHandle = NonNullable<ReturnType<Kernel["OpenProcess"]>>;
let kernel: Kernel | undefined;
export function inspectWindowsProcess(pid: number): WindowsProcessObservation {
  const observation = readLiveProcess(pid, readCreationTime);
  if (observation.state !== "live") return observation;
  return { state: "live", identity: { pid, creationTime: observation.process.toString() } };
}

function readLiveProcess<T>(
  pid: number,
  read: (api: Kernel, handle: ProcessHandle) => T | undefined,
): ProcessObservation<T> {
  if (process.platform !== "win32" || !isWindowsPid(pid)) return { state: "unknown" };
  const api = (kernel ??= loadKernel());
  const handle = api.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
  if (!handle)
    return { state: api.GetLastError() === ERROR_INVALID_PARAMETER ? "ended" : "unknown" };
  try {
    const observation = read(api, handle);
    const state = api.WaitForSingleObject(handle, 0);
    if (state === WAIT_OBJECT_0) return { state: "ended" };
    if (observation === undefined || state !== WAIT_TIMEOUT) return { state: "unknown" };
    return { state: "live", process: observation };
  } finally {
    api.CloseHandle(handle);
  }
}

function readCreationTime(api: Kernel, handle: ProcessHandle): bigint | undefined {
  const times = Buffer.alloc(32);
  const ok = api.GetProcessTimes(handle, ptr(times), ptr(times, 8), ptr(times, 16), ptr(times, 24));
  const creationTime = times.readBigUInt64LE();
  return ok && creationTime > 0n ? creationTime : undefined;
}

function isWindowsPid(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= UINT32_MAX;
}
