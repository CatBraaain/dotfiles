import { homedir } from "node:os";
import { join, win32 } from "node:path";

const IO_TIMEOUT_MS = 8_000;
const GENERATION = /^[0-9a-f]{16}$/;

export function piMuxEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(?:TMUX(?:_PANE)?|PSMUX_TARGET_SESSION|PSMUX_TARGET_FULL|PSMUX_ROUTE_WARM)$/i.test(key))
      delete env[key];
  }
  return env;
}

export function runPiMuxInspection(args: string[], timeout?: number) {
  const child = Bun.spawn(["pi-mux", "inspect", ...args], {
    env: piMuxEnvironment(),
    stdout: "pipe",
    stderr: "pipe",
    timeout,
    windowsHide: true,
  });
  return Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
}

export async function requireWindowsManagement(socket: string): Promise<string> {
  const result = await runPiMuxInspection(["--management", socket], IO_TIMEOUT_MS);
  if (result.exitCode !== 0)
    throw new Error("Windows pi-mux management is not ready: " + result.stderr.trim());
  const value = JSON.parse(result.stdout);
  if (
    value?.state !== "ready" ||
    typeof value.generation !== "string" ||
    !GENERATION.test(value.generation)
  )
    throw new Error("Cannot verify the active restored Windows pi-mux management generation");
  return value.generation;
}

export function windowsDispatchDirectory(socket: string): string {
  const { root, namespace } = windowsDispatchAddress(socket);
  return join(root, "ticket-dispatch", Buffer.from(namespace.toLowerCase()).toString("hex"));
}

function windowsDispatchAddress(socket: string) {
  const root = process.env.PSMUX_DATA_DIR ?? join(process.env.USERPROFILE || homedir(), ".psmux");
  if (!win32.isAbsolute(root) || !win32.isAbsolute(socket))
    throw new Error("Windows psmux registry and socket paths must be absolute");
  const path = normalizeWindowsPath(socket);
  const prefix = normalizeWindowsPath(root).replace(/\\$/, "") + "\\";
  const label = path.startsWith(prefix) ? path.slice(prefix.length) : "";
  const legacyLabel = /^\/tmp\/psmux-\d+\/([^/\\]+)$/.exec(socket)?.[1];
  const namespace =
    legacyLabel ??
    (label && !label.includes("\\") ? win32.basename(socket) : hashedSocketNamespace(path));
  return { root, namespace };
}

function normalizeWindowsPath(path: string): string {
  return win32
    .resolve(path)
    .replace(/^\\\\\?\\/, "")
    .replace(/\\$/, "")
    .toLowerCase();
}

function hashedSocketNamespace(path: string): string {
  let hash = 0xcbf2_9ce4_8422_2325n;
  for (const byte of Buffer.from(path))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x0000_0100_0000_01b3n);
  return `sock-${hash.toString(16).padStart(16, "0")}`;
}
