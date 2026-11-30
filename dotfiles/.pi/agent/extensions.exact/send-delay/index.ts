import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerPromptPreview } from "./preview.ts";
import { SEND_DELAY_STATUS_EVENT } from "./status.ts";

export default function sendDelayExtension(pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    registerPromptPreview(ctx.ui, (status) => pi.events.emit(SEND_DELAY_STATUS_EVENT, status));
  });
}
