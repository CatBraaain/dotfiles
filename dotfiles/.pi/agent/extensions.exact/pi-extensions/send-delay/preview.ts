import type {
  ExtensionContext,
  ExtensionUIContext,
  InputEvent,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  Loader,
  matchesKey,
  stripTerminalSequences,
  Text,
  type TUI,
  truncateToWidth,
  visibleWidth,
} from "@earendil-works/pi-tui";

import type { SendDelayOutcome, SendDelayStatus } from "./status.ts";

const WIDGET_KEY = "send-delay";
const SEND_DELAY_MS = 2500;
const COUNTDOWN_STEP_MS = 500;
const PREVIEW_HEIGHT_FRACTION = 1 / 3;

const LOADER_STATUS_OVERHEAD = 4;

type StartPreview = (text: string, sessionId: string) => Promise<SendDelayOutcome>;

const PREVIEW_REGISTRY_KEY = Symbol.for("dotfiles.send-delay.previews.v1");
const shared = globalThis as typeof globalThis & {
  [PREVIEW_REGISTRY_KEY]?: WeakMap<ExtensionUIContext, StartPreview>;
};
const previews = (shared[PREVIEW_REGISTRY_KEY] ??= new WeakMap());

export function registerPromptPreview(
  ui: ExtensionUIContext,
  onStatus: (status: SendDelayStatus) => void,
): void {
  if (previews.has(ui)) return;
  ui.setWidget(
    WIDGET_KEY,
    (tui, theme) => {
      let active: ReturnType<typeof createPendingPreview> | undefined;
      previews.set(ui, (text, sessionId) => {
        active?.finish("discard");
        const preview = createPendingPreview(text, ui, tui, theme, (outcome) => {
          active = undefined;
          onStatus({ sessionId, deadlineMs: null, outcome });
          tui.requestRender();
        });
        active = preview;
        onStatus({ sessionId, deadlineMs: Date.now() + SEND_DELAY_MS });
        return preview.promise;
      });
      return {
        render: (width) => active?.render(width) ?? [],
        invalidate: () => active?.invalidate(),
        dispose() {
          previews.delete(ui);
          active?.finish("discard");
        },
      };
    },
    { placement: "aboveEditor" },
  );
}

export function previewPromptSubmission(
  event: Pick<InputEvent, "source" | "streamingBehavior" | "text">,
  ctx: Pick<ExtensionContext, "mode" | "isIdle" | "ui" | "sessionManager">,
): Promise<SendDelayOutcome> | undefined {
  if (
    event.source !== "interactive" ||
    ctx.mode !== "tui" ||
    event.streamingBehavior ||
    !ctx.isIdle()
  ) {
    return;
  }
  return previews.get(ctx.ui)?.(event.text, ctx.sessionManager.getSessionId());
}

function createPendingPreview(
  text: string,
  ui: ExtensionUIContext,
  tui: TUI,
  theme: Theme,
  onFinish: (outcome: SendDelayOutcome) => void,
) {
  const startedAtMs = performance.now();
  const { promise, resolve } = Promise.withResolvers<SendDelayOutcome>();
  const body = new Text(terminalSafeText(stripTerminalSequences(text)), 0, 0);
  const loader = new Loader(
    tui,
    (frame) => theme.fg("accent", frame),
    (label) => theme.fg("muted", label),
    "",
  );
  let loaderLabel = "";
  let finished = false;

  let unsubscribe: () => void;
  try {
    unsubscribe = ui.onTerminalInput(handleKey);
  } catch (error) {
    loader.stop();
    throw error;
  }
  const deadline = setTimeout(finish, SEND_DELAY_MS, "send");
  const countdown = setInterval(() => tui.requestRender(), COUNTDOWN_STEP_MS);

  function handleKey(data: string) {
    const isWaiting = performance.now() - startedAtMs < SEND_DELAY_MS;
    if (!isWaiting || isKeyRelease(data)) return;
    if (matchesKey(data, "enter")) {
      finish("send");
      return { consume: true };
    }
    if (!matchesKey(data, "escape")) return;
    try {
      finish("discard");
    } finally {
      restorePrompt(ui, text);
    }
    return { consume: true };
  }

  function finish(outcome: SendDelayOutcome) {
    if (finished) return;
    finished = true;
    resolve(outcome);
    clearTimeout(deadline);
    clearInterval(countdown);
    loader.stop();
    try {
      unsubscribe();
    } finally {
      onFinish(outcome);
    }
  }

  return {
    promise,
    finish,
    render(width: number) {
      if (width < 1) return [];
      const bodyRows = Math.max(1, Math.floor(tui.terminal.rows * PREVIEW_HEIGHT_FRACTION) - 1);
      const padding = theme.bg("userMessageBg", " ".repeat(width));
      const sidePadding = width > 2 ? " " : "";
      const bodyWidth = width - 2 * sidePadding.length;
      const bodyLines = fitBody(body.render(bodyWidth), bodyWidth, bodyRows).map((line) => {
        const trailingSpace = " ".repeat(bodyWidth - visibleWidth(line));
        const styledText = theme.fg("userMessageText", line);
        return theme.bg("userMessageBg", sidePadding + styledText + trailingSpace + sidePadding);
      });
      const remainingMs = SEND_DELAY_MS - (performance.now() - startedAtMs);
      const remainingSteps = Math.max(1, Math.ceil(remainingMs / COUNTDOWN_STEP_MS));
      const remainingSeconds = ((remainingSteps * COUNTDOWN_STEP_MS) / 1000).toFixed(1);
      const label = formatCountdown(remainingSeconds, width);
      const status = renderStatus(label, width);
      return [padding, ...bodyLines, padding, ...status, ""];
    },
    invalidate() {
      body.invalidate();
      loader.invalidate();
    },
  };

  function renderStatus(label: string, width: number): string[] {
    if (visibleWidth(label) + LOADER_STATUS_OVERHEAD > width) {
      return ["", theme.fg("muted", label)];
    }
    if (loaderLabel !== label) {
      loaderLabel = label;
      loader.setMessage(label);
    }
    return loader.render(width);
  }
}

function formatCountdown(seconds: string, width: number): string {
  const time = `${seconds}s`;
  const labels = [
    `Sending in ${time} · Esc to cancel · Enter to send now`,
    `${time} · Esc cancel · Enter send`,
    `${time} Esc`,
    time,
  ];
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

function fitBody(lines: readonly string[], width: number, maxRows: number): string[] {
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
