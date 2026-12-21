import { Database } from "bun:sqlite";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  openWindowsQueryDirectory,
  verifyWindowsQueryFile,
  windowsQueryStatePath,
} from "./windows-query-directory";

const DIRECTORY_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;
export const KEY_BYTES = 32;
export const COHORT_ID_PATTERN = /^[0-9a-f]{64}$/;
const MAX_PEER_FILE_BYTES = 128;
const LOCK_POLL_INTERVAL_MS = 15;
const POSIX_TEMPORARY_ROOTS = ["/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/run"];

export interface Peer {
  port: number;
  key: Buffer;
}

export interface Cohort {
  admissionPath: string;
  lifetimePath: string;
  peerPath: string;
}

export function posixQueryStatePath(accountHome: string): string {
  const home = resolve(accountHome);
  const isTemporary = POSIX_TEMPORARY_ROOTS.some(
    (root) => home === root || home.startsWith(`${root}/`),
  );
  if (!isAbsolute(accountHome) || home === "/" || isTemporary) {
    throw new Error("Cannot locate the local account home.");
  }
  return join(home, ".usage-ipc-v2");
}

export function queryDirectoryPath(override?: string): string {
  if (override !== undefined) return resolve(override);
  if (process.platform === "win32") return windowsQueryStatePath();
  const account = userInfo();
  if (account.uid !== process.geteuid?.())
    throw new Error("Query account does not match the effective user.");
  return posixQueryStatePath(account.homedir);
}

export function openQueryDirectory(override?: string): string {
  if (process.platform === "win32") return openWindowsQueryDirectory(override);

  const uid = process.geteuid?.();
  if (uid === undefined) throw new Error("Cannot determine the local account.");
  const path = queryDirectoryPath(override);
  const ancestors: string[] = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    ancestors.unshift(parent);
    if (parent === dirname(parent)) break;
  }
  const filesystemRootOwner = lstatSync("/").uid;
  for (const ancestor of ancestors) {
    const entry = lstatSync(ancestor);
    const isTrustedOwner = entry.uid === filesystemRootOwner || entry.uid === uid;
    const isAccountHome = override === undefined && ancestor === dirname(path);
    const requiresPrivateOwner = isAccountHome && entry.uid !== uid;
    const allowsStickyOnlyForTests = override !== undefined && (entry.mode & 0o1000) !== 0;
    const canReplaceChildren = (entry.mode & 0o022) !== 0 && !allowsStickyOnlyForTests;
    if (!entry.isDirectory() || !isTrustedOwner || requiresPrivateOwner || canReplaceChildren) {
      throw new Error("Cannot trust the query directory ancestors.");
    }
  }
  try {
    mkdirSync(path, { mode: DIRECTORY_MODE });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
  }
  const entry = lstatSync(path);
  if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o777) !== DIRECTORY_MODE) {
    throw new Error("Cannot verify the private query directory.");
  }
  return path;
}

export function cohortId(directory: string, queryContext: string): string {
  const keyPath = join(directory, "identity.key");
  let seed = readPrivateFile(keyPath, KEY_BYTES);
  if (!seed) {
    const staged = stagePrivateFile(keyPath, randomBytes(KEY_BYTES));
    try {
      linkSync(staged, keyPath);
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    } finally {
      unlinkSync(staged);
    }
    seed = readPrivateFile(keyPath, KEY_BYTES);
  }
  if (seed?.length !== KEY_BYTES) throw new Error("Invalid local query identity.");
  return createHmac("sha256", seed).update(queryContext).digest("hex");
}

export function cohortPaths(directory: string, id: string): Cohort {
  if (!COHORT_ID_PATTERN.test(id)) throw new Error("Invalid query cohort.");
  return {
    admissionPath: join(directory, `${id}.admission`),
    lifetimePath: join(directory, `${id}.lifetime`),
    peerPath: join(directory, `${id}.peer`),
  };
}

export function tryAcquireLock(path: string): Database | undefined {
  const existingFile = assertPlainFileIfPresent(path);
  if (existingFile && process.platform === "win32") verifyWindowsQueryFile(path);
  const database = new Database(path);
  try {
    database.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
    return database;
  } catch (error) {
    database.close();
    if (hasCode(error, "SQLITE_BUSY")) return undefined;
    throw error;
  }
}

export async function acquireLock(path: string, deadlineMs: number): Promise<Database> {
  return waitFor(() => tryAcquireLock(path), deadlineMs);
}

export async function waitFor<T>(read: () => T | undefined, deadlineMs: number): Promise<T> {
  while (performance.now() < deadlineMs) {
    const result = read();
    if (result !== undefined) return result;
    await Bun.sleep(Math.min(LOCK_POLL_INTERVAL_MS, Math.max(0, deadlineMs - performance.now())));
  }
  throw new Error("Local query deadline expired.");
}

export function publishPeer(path: string, peer: Peer): void {
  const staged = stagePrivateFile(path, `${peer.port}:${peer.key.toString("hex")}`);
  try {
    linkSync(staged, path);
  } finally {
    unlinkSync(staged);
  }
}

export function readPeer(path: string): Peer | undefined {
  const raw = readPrivateFile(path, MAX_PEER_FILE_BYTES);
  if (!raw) return undefined;
  const [rawPort, rawKey, ...extra] = raw.toString("ascii").split(":");
  const port = Number(rawPort);
  if (
    !rawPort ||
    !/^\d{1,5}$/.test(rawPort) ||
    port < 1 ||
    port > 65535 ||
    !rawKey ||
    !COHORT_ID_PATTERN.test(rawKey) ||
    extra.length !== 0
  ) {
    throw new Error("Invalid local query peer.");
  }
  return { port, key: Buffer.from(rawKey, "hex") };
}

export function removePeer(path: string): void {
  if (!readPeer(path)) return;
  try {
    unlinkSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

export function stagePrivateFile(path: string, contents: string | Buffer): string {
  const staged = `${path}.${randomUUID()}.tmp`;
  writeFileSync(staged, contents, { flag: "wx", mode: PRIVATE_FILE_MODE });
  return staged;
}

function assertPlainFileIfPresent(path: string) {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile()) throw new Error("Unexpected query rendezvous entry.");
    return entry;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

export function readPrivateFile(path: string, maxBytes: number): Buffer | undefined {
  const entry = assertPlainFileIfPresent(path);
  if (!entry) return undefined;
  if (entry.size > maxBytes) throw new Error("Oversized query rendezvous entry.");
  try {
    if (process.platform === "win32") verifyWindowsQueryFile(path);
    else if ((entry.mode & 0o777) !== PRIVATE_FILE_MODE || entry.uid !== process.geteuid?.()) {
      throw new Error("Untrusted local query file permissions.");
    }
    return readFileSync(path);
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
    return undefined;
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}
