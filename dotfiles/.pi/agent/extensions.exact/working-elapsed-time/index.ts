import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const SECOND_MS = 1_000;
const MINUTE_SECONDS = 60;

export default function workingElapsedTime(pi: ExtensionAPI): void {
  let lastInputAtMs: number | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;

  function updateWorkingMessage(ctx: ExtensionContext): void {
    if (lastInputAtMs === undefined) return;
    const elapsedMs = performance.now() - lastInputAtMs;
    ctx.ui.setWorkingMessage(`Working · ${formatElapsedTime(elapsedMs)}`);
  }

  function startTimer(ctx: ExtensionContext): void {
    clearInterval(timer);
    updateWorkingMessage(ctx);
    timer = setInterval(() => updateWorkingMessage(ctx), SECOND_MS);
  }

  function stopTimer(ctx: ExtensionContext): void {
    if (timer === undefined) return;
    clearInterval(timer);
    timer = undefined;
    if (lastInputAtMs !== undefined) ctx.ui.setWorkingMessage();
  }

  pi.on("input", (event, ctx) => {
    if (ctx.mode !== "tui" || event.source !== "interactive") return;
    lastInputAtMs = performance.now();
    if (timer !== undefined) startTimer(ctx);
  });

  pi.on("agent_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || timer !== undefined) return;
    startTimer(ctx);
  });

  pi.on("agent_settled", (_event, ctx) => stopTimer(ctx));
  pi.on("session_shutdown", (_event, ctx) => stopTimer(ctx));
}

function formatElapsedTime(elapsedMs: number): string {
  const totalSeconds = Math.floor(elapsedMs / SECOND_MS);
  if (totalSeconds < MINUTE_SECONDS) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / MINUTE_SECONDS);
  const seconds = String(totalSeconds % MINUTE_SECONDS).padStart(2, "0");
  return `${minutes}m ${seconds}s`;
}
