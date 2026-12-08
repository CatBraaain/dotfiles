import type { SessionState } from "../pi-mux-bridge/session-state-tmux.ts";
import { processIdentity, type ResourceRecord, type WorkerSample } from "./samples.ts";

export interface SummaryRow {
  minute: string;
  sessionId: string;
  phase: SessionState;
  image: string | null;
  tool: string | null;
  cpuMs: number | null;
  maxWorkingSetBytes: number | null;
  readBytes: number | null;
  writeBytes: number | null;
}

interface PreviousCounters {
  readonly cpuMs: number | null;
  readonly readBytes: number | null;
  readonly writeBytes: number | null;
}

export interface MinuteSummary {
  readonly minute: string | undefined;
  readonly rows: ReadonlyMap<string, SummaryRow>;
  readonly previous: ReadonlyMap<string, PreviousCounters>;
}

const MINUTE_LENGTH = "YYYY-MM-DDTHH:MM".length;
const NO_COUNTERS: PreviousCounters = { cpuMs: null, readBytes: null, writeBytes: null };

export function emptySummary(): MinuteSummary {
  return { minute: undefined, rows: new Map(), previous: new Map() };
}

export function addSample(
  summary: MinuteSummary,
  sample: WorkerSample,
  records: readonly ResourceRecord[],
): { summary: MinuteSummary; flushed: SummaryRow[] } {
  const minute = new Date(sample.at).toISOString().slice(0, MINUTE_LENGTH);
  const isSameMinute = summary.minute === minute;
  const current = isSameMinute
    ? summary
    : { ...summary, minute, rows: new Map<string, SummaryRow>() };
  return {
    summary: collect(current, minute, sample, records),
    flushed: isSameMinute ? [] : [...summary.rows.values()],
  };
}

export function pendingRows(summary: MinuteSummary): SummaryRow[] {
  return [...summary.rows.values()];
}

function collect(
  base: MinuteSummary,
  minute: string,
  sample: WorkerSample,
  records: readonly ResourceRecord[],
): MinuteSummary {
  const identities = new Map(
    sample.processes.map((process) => [process.pid, processIdentity(process)]),
  );
  const rows = new Map(base.rows);
  const previous = new Map<string, PreviousCounters>();
  for (const record of records) {
    const identity = identities.get(record.pid) ?? null;
    const before = identity === null ? NO_COUNTERS : (base.previous.get(identity) ?? NO_COUNTERS);
    const key = JSON.stringify([record.sessionId, record.phase, record.image, record.tool]);
    rows.set(key, addRecord(rows.get(key), minute, record, before));
    if (identity !== null) previous.set(identity, countersOf(record));
  }
  return { ...base, rows, previous };
}

function addRecord(
  row: SummaryRow | undefined,
  minute: string,
  record: ResourceRecord,
  before: PreviousCounters,
): SummaryRow {
  return {
    minute,
    sessionId: record.sessionId,
    phase: record.phase,
    image: record.image,
    tool: record.tool,
    cpuMs: addDelta(row?.cpuMs ?? null, before.cpuMs, record.cpuMs),
    maxWorkingSetBytes: largestOf(row?.maxWorkingSetBytes ?? null, record.workingSetBytes),
    readBytes: addDelta(row?.readBytes ?? null, before.readBytes, record.readBytes),
    writeBytes: addDelta(row?.writeBytes ?? null, before.writeBytes, record.writeBytes),
  };
}

function addDelta(
  total: number | null,
  previous: number | null,
  current: number | null,
): number | null {
  if (previous === null || current === null) return total;
  const delta = current - previous;
  return Number.isFinite(delta) ? (total ?? 0) + delta : total;
}

function largestOf(currentMax: number | null, value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return currentMax;
  return currentMax === null ? value : Math.max(currentMax, value);
}

function countersOf(record: ResourceRecord): PreviousCounters {
  return { cpuMs: record.cpuMs, readBytes: record.readBytes, writeBytes: record.writeBytes };
}
