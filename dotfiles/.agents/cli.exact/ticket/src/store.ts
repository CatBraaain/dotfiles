import { randomUUID } from "node:crypto";
import { dlopen, read as nativeRead } from "bun:ffi";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join, toNamespacedPath } from "node:path";

const isWindows = process.platform === "win32";

const WINDOWS_DEVICE_NAME =
  /^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;
const WINDOWS_PATH_PUNCTUATION = /[<>:"|?*]/;

export function isStoreName(name: string): boolean {
  if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) return false;
  if (!isWindows) return true;
  const hasControlCharacter = Array.from(name).some((character) => character.charCodeAt(0) < 32);
  return (
    !hasControlCharacter &&
    !WINDOWS_PATH_PUNCTUATION.test(name) &&
    !WINDOWS_DEVICE_NAME.test(name) &&
    !name.endsWith(".") &&
    !name.endsWith(" ")
  );
}

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export function isCollision(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "EEXIST";
}

export function storeHome(home = homedir()): string {
  return process.env.TICKET_HOME || home;
}

export function storeRoot(home = homedir()): string {
  return join(storeHome(home), ".agents", "tickets");
}

function unsafeEntry(path: string): Error {
  return new Error(`unsafe ticket store entry: ${path}`);
}

function systemError(message: string, code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
const FILE_LIST_DIRECTORY = 1;
const FILE_READ_ATTRIBUTES = 0x80;
const GENERIC_READ = 0x8000_0000;
const DELETE_ACCESS = 0x1_0000;
const FILE_RENAME_INFORMATION_CLASS = 10;
const IO_STATUS_BLOCK_SIZE = 16;
const RENAME_NAME_LENGTH_OFFSET = 16;
const RENAME_NAME_OFFSET = 20;
const RENAME_INFO_SIZE = 24;
const SHARE_READ = 1;
const SHARE_WRITE = 2;
const SHARE_DELETE = 4;
const OPEN_EXISTING = 3;
const OPEN_REPARSE_POINT = 0x0020_0000;
const BACKUP_SEMANTICS = 0x0200_0000;
const REPARSE_POINT = 0x400;
const DIRECTORY_ATTRIBUTE = 0x10;
const DISK_FILE = 1;
const FILE_INFORMATION_WORDS = 13;
const NUMBER_OF_LINKS_WORD = 10;

function loadWindowsApi() {
  return dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "u64" },
    GetFileInformationByHandle: { args: ["u64", "ptr"], returns: "i32" },
    GetFileType: { args: ["u64"], returns: "u32" },
    ReadFile: { args: ["u64", "ptr", "u32", "ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["u64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  }).symbols;
}

const windows = isWindows ? loadWindowsApi() : undefined;
const ntdll = isWindows
  ? dlopen("ntdll.dll", {
      NtSetInformationFile: { args: ["u64", "ptr", "ptr", "u32", "u32"], returns: "i32" },
      RtlNtStatusToDosError: { args: ["i32"], returns: "u32" },
    }).symbols
  : undefined;

function windowsPath(path: string): Buffer {
  return Buffer.from(`${toNamespacedPath(path)}\0`, "utf16le");
}

function windowsError(path: string, error = windows!.GetLastError()): Error {
  const message = `Win32 error ${error}: ${path}`;
  if (error === 2 || error === 3) return systemError(message, "ENOENT");
  if (error === 80 || error === 183) return systemError(message, "EEXIST");
  return new Error(message);
}

function openWindowsEntry(path: string, directory: boolean, access = GENERIC_READ): bigint {
  const api = windows!;
  const name = windowsPath(path);
  const handle = api.CreateFileW(
    name,
    directory ? FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES : access,
    directory ? SHARE_READ : SHARE_READ | SHARE_WRITE | SHARE_DELETE,
    null,
    OPEN_EXISTING,
    OPEN_REPARSE_POINT | BACKUP_SEMANTICS,
    null,
  );
  if (handle === INVALID_HANDLE) throw windowsError(path);
  try {
    const information = new Uint32Array(FILE_INFORMATION_WORDS);
    if (!api.GetFileInformationByHandle(handle, information)) throw windowsError(path);
    const attributes = information[0]!;
    const hasDirectoryType = (attributes & DIRECTORY_ATTRIBUTE) !== 0;
    if (
      (attributes & REPARSE_POINT) !== 0 ||
      hasDirectoryType !== directory ||
      api.GetFileType(handle) !== DISK_FILE ||
      (!directory && information[NUMBER_OF_LINKS_WORD] !== 1)
    ) {
      throw unsafeEntry(path);
    }
    return handle;
  } catch (error) {
    api.CloseHandle(handle);
    throw error;
  }
}

const isLinux = process.platform === "linux";

function loadLinuxApi() {
  return dlopen("libc.so.6", {
    syscall: { args: ["i64", "ptr", "ptr", "ptr", "u64"], returns: "i64" },
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  }).symbols;
}

const linux = isLinux ? loadLinuxApi() : undefined;
const CREATE_RULESET = 444n;
const ADD_RULE = 445n;
const RESTRICT_SELF = 446n;
const RULESET_VERSION = 1n;
const PATH_BENEATH = 1n;
const NO_NEW_PRIVILEGES = 38;
const MINIMUM_LANDLOCK_ABI = 3n;
const HANDLED_FS_ACCESS = (1n << 15n) - 1n;
const STORE_FS_ACCESS =
  (1n << 1n) |
  (1n << 2n) |
  (1n << 3n) |
  (1n << 4n) |
  (1n << 5n) |
  (1n << 7n) |
  (1n << 8n) |
  (1n << 13n) |
  (1n << 14n);
const AT_FDCWD = -100;
const RENAME_NOREPLACE = 1;
const OPEN_AT2 = 437n;
const O_PATH = 0o10_000_000;
const RESOLVE_NO_XDEV = 1n;
const RESOLVE_NO_SYMLINKS = 4n;
const RESOLVE_BENEATH = 8n;

function openLinuxChild(parent: StoreDirectory, name: string, flags: number): number {
  const api = linux!;
  const path = Buffer.from(name + "\0");
  const resolve = RESOLVE_BENEATH | RESOLVE_NO_XDEV | RESOLVE_NO_SYMLINKS;
  const options = new BigUint64Array([BigInt(flags), 0n, resolve]);
  const fd = api.syscall(OPEN_AT2, BigInt(parent.fd!), path, options, BigInt(options.byteLength));
  if (fd >= 0n) return Number(fd);
  const error = nativeRead.i32(api.__errno_location()!);
  const displayPath = join(parent.displayPath, name);
  if (error === 2) throw systemError("ticket store entry not found: " + displayPath, "ENOENT");
  if (error === 18 || error === 20 || error === 40) throw unsafeEntry(displayPath);
  throw new Error("confined open failed: " + displayPath + ": errno " + error);
}

export class StoreDirectory implements Disposable {
  private constructor(
    readonly displayPath: string,
    readonly fd: number | undefined,
    private readonly windowsHandle: bigint | undefined,
    readonly device: bigint | undefined,
  ) {}

  static trustedHome(home: string): StoreDirectory {
    const physicalHome = realpathSync(home);
    return StoreDirectory.open(physicalHome, physicalHome);
  }

  private static open(path: string, displayPath: string, parent?: StoreDirectory): StoreDirectory {
    if (windows)
      return new StoreDirectory(displayPath, undefined, openWindowsEntry(path, true), undefined);
    if (!isLinux) throw new Error("ticket store operations require Linux or Windows");
    const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const fd = parent
      ? openLinuxChild(parent, basename(displayPath), flags)
      : openSync(path, flags);
    try {
      const { dev } = fstatSync(fd, { bigint: true });
      if (parent && parent.device !== dev) throw unsafeEntry(displayPath);
      return new StoreDirectory(displayPath, fd, undefined, dev);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
  }

  [Symbol.dispose](): void {
    if (this.windowsHandle !== undefined) windows!.CloseHandle(this.windowsHandle);
    else if (this.fd !== undefined) closeSync(this.fd);
  }

  path(name?: string): string {
    const base = this.fd === undefined ? this.displayPath : `/proc/self/fd/${this.fd}`;
    if (this.fd !== undefined && readlinkSync(base) !== this.displayPath) {
      throw unsafeEntry(this.displayPath);
    }
    if (name === undefined) return base;
    if (!isStoreName(name)) throw unsafeEntry(join(this.displayPath, name));
    return join(base, name);
  }

  child(name: string, create = false): StoreDirectory {
    const displayPath = join(this.displayPath, name);
    const path = this.path(name);
    if (create) {
      try {
        mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if (!isCollision(error)) throw error;
      }
    }
    return StoreDirectory.open(path, displayPath, this);
  }

  // Same-directory rename by source handle avoids reopening the pinned parent. https://learn.microsoft.com/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information
  renameWindowsFile(source: string, destination: string, replace: boolean): void {
    const destinationPath = this.path(destination);
    const handle = openWindowsEntry(this.path(source), false, DELETE_ACCESS | FILE_READ_ATTRIBUTES);
    try {
      const filename = Buffer.from(destination, "utf16le");
      const information = Buffer.alloc(RENAME_INFO_SIZE + filename.length);
      information.writeUInt8(Number(replace));
      information.writeUInt32LE(filename.length, RENAME_NAME_LENGTH_OFFSET);
      filename.copy(information, RENAME_NAME_OFFSET);
      const ioStatus = Buffer.alloc(IO_STATUS_BLOCK_SIZE);
      const result = ntdll!.NtSetInformationFile(
        handle,
        ioStatus,
        information,
        information.length,
        FILE_RENAME_INFORMATION_CLASS,
      );
      if (result < 0) throw windowsError(destinationPath, ntdll!.RtlNtStatusToDosError(result));
    } finally {
      windows!.CloseHandle(handle);
    }
  }

  // Landlock applies to the calling thread; store I/O must stay synchronous. https://docs.kernel.org/userspace-api/landlock.html#inheritance
  restrictLinuxAccess(): void {
    if (!linux || this.fd === undefined) return;
    const { syscall, prctl } = linux;
    if (process.arch !== "x64" && process.arch !== "arm64") {
      throw new Error("ticket store confinement is unavailable on this Linux architecture");
    }
    if (syscall(CREATE_RULESET, null, null, RULESET_VERSION, 0n) < MINIMUM_LANDLOCK_ABI) {
      throw new Error("ticket store confinement requires Landlock ABI 3 or newer");
    }
    const ruleset = new BigUint64Array([HANDLED_FS_ACCESS]);
    const rulesetFd = syscall(CREATE_RULESET, ruleset, BigInt(ruleset.byteLength), 0n, 0n);
    if (rulesetFd < 0n) throw new Error("could not create the ticket store confinement ruleset");
    try {
      const pathRule = Buffer.alloc(12);
      pathRule.writeBigUInt64LE(STORE_FS_ACCESS);
      pathRule.writeInt32LE(this.fd, 8);
      if (syscall(ADD_RULE, rulesetFd, PATH_BENEATH, pathRule, 0n) < 0n) {
        throw new Error("could not add the ticket store confinement rule");
      }
      if (
        prctl(NO_NEW_PRIVILEGES, 1n, 0n, 0n, 0n) < 0 ||
        syscall(RESTRICT_SELF, rulesetFd, null, null, 0n) < 0n
      ) {
        throw new Error("could not confine the ticket store process");
      }
    } finally {
      closeSync(Number(rulesetFd));
    }
  }
}

type ReadChunk = (buffer: Buffer) => number;

function withFile<T>(dir: StoreDirectory, name: string, consume: (read: ReadChunk) => T): T {
  const path = dir.path(name);
  if (windows) {
    const handle = openWindowsEntry(path, false);
    try {
      const bytesRead = new Uint32Array(1);
      return consume((buffer) => {
        if (!windows.ReadFile(handle, buffer, buffer.length, bytesRead, null)) {
          throw windowsError(path);
        }
        return bytesRead[0]!;
      });
    } finally {
      windows.CloseHandle(handle);
    }
  }

  const pathFd = openLinuxChild(dir, name, O_PATH);
  try {
    const entry = fstatSync(pathFd, { bigint: true });
    if (!entry.isFile() || entry.nlink !== 1n || entry.dev !== dir.device) throw unsafeEntry(path);
    const fd = openSync(`/proc/self/fd/${pathFd}`, constants.O_RDONLY);
    try {
      const file = fstatSync(fd, { bigint: true });
      if (file.nlink > 1n) throw unsafeEntry(path);
      return consume((buffer) => readSync(fd, buffer, 0, buffer.length, null));
    } finally {
      closeSync(fd);
    }
  } finally {
    closeSync(pathFd);
  }
}

const FIRST_READ_BYTES = 1024;
const MAX_READ_BYTES = 64 * 1024;

export function readStoreFile(
  dir: StoreDirectory,
  name: string,
  hasEnoughText?: (text: string) => boolean,
): string {
  return withFile(dir, name, (read) => {
    const chunks: Buffer[] = [];
    let readSize = hasEnoughText ? FIRST_READ_BYTES : MAX_READ_BYTES;
    let totalBytes = 0;
    let nextInspectionBytes = FIRST_READ_BYTES;
    for (;;) {
      const chunk = Buffer.allocUnsafe(readSize);
      const bytesRead = read(chunk);
      if (bytesRead === 0) return Buffer.concat(chunks).toString("utf8");
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (hasEnoughText && totalBytes >= nextInspectionBytes) {
        const text = Buffer.concat(chunks, totalBytes).toString("utf8");
        if (hasEnoughText(text)) return text;
        nextInspectionBytes *= 2;
        readSize = Math.min(readSize * 2, MAX_READ_BYTES);
      }
    }
  });
}

export function validateStoreFile(dir: StoreDirectory, name: string): void {
  withFile(dir, name, () => {});
}

export function renameStoreFile(
  dir: StoreDirectory,
  source: string,
  destination: string,
  replace: boolean,
): void {
  if (windows) return dir.renameWindowsFile(source, destination, replace);
  validateStoreFile(dir, source);
  const sourcePath = dir.path(source);
  const destinationPath = dir.path(destination);
  if (replace) return renameSync(sourcePath, destinationPath);
  const from = Buffer.from(`${sourcePath}\0`);
  const to = Buffer.from(`${destinationPath}\0`);
  if (linux!.renameat2(AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE) !== 0) {
    const errno = nativeRead.i32(linux!.__errno_location()!);

    const message = `rename without replacement failed: ${destinationPath}: ${errno}`;
    if (errno === 17) throw systemError(message, "EEXIST");
    throw new Error(message);
  }
}

export function removeFile(dir: StoreDirectory, name: string): void {
  try {
    unlinkSync(dir.path(name));
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

export function writeTemporaryFile(dir: StoreDirectory, content: string): string {
  const name = ".ticket-tmp-" + process.pid + "-" + randomUUID();
  const fd = openSync(dir.path(name), "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    removeFile(dir, name);
    throw error;
  }
  return name;
}

export function publishFile(
  dir: StoreDirectory,
  name: string,
  content: string,
  replace: boolean,
): void {
  const temporary = writeTemporaryFile(dir, content);
  try {
    if (replace) validateStoreFile(dir, name);
    renameStoreFile(dir, temporary, name, replace);
  } finally {
    removeFile(dir, temporary);
  }
}
