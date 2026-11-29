import type {
  ExtensionContext,
  ExtensionUIContext,
  InputEvent,
} from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  matchesKey,
  stripTerminalSequences,
  Text,
  truncateToWidth,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "send-delay";
const SEND_DELAY_MS = 2500;
const PROGRESS_STEPS = 10;
const PROGRESS_STEP_MS = SEND_DELAY_MS / PROGRESS_STEPS;
const FRAME_INTERVAL_MS = 33;
const PREVIEW_HEIGHT_FRACTION = 1 / 3;

type SubmissionDecision = "send" | "discard";

export function previewPromptSubmission(
  event: Pick<InputEvent, "source" | "streamingBehavior" | "text">,
  ctx: Pick<ExtensionContext, "mode" | "isIdle" | "ui">,
): Promise<SubmissionDecision> | undefined {
  if (
    event.source !== "interactive" ||
    ctx.mode !== "tui" ||
    event.streamingBehavior ||
    !ctx.isIdle()
  ) {
    return;
  }
  return waitForSubmission(event.text, ctx.ui);
}

async function waitForSubmission(
  text: string,
  ui: ExtensionUIContext,
): Promise<SubmissionDecision> {
  const startedAtMs = performance.now();
  const { promise, resolve } = Promise.withResolvers<SubmissionDecision>();
  const deadline = setTimeout(resolve, SEND_DELAY_MS, "send");
  let isWidgetMounted = false;
  let isCanceled = false;
  let unsubscribe: (() => void) | undefined;

  try {
    unsubscribe = ui.onTerminalInput((data) => {
      const isWaiting = performance.now() - startedAtMs < SEND_DELAY_MS;
      if (!isWaiting || !isWidgetMounted || isKeyRelease(data)) return;
      if (matchesKey(data, "enter")) return { consume: true };
      if (!matchesKey(data, "escape")) return;
      if (!isCanceled) {
        isCanceled = true;
        resolve("discard");
        restorePrompt(ui, text);
      }
      return { consume: true };
    });
    ui.setWidget(
      WIDGET_KEY,
      (tui, theme) => {
        const body = new Text(terminalSafeText(stripTerminalSequences(text)), 0, 0);
        const frameTimer = setInterval(() => tui.requestRender(), FRAME_INTERVAL_MS);
        isWidgetMounted = true;
        return {
          render(width) {
            if (width < 1) return [];
            const elapsedMs = performance.now() - startedAtMs;
            const elapsedSteps = Math.min(Math.floor(elapsedMs / PROGRESS_STEP_MS), PROGRESS_STEPS);
            const filledColumns = Math.floor((width * elapsedSteps) / PROGRESS_STEPS);
            const bar =
              theme.fg("accent", "█".repeat(filledColumns)) +
              theme.fg("muted", "█".repeat(width - filledColumns));
            const bodyRows = Math.max(
              1,
              Math.floor(tui.terminal.rows * PREVIEW_HEIGHT_FRACTION) - 1,
            );
            const bodyLines = fitBody(body.render(width), width, bodyRows);
            return [bar, ...bodyLines.map((line) => theme.fg("text", line)), bar];
          },
          invalidate() {
            body.invalidate();
          },
          dispose() {
            clearInterval(frameTimer);
            isWidgetMounted = false;
            resolve("discard");
          },
        };
      },
      { placement: "aboveEditor" },
    );
    return await promise;
  } finally {
    clearTimeout(deadline);
    unsubscribe?.();
    if (isWidgetMounted) ui.setWidget(WIDGET_KEY, undefined);
  }
}

function restorePrompt(ui: ExtensionUIContext, text: string): void {
  try {
    const restoredText = terminalSafeText(text);
    const nextDraft = ui.getEditorText();
    ui.setEditorText(nextDraft === "" ? restoredText : `${restoredText}\n${nextDraft}`);
  } catch {
    ui.notify("Prompt canceled, but the editor could not restore it.", "error");
  }
}

function terminalSafeText(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\p{Cc}/gu, (character) => {
    if (character === "\n" || character === "\t") return character;
    return "\uFFFD";
  });
}

function fitBody(lines: string[], width: number, maxRows: number): string[] {
  let visibleLines = lines;
  if (lines.length > maxRows) {
    if (maxRows === 1) {
      return [truncateToWidth(lines[0] ?? "", width - 1, "").trimEnd() + "…"];
    }
    const lastRows = Math.floor((maxRows - 1) / 2);
    const firstRows = maxRows - lastRows - 1;
    const tail = lastRows > 0 ? lines.slice(-lastRows) : [];
    visibleLines = [...lines.slice(0, firstRows), "…", ...tail];
  }
  return visibleLines.map((line) => truncateToWidth(line, width, ""));
}
