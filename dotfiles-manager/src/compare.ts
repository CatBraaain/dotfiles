// Dist/home entry comparison core shared by diff detection and apply
// (spec: SPEC.md §差分検知 の内容比較, §.symlink の解釈, §.executable の解釈).
import { lstat, open, readFile, readlink, stat, type FileHandle } from "node:fs/promises";
import type { EntryKind } from "./path-mapping.ts";
import type { Stats } from "node:fs";

export function comparesExecutableBits(platform: string): boolean {
  return platform === "linux" || platform === "darwin";
}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

// A .symlink entry is a plain file in dist; the target is its content with
// one trailing newline stripped (spec §.symlink の解釈).
export async function readSymlinkTarget(distAbs: string): Promise<string> {
  const rawTarget = await readFile(distAbs, "utf8");
  return rawTarget.endsWith("\n") ? rawTarget.slice(0, -1) : rawTarget;
}

export async function symlinkDiffers(distAbs: string, homeAbs: string): Promise<boolean> {
  return (await readSymlinkTarget(distAbs)) !== (await readlink(homeAbs));
}

function executableDiffers(distExpectsExecutable: boolean, homeStat: { mode: number }): boolean {
  const homeHasOwnerExecute = (homeStat.mode & 0o100) !== 0;
  return distExpectsExecutable !== homeHasOwnerExecute;
}

// One dist/home entry comparison: symlink target for symlinks, normalized
// text or byte content for files, plus the owner execute bit on unix.
export async function entryDiffers(
  distAbs: string,
  homeAbs: string,
  mapping: { kind: EntryKind; isExecutable: boolean },
  homeStat: Pick<Stats, "mode" | "size">,
  platform: string,
): Promise<boolean> {
  if (mapping.kind === "symlink") return symlinkDiffers(distAbs, homeAbs);
  return (
    (await compareFiles(distAbs, homeAbs, homeStat.size)) ||
    (comparesExecutableBits(platform) && executableDiffers(mapping.isExecutable, homeStat))
  );
}

const binaryProbeBytes = 64;
const nulByte = 0;
const chunkBytes = 1024 * 1024;
const largeFileThresholdBytes = 8 * chunkBytes;

export async function compareFiles(
  firstPath: string,
  secondPath: string,
  secondSizeBytes?: number,
): Promise<boolean> {
  const sizeBytes = secondSizeBytes ?? (await stat(secondPath)).size;
  if (sizeBytes >= largeFileThresholdBytes) {
    const differs = await compareFileChunks(firstPath, secondPath);
    if (differs !== undefined) return differs;
  }

  const [first, second] = await Promise.all([readFile(firstPath), readFile(secondPath)]);
  if (first.equals(second)) return false;
  if (hasBinaryPrefix(first, second)) return true;
  const firstText = decodeText(first);
  const secondText = decodeText(second);
  if (firstText !== null && secondText !== null)
    return normalizeText(firstText) !== normalizeText(secondText);
  return true;
}

async function compareFileChunks(
  firstPath: string,
  secondPath: string,
): Promise<boolean | undefined> {
  await using firstFile = await open(firstPath);
  await using secondFile = await open(secondPath);
  const firstBuffer = Buffer.allocUnsafe(chunkBytes);
  const secondBuffer = Buffer.allocUnsafe(chunkBytes);
  let hasNulInPrefix = false;
  for (let position = 0; ; position += chunkBytes) {
    const [first, second] = await Promise.all([
      readFileChunk(firstFile, firstBuffer, position),
      readFileChunk(secondFile, secondBuffer, position),
    ]);
    if (position === 0) hasNulInPrefix = hasBinaryPrefix(first, second);
    if (!first.equals(second)) return hasNulInPrefix ? true : undefined;
    if (first.length < chunkBytes) return false;
  }
}

async function readFileChunk(file: FileHandle, buffer: Buffer, position: number): Promise<Buffer> {
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(
      buffer,
      length,
      buffer.length - length,
      position + length,
    );
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return buffer.subarray(0, length);
}

function hasBinaryPrefix(first: Buffer, second: Buffer): boolean {
  return (
    first.subarray(0, binaryProbeBytes).includes(nulByte) ||
    second.subarray(0, binaryProbeBytes).includes(nulByte)
  );
}

function decodeText(bytes: Uint8Array): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

// spec §差分検知: strip CR before comparing (CRLF == LF), then ignore one
// trailing newline for text files.
function normalizeText(text: string): string {
  const withoutCarriageReturns = text.replaceAll("\r", "");
  return withoutCarriageReturns.endsWith("\n")
    ? withoutCarriageReturns.slice(0, -1)
    : withoutCarriageReturns;
}
