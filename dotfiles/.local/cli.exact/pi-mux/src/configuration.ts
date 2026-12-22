import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type PlatformApi, platform } from "./platform";
import { windowsNpmPiCommand } from "./windows/windows-pi-command";

export type Config = ReturnType<typeof configuration>;

const PARENT_ENV_KEYS = new Set([
  "TMUX",
  "TMUX_PANE",
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
  "PI_SUBAGENT_SESSION_DIR",
  "PI_HARDWARE_CURSOR",
  "PI_MUX_WINDOWS_START_RIGHT",
  "PI_MUX_WINDOWS_BOOTSTRAP",
  "PI_MUX_AGENT_ORIGIN",
]);

export function isParentEnvironmentKey(name: string): boolean {
  const key = platform.windows ? name.toUpperCase() : name;
  return (
    PARENT_ENV_KEYS.has(key) ||
    key.startsWith("PI_AGENT_") ||
    key.startsWith("PI_TMUX_") ||
    key.startsWith("TICKET_DISPATCH_")
  );
}

export function resolveAgentDirectory(): string {
  return expandPath(process.env.PI_CODING_AGENT_DIR || "~/.pi/agent");
}

export function configuration(api: PlatformApi = platform) {
  const configuredSocket = process.env.PI_TMUX_SOCKET;
  if (
    configuredSocket !== undefined &&
    (!isAbsolute(configuredSocket) || configuredSocket.includes("\0"))
  )
    throw new Error("PI_TMUX_SOCKET must be absolute and contain no NUL");
  const socket = configuredSocket ?? join(api.runtimeStateRoot(), "pi-tmux", "server.sock");
  const agentDir = resolveAgentDirectory();
  const extension = join(agentDir, "extensions", "pi-extensions", "index.ts");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && !isParentEnvironmentKey(entry[0]),
    ),
  );
  let executableArgs: string[] | undefined;
  function piCommand() {
    if (!existsSync(extension)) throw new Error(`Missing pi-mux extension: ${extension}`);
    executableArgs ??= api.windows ? windowsNpmPiCommand() : [executable("pi")];
    return [...executableArgs, "--tui-mode", "fullscreen", "-e", extension];
  }
  return {
    agentDir,
    stateDirectory: join(agentDir, "pi-tmux"),
    socket,
    env,
    agentStartOrigin: process.env.PI_MUX_AGENT_ORIGIN === "machine" ? "machine" : undefined,
    piCommand,
  };
}

export function cliInvocation(): string[] {
  const isCompiled =
    import.meta.path.startsWith("/$bunfs/") || /^[Bb]:\\+~BUN\\/i.test(import.meta.path);
  return isCompiled
    ? [process.execPath]
    : [process.execPath, fileURLToPath(new URL("./main.ts", import.meta.url))];
}

export function prepareDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  platform.assertDirectorySafety(lstatSync(path), path);
}

export function expandPath(path: string, cwd = process.cwd()): string {
  if (path.startsWith("file://")) return fileURLToPath(path);
  return resolve(
    cwd,
    path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path,
  );
}

export function executable(name: string): string {
  const path = Bun.which(name);
  if (!path) throw new Error(`Executable not found on PATH: ${name}`);
  return path;
}
