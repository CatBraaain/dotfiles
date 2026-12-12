import { constants, statSync } from "node:fs";
import { open, stat, type FileHandle } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import type { WASMagic } from "wasmagic";
import type { AgentToolResult, ReadToolInput } from "@earendil-works/pi-coding-agent";
import type { ToolRequest } from "../guardrails/config.ts";

type PiTools = typeof import("@earendil-works/pi-coding-agent");

const DETECTION_MAX_BYTES = 7 * 1024 * 1024;
let detector: Promise<WASMagic> | undefined;

async function detectOpenFileMimeType(file: FileHandle, size: bigint): Promise<string | null> {
  const magic = await (detector ??= import("wasmagic").then(({ WASMagic }) => WASMagic.create()));
  const buffer = Buffer.allocUnsafe(Math.min(Number(size), DETECTION_MAX_BYTES));
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  return magic.detect(buffer.subarray(0, length)) || null;
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".bmp",
  ".tiff",
  ".tif",
]);

export function isVisionImageFile(imagePath: string, detectedMimeType: string | null): boolean {
  if (detectedMimeType === "image/svg+xml") return false;
  return detectedMimeType === null
    ? IMAGE_EXTENSIONS.has(extname(imagePath).toLowerCase())
    : detectedMimeType.startsWith("image/");
}

function readPath(request: ToolRequest): string {
  const path = (request.params as { path?: unknown } | null)?.path;
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
    throw new Error("Read requires an absolute file path");
  return path;
}

function shouldStripFrontmatter(request: ToolRequest): boolean {
  return (request.params as { stripFrontmatter?: unknown } | null)?.stripFrontmatter === true;
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

async function readOpenedFile(
  request: ToolRequest,
  pi: PiTools,
  cwd: string,
  file: FileHandle,
  size: bigint,
): Promise<AgentToolResult<unknown>> {
  const path = readPath(request);
  const mimeType = await detectOpenFileMimeType(file, size);
  if (isVisionImageFile(path, mimeType)) {
    const bytes = await file.readFile();
    return {
      content: [
        {
          type: "image",
          data: bytes.toString("base64"),
          mimeType: mimeType ?? "application/octet-stream",
        },
      ],
      details: {},
    };
  }
  if (!shouldReadInFull(path)) {
    const operations = {
      access: async () => {},
      readFile: () => file.readFile(),
    };
    return pi
      .createReadToolDefinition(cwd, { operations })
      .execute(
        request.toolCallId ?? "cli",
        request.params as ReadToolInput,
        undefined,
        undefined,
        undefined as never,
      );
  }
  const rawText = await file.readFile("utf8");
  const text = shouldStripFrontmatter(request) ? pi.stripFrontmatter(rawText) : rawText;
  return { content: [{ type: "text", text }], structuredContent: text, details: undefined };
}

export async function executeRead(
  request: ToolRequest,
  pi: PiTools,
  cwd: string,
  signal: AbortSignal,
): Promise<AgentToolResult<unknown>> {
  const path = readPath(request);
  if (!(await stat(path)).isFile())
    return pi
      .createReadToolDefinition(cwd)
      .execute(
        request.toolCallId ?? "cli",
        request.params as ReadToolInput,
        signal,
        undefined,
        undefined as never,
      );
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile()) throw new Error(`Not a regular file: ${path}`);
    return await abortable(readOpenedFile(request, pi, cwd, file, info.size), signal);
  } finally {
    if (signal.aborted) void file.close();
    else await file.close();
  }
}

function shouldReadInFull(path: string): boolean {
  if (basename(path) === "SKILL.md") return true;
  for (
    let directory = dirname(path);
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    if (basename(directory) !== "references") continue;
    if (hasSkillFile(dirname(directory))) return true;
  }
  return false;
}

function hasSkillFile(skillDirectory: string): boolean {
  try {
    return statSync(join(skillDirectory, "SKILL.md"), { throwIfNoEntry: false })?.isFile() ?? false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM")
      return false;
    throw error;
  }
}
