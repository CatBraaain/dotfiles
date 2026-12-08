import type { ChildLaunch } from "../agents/child-launch.ts";
import type { SessionState } from "../pi-mux-bridge/session-state-tmux.ts";

export interface ProcessRow {
  pid: number;
  parentPid: number | null;
  image: string | null;
  startedAt: string | null;
  creationTime: string | null;
  cpuMs: number | null;
  workingSetBytes: number | null;
  readBytes: number | null;
  writeBytes: number | null;
}

export interface WorkerSample {
  at: string;
  processes: ProcessRow[];
}

export interface ObservedSession {
  sessionId: string;
  phase: SessionState;
}

export interface ResourceRecord {
  at: string;
  sessionId: string;
  phase: SessionState;
  pid: number;
  startedAt: string | null;
  image: string | null;
  parentPid: number | null;
  cpuMs: number | null;
  workingSetBytes: number | null;
  readBytes: number | null;
  writeBytes: number | null;
  tool: string | null;
  invocationId: string | null;
}

export interface InvocationAssignments {
  readonly launches: readonly ChildLaunch[];
  readonly invocations: ReadonlyMap<string, ChildLaunch>;
}

export function emptyAssignments(): InvocationAssignments {
  return { launches: [], invocations: new Map() };
}

export function processIdentity(row: Pick<ProcessRow, "pid" | "creationTime">): string | null {
  return row.creationTime === null ? null : `${row.pid}@${row.creationTime}`;
}

export function parseWorkerSample(line: string): WorkerSample | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.at !== "string" || !Array.isArray(value.processes))
    return null;
  const processes = value.processes.map(parseProcessRow);
  return processes.every((row) => row !== null) ? { at: value.at, processes } : null;
}

export function buildRecords(
  sample: WorkerSample,
  session: ObservedSession,
  assignments: InvocationAssignments,
): { records: ResourceRecord[]; assignments: InvocationAssignments } {
  const rows = sample.processes;
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const invocations = new Map(assignments.invocations);
  const launches: ChildLaunch[] = [];
  const matchedByIdentity = new Map<string, ChildLaunch[]>();
  for (const launch of assignments.launches) {
    const outcome = matchLaunch(launch, byPid);
    if (outcome.kind === "pending") launches.push(launch);
    else if (outcome.kind === "matched")
      matchedByIdentity.set(outcome.identity, [
        ...(matchedByIdentity.get(outcome.identity) ?? []),
        launch,
      ]);
  }
  for (const [identity, matched] of matchedByIdentity) {
    const assigned = invocations.get(identity);
    const claims = assigned === undefined ? matched : [assigned, ...matched];
    const invocationIds = new Set(claims.map((claim) => claim.invocationId));
    if (invocationIds.size === 1) invocations.set(identity, claims[0]!);
    else invocations.delete(identity);
  }
  for (const [identity, launch] of invocations) {
    const row = byPid.get(launch.childPid);
    const isSameEntityOrUnreadable =
      row !== undefined && (row.creationTime === null || processIdentity(row) === identity);
    if (!isSameEntityOrUnreadable) invocations.delete(identity);
  }

  const records = rows.map((row) => {
    const launch = nearestLaunch(row, byPid, invocations);
    return {
      at: sample.at,
      sessionId: session.sessionId,
      phase: session.phase,
      pid: row.pid,
      startedAt: row.startedAt,
      image: row.image,
      parentPid: row.parentPid,
      cpuMs: row.cpuMs,
      workingSetBytes: row.workingSetBytes,
      readBytes: row.readBytes,
      writeBytes: row.writeBytes,
      tool: launch?.toolName ?? null,
      invocationId: launch?.invocationId ?? null,
    };
  });
  return { records, assignments: { launches, invocations } };
}

type LaunchMatch =
  | { kind: "pending" }
  | { kind: "discarded" }
  | { kind: "matched"; identity: string };

function matchLaunch(launch: ChildLaunch, byPid: ReadonlyMap<number, ProcessRow>): LaunchMatch {
  const row = byPid.get(launch.childPid);
  if (row === undefined) return { kind: "pending" };
  const launcher = byPid.get(launch.launcherPid);
  if (launcher === undefined || row.parentPid !== launch.launcherPid) return { kind: "discarded" };
  if (row.startedAt !== null && Date.parse(row.startedAt) > launch.launchedAt)
    return { kind: "discarded" };
  const isReusedPid =
    launch.creationTime !== undefined &&
    row.creationTime !== null &&
    launch.creationTime !== row.creationTime;
  if (isReusedPid) return { kind: "discarded" };
  const identity = processIdentity(row);
  return identity === null ? { kind: "pending" } : { kind: "matched", identity };
}

function nearestLaunch(
  row: ProcessRow,
  byPid: ReadonlyMap<number, ProcessRow>,
  invocations: ReadonlyMap<string, ChildLaunch>,
): ChildLaunch | null {
  const visited = new Set<number>();
  let current: ProcessRow | undefined = row;
  while (current !== undefined && !visited.has(current.pid)) {
    visited.add(current.pid);
    const identity = processIdentity(current);
    const launch = identity === null ? undefined : invocations.get(identity);
    if (launch !== undefined) return launch;
    current = current.parentPid === null ? undefined : byPid.get(current.parentPid);
  }
  return null;
}

function parseProcessRow(value: unknown): ProcessRow | null {
  if (!isRecord(value) || !isPid(value.pid)) return null;
  const nullableNumber = (field: unknown) => (typeof field === "number" ? field : null);
  return {
    pid: value.pid,
    parentPid: isPid(value.parentPid) ? value.parentPid : null,
    image: typeof value.image === "string" ? value.image : null,
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    creationTime: typeof value.creationTime === "string" ? value.creationTime : null,
    cpuMs: nullableNumber(value.cpuMs),
    workingSetBytes: nullableNumber(value.workingSetBytes),
    readBytes: nullableNumber(value.readBytes),
    writeBytes: nullableNumber(value.writeBytes),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPid(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}
