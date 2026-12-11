import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { beforeEach, describe, it } from "bun:test";
import {
  CompactionSummaryMessageComponent,
  CustomMessageComponent,
  getMarkdownTheme,
  initTheme,
  SkillInvocationMessageComponent,
  ToolExecutionComponent,
  UserMessageComponent,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  Input,
  Markdown,
  Spacer,
  Text,
  TuiAltScreen,
  stripTerminalSequences,
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { MemoryTerminal, terminalClick } from "./test-terminal.ts";
import { installToolRowFolding } from "./tool-rows.ts";

const message = {
  role: "custom" as const,
  customType: "agent-message",
  content: "Notification preview\nNotification details",
  display: true,
  timestamp: 0,
};

let theme: Theme;
beforeEach(() => {
  initTheme("dark", false);
  new CustomMessageComponent(message, (_message, _options, current) => {
    theme = current;
    return undefined;
  });
});

function skill() {
  return new SkillInvocationMessageComponent({
    name: "sample-skill",
    location: "SKILL.md",
    content: "Skill details",
    userMessage: undefined,
  });
}

function compaction() {
  return new CompactionSummaryMessageComponent({
    role: "compactionSummary",
    summary: "Compaction details",
    tokensBefore: 789,
    timestamp: 0,
  });
}

function notification() {
  return new CustomMessageComponent(message);
}

function chatWith(...children: Component[]) {
  const chat = new Container();
  for (const child of children) chat.addChild(child);
  return chat;
}

function install() {
  return installToolRowFolding((row) => row.toolName, theme);
}

describe("compact transcript messages", () => {
  for (const [label, create, preview] of [
    ["[skill]", skill, "sample-skill"],
    ["[compaction]", compaction, "789"],
    ["[agent-message]", notification, "Notification preview"],
  ] as const) {
    it(`folds standalone ${label} and preserves native details through bulk expansion and reload`, () => {
      const row = create();
      const chat =
        row instanceof CustomMessageComponent ? chatWith(row) : chatWith(new Spacer(1), row);
      const widths = [0, 1, 3, 18, 80];
      const original = chat.render(80);
      row.setExpanded(true);
      const details = chat.render(80);
      row.setExpanded(false);
      for (let cycle = 0; cycle < 2; cycle++) {
        const dispose = install();
        try {
          for (const width of widths) {
            const lines = chat.render(width);
            assert.equal(lines.length, 1);
            assert.ok(visibleWidth(lines[0]!) <= width);
            if (width === 80) {
              assert.ok(stripTerminalSequences(lines[0]!).includes(label));
              assert.ok(stripTerminalSequences(lines[0]!).includes(preview));
              assert.ok(lines[0]!.includes(theme.getBgAnsi("customMessageBg")));
            }
          }
          row.setExpanded(true);
          assert.deepEqual(chat.render(80), details);
          row.invalidate();
          assert.deepEqual(chat.render(80), details);
          row.setExpanded(false);
          assert.equal(chat.render(80).length, 1);
        } finally {
          dispose();
        }
        assert.deepEqual(chat.render(80), original);
      }
    });
  }

  it("leaves other chat entries and their host spacers unchanged", () => {
    const user = new UserMessageComponent("User details");
    const custom = new CustomMessageComponent(message, () => {
      const box = new Box(1, 1);
      box.addChild(new Text("[agent-message]", 0, 0));
      box.addChild(new Spacer(1));
      box.addChild(new Markdown("Custom details", 0, 0, getMarkdownTheme()));
      return box;
    });
    const hidden = new CustomMessageComponent(message, () => new Container());
    const other = chatWith(new Spacer(1), user, custom, hidden);
    const expected = other.render(80);
    const chat = chatWith(new Spacer(1), compaction(), ...other.children);
    const children = [...chat.children];
    const dispose = install();
    try {
      assert.deepEqual(chat.render(80).slice(1), expected);
      assert.deepEqual(chat.children, children);
    } finally {
      dispose();
    }
  });

  it("uses the visible headers for fullscreen clicks and redraws without a forced frame", async () => {
    const terminal = new MemoryTerminal();
    const tui = new TuiAltScreen(terminal, false, tmpdir(), { copyOnSelect: false });
    const tool = new ToolExecutionComponent("probe", "id", {}, {}, undefined, tui, ".");
    tool.updateResult({ content: [{ type: "text", text: "Tool details" }], isError: false });
    const chat = chatWith(
      new Text("Before", 0, 0),
      tool,
      new Spacer(1),
      skill(),
      new Spacer(1),
      compaction(),
      notification(),
      new Text("After", 0, 0),
    );
    const editor = new Input({ prompt: "Approve? " });
    tui.addChild(chat);
    tui.addChild(editor);
    tui.setFocus(editor);
    const dispose = install();
    const screen = () => tui.getScreenLines().map((line) => stripTerminalSequences(line).trim());
    async function waitForFrame(matches: (lines: string[]) => boolean) {
      const until = Date.now() + 1500;
      while (!matches(screen()) && Date.now() < until) await delay(5);
      assert.ok(matches(screen()), JSON.stringify(screen()));
    }
    tui.start();
    try {
      for (const width of [80, 42]) {
        terminal.columns = width;
        terminal.resize!();
        await waitForFrame(
          (lines) => lines.includes("After") && visibleWidth(tui.getScreenLines()[0]!) === width,
        );
        const folded = screen();
        const before = folded.indexOf("Before");
        assert.equal(folded.indexOf("After"), before + 7);
        assert.ok(folded[before + 2]!.startsWith("probe"));
        terminalClick(terminal, before + 2);
        tui.requestRender(true);
        await new Promise<void>((resolve) => setImmediate(resolve));
        assert.deepEqual(screen(), folded);
        const labels = ["[skill]", "[compaction]", "[agent-message]"];
        const details = ["Skill details", "Compaction details", "Notification details"];
        for (const [index, label] of labels.entries()) {
          const row = before + [4, 5, 6][index]!;
          assert.ok(folded[row]!.startsWith(label));
          terminalClick(terminal, row);
          await waitForFrame((lines) => lines.some((line) => line.includes(details[index]!)));
          const expanded = screen();
          for (const other of details.filter((_, i) => i !== index)) {
            assert.ok(!expanded.some((line) => line.includes(other)));
          }
          const header = expanded.findIndex((line) => line.includes(label));
          assert.ok(header >= 0);
          terminalClick(terminal, header);
          await waitForFrame((lines) => lines.indexOf("After") === before + 7);
          assert.deepEqual(screen(), folded);
          assert.equal(editor.focused, true);
        }
      }
    } finally {
      tui.stop();
      dispose();
    }
  });
});
