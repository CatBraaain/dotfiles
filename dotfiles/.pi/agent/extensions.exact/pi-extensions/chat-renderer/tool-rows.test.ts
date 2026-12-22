import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  AssistantMessageComponent,
  CompactionSummaryMessageComponent,
  createCodemodeExtension,
  CustomMessageComponent,
  initTheme,
  InteractiveMode,
  UserMessageComponent,
  ToolExecutionComponent,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  Input,
  resetCapabilitiesCache,
  setCapabilities,
  Spacer,
  stripTerminalSequences,
  Text,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { spinnerTimers } from "../shared/spinner-timers.ts";
import toolRendererExtension, {
  formatCollapsedToolRow,
  renderersOf,
  type ToolRenderers,
} from "./extension.ts";
import { MemoryTerminal, terminalClick } from "./test-terminal.ts";
import { installToolRowFolding, invalidateCollapsedToolRowStamps } from "./tool-rows.ts";

const { CustomEntryComponent } = await import(
  new URL(
    "./modes/interactive/components/custom-entry.js",
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  ).href
);

const { theme: activeTheme } = await import(
  new URL(
    "./modes/interactive/theme/theme.js",
    import.meta.resolve("@earendil-works/pi-coding-agent"),
  ).href
);

const plainTheme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
  bg: (_color: string, text: string) => text,
  getBgAnsi: (_color: string) => "",
} as Theme;
const fakeTui = { requestRender() {} } as unknown as TUI;
const toolNames = [
  "bash",
  "read",
  "write",
  "edit",
  "grep",
  "find",
  "ls",
  "ask_permission",
  "codemode",
  "mcp__stealthweb__search",
  "mcp__stealthweb__fetch",
  "subagent",
  "recontext",
  "session_search",
  "agent",
  "powershell",
  "mystery_tool",
  "constructor",
];
const args = {
  command: "echo 日本語\necho second",
  path: "wide/日本語.txt",
  pattern: "match",
  content: "written\nlast written line",
  edits: [{ oldText: "before", newText: "after" }],
  query: "query",
  url: "https://example.test",
  agent: "junior",
  task: "child task",
  code: "text(1);",
  action: "search",
  prompt: "initial request",
};
const tinyPng =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7l8AAAAASUVORK5CYII=";

function codemodeDefinition(): ToolRenderers {
  let definition: ToolRenderers | undefined;
  createCodemodeExtension()({
    on() {},
    registerTool(tool: ToolRenderers) {
      definition = tool;
    },
  } as unknown as ExtensionAPI);
  return definition!;
}

function createRow(
  name = "read",
  tui: TUI = fakeTui,
  next?: ToolRenderers,
): ToolExecutionComponent {
  return new ToolExecutionComponent(
    name,
    `${name}-id`,
    name === "codemode" ? { code: args.code } : args,
    {},
    renderersOf(name, () => next ?? (name === "codemode" ? codemodeDefinition() : undefined)),
    tui,
    "/project",
  );
}

function clickEvent(y = 0, width = 80, height = 1): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 0,
    y,
    screenX: 0,
    screenY: y,
    width,
    height,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

function renderedText(row: ToolExecutionComponent): string {
  return row
    .render(120)
    .map((line) => stripTerminalSequences(line).trimEnd())
    .join("\n");
}

function toggleExpanded(row: ToolExecutionComponent): void {
  row.setExpanded(!(row as unknown as { expanded: boolean }).expanded);
}

function fullscreenMode(): "fullscreen" {
  return "fullscreen";
}

let dispose: () => void;
let transcript: Container;
beforeEach(() => {
  initTheme("dark", false);
  transcript = new Container();
  dispose = installToolRowFolding(
    (row, width) => formatCollapsedToolRow(row, plainTheme, width),
    plainTheme,
    { transcript, getTuiMode: fullscreenMode },
  );
});
afterEach(() => {
  dispose();
  resetCapabilitiesCache();
});

describe("subagent spinner redraws", () => {
  const originalTimers = { ...spinnerTimers };
  let tick: (() => void) | undefined;
  let intervalMs: number | undefined;
  let redraws: number;

  beforeEach(() => {
    tick = undefined;
    intervalMs = undefined;
    redraws = 0;
    spinnerTimers.set = (callback, interval) => {
      assert.equal(tick, undefined);
      tick = callback;
      intervalMs = interval;
      return callback as unknown as ReturnType<typeof setInterval>;
    };
    spinnerTimers.clear = () => {
      tick = undefined;
    };
  });

  afterEach(() => {
    dispose();
    Object.assign(spinnerTimers, originalTimers);
  });

  function createPendingRow() {
    const row = createRow("subagent", {
      requestRender() {
        redraws++;
      },
    } as unknown as TUI);
    const child = { agent: "junior", task: "child task", pending: true, actions: [], messages: [] };
    row.updateResult({ content: [], details: { results: [child] }, isError: false }, true);
    return { child, row };
  }

  it("does not schedule a redraw for a folded pending row", () => {
    const { row } = createPendingRow();
    assert.doesNotMatch(renderedText(row), /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
    assert.equal(tick, undefined);
  });

  it("requests one redraw every 80 ms for rendered expanded spinners", () => {
    const { row: first } = createPendingRow();
    const { row: second } = createPendingRow();
    first.setExpanded(true);
    second.setExpanded(true);

    spinnerTimers.now = () => 0;
    assert.match(renderedText(first), /⠋ junior/);
    renderedText(second);
    assert.equal(intervalMs, 80);
    spinnerTimers.now = () => 80;
    assert.ok(tick);
    tick();

    assert.equal(redraws, 1);
    assert.match(renderedText(first), /⠙ junior/);
    tick();
    assert.equal(redraws, 2);
  });

  it("does not request a redraw if the previously drawn row is folded before the tick", () => {
    const { row } = createPendingRow();
    row.setExpanded(true);
    row.render(80);
    assert.ok(tick);

    row.setExpanded(false);
    tick();

    assert.equal(redraws, 0);
    assert.equal(tick, undefined);
  });

  it("does not request a redraw once the child finishes", () => {
    const { row, child } = createPendingRow();
    row.setExpanded(true);
    row.render(80);
    assert.ok(tick);

    child.pending = false;
    tick();

    assert.equal(redraws, 0);
    assert.equal(tick, undefined);
  });

  it("waits for the replacement result to render before requesting its next frame", () => {
    const { row, child } = createPendingRow();
    row.setExpanded(true);
    row.render(80);
    assert.ok(tick);

    row.updateResult({ content: [], details: { results: [{ ...child }] }, isError: false }, true);
    tick();

    assert.equal(redraws, 0);
    assert.equal(Boolean(tick), false);

    row.render(80);
    assert.ok(tick);
    tick();
    assert.equal(redraws, 1);
  });

  it("cancels the animation timer on dispose", () => {
    const { row } = createPendingRow();
    row.setExpanded(true);
    row.render(80);
    assert.ok(tick);

    dispose();

    assert.equal(tick, undefined);
  });
});

describe("collapsed row left alignment", () => {
  for (const outputPad of [0, 1, 2]) {
    it(`keeps every execution state on the outputPad=${outputPad} baseline at every width`, () => {
      const row = createRow("bash");
      row.setOutputPad(outputPad);
      row.updateArgs({ command: "echo 日本語😀" });
      const result = {
        content: [{ type: "text", text: "日本語😀 progress" }],
        isError: false,
        durationMs: 1200,
      };
      for (const state of ["arguments", "running", "partial", "success", "error"] as const) {
        if (state === "running") row.markExecutionStarted();
        if (state === "partial") row.updateResult(result, true);
        if (state === "success") row.updateResult(result);
        if (state === "error") row.updateResult({ ...result, isError: true });
        for (const width of [0, 1, 2, 10, 40, 120]) {
          const lines = row.render(width);
          const line = lines[0]!;
          const plain = stripTerminalSequences(line);
          const expectedPadding = Math.min(outputPad, Math.max(0, width - 1));
          const context = `${state}, outputPad=${outputPad}, width=${width}`;
          assert.equal(lines.length, 1, context);
          assert.ok(visibleWidth(line) <= width, context);
          assert.equal(plain.search(/\S/), width === 0 ? -1 : expectedPadding, context);
        }
      }
    });
  }

  it("matches message and expanded tool baselines after padding changes and resize", () => {
    const row = createRow("read");
    row.updateResult({ content: [{ type: "text", text: "alpha\nbeta" }], isError: false });
    const user = new UserMessageComponent("User body");
    const assistant = new AssistantMessageComponent({
      role: "assistant",
      content: [{ type: "text", text: "Assistant body" }],
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 0,
    });
    for (const outputPad of [1, 0, 2, 1]) {
      row.setOutputPad(outputPad);
      user.setOutputPad(outputPad);
      assistant.setOutputPad(outputPad);
      for (const width of [120, 40, 10, 40]) {
        for (const component of [user, assistant]) {
          const body = component
            .render(width)
            .map(stripTerminalSequences)
            .find((line) => line.trim() !== "")!;
          assert.equal(body.search(/\S/), outputPad);
        }
        assert.equal(stripTerminalSequences(row.render(width)[0]!).search(/\S/), outputPad);
        row.setExpanded(true);
        const details = row
          .render(width)
          .map(stripTerminalSequences)
          .filter((line) => line.trim() !== "");
        assert.ok(details.length > 1);
        assert.ok(details.every((line) => line.search(/\S/) === outputPad));
        row.setExpanded(false);
        assert.equal(stripTerminalSequences(row.render(width)[0]!).search(/\S/), outputPad);
      }
    }
  });

  for (const expanded of [false, true]) {
    it(`keeps the fallback gutter and full-row background when expanded=${expanded}`, () => {
      dispose();
      const backgrounds: Array<{ color: string; text: string }> = [];
      const theme = {
        ...plainTheme,
        bg(color: string, text: string) {
          backgrounds.push({ color, text });
          return text;
        },
      } as Theme;
      dispose = installToolRowFolding(() => {
        throw new Error("summary failed");
      }, theme);
      const row = createRow("mystery_tool", fakeTui, {
        renderShell: "self",
        renderCall: () => new Container(),
        renderResult: () => new Container(),
      });
      row.setExpanded(expanded);
      for (const outputPad of [0, 1, 2]) {
        row.setOutputPad(outputPad);
        for (const state of ["pending", "partial", "success", "error"] as const) {
          if (state === "pending") {
            row.updateResult({ content: [], isError: false }, true);
          } else {
            row.updateResult({ content: [], isError: state === "error" }, state === "partial");
          }
          for (const width of [0, 1, 2, 10, 40, 120]) {
            const line = row.render(width)[0]!;
            const padding = Math.min(outputPad, Math.max(0, width - 1));
            assert.equal(stripTerminalSequences(line).search(/\S/), width === 0 ? -1 : padding);
            assert.equal(visibleWidth(line), width);
            assert.deepEqual(backgrounds.at(-1), {
              color:
                state === "error"
                  ? "toolErrorBg"
                  : state === "success"
                    ? "toolSuccessBg"
                    : "toolPendingBg",
              text: line,
            });
          }
        }
      }
    });
  }

  it("includes the gutter in the state background and keeps ANSI text and stamps width-bounded", () => {
    dispose();
    const backgrounds: Array<{ color: string; text: string }> = [];
    const theme = {
      ...plainTheme,
      fg: (_color: string, text: string) => `\x1b[36m${text}\x1b[39m`,
      bg(color: string, text: string) {
        backgrounds.push({ color, text });
        return text;
      },
    } as Theme;
    dispose = installToolRowFolding(
      (row, width) => formatCollapsedToolRow(row, theme, width),
      theme,
    );
    const row = createRow("read");
    row.updateArgs({ path: "日本語😀.txt" });
    const result = {
      content: [{ type: "text", text: "alpha" }],
      isError: false,
      timestamp: new Date(2025, 0, 1, 21, 30, 3).getTime(),
    };
    for (const state of ["pending", "partial", "success", "error"] as const) {
      if (state !== "pending")
        row.updateResult({ ...result, isError: state === "error" }, state === "partial");
      for (const width of [0, 1, 2, 10, 40, 120]) {
        const line = row.render(width)[0]!;
        assert.equal(visibleWidth(line), width);
        assert.equal(
          stripTerminalSequences(line).search(/\S/),
          width === 0 ? -1 : width === 1 ? 0 : 1,
        );
        assert.deepEqual(backgrounds.at(-1), {
          color:
            state === "error"
              ? "toolErrorBg"
              : state === "success"
                ? "toolSuccessBg"
                : "toolPendingBg",
          text: line,
        });
        if ((state === "success" || state === "error") && width >= 40) {
          assert.equal(visibleWidth(line), width);
          assert.ok(stripTerminalSequences(line).endsWith("21:30:03"));
        }
      }
    }
  });
});

function createAssistant(
  content: AssistantMessage["content"] = [{ type: "text", text: "Assistant body" }],
): AssistantMessageComponent {
  return new AssistantMessageComponent(
    {
      role: "assistant",
      content,
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 0,
    },
    true,
    undefined,
    "",
  );
}

describe("collapsed tool entry boundaries", () => {
  it("separates the tool run from assistant bodies with uncolored blank lines", () => {
    const chat = transcript;
    chat.addChild(createAssistant());
    chat.addChild(createRow("read"));
    chat.addChild(createRow("bash"));
    chat.addChild(createAssistant());
    for (const width of [80, 24, 120, 80]) {
      const lines = chat
        .render(width)
        .map(stripTerminalSequences)
        .map((line) => line.trimEnd());
      assert.deepEqual(lines, [
        "",
        " Assistant body",
        "",
        " ▸ 1 step · 2 tools",
        "",
        " Assistant body",
      ]);
      const rendered = chat.render(width);
      assert.equal(rendered[2], "");
      const trailing = rendered[4]!;
      assert.equal(stripTerminalSequences(trailing).trim(), "");
      assert.ok(!trailing.includes("\x1b[48;"));
    }
  });

  for (const kind of ["user", "custom", "plain"] as const) {
    it(`separates a folded tool row from a ${kind} entry with uncolored blank lines`, () => {
      const entry =
        kind === "user"
          ? new UserMessageComponent("Entry body")
          : kind === "custom"
            ? new CustomMessageComponent({
                role: "custom",
                customType: "test-entry",
                content: "Entry body",
                display: true,
                timestamp: 0,
              })
            : new Text("Entry body", 0, 0);
      const first = createRow("read");
      const second = createRow("bash");
      const chat = new Container();
      chat.addChild(first);
      chat.addChild(entry);
      chat.addChild(second);
      for (const width of [24, 80, 120]) {
        const entryLines = entry.render(width);
        const firstLine = first.render(width);
        const secondLine = second.render(width);
        assert.equal(firstLine.length, 1);
        assert.equal(secondLine.length, 1);
        const trailingSeparator = kind === "custom" ? [] : [""];
        assert.deepEqual(chat.render(width), [
          ...firstLine,
          ...trailingSeparator,
          ...entryLines,
          "",
          ...secondLine,
        ]);
        assert.ok(stripTerminalSequences(firstLine[0]!).startsWith(" read "));
        assert.ok(stripTerminalSequences(secondLine[0]!).startsWith(" $ "));
      }
    });
  }

  it("keeps empty assistants and empty custom entries out of tool runs", () => {
    const chat = transcript;
    chat.addChild(createRow("read"));
    chat.addChild(createAssistant([]));
    chat.addChild(createAssistant([{ type: "toolCall", id: "call", name: "read", arguments: {} }]));
    chat.addChild(
      new CustomMessageComponent(
        { role: "custom", customType: "empty", content: "", display: true, timestamp: 0 },
        () => new Container(),
      ),
    );
    chat.addChild(createRow("bash"));
    for (const width of [80, 24, 120]) {
      assert.deepEqual(
        chat.render(width).map((line) => line.trimEnd()),
        [" ▸ 3 steps · 2 tools"],
      );
    }
  });

  for (const kind of ["message", "entry"]) {
    it(`keeps the registered legacy pi-stamp renderer empty inside its real ${kind} wrapper`, () => {
      let renderer: (() => { render(width: number): string[]; invalidate(): void }) | undefined;
      toolRendererExtension({
        registerEntryRenderer(_type: string, render: typeof renderer) {
          renderer = render;
        },
      } as unknown as ExtensionAPI);
      const empty =
        kind === "message"
          ? new CustomMessageComponent(
              { role: "custom", customType: "pi-stamp", content: "", display: true, timestamp: 0 },
              () => renderer!(),
            )
          : new CustomEntryComponent(
              {
                type: "custom",
                id: "legacy-stamp",
                parentId: null,
                timestamp: "2025-01-01T00:00:00.000Z",
                customType: "pi-stamp",
                data: {},
              },
              () => renderer!(),
            );
      const first = createRow("read");
      const second = createRow("bash");
      const chat = transcript;
      chat.addChild(first);
      chat.addChild(empty);
      chat.addChild(second);
      for (const width of [24, 80, 120]) {
        const closed = chat.render(width);
        assert.deepEqual(
          closed.map((line) => line.trimEnd()),
          [" ▸ 1 step · 2 tools"],
        );
        assert.deepEqual(empty.render(width), []);
        chat.invalidate();
        assert.deepEqual(chat.render(width), closed);
        chat.handleMouse(clickEvent(0, width, 1));
        const openRows = chat.render(width).slice(1);
        assert.equal(openRows.length, first.render(width).length + second.render(width).length);
        assert.match(stripTerminalSequences(openRows[0]!), /^ ┌ /);
        assert.match(stripTerminalSequences(openRows.at(-1)!), /^ └ /);
        chat.render(width);
        chat.handleMouse(clickEvent(2, width, 3));
        assert.deepEqual(
          chat.render(width).map((line) => line.trimEnd()),
          [" ▸ 1 step · 2 tools"],
        );
      }
    });
  }

  it("keeps hidden thinking out of a contiguous tool run", () => {
    const first = createRow("read");
    const second = createRow("bash");
    const hidden = createAssistant([{ type: "thinking", thinking: "hidden thought" }]);
    const chat = transcript;
    chat.addChild(first);
    chat.addChild(hidden);
    chat.addChild(second);
    for (const width of [80, 24, 120]) {
      assert.deepEqual(
        chat.render(width).map((line) => line.trimEnd()),
        [" ▸ 2 steps · 2 tools"],
      );
    }
    hidden.setHideThinkingBlock(false);
    const visible = chat
      .render(80)
      .map(stripTerminalSequences)
      .map((line) => line.trimEnd());
    assert.match(
      visible.join("\n"),
      /▸ 1 step · 1 tool\n\n[^\n]*hidden thought\n\n[^\n]*▸ 1 step · 1 tool/,
    );
  });

  it("reuses explicit spacers and leaves non-tool containers unchanged", () => {
    const chat = transcript;
    const first = createRow("read");
    const second = createRow("bash");
    chat.addChild(new Text("before", 0, 0));
    chat.addChild(new Spacer(1));
    chat.addChild(first);
    chat.addChild(second);
    chat.addChild(new Spacer(1));
    chat.addChild(new Text("after", 0, 0));
    const rendered = chat.render(80);
    assert.deepEqual(
      rendered.map((line) => line.trimEnd()),
      ["before", "", " ▸ 1 step · 2 tools", "", "after"],
    );
    chat.handleMouse(clickEvent(2, 80, rendered.length));
    assert.deepEqual(withoutStepMarkers(plainLines(chat)), [
      "before",
      "",
      " ▾ 1 step · 2 tools",
      ...plainLines(first),
      ...plainLines(second),
      "",
      "after",
    ]);
    const other = new Container();
    other.addChild(new Text("one", 0, 0));
    other.addChild(new Text("two", 0, 0));
    assert.deepEqual(
      other.render(80).map((line) => line.trimEnd()),
      ["one", "two"],
    );
  });

  it("keeps one tool line when adjacent entries change visibility or the row moves", () => {
    const entry = createAssistant();
    const row = createRow("read");
    const chat = new Container();
    chat.addChild(entry);
    chat.addChild(row);
    assert.deepEqual(chat.render(80), [...entry.render(80), "", ...row.render(80)]);
    entry.updateContent({
      ...(
        entry as unknown as {
          lastMessage: AssistantMessage;
        }
      ).lastMessage,
      content: [],
    });
    assert.equal(chat.render(80).length, 1);
    chat.clear();
    const next = new Container();
    next.addChild(row);
    assert.equal(next.render(80).length, 1);
  });

  it("restores the container hook on dispose and reload without changing child identities", () => {
    dispose();
    const original = Container.prototype.render;
    const chat = new Container();
    chat.addChild(createAssistant());
    chat.addChild(createRow("read"));
    const children = [...chat.children];
    for (let cycle = 0; cycle < 2; cycle++) {
      dispose = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, plainTheme, width),
        plainTheme,
      );
      assert.notEqual(Container.prototype.render, original);
      assert.deepEqual(chat.render(80), [
        ...children[0]!.render(80),
        "",
        ...children[1]!.render(80),
      ]);
      assert.deepEqual(chat.children, children);
      dispose();
      assert.equal(Container.prototype.render, original);
    }
  });

  it("keeps a folded row outside the transcript collapsed on every click", () => {
    const row = createRow("read");
    const chat = new Container();
    chat.addChild(createAssistant());
    chat.addChild(row);
    chat.addChild(new Text("Entry after tool", 0, 0));
    const lines = chat.render(80);
    const rowY = lines.findIndex((line) => stripTerminalSequences(line).startsWith(" read "));
    assert.equal(lines[rowY - 1], "");
    assert.equal(lines[rowY + 1], "");
    for (const y of [rowY - 1, rowY, rowY + 1]) {
      assert.equal(chat.handleMouse(clickEvent(y, 80, lines.length)), undefined);
    }
    assert.equal((row as unknown as { expanded: boolean }).expanded, false);
  });

  it("keeps an expanded row outside the transcript expanded on every click", () => {
    const row = createRow("read");
    row.updateResult(textResult("first output\nlast output"));
    row.setExpanded(true);
    const chat = new Container();
    chat.addChild(row);
    const lines = chat.render(80);
    assert.ok(lines.length > 1);
    for (let y = 0; y < lines.length; y++) {
      assert.equal(chat.handleMouse(clickEvent(y, 80, lines.length)), undefined);
    }
    assert.equal((row as unknown as { expanded: boolean }).expanded, true);
  });
});

function toolGroup() {
  const chat = transcript;
  const read = createRow("read");
  const grep = createRow("grep");
  const ls = createRow("ls");
  for (const tool of [read, grep, ls]) chat.addChild(tool);
  return { chat, read, grep, ls };
}

function plainLines(component: Container, width = 80): string[] {
  return component.render(width).map((line) => stripTerminalSequences(line).trimEnd());
}

function withoutStepMarkers(lines: string[]): string[] {
  return lines.map((line) => line.replace(/^( *)[┌├└] /, "$1"));
}

function textResult(text: string, isError = false) {
  return { content: [{ type: "text" as const, text }], isError };
}

describe("running label delay", () => {
  const originalTimers = { ...spinnerTimers };
  const startedAtMsByCallId = new Map<string, number>();
  let tick: (() => void) | undefined;
  let redraws: number;

  beforeEach(() => {
    tick = undefined;
    redraws = 0;
    startedAtMsByCallId.clear();
    spinnerTimers.set = (callback) => {
      tick = callback;
      return callback as unknown as ReturnType<typeof setInterval>;
    };
    spinnerTimers.clear = () => {
      tick = undefined;
    };
    dispose();
    dispose = installToolRowFolding(
      (row, width) => formatCollapsedToolRow(row, plainTheme, width),
      plainTheme,
      {
        transcript,
        getTuiMode: fullscreenMode,
        executionStartedMs: (row) => startedAtMsByCallId.get(row.toolCallId),
      },
    );
  });

  afterEach(() => {
    Object.assign(spinnerTimers, originalTimers);
  });

  function runningGroup() {
    const countingTui = {
      requestRender() {
        redraws++;
      },
    } as unknown as TUI;
    const chat = transcript;
    const read = createRow("read", countingTui);
    const grep = createRow("grep", countingTui);
    chat.addChild(read);
    chat.addChild(grep);
    read.markExecutionStarted();
    grep.markExecutionStarted();
    startedAtMsByCallId.set("read-id", 0);
    startedAtMsByCallId.set("grep-id", 500);
    redraws = 0;
    return { chat, read, grep };
  }

  it("hides the running label until a tool has run for one second", () => {
    const { chat } = runningGroup();
    spinnerTimers.now = () => 999;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools"]);
    assert.ok(tick);

    spinnerTimers.now = () => 1000;
    tick!();
    assert.equal(redraws, 1);
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools · 1 running  ·  read  Running"]);
  });

  it("counts only tools past one second as running", () => {
    const { chat } = runningGroup();
    spinnerTimers.now = () => 1200;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools · 1 running  ·  read  Running"]);
    spinnerTimers.now = () => 1500;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools · 2 running  ·  read  Running"]);
  });

  it("stops redrawing when no tool is waiting for the delay", () => {
    const { chat, grep } = runningGroup();
    spinnerTimers.now = () => 1000;
    const shown = [" ▸ 1 step · 2 tools · 1 running  ·  read  Running"];
    assert.deepEqual(plainLines(chat), shown);
    assert.ok(tick);
    tick!();
    assert.equal(redraws, 1);
    assert.deepEqual(plainLines(chat), shown);

    grep.updateResult(textResult("grep details"));
    const redrawsBeforeTick = redraws;
    tick!();
    assert.equal(redraws, redrawsBeforeTick);
    assert.equal(tick, undefined);
    assert.deepEqual(plainLines(chat), shown);
  });

  it("names the first tool past the delay, not the first tool that started", () => {
    const { chat } = runningGroup();
    startedAtMsByCallId.set("read-id", 500);
    startedAtMsByCallId.set("grep-id", 0);
    spinnerTimers.now = () => 1200;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools · 1 running  ·  grep  Running"]);
  });

  it("delays the running count of an open group too", () => {
    const { chat } = runningGroup();
    spinnerTimers.now = () => 999;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools"]);
    chat.handleMouse(clickEvent(0));
    assert.equal(plainLines(chat)[0], " ▾ 1 step · 2 tools");
    spinnerTimers.now = () => 1000;
    assert.equal(plainLines(chat)[0], " ▾ 1 step · 2 tools · 1 running");
  });

  it("stops redrawing once every tool is past the delay", () => {
    const { chat } = runningGroup();
    spinnerTimers.now = () => 999;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools"]);
    assert.ok(tick);
    tick!();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools"]);

    spinnerTimers.now = () => 1500;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools · 2 running  ·  read  Running"]);
    tick!();
    assert.equal(redraws, 2);
    tick!();
    assert.equal(redraws, 2);
    assert.equal(tick, undefined);
  });
});

describe("consecutive tool groups", () => {
  it("groups only direct transcript entries and preserves the nested tool rows and spacing", () => {
    const { chat } = toolGroup();
    const nested = new Container();
    const first = createRow("ls");
    const second = createRow("grep");
    nested.addChild(new Text("Nested before", 0, 0));
    nested.addChild(first);
    nested.addChild(second);
    nested.addChild(new Text("Nested after", 0, 0));
    chat.addChild(nested);
    const individualRows = [...plainLines(first), ...plainLines(second)];
    const lines = plainLines(chat);
    assert.deepEqual(lines, [
      " ▸ 1 step · 3 tools",
      "",
      "Nested before",
      "",
      ...individualRows,
      "",
      "Nested after",
    ]);
    assert.equal(chat.handleMouse(clickEvent(4, 80, lines.length)), undefined);
    assert.equal((first as unknown as { expanded: boolean }).expanded, false);
    assert.match(plainLines(chat)[0]!, /▸ 1 step · 3 tools/);
  });

  it("discards clicks with missing, mismatched or stale layouts without rendering hidden tools", () => {
    const { chat, read } = toolGroup();
    let renders = 0;
    const originalRender = read.render;
    read.render = (width) => {
      renders++;
      return originalRender.call(read, width);
    };
    assert.equal(chat.handleMouse(clickEvent()), undefined);
    chat.render(80);
    assert.equal(chat.handleMouse(clickEvent(0, 24)), undefined);
    chat.children[2] = createRow("find");
    assert.equal(chat.handleMouse(clickEvent()), undefined);
    assert.equal(renders, 0);

    assert.deepEqual(plainLines(chat, 24), [" ▸ 1 step · 3 tools"]);
    const headingClick = chat.handleMouse(clickEvent(0, 24));
    assert.equal(headingClick?.target.component, read);
    const open = plainLines(chat, 24);
    assert.equal(open[0], " ▾ 1 step · 3 tools");
    assert.equal(renders, 1);
    chat.handleMouse(clickEvent(1, 24, open.length));
    assert.deepEqual(plainLines(chat, 24), [" ▸ 1 step · 3 tools"]);
  });

  it("describes the folded rows to pi-tui's mouse dispatch with one child-lines entry per child", () => {
    const { chat } = toolGroup();
    chat.handleMouse(clickEvent(0));
    const lines = chat.render(80);
    const { childLines } = chat as unknown as { childLines: { entries: unknown[] } };
    const readRows = lines.slice(0, 2);
    const grepRows = lines.slice(2, 3);
    const lsRows = lines.slice(3);
    assert.deepEqual(childLines.entries, [
      { kind: "lines", lines: readRows },
      { kind: "lines", lines: grepRows },
      { kind: "lines", lines: lsRows },
    ]);
  });

  it("rebuilds the layout instead of reusing the child lines pi-tui's own render left behind", () => {
    const { chat } = toolGroup();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    const host = chat as unknown as { childLines: unknown };
    const foreignLayout = {
      width: 80,
      children: [...chat.children],
      entries: chat.children.map(() => ({ kind: "lines", lines: ["stale"] })),
    };
    host.childLines = foreignLayout;
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    assert.notEqual(host.childLines, foreignLayout);
  });

  it("shows pending, running and done groups as tools start, report progress and finish", () => {
    const { chat, read, grep, ls } = toolGroup();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);

    grep.markExecutionStarted();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools · 1 running  ·  grep  Running"]);
    read.markExecutionStarted();
    read.updateResult(textResult("partial details"), true);
    ls.markExecutionStarted();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools · 3 running  ·  read  Running"]);

    read.updateResult(textResult("error details", true));
    ls.updateResult(textResult("ls details"));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools · 1 running  ·  grep  Running"]);
    grep.updateResult(textResult("grep details"));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools · Done"]);
  });

  it("groups a lone tool with a singular count and opens it from the heading", () => {
    const chat = transcript;
    const read = createRow("read");
    chat.addChild(read);
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 1 tool"]);

    read.markExecutionStarted();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 1 tool · 1 running  ·  read  Running"]);
    read.updateResult(textResult("read details"));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 1 tool · Done"]);

    chat.handleMouse(clickEvent(0));
    const open = plainLines(chat);
    assert.equal(open[0], " ▾ 1 step · 1 tool · Done");
    assert.match(open[1]!, /^ read /);
    assert.equal(open.length, 2);
    chat.handleMouse(clickEvent(1, 80, open.length));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 1 tool · Done"]);
  });

  it("does not count an empty assistant message after the last tool as a step", () => {
    const chat = transcript;
    chat.addChild(createRow("read"));
    chat.addChild(createAssistant([]));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 1 tool"]);
    chat.addChild(createRow("grep"));
    assert.deepEqual(plainLines(chat), [" ▸ 2 steps · 2 tools"]);
  });

  it("counts the assistant messages spanned by a group as steps", () => {
    const { chat, read, grep, ls } = toolGroup();
    const bash = createRow("bash");
    chat.addChild(createAssistant([{ type: "toolCall", id: "call", name: "bash", arguments: {} }]));
    chat.addChild(bash);
    assert.deepEqual(plainLines(chat), [" ▸ 2 steps · 4 tools"]);
    grep.markExecutionStarted();
    bash.markExecutionStarted();
    assert.deepEqual(plainLines(chat), [" ▸ 2 steps · 4 tools · 2 running  ·  grep  Running"]);
    grep.updateResult(textResult("grep details"));
    assert.deepEqual(plainLines(chat), [" ▸ 2 steps · 4 tools · 1 running  ·  bash  Running"]);
    chat.handleMouse(clickEvent(0));
    assert.equal(plainLines(chat)[0], " ▾ 2 steps · 4 tools · 1 running");
    for (const tool of [read, ls, bash]) tool.updateResult(textResult("done"));
    assert.equal(plainLines(chat)[0], " ▾ 2 steps · 4 tools · Done");
    chat.handleMouse(clickEvent(0));
    assert.equal(plainLines(chat)[0], " ▸ 2 steps · 4 tools · Done");
  });

  it("reserves space for all step markers only when a step gains a second tool", () => {
    const chat = transcript;
    const read = createRow("read");
    const grep = createRow("grep");
    chat.addChild(read);
    chat.addChild(
      createAssistant([{ type: "toolCall", id: "step-2", name: "grep", arguments: {} }]),
    );
    chat.addChild(grep);
    chat.render(80);
    chat.handleMouse(clickEvent(0));
    const opened = plainLines(chat);
    assert.match(opened[1]!, /^ read /);
    assert.match(opened[2]!, /^ grep /);

    grep.updateResult(textResult("grep details"));
    grep.setExpanded(true);
    assert.deepEqual(plainLines(chat).slice(2), plainLines(grep));

    chat.addChild(createRow("ls"));
    const mixed = plainLines(chat);
    assert.match(mixed[1]!, /^   read /);
    assert.ok(mixed.some((line) => line.startsWith(" ┌ grep ")));
    assert.match(mixed.at(-1)!, /^ └ ls /);
  });

  it("marks tool rows by step without adding rows or changing expanded details", () => {
    const chat = transcript;
    const tools = ["read", "grep", "ls", "bash", "write", "edit"].map((name) => createRow(name));
    chat.addChild(tools[0]!);
    chat.addChild(
      createAssistant([{ type: "toolCall", id: "step-2", name: "grep", arguments: {} }]),
    );
    chat.addChild(tools[1]!);
    chat.addChild(tools[2]!);
    chat.addChild(
      createAssistant([{ type: "toolCall", id: "step-3", name: "bash", arguments: {} }]),
    );
    chat.addChild(tools[3]!);
    chat.addChild(tools[4]!);
    chat.addChild(tools[5]!);

    assert.deepEqual(plainLines(chat), [" ▸ 3 steps · 6 tools"]);
    chat.handleMouse(clickEvent(0));
    const opened = plainLines(chat);
    assert.equal(opened.length, 7);
    assert.equal(opened[0], " ▾ 3 steps · 6 tools");
    assert.match(opened[1]!, /^   read /);
    assert.match(opened[2]!, /^ ┌ grep /);
    assert.match(opened[3]!, /^ └ ls /);
    assert.match(opened[4]!, /^ ┌ \$ /);
    assert.match(opened[5]!, /^ ├ write /);
    assert.match(opened[6]!, /^ └ edit /);
    for (const outputPad of [0, 2]) {
      for (const tool of tools) tool.setOutputPad(outputPad);
      const padded = plainLines(chat);
      const padding = " ".repeat(outputPad);
      assert.ok(padded[0]!.startsWith(`${padding}▾`));
      assert.ok(padded[1]!.startsWith(`${padding}  read `));
      assert.ok(padded[2]!.startsWith(`${padding}┌ grep `));
    }

    tools[1]!.updateResult(textResult("grep details"));
    tools[1]!.setExpanded(true);
    const expanded = plainLines(chat);
    const headerIndex = expanded.findIndex((line) => line.includes("grep"));
    assert.match(expanded[headerIndex]!, /^  ┌ grep /);
    const directLines = tools[1]!.render(80).map((line) => stripTerminalSequences(line).trimEnd());
    const directHeaderIndex = directLines.findIndex((line) => line.trim() !== "");
    const groupLines = expanded.slice(2, 2 + directLines.length);
    assert.deepEqual(
      groupLines.filter((_, index) => index !== directHeaderIndex),
      directLines.filter((_, index) => index !== directHeaderIndex),
    );
    assert.equal(expanded.length, opened.length + tools[1]!.render(80).length - 1);
  });

  it("reuses the group state when an open group gains new calls and results", () => {
    const { chat, read, grep, ls } = toolGroup();
    chat.removeChild(ls);
    chat.render(80);
    chat.handleMouse(clickEvent(0));
    read.markExecutionStarted();
    chat.addChild(ls);
    assert.equal(plainLines(chat)[0], " ▾ 1 step · 3 tools · 1 running");
    read.updateResult(textResult("read details"));
    assert.equal(plainLines(chat)[0], " ▾ 1 step · 3 tools");
    grep.updateResult(textResult("grep error", true));
    ls.updateResult(textResult("ls details"));
    const finished = plainLines(chat);
    assert.equal(finished[0], " ▾ 1 step · 3 tools · Done");
    assert.match(finished[1]!, /^ ┌ read /);
    assert.match(finished[2]!, /^ ├ grep .*grep error$/);
    assert.match(finished[3]!, /^ └ ls /);
  });

  it("keeps the running heading styles within the output width", () => {
    dispose();
    const theme = activeTheme;
    dispose = installToolRowFolding(
      (row, width) => formatCollapsedToolRow(row, theme, width),
      theme,
      { transcript, getTuiMode: fullscreenMode },
    );
    const chat = transcript;
    const first = createRow("日本語😀-tool");
    const second = createRow("another-tool");
    chat.addChild(first);
    chat.addChild(second);
    first.markExecutionStarted();
    second.markExecutionStarted();
    const background = theme.getBgAnsi("toolPendingBg");
    const warning = theme.fg("warning", "Running");
    for (const outputPad of [0, 1, 4]) {
      first.setOutputPad(outputPad);
      second.setOutputPad(outputPad);
      for (const width of [0, 1, 2, 10, 80]) {
        const lines = chat.render(width);
        assert.equal(lines.length, 1);
        for (const line of lines) {
          assert.equal(visibleWidth(line), width);
          assert.ok(line.startsWith(background));
          if (width === 80) assert.ok(line.includes(warning));
        }
        if (width === 1) assert.deepEqual(plainLines(chat, 1)[0], "▸");
        if (width === 80) {
          assert.ok(
            stripTerminalSequences(lines[0]!).startsWith(
              `${" ".repeat(outputPad)}▸ 1 step · 2 tools · 2 running  ·  日本語😀-tool`,
            ),
          );
        }
      }
    }
  });

  describe("heading stamp", () => {
    const eventMsByCallId = new Map<string, number>();

    function at(hours: number, minutes: number, seconds: number): number {
      return new Date(2025, 0, 1, hours, minutes, seconds).getTime();
    }

    beforeEach(() => {
      dispose();
      dispose = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, plainTheme, width),
        plainTheme,
        {
          transcript,
          getTuiMode: fullscreenMode,
          latestEventMs: (row) => eventMsByCallId.get(row.toolCallId),
        },
      );
    });

    afterEach(() => {
      eventMsByCallId.clear();
    });

    it("omits the stamp while no tool has a known start or end time", () => {
      const { chat, read } = toolGroup();
      read.markExecutionStarted();
      assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools · 1 running  ·  read  Running"]);
    });

    it("stamps the heading with the latest start or end time in the group", () => {
      const { chat, read, grep, ls } = toolGroup();
      assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);

      eventMsByCallId.set("grep-id", at(21, 30, 1));
      grep.markExecutionStarted();
      assert.match(
        plainLines(chat)[0]!,
        /^ ▸ 1 step · 3 tools · 1 running  ·  grep  Running {2,}21:30:01$/,
      );

      eventMsByCallId.set("read-id", at(21, 30, 5));
      read.markExecutionStarted();
      const running = plainLines(chat);
      assert.match(running[0]!, /^ ▸ 1 step · 3 tools · 2 running  ·  read  Running {2,}21:30:05$/);
      assert.equal(visibleWidth(chat.render(80)[0]!), 80);

      eventMsByCallId.set("grep-id", at(21, 30, 9));
      grep.updateResult(textResult("grep details"));
      assert.match(
        plainLines(chat)[0]!,
        /^ ▸ 1 step · 3 tools · 1 running  ·  read  Running {2,}21:30:09$/,
      );

      chat.handleMouse(clickEvent(0));
      assert.match(plainLines(chat)[0]!, /^ ▾ 1 step · 3 tools · 1 running {2,}21:30:09$/);

      for (const tool of [read, ls]) tool.updateResult(textResult("done"));
      chat.handleMouse(clickEvent(0));
      assert.match(plainLines(chat)[0]!, /^ ▸ 1 step · 3 tools · Done {2,}21:30:09$/);
    });

    it("keeps the stamp within the heading width and drops it when the heading cannot fit it", () => {
      dispose();
      const theme = activeTheme;
      dispose = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, theme, width),
        theme,
        {
          transcript,
          getTuiMode: fullscreenMode,
          latestEventMs: (row) => eventMsByCallId.get(row.toolCallId),
        },
      );
      const chat = transcript;
      const first = createRow("日本語😀-tool");
      const second = createRow("another-tool");
      chat.addChild(first);
      chat.addChild(second);
      eventMsByCallId.set("日本語😀-tool-id", at(21, 30, 3));
      first.markExecutionStarted();
      second.markExecutionStarted();
      const background = theme.getBgAnsi("toolPendingBg");
      const stamp = "21:30:03";
      for (const width of [0, 1, 2, 10, 12, 40, 80]) {
        const line = chat.render(width)[0]!;
        assert.equal(visibleWidth(line), width);
        assert.ok(line.startsWith(background));
        const plain = stripTerminalSequences(line);
        if (width >= 12) assert.ok(plain.endsWith(stamp), `width=${width}`);
        else assert.ok(!plain.includes(stamp), `width=${width}`);
      }
    });
  });

  it("feeds tool start and end events into the group heading stamp", () => {
    dispose();
    const handlers = new Map<string, Function>();
    let widgetFactory: ((tui: TUI) => unknown) | undefined;
    toolRendererExtension({
      registerToolRenderer() {},
      registerEntryRenderer() {},
      on(name: string, handler: Function) {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI);
    const chat = new Container();
    const ui = Object.create(InteractiveMode.prototype) as {
      chatContainer: Container;
      theme: Theme;
      ui: TUI;
      notify: () => void;
      setWidget: (name: string, factory: (tui: TUI) => unknown) => void;
    };
    ui.chatContainer = chat;
    ui.theme = plainTheme;
    ui.ui = fakeTui;
    ui.notify = () => {};
    ui.setWidget = (_name, factory) => {
      widgetFactory = factory;
    };
    const context = {
      mode: "tui",
      sessionManager: {
        getHeader: () => ({ cwd: "/project" }),
        getSessionFile: () => undefined,
      },
      ui,
    };
    handlers.get("session_start")!({}, context);
    widgetFactory!({ mode: "fullscreen", requestRender() {}, children: [] } as unknown as TUI);
    const originalNow = spinnerTimers.now;
    try {
      const read = createRow("read");
      const grep = createRow("grep");
      chat.addChild(read);
      chat.addChild(grep);
      assert.deepEqual(plainLines(chat), [" ▸ 1 step · 2 tools"]);

      handlers.get("tool_execution_start")!({ toolCallId: "grep-id", toolName: "grep", args: {} });
      grep.markExecutionStarted();
      assert.match(plainLines(chat)[0]!, /^ ▸ 1 step · 2 tools {2,}\d\d:\d\d:\d\d$/);
      spinnerTimers.now = () => Date.now() + 1000;
      assert.match(
        plainLines(chat)[0]!,
        /^ ▸ 1 step · 2 tools · 1 running  ·  grep  Running {2,}\d\d:\d\d:\d\d$/,
      );

      handlers.get("tool_execution_end")!({
        toolCallId: "grep-id",
        toolName: "grep",
        result: { content: [] },
        isError: false,
      });
      grep.updateResult(textResult("grep details"));
      assert.match(plainLines(chat)[0]!, /^ ▸ 1 step · 2 tools {2,}\d\d:\d\d:\d\d$/);

      handlers.get("tool_execution_start")!({ toolCallId: "read-id", toolName: "read", args: {} });
      read.markExecutionStarted();
      assert.match(
        plainLines(chat)[0]!,
        /^ ▸ 1 step · 2 tools · 1 running  ·  read  Running {2,}\d\d:\d\d:\d\d$/,
      );

      handlers.get("tool_execution_end")!({
        toolCallId: "read-id",
        toolName: "read",
        result: { content: [] },
        isError: false,
      });
      read.updateResult(textResult("read details"));
      assert.match(plainLines(chat)[0]!, /^ ▸ 1 step · 2 tools · Done {2,}\d\d:\d\d:\d\d$/);
    } finally {
      spinnerTimers.now = originalNow;
      handlers.get("session_shutdown")!({}, context);
    }
  });

  it("never renders individual tools in a closed group, including locally expanded tools", () => {
    const chat = transcript;
    const tools = Array.from({ length: 64 }, () => createRow());
    let renders = 0;
    for (const tool of tools) {
      const original = tool.render;
      tool.render = (width) => {
        renders++;
        return original.call(tool, width);
      };
      chat.addChild(tool);
    }
    tools[0]!.setExpanded(true);
    tools[1]!.markExecutionStarted();
    assert.match(plainLines(chat)[0]!, /▸ 1 step · 64 tools · 1 running  ·  read  Running$/);
    assert.equal(renders, 0);
    chat.handleMouse(clickEvent(0));
    chat.render(80);
    assert.equal(renders, tools.length);
    chat.handleMouse(clickEvent(0, 80, chat.render(80).length));
    renders = 0;
    for (const width of [80, 16, 80]) chat.render(width);
    assert.equal(renders, 0);
    assert.deepEqual(chat.children, tools);
  });

  it("closes groups on reload and restores the native methods while unloaded", () => {
    dispose();
    const nativeSetExpanded = ToolExecutionComponent.prototype.setExpanded;
    const nativeHandleMouse = Container.prototype.handleMouse;
    const { chat, read } = toolGroup();
    dispose = installToolRowFolding((row) => row.toolName, plainTheme, {
      transcript,
      getTuiMode: fullscreenMode,
    });
    chat.render(80);
    chat.handleMouse(clickEvent(0));
    assert.equal(plainLines(chat)[0], " ▾ 1 step · 3 tools");
    dispose();
    assert.equal(ToolExecutionComponent.prototype.setExpanded, nativeSetExpanded);
    assert.equal(Container.prototype.handleMouse, nativeHandleMouse);
    assert.match(plainLines(chat).join("\n"), /read/);
    assert.equal(chat.children[0], read);
    dispose = installToolRowFolding((row) => row.toolName, plainTheme, {
      transcript,
      getTuiMode: fullscreenMode,
    });
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
  });

  it("closes an open group from a tool row and keeps each tool's expansion", () => {
    const { chat, read, grep } = toolGroup();
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    chat.handleMouse(clickEvent(0));
    const open = plainLines(chat);
    assert.equal(open[0], " ▾ 1 step · 3 tools");
    chat.handleMouse(clickEvent(2, 80, open.length));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    assert.equal((grep as unknown as { expanded: boolean }).expanded, false);

    read.setExpanded(true);
    chat.handleMouse(clickEvent(0));
    const withDetail = plainLines(chat);
    assert.equal(withDetail[0], " ▾ 1 step · 3 tools");
    const header = withDetail.findIndex((line, index) => index > 0 && line.trim() !== "");
    assert.match(withDetail[header]!, /^ ┌ read /);
    chat.handleMouse(clickEvent(header, 80, withDetail.length));
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    assert.equal((read as unknown as { expanded: boolean }).expanded, true);
    chat.handleMouse(clickEvent(0));
    assert.deepEqual(plainLines(chat), withDetail);
  });

  it("keeps the group heading and state when every tool expands or folds together", () => {
    const { chat, read, grep, ls } = toolGroup();
    const tools = [read, grep, ls];
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    for (const tool of tools) tool.setExpanded(true);
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    chat.handleMouse(clickEvent(0));
    const withDetail = plainLines(chat);
    assert.equal(withDetail[0], " ▾ 1 step · 3 tools");
    for (const tool of tools) tool.setExpanded(false);
    const folded = plainLines(chat);
    assert.equal(folded[0], " ▾ 1 step · 3 tools");
    assert.match(folded[1]!, /^ ┌ read /);
    assert.match(folded[2]!, /^ ├ grep /);
    assert.match(folded[3]!, /^ └ ls /);
    assert.equal(folded.length, 4);
    assert.ok(withDetail.length > folded.length);
  });

  it("closes an open group from every row inside an expanded tool box", () => {
    const { chat, read, grep, ls } = toolGroup();
    read.updateResult(textResult("file details\nlast file detail"));
    for (const tool of [read, grep, ls]) tool.setExpanded(true);
    assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
    chat.handleMouse(clickEvent(0));
    const withDetail = plainLines(chat);
    const header = withDetail.findIndex((line) => line.startsWith(" ┌ read "));
    const lastDetail = withDetail.findIndex((line) => line.includes("last file detail"));
    assert.ok(header > 1 && lastDetail > header);
    for (const y of [header - 1, header + 1, lastDetail]) {
      chat.handleMouse(clickEvent(y, 80, withDetail.length));
      assert.deepEqual(plainLines(chat), [" ▸ 1 step · 3 tools"]);
      chat.handleMouse(clickEvent(0));
      assert.deepEqual(plainLines(chat), withDetail);
    }
    for (const tool of [read, grep, ls]) {
      assert.equal((tool as unknown as { expanded: boolean }).expanded, true);
    }
  });
});

describe("collapsed row summary cache", () => {
  let composeCalls: number;
  beforeEach(() => {
    dispose();
    composeCalls = 0;
    dispose = installToolRowFolding((row, width) => {
      composeCalls++;
      return formatCollapsedToolRow(row, plainTheme, width);
    }, plainTheme);
  });

  function createChat() {
    const row = createRow("read");
    const chat = new Container();
    chat.addChild(createAssistant());
    chat.addChild(row);
    chat.addChild(new Text("Entry after tool", 0, 0));
    return { chat, row };
  }

  it("formats a folded row once while its inputs stay the same", () => {
    const { chat } = createChat();
    const first = chat.render(80);
    assert.deepEqual(chat.render(80), first);
    assert.deepEqual(chat.render(80), first);
    assert.equal(composeCalls, 1);
  });

  it("formats a folded row again after the width changes", () => {
    const { chat } = createChat();
    chat.render(80);
    chat.render(40);
    assert.equal(composeCalls, 2);
  });

  const changes: Array<[string, (row: ToolExecutionComponent) => void]> = [
    ["the output padding", (row) => row.setOutputPad(2)],
    ["the arguments", (row) => row.updateArgs({ path: "other.txt" })],
    ["the result", (row) => row.updateResult({ content: [], isError: false })],
    ["the stamp generation", () => invalidateCollapsedToolRowStamps()],
  ];
  for (const [title, change] of changes) {
    it(`formats a folded row again after ${title} changes`, () => {
      const { chat, row } = createChat();
      chat.render(80);
      assert.equal(composeCalls, 1);
      change(row);
      chat.render(80);
      assert.equal(composeCalls, 2);
    });
  }

  it("does not format a row while it is expanded", () => {
    const { chat, row } = createChat();
    const folded = chat.render(80);
    row.setExpanded(true);
    assert.ok(chat.render(80).length > folded.length);
    row.setExpanded(false);
    assert.deepEqual(chat.render(80), folded);
    assert.equal(composeCalls, 1);
  });
});

describe("unchanged render output", () => {
  it("returns one shared array for a spacer it hides", () => {
    const chat = transcript;
    const spacer = new Spacer(1);
    chat.addChild(spacer);
    chat.addChild(
      new CompactionSummaryMessageComponent({
        role: "compactionSummary",
        summary: "Compaction details",
        tokensBefore: 789,
        timestamp: 0,
      }),
    );
    chat.render(80);
    assert.equal(spacer.render(80), spacer.render(80));
  });

  it("returns the same lines for an expanded row while its native lines are unchanged", () => {
    dispose();
    const nativeRender = ToolExecutionComponent.prototype.render;
    dispose = installToolRowFolding(
      (row, width) => formatCollapsedToolRow(row, plainTheme, width),
      plainTheme,
      { transcript, getTuiMode: fullscreenMode },
    );
    const row = createRow("self_tool", fakeTui, {
      renderShell: "self",
      renderCall(_args, theme, context) {
        const box = new Box(context.outputPad, 1, (text) => theme.bg("toolSuccessBg", text));
        box.addChild(new Text("self header", 0, 0));
        const container = new Container();
        container.addChild(box);
        return container;
      },
      renderResult() {
        return new Container();
      },
    });
    row.setExpanded(true);
    const first = row.render(80);
    assert.equal(row.render(80), first);
    const wider = row.render(120);
    assert.notEqual(wider, first);
    const native = nativeRender.call(row, 120) as readonly string[];
    assert.deepEqual(wider, native.at(-1) === "" ? native : [...native, ""]);
  });

  it("keeps the array a child re-created with the same lines for the next identity check", () => {
    const chat = transcript;
    let latestOutput: readonly string[] | undefined;
    const child = {
      render: () => {
        latestOutput = ["recreated"];
        return latestOutput;
      },
      invalidate() {},
    } as unknown as Component;
    chat.addChild(createRow("read"));
    chat.addChild(child);
    const first = chat.render(80);
    const firstOutput = latestOutput!;
    const layout = chat as unknown as {
      childLines: {
        parts: readonly (readonly string[])[];
        entries: readonly { kind: string; lines: readonly string[] }[];
      };
    };
    assert.equal(layout.childLines.parts[1], firstOutput);
    assert.equal(chat.render(80), first);
    const secondOutput = latestOutput!;
    assert.notEqual(secondOutput, firstOutput);
    assert.equal(layout.childLines.parts[1], secondOutput);
    assert.deepEqual(layout.childLines.entries[1], { kind: "lines", lines: secondOutput });
  });
});

describe("expanded tool outer spacing", () => {
  for (const name of ["read", "codemode", "recontext", "self_tool", "self_spaced_tool"]) {
    it(`keeps one uncolored outer row around ${name} across padding, resize and clicks`, () => {
      dispose();
      const originalRender = ToolExecutionComponent.prototype.render;
      dispose = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, plainTheme, width),
        plainTheme,
        { transcript, getTuiMode: fullscreenMode },
      );
      const custom: ToolRenderers | undefined = name.startsWith("self_")
        ? {
            renderShell: "self",
            renderCall(_args, theme, context) {
              const box = new Box(context.outputPad, 1, (text) => theme.bg("toolSuccessBg", text));
              box.addChild(new Text("self header", 0, 0));
              const container = new Container();
              container.addChild(box);
              if (name === "self_spaced_tool") container.addChild(new Spacer(1));
              return container;
            },
            renderResult() {
              return new Container();
            },
          }
        : undefined;
      const row = createRow(name, fakeTui, custom);
      row.updateResult({
        content: [{ type: "text", text: "details" }],
        details: { context: "context details" },
        isError: false,
      });
      const next = createRow("bash");
      const chat = transcript;
      chat.addChild(row);
      chat.addChild(next);
      chat.render(80);
      chat.handleMouse(clickEvent(0));
      for (const outputPad of [0, 1, 3]) {
        row.setOutputPad(outputPad);
        for (const width of [24, 80, 120, 80]) {
          row.setExpanded(true);
          const original = originalRender.call(row, width);
          const expected = original.at(-1) === "" ? original : [...original, ""];
          const expanded = row.render(width);
          assert.deepEqual(expanded, expected);
          assert.equal(expanded[0], "");
          assert.equal(expanded.at(-1), "");
          for (const line of [expanded[1]!, expanded.at(-2)!]) {
            assert.equal(stripTerminalSequences(line).trim(), "");
            assert.ok(line.includes("\x1b[48;"));
          }
          assert.ok(expanded.every((line) => visibleWidth(line) <= width));
          assert.deepEqual(row.render(width), expanded);
          row.invalidate();
          assert.deepEqual(row.render(width), expanded);
          const header = expanded.findIndex((line) => stripTerminalSequences(line).trim());
          const rendered = chat.render(width);
          const renderedToolLines = rendered.slice(1, 1 + expanded.length);
          assert.equal(renderedToolLines.length, expanded.length);
          assert.match(stripTerminalSequences(renderedToolLines[header]!), /^ *┌ /);
          for (let index = 0; index < expanded.length; index++) {
            if (index !== header) assert.equal(renderedToolLines[index], expanded[index]);
          }
          assert.equal(chat.handleMouse(clickEvent(1, width, rendered.length)), undefined);
          if (original.at(-1) !== "") {
            assert.equal(
              chat.handleMouse(clickEvent(expanded.length, width, rendered.length)),
              undefined,
            );
          }
          chat.handleMouse(clickEvent(expanded.length + 1, width, rendered.length));
          assert.match(plainLines(chat, width)[0]!, /^ *▸ 1 step · 2 tools$/);
          chat.handleMouse(clickEvent(0, width));
          const reopened = chat.render(width);
          assert.deepEqual(reopened, rendered);
          chat.handleMouse(clickEvent(header + 1, width, reopened.length));
          assert.match(plainLines(chat, width)[0]!, /^ *▸ 1 step · 2 tools$/);
          chat.handleMouse(clickEvent(0, width));
          assert.match(plainLines(chat, width)[0]!, /^ *▾ 1 step · 2 tools$/);
          assert.equal(row.render(width).length, expanded.length);
        }
      }
    });
  }
});

describe("single tool rows", () => {
  for (const name of toolNames) {
    it(`keeps ${name} to one width-bounded row in every execution state`, () => {
      const row = createRow(name);
      const result = {
        content: [{ type: "text", text: "first output\n日本語😀\nlast output" }],
        details: { status: "granted" },
        isError: false,
        durationMs: 1200,
      };
      for (const state of ["arguments", "running", "partial", "success", "error"] as const) {
        if (state === "running") row.markExecutionStarted();
        if (state === "partial") row.updateResult(result, true);
        if (state === "success") row.updateResult(result);
        if (state === "error") row.updateResult({ ...result, isError: true });
        for (const width of [0, 1, 2, 10, 40, 120]) {
          const lines = row.render(width);
          const context = `${name}: ${state}, width=${width}`;
          assert.equal(lines.length, 1, context);
          assert.ok(visibleWidth(lines[0]!) <= width, context);
          assert.doesNotMatch(lines[0]!, /[\r\n\t]/, context);
        }
      }
    });
  }

  it("preserves summaries and uses the final core duration instead of wall-clock time", () => {
    const row = createRow("bash");
    row.updateResult({
      content: [{ type: "text", text: "output" }],
      isError: false,
      durationMs: 1200,
    });
    const first = renderedText(row);
    row.invalidate();
    assert.equal(renderedText(row), first);
    assert.match(first, /1\.2s/);
  });

  it("opens running tools before their first result and keeps streaming arguments current", () => {
    const row = createRow("bash");
    row.updateArgs({ command: "updated command" });
    assert.match(renderedText(row), /updated command/);
    toggleExpanded(row);
    assert.ok(row.render(80).length > 1);
    assert.match(renderedText(row), /updated command/);
    toggleExpanded(row);
    assert.equal(row.render(80).length, 1);
  });

  for (const entry of [
    { name: "read", expected: "last output" },
    { name: "write", expected: "last written line" },
    { name: "edit", expected: "+last diff line" },
    { name: "grep", expected: "last output" },
    { name: "find", expected: "last output" },
    { name: "ls", expected: "last output" },
    { name: "ask_permission", expected: "last output" },
    { name: "mcp__stealthweb__search", expected: "last output" },
    { name: "mcp__stealthweb__fetch", expected: "last output" },
    { name: "session_search", expected: "last output" },
    { name: "mystery_tool", expected: "last output" },
  ]) {
    it(`reveals the real ${entry.name} details only while expanded`, () => {
      const row = createRow(entry.name);
      row.updateResult({
        content: [{ type: "text", text: "first output\nlast output" }],
        details: { diff: "-before\n+last diff line", status: "granted", engine: "engine" },
        isError: false,
      });
      toggleExpanded(row);
      assert.ok(renderedText(row).includes(entry.expected));
      toggleExpanded(row);
      assert.equal(row.render(80).length, 1);
    });
  }

  it("shows every error line in the expanded details", () => {
    const row = createRow();
    row.updateResult({
      content: [{ type: "text", text: "one\ntwo\nthree\nfour\nfive" }],
      isError: true,
    });
    assert.equal(row.render(80).length, 1);
    toggleExpanded(row);
    assert.match(renderedText(row), /four\s+five/);
  });

  it("contains core-added images even with a self-rendering unknown tool", () => {
    setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
    const row = createRow("image_tool", fakeTui, {
      renderShell: "self",
      renderCall: () => new Text("image header", 0, 0),
      renderResult: () => new Text("image details", 0, 0),
    });
    row.updateResult({
      content: [{ type: "image", data: tinyPng, mimeType: "image/png" }],
      isError: false,
    });
    assert.equal(row.render(80).length, 1);
    assert.equal(row.render(80).join("").includes("\x1b_G"), false);
    toggleExpanded(row);
    assert.ok(row.render(80).join("").includes("\x1b_G"));
    toggleExpanded(row);
    assert.equal(row.render(80).length, 1);
    assert.equal(row.render(80).join("").includes("\x1b_G"), false);
  });

  it("retains expansion while partial and final results arrive", () => {
    const row = createRow("bash");
    toggleExpanded(row);
    row.updateResult(
      { content: [{ type: "text", text: "partial details" }], isError: false },
      true,
    );
    assert.match(renderedText(row), /partial details/);
    row.updateResult({ content: [{ type: "text", text: "final details" }], isError: false });
    row.invalidate();
    row.setOutputPad(3);
    assert.match(renderedText(row), /final details/);
    toggleExpanded(row);
    assert.equal(row.render(80).length, 1);
  });

  it("shows one fallback row for an empty custom renderer whether folded or expanded", () => {
    const row = createRow("hidden_tool", fakeTui, {
      renderShell: "self",
      renderCall: () => new Container(),
      renderResult: () => new Container(),
    });
    toggleExpanded(row);
    assert.equal(row.render(80).length, 1);
    assert.match(renderedText(row), /hidden_tool/);
    toggleExpanded(row);
    assert.equal((row as unknown as { expanded: boolean }).expanded, false);
    assert.equal(row.render(80).length, 1);
  });

  for (const status of ["granted", "denied", "already granted"]) {
    it(`colors the ${status} permission result without altering it`, () => {
      dispose();
      const theme = activeTheme;
      dispose = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, theme, width),
        theme,
      );
      const row = createRow("ask_permission");
      row.updateArgs({ path: "./directory" });
      const isDenied = status === "denied";
      const reason = "Not needed";
      const firstOutputLine = isDenied ? "User denied write access." : status;
      const output = isDenied ? `${firstOutputLine}\nUser reason: ${reason}` : firstOutputLine;
      const result = Object.freeze({
        content: [{ type: "text" as const, text: output }],
        details: Object.freeze({ status, ...(isDenied ? { reason } : {}) }),
        isError: false,
      });
      row.updateResult(result);
      const background = theme.getBgAnsi(isDenied ? "toolErrorBg" : "toolSuccessBg");
      const collapsedLines = row.render(80);
      assert.equal(collapsedLines.length, 1);
      const [collapsed] = collapsedLines;
      assert.ok(collapsed);
      assert.ok(collapsed.startsWith(background));
      const summary = isDenied ? `${status} — ${reason}` : status;
      assert.ok(stripTerminalSequences(collapsed).trimEnd().endsWith(summary));
      assert.ok(collapsed.includes(theme.fg(isDenied ? "error" : "success", status)));
      toggleExpanded(row);
      const expandedOutput = row.render(80).find((line) => line.includes(firstOutputLine));
      assert.ok(expandedOutput?.includes(background));
      assert.equal(result.isError, false);
    });
  }

  it("renders the recontext context as Markdown only after expansion", () => {
    const row = createRow("recontext");
    row.updateResult({
      content: [{ type: "text", text: "replacing context" }],
      details: { context: "**context details**" },
      isError: false,
    });
    assert.equal(row.render(80).length, 1);
    assert.match(renderedText(row), /\[compaction\] — Context will be replaced at end of turn/);
    assert.doesNotMatch(renderedText(row), /context details/);
    toggleExpanded(row);
    assert.match(renderedText(row), /Context will be replaced at end of turn\s+context details/);
    toggleExpanded(row);
    assert.equal(row.render(80).length, 1);
  });

  it("keeps codemode child calls and all text inside its expanded parent", () => {
    const row = createRow("codemode");
    const result = {
      content: [
        { type: "text", text: "Script completed\nWall time 1.2 seconds\nOutput:\n" },
        { type: "text", text: "script output\nlast script output" },
      ],
      details: {
        calls: [
          {
            id: "script/1",
            name: "bash",
            args: "echo child",
            status: "error",
            durationMs: 100,
          },
        ],
      },
      isError: false,
    };
    const before = JSON.stringify(result);
    row.updateResult(result);
    assert.equal(row.render(80).length, 1);
    assert.match(renderedText(row), /failed calls/);
    toggleExpanded(row);
    assert.match(renderedText(row), /echo child/);
    assert.match(renderedText(row), /last script output/);
    assert.equal(JSON.stringify(result), before);
  });

  it("keeps subagent Task, Actions, Output and session details behind its row", () => {
    const row = createRow("subagent");
    row.updateResult({
      content: [{ type: "text", text: "child output" }],
      isError: false,
      details: {
        results: [
          {
            agent: "junior",
            task: "child task",
            pending: false,
            sessionId: "child-session",
            cwd: "/project",
            actions: [
              {
                name: "read",
                args: { path: "child.txt" },
                result: { content: [{ type: "text", text: "child file" }] },
              },
            ],
            messages: [
              { role: "assistant", content: [{ type: "text", text: "child final output" }] },
            ],
          },
        ],
      },
    });
    assert.equal(row.render(80).length, 1);
    toggleExpanded(row);
    const expanded = renderedText(row);
    for (const text of [
      "Task",
      "child task",
      "Actions",
      "read ./child.txt",
      "Output",
      "child final output",
      "child-session",
    ]) {
      assert.ok(expanded.includes(text), text);
    }
  });

  it("leaves every mouse gesture, hidden children and core expansion notifications alone", () => {
    const row = createRow();
    const children = [...row.children];
    for (const change of [
      { type: "click" },
      { type: "press" },
      { type: "drag" },
      { type: "wheel" },
      { button: "right" },
    ]) {
      assert.equal(row.handleMouse({ ...clickEvent(), ...change } as TuiMouseEvent), undefined);
      assert.equal(row.render(80).length, 1);
    }
    row.setExpanded(true);
    assert.ok(row.render(80).length > 1);
    row.setExpanded(false);
    assert.equal(row.render(80).length, 1);
    assert.deepEqual(row.children, children);
  });

  it("removes hooks on shutdown and installs exactly one layer on reload", () => {
    dispose();
    const originalRender = ToolExecutionComponent.prototype.render;
    const originalMouse = ToolExecutionComponent.prototype.handleMouse;
    const handlers = new Map<string, Function>();
    toolRendererExtension({
      registerToolRenderer() {},
      on(name: string, handler: Function) {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI);
    const labels: Array<string | undefined> = [];
    const context = {
      mode: "tui",
      sessionManager: {
        getHeader: () => ({ cwd: "/project" }),
        getSessionFile: () => undefined,
      },
      ui: {
        theme: plainTheme,
        setWidget() {},
        setHiddenThinkingLabel(label?: string) {
          labels.push(label);
        },
      },
    };
    handlers.get("session_start")!({}, context);
    handlers.get("session_start")!({}, context);
    const restored = createRow();
    const unidentifiedContainer = new Container();
    unidentifiedContainer.addChild(restored);
    unidentifiedContainer.addChild(createRow("ls"));
    const ungroupedRows = plainLines(unidentifiedContainer);
    assert.equal(ungroupedRows.length, 2);
    assert.match(ungroupedRows[0]!, /^ read /);
    assert.match(ungroupedRows[1]!, /^ ls /);
    handlers.get("session_shutdown")!({}, context);
    assert.equal(ToolExecutionComponent.prototype.render, originalRender);
    assert.equal(ToolExecutionComponent.prototype.handleMouse, originalMouse);
    assert.ok(restored.render(80).length > 1);
    assert.deepEqual(labels, ["", undefined, "", undefined]);
    for (const mode of ["rpc", "json", "print"]) {
      handlers.get("session_start")!(
        {},
        { mode, sessionManager: { getSessionFile: () => undefined } },
      );
      handlers.get("session_shutdown")!({}, { mode });
    }
    assert.deepEqual(labels, ["", undefined, "", undefined]);
    assert.equal(ToolExecutionComponent.prototype.render, originalRender);
  });
});

describe("agent summaries", () => {
  for (const [args, preview, status] of [
    [{ message: "test" }, "test", "created"],
    [{ "session-id": "abc123", message: "test" }, "abc123", "delivered"],
  ] as const) {
    it(`renders the stored status ${status} in the folded row`, () => {
      const row = createRow("agent");
      row.updateArgs(args);
      row.updateResult({ content: [], details: { status }, isError: false });
      assert.equal(renderedText(row), ` agent ${preview} — agent: ${status}`);
    });
  }
});

describe("summary failure boundaries", () => {
  for (const phase of ["before validation", "after validation error"]) {
    it(`renders non-string send targets ${phase}`, () => {
      const row = createRow("agent");
      row.updateArgs({ "session-id": 42, message: "test" });
      if (phase === "after validation error") {
        row.updateResult({
          content: [{ type: "text", text: "argument validation failed" }],
          isError: true,
        });
      }
      const status = phase === "before validation" ? "Running..." : "argument validation failed";
      assert.equal(renderedText(row), ` agent test — ${status}`);
    });
  }

  it("ignores a non-string message when formatting the send call", () => {
    const row = createRow("agent");
    row.updateArgs({ "session-id": "  abc123  ", message: 42 });
    assert.equal(renderedText(row), " agent abc123 — Running...");
    row.updateArgs({ "session-id": 42, message: 42 });
    assert.ok(renderedText(row).startsWith(" agent"));
    assert.equal(renderedText(row).includes("[render error]"), false);
  });

  for (const expanded of [false, true]) {
    it(`contains summary exceptions with a visible fallback when expanded=${expanded}`, () => {
      dispose();
      dispose = installToolRowFolding(() => {
        throw new Error("summary failed");
      }, plainTheme);
      const row = createRow("mystery_tool", fakeTui, {
        renderShell: "self",
        renderCall: () => new Container(),
        renderResult: () => new Container(),
      });
      row.setExpanded(expanded);
      for (const width of [0, 1, 5, 80]) {
        const lines = row.render(width);
        assert.equal(lines.length, 1);
        assert.ok(visibleWidth(lines[0]!) <= width);
      }
      const parent = new Container();
      parent.addChild(row);
      parent.addChild(new Text("editor remains visible", 0, 0));
      assert.deepEqual(
        parent
          .render(80)
          .map(stripTerminalSequences)
          .map((line) => line.trimEnd()),
        [" mystery_tool — [render error]", ...(expanded ? [] : [""]), "editor remains visible"],
      );
    });
  }

  for (const entry of [
    {
      title: "fetch",
      name: "mcp__stealthweb__fetch",
      expected: 'mcp__stealthweb__fetch - "https://example.test" — ✗ web-fetch - "backend failed"',
    },
    {
      title: "search",
      name: "mcp__stealthweb__search",
      expected: 'mcp__stealthweb__search - "query" — ✗ web-search - "backend failed"',
    },
  ]) {
    it(`keeps the WEB failure format for ${entry.title}`, () => {
      const row = createRow(entry.name);
      row.updateResult({
        content: [{ type: "text", text: "backend failed" }],
        isError: true,
      });
      assert.equal(renderedText(row), ` ${entry.expected}`);
      assert.equal(row.render(40).length, 1);
      assert.ok(visibleWidth(row.render(40)[0]!) <= 40);
    });
  }

  it("keeps ordinary non-WEB errors in the common summary format", () => {
    const row = createRow("read");
    row.updateResult({ content: [{ type: "text", text: "ordinary failure" }], isError: true });
    assert.equal(renderedText(row), " read ./wide/日本語.txt — ordinary failure");
  });
});

async function renderFrame(tui: TUI): Promise<void> {
  tui.requestRender(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("headless fullscreen layout", () => {
  it("keeps adjacent messages outside clickable headers through expansion and resize", async () => {
    const terminal = new MemoryTerminal();
    const tui = new TuiAltScreen(terminal, false, "/tmp/work/dotfiles", { copyOnSelect: false });
    const first = createRow("read", tui);
    const second = createRow("bash", tui);
    const chat = transcript;
    chat.addChild(createAssistant());
    chat.addChild(first);
    chat.addChild(second);
    chat.addChild(new Text("Entry after tools", 0, 0));
    const editor = new Input({ prompt: "Approve? " });
    tui.addChild(chat);
    tui.addChild(editor);
    tui.setFocus(editor);
    tui.start();
    try {
      for (const width of [100, 24, 80]) {
        terminal.columns = width;
        terminal.resize!();
        await renderFrame(tui);
        let lines = tui.getScreenLines().map(stripTerminalSequences);
        const groupY = lines.findIndex((line) => line.startsWith(" ▸ 1 step · 2 tools"));
        const afterY = lines.findIndex((line) => line.startsWith("Entry after tools"));
        assert.ok(groupY > 1);
        assert.equal(afterY, groupY + 2);
        assert.equal(lines[groupY - 1]!.trim(), "");
        assert.equal(lines[groupY - 2]!.trim(), "Assistant body");
        terminalClick(terminal, groupY - 1);
        terminalClick(terminal, groupY + 1);
        await renderFrame(tui);
        assert.match(stripTerminalSequences(tui.getScreenLines()[groupY]!), /▸ 1 step · 2 tools/);
        terminalClick(terminal, groupY);
        await renderFrame(tui);
        lines = tui.getScreenLines().map(stripTerminalSequences);
        assert.match(lines[groupY]!, /▾ 1 step · 2 tools/);
        assert.match(lines[groupY + 1]!, /^ ┌ read /);
        assert.match(lines[groupY + 2]!, /^ └ \$ /);
        terminalClick(terminal, groupY);
        await renderFrame(tui);
        assert.match(stripTerminalSequences(tui.getScreenLines()[groupY]!), /▸ 1 step · 2 tools/);
        assert.equal(editor.focused, true);
      }
      terminal.input!("y");
      assert.equal(editor.getValue(), "y");
    } finally {
      tui.stop();
    }
  });

  it("routes individual clicks after height changes without stealing approval input focus", async () => {
    const terminal = new MemoryTerminal();
    const tui = new TuiAltScreen(terminal, false, "/tmp/work/dotfiles", { copyOnSelect: false });
    const first = createRow("read", tui);
    const second = createRow("bash", tui);
    const editor = new Input({ prompt: "Approve? " });
    const chat = transcript;
    chat.addChild(first);
    chat.addChild(second);
    tui.addChild(chat);
    tui.addChild(editor);
    tui.setFocus(editor);
    first.updateResult({
      content: [{ type: "text", text: "file details\nlast file detail" }],
      isError: false,
    });
    second.updateResult({ content: [{ type: "text", text: "shell details" }], isError: false });
    tui.start();
    try {
      await renderFrame(tui);
      const screen = () => tui.getScreenLines().map(stripTerminalSequences);
      const groupY = screen().findIndex((line) => line.startsWith(" ▸ 1 step · 2 tools · Done"));
      assert.ok(groupY >= 0);
      const heading = () => screen()[groupY]!;
      terminalClick(terminal, groupY);
      await renderFrame(tui);
      const firstY = groupY + 1;
      assert.match(screen()[firstY]!, /^ ┌ read /);
      terminalClick(terminal, firstY);
      await renderFrame(tui);
      assert.match(heading(), /^ ▸ 1 step · 2 tools/);
      terminalClick(terminal, groupY);
      await renderFrame(tui);
      first.setExpanded(true);
      second.setExpanded(true);
      await renderFrame(tui);
      assert.match(screen().join("\n"), /last file detail/);
      assert.match(screen().join("\n"), /\n shell details/);
      const secondY = screen().findIndex((line) => line.startsWith(" └ $ "));
      assert.ok(secondY > firstY + 1);
      terminalClick(terminal, secondY);
      await renderFrame(tui);
      assert.match(heading(), /^ ▸ 1 step · 2 tools/);
      assert.doesNotMatch(screen().join("\n"), /last file detail|shell details/);
      terminal.input!("y");
      assert.equal(editor.getValue(), "y");
      assert.equal(editor.focused, true);
      terminalClick(terminal, groupY);
      await renderFrame(tui);
      assert.match(screen().join("\n"), /last file detail/);
      assert.match(screen().join("\n"), /\n shell details/);
      const detailY = screen().findIndex((line) => line.includes("last file detail"));
      assert.ok(detailY > firstY);
      terminalClick(terminal, detailY);
      await renderFrame(tui);
      assert.match(heading(), /^ ▸ 1 step · 2 tools/);
      assert.doesNotMatch(screen().join("\n"), /last file detail|shell details/);
      terminalClick(terminal, groupY);
      await renderFrame(tui);
      terminal.columns = 24;
      terminal.resize!();
      await renderFrame(tui);
      const expandedFirstY = screen().findIndex((line) => line.startsWith(" ┌ read "));
      assert.ok(expandedFirstY > groupY);
      terminalClick(terminal, expandedFirstY);
      await renderFrame(tui);
      assert.match(heading(), /^ ▸ 1 step · 2 tools/);
      assert.doesNotMatch(screen().join("\n"), /last file detail|shell details/);
    } finally {
      tui.stop();
    }
  });

  it("keeps regular-mode mouse ownership and the existing expansion method across a mode change", async () => {
    const terminal = new MemoryTerminal();
    let active: TUI = new TuiAltScreen(terminal, false, "/tmp/work/dotfiles");
    const reference = new Proxy({} as TUI, {
      get(_target, property) {
        const value = Reflect.get(active, property);
        return typeof value === "function" ? value.bind(active) : value;
      },
    });
    const row = createRow("read", reference);
    active.addChild(row);
    active.start();
    await renderFrame(active);
    active.stop();
    active = new TuiMainScreen(terminal, false, "/tmp/work/dotfiles");
    active.addChild(row);
    active.start();
    try {
      await renderFrame(active);
      assert.equal(row.render(80).length, 1);
      assert.doesNotMatch(terminal.writes.at(-1) ?? "", /\?100[026]h/);
      row.setExpanded(true);
      await renderFrame(active);
      assert.ok(row.render(80).length > 1);
      row.setExpanded(false);
      await renderFrame(active);
      assert.equal(row.render(80).length, 1);
    } finally {
      active.stop();
    }
  });
});

describe("collapsed row stamp and background", () => {
  afterEach(() => {
    resetCapabilitiesCache();
  });

  it("right-aligns the result time on a finished row", () => {
    const row = createRow("read");
    row.updateResult({
      content: [{ type: "text", text: "output" }],
      isError: false,
      timestamp: new Date(2025, 0, 1, 21, 30, 3).getTime(),
    } as Parameters<ToolExecutionComponent["updateResult"]>[0]);
    const line = row.render(80)[0]!;
    const plain = stripTerminalSequences(line);
    assert.equal(visibleWidth(line), 80);
    assert.match(plain, /1 lines\s+21:30:03$/);
  });

  it("omits the stamp while running or without a known time", () => {
    const row = createRow("read");
    assert.ok(!stripTerminalSequences(row.render(80)[0]!).includes("21:30:03"));
    row.updateResult({
      content: [{ type: "text", text: "output" }],
      isError: false,
    });
    assert.ok(!stripTerminalSequences(row.render(80)[0]!).includes("21:30:03"));
  });

  for (const state of ["arguments", "running", "partial", "success", "error"] as const) {
    it(`keeps the ${state} background through ANSI resets, ellipses, padding and timestamps`, () => {
      dispose();
      const theme = activeTheme;
      dispose = installToolRowFolding(
        (row, width) => formatCollapsedToolRow(row, theme, width),
        theme,
      );
      const background =
        state === "error" ? "toolErrorBg" : state === "success" ? "toolSuccessBg" : "toolPendingBg";
      const backgroundAnsi = theme.getBgAnsi(background);
      assert.notEqual(backgroundAnsi, "");
      for (const path of ["日本語😀.txt", "日本語😀/".repeat(20) + "file.txt"]) {
        const row = createRow("read");
        row.updateArgs({ path });
        if (state === "running") row.markExecutionStarted();
        if (state !== "arguments" && state !== "running") {
          row.updateResult(
            {
              content: [{ type: "text", text: "output" }],
              isError: state === "error",
              timestamp: new Date(2025, 0, 1, 21, 30, 3).getTime(),
            } as Parameters<ToolExecutionComponent["updateResult"]>[0],
            state === "partial",
          );
        }
        for (const width of [0, 1, 2, 10, 40, 120]) {
          const line = row.render(width)[0]!;
          const plain = stripTerminalSequences(line);
          const padding = Math.min(1, Math.max(0, width - 1));
          const content = formatCollapsedToolRow(
            row as unknown as Parameters<typeof formatCollapsedToolRow>[0],
            theme,
            width - padding,
          );
          const uncolored = `${" ".repeat(padding)}${content}`;
          const expected = uncolored + " ".repeat(width - visibleWidth(uncolored)) + "\x1b[49m";
          assert.equal(line.split(backgroundAnsi).join(""), expected);
          assert.equal(visibleWidth(line), width);
          assert.ok(line.startsWith(backgroundAnsi));
          for (const segment of line.split("\x1b[0m").slice(1)) {
            if (stripTerminalSequences(segment) !== "") {
              assert.ok(segment.startsWith(backgroundAnsi), JSON.stringify(segment));
            }
          }
          if (width >= 40 && path.includes("/")) assert.ok(plain.includes("..."));
          if (width >= 40 && (state === "success" || state === "error")) {
            assert.ok(plain.endsWith("21:30:03"));
          }
        }
      }
    });
  }

  it("applies pending, success and error backgrounds to collapsed rows", () => {
    const backgrounds: string[] = [];
    const recording = {
      ...plainTheme,
      fg: (_color: string, text: string) => text,
      bold: (text: string) => text,
      bg: (color: string, text: string) => {
        backgrounds.push(color);
        return text;
      },
    } as Theme;
    const disposeRecording = installToolRowFolding(
      (row, width) => formatCollapsedToolRow(row, recording, width),
      recording,
    );
    const row = createRow("read");
    row.render(80);
    assert.deepEqual(backgrounds, ["toolPendingBg"]);
    row.updateResult({ content: [{ type: "text", text: "output" }], isError: false });
    row.render(80);
    assert.deepEqual(backgrounds, ["toolPendingBg", "toolSuccessBg"]);
    row.updateResult({ content: [{ type: "text", text: "output" }], isError: true });
    row.render(80);
    assert.equal(backgrounds.at(-1), "toolErrorBg");
    disposeRecording();
  });
});
