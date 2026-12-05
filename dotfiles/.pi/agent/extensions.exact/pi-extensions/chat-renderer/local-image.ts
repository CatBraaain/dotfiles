import { constants } from "node:fs";
import { open, readlink, type FileHandle } from "node:fs/promises";
import { posix } from "node:path";
import { getImageDimensions } from "@earendil-works/pi-tui";
import type { WASMagic } from "wasmagic";

const LINUX_O_PATH = 0o10000000;
const PIN = LINUX_O_PATH | constants.O_NOFOLLOW;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_DIMENSION = 16384;
const MAX_PIXELS = 16 * 1024 * 1024;
const supported = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
let detector: Promise<WASMagic> | undefined;

function localPath(path: string): boolean {
  return (
    posix.isAbsolute(path) &&
    !path.startsWith("//") &&
    !path.includes("\0") &&
    !/[\\:]/u.test(path) &&
    !path.split("/").includes("..")
  );
}

function fdPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

async function readPinnedImage(path: string, signal: AbortSignal): Promise<Buffer | undefined> {
  const expected = Buffer.from(path);
  const pinned = await open(path, PIN);
  try {
    const target = fdPath(pinned);
    const before = await pinned.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size <= 0n ||
      before.size > MAX_BYTES ||
      !(await readlink(target, { encoding: "buffer" })).equals(expected)
    )
      return;

    signal.throwIfAborted();
    const file = await open(target, constants.O_RDONLY);
    try {
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        signal.throwIfAborted();
        const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
        if (!bytesRead) return;
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (
        after.nlink !== 1n ||
        after.size !== before.size ||
        after.ctimeNs !== before.ctimeNs ||
        !(await readlink(target, { encoding: "buffer" })).equals(expected)
      )
        return;
      return bytes;
    } finally {
      await file.close();
    }
  } finally {
    await pinned.close();
  }
}

export function localImagePath(path: string) {
  if (
    process.platform !== "linux" ||
    !["x64", "arm64"].includes(process.arch) ||
    !localPath(path) ||
    path.endsWith("/")
  )
    return;
  return posix.resolve(path);
}

export async function readLocalImage(
  path: string,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string } | undefined> {
  if (signal.aborted) return;
  const target = localImagePath(path);
  if (!target) return;
  try {
    const bytes = await readPinnedImage(target, signal);
    if (!bytes || signal.aborted) return;
    const magic = await (detector ??= import("wasmagic").then(({ WASMagic }) => WASMagic.create()));
    signal.throwIfAborted();
    const mimeType = magic.detect(bytes);
    if (!supported.has(mimeType)) return;
    const dimensions = getImageDimensions(bytes.toString("base64"), mimeType);
    if (
      !dimensions ||
      Math.min(dimensions.widthPx, dimensions.heightPx) <= 0 ||
      Math.max(dimensions.widthPx, dimensions.heightPx) > MAX_DIMENSION ||
      dimensions.widthPx * dimensions.heightPx > MAX_PIXELS
    )
      return;
    return { bytes, mimeType };
  } catch {
    return undefined;
  }
}
