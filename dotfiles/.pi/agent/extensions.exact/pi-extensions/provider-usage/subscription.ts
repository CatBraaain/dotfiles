import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDecipheriv, createHash } from "node:crypto";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const USAGE_CLI_TIMEOUT_MS = 10_000;
const HEADER_BYTES = 4;
const TAG_BYTES = 16;
const MAX_FRAME_BYTES = 524_288 + TAG_BYTES;
const IV_BYTES = 12;
const SEQUENCE_OFFSET = 4;
const connectionSchema = Type.Object({
  port: Type.Integer({ minimum: 1, maximum: 65535 }),
  key: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  expiresAtMs: Type.Integer(),
});

export const usageEntrySchema = Type.Object({
  provider: Type.String(),
  short: Type.Union([Type.Number(), Type.Null()]),
  shortResetsAt: Type.Union([Type.String(), Type.Null()]),
  long: Type.Union([Type.Number(), Type.Null()]),
  longResetsAt: Type.Union([Type.String(), Type.Null()]),
});

export type UsageEntry = Static<typeof usageEntrySchema>;

const entriesSchema = Type.Array(usageEntrySchema);

export function usageCliPath(): string {
  return join(homedir(), ".agents", "cli", process.platform === "win32" ? "usage.exe" : "usage");
}

function parseJson(input: string): unknown {
  try {
    return JSON.parse(input);
  } catch {
    return undefined;
  }
}

function parseEntries(input: string): UsageEntry[] | undefined {
  const parsed = parseJson(input);
  return Value.Check(entriesSchema, parsed) ? parsed : undefined;
}

export function parseUsageJson(stdout: string): UsageEntry[] {
  return parseEntries(stdout) ?? [];
}

async function* readFrames(chunks: AsyncIterable<Buffer>): AsyncGenerator<Buffer> {
  const header = Buffer.alloc(HEADER_BYTES);
  let target = header;
  let filled = 0;
  for await (const chunk of chunks) {
    let offset = 0;
    while (offset < chunk.length) {
      const copied = chunk.copy(target, filled, offset);
      filled += copied;
      offset += copied;
      if (filled < target.length) continue;
      filled = 0;
      if (target === header) {
        const length = header.readUInt32BE();
        if (length <= TAG_BYTES || length > MAX_FRAME_BYTES) {
          throw new Error("Invalid usage frame length");
        }
        target = Buffer.alloc(length);
      } else {
        yield target;
        target = header;
      }
    }
  }
  if (target !== header || filled !== 0) throw new Error("Truncated usage frame");
}

function decryptEntries(frame: Buffer, key: Buffer, sequence: bigint): UsageEntry[] {
  const iv = Buffer.alloc(IV_BYTES);
  iv.writeBigUInt64BE(sequence, SEQUENCE_OFFSET);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(frame.subarray(-TAG_BYTES));
  const plaintext = Buffer.concat([
    decipher.update(frame.subarray(0, -TAG_BYTES)),
    decipher.final(),
  ]);
  const entries = parseEntries(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
  if (!entries) throw new Error("Invalid usage payload");
  return entries;
}

export async function subscribeUsage(
  pi: Pick<ExtensionAPI, "exec">,
  signal: AbortSignal,
  receive: (entries: UsageEntry[]) => void,
): Promise<void> {
  signal.throwIfAborted();
  const result = await pi.exec(usageCliPath(), ["subscribe", "--json"], {
    timeout: USAGE_CLI_TIMEOUT_MS,
    signal,
  });
  signal.throwIfAborted();
  if (result.code !== 0 || result.killed || result.truncated) {
    throw new Error("Usage subscription failed");
  }
  const connection = parseJson(result.stdout);
  if (!Value.Check(connectionSchema, connection) || connection.expiresAtMs <= Date.now()) {
    throw new Error("Invalid or expired usage connection");
  }
  const key = Buffer.from(connection.key, "hex");
  const socket = createConnection({ host: "127.0.0.1", port: connection.port, signal });
  const expiry = setTimeout(() => socket.destroy(), connection.expiresAtMs - Date.now());
  socket.once("connect", () => {
    clearTimeout(expiry);
    if (signal.aborted || connection.expiresAtMs <= Date.now()) {
      socket.destroy();
      return;
    }
    socket.write(createHash("sha256").update(key).digest());
  });
  try {
    let sequence = 0n;
    for await (const frame of readFrames(socket)) {
      signal.throwIfAborted();
      receive(decryptEntries(frame, key, sequence));
      sequence++;
    }
  } finally {
    clearTimeout(expiry);
    socket.destroy();
  }
}
