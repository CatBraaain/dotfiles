import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ExtensionFactory = (pi: ExtensionAPI) => void | Promise<void>;

export interface CoreMember {
  readonly name: string;
  readonly load: () => Promise<{ default: ExtensionFactory }>;
}

export interface CoreLoadError {
  readonly member: string;
  readonly error: unknown;
}

export const CORE_MEMBERS: readonly CoreMember[] = [
  { name: "send-delay", load: () => import("./send-delay/extension.ts") },
  { name: "agents", load: () => import("./agents/extension.ts") },
  { name: "chat-renderer", load: () => import("./chat-renderer/extension.ts") },
  { name: "custom-editor", load: () => import("./custom-editor/extension.ts") },
  { name: "downloads-guard", load: () => import("./downloads-guard/extension.ts") },
  { name: "footer", load: () => import("./footer/extension.ts") },
  { name: "model-sync", load: () => import("./model-sync/extension.ts") },
  { name: "model-scope", load: () => import("./model-scope/extension.ts") },
  { name: "new-session", load: () => import("./new-session/extension.ts") },
  { name: "pi-docs", load: () => import("./pi-docs/extension.ts") },
  { name: "pi-mux-bridge", load: () => import("./pi-mux-bridge/extension.ts") },
  { name: "provider-usage", load: () => import("./provider-usage/extension.ts") },
  { name: "recontext", load: () => import("./recontext/extension.ts") },
  { name: "resource-logging", load: () => import("./resource-logging/extension.ts") },
  { name: "run", load: () => import("./run/extension.ts") },
  { name: "session-gc", load: () => import("./session-gc/extension.ts") },
  { name: "session-search", load: () => import("./session-search/extension.ts") },
  { name: "skill-shortcut", load: () => import("./skill-shortcut/extension.ts") },
  { name: "skill-status", load: () => import("./skill-status/extension.ts") },
  { name: "startup", load: () => import("./startup/extension.ts") },
  { name: "stream-idle-timeout", load: () => import("./stream-idle-timeout/extension.ts") },
  { name: "stream-repetition-guard", load: () => import("./stream-repetition-guard/extension.ts") },
  { name: "system-prompt", load: () => import("./system-prompt/extension.ts") },
  { name: "tickets", load: () => import("./tickets/extension.ts") },
  { name: "titlebar", load: () => import("./titlebar/extension.ts") },
  { name: "tools", load: () => import("./tools/extension.ts") },
  { name: "walk-history", load: () => import("./walk-history/extension.ts") },
  { name: "web-search", load: () => import("./web-search/extension.ts") },
  { name: "working-elapsed-time", load: () => import("./working-elapsed-time/extension.ts") },
  { name: "worktree", load: () => import("./worktree/extension.ts") },
];

export default async function coreExtension(pi: ExtensionAPI): Promise<void> {
  await loadCoreMembers(pi, CORE_MEMBERS);
}

export async function loadCoreMembers(
  pi: ExtensionAPI,
  members: readonly CoreMember[] = CORE_MEMBERS,
): Promise<CoreLoadError[]> {
  const errors: CoreLoadError[] = [];
  for (const member of members) {
    try {
      const module = await member.load();
      await module.default(pi);
    } catch (error) {
      errors.push({ member: member.name, error });
      console.error(`[core] failed to load extension "${member.name}": ${describeError(error)}`);
    }
  }
  return errors;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
