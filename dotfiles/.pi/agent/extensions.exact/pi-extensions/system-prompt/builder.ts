// Ported builder for Pi's default system prompt.
//
// Source of truth: installed @earendil-works/pi-coding-agent 1.0.0
// dist/core/system-prompt.js (normalizeBuildSystemPromptOptions,
// renderProjectContext [renamed buildProjectContext here], buildRules,
// buildSystemPromptSections, buildSystemPrompt) and dist/core/skills.js
// (formatSkillsForPrompt, escapeXml). The fixed wording, section order, tag
// wrapping, and joining must stay byte-identical to the installed Pi;
// builder.test.ts verifies every function against the installed module as
// the oracle. The docs section interpolates the running Pi's install paths
// through public path helpers so the paths match whichever Pi build
// produces the prompt.

import {
  getDocsPath,
  getExamplesPath,
  getReadmePath,
  type BuildSystemPromptOptions,
  type NormalizedBuildSystemPromptOptions,
  type Skill,
} from "@earendil-works/pi-coding-agent";

const SYSTEM_PROMPT_SECTION_NAME = /^[a-z][a-z0-9_-]*$/;

/** Normalize prompt input into the mutable, collection-complete shape exposed to extensions. */
export function normalizeBuildSystemPromptOptions(
  input: BuildSystemPromptOptions,
): NormalizedBuildSystemPromptOptions {
  return {
    customPrompt: input.customPrompt,
    forceSystemPrompt: input.forceSystemPrompt,
    selectedTools: [...(input.selectedTools ?? ["read", "bash", "edit", "write"])],
    hiddenTools: [...(input.hiddenTools ?? [])],
    toolSnippets: { ...input.toolSnippets },
    toolGuidelines: Object.fromEntries(
      Object.entries(input.toolGuidelines ?? {}).map(([name, guidelines]) => [
        name,
        [...guidelines],
      ]),
    ),
    promptGuidelines: [...(input.promptGuidelines ?? [])],
    appendSystemPrompt: input.appendSystemPrompt ?? "",
    sections: { ...input.sections },
    cwd: input.cwd,
    contextFiles: (input.contextFiles ?? []).map((file) => ({ ...file })),
    skills: (input.skills ?? []).map((skill) => ({ ...skill })),
  };
}

function buildProjectContext(contextFiles: ReadonlyArray<{ path: string; content: string }>) {
  return [
    "Project-specific instructions and guidelines:",
    ...contextFiles.map(
      ({ path, content }) =>
        `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    ),
  ].join("\n\n");
}

const standardShellGuidance = {
  bashAndPowerShell:
    "Use bash or PowerShell for file operations like listing, searching, and finding files",
  powershell: "Use PowerShell for file operations like listing, searching, and finding files",
  bash: "Use bash for file operations like ls, rg, find",
};

/** Compose the deduplicated rule lines Pi's rules section lists. */
export function buildRuleLines(
  selectedTools: readonly string[],
  toolGuidelines: Readonly<Record<string, readonly string[]>>,
  promptGuidelines: readonly string[],
  shellGuidance = standardShellGuidance,
): string[] {
  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (rule: string) => {
    const normalized = rule.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    rules.push(normalized);
  };
  const hasBash = selectedTools.includes("bash");
  const hasPowerShell = selectedTools.includes("powershell");
  const hasGrep = selectedTools.includes("grep");
  const hasFind = selectedTools.includes("find");
  const hasLs = selectedTools.includes("ls");
  if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
    if (hasBash && hasPowerShell) {
      addRule(shellGuidance.bashAndPowerShell);
    } else if (hasPowerShell) {
      addRule(shellGuidance.powershell);
    } else {
      addRule(shellGuidance.bash);
    }
  }
  for (const name of selectedTools) {
    for (const rule of toolGuidelines[name] ?? []) addRule(rule);
  }
  for (const rule of promptGuidelines) addRule(rule);
  addRule("Be concise in your responses");
  addRule("Show file paths clearly when working with files");
  return rules;
}

function buildRules(
  selectedTools: readonly string[],
  toolGuidelines: Readonly<Record<string, readonly string[]>>,
  promptGuidelines: readonly string[],
) {
  return buildRuleLines(selectedTools, toolGuidelines, promptGuidelines)
    .map((rule) => `- ${rule}`)
    .join("\n");
}

/** Build the ordered, independently replaceable sections of the structured system prompt. */
export function buildSystemPromptSections(input: BuildSystemPromptOptions): Record<string, string> {
  const options = normalizeBuildSystemPromptOptions(input);
  const {
    customPrompt,
    selectedTools,
    toolSnippets,
    toolGuidelines,
    promptGuidelines,
    appendSystemPrompt,
    sections: customSections,
    cwd,
    contextFiles,
    skills,
  } = options;
  for (const name of Object.keys(customSections)) {
    if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || name === "preamble") {
      throw new Error(`Invalid system prompt section name: ${name}`);
    }
  }
  const promptSections: Record<string, string> = {};
  if (customPrompt) {
    promptSections.preamble = customPrompt;
  } else {
    promptSections.preamble =
      "You are an expert coding assistant operating inside pi, a coding agent harness. You help users by reading files, executing commands, editing code, and writing new files.";
    const visibleTools = selectedTools.filter((name) => !!toolSnippets[name]);
    const tools =
      visibleTools.length > 0
        ? visibleTools.map((name) => `- ${name}: ${toolSnippets[name]}`).join("\n")
        : "(none)";
    promptSections.tools = `${tools}\n\nIn addition to the tools above, you may have access to other custom tools depending on the project.`;
    promptSections.rules = buildRules(selectedTools, toolGuidelines, promptGuidelines);
    promptSections.docs = `Pi documentation (read only when the user asks about pi itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: ${getReadmePath()}
- Additional docs: ${getDocsPath()}
- Examples: ${getExamplesPath()} (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), pi packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)
- When working on pi topics, read the docs and examples, and follow .md cross-references before implementing
- Always read pi .md files completely and follow links to related docs (e.g., tui.md for TUI API details)`;
  }
  if (appendSystemPrompt) promptSections.addendum = appendSystemPrompt;
  if (contextFiles.length > 0) promptSections.project_context = buildProjectContext(contextFiles);
  const skillFileReadTool = ["read", "bash"].find((tool) => selectedTools.includes(tool));
  if (skillFileReadTool && skills.length > 0) {
    const skillsPrompt = formatSkillsForPrompt(skills, skillFileReadTool).trim();
    if (skillsPrompt) promptSections.skills = skillsPrompt;
  }
  promptSections.cwd = cwd.replace(/\\/g, "/");
  for (const [name, content] of Object.entries(customSections)) {
    if (content) promptSections[name] = content;
  }
  const sections: Record<string, string> = { preamble: promptSections.preamble };
  for (const [name, content] of Object.entries(promptSections)) {
    if (name !== "preamble") sections[name] = `<${name}>\n${content}\n</${name}>`;
  }
  return sections;
}

/**
 * Build the system prompt text, byte-identical to what the transcript's
 * system message replays: the leading content followed by the section texts,
 * joined with blank lines. A forced prompt is opaque and returned verbatim.
 */
export function buildSystemPrompt(input: BuildSystemPromptOptions): string {
  if (input.forceSystemPrompt !== undefined) return input.forceSystemPrompt;
  const parts = Object.values(buildSystemPromptSections(input)).filter((text) => text.length > 0);
  return parts.join("\n\n");
}

/** Build the skills section body (port of Pi's formatSkillsForPrompt). */
export function formatSkillsForPrompt(skills: readonly Skill[], fileReadTool = "read"): string {
  const visibleSkills = skills.filter((s) => !s.disableModelInvocation);
  if (visibleSkills.length === 0) {
    return "";
  }
  const lines = [
    "\n\nThe following skills provide specialized instructions for specific tasks.",
    fileReadTool === "read"
      ? "Use the read tool to load a skill's file when the task matches its description."
      : "Use bash to load a skill's file when the task matches its description.",
    "When a skill file references a relative path, resolve it against the skill directory (parent of SKILL.md / dirname of the path) and use that absolute path in tool commands.",
    "",
    "<available_skills>",
  ];
  for (const skill of visibleSkills) {
    lines.push("  <skill>");
    lines.push(`    <name>${escapeXml(skill.name)}</name>`);
    lines.push(`    <description>${escapeXml(skill.description)}</description>`);
    lines.push(`    <location>${escapeXml(skill.filePath)}</location>`);
    lines.push("  </skill>");
  }
  lines.push("</available_skills>");
  return lines.join("\n");
}

function escapeXml(str: string) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
