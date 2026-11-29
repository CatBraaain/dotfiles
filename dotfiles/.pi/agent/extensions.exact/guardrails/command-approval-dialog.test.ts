import { getKeybindings, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { CommandApprovalDialog } from "./command-approval-dialog.ts";

const QUESTION = "Allow command execution?";
const OPTIONS = [
  "Allow once",
  "Allow in this turn",
  "Allow in this session",
  "No, deny (reason next)",
];
const MATCH = 'matched: {"command":"echo","args":[]}';
const LONG_DETAILS = [
  ...Array.from({ length: 80 }, (_, index) => `echo fixture-${String(index + 1).padStart(2, "0")}`),
  "reason: Review this command",
  MATCH,
].join("\n");

function createDialog(details: string, rows = 24, getScreenLines?: () => string[]) {
  const terminal = { rows };
  const answers: (string | undefined)[] = [];
  const dialog = new CommandApprovalDialog(
    { terminal, mode: "fullscreen", requestRender() {}, getScreenLines },
    { fg: (_color, text) => text, bold: (text) => text },
    getKeybindings(),
    { question: QUESTION, details, options: OPTIONS },
    {
      done: (answer) => answers.push(answer),
      toggleTools() {},
    },
  );
  return { dialog, answers, terminal };
}

function wheelAt(y: number, wheelDelta: number): TuiMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x: 0,
    y,
    screenX: 0,
    screenY: y,
    width: 80,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta,
  };
}

describe("command approval dialog", () => {
  it("shows all short details without a scrollbar", () => {
    const { dialog } = createDialog(`echo fixture\nreason: Review this command\n${MATCH}`);
    const lines = dialog.render(80).map((line) => line.trim());
    assert.deepEqual(lines.slice(1, 5), [
      QUESTION,
      "echo fixture",
      "reason: Review this command",
      MATCH,
    ]);
    assert.equal(dialog.capturesViewportInput, false);
    assert.doesNotMatch(lines.join("\n"), /PgDn|[█│]/);
  });

  it("pages through all details with the question, choices and hints fixed", () => {
    const { dialog } = createDialog(LONG_DETAILS);
    const before = dialog.render(80);
    assert.ok(dialog.capturesViewportInput);
    assert.ok(before.some((line) => line.includes("fixture-01")));
    assert.ok(!before.some((line) => line.includes(MATCH)));

    for (let page = 0; page < 80; page++) dialog.handleInput("\x1b[6~");
    const bottom = dialog.render(80);
    assert.ok(bottom.some((line) => line.includes("reason: Review this command")));
    assert.ok(bottom.some((line) => line.includes(MATCH)));
    for (const label of [QUESTION, ...OPTIONS, "Enter select", "PgDn scroll"]) {
      const beforeRow = before.findIndex((line) => line.includes(label));
      assert.notEqual(beforeRow, -1, label);
      assert.equal(bottom[beforeRow], before[beforeRow], label);
    }
    assert.equal(bottom.length, before.length);

    for (let page = 0; page < 80; page++) dialog.handleInput("\x1b[5~");
    assert.deepEqual(dialog.render(80), before);
  });

  it("scrolls only on wheel events over the body and keeps the selected answer", () => {
    const { dialog, answers } = createDialog(LONG_DETAILS);
    const before = dialog.render(80);
    const questionRow = before.findIndex((line) => line.includes(QUESTION));
    const bodyRow = before.findIndex((line) => line.includes("fixture-01"));
    assert.ok(bodyRow >= 0);
    assert.equal(dialog.handleMouse(wheelAt(questionRow, 1)), undefined);
    assert.deepEqual(dialog.handleMouse(wheelAt(bodyRow, -1)), { handled: true, render: false });
    assert.deepEqual(dialog.handleMouse(wheelAt(bodyRow, 1)), { handled: true, render: true });
    assert.ok(!dialog.render(80).some((line) => line.includes("fixture-01")));
    dialog.handleInput("\r");
    assert.deepEqual(answers, ["Allow once"]);
  });

  it("does not confirm a choice when the terminal is too small to display it", () => {
    const { dialog, answers } = createDialog(LONG_DETAILS, 5);
    assert.match(dialog.render(80).join("\n"), /Enlarge the terminal/);
    dialog.handleInput("\r");
    assert.deepEqual(answers, []);
    dialog.handleInput("\x1b");
    assert.deepEqual(answers, [undefined]);
  });

  it("requires a visible approval dialog when other fullscreen components take its space", () => {
    let screen: string[] = [];
    const { dialog, answers, terminal } = createDialog(LONG_DETAILS, 24, () => screen);
    screen = dialog.render(80).slice(0, -3);
    dialog.handleInput("\r");
    assert.deepEqual(answers, []);
    assert.match(dialog.render(80).join("\n"), /Enlarge the terminal/);

    terminal.rows = 30;
    screen = ["Chat", ...dialog.render(80), "Footer"];
    dialog.handleInput("\r");
    assert.deepEqual(answers, ["Allow once"]);
  });
});
