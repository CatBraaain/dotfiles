import {
  formatSkillsForPrompt,
  getDocsPath,
  getExamplesPath,
  getReadmePath,
  type BuildSystemPromptOptions,
  type NormalizedBuildSystemPromptOptions,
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
    model: input.model ? { ...input.model } : undefined,
    cwd: input.cwd,
    contextFiles: (input.contextFiles ?? []).map((file) => ({ ...file })),
    skills: (input.skills ?? []).map((skill) => ({ ...skill })),
  };
}

function renderModel(model: NonNullable<BuildSystemPromptOptions["model"]>): string {
  const { id, name, provider } = model;
  const details = name === id ? `provider: ${provider}` : `id: ${id}, provider: ${provider}`;
  return `You are powered by the model ${name} (${details}).`;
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
    hiddenTools,
    toolSnippets,
    toolGuidelines,
    promptGuidelines,
    appendSystemPrompt,
    sections: customSections,
    model,
    cwd,
    contextFiles,
    skills,
  } = options;
  for (const name of Object.keys(customSections)) {
    if (!SYSTEM_PROMPT_SECTION_NAME.test(name) || name === "preamble") {
      throw new Error(`Invalid system prompt section name: ${name}`);
    }
  }
  const declaredTools = selectedTools.filter((name) => !hiddenTools.includes(name));
  const promptSections: Record<string, string> = {};
  if (customPrompt) {
    promptSections.preamble = customPrompt;
  } else {
    promptSections.preamble =
      "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.";
    const visibleTools = declaredTools.filter((name) => !!toolSnippets[name]);
    const tools =
      visibleTools.length > 0
        ? visibleTools.map((name) => `- ${name}: ${toolSnippets[name]}`).join("\n")
        : "(none)";
    promptSections.tools = `${tools}\n\nAdditional tools may be available.`;
    promptSections.rules = buildRules(declaredTools, toolGuidelines, promptGuidelines);
    promptSections.docs = `Pi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):
- Main documentation: ${getReadmePath()}
- Additional docs: ${getDocsPath()}
- Examples: ${getExamplesPath()} (extensions, custom tools, SDK)
- When reading pi docs or examples, resolve docs/... under Additional docs and examples/... under Examples, not the current working directory
- When asked about: extensions (docs/extensions.md, examples/extensions/), themes (docs/themes.md), skills (docs/skills.md), prompt templates (docs/prompt-templates.md), TUI components (docs/tui.md), keybindings (docs/keybindings.md), SDK integrations (docs/sdk.md), custom providers (docs/custom-provider.md), adding models (docs/models.md), packages (docs/packages.md), environment variables (docs/environment-variables.md), MCP servers (docs/mcp.md), codemode scripts and non-LLM models such as classifiers and image models (docs/codemode.md)
- Before implementing harness changes, read the relevant docs and examples in full, following related cross-references.`;
  }
  if (appendSystemPrompt) promptSections.addendum = appendSystemPrompt;
  if (contextFiles.length > 0) promptSections.project_context = buildProjectContext(contextFiles);
  const skillReaders = ["read", "bash"] as const;
  const skillFileReadTool =
    skillReaders.find((tool) => declaredTools.includes(tool)) ??
    (skillReaders.some((tool) => selectedTools.includes(tool)) ? "indirect" : undefined);
  if (skillFileReadTool && skills.length > 0) {
    const skillsPrompt = formatSkillsForPrompt(skills, skillFileReadTool).trim();
    if (skillsPrompt) promptSections.skills = skillsPrompt;
  }
  if (model) promptSections.model = renderModel(model);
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
