import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import skillShortcut from "../skill-shortcut/extension";
import skillStatusExtension, {
  buildSkillStatusWidgetLines,
  createSkillStatusState,
  markSkillFired,
  registerSkillPaths,
  skillReadForPath,
  SKILL_STATUS_WIDGET_KEY,
} from "./extension";

type Handler = (event: any, ctx: any) => unknown;

type WidgetContext = {
  context: {
    cwd: string;
    hasUI: boolean;
    sessionManager: { getEntries: () => any[] };
    ui: { setWidget: (...args: any[]) => void };
  };
  widgetCalls: any[][];
  widgetColors: string[];
};

function captureExtension(sessionEntries: any[] = []): {
  handlers: Map<string, Handler>;
  commands: any[];
} {
  const handlers = new Map<string, Handler>();
  const commands: any[] = [];
  skillStatusExtension({
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    getCommands() {
      return commands;
    },
    appendEntry(customType: string, data: unknown) {
      sessionEntries.push({ type: "custom", customType, data });
    },
  } as never);
  return { handlers, commands };
}

function captureActualExtensionPath(): { handlers: Map<string, Handler[]>; commands: any[] } {
  const handlers = new Map<string, Handler[]>();
  const commands: any[] = [];
  const pi = {
    on(event: string, handler: Handler) {
      const eventHandlers = handlers.get(event) ?? [];
      eventHandlers.push(handler);
      handlers.set(event, eventHandlers);
    },
    getCommands() {
      return commands;
    },
    appendEntry() {},
  };
  skillShortcut(pi as never);
  skillStatusExtension(pi as never);
  return { handlers, commands };
}

function widgetContext(hasUI = true, widgetWidth = 80): WidgetContext {
  const widgetCalls: any[][] = [];
  const widgetColors: string[] = [];
  return {
    context: {
      cwd: "/project",
      hasUI,
      sessionManager: { getEntries: () => [] },
      ui: {
        setWidget: (...args: any[]) => {
          if (typeof args[1] === "function") {
            args[1] = args[1](
              {},
              {
                fg: (color: string, text: string) => {
                  widgetColors.push(color);
                  return text;
                },
              },
            ).render(widgetWidth);
          }
          widgetCalls.push(args);
        },
      },
    },
    widgetCalls,
    widgetColors,
  };
}

function skillPrompt(skillName: string): string {
  return `<skill name="${skillName}" location="/project/${skillName}/SKILL.md">\nbody\n</skill>`;
}

function skillOptions(skillName: string): {
  cwd: string;
  skills: { name: string; filePath: string }[];
} {
  return {
    cwd: "/project",
    skills: [{ name: skillName, filePath: `/project/${skillName}/SKILL.md` }],
  };
}

function emitRead(
  handlers: Map<string, Handler>,
  context: WidgetContext["context"],
  path: string,
  isError = false,
): void {
  const event = { toolName: "read", toolCallId: `read-${path}`, input: { path } };
  handlers.get("tool_call")!(event, context);
  handlers.get("tool_result")!({ ...event, isError }, context);
}

function recordSkill(
  handlers: Map<string, Handler>,
  context: WidgetContext["context"],
  skillName: string,
): void {
  handlers.get("before_agent_start")!(
    { prompt: "ordinary prompt", systemPromptOptions: skillOptions(skillName) },
    context,
  );
  emitRead(handlers, context, `/project/${skillName}/SKILL.md`);
}

async function runActualInput(
  handlers: Map<string, Handler[]>,
  context: WidgetContext["context"],
  text: string,
): Promise<void> {
  let currentText = text;
  for (const handler of handlers.get("input") ?? []) {
    const result = await handler({ text: currentText, source: "interactive" }, context);
    if ((result as any)?.action === "transform") currentText = (result as any).text;
  }
}

function runActualBeforeAgentStart(
  handlers: Map<string, Handler[]>,
  context: WidgetContext["context"],
  skillName: string,
): void {
  for (const handler of handlers.get("before_agent_start") ?? []) {
    handler(
      { prompt: skillPrompt(skillName), systemPromptOptions: skillOptions(skillName) },
      context,
    );
  }
}

describe("表示", () => {
  it("発火済み skill がない場合は widget を消去する", () => {
    assert.equal(buildSkillStatusWidgetLines(createSkillStatusState()), undefined);
  });

  it("skill 名を初回発火順にカンマ区切りで表示する", () => {
    const state = createSkillStatusState();
    markSkillFired(state, "skill-a");
    markSkillFired(state, "skill-b");

    assert.deepEqual(buildSkillStatusWidgetLines(state), ["🎯 skills: skill-a, skill-b"]);
  });
});

describe("発火", () => {
  it("未登録の明示 skill は表示を変更しない", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();

    handlers.get("input")!({ text: "/skill:skill-a", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      { prompt: skillPrompt("skill-a"), systemPromptOptions: skillOptions("skill-a") },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], undefined);
  });

  it("登録済み明示 skill の利用完了で表示する", () => {
    const { handlers, commands } = captureExtension();
    commands.push({ name: "skill:skill-a", source: "skill" });
    const { context, widgetCalls } = widgetContext();

    handlers.get("input")!({ text: "/skill:skill-a", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      { prompt: skillPrompt("skill-a"), systemPromptOptions: skillOptions("skill-a") },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("失敗した明示 skill は表示を変更しない", () => {
    const { handlers, commands } = captureExtension();
    commands.push({ name: "skill:skill-a", source: "skill" });
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "skill-b");
    widgetCalls.length = 0;

    handlers.get("input")!({ text: "/skill:skill-a", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      { prompt: "/skill:skill-a", systemPromptOptions: { skills: [] } },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-b"]);
  });

  it("does not count a custom message as an explicit skill invocation", () => {
    const entries: any[] = [];
    const { handlers, commands } = captureExtension(entries);
    commands.push({ name: "skill:skill-a", source: "skill" });
    const { context, widgetCalls } = widgetContext();
    handlers.get("input")!({ text: "/skill:skill-a", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      {
        messageType: "custom",
        message: { role: "custom", content: skillPrompt("skill-a") },
        systemPromptOptions: skillOptions("skill-a"),
      },
      context,
    );
    handlers.get("before_agent_start")!(
      {
        messageType: "user",
        prompt: skillPrompt("skill-a"),
        systemPromptOptions: skillOptions("skill-a"),
      },
      context,
    );
    assert.deepEqual(entries, []);
    assert.deepEqual(
      widgetCalls.map((call) => call[1]),
      [undefined, undefined],
    );
  });

  it("skill 名を通常入力に含めても既存の表示を変更しない", () => {
    const { handlers, commands } = captureExtension();
    commands.push({ name: "skill:skill-a", source: "skill" });
    const { context, widgetCalls } = widgetContext();
    handlers.get("input")!({ text: "/skill:skill-a", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      { prompt: skillPrompt("skill-a"), systemPromptOptions: skillOptions("skill-a") },
      context,
    );
    widgetCalls.length = 0;

    handlers.get("input")!({ text: "skill-a の説明", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      { prompt: "skill-a の説明", systemPromptOptions: skillOptions("skill-a") },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("引数付き明示 skill を利用完了すると表示する", () => {
    const { handlers, commands } = captureExtension();
    commands.push({ name: "skill:skill-a", source: "skill" });
    const { context, widgetCalls } = widgetContext();

    handlers.get("input")!(
      { text: "/skill:skill-a extra argument", source: "interactive" },
      context,
    );
    handlers.get("before_agent_start")!(
      { prompt: skillPrompt("skill-a"), systemPromptOptions: skillOptions("skill-a") },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("skill 名に slash を含む明示入力は表示を変更しない", () => {
    const { handlers, commands } = captureExtension();
    commands.push({ name: "skill:skill-a/b", source: "skill" });
    const { context, widgetCalls } = widgetContext();

    handlers.get("input")!({ text: "/skill:skill-a/b", source: "interactive" }, context);
    handlers.get("before_agent_start")!(
      { prompt: skillPrompt("skill-a/b"), systemPromptOptions: skillOptions("skill-a/b") },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], undefined);
  });

  it("成功した自動 skill read の利用完了で表示する", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    handlers.get("before_agent_start")!(
      { prompt: "ordinary prompt", systemPromptOptions: skillOptions("skill-a") },
      context,
    );
    widgetCalls.length = 0;

    handlers.get("tool_call")!(
      {
        toolName: "read",
        toolCallId: "read-skill-a",
        input: { path: "/project/skill-a/SKILL.md" },
      },
      context,
    );
    handlers.get("tool_result")!(
      {
        toolName: "read",
        toolCallId: "read-skill-a",
        isError: false,
        input: { path: "/project/skill-a/SKILL.md" },
      },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("失敗した自動 skill read は表示を変更しない", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "skill-b");
    handlers.get("before_agent_start")!(
      { prompt: "ordinary prompt", systemPromptOptions: skillOptions("skill-a") },
      context,
    );
    widgetCalls.length = 0;
    handlers.get("tool_call")!(
      {
        toolName: "read",
        toolCallId: "read-skill-a",
        input: { path: "/project/skill-a/SKILL.md" },
      },
      context,
    );
    handlers.get("tool_result")!(
      {
        toolName: "read",
        toolCallId: "read-skill-a",
        isError: true,
        input: { path: "/project/skill-a/SKILL.md" },
      },
      context,
    );

    assert.deepEqual(widgetCalls, []);
  });

  it("対象外 path の read は表示を変更しない", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    handlers.get("before_agent_start")!(
      { prompt: "ordinary prompt", systemPromptOptions: skillOptions("skill-a") },
      context,
    );
    widgetCalls.length = 0;
    handlers.get("tool_call")!(
      { toolName: "read", toolCallId: "read-other", input: { path: "/project/other.txt" } },
      context,
    );
    handlers.get("tool_result")!(
      {
        toolName: "read",
        toolCallId: "read-other",
        isError: false,
        input: { path: "/project/other.txt" },
      },
      context,
    );

    assert.deepEqual(widgetCalls, []);
  });

  it("実際の extension 経路で skill-a から skill-b の順序を記録する", async () => {
    const { handlers, commands } = captureActualExtensionPath();
    commands.push(
      { name: "skill:skill-a", source: "skill" },
      { name: "skill:skill-b", source: "skill" },
    );
    const { context, widgetCalls } = widgetContext();

    await runActualInput(handlers, context, "/skill-a");
    runActualBeforeAgentStart(handlers, context, "skill-a");
    await runActualInput(handlers, context, "/skill-b");
    runActualBeforeAgentStart(handlers, context, "skill-b");

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a, skill-b"]);
  });
});

describe("Skill references", () => {
  it("lists reference names in first-read order and does not duplicate a reread", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "writing");
    recordSkill(handlers, context, "coding");

    emitRead(handlers, context, "/project/coding/references/readable-coding.md");
    emitRead(handlers, context, "coding/references/guides/maintainable-coding.md");
    emitRead(handlers, context, "coding/references/./readable-coding.md");
    emitRead(handlers, context, "/project/coding/SKILL.md");

    assert.deepEqual(widgetCalls.at(-1)?.[1], [
      "🎯 skills: writing, coding(readable-coding, maintainable-coding)",
    ]);
  });

  it("records a reference before the skill body is read", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    handlers.get("before_agent_start")!(
      { prompt: "ordinary prompt", systemPromptOptions: skillOptions("coding") },
      context,
    );

    emitRead(handlers, context, "@coding/references/readable-coding.md");

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: coding(readable-coding)"]);
  });

  it.skipIf(process.platform !== "win32")(
    "matches Windows path casing without changing the label",
    () => {
      const { handlers } = captureExtension();
      const { context, widgetCalls } = widgetContext();
      recordSkill(handlers, context, "coding");

      emitRead(handlers, context, "/PROJECT/CODING/REFERENCES/Guide.md");
      emitRead(handlers, context, "/project/coding/references/guide.md");

      assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: coding(Guide)"]);
    },
  );

  it("records distinct references with the same file name", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "coding");

    emitRead(handlers, context, "coding/references/guide.md");
    emitRead(handlers, context, "coding/references/nested/guide.md");

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: coding(guide, guide)"]);
  });

  it("ignores failed reference reads and paths outside registered references", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "coding");
    widgetCalls.length = 0;

    emitRead(handlers, context, "coding/references/missing.md", true);
    emitRead(handlers, context, "offline/references/guide.md");
    emitRead(handlers, context, "coding/references-other/guide.md");
    emitRead(handlers, context, "coding/references/../guide.md");

    assert.deepEqual(widgetCalls, []);
  });

  it("keeps reference file names on one line without terminal control characters", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "coding");

    emitRead(handlers, context, "coding/references/a\nb\u001bc.md");

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: coding(a�b�c)"]);
  });

  for (const reason of ["startup", "reload"]) {
    it(`restores reference names in order on ${reason}`, () => {
      const sessionEntries: any[] = [];
      const firstExtension = captureExtension(sessionEntries);
      const firstContext = widgetContext().context;
      recordSkill(firstExtension.handlers, firstContext, "writing");
      recordSkill(firstExtension.handlers, firstContext, "coding");
      emitRead(firstExtension.handlers, firstContext, "coding/references/readable-coding.md");
      emitRead(firstExtension.handlers, firstContext, "coding/references/maintainable-coding.md");

      const secondExtension = captureExtension();
      const { context, widgetCalls } = widgetContext();
      context.sessionManager = { getEntries: () => JSON.parse(JSON.stringify(sessionEntries)) };
      secondExtension.handlers.get("session_start")!({ reason }, context);

      assert.deepEqual(widgetCalls.at(-1)?.[1], [
        "🎯 skills: writing, coding(readable-coding, maintainable-coding)",
      ]);
    });
  }
});

describe("状態", () => {
  it("同じ skill の再発火を一度だけ初回発火順に記録する", () => {
    const state = createSkillStatusState();

    assert.equal(markSkillFired(state, "skill-a"), true);
    assert.equal(markSkillFired(state, "skill-a"), false);
    markSkillFired(state, "skill-b");

    assert.deepEqual([...state.firedSkills.keys()], ["skill-a", "skill-b"]);
  });

  it("登録済み skill の絶対 path と相対 path を名前へ解決する", () => {
    const state = createSkillStatusState();
    registerSkillPaths(
      state,
      [{ name: "skill-a", filePath: "/project/.pi/skill-a/SKILL.md" }],
      "/project",
    );

    assert.deepEqual(skillReadForPath(state, "/project/.pi/skill-a/SKILL.md", "/project"), {
      skillName: "skill-a",
    });
    assert.deepEqual(skillReadForPath(state, ".pi/skill-a/SKILL.md", "/project"), {
      skillName: "skill-a",
    });
  });

  it("登録されていない SKILL.md を skill として解決しない", () => {
    const state = createSkillStatusState();
    registerSkillPaths(
      state,
      [{ name: "skill-a", filePath: "/project/.pi/skill-a/SKILL.md" }],
      "/project",
    );

    assert.equal(skillReadForPath(state, "/project/other/SKILL.md", "/project"), undefined);
  });

  it("同じ skill を実際の extension 経路で再利用しても表示を変更しない", async () => {
    const { handlers, commands } = captureActualExtensionPath();
    commands.push({ name: "skill:skill-a", source: "skill" });
    const { context, widgetCalls } = widgetContext();

    await runActualInput(handlers, context, "/skill-a");
    runActualBeforeAgentStart(handlers, context, "skill-a");
    widgetCalls.length = 0;
    await runActualInput(handlers, context, "/skill-a");
    runActualBeforeAgentStart(handlers, context, "skill-a");

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("session_start の reload では表示を維持する", () => {
    const sessionEntries: any[] = [];
    const firstExtension = captureExtension(sessionEntries);
    const firstContext = widgetContext().context;
    firstContext.sessionManager = { getEntries: () => sessionEntries };
    recordSkill(firstExtension.handlers, firstContext, "skill-a");

    const secondExtension = captureExtension(sessionEntries);
    const { context: secondContext, widgetCalls } = widgetContext();
    secondContext.sessionManager = { getEntries: () => sessionEntries };
    secondExtension.handlers.get("session_start")!({ reason: "reload" }, secondContext);

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("clears both skill names and references in a new session", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "skill-a");
    emitRead(handlers, context, "skill-a/references/guide.md");

    handlers.get("session_start")!({ reason: "new" }, context);

    assert.deepEqual(widgetCalls.at(-1), [
      SKILL_STATUS_WIDGET_KEY,
      undefined,
      { placement: "aboveEditor" },
    ]);
    recordSkill(handlers, context, "skill-a");
    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
  });

  it("session_start の resume で別セッションの一覧を消去する", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "skill-a");

    handlers.get("session_start")!({ reason: "resume" }, context);

    assert.deepEqual(widgetCalls.at(-1), [
      SKILL_STATUS_WIDGET_KEY,
      undefined,
      { placement: "aboveEditor" },
    ]);
  });

  it("session_start の fork で別セッションの一覧を消去する", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext();
    recordSkill(handlers, context, "skill-a");

    handlers.get("session_start")!({ reason: "fork" }, context);

    assert.deepEqual(widgetCalls.at(-1), [
      SKILL_STATUS_WIDGET_KEY,
      undefined,
      { placement: "aboveEditor" },
    ]);
  });
});

describe("UI", () => {
  it("wraps the full reference display within the widget width", () => {
    const availableWidth = 32;
    const { handlers } = captureExtension();
    const { context, widgetCalls } = widgetContext(true, availableWidth);
    recordSkill(handlers, context, "coding");

    emitRead(handlers, context, "coding/references/readable-coding.md");
    emitRead(handlers, context, "coding/references/maintainable-coding.md");

    const lines: string[] = widgetCalls.at(-1)![1];
    assert.ok(lines.length > 1);
    assert.ok(lines.every((line) => visibleWidth(line) <= availableWidth));
    assert.equal(
      lines.join(" ").replaceAll(" ", ""),
      "🎯skills:coding(readable-coding,maintainable-coding)",
    );
  });

  it("UI がなければ path 登録後の成功 read で内部状態だけを更新する", () => {
    const { handlers } = captureExtension();
    const { context, widgetCalls, widgetColors } = widgetContext(false);
    handlers.get("before_agent_start")!(
      { prompt: "ordinary prompt", systemPromptOptions: skillOptions("skill-a") },
      context,
    );

    handlers.get("tool_call")!(
      {
        toolName: "read",
        toolCallId: "read-skill-a",
        input: { path: "/project/skill-a/SKILL.md" },
      },
      context,
    );
    handlers.get("tool_result")!(
      {
        toolName: "read",
        toolCallId: "read-skill-a",
        isError: false,
        input: { path: "/project/skill-a/SKILL.md" },
      },
      context,
    );
    assert.deepEqual(widgetCalls, []);

    context.hasUI = true;
    handlers.get("before_agent_start")!(
      { prompt: "ordinary prompt", systemPromptOptions: skillOptions("skill-a") },
      context,
    );

    assert.deepEqual(widgetCalls.at(-1)?.[1], ["🎯 skills: skill-a"]);
    assert.deepEqual(widgetColors, ["dim"]);
  });
});
