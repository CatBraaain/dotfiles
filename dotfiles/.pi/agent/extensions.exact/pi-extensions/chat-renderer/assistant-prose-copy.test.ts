import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { it } from "bun:test";

it("copies fullscreen assistant prose through the installed Pi host", () => {
  const result = spawnSync(
    "node",
    [
      "--input-type=module",
      "-e",
      String.raw`
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const modules = join(homedir(), ".bun", "install", "global", "node_modules");
const { createJiti } = await import(pathToFileURL(join(modules, "jiti", "lib", "jiti.mjs")));
const chunks = join(modules, "@earendil-works", "pi-coding-agent", "dist", "bundle", "chunks");
const virtualChunk = readdirSync(chunks).find(name => /^virtual-modules-.*\.js$/.test(name));
assert.ok(virtualChunk, "Pi must provide the distributed virtual modules");
const { VIRTUAL_MODULES: virtualModules } = await import(pathToFileURL(join(chunks, virtualChunk)));
const jiti = createJiti(import.meta.url, { virtualModules, tryNative: false, fsCache: false });
const agent = virtualModules["@earendil-works/pi-coding-agent"];
const tui = virtualModules["@earendil-works/pi-tui"];
const directory = process.argv[1];
const { installAssistantProseCopy } = await jiti.import(join(directory, "assistant-prose-copy.ts"));
const { MemoryTerminal } = await jiti.import(join(directory, "test-terminal.ts"));
agent.initTheme("dark", false);

function message(text) {
  return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 1700000000000 };
}

function fixture(t, text, {
  width = 5, height = 30, copyOnSelect = true, outputPad = 1, scrollbar = "hidden", transformers = [],
} = {}) {
  const terminal = new MemoryTerminal();
  terminal.columns = width;
  terminal.rows = height;
  const copied = [];
  const screen = new tui.TuiAltScreen(terminal, false, undefined, {
    copyOnSelect,
    copySelection: async payload => { copied.push(payload); return true; },
  });
  const assistant = new agent.AssistantMessageComponent(
    message(text), false, agent.getMarkdownTheme(), undefined, outputPad, transformers,
  );
  const transcript = new tui.Container();
  const document = new tui.Container();
  transcript.addChild(assistant);
  document.addChild(transcript);
  const editor = new tui.Text("editor\nelement", 0, 0);
  const view = new tui.ScrollView(document, { follow: "end", primary: true, scrollbar });
  screen.setLayoutRoot(new tui.VStack([
    { component: view, basis: 0, grow: 1, shrink: 1, minSize: 1 },
    { component: editor, basis: 3, shrink: 1, minSize: 1 },
  ]));
  screen.start();
  screen.renderNow();
  t.after(() => screen.stop());
  return { terminal, screen, document, transcript, assistant, view, copied };
}

function mouse(terminal, point, button = 0, release = false) {
  terminal.input("\x1b[<" + button + ";" + (point.col + 1) + ";" + (point.row + 1) + (release ? "m" : "M"));
}

function click(terminal, point) {
  mouse(terminal, point);
  mouse(terminal, point, 0, true);
}

function drag(terminal, start, end) {
  mouse(terminal, start);
  mouse(terminal, end, 32);
  mouse(terminal, end, 0, true);
}

function screenRows(screen) {
  return screen.getScreenLines().map(tui.stripTerminalSequences);
}

function rowOf(lines, text, from = 0) {
  const index = lines.findIndex((line, row) => row >= from && line.trim() === text);
  assert.ok(index >= 0, "row not found: " + JSON.stringify(text));
  return index;
}

const firstRow = { row: 1, col: 0 };
const secondRow = { row: 2, col: 4 };

await test("identical rendered rows retain each source's boundaries, including after a same-display update", t => {
  const fixtureState = fixture(t, "abcdef");
  const { terminal, screen, document, assistant, copied } = fixtureState;
  const baseline = document.render(5);
  const baselineScreen = screen.previousScreen.slice();
  const dispose = installAssistantProseCopy();
  t.after(dispose);
  screen.renderNow();
  assert.deepEqual(screen.previousScreen, baselineScreen);
  for (const text of ["abcdef", "abc def", "abc  def", "abc\ndef"]) {
    screen.resetTextSelection();
    assistant.updateContent(message(text));
    screen.renderNow();
    assert.equal(document.render(5), baseline);
    drag(terminal, firstRow, secondRow);
    assert.equal(copied.at(-1), text, JSON.stringify(text));
    assert.equal(screen.getActiveSelectionText(), " abc\n def");
  }
  assert.equal(copied.length, 4);
});

await test("copies assistant prose after a preceding tool group changes height", t => {
  const { installToolRowFolding } = jiti(join(directory, "tool-rows.ts"));
  const theme = { fg: (_, text) => text, bg: (_, text) => text, getBgAnsi: () => "" };
  t.after(installAssistantProseCopy());
  const { terminal, screen, transcript, assistant, copied } = fixture(t, "abc def");
  t.after(installToolRowFolding(row => row.toolName, theme, { transcript, getTuiMode: () => screen.mode }));
  transcript.removeChild(assistant);
  for (const name of ["read", "ls"]) {
    transcript.addChild(new agent.ToolExecutionComponent(name, name, {}, {}, undefined, screen, directory));
  }
  transcript.addChild(assistant);
  screen.renderNow();
  for (const marker of ["▸", "▾"]) {
    const lines = screen.getScreenLines().map(tui.stripTerminalSequences);
    const groupRow = lines.findIndex(line => line.includes(marker));
    const proseRow = lines.findIndex(line => line.trim() === "abc");
    assert.ok(groupRow >= 0 && proseRow > groupRow);
    drag(terminal, { row: proseRow, col: 0 }, { row: proseRow + 1, col: 4 });
    assert.equal(copied.at(-1), "abc def");
    screen.resetTextSelection();
    click(terminal, { row: groupRow, col: 1 });
    screen.renderNow();
  }
  assert.deepEqual(copied, ["abc def", "abc def"]);
});

await test("key copy keeps source line endings, empty lines and partial wide-character selections", async t => {
  t.after(installAssistantProseCopy());
  const { terminal, screen, copied } = fixture(t, "A界  \r\nB字\r\n \r\n\r\n段落Z", {
    width: 12, copyOnSelect: false,
  });
  drag(terminal, { row: 4, col: 2 }, { row: 1, col: 3 });
  assert.deepEqual(copied, []);
  await agent.InteractiveMode.prototype.handleCopyCommand.call({ ui: screen }, { preferSelection: true });
  assert.deepEqual(copied, ["界  \r\nB字\r\n \r\n\r\n段"]);
});

await test("Markdown hard breaks restore only the spaces consumed before the newline", t => {
  t.after(installAssistantProseCopy());
  for (const text of ["a \u3000  \nb", "a \u3000 \nb", "a \u3000\\\nb"]) {
    const { terminal, copied } = fixture(t, text, { width: 8 });
    drag(terminal, firstRow, { row: 2, col: 7 });
    assert.deepEqual(copied, [text.replace("\\\n", "\n")], JSON.stringify(text));
  }
  const { terminal, screen, copied } = fixture(t, "abc \x60a  \nb\x60 xyz", { width: 8 });
  drag(terminal, firstRow, { row: 2, col: 7 });
  assert.ok(screen.getActiveSelectionText());
  assert.deepEqual(copied, [screen.getActiveSelectionText()]);
});

await test("a fully selected tab is restored but a partial tab falls back to standard copy", t => {
  t.after(installAssistantProseCopy());
  const { terminal, screen, copied } = fixture(t, "ab\tcd", { width: 10 });
  drag(terminal, { row: 1, col: 1 }, { row: 1, col: 7 });
  assert.deepEqual(copied, ["ab\tcd"]);
  screen.resetTextSelection();
  drag(terminal, { row: 1, col: 4 }, { row: 1, col: 7 });
  assert.deepEqual(copied, ["ab\tcd", screen.getActiveSelectionText()]);
});

await test("styled paragraph text copies visible characters without Markdown syntax", t => {
  t.after(installAssistantProseCopy());
  const { terminal, copied } = fixture(t, "**abc** def", {
    transformers: [text => text.replace("abc", "\x1b[31mabc\x1b[39m")],
  });
  drag(terminal, firstRow, secondRow);
  assert.deepEqual(copied, ["abc def"]);
});

await test("a transformed quote copies visible text only while it renders exactly as its source", t => {
  t.after(installAssistantProseCopy());
  const quote = [text => "> " + text];
  const { document: proseDocument } = fixture(t, "abcd", { width: 4 });
  const narrow = fixture(t, "abcd", { width: 4, transformers: quote });
  assert.deepEqual(narrow.document.render(4), proseDocument.render(4));
  drag(narrow.terminal, firstRow, { row: 2, col: 3 });
  assert.deepEqual(narrow.copied, ["abcd"]);
  const wide = fixture(t, "abcd", { width: 8, transformers: quote });
  drag(wide.terminal, { row: 1, col: 0 }, { row: 1, col: 6 });
  assert.deepEqual(wide.copied, [wide.screen.getActiveSelectionText()]);
});

await test("copies wrapped code blocks without display line breaks", t => {
  t.after(installAssistantProseCopy());
  const fence = "\x60\x60\x60";
  const { terminal, screen, copied } = fixture(t, fence + "ts\nconst longVariableName = someFunction(argumentA, argumentB);\nconst x = 1;\n" + fence, {
    width: 20,
  });
  const lines = screenRows(screen);
  const open = rowOf(lines, fence + "ts");
  const close = rowOf(lines, fence, open + 1);
  drag(terminal, { row: open, col: 0 }, { row: close, col: 3 });
  assert.deepEqual(copied, [fence + "ts\n  const longVariableName = someFunction(argumentA, argumentB);\n  const x = 1;\n" + fence]);
  screen.resetTextSelection();
  drag(terminal, { row: rowOf(lines, "someFunction(argum"), col: 5 }, { row: rowOf(lines, "entA, argumentB);"), col: 5 });
  assert.deepEqual(copied.at(-1), "Function(argumentA,");
});

await test("copies wrapped list items without display line breaks", t => {
  t.after(installAssistantProseCopy());
  const { terminal, screen, copied } = fixture(t, "- abc def ghi jkl\n- mno", { width: 12 });
  const lines = screenRows(screen);
  const first = rowOf(lines, "- abc def");
  const last = rowOf(lines, "- mno");
  drag(terminal, { row: first, col: 0 }, { row: last, col: 5 });
  assert.deepEqual(copied, ["- abc def ghi jkl\n- mno"]);
  for (const { col, expected } of [{ col: 0, expected: "ghi jkl\n- mno" }, { col: 2, expected: "ghi jkl\n- mno" }, { col: 4, expected: "hi jkl\n- mno" }]) {
    screen.resetTextSelection();
    drag(terminal, { row: first + 1, col }, { row: last, col: 5 });
    assert.equal(copied.at(-1), expected, "col " + col);
  }
});

await test("copies across blocks that touch without a blank line", t => {
  t.after(installAssistantProseCopy());
  const fence = "\x60\x60\x60";
  for (const { text, width, first, last, col, expected } of [
    { text: fence + "\nabc def\n" + fence + "\npara two", width: 20, first: fence, last: "para two", col: 8,
      expected: fence + "\n  abc def\n" + fence + "\n\npara two" },
    { text: "abc def\n- item one", width: 12, first: "abc def", last: "- item one", col: 10,
      expected: "abc def\n- item one" },
  ]) {
    const { terminal, screen, copied } = fixture(t, text, { width });
    const lines = screenRows(screen);
    drag(terminal, { row: rowOf(lines, first), col: 0 }, { row: rowOf(lines, last), col });
    assert.deepEqual(copied, [expected], text);
  }
});

await test("copies wrapped headings without display line breaks", t => {
  t.after(installAssistantProseCopy());
  const { terminal, screen, copied } = fixture(t, "# abc def ghi", { width: 10 });
  const lines = screenRows(screen);
  drag(terminal, { row: rowOf(lines, "abc def"), col: 1 }, { row: rowOf(lines, "ghi"), col: 3 });
  assert.deepEqual(copied, ["abc def ghi"]);
});

await test("copies tabs inside a code block as the three spaces Pi displays", t => {
  t.after(installAssistantProseCopy());
  const fence = "\x60\x60\x60";
  const { terminal, screen, copied } = fixture(t, fence + "\na\tb\n" + fence, { width: 12 });
  const lines = screenRows(screen);
  drag(terminal, { row: rowOf(lines, fence), col: 1 }, { row: rowOf(lines, fence, 2), col: 3 });
  assert.deepEqual(copied, [fence + "\n  a   b\n" + fence]);
});

await test("copies quotes and tables that fit the width as displayed", t => {
  t.after(installAssistantProseCopy());
  for (const { text, width, first, last, col, expected } of [
    { text: "> abc def", width: 20, first: "│ abc def", last: "│ abc def", col: 9, expected: "│ abc def" },
    { text: "a | b\n-- | --\nx | y", width: 12, first: "┌───┬───┐", last: "└───┴───┘", col: 11,
      expected: "┌───┬───┐\n│ a │ b │\n├───┼───┤\n│ x │ y │\n└───┴───┘" },
  ]) {
    const { terminal, screen, copied } = fixture(t, text, { width });
    const lines = screenRows(screen);
    drag(terminal, { row: rowOf(lines, first), col: 0 }, { row: rowOf(lines, last), col });
    assert.deepEqual(copied, [expected], text);
  }
});

await test("keeps the blank row after a code block when the selection ends on it", t => {
  t.after(installAssistantProseCopy());
  const fence = "\x60\x60\x60";
  const { terminal, screen, copied } = fixture(t, fence + "\nabc def\n" + fence + "\npara two", {
    width: 20,
  });
  const lines = screenRows(screen);
  const open = rowOf(lines, fence);
  assert.equal(lines[open + 3].trim(), "");
  drag(terminal, { row: open, col: 0 }, { row: open + 3, col: 0 });
  assert.deepEqual(copied, [fence + "\n  abc def\n" + fence + "\n"]);
});

await test("keeps the native clipboard text when the selection cannot be matched", t => {
  t.after(installAssistantProseCopy());
  const fence = "\x60\x60\x60";
  const code = fence + "js\ncode\n" + fence;
  for (const { text, width, first, last } of [
    { text: "abc def", width: 5, first: 0, last: 2 },
    { text: "abc def\n\n" + code, width: 12, first: { after: "abc def" }, last: { at: fence } },
    { text: code + "\n\nabc def", width: 12, first: { at: fence + "js" }, last: { after: fence } },
    { text: "> abc def", width: 6, first: { at: "│ ab" }, last: { at: "│ f" } },
    { text: "aaaa | bbbb\n-- | --\nxxxxxxxxxx | y", width: 12, first: { at: "┌────┬───┐" }, last: { at: "└────┴───┘" } },
  ]) {
    const { terminal, screen, copied } = fixture(t, text, { width });
    const lines = screenRows(screen);
    const row = spec => typeof spec === "number" ? spec
      : "at" in spec ? rowOf(lines, spec.at) : rowOf(lines, spec.after) + 1;
    drag(terminal, { row: row(first), col: 0 }, { row: row(last), col: width - 1 });
    const native = screen.getActiveSelectionText();
    assert.ok(native, text);
    assert.deepEqual(copied, [native], text);
  }
});

await test("dragging within a user message or the input dock keeps Pi's native selection", t => {
  t.after(installAssistantProseCopy());
  const { terminal, screen, transcript, copied } = fixture(t, "abc def", { width: 12 });
  transcript.addChild(new agent.UserMessageComponent("abc def"));
  screen.renderNow();
  for (const row of [3, 27]) {
    screen.resetTextSelection();
    drag(terminal, { row, col: 0 }, { row, col: 5 });
    const native = screen.getActiveSelectionText();
    assert.ok(native, String(row));
    assert.equal(copied.at(-1), native);
  }
  assert.equal(copied.length, 2);
});

await test("movement from word and line selections uses Pi's boundaries; clicks keep native copy", t => {
  t.after(installAssistantProseCopy());
  for (const { clicks, granularity } of [{ clicks: 2, granularity: "word" }, { clicks: 3, granularity: "line" }]) {
    const { terminal, screen, copied } = fixture(t, "abc def");
    const start = { row: 1, col: 2 };
    for (let count = 0; count < clicks; count++) click(terminal, start);
    assert.equal(screen.selectionGranularity, granularity);
    assert.equal(copied.at(-1), screen.getActiveSelectionText());
    screen.resetTextSelection();
    for (let count = 1; count < clicks; count++) click(terminal, start);
    drag(terminal, start, { row: 2, col: 2 });
    assert.equal(screen.selectionGranularity, granularity);
    assert.equal(copied.at(-1), "abc def");
  }
});

await test("a scrollbar over body cells keeps native copy, but vertical clipping and dedicated columns do not", t => {
  t.after(installAssistantProseCopy());
  for (const { scrollbar, width, outputPad, expected } of [
    { scrollbar: "auto", width: 5, outputPad: 0, expected: "klmno\npqrst" },
    { scrollbar: "always", width: 6, outputPad: 0, expected: "klmnopqrst" },
    { scrollbar: "auto", width: 5, outputPad: 1, expected: "pqrstu" },
    { scrollbar: "hidden", width: 5, outputPad: 1, expected: "pqrstu" },
  ]) {
    const { terminal, screen, view, copied } = fixture(t, "abcdefghijklmnopqrstuvwxyz", {
      width, height: 7, outputPad, scrollbar,
    });
    view.markScrollbarActivity();
    screen.renderNow();
    if (scrollbar === "auto") assert.match(tui.stripTerminalSequences(screen.getScreenLines()[0]), /[│┃]$/);
    drag(terminal, { row: 0, col: 0 }, { row: 1, col: width - 1 });
    assert.deepEqual(copied, [expected], scrollbar + " / " + outputPad);
  }
  const { terminal, screen, view, copied } = fixture(t, "abcdefghijklmnopqrstuvwxyz\n\nabc  \n12345", {
    width: 5, height: 7, outputPad: 0, scrollbar: "auto",
  });
  view.markScrollbarActivity();
  screen.renderNow();
  assert.match(tui.stripTerminalSequences(screen.getScreenLines()[3]), /[│┃]$/);
  drag(terminal, { row: 2, col: 0 }, { row: 3, col: 2 });
  assert.deepEqual(copied, ["abc  \n123"]);
});

await test("an update not yet drawn keeps the standard copy path", t => {
  t.after(installAssistantProseCopy());
  const { terminal, screen, assistant, copied } = fixture(t, "abc  def");
  terminal.input("\x1b[<0;1;2M");
  terminal.input("\x1b[<32;5;3M");
  assistant.updateContent(message("abcdef"));
  terminal.input("\x1b[<0;5;3m");
  assert.deepEqual(copied, [screen.getActiveSelectionText()]);
});

await test("repeated copies reuse the projection of the same long painted reply", async t => {
  t.after(installAssistantProseCopy());
  const selected = "a".repeat(78) + " " + "b".repeat(78);
  const source = ("word ".repeat(25).trimEnd() + "\n\n").repeat(1200) + selected;
  const { terminal, screen, copied } = fixture(t, source, { width: 80, copyOnSelect: false });
  drag(terminal, { row: 25, col: 0 }, { row: 26, col: 79 });
  const renderBlock = tui.Markdown.prototype.renderBlock;
  let renderedBlocks = 0;
  tui.Markdown.prototype.renderBlock = function (...args) {
    renderedBlocks++;
    return renderBlock.apply(this, args);
  };
  t.after(() => { tui.Markdown.prototype.renderBlock = renderBlock; });
  await screen.copyActiveSelectionToClipboard();
  const afterFirstCopy = renderedBlocks;
  assert.ok(afterFirstCopy >= 1200);
  for (let index = 0; index < 10; index++) await screen.copyActiveSelectionToClipboard();
  assert.equal(renderedBlocks, afterFirstCopy);
  assert.deepEqual(copied, Array(11).fill(selected));
});

await test("session shutdown restores native copy and removes the Markdown hook", async t => {
  const nativeCopy = tui.TuiAltScreen.prototype.copyTextToClipboard;
  const nativeRender = tui.Markdown.prototype.render;
  const loaded = await agent.discoverAndLoadExtensions([join(directory, "extension.ts")], directory, directory);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  loaded.runtime.getSettings = () => ({ terminal: { showImages: false } });
  const { handlers, markdownTransformer } = loaded.extensions[0];
  assert.ok(markdownTransformer?.messageTypes.has("assistant"));
  const transformer = markdownTransformer.transformer;
  const source = "**abc** def";
  const ctx = {
    mode: "tui", cwd: directory,
    sessionManager: { getHeader: () => undefined, getSessionFile: () => undefined },
    ui: { theme: agent.theme, setWidget() {}, setHiddenThinkingLabel() {} },
  };
  const [start] = handlers.get("session_start");
  const [shutdown] = handlers.get("session_shutdown");
  await start({}, ctx);
  t.after(() => shutdown({}, ctx));
  assert.notEqual(transformer(source, { messageType: "assistant", availableWidth: 3 }), source);
  const { terminal, screen, copied } = fixture(t, source, { transformers: [transformer] });
  drag(terminal, firstRow, secondRow);
  assert.deepEqual(copied, ["abc def"]);
  shutdown({}, ctx);
  assert.equal(tui.TuiAltScreen.prototype.copyTextToClipboard, nativeCopy);
  assert.equal(tui.Markdown.prototype.render, nativeRender);
  screen.resetTextSelection();
  drag(terminal, firstRow, secondRow);
  assert.deepEqual(copied, ["abc def", " abc\n def"]);
});
`,
      fileURLToPath(new URL(".", import.meta.url)),
    ],
    { encoding: "utf8", timeout: 20_000, env: { ...process.env, TMUX: "" } },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, [result.stderr, result.stdout].filter(Boolean).join("\n"));
}, 30_000);
