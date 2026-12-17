import { relative, resolve } from "node:path";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export function isSubagentSession(sessionDir: string): boolean {
  const inheritedDir = process.env.PI_SUBAGENT_SESSION_DIR;
  return !!sessionDir && !!inheritedDir && relative(inheritedDir, sessionDir) === "";
}

export function subagentSessionDir(ctx: ExtensionContext): string {
  const sessionDir =
    ctx.sessionManager.getSessionDir() || SessionManager.create(ctx.cwd).getSessionDir();
  return isSubagentSession(sessionDir) ? resolve(sessionDir) : resolve(sessionDir, "subagents");
}
