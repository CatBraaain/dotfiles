import { dlopen, ptr, toArrayBuffer } from "bun:ffi";
import { readdirSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { join } from "node:path";

const ESRCH = 3;
const POLLIN = 0x001;
const POLLHUP = 0x010;
const SIGNAL_NUMBERS = { SIGTERM: 15, SIGKILL: 9 } as const;
const LINUX_TCP_LISTEN_STATE = "0A";

export function isProcessGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

export function openLinuxProcess(pid: number, name = "Camoufox") {
  const libc = dlopen("libc.so.6", {
    pidfd_open: { args: ["i32", "u32"], returns: "i32" },
    pidfd_send_signal: { args: ["i32", "i32", "ptr", "u32"], returns: "i32" },
    poll: { args: ["ptr", "u64", "i32"], returns: "i32" },
    close: { args: ["i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  });
  function errno(): number {
    return new Int32Array(toArrayBuffer(libc.symbols.__errno_location()!, 0, 4))[0]!;
  }

  const fd = libc.symbols.pidfd_open(pid, 0);
  if (fd < 0) {
    const code = errno();
    libc.close();
    if (code === ESRCH) return undefined;
    throw new Error(`Cannot open the Linux ${name} process (errno ${code})`);
  }

  const pollFd = new Int32Array(2);
  const events = new Int16Array(pollFd.buffer);
  pollFd[0] = fd;
  events[2] = POLLIN;

  return {
    send(signal: keyof typeof SIGNAL_NUMBERS) {
      if (libc.symbols.pidfd_send_signal(fd, SIGNAL_NUMBERS[signal], null, 0) === 0) return;
      const code = errno();
      if (code !== ESRCH) throw new Error(`Cannot stop the Linux ${name} process (errno ${code})`);
    },
    hasExited() {
      const result = libc.symbols.poll(ptr(pollFd), 1, 0);
      if (result === 0) return false;
      if (result === 1 && (events[3]! & (POLLIN | POLLHUP)) !== 0) return true;
      throw new Error(`Cannot confirm that the Linux ${name} process exited`);
    },
    close() {
      libc.symbols.close(fd);
      libc.close();
    },
  };
}

export function linuxProcessComm(pid: number): string {
  return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
}

export function linuxProcessArgs(pid: number): string[] {
  const args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
  if (args.at(-1) === "") args.pop();
  return args;
}

export function linuxSameUserPids(): number[] {
  const euid = process.geteuid?.();
  return readdirSync("/proc").flatMap((entry) => {
    if (!/^[1-9]\d*$/.test(entry)) return [];
    const pid = Number(entry);
    try {
      return statSync(`/proc/${pid}`).uid === euid ? [pid] : [];
    } catch (error) {
      if (isProcessGone(error)) return [];
      throw error;
    }
  });
}

export function linuxSocketInodes(fdDir: string): Set<string> {
  const inodes = new Set<string>();
  for (const fd of readdirSync(fdDir)) {
    try {
      const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync(join(fdDir, fd)))?.[1];
      if (inode) inodes.add(inode);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return inodes;
}

interface LinuxListenEntry {
  readonly localAddress: string;
  readonly inode: string;
}

function readLinuxListenEntries(table: string, allowMissing = false): LinuxListenEntry[] {
  let contents: string;
  try {
    contents = readFileSync(table, "utf8");
  } catch (error) {
    if (allowMissing && (error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return contents
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const fields = line.trim().split(/\s+/);
      const localAddress = fields[1];
      const state = fields[3];
      const inode = fields[9];
      return localAddress && state === LINUX_TCP_LISTEN_STATE && inode
        ? [{ localAddress, inode }]
        : [];
    });
}

export function readLinuxListeners(
  table: string,
  inodes: Set<string>,
  options: { allowMissing?: boolean } = {},
): string[] {
  return readLinuxListenEntries(table, options.allowMissing)
    .filter((entry) => inodes.has(entry.inode))
    .map((entry) => entry.localAddress);
}

export function linuxListenInodes(port: number): Set<string> {
  const suffix = ":" + port.toString(16).toUpperCase();
  const entries = [
    ...readLinuxListenEntries("/proc/net/tcp"),
    ...readLinuxListenEntries("/proc/net/tcp6", true),
  ];
  return new Set(
    entries.filter((entry) => entry.localAddress.endsWith(suffix)).map((e) => e.inode),
  );
}
