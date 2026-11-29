import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, jest } from "bun:test";
import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { previewPromptSubmission } from "./preview.ts";

const ESC = "\x1b";
const ESC_RELEASE = "\x1b[27;1:3u";
const DELAY_MS = 2500;

type TerminalListener = Parameters<ExtensionUIContext["onTerminalInput"]>[0];
type WidgetFactory = NonNullable<Parameters<ExtensionUIContext["setWidget"]>[1]>;

function createHarness(mode: ExtensionContext["mode"] = "tui", isIdle = true) {
  let widget: (Component & { dispose?(): void }) | undefined;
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
    setWidget(_key: string, factory?: WidgetFactory, options?: { placement?: string }) {
      widget?.dispose?.();
      widget = factory?.(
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
        } as Parameters<WidgetFactory>[1],
      );
      placement = options?.placement;
    },
  } as unknown as ExtensionUIContext;
  const ctx = { mode, isIdle: () => isIdle, ui };
  return {
    start(text: string, source = "interactive" as const) {
      return previewPromptSubmission({ source, text }, ctx);
    },
    ctx,
    foregroundCalls,
    notifications,
    render(width: number) {
      return widget?.render(width).map((line) => line.trimEnd());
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

  it("immediately previews the submitted text above the editor and wraps it", async () => {
    const harness = createHarness();
    const pending = harness.start("日本語\nalpha beta gamma");
    assert.equal(harness.placement(), "aboveEditor");
    assert.deepEqual(harness.render(10), [
      "██████████",
      "日本語",
      "alpha beta",
      "gamma",
      "██████████",
    ]);
    assert.deepEqual(harness.render(16), [
      "████████████████",
      "日本語",
      "alpha beta gamma",
      "████████████████",
    ]);
    harness.press(ESC);
    await pending;
  });

  it("shows the beginning and end with an omission marker if the preview cannot fit", async () => {
    const harness = createHarness();
    const text = Array.from({ length: 10 }, (_, index) => `Line ${index + 1}`).join("\n");
    const pending = harness.start(text);
    assert.deepEqual(harness.render(10), [
      "██████████",
      "Line 1",
      "Line 2",
      "Line 3",
      "…",
      "Line 8",
      "Line 9",
      "Line 10",
      "██████████",
    ]);
    harness.press(ESC);
    await pending;
  });

  it("animates identical full-height bars above and below the submitted text", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    jest.advanceTimersByTime(DELAY_MS / 2);
    assert.ok(harness.redrawCount() > 0);
    assert.deepEqual(harness.render(10), ["██████████", "prompt", "██████████"]);
    harness.press(ESC);
    await pending;
  });

  it("advances by one tenth every 250 ms without moving between steps", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    const width = 25;
    const stepMs = 250;
    const filledColumnsByStep = [0, 2, 5, 7, 10, 12, 15, 17, 20, 22];

    for (const [step, filledColumns] of filledColumnsByStep.entries()) {
      const expectedBarColors = [
        ["accent", "█".repeat(filledColumns)],
        ["muted", "█".repeat(width - filledColumns)],
      ];
      harness.foregroundCalls.length = 0;
      harness.render(width);
      assert.deepEqual(
        harness.foregroundCalls.slice(0, 2),
        expectedBarColors,
        `start of step ${step}`,
      );

      jest.advanceTimersByTime(stepMs - 1);
      harness.foregroundCalls.length = 0;
      harness.render(width);
      assert.deepEqual(
        harness.foregroundCalls.slice(0, 2),
        expectedBarColors,
        `end of step ${step}`,
      );
      jest.advanceTimersByTime(1);
    }
    assert.equal(await pending, "send");
  });

  it("uses separate theme colors for elapsed progress, the remaining track, and the prompt", async () => {
    const harness = createHarness();
    const pending = harness.start("the prompt");
    jest.advanceTimersByTime(DELAY_MS / 2);
    harness.render(10);
    harness.press(ESC);
    await pending;
    assert.deepEqual(harness.foregroundCalls, [
      ["accent", "█████"],
      ["muted", "█████"],
      ["text", "the prompt"],
    ]);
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
    assert.equal(harness.render(10), undefined);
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
    assert.equal(harness.render(10), undefined);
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

  it("does not consume other keys or the Escape release event", async () => {
    const harness = createHarness();
    const pending = harness.start("prompt");
    assert.equal(harness.press("q"), undefined);
    assert.equal(harness.press(ESC_RELEASE), undefined);
    jest.advanceTimersByTime(DELAY_MS);
    assert.equal(harness.press(ESC), undefined);
    assert.equal(await pending, "send");
  });

  it("does not allow Enter to submit a second prompt during the preview", async () => {
    const harness = createHarness();
    const pending = harness.start("first prompt");
    assert.deepEqual(harness.press("\r"), { consume: true });
    assert.equal(harness.press("n"), undefined);
    harness.press(ESC);
    assert.equal(await pending, "discard");
    assert.equal(harness.press("\r"), undefined);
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
    assert.deepEqual(harness.render(10), ["██████████", "red", "be�ll", "██████████"]);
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
