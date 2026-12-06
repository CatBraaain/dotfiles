import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  cpSync,
  openSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { parseScenario, readRegular, selectScenario, stringList } from "./scenario-schema.ts";

import {
  captureFixture,
  captureTree,
  makeRunDirectory,
  restoreFixture,
  restoreTree,
  runFixtureSetup,
  saveFixtureSetup,
  trialEnvironment,
} from "./fixture.ts";

function skillTree(path: string) {
  assert(lstatSync(join(path, "SKILL.md")).isFile(), `Missing SKILL.md: ${path}`);
  return captureTree(path, [".git", "evals.ignore"]);
}

function targetAt(path: string) {
  if (existsSync(join(path, "SKILL.md"))) return { kind: "skill", entries: skillTree(path) };
  const file = join(path, "AGENTS.md");
  const partsDirectoryName = "AGENTS.md.data";
  const parts = join(path, partsDirectoryName);
  if (!existsSync(parts)) return { kind: "AGENTS.md", bytes: readRegular(file) };
  assert(!existsSync(file), `Ambiguous AGENTS.md and parts: ${path}`);
  assert(lstatSync(parts).isDirectory(), `Invalid parts directory: ${parts}`);
  const names = readdirSync(parts, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
  assert(names.length, `No Markdown parts in ${parts}`);
  const sections = names.map(
    (name) => readRegular(join(parts, name)).toString("utf8").trimEnd() + "\n",
  );
  return { kind: partsDirectoryName, bytes: Buffer.from(sections.join("\n")) };
}

function fingerprint(entries: ReturnType<typeof captureTree>) {
  const hash = createHash("sha256");
  for (const { relative, mode, bytes } of entries) {
    hash.update(JSON.stringify([relative, mode, bytes?.length]) + "\n");
    if (bytes) hash.update(bytes);
  }
  return hash.digest("hex");
}

function agentSettings(agentPath: string) {
  const path = join(agentPath, "settings.json");
  if (!existsSync(path)) return {};
  const settings = Bun.JSONC.parse(readFileSync(path, "utf8"));
  assert(
    settings && typeof settings === "object" && !Array.isArray(settings),
    "Invalid agent settings",
  );
  const enabledModels = "enabledModels" in settings ? settings.enabledModels : undefined;
  return enabledModels === undefined
    ? {}
    : { enabledModels: stringList(enabledModels, "enabledModels") };
}

function resolvePi() {
  const name = process.platform === "win32" ? "pi.exe" : "pi";
  const directories = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute);
  for (const directory of directories) {
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    const path = realpathSync(candidate);
    const stat = statSync(path);
    if (stat.isFile()) {
      return {
        pi: { path, size: stat.size, modified: stat.mtimeMs },
        searchPath: directories.join(delimiter),
      };
    }
  }
  throw new Error(`Could not find ${name} in an absolute directory on PATH`);
}

function select(file: string, name: string) {
  const { root: project, path: scenarioPath, scenario } = selectScenario(file, name);
  const { env, prompt, expect, runtime } = parseScenario(scenario, {
    model:
      process.env.PI_PROVIDER &&
      process.env.PI_MODEL &&
      `${process.env.PI_PROVIDER}/${process.env.PI_MODEL}`,
    thinking: process.env.PI_REASONING_LEVEL,
  });
  assert(runtime.model !== undefined, "Set runtime.model to provider/model");
  assert(runtime.thinking !== undefined, "Set a valid runtime.thinking level");
  const run = { ...runtime, model: runtime.model, thinking: runtime.thinking };
  const targetPath = dirname(dirname(scenarioPath));
  const target = targetAt(targetPath);
  const skills = run.skills.map((name) => {
    const roots = [join(project, ".agents", "skills"), join(homedir(), ".agents", "skills")];
    const source = roots
      .map((root) => join(root, name))
      .find((path) => existsSync(join(path, "SKILL.md")));
    assert(source, `Unknown additional skill: ${name}`);
    return realpathSync(source);
  });
  assert(
    new Set([targetPath, ...skills]).size === skills.length + 1 &&
      (!target.entries || !run.skills.includes(basename(targetPath))),
    "Duplicate explicit skill or target",
  );
  const companions = skills.map((source, index) => ({
    path: join("companions", String(index), basename(source)),
    entries: skillTree(source),
  }));
  const fixture = captureFixture(env);
  const agentPath = resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
  const settings = run.agentDir === "isolated" ? agentSettings(agentPath) : null;
  const links =
    run.agentDir === "isolated"
      ? ["auth.json", "models.json", "models-store.json"].filter((name) =>
          existsSync(join(agentPath, name)),
        )
      : [];
  const targetHash = target.entries
    ? fingerprint(target.entries)
    : createHash("sha256").update(target.bytes).digest("hex");
  const { pi, searchPath } = resolvePi();
  const plan = {
    scenarioPath,
    name,
    pi,
    targetPath,
    targetKind: target.kind,
    targetHash,
    fixturePath: fixture.path,
    fixtureHash: fingerprint(fixture.entries),
    setup: fixture.setup !== undefined,
    prompt,
    expect,
    ...run,
    skills,
    skillHashes: companions.map(({ entries }) => fingerprint(entries)),
    agentPath,
    settings,
    links,
    totalRuns: run.runs * (run.baseline ? 2 : 1),
  };
  return { plan, target, companions, fixture, searchPath };
}

function execute(
  { plan, target, companions, fixture, searchPath }: ReturnType<typeof select>,
  digest: string,
) {
  const root = makeRunDirectory("iteration-");
  writeFileSync(join(root, "plan.json"), JSON.stringify({ digest, ...plan }, null, 2));
  writeFileSync(join(root, "prompt.txt"), plan.prompt);
  const setup = saveFixtureSetup(fixture, root);
  console.log(root);
  const trials: { run: string; args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const targetSkill = join("target", basename(plan.targetPath));
  for (const variant of plan.baseline ? ["target", "baseline"] : ["target"]) {
    const withTarget = variant === "target";
    for (let i = 1; i <= plan.runs; i++) {
      const run = join(root, variant, `run-${i}`);
      const cwd = join(run, "cwd");
      mkdirSync(cwd, { recursive: true });
      for (const name of ["home", "sessions"]) mkdirSync(join(run, name));
      restoreFixture(fixture, cwd);
      const env = trialEnvironment(run);
      runFixtureSetup(setup, cwd, env);
      if (withTarget && target.bytes) writeFileSync(join(cwd, "AGENTS.md"), target.bytes);
      if (withTarget && target.entries) restoreTree(target.entries, join(run, targetSkill));
      for (const { path, entries } of companions) restoreTree(entries, join(run, path));
      if (plan.settings) {
        const agent = join(run, "agent");
        mkdirSync(agent);
        writeFileSync(join(agent, "settings.json"), JSON.stringify(plan.settings));
        for (const file of plan.links)
          symlinkSync(join(plan.agentPath, file), join(agent, file), "file");
      }
      cpSync(cwd, join(run, "before"), { recursive: true, verbatimSymlinks: true });
      const args = [
        "--print",
        "--no-mcp",
        "--offline",
        "--session-dir",
        join(run, "sessions"),
        "--model",
        plan.model,
        "--thinking",
        plan.thinking,
        "--agent-dir",
        plan.agentDir === "isolated" ? join(run, "agent") : plan.agentPath,
      ];
      if (!plan.discoverSkills) args.push("-ns");
      if (!plan.extensions) args.push("-ne");
      for (const { path } of companions) args.push("--skill", join(run, path));
      if (withTarget && target.entries) args.push("--skill", join(run, targetSkill));
      trials.push({ run, args, env });
    }
  }
  for (const { run, args, env } of trials) {
    const streams: ("pipe" | number)[] = ["pipe"];
    try {
      streams.push(openSync(join(run, "final.txt"), "w"));
      streams.push(openSync(join(run, "stderr.log"), "w"));
      const childEnv = Object.fromEntries(
        Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"),
      );
      const child = spawnSync(plan.pi.path, args, {
        cwd: join(run, "cwd"),
        env: { ...childEnv, PATH: searchPath },
        input: plan.prompt,
        stdio: streams,
      });
      if (child.error) throw child.error;
      writeFileSync(join(run, "exit-code"), String(child.status ?? child.signal) + "\n");
      assert(child.status === 0, `Pi trial failed; see ${join(run, "stderr.log")}`);
    } finally {
      for (const fd of streams) if (typeof fd === "number") closeSync(fd);
    }
  }
}

const usage = `Usage: bun --no-env-file evaluate.ts <FILE> <NAME>
       bun evaluate.ts --help`;

const help = `${usage}

Show a scenario's evaluation plan, or run it after approval.

Arguments:
  <FILE>  YAML file in evals.ignore/ in the current worktree.
  <NAME>  Exact name of the scenario in that file.

Options:
  -h, --help  Show this help and exit.

Environment:
  EVAL_APPROVED_PLAN  Omit to print the plan. Set to the approved digest to run.

Run from the worktree root. Set evaluation conditions in the YAML runtime field.
Approved runs launch pi directly (pi.exe on Windows).`;

function main(args: string[]) {
  const [file, name, ...rest] = args;
  if ((file === "-h" || file === "--help") && args.length === 1) {
    console.log(help);
    return;
  }
  assert(file && name && !rest.length, usage);
  const selected = select(file, name);
  const digest = createHash("sha256").update(JSON.stringify(selected.plan)).digest("hex");
  const approved = process.env.EVAL_APPROVED_PLAN;
  if (approved === undefined) console.log(JSON.stringify({ digest, ...selected.plan }, null, 2));
  else {
    assert(
      process.execArgv.includes("--no-env-file") &&
        !process.execArgv.some((arg) => arg === "--env-file" || arg.startsWith("--env-file=")),
      "Run with bun --no-env-file and without --env-file when using EVAL_APPROVED_PLAN",
    );
    assert(
      approved === digest,
      "Plan changed or digest invalid. Request approval for a new preview.",
    );
    execute(selected, digest);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
