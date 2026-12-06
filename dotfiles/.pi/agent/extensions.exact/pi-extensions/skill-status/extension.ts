import {
  parseSkillBlock,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { basename, dirname, join, posix, relative, resolve, sep } from "node:path";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { normalizeToolPath } from "../guardrails/api.ts";

export const SKILL_STATUS_WIDGET_KEY = "skill-status";
const SKILL_STATUS_ENTRY_TYPE = "skill-status";
const SKILL_FILE_NAME = "SKILL.md";
const SKILL_REFERENCES_DIRECTORY = "references";

interface SkillRead {
  skillName: string;
  referencePath?: string;
}

export interface SkillStatusState {
  readonly firedSkills: Map<string, Set<string>>;
  readonly skillNamesByPath: Map<string, string>;
  readonly skillNamesByReferencesDir: Map<string, string>;
  readonly pendingSkillReadToolCallIds: Set<string>;
  pendingExplicitSkillName: string | undefined;
}

export function createSkillStatusState(): SkillStatusState {
  return {
    firedSkills: new Map(),
    skillNamesByPath: new Map(),
    skillNamesByReferencesDir: new Map(),
    pendingSkillReadToolCallIds: new Set(),
    pendingExplicitSkillName: undefined,
  };
}

export function buildSkillStatusWidgetLines(state: SkillStatusState): string[] | undefined {
  if (state.firedSkills.size === 0) return undefined;
  const labels = [...state.firedSkills].map(([skillName, references]) => {
    if (references.size === 0) return skillName;
    const referenceNames = [...references].map((path) =>
      posix.parse(path).name.replace(/\p{Cc}/gu, "�"),
    );
    return `${skillName}(${referenceNames.join(", ")})`;
  });
  return [`🎯 skills: ${labels.join(", ")}`];
}

export function markSkillFired(
  state: SkillStatusState,
  skillName: string,
  referencePath?: string,
): boolean {
  const references = state.firedSkills.get(skillName);
  if (references === undefined) {
    state.firedSkills.set(skillName, new Set(referencePath === undefined ? [] : [referencePath]));
    return true;
  }
  if (referencePath === undefined) return false;
  const key = pathKey(referencePath);
  if ([...references].some((path) => pathKey(path) === key)) return false;
  references.add(referencePath);
  return true;
}

function persistFiredSkills(pi: ExtensionAPI, state: SkillStatusState): void {
  pi.appendEntry(SKILL_STATUS_ENTRY_TYPE, {
    firedSkillNames: [...state.firedSkills.keys()],
    referencePathsBySkill: Object.fromEntries(
      [...state.firedSkills].map(([name, paths]) => [name, [...paths]]),
    ),
  });
}

function storedStrings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

function restoreFiredSkills(ctx: ExtensionContext, state: SkillStatusState): void {
  const entries = ctx.sessionManager.getEntries();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== SKILL_STATUS_ENTRY_TYPE) continue;
    const data = entry.data as
      | { firedSkillNames?: unknown; referencePathsBySkill?: Record<string, unknown> }
      | undefined;
    for (const name of storedStrings(data?.firedSkillNames)) {
      const paths = storedStrings(data?.referencePathsBySkill?.[name]);
      state.firedSkills.set(name, new Set(paths));
    }
    return;
  }
}

function pathKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

function resolveReadInput(filePath: string, cwd: string): string | undefined {
  try {
    return resolve(cwd, normalizeToolPath(filePath));
  } catch {
    return undefined;
  }
}

export function registerSkillPaths(
  state: SkillStatusState,
  skills: ReadonlyArray<{ name: string; filePath: string }>,
  cwd: string,
): void {
  state.skillNamesByPath.clear();
  state.skillNamesByReferencesDir.clear();
  for (const skill of skills) {
    const path = resolve(cwd, skill.filePath);
    state.skillNamesByPath.set(pathKey(path), skill.name);
    if (pathKey(basename(path)) === pathKey(SKILL_FILE_NAME)) {
      const referencesDir = join(dirname(path), SKILL_REFERENCES_DIRECTORY);
      state.skillNamesByReferencesDir.set(pathKey(referencesDir), skill.name);
    }
  }
}

export function skillReadForPath(
  state: SkillStatusState,
  filePath: string,
  cwd: string,
): SkillRead | undefined {
  const path = resolveReadInput(filePath, cwd);
  if (path === undefined) return undefined;
  const skillName = state.skillNamesByPath.get(pathKey(path));
  if (skillName !== undefined) return { skillName };

  for (
    let directory = dirname(path);
    directory !== dirname(directory);
    directory = dirname(directory)
  ) {
    const owner = state.skillNamesByReferencesDir.get(pathKey(directory));
    if (owner !== undefined) {
      return { skillName: owner, referencePath: relative(directory, path).split(sep).join("/") };
    }
  }
  return undefined;
}

function explicitSkillName(
  text: string,
  commands: ReadonlyArray<{ name: string; source: string }>,
): string | undefined {
  const match = text.match(/^\/(?:skill:)?([^\s/]+)(?:\s[\s\S]*)?$/);
  if (!match) return undefined;

  const skillName = match[1] as string;
  const hasHigherPriorityCommand = commands.some(
    (command) =>
      (command.source === "extension" || command.source === "prompt") && command.name === skillName,
  );
  const hasSkillCommand = commands.some(
    (command) => command.source === "skill" && command.name === `skill:${skillName}`,
  );
  return hasSkillCommand && !hasHigherPriorityCommand ? skillName : undefined;
}

function updateWidget(ctx: ExtensionContext, state: SkillStatusState): void {
  if (!ctx.hasUI) return;
  const lines = buildSkillStatusWidgetLines(state);
  ctx.ui.setWidget(
    SKILL_STATUS_WIDGET_KEY,
    lines
      ? (_ui, theme) => ({
          render: (width) =>
            lines
              .flatMap((line) => wrapTextWithAnsi(line, width))
              .map((line) => theme.fg("dim", line)),
          invalidate: () => {},
        })
      : undefined,
    { placement: "aboveEditor" },
  );
}

export default function skillStatusExtension(pi: ExtensionAPI): void {
  const state = createSkillStatusState();

  pi.on("session_start", (event, ctx) => {
    state.firedSkills.clear();
    state.skillNamesByPath.clear();
    state.skillNamesByReferencesDir.clear();
    state.pendingSkillReadToolCallIds.clear();
    state.pendingExplicitSkillName = undefined;
    if (event.reason === "startup" || event.reason === "reload") {
      restoreFiredSkills(ctx, state);
    }
    updateWidget(ctx, state);
  });

  pi.on("input", (event) => {
    if (event.source !== "extension") {
      state.pendingExplicitSkillName = explicitSkillName(event.text, pi.getCommands());
    }
    return { action: "continue" };
  });

  pi.on("before_agent_start", (event, ctx) => {
    registerSkillPaths(state, event.systemPromptOptions.skills ?? [], ctx.cwd);
    const parsedSkill = "prompt" in event ? parseSkillBlock(event.prompt) : undefined;
    if (parsedSkill && state.pendingExplicitSkillName === parsedSkill.name) {
      if (markSkillFired(state, parsedSkill.name)) persistFiredSkills(pi, state);
    }
    state.pendingExplicitSkillName = undefined;
    updateWidget(ctx, state);
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "read") return;
    const filePath = event.input.path;
    if (typeof filePath !== "string") return;
    if (skillReadForPath(state, filePath, ctx.cwd)) {
      state.pendingSkillReadToolCallIds.add(event.toolCallId);
    }
  });

  pi.on("tool_result", (event, ctx) => {
    if (event.toolName !== "read") return;
    const wasSkillRead = state.pendingSkillReadToolCallIds.delete(event.toolCallId);
    if (!wasSkillRead || event.isError) return;
    const filePath = event.input.path;
    if (typeof filePath !== "string") return;
    const read = skillReadForPath(state, filePath, ctx.cwd);
    if (!read) return;
    if (markSkillFired(state, read.skillName, read.referencePath)) persistFiredSkills(pi, state);
    updateWidget(ctx, state);
  });
}
