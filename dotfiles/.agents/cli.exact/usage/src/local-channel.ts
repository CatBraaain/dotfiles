import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { deserialize, serialize } from "node:v8";
import { KEY_BYTES, type Peer } from "./query-rendezvous";

export const LOOPBACK = "127.0.0.1";
const FRAME_LENGTH_BYTES = 4;
const MAX_PAYLOAD_BYTES = 512 * 1024;
const TAG_BYTES = 16;
const ADMISSION_BYTES = 1;
const IV = Buffer.alloc(12);
const SEQUENCE_BYTES = 8;
const PROOF = 1;
const DECISIONS = ["retired", "accepted", "busy"] as const;
type Decline = Exclude<(typeof DECISIONS)[number], "accepted">;
export type Admission = Decline | Promise<unknown>;

export async function connectToPeer(peer: Peer, handshakeDeadlineMs: number) {
  const socket = createConnection({ host: LOOPBACK, port: peer.port, noDelay: true });
  const wire = new Wire(socket);
  const clearDeadline = destroyAt(socket, handshakeDeadlineMs);
  try {
    const clientNonce = randomBytes(KEY_BYTES);
    socket.write(clientNonce);
    const serverNonce = await wire.read(KEY_BYTES);
    const keys = deriveSessionKeys(peer.key, clientNonce, serverNonce);
    const [proof] = unseal(keys.proof, await wire.read(ADMISSION_BYTES + TAG_BYTES));
    if (proof !== PROOF) throw new Error("Invalid local query peer proof.");
    let hasSubmitted = false;
    return {
      async submit(request: unknown, replyDeadlineMs: number) {
        if (hasSubmitted) throw new Error("Local query channels are single-use.");
        hasSubmitted = true;
        const clearReplyDeadline = destroyAt(socket, replyDeadlineMs);
        try {
          socket.write(encodeFrame(keys.request, serialize(request)));
          const [decision] = unseal(keys.admission, await wire.read(ADMISSION_BYTES + TAG_BYTES));
          const status = decision === undefined ? undefined : DECISIONS[decision];
          if (!status) throw new Error("Invalid local query admission.");
          if (status !== "accepted") {
            socket.destroy();
            return { status };
          }
          let hasRead = false;
          return {
            status,
            async result(deadlineMs: number): Promise<unknown> {
              if (hasRead) throw new Error("Local query result has already been read.");
              hasRead = true;
              const clearResultDeadline = destroyAt(socket, deadlineMs);
              try {
                return JSON.parse(
                  (await decodeFrame(wire, keys.response)).toString("utf8"),
                ) as unknown;
              } finally {
                clearResultDeadline();
                socket.destroy();
              }
            },
          };
        } catch (error) {
          socket.destroy();
          throw error;
        } finally {
          clearReplyDeadline();
        }
      },
    };
  } catch (error) {
    socket.destroy();
    throw error;
  } finally {
    clearDeadline();
  }
}

export async function serveLocalQuery(
  socket: Socket,
  key: Buffer,
  handshakeDeadlineMs: number,
  admit: (request: unknown) => Admission,
  subscribe?: (ticket: Buffer) => boolean,
): Promise<void> {
  socket.setNoDelay(true);
  const wire = new Wire(socket);
  const clearHandshakeDeadline = destroyAt(socket, handshakeDeadlineMs);
  try {
    const clientNonce = await wire.read(KEY_BYTES);
    if (subscribe?.(clientNonce)) {
      clearHandshakeDeadline();
      await wire.read(1);
      socket.destroy();
      return;
    }
    const serverNonce = randomBytes(KEY_BYTES);
    const keys = deriveSessionKeys(key, clientNonce, serverNonce);
    const proof = seal(keys.proof, Buffer.from([PROOF]));
    socket.write(Buffer.concat([serverNonce, proof]));
    const request = deserialize(await decodeFrame(wire, keys.request)) as unknown;
    const answer = admit(request);
    clearHandshakeDeadline();
    const status = typeof answer === "string" ? answer : "accepted";
    const decision = seal(keys.admission, Buffer.from([DECISIONS.indexOf(status)]));
    if (typeof answer === "string") {
      socket.end(decision);
      return;
    }
    socket.write(decision);
    socket.end(encodeFrame(keys.response, Buffer.from(JSON.stringify(await answer), "utf8")));
  } catch {
    socket.destroy();
  } finally {
    clearHandshakeDeadline();
  }
}

function deriveSessionKeys(key: Buffer, clientNonce: Buffer, serverNonce: Buffer) {
  const salt = Buffer.concat([clientNonce, serverNonce]);
  function derive(label: string): Buffer {
    return Buffer.from(hkdfSync("sha256", key, salt, `usage-ipc/v4/${label}`, KEY_BYTES));
  }
  return {
    proof: derive("proof"),
    admission: derive("admission"),
    request: derive("request"),
    response: derive("response"),
  };
}

export function subscriptionWriter(socket: Socket, key: Buffer) {
  let sequence = 0n;
  return (rows: unknown) => {
    const iv = Buffer.alloc(IV.length);
    iv.writeBigUInt64BE(sequence++, iv.length - SEQUENCE_BYTES);
    const frame = encodeFrame(key, Buffer.from(JSON.stringify(rows), "utf8"), iv);
    if (!socket.write(frame)) socket.destroy();
  };
}

function seal(key: Buffer, plaintext: Buffer, iv = IV): Buffer {
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function unseal(singleUseKey: Buffer, frame: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", singleUseKey, IV);
  decipher.setAuthTag(frame.subarray(-TAG_BYTES));
  return Buffer.concat([decipher.update(frame.subarray(0, -TAG_BYTES)), decipher.final()]);
}

function encodeFrame(key: Buffer, payload: Buffer, iv = IV): Buffer {
  if (payload.length > MAX_PAYLOAD_BYTES) throw new Error("Oversized local query frame.");
  const length = Buffer.alloc(FRAME_LENGTH_BYTES);
  length.writeUInt32BE(payload.length + TAG_BYTES);
  return Buffer.concat([length, seal(key, payload, iv)]);
}

async function decodeFrame(wire: Wire, key: Buffer): Promise<Buffer> {
  const frameLength = (await wire.read(FRAME_LENGTH_BYTES)).readUInt32BE();
  if (frameLength <= TAG_BYTES || frameLength > MAX_PAYLOAD_BYTES + TAG_BYTES) {
    throw new Error("Invalid local query frame length.");
  }
  const frame = await wire.read(frameLength);
  return unseal(key, frame);
}

function destroyAt(socket: Socket, deadlineMs: number): () => void {
  const timer = setTimeout(() => socket.destroy(), Math.max(0, deadlineMs - performance.now()));
  return () => clearTimeout(timer);
}

class Wire {
  private readonly chunks: AsyncIterator<Buffer>;
  private remainder: Buffer = Buffer.alloc(0);

  constructor(socket: Socket) {
    this.chunks = socket[Symbol.asyncIterator]();
  }

  async read(length: number): Promise<Buffer> {
    const packet = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      if (this.remainder.length === 0) {
        const chunk = await this.chunks.next();
        if (chunk.done) throw new Error("The local query peer disconnected.");
        this.remainder = chunk.value;
      }
      const copied = this.remainder.copy(packet, offset);
      this.remainder = this.remainder.subarray(copied);
      offset += copied;
    }
    return packet;
  }
}
