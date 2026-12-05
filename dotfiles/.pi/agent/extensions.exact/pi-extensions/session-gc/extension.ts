import { statSync } from "node:fs";
import { win32 } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function sessionGcExtension(
  pi: ExtensionAPI,
  resolveExecutable = resolvePiMuxExecutable,
): void {
  let activeContext: ExtensionContext | undefined;
  pi.on("session_shutdown", () => {
    activeContext = undefined;
  });
  pi.on("session_start", (event, ctx) => {
    activeContext = ctx;
    if (event.reason !== "startup" || !ctx.hasUI) return;
    const sessionId = ctx.sessionManager.getSessionId();
    setTimeout(async () => {
      try {
        const errors = await runPiMuxGc(pi, sessionId, resolveExecutable());
        if (errors.length > 0 && activeContext === ctx) {
          const sessionNoun = errors.length === 1 ? "session" : "sessions";
          ctx.ui.notify(
            `session-gc: could not archive ${errors.length} old ${sessionNoun}: ${errors.join("; ")}`,
            "warning",
          );
        }
      } catch {
        return;
      }
    });
  });
}

async function runPiMuxGc(
  pi: ExtensionAPI,
  sessionId: string,
  executable: string | undefined,
): Promise<string[]> {
  if (!executable) return [];
  const result = await pi.exec(executable, ["gc", "--exclude", sessionId, "--json"]);
  if (result.code !== 0) return [];
  return parseArchiveErrors(result.stdout);
}

function resolvePiMuxExecutable(): string | undefined {
  return process.platform === "win32" ? findWindowsPiMux() : "pi-mux";
}

export function findWindowsPiMux(
  path = process.env.PATH ?? "",
  isFile = (candidate: string) => statSync(candidate, { throwIfNoEntry: false })?.isFile() ?? false,
): string | undefined {
  for (const entry of path.split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!win32.isAbsolute(directory) || win32.parse(directory).root.length === 1) continue;
    const candidate = win32.join(directory, "pi-mux.exe");
    try {
      if (isFile(candidate)) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function parseArchiveErrors(stdout: string): string[] {
  const output = JSON.parse(stdout);
  if (!Array.isArray(output?.failed)) return [];
  const errors: string[] = [];
  for (const failure of output.failed) {
    if (typeof failure?.error !== "string") return [];
    errors.push(failure.error);
  }
  return errors;
}
