import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemMessage, type SystemMessage } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionContext,
  NormalizedBuildSystemPromptOptions,
} from "@earendil-works/pi-coding-agent";
import { getDocsPath, getExamplesPath, getReadmePath } from "@earendil-works/pi-coding-agent";
import { getRunRestartMarker } from "../run/restart.ts";
import { buildRuleLines } from "./builder.ts";
import {
  applyRecordedDescriptions,
  clearRecordedDescriptions,
  comparableTools,
} from "./tool-descriptions.ts";
import {
  findReusableSystem,
  getSessionVersions,
  getSkillPaths,
  isFinalFallbackPrompt,
  recoverPromptOptions,
  rememberSuccessfulVersion,
  retainPromptOptions,
  type SessionVersions,
} from "./version.ts";
import {
  buildRuntimeVariables,
  parseSystemPromptTemplate,
  renderListSection,
  renderTemplate,
  type SystemPromptTemplate,
} from "./template.ts";

/** Canonical template file location in the deployed home. */
const DEFAULT_TEMPLATE_PATH = () => join(homedir(), ".agents", "SYSTEM_PROMPT.yaml");

/** Injection points for tests; production callers omit them. */
export interface SystemPromptExtensionOptions {
  /** Canonical template file lookup. Defaults to the deployed ~/.agents/SYSTEM_PROMPT.yaml. */
  templatePath?: () => string;
}

export default function systemPromptExtension(
  pi: ExtensionAPI,
  { templatePath = DEFAULT_TEMPLATE_PATH }: SystemPromptExtensionOptions = {},
): void {
  let customTemplate: SystemPromptTemplate | undefined;
  let run:
    | {
        options: NormalizedBuildSystemPromptOptions;
        skillPaths: string[];
        refresh?: SessionVersions;
        sent?: SystemMessage;
      }
    | undefined;

  pi.on("session_start", (_event, ctx) => {
    customTemplate = loadSystemPromptTemplate(ctx, templatePath());
  });
  pi.registerCommand("refresh-system-prompt", {
    description: "Use the latest system prompt and tool declarations in the next normal run",
    async handler(_args, ctx) {
      getSessionVersions(ctx.sessionManager).refreshNextRun = true;
    },
  });
  pi.on("before_agent_start", (event, ctx) => {
    clearRecordedDescriptions(pi);
    const options = event.systemPromptOptions;
    if (customTemplate !== undefined) applyTemplate(customTemplate, options, ctx);

    const skillPaths = getSkillPaths(options);
    run = { options, skillPaths };
    const versions = getSessionVersions(ctx.sessionManager);
    if (options.forceSystemPrompt !== undefined) return;
    if (versions.refreshNextRun) {
      run.refresh = versions;
      return;
    }
    if (options.hiddenTools.length > 0) return;
    if (event.messageType === "custom" && event.message.customType === "agent-message") return;
    const restart = event.messageType === "custom" && getRunRestartMarker(event.message);
    if (restart ? restart.latestPrompt : isFinalFallbackPrompt(pi.events, ctx)) return;

    const recorded = findReusableSystem(ctx, skillPaths);
    if (!recorded) return;
    const recovered = recoverPromptOptions(recorded);
    if (!recovered) return;
    const current = comparableTools(pi, options.selectedTools);
    if (current && applyRecordedDescriptions(pi, current, recorded.toolsAdded ?? [])) {
      retainPromptOptions(options, recovered, () => clearRecordedDescriptions(pi));
    }
  });
  pi.on("context_with_system", (event) => {
    const head = getCurrentSystemMessage(event.messages);
    if (run && run.options.forceSystemPrompt === undefined) run.sent = head;
    if (!head) return;
    return { messages: [head, ...event.messages.filter((message) => message.role !== "system")] };
  });
  pi.on("before_provider_request", (_event, ctx) => {
    if (!run?.sent || !run.refresh || ctx.signal?.aborted) return;
    run.refresh.refreshNextRun = false;
    run.refresh = undefined;
  });
  pi.on("turn_end", (event, ctx) => {
    if (
      run?.sent &&
      run.options.hiddenTools.length === 0 &&
      comparableTools(pi, run.options.selectedTools)
    ) {
      rememberSuccessfulVersion(ctx.sessionManager, event.messageEntryId, run.sent, run.skillPaths);
    }
    if (run) run.sent = undefined;
  });
  pi.on("agent_settled", () => {
    run = undefined;
    clearRecordedDescriptions(pi);
  });
}

function applyTemplate(
  template: SystemPromptTemplate,
  options: NormalizedBuildSystemPromptOptions,
  ctx: ExtensionContext,
): void {
  try {
    const { preamble, sections } = renderPromptOptions(template, options, ctx.model);
    options.customPrompt = preamble;
    options.sections = sections;
  } catch (error) {
    warn(
      ctx,
      `Cannot apply system prompt template: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

interface ListSectionData {
  items: readonly Record<string, string>[];
  /** Skills fields are XML-escaped like Pi's; other sections interpolate raw. */
  escapeItems: boolean;
  /** Pi omits these sections entirely when their list is empty. */
  dropWhenEmpty: boolean;
}

/** Build the runtime items a template list section renders. */
function buildListSectionData(
  name: string,
  options: NormalizedBuildSystemPromptOptions,
  fileReadTool: "read" | "bash" | undefined,
): ListSectionData | undefined {
  switch (name) {
    case "skills":
      // Like Pi's build, skills vanish when no selected tool can read files.
      if (fileReadTool === undefined) return undefined;
      return {
        items: options.skills
          .filter((skill) => !skill.disableModelInvocation)
          .map((skill) => ({
            name: skill.name,
            description: skill.description,
            filePath: skill.filePath,
          })),
        escapeItems: true,
        dropWhenEmpty: true,
      };
    case "tools":
      return {
        items: options.selectedTools
          .filter((tool) => !!options.toolSnippets[tool])
          .map((tool) => ({ name: tool, description: options.toolSnippets[tool] ?? "" })),
        escapeItems: false,
        dropWhenEmpty: false,
      };
    case "rules":
      return {
        items: buildRuleLines(
          options.selectedTools,
          options.toolGuidelines,
          options.promptGuidelines,
          {
            bashAndPowerShell:
              "ファイル操作（一覧表示、内容検索、ファイルの探索など）には bash または PowerShell を使う。",
            powershell:
              "ファイル操作（一覧表示、内容検索、ファイルの探索など）には PowerShell を使う。",
            bash: "ファイル操作には bash を使う。例: ls、rg、find。",
          },
        ).map((rule) => ({ rule })),
        escapeItems: false,
        dropWhenEmpty: false,
      };
    case "project_context":
      return {
        items: options.contextFiles.map(({ path, content }) => ({ path, content })),
        escapeItems: false,
        dropWhenEmpty: true,
      };
    default:
      return undefined;
  }
}

function renderPromptOptions(
  template: SystemPromptTemplate,
  options: NormalizedBuildSystemPromptOptions,
  model: ExtensionContext["model"],
): { preamble: string; sections: Record<string, string> } {
  const fileReadTool = options.selectedTools.includes("read")
    ? "read"
    : options.selectedTools.includes("bash")
      ? "bash"
      : undefined;
  const variables = {
    ...template.variables,
    ...buildRuntimeVariables({
      codingAgent: "pi",
      fileReadTool,
      model: model?.id,
      provider: model?.provider,
      cwd: options.cwd.replaceAll("\\", "/"),
      readmePath: getReadmePath(),
      docsPath: getDocsPath(),
      examplesPath: getExamplesPath(),
    }),
  };
  const sections = { ...options.sections };
  let preamble = " ";
  for (const [name, definition] of Object.entries(template.sections)) {
    if (name === "agent_instructions") continue;
    if (typeof definition === "string") {
      const body = renderTemplate(definition, variables) || " ";
      if (name === "preamble") preamble = body;
      else sections[name] = body;
      continue;
    }
    const data = buildListSectionData(name, options, fileReadTool);
    if (data === undefined || (data.dropWhenEmpty && data.items.length === 0)) {
      delete sections[name];
      continue;
    }
    sections[name] =
      renderListSection(definition, data.items, variables, { escapeItems: data.escapeItems }) ||
      " ";
  }
  return { preamble, sections };
}

/**
 * Load the canonical template file. A missing file means the feature is off;
 * any parse or schema error ignores the whole file with a warning, keeping
 * the session on Pi's standard build.
 */
function loadSystemPromptTemplate(
  ctx: ExtensionContext,
  path: string,
): SystemPromptTemplate | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    return parseSystemPromptTemplate(raw);
  } catch (error) {
    warn(ctx, `Ignoring ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}

function warn(ctx: ExtensionContext, message: string): void {
  if (ctx.hasUI) ctx.ui.notify(message, "warning");
  else console.error(`[system-prompt] ${message}`);
}
