import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPromptPreview } from "./preview.ts";

export default function sendDelayExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode === "tui") registerPromptPreview(ctx.ui);
  });
}
