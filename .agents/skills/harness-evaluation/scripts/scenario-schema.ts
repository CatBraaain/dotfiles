import assert from "node:assert/strict";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, sep } from "node:path";

type RuntimeDefaults = { model?: string; thinking?: string };

export function requiredString(value: unknown, field: string): string {
  assert(typeof value === "string" && value.trim() && !value.includes("\0"), `Invalid ${field}`);
  return value;
}

export function stringList(value: unknown, field: string): string[] {
  assert(Array.isArray(value), `Expected a list: ${field}`);
  return value.map((item) => requiredString(item, field));
}

function fields(object: unknown, names: string[]): asserts object is Record<string, unknown> {
  assert(object && typeof object === "object" && !Array.isArray(object), "Expected a mapping");
  for (const key of Object.keys(object)) assert(names.includes(key), `Unknown field: ${key}`);
}

function runtimeOptions(input: unknown = {}, defaults: RuntimeDefaults) {
  fields(input, [
    "agent_dir",
    "additional_skills",
    "skill_discovery",
    "extensions",
    "tools",
    "baseline",
    "runs",
    "model",
    "thinking",
  ]);
  const {
    agent_dir: agentDir = "isolated",
    additional_skills: skills = [],
    skill_discovery: discoverSkills = false,
    extensions = false,
    tools = [],
    baseline = false,
    runs = 3,
    model = defaults.model,
    thinking = defaults.thinking,
  } = input;
  assert(agentDir === "isolated" || agentDir === "current", "Invalid runtime.agent_dir");
  for (const [key, value] of Object.entries({
    skill_discovery: discoverSkills,
    extensions,
    baseline,
  })) {
    assert(typeof value === "boolean", `Expected a boolean: runtime.${key}`);
  }
  assert(
    typeof runs === "number" &&
      Number.isSafeInteger(runs) &&
      runs > 0 &&
      Number.isSafeInteger(runs * (baseline ? 2 : 1)),
    "Invalid runtime.runs",
  );
  assert(
    model === undefined ||
      (typeof model === "string" && /^[\w.][\w.-]*\/[\w.][\w./:+-]*$/u.test(model)),
    "Set runtime.model to provider/model",
  );
  assert(
    thinking === undefined ||
      (typeof thinking === "string" &&
        ["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking)),
    "Set a valid runtime.thinking level",
  );
  const toolNames = stringList(tools, "runtime.tools");
  const allowedTools = ["mcp__stealthweb__search", "mcp__stealthweb__fetch", "ticket_create"];
  for (const name of toolNames)
    assert(allowedTools.includes(name), `Unknown runtime.tools entry: ${name}`);
  assert(new Set(toolNames).size === toolNames.length, "Duplicate name in runtime.tools");
  assert(
    !toolNames.length || (agentDir === "isolated" && !extensions),
    "runtime.tools requires agent_dir: isolated and extensions: false",
  );
  const skillNames = stringList(skills, "runtime.additional_skills").map((name) =>
    identifier(name, "runtime.additional_skills"),
  );
  assert(
    new Set(skillNames).size === skillNames.length,
    "Duplicate name in runtime.additional_skills",
  );
  return {
    agentDir,
    skills: skillNames,
    tools: toolNames,
    discoverSkills,
    extensions,
    baseline,
    runs,
    model,
    thinking,
  };
}

export function readRegular(path: string) {
  assert(lstatSync(path).isFile(), `Expected a regular file: ${path}`);
  return readFileSync(path);
}

function identifier(value: unknown, field: string) {
  assert(
    typeof value === "string" && /^[a-z0-9][a-z0-9-]*$/u.test(value),
    `Invalid ${field}: expected a name in lowercase kebab-case`,
  );
  return value;
}

export function parseScenario(value: unknown, defaults: RuntimeDefaults = {}) {
  fields(value, ["name", "env", "prompt", "turns", "expect", "runtime"]);
  const name = requiredString(value.name, "name");
  const env = value.env === undefined ? undefined : identifier(value.env, "env");
  const prompt =
    value.prompt === undefined ? undefined : requiredString(value.prompt, "prompt").trim();
  const turns =
    value.turns === undefined
      ? undefined
      : stringList(value.turns, "turns").map((turn) => turn.trim());
  assert((prompt === undefined) !== (turns === undefined), "Use either prompt or turns");
  assert(turns === undefined || turns.length, "Expected at least one item in turns");
  for (const turn of turns ?? []) {
    assert(!turn.startsWith("@"), "Invalid turns: pi reads a leading @ as a file path");
  }
  const expect = stringList(value.expect, "expect");
  assert(expect.length, "Expected at least one item in expect");
  const runtime = runtimeOptions(value.runtime, defaults);
  return { name, env, prompt, turns, expect, runtime };
}

export function scenarioName(value: unknown) {
  return value && typeof value === "object" && "name" in value ? value.name : undefined;
}

export function projectRoot() {
  const root = realpathSync(process.cwd());
  assert(existsSync(join(root, ".git")), "Run from the root of the project worktree");
  return root;
}

export function assertScenarioPath(root: string, path: string) {
  const localPath = relative(root, path);
  assert(
    !isAbsolute(localPath) && localPath !== ".." && !localPath.startsWith(".." + sep),
    "Scenario is outside the current project",
  );
  assert(
    basename(dirname(path)) === ".harness-evals" && [".yaml", ".yml"].includes(extname(path)),
    "Expected .harness-evals/<file>.yaml",
  );
}

export function readScenarioFile(file: string) {
  const root = projectRoot();
  const path = realpathSync(file);
  assertScenarioPath(root, path);
  const scenarios = Bun.YAML.parse(readRegular(path).toString("utf8"));
  assert(Array.isArray(scenarios) && scenarios.length, "Expected a non-empty scenario list");
  return { root, path, scenarios: scenarios as unknown[] };
}

export function selectScenario(file: string, name: string) {
  const { root, path, scenarios } = readScenarioFile(file);
  const matches = scenarios.filter((item) => scenarioName(item) === name);
  assert(matches.length === 1, `Expected exactly one scenario named ${JSON.stringify(name)}`);
  return { root, path, scenario: matches[0] };
}
