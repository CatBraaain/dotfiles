import { posix, win32 } from "node:path";
import {
  CHILD_SESSION_CUSTOM_TYPE,
  referenceArchivedResult,
} from "../../../../.pi/agent/shared/subagent-reference";
import { errorMessage, isRecord, SESSION_ID_PATTERN } from "./session-model";

type Fields = Record<string, unknown>;
type Line = { index: number; start: number; end: number };
type Changes = { images: number; references: number; skipped: Map<string, number> };

function skip(changes: Changes, reason: string) {
  changes.skipped.set(reason, (changes.skipped.get(reason) ?? 0) + 1);
}

function imagePath(args: unknown): string | undefined {
  const path = isRecord(args) ? args.path : undefined;
  if (typeof path !== "string" || /[\0\r\n]/.test(path)) return;
  if (posix.isAbsolute(path) || (win32.isAbsolute(path) && win32.parse(path).root.length > 1))
    return path;
}

class MessageIndex {
  readonly reads = new Map<string, string | undefined>();
  readonly results = new Set<string>();
  readonly duplicates = new Set<string>();

  add(message: Fields) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!isRecord(part) || part.type !== "toolCall" || typeof part.id !== "string" || !part.id)
          continue;
        const uniqueRead =
          part.name === "read" && !this.reads.has(part.id) && !this.results.has(part.id);
        this.reads.set(part.id, uniqueRead ? imagePath(part.arguments) : undefined);
      }
    }
    if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      if (this.results.has(message.toolCallId)) this.duplicates.add(message.toolCallId);
      this.results.add(message.toolCallId);
    }
  }

  readPath(message: Fields) {
    const id = message.toolCallId;
    if (
      message.role === "toolResult" &&
      message.toolName === "read" &&
      typeof id === "string" &&
      !this.duplicates.has(id)
    )
      return this.reads.get(id);
  }
}

function replaceImages(output: Fields, path: string | undefined, changes: Changes) {
  if (!Array.isArray(output.content)) return;
  const conflictingPath = output.content.some(
    (part) =>
      isRecord(part) &&
      part.type === "text" &&
      typeof part.text === "string" &&
      part.text.startsWith("Read image file ") &&
      !part.text.startsWith(`Read image file ${path} [`),
  );
  for (const [index, part] of output.content.entries()) {
    if (!isRecord(part) || part.type !== "image") continue;
    if (!path || conflictingPath || (output.isError !== undefined && output.isError !== false)) {
      skip(changes, "image without a unique successful read and absolute path");
    } else if (
      typeof part.data !== "string" ||
      typeof part.mimeType !== "string" ||
      Object.keys(part).some((key) => !["type", "data", "mimeType"].includes(key))
    ) {
      skip(changes, "unsupported image fields");
    } else {
      output.content[index] = { type: "text", text: "[Image omitted: archived session.]" };
      changes.images++;
    }
  }
}

function inlineResults(details: unknown): unknown[] {
  return isRecord(details) && Array.isArray(details.results) ? details.results : [];
}

function compactInlineImages(details: unknown, changes: Changes) {
  for (const result of inlineResults(details)) {
    if (!isRecord(result) || "sessionReference" in result) continue;
    if (Array.isArray(result.messages)) {
      const messages = result.messages.filter(isRecord);
      const calls = new MessageIndex();
      for (const message of messages) calls.add(message);
      for (const message of messages) compactMessageImages(message, calls, changes);
    }
    if (!Array.isArray(result.actions)) continue;
    for (const action of result.actions) {
      if (!isRecord(action) || !isRecord(action.result)) continue;
      const path = action.name === "read" && !action.isError ? imagePath(action.args) : undefined;
      replaceImages(action.result, path, changes);
      if (action.name === "subagent") compactInlineImages(action.result.details, changes);
    }
  }
}

function compactMessageImages(message: Fields, calls: MessageIndex, changes: Changes) {
  replaceImages(message, calls.readPath(message), changes);
  if (message.role === "toolResult" && message.toolName === "subagent")
    compactInlineImages(message.details, changes);
}

function compactSubagent(
  file: string,
  message: Fields,
  calls: MessageIndex,
  markers: Fields[],
  index: number,
  changes: Changes,
) {
  const results = inlineResults(message.details);
  if (
    !results.some(
      (result) =>
        isRecord(result) &&
        !("sessionReference" in result) &&
        ("messages" in result || "actions" in result),
    )
  )
    return;
  const result = results[0];
  if (results.length !== 1 || !isRecord(result)) return skip(changes, "multiple subagent results");
  const id = message.toolCallId;
  if (typeof id !== "string" || !id || calls.duplicates.has(id))
    return skip(changes, "missing or duplicate subagent result ID");
  try {
    result.sessionReference = referenceArchivedResult(file, result, markers, id, index);
    delete result.messages;
    delete result.actions;
    changes.references++;
  } catch (error) {
    skip(changes, errorMessage(error));
  }
}

function* records(bytes: Buffer) {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let start = 0, index = 0; start < bytes.length; index++) {
    const newline = bytes.indexOf(10, start);
    const stop = newline < 0 ? bytes.length : newline;
    const end = bytes[stop - 1] === 13 ? stop - 1 : stop;
    const line = decoder.decode(bytes.subarray(start, end));
    if (line.trim()) {
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        throw new Error(`Invalid JSON at line ${index + 1}`);
      }
      if (
        !isRecord(entry) ||
        typeof entry.type !== "string" ||
        typeof entry.id !== "string" ||
        !entry.id ||
        typeof entry.timestamp !== "string" ||
        !Number.isFinite(Date.parse(entry.timestamp))
      )
        throw new Error(`Invalid session record at line ${index + 1}`);
      yield { entry, index, start, end };
    }
    start = stop + 1;
  }
}

export function planArchive(file: string, original: Buffer, protectedIds: ReadonlySet<string>) {
  const calls = new MessageIndex();
  const markers: Fields[] = [];
  const candidates: Line[] = [];
  let id: string | undefined;
  for (const { entry, index, start, end } of records(original)) {
    if (!id) {
      if (
        entry.type !== "session" ||
        typeof entry.id !== "string" ||
        !SESSION_ID_PATTERN.test(entry.id)
      )
        throw new Error("Invalid session header");
      id = entry.id;
      if (protectedIds.has(id)) return;
      continue;
    }
    if (
      entry.type === "session" ||
      !(entry.parentId === null || typeof entry.parentId === "string")
    )
      throw new Error(`Invalid session entry at line ${index + 1}`);
    if (entry.type === "custom" && entry.customType === CHILD_SESSION_CUSTOM_TYPE)
      markers.push({ data: entry.data, timestamp: entry.timestamp, index });
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (!isRecord(message)) throw new Error(`Invalid message at line ${index + 1}`);
    calls.add(message);
    if (
      (message.role === "toolResult" && message.toolName === "subagent") ||
      (Array.isArray(message.content) &&
        message.content.some((part) => isRecord(part) && part.type === "image"))
    )
      candidates.push({ index, start, end });
  }
  if (!id) throw new Error("Missing session header");

  const changes: Changes = { images: 0, references: 0, skipped: new Map() };
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const { index, start, end } of candidates) {
    const entry = JSON.parse(original.toString("utf8", start, end));
    const before = changes.images + changes.references;
    if (entry.message.role === "toolResult" && entry.message.toolName === "subagent")
      compactSubagent(file, entry.message, calls, markers, index, changes);
    compactMessageImages(entry.message, calls, changes);
    if (before === changes.images + changes.references) continue;
    chunks.push(original.subarray(offset, start), Buffer.from(JSON.stringify(entry)));
    offset = end;
  }
  const output = offset ? Buffer.concat([...chunks, original.subarray(offset)]) : undefined;
  return { id, output, ...changes };
}
