import { dlopen, ptr, read, type Pointer } from "bun:ffi";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { canonicalSocketPath, tryAcquireLock } from "./locks";
import type { WindowsEndpoint } from "./mux-protocol";
import { platform } from "./platform";
import { isRecord } from "./session-model";
import { assertWindowsLaunchDirectory } from "./windows/windows-launch-directory";

export type Endpoint = { address: string; secret?: string };

export function muxPath(socket: string): string {
  if (!isAbsolute(socket) || socket.includes("\0")) throw new Error("Invalid pi-mux socket path");
  return canonicalSocketPath(socket);
}

export function prepareMuxDirectory(socket: string): void {
  const directory = dirname(muxPath(socket));
  if (platform.windows && !lstatSync(directory, { throwIfNoEntry: false })) {
    mkdirSync(dirname(directory), { recursive: true });
    assertWindowsLaunchDirectory(directory, true);
  } else {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  assertDirectory(directory);
}

function assertDirectory(path: string): void {
  platform.assertDirectorySafety(lstatSync(path), path);
  if (platform.windows) assertPrivateAcl(path);
}

export function readEndpoint(socket: string): Endpoint | undefined {
  const path = muxPath(socket);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  assertDirectory(dirname(path));
  if (!platform.windows) {
    if (!stat.isSocket() || stat.uid !== process.getuid!())
      throw new Error(`Not an owned pi-mux socket: ${path}`);
    return { address: path };
  }
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Invalid pi-mux endpoint: ${path}`);
  assertPrivateAcl(path);
  const endpoint: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (
    !isRecord(endpoint) ||
    typeof endpoint.pipe !== "string" ||
    !/^\\\\\.\\pipe\\pi-mux-[a-f0-9-]{36}$/.test(endpoint.pipe) ||
    typeof endpoint.secret !== "string" ||
    !/^[a-f0-9]{64}$/.test(endpoint.secret)
  )
    throw new Error(`Invalid pi-mux endpoint: ${path}`);
  return { address: endpoint.pipe, secret: endpoint.secret };
}

export function isUnavailable(error: unknown): boolean {
  return isRecord(error) && (error.code === "ENOENT" || error.code === "ECONNREFUSED");
}

export async function listenMux(socket: string, accept: (peer: Socket, secret?: string) => void) {
  const path = muxPath(socket);
  prepareMuxDirectory(path);
  const key = createHash("sha256")
    .update("server:")
    .update(platform.windows ? path.toLowerCase() : path)
    .digest("hex");
  const unlock = await tryAcquireLock(platform.lockAddress(key));
  if (!unlock) throw new Error(`Dedicated server already running: ${path}`);
  const descriptor: WindowsEndpoint | undefined = platform.windows
    ? { pipe: `\\\\.\\pipe\\pi-mux-${randomUUID()}`, secret: randomBytes(32).toString("hex") }
    : undefined;
  const server = createServer((peer) => accept(peer, descriptor?.secret));
  try {
    const existing = readEndpoint(path);
    if (existing) {
      await requireStopped(existing.address);
      unlinkSync(path);
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(descriptor?.pipe ?? path, resolve);
    });
    if (!descriptor) chmodSync(path, 0o600);
    else {
      const pending = `${path}.${randomUUID()}`;
      writeFileSync(pending, JSON.stringify(descriptor), { flag: "wx", mode: 0o600 });
      try {
        assertPrivateAcl(pending);
        renameSync(pending, path);
      } catch (error) {
        unlinkSync(pending);
        throw error;
      }
    }
  } catch (error) {
    if (server.listening) server.close();
    await unlock();
    throw error;
  }
  return async () => {
    try {
      if (descriptor && readEndpoint(path)?.secret === descriptor.secret) unlinkSync(path);
    } finally {
      server.close();
      await unlock();
    }
  };
}

async function requireStopped(address: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection(address);
    probe.once("connect", () => {
      probe.destroy();
      reject(new Error("Dedicated server already listening"));
    });
    probe.once("error", (error) => (isUnavailable(error) ? resolve() : reject(error)));
  });
}

const SE_FILE_OBJECT = 1;
const OWNER_AND_DACL = 0x5;
const CURRENT_PROCESS_TOKEN = -4n;
const TOKEN_USER = 1;
const TOKEN_USER_BUFFER_BYTES = 256;
const ACE_COUNT_OFFSET = 4;
const ACE_SID_OFFSET = 8;
const ACCESS_ALLOWED_ACE = 0;
const ACCESS_DENIED_ACE = 1;
const LOCAL_SYSTEM_SID = 22;
const ADMINISTRATORS_SID = 26;

function loadAclApi() {
  return {
    ...dlopen("advapi32.dll", {
      GetNamedSecurityInfoW: {
        args: ["ptr", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"],
        returns: "u32",
      },
      GetTokenInformation: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
      EqualSid: { args: ["ptr", "ptr"], returns: "i32" },
      GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
      IsWellKnownSid: { args: ["ptr", "i32"], returns: "i32" },
    }).symbols,
    ...dlopen("kernel32.dll", { LocalFree: { args: ["ptr"], returns: "ptr" } }).symbols,
  };
}
let aclApi: ReturnType<typeof loadAclApi> | undefined;

function assertPrivateAcl(path: string): void {
  const api = (aclApi ??= loadAclApi());
  const user = Buffer.alloc(TOKEN_USER_BUFFER_BYTES);
  const length = new Uint32Array(1);
  const unsafe = new Error(`Unsafe pi-mux endpoint ACL: ${path}`);
  if (
    !api.GetTokenInformation(CURRENT_PROCESS_TOKEN, TOKEN_USER, ptr(user), user.length, ptr(length))
  )
    throw unsafe;
  const userSid = read.ptr(ptr(user)) as Pointer;
  const name = Buffer.from(`${path}\0`, "utf16le");
  const owner = new BigUint64Array(1);
  const acl = new BigUint64Array(1);
  const descriptor = new BigUint64Array(1);
  if (
    api.GetNamedSecurityInfoW(
      ptr(name),
      SE_FILE_OBJECT,
      OWNER_AND_DACL,
      ptr(owner),
      null,
      ptr(acl),
      null,
      ptr(descriptor),
    )
  )
    throw unsafe;
  try {
    const dacl = read.ptr(ptr(acl)) as Pointer;
    const ownerSid = read.ptr(ptr(owner)) as Pointer;
    if (!dacl || !ownerSid || !api.EqualSid(ownerSid, userSid)) throw unsafe;
    const count = read.u16(dacl, ACE_COUNT_OFFSET);
    const entry = new BigUint64Array(1);
    for (let index = 0; index < count; index++) {
      if (!api.GetAce(dacl, index, ptr(entry))) throw unsafe;
      const ace = read.ptr(ptr(entry));
      if (read.u8(ace) === ACCESS_DENIED_ACE) continue;
      if (read.u8(ace) !== ACCESS_ALLOWED_ACE) throw unsafe;
      const sid = (ace + ACE_SID_OFFSET) as Pointer;
      if (
        !api.EqualSid(sid, userSid) &&
        !api.IsWellKnownSid(sid, LOCAL_SYSTEM_SID) &&
        !api.IsWellKnownSid(sid, ADMINISTRATORS_SID)
      )
        throw unsafe;
    }
  } finally {
    api.LocalFree(read.ptr(ptr(descriptor)) as Pointer);
  }
}
