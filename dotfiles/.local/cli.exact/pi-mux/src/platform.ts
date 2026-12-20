import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";
export type PlatformApi = ReturnType<typeof platformFor>;

export const windowsPowerShell = win32.join(
  process.env.SystemRoot || "C:\\Windows",
  "System32",
  "WindowsPowerShell",
  "v1.0",
  "powershell.exe",
);

export function encodePowerShell(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}

export function platformFor(platformName: string) {
  const windows = platformName === "win32";
  function isAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }
  return {
    windows,
    runtimeStateRoot(env: NodeJS.ProcessEnv = process.env): string {
      if (windows) return join(homedir(), ".local", "state");
      const runtime = env.XDG_RUNTIME_DIR || `/run/user/${process.getuid!()}`;
      if (!isAbsolute(runtime)) throw new Error("XDG_RUNTIME_DIR must be absolute");
      return runtime;
    },
    lockAddress(key: string): string {
      return windows ? `\\\\.\\pipe\\pi-mux-${key}` : `\0pi-mux-${process.getuid!()}-${key}`;
    },
    assertDirectorySafety(
      stat: { isDirectory(): boolean; uid: number; mode: number },
      path: string,
    ): void {
      if (
        !stat.isDirectory() ||
        (!windows && (stat.uid !== process.getuid!() || (stat.mode & 0o077) !== 0))
      )
        throw new Error(`Unsafe runtime directory: ${path}`);
    },
    ownedFileEntry(stat: { uid: number; mode: number }): boolean {
      if (windows) return true;
      return stat.uid === process.getuid!() && (stat.mode & 0o077) === 0;
    },
    processIsAlive(pid: number): boolean {
      return isAlive(pid);
    },
    processHasExited(pid: number): boolean {
      if (platformName !== "linux") return false;
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const nameEnd = stat.lastIndexOf(")");
        return nameEnd >= 0 && /^ [ZXx] /.test(stat.slice(nameEnd + 1));
      } catch {
        return false;
      }
    },
    processIsRunning(pid: number): boolean {
      return this.processIsAlive(pid) && !this.processHasExited(pid);
    },
  };
}

export const platform = platformFor(process.platform);
