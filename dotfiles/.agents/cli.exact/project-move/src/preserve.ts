import * as fs from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { dlopen, ptr } from "bun:ffi";

interface StringSpan {
  start: number;
  end: number;
}

export interface SessionHeader {
  id: string;
  cwd: string;
  parentSession?: string;
  text: string;
  tail: Buffer;
  fields: Fields;
}

export function readHeader(
  bytes: Buffer,
  path: string,
  kind: "source" | "existing",
): SessionHeader {
  const newline = bytes.indexOf(LINE_FEED);
  const lineEnd = newline < 0 ? bytes.length : newline;
  const headerEnd =
    lineEnd > 0 && bytes[lineEnd - 1] === 13 && newline >= 0 ? lineEnd - 1 : lineEnd;
  const raw = bytes.subarray(0, headerEnd);
  if (raw[0] === 239 && raw[1] === 187 && raw[2] === 191) {
    throw new Error(`BOM in session header: ${JSON.stringify(path)}`);
  }
  const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected a session header object: ${JSON.stringify(path)}`);
  }
  const fields = parsed as Record<string, unknown>;
  const { root } = collectFields(text, path, kind);
  if (
    fields.type !== "session" ||
    typeof fields.id !== "string" ||
    fields.id.length === 0 ||
    typeof fields.cwd !== "string" ||
    !isAbsolute(fields.cwd)
  ) {
    throw new Error(`Invalid type, id or cwd: ${JSON.stringify(path)}`);
  }
  if (kind === "source") {
    if (typeof fields.timestamp !== "string" || fields.timestamp.length === 0) {
      throw new Error(`Invalid timestamp: ${JSON.stringify(path)}`);
    }
    if (Object.hasOwn(fields, "version") && ![1, 2, 3].includes(fields.version as number)) {
      throw new Error(`Unsupported session version: ${JSON.stringify(path)}`);
    }
    if (
      Object.hasOwn(fields, "parentSession") &&
      (typeof fields.parentSession !== "string" || !isAbsolute(fields.parentSession))
    ) {
      throw new Error(`Invalid parentSession: ${JSON.stringify(path)}`);
    }
  }
  return {
    id: fields.id,
    cwd: fields.cwd,
    parentSession: kind === "source" ? (fields.parentSession as string | undefined) : undefined,
    text,
    tail: bytes.subarray(headerEnd),
    fields: root,
  };
}

interface Field {
  key: string;
  span?: StringSpan;
}

type Fields = Map<string, Field[]>;

function collectFields(text: string, path: string, kind: "source" | "existing" | "reference") {
  const root: Fields = new Map();
  const records: Fields[] = [];
  const stack: { field?: Field; fields?: Fields }[] = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]/g)) {
    const literal = token[0];
    const top = stack.at(-1);
    if (literal === "{" || literal === "[") {
      const fields = stack.length === 0 ? root : new Map<string, Field[]>();
      if (
        kind === "reference" &&
        stack.length === 1 &&
        top?.field?.key === "data" &&
        literal === "{"
      ) {
        records.push(fields);
      }
      stack.push(literal === "{" ? { fields } : {});
    } else if (literal === "}" || literal === "]") {
      stack.pop();
    } else if (literal === "," && top?.fields) {
      top.field = undefined;
    } else if (literal.startsWith('"') && top?.fields) {
      if (top.field) {
        top.field.span = { start: token.index, end: token.index + literal.length };
        continue;
      }
      const key: string = JSON.parse(literal);
      const isChecked =
        kind === "source" ||
        (kind === "existing" && stack.length === 1 && ["type", "id", "cwd"].includes(key));
      const occurrences = top.fields.get(key) ?? [];
      if (isChecked && occurrences.length > 0) {
        throw new Error(`Duplicate header key ${JSON.stringify(key)}: ${JSON.stringify(path)}`);
      }
      top.field = { key };
      occurrences.push(top.field);
      top.fields.set(key, occurrences);
    }
  }
  return { root, records };
}

interface SessionMove {
  oldCwd: string;
  newCwd: string;
  mapping: Map<string, string>;
  sourceChildren: string;
  childFiles: Map<string, string>;
}

export function rewriteSession(header: SessionHeader, path: string, move: SessionMove) {
  const replacements = new Map<string, string>();
  if (resolve(header.cwd) === move.oldCwd) replacements.set("cwd", move.newCwd);
  if (header.parentSession !== undefined) {
    const destination = move.mapping.get(resolve(header.parentSession));
    if (destination !== undefined) replacements.set("parentSession", destination);
  }
  const text = replaceStrings(header.text, header.fields, replacements);

  const chunks: Buffer[] = [Buffer.from(text)];
  let subagentReferencesChanged = 0;
  const { tail } = header;
  let unchangedStart = 0;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const firstNewline = tail.indexOf(LINE_FEED);
  let start = firstNewline + 1;
  let lineNumber = 2;
  while (move.childFiles.size > 0 && start < tail.length) {
    const newline = tail.indexOf(LINE_FEED, start);
    const end = newline < 0 ? tail.length : newline;
    const line = readObjectLine(tail.subarray(start, end), decoder);
    if (line !== undefined) {
      const updated = rewriteReference(line, move, path, lineNumber);
      if (updated !== line) {
        chunks.push(tail.subarray(unchangedStart, start), Buffer.from(updated));
        unchangedStart = end;
        subagentReferencesChanged++;
      }
    }
    start = end + 1;
    lineNumber++;
  }
  chunks.push(tail.subarray(unchangedStart));
  return { bytes: Buffer.concat(chunks), subagentReferencesChanged };
}

const LINE_FEED = 0x0a;
const SUBAGENT_RECORD = "agents.subagent-session";

function readObjectLine(bytes: Buffer, decoder: TextDecoder): string | undefined {
  if (!bytes.includes(SUBAGENT_RECORD) && !bytes.includes("\\u")) return;
  try {
    const text = decoder.decode(bytes);
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) return text;
  } catch {
    return;
  }
}

function rewriteReference(text: string, move: SessionMove, path: string, lineNumber: number) {
  const { root, records } = collectFields(text, path, "reference");
  function values(fields: Fields, key: string): (string | undefined)[] {
    return (fields.get(key) ?? []).map(
      ({ span }) => span && JSON.parse(text.slice(span.start, span.end)),
    );
  }
  const types = values(root, "type");
  const customTypes = values(root, "customType");
  if (!types.includes("custom") || !customTypes.includes(SUBAGENT_RECORD)) return text;

  function ambiguous(key: string): never {
    throw new Error(
      `Ambiguous duplicate subagent reference key ${JSON.stringify(key)}: ${JSON.stringify(path)} line ${lineNumber}`,
    );
  }

  for (const fields of records) {
    const replacements = new Map<string, string>();
    function replacePath(key: string, destination: (source: string) => string | undefined) {
      const paths = values(fields, key);
      for (const original of paths) {
        if (!original || !isAbsolute(original)) continue;
        const source = resolve(original);
        const target = destination(source);
        if (!target) continue;
        if (paths.length > 1) ambiguous(key);
        if (original !== target) replacements.set(key, target);
        return { source, target };
      }
    }

    const file = replacePath("sessionFile", (source) => {
      if (dirname(source) === move.sourceChildren) return move.mapping.get(source);
      const ids = values(fields, "sessionId");
      const child = join(move.sourceChildren, basename(source));
      const matches = ids.filter((id) => id && move.childFiles.get(id) === child);
      if (matches.length === 0) return;
      if (matches.length !== ids.length) ambiguous("sessionId");
      return move.mapping.get(child);
    });
    let directory: string | undefined;
    if (file) {
      directory = replacePath("sessionDir", (source) =>
        source === dirname(file.source) ? dirname(file.target) : undefined,
      )?.source;
      replacePath("cwd", (source) => (source === move.oldCwd ? move.newCwd : undefined));
    }
    replacePath("resumedFrom", (source) => {
      if (dirname(source) === move.sourceChildren) return move.mapping.get(source);
      if (dirname(source) === directory)
        return move.mapping.get(join(move.sourceChildren, basename(source)));
    });
    if (!replacements.size) continue;
    if (types.some((type) => type !== "custom")) ambiguous("type");
    if (customTypes.some((type) => type !== SUBAGENT_RECORD)) ambiguous("customType");
    if (root.get("data")!.length > 1) ambiguous("data");
    return replaceStrings(text, fields, replacements);
  }
  return text;
}

function replaceStrings(
  original: string,
  fields: Fields,
  replacements: Map<string, string>,
): string {
  const edits = [...replacements]
    .map(([key, replacement]) => {
      const span = fields.get(key)?.[0]?.span;
      if (!span) throw new Error(`Missing string span for ${key}`);
      return { ...span, replacement: JSON.stringify(replacement) };
    })
    .sort((left, right) => right.start - left.start);
  let text = original;
  for (const edit of edits) {
    text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
  }
  return text;
}

const NANOSECONDS_PER_SECOND = 1_000_000_000n;
const WINDOWS_TICK_NS = 100n;
const WINDOWS_EPOCH_OFFSET_TICKS = 116_444_736_000_000_000n;
const INVALID_HANDLE_VALUE = 0xffff_ffff_ffff_ffffn;
const FILE_WRITE_ATTRIBUTES = 0x100;
const FILE_SHARE_ALL = 0x7;
const OPEN_EXISTING = 3;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x0020_0000;

export function preserveMtime(fd: number, original: fs.BigIntStats, path: string): void {
  fs.futimesSync(fd, Number(original.atimeNs) / 1e9, Number(original.mtimeNs) / 1e9);
  if (hasPreservedMtime(fd, original)) return;
  if (process.platform === "win32") setFileTime(path, original);
  else futimens(fd, original, path);
  if (!hasPreservedMtime(fd, original))
    throw new Error(`Cannot preserve mtime precision: ${JSON.stringify(path)}`);
}

function hasPreservedMtime(fd: number, original: fs.BigIntStats): boolean {
  return fs.fstatSync(fd, { bigint: true }).mtimeNs === original.mtimeNs;
}

function futimens(fd: number, original: fs.BigIntStats, path: string): void {
  const library = process.platform === "linux" ? "libc.so.6" : "/usr/lib/libSystem.B.dylib";
  const native = dlopen(library, { futimens: { args: ["i32", "ptr"], returns: "i32" } });
  try {
    const times = new BigInt64Array([...timespec(original.atimeNs), ...timespec(original.mtimeNs)]);
    if (native.symbols.futimens(fd, ptr(times)) !== 0)
      throw new Error(`futimens failed: ${JSON.stringify(path)}`);
  } finally {
    native.close();
  }
}

function setFileTime(path: string, original: fs.BigIntStats): void {
  const kernel32 = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    GetLastError: { args: [], returns: "u32" },
    SetFileTime: { args: ["u64", "ptr", "ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
  });
  try {
    const name = Buffer.from(`${extendedLengthPath(path)}\0`, "utf16le");
    const handle = kernel32.symbols.CreateFileW(
      ptr(name),
      FILE_WRITE_ATTRIBUTES,
      FILE_SHARE_ALL,
      null,
      OPEN_EXISTING,
      FILE_FLAG_OPEN_REPARSE_POINT,
      null,
    );
    if (handle === INVALID_HANDLE_VALUE) {
      const error = kernel32.symbols.GetLastError();
      throw new Error(`CreateFileW failed with Win32 error ${error}: ${JSON.stringify(path)}`);
    }
    try {
      const accessTime = fileTime(original.atimeNs);
      const writeTime = fileTime(original.mtimeNs);
      if (kernel32.symbols.SetFileTime(handle, null, ptr(accessTime), ptr(writeTime)) === 0) {
        const error = kernel32.symbols.GetLastError();
        throw new Error(`SetFileTime failed with Win32 error ${error}: ${JSON.stringify(path)}`);
      }
    } finally {
      kernel32.symbols.CloseHandle(handle);
    }
  } finally {
    kernel32.close();
  }
}

function fileTime(nanoseconds: bigint): Uint32Array {
  const ticks = nanoseconds / WINDOWS_TICK_NS + WINDOWS_EPOCH_OFFSET_TICKS;
  return new Uint32Array([Number(ticks & 0xffff_ffffn), Number(ticks >> 32n)]);
}

function extendedLengthPath(path: string): string {
  const native = path.replace(/\//g, "\\");
  if (native.startsWith("\\\\?\\")) return native;
  if (native.startsWith("\\\\")) return `\\\\?\\UNC\\${native.slice(2)}`;
  return `\\\\?\\${native}`;
}

function timespec(ns: bigint): [bigint, bigint] {
  const fraction =
    ((ns % NANOSECONDS_PER_SECOND) + NANOSECONDS_PER_SECOND) % NANOSECONDS_PER_SECOND;
  return [(ns - fraction) / NANOSECONDS_PER_SECOND, fraction];
}
