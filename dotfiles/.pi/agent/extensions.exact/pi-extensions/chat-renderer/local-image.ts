import { constants } from "node:fs";
import { open, readFile, readlink, type FileHandle } from "node:fs/promises";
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

async function mountId(handle: FileHandle): Promise<string | undefined> {
  const info = await readFile(`/proc/self/fdinfo/${handle.fd}`, "utf8");
  return /^mnt_id:\s*(\d+)$/m.exec(info)?.[1];
}

async function readPinnedImage(
  root: string,
  path: string,
  parts: string[],
  signal: AbortSignal,
): Promise<Buffer | undefined> {
  let pinned = await open(root, PIN | constants.O_DIRECTORY);
  try {
    const rootMount = await mountId(pinned);
    if (
      !rootMount ||
      !(await readlink(fdPath(pinned), { encoding: "buffer" })).equals(Buffer.from(root))
    )
      return;
    for (const [index, part] of parts.entries()) {
      signal.throwIfAborted();
      const flags = index === parts.length - 1 ? PIN : PIN | constants.O_DIRECTORY;
      const child = await open(`${fdPath(pinned)}/${part}`, flags);
      await pinned.close();
      pinned = child;
    }

    const target = fdPath(pinned);
    const expected = Buffer.from(path);
    const before = await pinned.stat({ bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size <= 0n ||
      before.size > MAX_BYTES ||
      (await mountId(pinned)) !== rootMount ||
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

export function localImagePath(root: string | undefined, path: string) {
  if (
    process.platform !== "linux" ||
    !["x64", "arm64"].includes(process.arch) ||
    !root ||
    !localPath(root) ||
    !localPath(path) ||
    path.endsWith("/")
  )
    return;
  const directory = posix.resolve(root);
  const target = posix.resolve(path);
  const relative = posix.relative(directory, target);
  if (!relative || relative === ".." || relative.startsWith("../")) return;
  return { directory, target, parts: relative.split("/") };
}

export async function readLocalImage(
  root: string | undefined,
  path: string,
  signal: AbortSignal,
): Promise<{ bytes: Buffer; mimeType: string } | undefined> {
  if (signal.aborted) return;
  const candidate = localImagePath(root, path);
  if (!candidate) return;
  const { directory, target, parts } = candidate;
  try {
    const bytes = await readPinnedImage(directory, target, parts, signal);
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
