import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  openSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { parseScenario, readRegular, selectScenario, stringList } from "./scenario-schema.ts";
import {
  absoluteSearchPath,
  prepareWriteBoundary,
  resolveExecutable,
  runGuardedTrial,
  selectWriteBoundary,
  stageWriteBoundary,
  trialReadMounts,
} from "./protection.ts";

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
  return captureTree(path, [".git", ".harness-evals"]);
}

function targetAt(path: string) {
  const partsDirectoryName = "AGENTS.md.data";
  if (basename(path) !== partsDirectoryName) {
    if (existsSync(join(path, "SKILL.md"))) return { kind: "skill", entries: skillTree(path) };
    assert(
      !existsSync(join(path, partsDirectoryName)),
      `Place split AGENTS.md scenarios in ${partsDirectoryName}/.harness-evals/: ${path}`,
    );
    return { kind: "AGENTS.md", bytes: readRegular(join(path, "AGENTS.md")) };
  }
  const parent = dirname(path);
  assert(!existsSync(join(parent, "AGENTS.md")), `Ambiguous AGENTS.md and parts: ${parent}`);
  assert(lstatSync(path).isDirectory(), `Invalid parts directory: ${path}`);
  const names = readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
  assert(names.length, `No Markdown parts in ${path}`);
  const sections = names.map(
    (name) => readRegular(join(path, name)).toString("utf8").trimEnd() + "\n",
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

function select(file: string, name: string) {
  const { root: project, path: scenarioPath, scenario } = selectScenario(file, name);
  const { env, prompt, turns, expect, runtime } = parseScenario(scenario, {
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
  const searchPath = absoluteSearchPath();
  const pi = resolveExecutable(process.platform === "win32" ? "pi.exe" : "pi", searchPath);
  const writeBoundary = selectWriteBoundary(run, searchPath);
  if (writeBoundary) {
    assert(!run.discoverSkills, "Protected trials require skill_discovery: false");
  }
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
    turns,
    expect,
    ...run,
    writeBoundary: writeBoundary?.plan ?? null,
    skills,
    skillHashes: companions.map(({ entries }) => fingerprint(entries)),
    agentPath,
    settings,
    links,
    totalRuns: run.runs * (run.baseline ? 2 : 1),
  };
  return { plan, target, companions, fixture, searchPath, writeBoundary };
}

function archivePath(source: string, destination: string) {
  if (!existsSync(source)) return;
  mkdirSync(dirname(destination), { recursive: true });
  try {
    renameSync(source, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    cpSync(source, destination, { recursive: true, verbatimSymlinks: true });
    rmSync(source, { recursive: true });
  }
}

function archiveTrial(run: string, result: string) {
  if (!existsSync(run)) return;
  for (const name of readdirSync(run)) archivePath(join(run, name), join(result, name));
}

async function execute(
  { plan, target, companions, fixture, searchPath, writeBoundary }: ReturnType<typeof select>,
  digest: string,
) {
  const root = realpathSync(makeRunDirectory("iteration-"));
  const temp = realpathSync(tmpdir());
  const staging = mkdtempSync(join(temp, "w-"));
  const batch = mkdtempSync(join(temp, "w-"));
  console.log(root);
  const variants = [{ name: "target", slot: "a" }];
  if (plan.baseline) variants.push({ name: "baseline", slot: "b" });
  const variantDirectories = variants.map(({ slot }) => join(batch, slot));
  const trialResults = new Map<string, string>();
  const trials: {
    run: string;
    result: string;
    args: string[];
    env: NodeJS.ProcessEnv;
    readyPath?: string;
    visible: string[];
  }[] = [];
  let depsRoot: string | undefined;
  let boundaryStage: ReturnType<typeof stageWriteBoundary> | undefined;
  try {
    if (writeBoundary) {
      depsRoot = mkdtempSync(join(temp, "w-"));
      boundaryStage = stageWriteBoundary(staging, writeBoundary, depsRoot);
    }
    const setup = saveFixtureSetup(fixture, staging);
    const targetSkill = join("target", basename(plan.targetPath));
    for (const { name, slot } of variants) {
      const withTarget = name === "target";
      for (let i = 1; i <= plan.runs; i++) {
        const result = join(root, name, `run-${i}`);
        const run = join(batch, slot, `run-${i}`);
        trialResults.set(run, result);
        const cwd = join(run, "cwd");
        const ticketHome = join(run, plan.writeBoundary?.ticketHome ?? "home");
        mkdirSync(cwd, { recursive: true });
        mkdirSync(join(run, "sessions"));
        restoreFixture(fixture, cwd);
        mkdirSync(ticketHome);
        const env = trialEnvironment(run, ticketHome);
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
        const fixtureFiles = fixture.entries
          .filter((entry) => entry.bytes && entry !== fixture.setup)
          .map((entry) => join(cwd, entry.relative))
          .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
        mkdirSync(result, { recursive: true });
        cpSync(cwd, join(result, "before"), { recursive: true, verbatimSymlinks: true });
        const args = [
          "--print",
          ...(plan.writeBoundary?.stealthweb ? [] : ["--no-mcp"]),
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
        const skillPaths = companions.map(({ path }) => join(run, path));
        if (withTarget && target.entries) skillPaths.push(join(run, targetSkill));
        for (const path of skillPaths) args.push("--skill", path);
        const gitConfig = env.GIT_CONFIG_GLOBAL;
        const inputs = lstatSync(gitConfig, { throwIfNoEntry: false })?.isFile()
          ? [...skillPaths, gitConfig]
          : skillPaths;
        const readyPath =
          plan.writeBoundary && boundaryStage
            ? prepareWriteBoundary(join(run, "agent"), plan.writeBoundary, boundaryStage, inputs)
            : undefined;
        const visible = [
          ...(withTarget && target.bytes ? [join(cwd, "AGENTS.md")] : []),
          ...skillPaths.map((path) => join(path, "SKILL.md")),
          ...fixtureFiles,
        ];
        trials.push({ run, result, args, env, readyPath, visible });
      }
    }
    for (const { run, result, args, env, readyPath, visible } of trials) {
      const messages = plan.turns === undefined ? [] : ["--", ...plan.turns];
      const logs: number[] = [];
      const stderrPath = join(result, "stderr.log");
      try {
        const stdout = openSync(join(result, "final.txt"), "w");
        logs.push(stdout);
        const stderr = openSync(stderrPath, "w");
        logs.push(stderr);
        const childEnv = Object.fromEntries(
          Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH"),
        );
        const options = { cwd: join(run, "cwd"), env: { ...childEnv, PATH: searchPath } };
        let exit: { status: number | null; signal: string | null };
        let failure: unknown;
        if (plan.writeBoundary) {
          assert(
            boundaryStage && readyPath,
            "Missing staged evaluation entrypoint or readiness path",
          );
          const { launchPrefix, piArgs, mode } = plan.writeBoundary;
          const skillName = basename(plan.targetPath);
          const readProbes = {
            hidden: [
              plan.scenarioPath,
              join(plan.targetPath, "SKILL.md"),
              join(homedir(), ".agents", "skills", skillName, "SKILL.md"),
              join(plan.agentPath, "skills", skillName, "SKILL.md"),
              ...trials
                .filter((trial) => trial.run !== run)
                .map((trial) => join(trial.run, targetSkill, "SKILL.md")),
            ].filter((path) => existsSync(path)),
            visible,
          };
          const child = await runGuardedTrial({
            command: [
              ...launchPrefix,
              "--tmpfs",
              dirname(dirname(root)),
              ...trialReadMounts(run, variantDirectories),
              "--",
              plan.pi.path,
              ...args,
              ...piArgs,
              "-e",
              boundaryStage.entrypoint,
              ...messages,
            ],
            ...options,
            env: {
              ...options.env,
              PATH: [boundaryStage.bin, searchPath].join(delimiter),
              ...(boundaryStage.mcp || plan.writeBoundary.htmlshot ? { TMPDIR: options.cwd } : {}),
              ...(boundaryStage.mcp ? { NODE_DISABLE_COMPILE_CACHE: "1" } : {}),
              ...(plan.writeBoundary.htmlshot
                ? { CHROME_CONFIG_HOME: join(options.cwd, ".chrome") }
                : {}),
              EVAL_GUARD_TICKET: plan.tools.includes("ticket_create")
                ? JSON.stringify({
                    ticket: plan.writeBoundary.executables.ticket?.path,
                    runtimePaths: plan.writeBoundary.runtimePaths,
                    bwrap: plan.writeBoundary.executables.bwrap.path,
                  })
                : undefined,
            },
            readProbes,
            stdout,
            stderr,
            readyPath,
            mode,
            prompt: plan.prompt,
          });
          exit = child;
          failure = child.failure;
        } else {
          const child = spawnSync(plan.pi.path, [...args, ...messages], {
            ...options,
            input: plan.prompt ?? "",
            stdio: ["pipe", stdout, stderr],
          });
          if (child.error) throw child.error;
          exit = child;
        }
        writeFileSync(join(result, "exit-code"), String(exit.status ?? exit.signal) + "\n");
        if (failure)
          throw new Error(`${String(failure)}; see ${join(result, "stderr.log")}`, {
            cause: failure,
          });
        assert(exit.status === 0, `Pi trial failed; see ${join(result, "stderr.log")}`);
      } finally {
        for (const fd of logs) closeSync(fd);
        archiveTrial(run, result);
        trialResults.delete(run);
      }
    }
  } finally {
    try {
      if (depsRoot) rmSync(depsRoot, { recursive: true, force: true });
    } catch (error) {
      console.error(`Could not remove evaluation dependencies from ${depsRoot}: ${error}`);
      process.exitCode = 1;
    }
    try {
      if (boundaryStage) rmSync(join(boundaryStage.root, "node_modules"), { force: true });
      for (const name of readdirSync(staging)) archivePath(join(staging, name), join(root, name));
      rmSync(staging, { recursive: true });
    } catch (error) {
      console.error(`Could not archive evaluation setup from ${staging}: ${error}`);
      process.exitCode = 1;
    }
    try {
      for (const [run, result] of trialResults) archiveTrial(run, result);
      rmSync(batch, { recursive: true });
    } catch (error) {
      console.error(`Could not archive trial files from ${batch}: ${error}`);
      process.exitCode = 1;
    }
    writeFileSync(join(root, "plan.json"), JSON.stringify({ digest, ...plan }, null, 2));
    for (const [index, turn] of (plan.turns ?? []).entries()) {
      writeFileSync(join(root, `turn-${index + 1}.txt`), turn);
    }
    if (plan.prompt !== undefined) writeFileSync(join(root, "prompt.txt"), plan.prompt);
  }
}

const usage = `Usage: bun --no-env-file evaluate.ts <FILE> <NAME>
       bun evaluate.ts --help`;

const help = `${usage}

Show a scenario's evaluation plan, or run it after approval.

Arguments:
  <FILE>  YAML file in .harness-evals/ in the current worktree.
  <NAME>  Exact name of the scenario in that file.

Options:
  -h, --help  Show this help and exit.

Environment:
  EVAL_APPROVED_PLAN  Omit to print the plan. Set to the approved digest to run.

Run from the worktree root. Set evaluation conditions in the YAML runtime field.
Approved runs launch pi (pi.exe on Windows) with the conditions in the plan.`;

async function main(args: string[]) {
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
    await execute(selected, digest);
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
