import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, jest } from "bun:test";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionUIContext,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import sendDelayExtension from "./extension.ts";
import { previewPromptSubmission } from "./preview.ts";
import { SEND_DELAY_STATUS_EVENT } from "./status.ts";

const ESC = "\x1b";
const ESC_RELEASE = "\x1b[27;1:3u";
const ENTER = "\r";
const ENTER_RELEASE = "\x1b[13;1:3u";
const DELAY_MS = 2500;
const USER_MESSAGE_BG = "\x1b[44m";
const RESET_BG = "\x1b[49m";

type TerminalListener = Parameters<ExtensionUIContext["onTerminalInput"]>[0];
type WidgetFactory = NonNullable<Parameters<ExtensionUIContext["setWidget"]>[1]>;

function createHarness(mode: ExtensionContext["mode"] = "tui", isIdle = true) {
  const widgets = new Map<string, Component & { dispose?(): void }>();
  let registrationCount = 0;
  let listener: TerminalListener | undefined;
  let placement: string | undefined;
  let redrawCount = 0;
  let editorText = "";
  const foregroundCalls: [string, string][] = [];
  const notifications: string[] = [];
  const ui = {
    getEditorText: () => editorText,
    notify(message: string) {
      notifications.push(message);
    },
    setEditorText(text: string) {
      editorText = text;
    },
    onTerminalInput(handler: TerminalListener) {
      listener = handler;
      return () => {
        listener = undefined;
      };
    },
    setWidget(key: string, factory?: WidgetFactory, options?: { placement?: string }) {
      widgets.get(key)?.dispose?.();
      widgets.delete(key);
      if (!factory) return;
      const widget = factory(
        {
          terminal: { rows: 24 },
          requestRender: () => {
            redrawCount++;
          },
        } as Parameters<WidgetFactory>[0],
        {
          fg(color: string, line: string) {
            foregroundCalls.push([color, line]);
            return line;
          },
          bg(color: string, line: string) {
            return color === "userMessageBg" ? USER_MESSAGE_BG + line + RESET_BG : line;
          },
        } as Parameters<WidgetFactory>[1],
      );
      widgets.set(key, widget);
      if (key === "send-delay") {
        placement = options?.placement;
        registrationCount++;
      }
    },
  } as unknown as ExtensionUIContext;
  const sessionId = "test-session";
  const statusEvents: { channel: string; data: unknown }[] = [];
  const ctx = {
    mode,
    isIdle: () => isIdle,
    ui,
    sessionManager: { getSessionId: () => sessionId } as ExtensionContext["sessionManager"],
  };
  let onSessionStart:
    | ((event: Pick<SessionStartEvent, "reason">, context: typeof ctx) => void)
    | undefined;
  sendDelayExtension({
    events: {
      emit(channel: string, data: unknown) {
        statusEvents.push({ channel, data });
      },
    },
    on(_name: string, handler: NonNullable<typeof onSessionStart>) {
      onSessionStart = handler;
    },
  } as unknown as ExtensionAPI);
  const startSession = (reason: SessionStartEvent["reason"]) => {
    assert.ok(onSessionStart);
    onSessionStart({ reason }, ctx);
  };
  startSession("startup");
  return {
    sessionId,
    statusEvents,
    startSession,
    registrationCount: () => registrationCount,
    addAnotherWidget() {
      ui.setWidget("another-widget", () => ({ render: () => ["another widget"], invalidate() {} }));
    },
    visibleWidgets(width: number) {
      return [...widgets.entries()]
        .filter(([, widget]) => widget.render(width).length > 0)
        .map(([key]) => key);
    },
    start(text: string, source = "interactive" as const) {
      return previewPromptSubmission({ source, text }, ctx);
    },
    ctx,
    foregroundCalls,
    notifications,
    render(width: number) {
      return widgets
        .get("send-delay")
        ?.render(width)
        .map((line) => line.replace(USER_MESSAGE_BG, "").replace(RESET_BG, "").trimEnd());
    },
    renderStyled(width: number) {
      return widgets.get("send-delay")?.render(width);
    },
    press(key: string) {
      return listener?.(key);
    },
    placement: () => placement,
    redrawCount: () => redrawCount,
    removeWidget() {
      ui.setWidget("send-delay", undefined);
    },
  };
}

describe("send-delay", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each([
    ["automatic send", "send"],
    ["escape", "discard"],
    ["widget removal", "discard"],
  ] as const)("publishes send-delay status until %s", async (ending, outcome) => {
    const harness = createHarness();
    const startedAt = Date.now();
    const pending = harness.start("private prompt");
    assert.deepEqual(harness.statusEvents, [
      {
        channel: SEND_DELAY_STATUS_EVENT,
        data: { sessionId: harness.sessionId, deadlineMs: startedAt + DELAY_MS },
      },
    ]);

    if (ending === "automatic send") jest.advanceTimersByTime(DELAY_MS);
    else if (ending === "escape") harness.press(ESC);
    else harness.removeWidget();

    await pending;
    assert.deepEqual(harness.statusEvents.slice(1), [
      {
        channel: SEND_DELAY_STATUS_EVENT,
        data: { sessionId: harness.sessionId, deadlineMs: null, outcome },
      },
    ]);
  });

  it("discards the replaced preview when a second prompt is submitted", async () => {
    const harness = createHarness();
    const first = harness.start("first prompt");
    const second = harness.start("second prompt");
    assert.equal(await first, "discard");
    const startedAt = Date.now();
    assert.deepEqual(
      harness.statusEvents.map(({ data }) => data),
      [
        { sessionId: harness.sessionId, deadlineMs: startedAt + DELAY_MS },
        { sessionId: harness.sessionId, deadlineMs: null, outcome: "discard" },
        { sessionId: harness.sessionId, deadlineMs: startedAt + DELAY_MS },
      ],
    );
    harness.press(ESC);
    assert.equal(await second, "discard");
  });

  it("keeps its initial position and renders no rows outside the wait", async () => {
    const harness = createHarness();
    harness.addAnotherWidget();
    assert.deepEqual(harness.render(40), []);
    assert.deepEqual(harness.visibleWidgets(40), ["another-widget"]);
    assert.equal(harness.redrawCount(), 0);

    const pending = harness.start("prompt");
    assert.deepEqual(harness.visibleWidgets(40), ["send-delay", "another-widget"]);
    assert.equal(harness.registrationCount(), 1);

    harness.press(ESC);
    assert.equal(await pending, "discard");
    assert.deepEqual(harness.visibleWidgets(40), ["another-widget"]);
    assert.equal(harness.registrationCount(), 1);
  });

  it("reserves the first position again when the host rebuilds widgets on reload", async () => {
    const harness = createHarness();
    harness.removeWidget();
    harness.startSession("reload");
    harness.addAnotherWidget();
    assert.deepEqual(harness.render(40), []);

    const pending = harness.start("prompt");
    assert.deepEqual(harness.visibleWidgets(40), ["send-delay", "another-widget"]);
    assert.equal(harness.registrationCount(), 2);
    harness.press(ESC);
    await pending;
  });

  it("animates the spinner with a space before the label and a blank row below", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    const label = "Sending in 2.5s · Esc to cancel · Enter to send now";
    assert.deepEqual(harness.render(80)?.slice(-3), ["", ` ⠋ ${label}`, ""]);
    jest.advanceTimersByTime(80);
    assert.deepEqual(harness.render(80)?.slice(-3), ["", ` ⠙ ${label}`, ""]);
    harness.press(ESC);
    await pending;
  });

  it("immediately previews the submitted text above the editor and wraps it", async () => {
    const harness = createHarness();
    const pending = harness.start("日本語\nalpha beta gamma");
    assert.equal(harness.placement(), "aboveEditor");
    assert.deepEqual(harness.render(10), [
      "",
      " 日本語",
      " alpha",
      " beta",
      " gamma",
      "",
      "",
      "2.5s Esc",
      "",
    ]);
    assert.deepEqual(harness.render(18), [
      "",
      " 日本語",
      " alpha beta gamma",
      "",
      "",
      " ⠋ 2.5s Esc",
      "",
    ]);
    harness.press(ESC);
    await pending;
  });

  it("colors the preview body and its padding with the user message background", async () => {
    const harness = createHarness();
    const pending = harness.start("日本語");
    const blankRow = USER_MESSAGE_BG + " ".repeat(8) + RESET_BG;
    const textRow = USER_MESSAGE_BG + " 日本語 " + RESET_BG;
    assert.deepEqual(harness.renderStyled(8), [blankRow, textRow, blankRow, "", "2.5s Esc", ""]);
    harness.press(ESC);
    await pending;
  });

  it("drops both side margins when there is no room for a text cell between them", async () => {
    const harness = createHarness();
    const pending = harness.start("AB");
    assert.equal(harness.renderStyled(3)?.[1], USER_MESSAGE_BG + " A " + RESET_BG);
    assert.equal(harness.renderStyled(2)?.[1], USER_MESSAGE_BG + "AB" + RESET_BG);
    harness.press(ESC);
    await pending;
  });

  it("shows an omission marker when a wide character cannot fit between the margins", async () => {
    const harness = createHarness();
    const pending = harness.start("日");
    assert.equal(harness.renderStyled(3)?.at(-5), USER_MESSAGE_BG + " … " + RESET_BG);
    harness.press(ESC);
    await pending;
  });

  it("shows the beginning and end with an omission marker if the preview cannot fit", async () => {
    const harness = createHarness();
    const text = Array.from({ length: 10 }, (_, index) => `Line ${index + 1}`).join("\n");
    const pending = harness.start(text);
    assert.deepEqual(harness.render(10), [
      "",
      " Line 1",
      " Line 2",
      " Line 3",
      " …",
      " Line 8",
      " Line 9",
      " Line 10",
      "",
      "",
      "2.5s Esc",
      "",
    ]);
    assert.equal(harness.renderStyled(10)?.[4], USER_MESSAGE_BG + " …" + " ".repeat(8) + RESET_BG);
    harness.press(ESC);
    await pending;
  });

  it("shortens key hints and gives Escape priority in narrow previews", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    assert.deepEqual(harness.render(30)?.slice(-2), ["2.5s · Esc cancel · Enter send", ""]);
    assert.deepEqual(harness.render(28)?.slice(-2), [" ⠋ 2.5s Esc", ""]);
    assert.deepEqual(harness.render(8)?.slice(-2), ["2.5s Esc", ""]);
    assert.deepEqual(harness.render(7)?.slice(-2), ["2.5s", ""]);
    assert.deepEqual(harness.render(1)?.slice(-2), ["…", ""]);
    harness.press(ESC);
    await pending;
  });

  it("counts down in half-second steps until sending", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    const secondsByStep = ["2.5", "2.0", "1.5", "1.0", "0.5"];

    for (const [step, seconds] of secondsByStep.entries()) {
      const status = `${seconds}s · Esc cancel · Enter send`;
      const displayedStatus = () => harness.render(40)?.at(-2)?.slice(3);
      assert.equal(displayedStatus(), status, `start of step ${step}`);

      jest.advanceTimersByTime(499);
      assert.equal(displayedStatus(), status, `end of step ${step}`);
      jest.advanceTimersByTime(1);
    }
    assert.equal(await pending, "send");
    assert.deepEqual(harness.render(40), []);
  });

  it("uses the user message text color, accent spinner color, and muted countdown color", async () => {
    const harness = createHarness();
    const pending = harness.start("the prompt");
    jest.advanceTimersByTime(1000);
    harness.render(40);
    harness.press(ESC);
    await pending;
    assert.ok(
      harness.foregroundCalls.some(
        ([color, text]) => color === "userMessageText" && text === "the prompt" + " ".repeat(28),
      ),
    );
    assert.ok(harness.foregroundCalls.some(([color, text]) => color === "accent" && text === "⠋"));
    assert.ok(
      harness.foregroundCalls.some(
        ([color, text]) => color === "muted" && text === "1.5s · Esc cancel · Enter send",
      ),
    );
  });

  it("sends after 2.5 seconds without changing the next draft", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    harness.ctx.ui.setEditorText("next draft");
    jest.advanceTimersByTime(DELAY_MS - 1);
    await Promise.resolve();
    assert.ok(harness.render(10));
    jest.advanceTimersByTime(1);
    assert.equal(await pending, "send");
    assert.equal(harness.ctx.ui.getEditorText(), "next draft");
    assert.deepEqual(harness.render(10), []);
    assert.equal(harness.press(ESC), undefined);
  });

  it("consumes Escape, restores the full prompt, and stops rendering", async () => {
    const harness = createHarness();
    const text = Array.from({ length: 10 }, (_, index) => `Line ${index + 1} 日本語`).join("\n");
    const pending = harness.start(text);
    jest.advanceTimersByTime(DELAY_MS - 1);
    assert.deepEqual(harness.press(ESC), { consume: true });
    assert.equal(await pending, "discard");
    assert.equal(harness.ctx.ui.getEditorText(), text);
    assert.deepEqual(harness.render(10), []);
    assert.equal(harness.press(ESC), undefined);
    const redrawCount = harness.redrawCount();
    jest.advanceTimersByTime(DELAY_MS);
    assert.equal(harness.redrawCount(), redrawCount);
  });

  it("restores the prompt once before the current draft with a newline", async () => {
    const harness = createHarness();
    const pending = harness.start("first prompt");
    harness.ctx.ui.setEditorText("next draft\nnext line");
    assert.deepEqual(harness.press(ESC), { consume: true });
    assert.equal(harness.ctx.ui.getEditorText(), "first prompt\nnext draft\nnext line");
    harness.press(ESC);
    assert.equal(await pending, "discard");
    assert.equal(harness.ctx.ui.getEditorText(), "first prompt\nnext draft\nnext line");
  });

  it("still cancels if the editor cannot restore the prompt", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    harness.ctx.ui.setEditorText = () => {
      throw new Error("Editor unavailable");
    };

    assert.deepEqual(harness.press(ESC), { consume: true });
    assert.equal(await pending, "discard");
    assert.deepEqual(harness.notifications, [
      "Prompt canceled, but the editor could not restore it.",
    ]);
  });

  it("stops animating if the terminal input listener cannot be installed", () => {
    const harness = createHarness();
    harness.ctx.ui.onTerminalInput = () => {
      throw new Error("Terminal unavailable");
    };

    assert.throws(() => harness.start("prompt"), /Terminal unavailable/);
    assert.deepEqual(harness.render(40), []);
    const redrawCount = harness.redrawCount();
    jest.advanceTimersByTime(DELAY_MS);
    assert.equal(harness.redrawCount(), redrawCount);
  });

  it("does not consume other keys or release events", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    assert.equal(harness.press("q"), undefined);
    assert.equal(harness.press(ESC_RELEASE), undefined);
    assert.equal(harness.press(ENTER_RELEASE), undefined);
    jest.advanceTimersByTime(DELAY_MS);
    assert.equal(harness.press(ESC), undefined);
    assert.equal(await pending, "send");
  });

  it("sends immediately on Enter without submitting the next draft", async () => {
    const harness = createHarness();
    const pending = harness.start("first prompt");
    harness.ctx.ui.setEditorText("/next-command");

    assert.deepEqual(harness.press(ENTER), { consume: true });
    assert.deepEqual(harness.render(10), []);
    assert.equal(await pending, "send");
    assert.equal(harness.ctx.ui.getEditorText(), "/next-command");
    assert.equal(harness.press(ENTER), undefined);

    jest.advanceTimersByTime(DELAY_MS);
    assert.deepEqual(harness.statusEvents.slice(1), [
      {
        channel: SEND_DELAY_STATUS_EVENT,
        data: { sessionId: harness.sessionId, deadlineMs: null, outcome: "send" },
      },
    ]);
  });

  it("discards the pending prompt if the widget is removed by the host", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    harness.removeWidget();
    assert.equal(harness.press(ESC), undefined);
    assert.equal(await pending, "discard");
    assert.equal(harness.ctx.ui.getEditorText(), "");
    assert.equal(harness.press(ESC), undefined);
  });

  it("does not render terminal control sequences in a pasted prompt", async () => {
    const harness = createHarness();
    const pending = harness.start("\x1b[31mred\x1b[0m\r\nbe\x07ll");
    assert.deepEqual(harness.render(10), ["", " red", " be�ll", "", "", "2.5s Esc", ""]);
    harness.press(ESC);
    await pending;
  });

  it("neutralizes control characters without turning restored text into a command", async () => {
    const harness = createHarness();
    const pending = harness.start("\x1b[31m!literal\x1b[0m");
    harness.press(ESC);
    assert.equal(await pending, "discard");
    assert.equal(harness.ctx.ui.getEditorText(), "�[31m!literal�[0m");
  });

  it("does not delay already active sessions or non-interactive inputs", () => {
    const event = { source: "interactive", text: "prompt" } as const;
    assert.equal(previewPromptSubmission(event, createHarness("tui", false).ctx), undefined);
    assert.equal(previewPromptSubmission(event, createHarness("print").ctx), undefined);
    assert.equal(
      previewPromptSubmission({ ...event, source: "rpc" }, createHarness().ctx),
      undefined,
    );
    assert.equal(
      previewPromptSubmission({ ...event, source: "extension" }, createHarness().ctx),
      undefined,
    );
    assert.equal(
      previewPromptSubmission({ ...event, streamingBehavior: "steer" }, createHarness().ctx),
      undefined,
    );
    assert.equal(
      previewPromptSubmission({ ...event, streamingBehavior: "followUp" }, createHarness().ctx),
      undefined,
    );
  });
});
