import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it } from "bun:test";

describe("chat-renderer host rendering", () => {
  it("uses fullscreen groups without changing regular-mode transcript rendering in the Pi host", () => {
    const extensionPath = fileURLToPath(new URL("./extension.ts", import.meta.url));
    const result = spawnSync(
      "node",
      [
        "--input-type=module",
        "-e",
        String.raw`
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const modules = join(homedir(), ".bun", "install", "global", "node_modules");
const { createJiti } = await import(pathToFileURL(join(modules, "jiti", "lib", "jiti.mjs")));
const chunks = join(modules, "@earendil-works", "pi-coding-agent", "dist", "bundle", "chunks");
const virtualChunk = readdirSync(chunks).find(name => /^virtual-modules-.*\.js$/.test(name));
assert.ok(virtualChunk, "Pi must provide the distributed virtual modules");
const { VIRTUAL_MODULES: virtualModules } = await import(pathToFileURL(join(chunks, virtualChunk)));
const jiti = createJiti(import.meta.url, { virtualModules, tryNative: false, fsCache: false });
const host = virtualModules["@earendil-works/pi-coding-agent"];
const tui = virtualModules["@earendil-works/pi-tui"];
const { InteractiveMode } = host;
const extension = await jiti.import(process.argv[1]);
const { stampSuffix } = await jiti.import(join(dirname(process.argv[1]), "stamp-time.ts"));
const { MemoryTerminal } = await jiti.import(join(dirname(process.argv[1]), "test-terminal.ts"));
host.initTheme("purple-dark", false);
const chat = new tui.Container();
const terminal = new MemoryTerminal();
terminal.columns = 80;
terminal.rows = 24;
const mode = Object.assign(Object.create(InteractiveMode.prototype), {
  chatContainer: chat,
  renderer: new tui.TuiAltScreen(terminal, false, undefined, { copyOnSelect: false }),
  options: { tuiMode: "fullscreen" },
  defaultHiddenThinkingLabel: "Thinking...",
  toolOutputExpanded: false,
  loadedResourcesContainer: new tui.Container(),
  pendingMessagesContainer: new tui.Container(),
  extensionWidgetsAbove: new Map(),
  extensionWidgetsBelow: new Map(),
  runtimeHost: { session: { settingsManager: {
    getFullscreenCopyOnSelect: () => false,
    getFullscreenWheelScrollLines: () => "auto",
  } } },
  themeController: { rebindTui() {} },
  rebindExtensionTerminalInputListeners() {},
  showStatus() {},
  renderWidgets() {},
});
mode.ui = new Proxy({}, {
  get(_target, key) {
    const renderer = mode.renderer;
    const value = Reflect.get(renderer, key);
    return typeof value === "function" ? value.bind(renderer) : value;
  },
  set(_target, key, value) {
    return Reflect.set(mode.renderer, key, value);
  },
});
const ui = mode.createExtensionUIContext();
function toggleBulkExpansion() {
  mode.toggleToolOutputExpansion();
}
function clickChatRow(y = 0) {
  chat.handleMouse({
    type: "click", button: "left", x: 0, y, screenX: 0, screenY: y,
    width: 80, height: chat.render(80).length,
  });
}
const handlers = new Map();
extension.default({ on(name, handler) { handlers.set(name, handler); } });
const thinking = { type: "thinking", thinking: "Visible reasoning" };
const call = { type: "toolCall", id: "call", name: "read", arguments: {} };
function assistant(content, hidden = true) {
  return new host.AssistantMessageComponent({ role: "assistant", content, stopReason: "stop" }, hidden, undefined, mode.hiddenThinkingLabel);
}
function lines(component) {
  return component.render(80).map(tui.stripTerminalSequences).map(line => line.trimEnd());
}
function heading(marker, text, stamp) {
  return " " + marker + stampSuffix(" " + text, stamp, 78);
}
const speech = assistant([{ type: "text", text: "Assistant body" }]);
const visible = assistant([thinking], false);
const speechBefore = lines(speech);
const visibleBefore = lines(visible);
chat.addChild(speech);
chat.addChild(visible);
const originalRender = host.ToolExecutionComponent.prototype.render;
const originalSetHiddenThinkingLabel = mode.setHiddenThinkingLabel;
let endedStamps = [];
handlers.get("session_start")({}, { mode: "tui", ui, sessionManager: { getHeader: () => ({ cwd: "/project" }), getSessionFile: () => undefined } });
try {
  assert.equal(mode.setHiddenThinkingLabel, originalSetHiddenThinkingLabel);
  assert.notEqual(host.ToolExecutionComponent.prototype.render, originalRender);
  assert.equal(mode.hiddenThinkingLabel, "");
  assert.deepEqual(lines(speech), speechBefore);
  assert.deepEqual(lines(visible), visibleBefore);
  const first = new host.ToolExecutionComponent("read", "first", { path: "/project/file" }, {}, extension.renderersOf("read"), mode.ui, "/project");
  const second = new host.ToolExecutionComponent("read", "second", { path: "/project/file" }, {}, extension.renderersOf("read"), mode.ui, "/project");
  first.updateResult({ content: [{ type: "text", text: "stored details" }], isError: false, timestamp: new Date(2025, 0, 1, 21, 30, 3).getTime() });
  second.markExecutionStarted();
  const expected = [heading("▸", "2 steps · 2 tools · 1 running  ·  read  Running", "21:30:03")];
  for (const content of [[], [call], [thinking], [thinking, call]]) {
    const middle = assistant(content);
    chat.children = [first, middle, second];
    assert.deepEqual(lines(middle), [], JSON.stringify(content));
    assert.deepEqual(lines(chat), expected, JSON.stringify(content));
    chat.invalidate();
    assert.deepEqual(lines(chat), expected);
    if (content.includes(thinking)) {
      middle.setHideThinkingBlock(false);
      assert.ok(lines(middle).some(line => line.includes("Visible reasoning")));
      middle.setHideThinkingBlock(true);
      assert.deepEqual(lines(middle), []);
    }
  }
  const mixed = assistant([thinking, { type: "text", text: "Assistant body" }, call]);
  assert.deepEqual(lines(mixed), speechBefore);
  const beforeEndMs = Date.now();
  handlers.get("tool_execution_end")({ toolCallId: "second" });
  const afterEndMs = Date.now();
  second.updateResult({ content: [{ type: "text", text: "final process error" }], isError: true });
  const endTime = (ms) => new Date(ms).toTimeString().slice(0, 8);
  endedStamps = [endTime(beforeEndMs), endTime(afterEndMs)];
  assert.ok(
    endedStamps.some(stamp => lines(chat)[0] === heading("▸", "2 steps · 2 tools · Done", stamp)),
    lines(chat)[0],
  );
  const doneHeading = lines(chat)[0];
  clickChatRow();
  const open = lines(chat);
  assert.ok(
    endedStamps.some(stamp => open[0] === heading("▾", "2 steps · 2 tools · Done", stamp)),
    open[0],
  );
  assert.match(open[1], /1 lines\s+21:30:03$/);
  assert.ok(endedStamps.some(stamp => open[2].endsWith(stamp)));
  assert.match(open[2], /final process error/);

  toggleBulkExpansion();
  const bulk = lines(chat);
  assert.equal(bulk[0], open[0]);
  assert.match(bulk.join("\n"), /stored details/);
  assert.match(bulk.join("\n"), /final process error/);
  toggleBulkExpansion();
  assert.deepEqual(lines(chat), open);
  clickChatRow(1);
  assert.deepEqual(lines(chat), [doneHeading]);
  toggleBulkExpansion();
  assert.deepEqual(lines(chat), [doneHeading]);
  toggleBulkExpansion();
  assert.deepEqual(lines(chat), [doneHeading]);

  second.setExpanded(true);
  const expanded = lines(second);
  assert.equal(expanded[0], "");
  assert.equal(expanded.at(-1), "");
  assert.ok(expanded.length > 1);
  let codemode;
  host.createCodemodeExtension()({ on() {}, registerTool(tool) { codemode = tool; } });
  for (const name of ["read", "codemode", "recontext"]) {
    const row = new host.ToolExecutionComponent(name, name, { code: "text(1)", path: "/project/file" }, {}, extension.renderersOf(name, () => name === "codemode" ? codemode : undefined), mode.ui, "/project");
    row.updateResult({ content: [{ type: "text", text: "details" }], details: { context: "context details" }, isError: false });
    row.setExpanded(true);
    const raw = row.render(80);
    assert.equal(raw[0], "");
    assert.equal(raw.at(-1), "");
    for (const line of [raw[1], raw.at(-2)]) {
      assert.equal(tui.stripTerminalSequences(line).trim(), "");
      assert.ok(line.includes("\x1b[48;"));
    }
    assert.deepEqual(row.render(80), raw);
  }
  chat.children = [first, speech, second];
  const separated = lines(chat);
  const lastHeading = separated.at(-1);
  assert.ok(endedStamps.some(stamp => lastHeading === heading("▸", "1 step · 1 tool · Done", stamp)), lastHeading);
  assert.deepEqual(separated.slice(0, -1), [heading("▸", "1 step · 1 tool · Done", "21:30:03"), ...speechBefore, ""]);
  verifyModeSwitch(first, second);
  verifyRegularRedraw();
} finally {
  mode.renderer.stop();
  handlers.get("session_shutdown")({}, { mode: "tui", ui });
}

function verifyModeSwitch(first, second) {
  chat.children = [first, second];
  second.setExpanded(false);
  clickChatRow();
  first.setExpanded(true);
  const fullscreen = lines(chat);
  assert.ok(
    endedStamps.some(stamp => fullscreen[0] === heading("▾", "1 step · 2 tools · Done", stamp)),
    fullscreen[0],
  );
  assert.match(fullscreen.join("\n"), /stored details/);

  const editor = new tui.Input();
  mode.fullscreenLayoutRoot = new tui.VStack([
    { component: new tui.ScrollView(chat, { primary: true, follow: "end" }), grow: 1, basis: 0 },
    { component: editor, basis: 1 },
  ]);
  mode.mountInteractiveTui(mode.renderer, [chat, editor]);
  mode.renderer.setFocus(editor);
  mode.renderer.start();
  mode.renderer.renderNow();
  terminal.input("a");

  assert.equal(mode.switchTuiMode("regular", false), true);
  mode.renderer.renderNow();
  assert.equal(mode.renderer.getFocusedComponent(), editor);
  const regular = lines(chat).map(line => line.trim()).filter(Boolean);
  assert.deepEqual(regular.slice(0, -1), ["read ./file", "stored details"]);
  const collapsedRow = regular.at(-1) ?? "";
  assert.match(collapsedRow, /^read \.\/file — final process error\s+\d{2}:\d{2}:\d{2}$/);
  assert.ok(endedStamps.some(stamp => collapsedRow.endsWith(stamp)), collapsedRow);
  terminal.input("b");

  assert.equal(mode.switchTuiMode("fullscreen", false), true);
  mode.renderer.renderNow();
  assert.equal(mode.renderer.getFocusedComponent(), editor);
  assert.deepEqual(lines(chat), fullscreen);
  terminal.input("c");
  assert.equal(editor.getValue(), "abc");

  assert.equal(mode.switchTuiMode("regular", false), true);
  toggleBulkExpansion();
  assert.match(lines(chat).join("\n"), /stored details[\s\S]+final process error/);
  assert.doesNotMatch(lines(chat).join("\n"), /[▸▾]/);
  toggleBulkExpansion();
  assert.deepEqual(lines(chat), [...lines(first), ...lines(second)]);
  assert.equal(lines(chat).length, 2);
}

function verifyRegularRedraw() {
  const renderer = mode.renderer;
  assert.equal(renderer.mode, "regular");
  chat.clear();
  for (let index = 0; index < 40; index++) {
    const path = "/project/file-" + index;
    const row = new host.ToolExecutionComponent("read", path, { path }, {}, extension.renderersOf("read"), mode.ui, "/project");
    row.markExecutionStarted();
    chat.addChild(row);
  }
  renderer.renderNow();
  const before = lines(chat);
  assert.equal(before.length, 40);
  assert.ok(before.every(line => line.endsWith("Running...")));
  const redrawsBefore = renderer.fullRedraws;
  const writesBefore = terminal.writes.length;
  chat.children.at(-1).updateResult({ content: [{ type: "text", text: "last output" }], isError: false });
  renderer.renderNow();
  const after = lines(chat);
  assert.equal(after.length, before.length);
  assert.deepEqual(after.slice(0, -1), before.slice(0, -1));
  assert.match(after.at(-1), /1 lines$/);
  const terminalDelta = terminal.writes.slice(writesBefore).join("");
  assert.match(tui.stripTerminalSequences(terminalDelta), /1 lines/);
  assert.equal(renderer.fullRedraws, redrawsBefore);
  assert.doesNotMatch(terminalDelta, /\x1b\[3J/);
}
assert.equal(mode.hiddenThinkingLabel, "Thinking...");
assert.equal(host.ToolExecutionComponent.prototype.render, originalRender);
`,
        extensionPath,
      ],
      { encoding: "utf8", timeout: 20_000 },
    );
    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }, 30_000);
});
