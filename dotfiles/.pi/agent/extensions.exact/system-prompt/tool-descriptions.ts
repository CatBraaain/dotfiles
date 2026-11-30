import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { declarationsEqual, toToolDeclaration, type Tool } from "@earendil-works/pi-ai";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ExtensionAPI,
  type ToolDefinition,
  type ToolInfo,
} from "@earendil-works/pi-coding-agent";

const DESCRIPTION_PLAN_EVENT = "system-prompt:tool-description-plan";
const extensionRoot = fileURLToPath(new URL("../", import.meta.url));
const guardedToolPath = join(extensionRoot, "tools", "index.ts");
const nativeToolNames = new Set([
  "read",
  "bash",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
  "powershell",
]);
const nativeConstraints = new Map(
  [
    createBashToolDefinition,
    createEditToolDefinition,
    createReadToolDefinition,
    createWriteToolDefinition,
  ].map((definition) => {
    const { name, constrainedSampling } = definition(extensionRoot);
    return [name, constrainedSampling] as const;
  }),
);
const staticToolPaths = new Set(
  ["agents", "guardrails", "recontext", "session-search", "tickets", "web-search"].map(
    (extension) => join(extensionRoot, extension, "index.ts"),
  ),
);

interface DescriptionPlan {
  current: Tool[];
  overrides: ReadonlyMap<string, string>;
  accepted: boolean;
}

export function comparableTools(pi: ExtensionAPI, selectedTools: string[]): ToolInfo[] | undefined {
  const activeNames = pi.getActiveTools();
  if (
    activeNames.length !== selectedTools.length ||
    activeNames.some((name, index) => name !== selectedTools[index])
  )
    return;
  if (activeNames.length === 0) return [];
  const catalog = new Map(pi.getAllTools().map((tool) => [tool.name, tool]));
  const tools: ToolInfo[] = [];
  for (const name of activeNames) {
    const tool = catalog.get(name);
    if (!tool || !isManagedDeclaration(tool)) return;
    tools.push(tool);
  }
  return tools;
}

export function applyRecordedDescriptions(
  pi: ExtensionAPI,
  current: ToolInfo[],
  recorded: Tool[],
): boolean {
  if (current.length !== recorded.length) return false;
  const previousByName = new Map(recorded.map((tool) => [tool.name, tool]));
  const overrides = new Map<string, string>();
  for (const tool of current) {
    const previous = previousByName.get(tool.name);
    if (!previous) return false;
    const expected = asDeclaration(tool);
    if (!declarationsEqual(previous, { ...expected, description: previous.description }))
      return false;
    if (previous.description !== tool.description) overrides.set(tool.name, previous.description);
  }
  if (overrides.size === 0) return true;
  if (!current.some(hasGuardedDescriptionHook)) return false;
  const plan: DescriptionPlan = { current: current.map(asDeclaration), overrides, accepted: false };
  pi.events.emit(DESCRIPTION_PLAN_EVENT, plan);
  return plan.accepted;
}

export function clearRecordedDescriptions(pi: ExtensionAPI): void {
  pi.events.emit(DESCRIPTION_PLAN_EVENT, undefined);
}

export function createGuardedDescriptionHook(
  pi: ExtensionAPI,
): NonNullable<ToolDefinition["prepareLoadout"]> {
  let plan: DescriptionPlan | undefined;
  pi.events.on(DESCRIPTION_PLAN_EVENT, (request) => {
    plan = isDescriptionPlan(request) ? request : undefined;
    if (plan) plan.accepted = true;
  });
  return ({ declared }) => {
    if (!plan || declared.length !== plan.current.length) return;
    const currentByName = new Map(plan.current.map((tool) => [tool.name, tool]));
    for (const tool of declared) {
      const current = currentByName.get(tool.name);
      if (!current || !declarationsEqual(tool, current)) return;
    }
    return { descriptions: Object.fromEntries(plan.overrides) };
  };
}

function isDescriptionPlan(request: unknown): request is DescriptionPlan {
  return (
    typeof request === "object" &&
    request !== null &&
    "current" in request &&
    Array.isArray(request.current) &&
    "overrides" in request &&
    request.overrides instanceof Map &&
    "accepted" in request &&
    typeof request.accepted === "boolean"
  );
}

function isManagedDeclaration(tool: ToolInfo): boolean {
  const { path, source } = tool.sourceInfo;
  return (
    hasGuardedDescriptionHook(tool) ||
    (path === guardedToolPath && tool.name === "ask_permission") ||
    staticToolPaths.has(path) ||
    (source === "builtin" && path === `builtin:${tool.name}` && nativeToolNames.has(tool.name))
  );
}

function hasGuardedDescriptionHook(tool: ToolInfo): boolean {
  return tool.sourceInfo.path === guardedToolPath && nativeToolNames.has(tool.name);
}

function asDeclaration(tool: ToolInfo): Tool {
  const { path } = tool.sourceInfo;
  const constrainedSampling =
    path === guardedToolPath || path === `builtin:${tool.name}`
      ? nativeConstraints.get(tool.name)
      : undefined;
  return toToolDeclaration({ ...tool, constrainedSampling });
}
