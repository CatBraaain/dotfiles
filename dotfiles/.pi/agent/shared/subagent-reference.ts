import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";

export const CHILD_SESSION_CUSTOM_TYPE = "agents.subagent-session";

export interface SubagentSessionReference {
  version: 1;
  invocationId: string;
  sessionId: string;
  fileName: string;
  startedAtMs: number;
  endedAtMs: number;
  toolCallTimings: Array<{
    toolCallId: string;
    startedAtMs?: number;
    endedAtMs?: number;
  }>;
}

type Fields = Record<string, unknown>;
type Run = Pick<
  SubagentSessionReference,
  "sessionId" | "invocationId" | "startedAtMs" | "endedAtMs"
>;
type Source = "runtime" | "archive";

interface Execution {
  result: { sessionId?: string; messages: unknown[]; actions: unknown[] };
  sessionFile?: string;
  startedAtMs?: number;
  endedAtMs?: number;
}

export function createSessionReference(
  execution: Execution,
  invocationId: string,
  branchEntries: unknown[],
): SubagentSessionReference | undefined {
  const { result, sessionFile, startedAtMs, endedAtMs } = execution;
  if (
    !sessionFile ||
    !result.sessionId ||
    startedAtMs === undefined ||
    !Number.isFinite(startedAtMs) ||
    endedAtMs === undefined ||
    !Number.isFinite(endedAtMs) ||
    startedAtMs > endedAtMs
  ) {
    return undefined;
  }

  try {
    if (
      !hasUniqueReferenceRange(branchEntries, sessionFile, invocationId, startedAtMs, endedAtMs)
    ) {
      return undefined;
    }
    const run = { sessionId: result.sessionId, invocationId, startedAtMs, endedAtMs };
    return verifiedReference(sessionFile, run, result.messages, result.actions, "runtime");
  } catch {
    return undefined;
  }
}

export function referenceArchivedResult(
  parentFile: string,
  result: Record<string, unknown>,
  markers: readonly Record<string, unknown>[],
  invocationId: string,
  resultIndex: number,
): SubagentSessionReference {
  const { sessionId, messages, actions } = result;
  if (
    !isNonEmptyString(sessionId) ||
    !isNonEmptyString(invocationId) ||
    result.pending !== false ||
    "sessionReference" in result ||
    !Array.isArray(messages) ||
    messages.length === 0 ||
    !Array.isArray(actions)
  ) {
    throw new Error("incomplete inline result");
  }

  const { run, fileName } = archivedRun(markers, sessionId, invocationId, resultIndex);
  const directory = dirname(parentFile);
  const childDir =
    basename(directory) === "subagents"
      ? directory
      : join(basename(directory) === "archive" ? dirname(directory) : directory, "subagents");
  const child = resolve(childDir, fileName);
  if (child === resolve(parentFile) || dirname(child) !== resolve(childDir)) {
    throw new Error("unsafe child path");
  }
  return verifiedReference(child, run, messages, actions, "archive");
}

interface Marker {
  data: Fields;
  timestamp: unknown;
  index: number;
}

function archivedRun(
  markers: readonly Fields[],
  sessionId: string,
  invocationId: string,
  resultIndex: number,
) {
  const entries = markers.map(({ data, timestamp, index }) => {
    if (!isRecord(data) || typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
      throw new Error("invalid session marker");
    }
    return { data, timestamp, index };
  });
  const matching = entries.filter(({ data }) => data.invocationId === invocationId);
  const [start, end] = matching;
  if (
    matching.length !== 2 ||
    !start ||
    !end ||
    !Number.isSafeInteger(resultIndex) ||
    end.index >= resultIndex
  ) {
    throw new Error("missing or ambiguous session markers");
  }
  const sessionFile = start.data.sessionFile;
  if (!isNonEmptyString(sessionFile)) throw new Error("missing child filename");
  const fileName = win32.basename(sessionFile);
  if (
    !fileName.endsWith(".jsonl") ||
    /[:/\\\0]/.test(fileName) ||
    !sessionFile.endsWith(fileName)
  ) {
    throw new Error("invalid child filename");
  }
  const related = entries.filter(
    ({ data }) =>
      data.invocationId === invocationId ||
      data.sessionId === sessionId ||
      (typeof data.sessionFile === "string" && win32.basename(data.sessionFile) === fileName),
  );
  const run = validateChildRuns(related, sessionId, fileName, invocationId);
  return { run, fileName };
}

function validateChildRuns(
  related: Marker[],
  sessionId: string,
  fileName: string,
  invocationId: string,
): Run {
  let current: Run | undefined;
  const seen = new Set<string>();
  let previousEnd = -1;
  let previousEndMs: number | undefined;
  for (let i = 0; i < related.length; i += 2) {
    const first = related[i]!;
    const last = related[i + 1];
    const id = first.data.invocationId;
    if (
      !last ||
      first.data.phase !== "start" ||
      last.data.phase !== "end" ||
      first.index <= previousEnd ||
      last.index <= first.index ||
      !isNonEmptyString(id) ||
      id !== last.data.invocationId ||
      seen.has(id)
    ) {
      throw new Error("missing or ambiguous session markers");
    }
    if (
      first.data.sessionFile !== last.data.sessionFile ||
      [first, last].some(
        ({ data }) =>
          data.source !== "subagent" ||
          data.sessionId !== sessionId ||
          typeof data.sessionFile !== "string" ||
          win32.basename(data.sessionFile) !== fileName,
      )
    ) {
      throw new Error("inconsistent child identity");
    }
    if ((first.data.startedAtMs === undefined) !== (last.data.endedAtMs === undefined)) {
      throw new Error("inconsistent marker timestamps");
    }
    const startedAtMs = markerTime(first.data.startedAtMs, first.timestamp);
    const endedAtMs = markerTime(last.data.endedAtMs, last.timestamp);
    if (startedAtMs > endedAtMs || (previousEndMs !== undefined && startedAtMs <= previousEndMs)) {
      throw new Error("overlapping or ambiguous child runs");
    }
    if (id === invocationId) current = { invocationId, sessionId, startedAtMs, endedAtMs };
    previousEnd = last.index;
    previousEndMs = endedAtMs;
    seen.add(id);
  }
  if (!current) throw new Error("missing session markers");
  return current;
}

function markerTime(value: unknown, timestamp: unknown): number {
  const time = value === undefined && typeof timestamp === "string" ? Date.parse(timestamp) : value;
  if (typeof time !== "number" || !Number.isSafeInteger(time))
    throw new Error("invalid marker timestamp");
  return time;
}

function verifiedReference(
  sessionFile: string,
  run: Run,
  messages: unknown[],
  actions: unknown[],
  source: Source,
): SubagentSessionReference {
  const recorded = readChildMessages(sessionFile, run, source);
  const equal = source === "archive" ? isDeepStrictEqual : sameJsonValue;
  if (!equal(recorded, messages)) throw new Error("child messages differ");
  const toolCallTimings = validateRecordedActions(recorded, actions, run, source);
  const { invocationId, sessionId, startedAtMs, endedAtMs } = run;
  return {
    version: 1,
    invocationId,
    sessionId,
    fileName: basename(sessionFile),
    startedAtMs,
    endedAtMs,
    toolCallTimings,
  };
}

function readChildMessages(sessionFile: string, run: Run, source: Source): Fields[] {
  let bytes: Buffer;
  try {
    if (
      (source === "archive" && !lstatSync(dirname(sessionFile)).isDirectory()) ||
      !lstatSync(sessionFile).isFile()
    ) {
      throw new Error("unsafe child path");
    }
    bytes = readFileSync(sessionFile);
  } catch {
    throw new Error("missing or unsafe child file");
  }

  let records: unknown[];
  try {
    const text = new TextDecoder("utf-8", { fatal: source === "archive", ignoreBOM: true }).decode(
      bytes,
    );
    records = text
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    throw new Error("invalid child JSONL");
  }
  const [header, ...entries] = records;
  if (
    !isRecord(header) ||
    header.type !== "session" ||
    header.id !== run.sessionId ||
    typeof header.timestamp !== "string" ||
    !Number.isFinite(Date.parse(header.timestamp))
  ) {
    throw new Error("invalid child session header");
  }
  const recorded: Fields[] = [];
  for (const entry of entries) {
    if (
      !isRecord(entry) ||
      typeof entry.type !== "string" ||
      typeof entry.id !== "string" ||
      (source === "archive" && (!entry.id || entry.type === "session")) ||
      !(entry.parentId === null || typeof entry.parentId === "string") ||
      typeof entry.timestamp !== "string"
    ) {
      throw new Error("invalid child session entry");
    }
    const time = Date.parse(entry.timestamp);
    if (!Number.isFinite(time)) throw new Error("invalid child timestamp");
    if (entry.type !== "message" || time < run.startedAtMs || time > run.endedAtMs) continue;
    if (!isRecord(entry.message)) throw new Error("invalid child message");
    recorded.push(entry.message);
  }
  return recorded;
}

function recordedTools(messages: Fields[], source: Source) {
  const recordedToolCalls = new Map<string, { name: string; args: Record<string, unknown> }>();
  const recordedToolResults = new Map<string, Record<string, unknown>>();
  for (const message of messages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (
          source === "archive" &&
          (!isRecord(part) || (part.type === "text" && typeof part.text !== "string"))
        ) {
          throw new Error("invalid assistant content");
        }
        if (!isRecord(part) || part.type !== "toolCall") continue;
        if (
          typeof part.id !== "string" ||
          part.id === "" ||
          typeof part.name !== "string" ||
          !isRecord(part.arguments) ||
          recordedToolCalls.has(part.id)
        ) {
          throw new Error("invalid tool call");
        }
        recordedToolCalls.set(part.id, { name: part.name, args: part.arguments });
      }
    }
    if (message.role === "toolResult") {
      if (
        typeof message.toolCallId !== "string" ||
        message.toolCallId === "" ||
        !Array.isArray(message.content) ||
        (source === "archive" &&
          message.isError !== undefined &&
          typeof message.isError !== "boolean") ||
        recordedToolResults.has(message.toolCallId)
      ) {
        throw new Error("invalid tool result");
      }
      recordedToolResults.set(message.toolCallId, message);
    }
  }
  return { recordedToolCalls, recordedToolResults };
}

const actionKeys = new Set([
  "toolCallId",
  "name",
  "args",
  "startedAt",
  "endedAt",
  "result",
  "isError",
]);
const resultKeys = new Set(["content", "details", "isError"]);

function validateRecordedActions(
  messages: Fields[],
  actions: unknown[],
  run: Run,
  source: Source,
): SubagentSessionReference["toolCallTimings"] {
  const { recordedToolCalls, recordedToolResults } = recordedTools(messages, source);
  if (recordedToolCalls.size !== actions.length || recordedToolResults.size !== actions.length) {
    throw new Error("action count differs");
  }
  const equal = source === "archive" ? isDeepStrictEqual : sameJsonValue;
  return actions.map((action) => {
    if (!isRecord(action) || !isRecord(action.result)) throw new Error("incomplete action");
    const { toolCallId, startedAt, endedAt, result } = action;
    if (
      !isNonEmptyString(toolCallId) ||
      typeof startedAt !== "number" ||
      typeof endedAt !== "number"
    ) {
      throw new Error("incomplete action");
    }
    const call = recordedToolCalls.get(toolCallId);
    const output = recordedToolResults.get(toolCallId);
    if (
      !call ||
      !output ||
      call.name !== action.name ||
      output.toolName !== action.name ||
      !equal(call.args, action.args) ||
      !equal(output.content, result.content) ||
      !equal(output.details, result.details) ||
      (output.isError === true) !== (action.isError === true)
    ) {
      throw new Error("tool call or result differs");
    }
    if (source === "archive") {
      if (
        Object.keys(action).some((key) => !actionKeys.has(key)) ||
        Object.keys(result).some((key) => !resultKeys.has(key)) ||
        typeof action.isError !== "boolean" ||
        (output.isError === true ? result.isError !== true : "isError" in result)
      ) {
        throw new Error("action fields not recoverable from child");
      }
      if (
        !Number.isSafeInteger(startedAt) ||
        !Number.isSafeInteger(endedAt) ||
        startedAt < run.startedAtMs ||
        startedAt > endedAt ||
        endedAt > run.endedAtMs
      ) {
        throw new Error("action outside run");
      }
    }
    recordedToolCalls.delete(toolCallId);
    return { toolCallId, startedAtMs: startedAt, endedAtMs: endedAt };
  });
}

function hasUniqueReferenceRange(
  branchEntries: unknown[],
  sessionFile: string,
  invocationId: string,
  startedAtMs: number,
  endedAtMs: number,
): boolean {
  const ranges = new Map<string, { startedAtMs?: number; endedAtMs?: number }>();
  for (const entry of branchEntries) {
    if (
      !isRecord(entry) ||
      entry.type !== "custom" ||
      entry.customType !== CHILD_SESSION_CUSTOM_TYPE
    ) {
      continue;
    }
    if (!isRecord(entry.data) || entry.data.sessionFile !== sessionFile) continue;
    if (entry.data.invocationId === invocationId) continue;
    if (typeof entry.data.invocationId !== "string") return false;
    const range = ranges.get(entry.data.invocationId) ?? {};
    if (entry.data.phase === "start") {
      if (range.startedAtMs !== undefined || !Number.isFinite(entry.data.startedAtMs)) return false;
      range.startedAtMs = entry.data.startedAtMs as number;
    } else if (entry.data.phase === "end") {
      if (range.endedAtMs !== undefined || !Number.isFinite(entry.data.endedAtMs)) return false;
      range.endedAtMs = entry.data.endedAtMs as number;
    }
    ranges.set(entry.data.invocationId, range);
  }

  for (const range of ranges.values()) {
    if (range.startedAtMs === undefined || range.endedAtMs === undefined) return false;
    const isOverlapping = range.startedAtMs <= endedAtMs && startedAtMs <= range.endedAtMs;
    if (isOverlapping) return false;
  }
  return true;
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}
