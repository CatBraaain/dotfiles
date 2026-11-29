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
  visibleWidth,
} from "@earendil-works/pi-tui";

const WIDGET_KEY = "send-delay";
const SEND_DELAY_MS = 2500;
const COUNTDOWN_STEP_MS = 500;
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
        const countdownTimer = setInterval(() => tui.requestRender(), COUNTDOWN_STEP_MS);
        isWidgetMounted = true;
        return {
          render(width) {
            if (width < 1) return [];
            const elapsedMs = performance.now() - startedAtMs;
            const bodyRows = Math.max(
              1,
              Math.floor(tui.terminal.rows * PREVIEW_HEIGHT_FRACTION) - 1,
            );
            const padding = theme.bg("userMessageBg", " ".repeat(width));
            const defaultSidePadding = " ";
            const sidePadding = width > 2 * defaultSidePadding.length ? defaultSidePadding : "";
            const bodyWidth = width - 2 * sidePadding.length;
            const bodyLines = fitBody(body.render(bodyWidth), bodyWidth, bodyRows).map((line) => {
              const trailingSpace = " ".repeat(bodyWidth - visibleWidth(line));
              const styledText = theme.fg("userMessageText", line);
              return theme.bg(
                "userMessageBg",
                sidePadding + styledText + trailingSpace + sidePadding,
              );
            });
            const remainingSteps = Math.max(
              1,
              Math.ceil((SEND_DELAY_MS - elapsedMs) / COUNTDOWN_STEP_MS),
            );
            const remainingSeconds = ((remainingSteps * COUNTDOWN_STEP_MS) / 1000).toFixed(1);
            const status = formatCountdown(remainingSeconds, width);
            return [padding, ...bodyLines, padding, theme.fg("muted", status)];
          },
          invalidate() {
            body.invalidate();
          },
          dispose() {
            clearInterval(countdownTimer);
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

function formatCountdown(seconds: string, width: number): string {
  const time = `${seconds}s`;
  const labels = [`Sending in ${time} · Esc to cancel`, `${time} Esc`, time];
  const label = labels.find((candidate) => visibleWidth(candidate) <= width);
  return label ?? stripTerminalSequences(truncateToWidth(time, width, "…"));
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
      const firstLine = truncateToWidth(lines[0] ?? "", width - 1, "");
      return [stripTerminalSequences(firstLine).trimEnd() + "…"];
    }
    const lastRows = Math.floor((maxRows - 1) / 2);
    const firstRows = maxRows - lastRows - 1;
    const tail = lastRows > 0 ? lines.slice(-lastRows) : [];
    visibleLines = [...lines.slice(0, firstRows), "…", ...tail];
  }
  return visibleLines.map((line) => stripTerminalSequences(truncateToWidth(line, width, "…")));
}
