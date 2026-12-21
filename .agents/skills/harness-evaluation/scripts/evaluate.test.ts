import { afterAll, afterEach, beforeAll, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, release, tmpdir, version } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { absoluteSearchPath, selectWriteBoundary, stageWriteBoundary } from "./protection.ts";

const agentManifest = join(import.meta.dir, "../../../../dotfiles/.pi/agent/package.json");

const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function put(path: string, content: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const executableName = process.platform === "win32" ? "pi.exe" : "pi";
const isWsl =
  process.platform === "linux" &&
  (process.env.WSL_INTEROP !== undefined ||
    process.env.WSL_DISTRO_NAME !== undefined ||
    /microsoft|wsl/i.test(`${release()} ${version()}`));
let bin: string;

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), "eval-bin-"));
  const executable = join(bin, executableName);
  const stub = `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const launcherArgs = process.env.FAKE_BWRAP_ARGS?.split("\\n") ?? [];
const readyPath = process.env.EVAL_GUARD_READY;
const chunks = [];
let stdinEnded = false;
const input = new Promise(resolve => {
  process.stdin.on("data", chunk => chunks.push(chunk));
  process.stdin.on("end", () => {
    stdinEnded = true;
    resolve(Buffer.concat(chunks).toString("utf8"));
  });
});
let protectedSource;
let agentModules;
let trialView;
let resultView;
if (readyPath) {
  const { pathToFileURL } = require("node:url");
  const entrypoint = args[args.lastIndexOf("-e") + 1];
  protectedSource = (await import(pathToFileURL(entrypoint).href)).default;
  agentModules = fs.readlinkSync(path.resolve(entrypoint, "../../../../node_modules"));
  if (process.env.FAKE_GUARD === "observe-trials") {
    const { dirname, join } = require("node:path");
    const root = dirname(dirname(dirname(process.cwd())));
    trialView = Object.fromEntries(["a", "b"].map(slot => [slot, fs.readdirSync(join(root, slot))]));
    const tmpfs = fs.readFileSync("/proc/self/mountinfo", "utf8").split("\\n")
      .map(line => line.split(" - ")).filter(([, type]) => type?.startsWith("tmpfs "))
      .map(([head]) => head.split(" ")[4]).filter(dir => dir.startsWith(process.env.TMPDIR + "/"));
    resultView = Object.fromEntries(tmpfs.map(dir => [dir, fs.readdirSync(dir)]));
  }
  await Bun.sleep(75);
  fs.writeFileSync(readyPath + ".before-ready", JSON.stringify({
    receivedBytes: Buffer.concat(chunks).length,
    stdinEnded,
    mode: process.env.EVAL_GUARD_MODE,
  }));
  if (process.env.FAKE_GUARD === "exit") process.exit(0);
  if (process.env.FAKE_GUARD === "fail") {
    fs.writeFileSync(readyPath + ".failed", "");
  } else {
    fs.writeFileSync(readyPath, "");
  }
}
const prompt = await input;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  key.startsWith("PI_") || key.startsWith("GIT_") || key === "TICKET_HOME" || key === "NODE_DISABLE_COMPILE_CACHE"
));
const session = args[args.indexOf("--session-dir") + 1];
const cwd = process.cwd();
let ancestorHasPlan = false;
for (let dir = cwd; dir !== path.dirname(dir); dir = path.dirname(dir)) {
  if (fs.existsSync(path.join(dir, "plan.json"))) ancestorHasPlan = true;
}
fs.writeFileSync(session + "/fake.jsonl", JSON.stringify({args,prompt,env,ticket:process.env.EVAL_GUARD_TICKET,tmp:process.env.TMPDIR,protectedSource,agentModules,bwrapArgs: launcherArgs,cwd,ancestorHasPlan,trialView,resultView,probes: process.env.EVAL_GUARD_READ_PROBES === undefined ? undefined : JSON.parse(process.env.EVAL_GUARD_READ_PROBES)}));
console.log("fake answer");
console.error("fake diagnostic");
process.exit(process.env.FAKE_EXIT === "1" ? 1 : 0);
`;
  if (process.platform === "win32") {
    const source = join(bin, "fake.ts");
    put(source, stub);
    const result = spawnSync(
      process.execPath,
      ["build", "--compile", "--outfile", executable, source],
      {
        cwd: bin,
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
  } else {
    put(executable, "#!/usr/bin/env bun\n" + stub);
    chmodSync(executable, 0o755);
    const bun = join(bin, "installer", "bun");
    put(
      bun,
      `#!/bin/sh
if [ "$1" != install ]; then exec "$TEST_BUN" "$@"; fi
if [ "$*" != "install --ignore-scripts" ]; then echo "unexpected install options" >&2; exit 1; fi
if [ "$FAIL_INSTALL" = 1 ]; then echo "install failed" >&2; exit 1; fi
cp package.json "$HOME/installed.json" && mkdir node_modules
`,
    );
    chmodSync(bun, 0o755);
    const bwrap = join(bin, "bwrap");
    put(
      bwrap,
      '#!/bin/sh\nIFS="\n"\nexport FAKE_BWRAP_ARGS="$*"\nunset IFS\nwhile [ "$1" != -- ]; do shift || exit 1; done\nshift\nexec "$@"\n',
    );
    chmodSync(bwrap, 0o755);
    const unshare = join(bin, "unshare");
    put(unshare, "#!/bin/sh\nexit 1\n");
    chmodSync(unshare, 0o755);
  }
});

afterAll(() => {
  if (bin) rmSync(bin, { recursive: true, force: true });
});

function sandbox(kind: "skill" | "AGENTS.md" | "AGENTS.md.data" = "skill") {
  const dir = mkdtempSync(join(tmpdir(), "eval-test-"));
  temp.push(dir);
  mkdirSync(join(dir, ".git"));
  const skillDirectory = join(dir, ".agents", "skills", "harness-evaluation");
  const scriptsDirectory = join(skillDirectory, "scripts");
  const envsDirectory = join(skillDirectory, "assets", "envs");
  const runner = join(scriptsDirectory, "evaluate.ts");
  const workspaceRoot = join(dir, "dotfiles");
  const piSource = join(workspaceRoot, ".pi", "agent");
  const extensions = join(piSource, "extensions.exact", "pi-extensions");
  const entrypoint = join(extensions, "tools", "evaluation.ts");
  const worker = join(extensions, "tools", "run-tools.ts");
  put(
    entrypoint,
    'import worker from "./run-tools.ts"; export default ["frozen entrypoint", worker];\n',
  );
  put(
    worker,
    'import guardrails from "../guardrails/api.ts"; export default ["frozen worker", guardrails];\n',
  );
  put(join(extensions, "tools", "read.ts"), "export {};\n");
  put(join(extensions, "guardrails", "api.ts"), 'export default "frozen Guardrails";\n');
  put(join(extensions, "shared", "approval-dialog.ts"), "export {};\n");
  put(join(extensions, "agents", "agent-approval.ts"), "export {};\n");
  copyFileSync(agentManifest, join(piSource, "package.json"));
  put(join(workspaceRoot, "bun.lock"), "{}");
  const target = join(dir, "sand skill");
  const scenarioOwner = kind === "AGENTS.md.data" ? join(target, kind) : target;
  const yaml = join(scenarioOwner, ".harness-evals", "case.yaml");
  const agent = join(dir, "agent-source");
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    HOME: dir,
    USERPROFILE: dir,
    TMPDIR: dir,
    TMP: dir,
    TEMP: dir,
    PI_PROVIDER: "test",
    PI_MODEL: "local",
    PI_REASONING_LEVEL: "low",
    PI_SESSION_ID: "parent",
    GIT_DIR: join(dir, "parent-repo"),
    GIT_INDEX_FILE: join(dir, "parent-index"),
    PI_CODING_AGENT_DIR: agent,
    TEST_BUN: process.execPath,
    PATH: [join(bin, "installer"), bin, dirname(process.execPath), process.env.PATH].join(
      delimiter,
    ),
  };
  mkdirSync(scriptsDirectory, { recursive: true });
  for (const name of ["evaluate.ts", "scenario-schema.ts", "fixture.ts", "protection.ts"]) {
    copyFileSync(join(import.meta.dir, name), join(dirname(runner), name));
  }
  if (kind === "skill") put(join(target, "SKILL.md"), "---\nname: sand-skill\n---\nUse sand.\n");
  put(join(agent, "settings.json"), '{"enabledModels":["test/**"],"packages":["ignore"]}');
  put(join(agent, "auth.json"), "fake file for link tests only");
  put(join(agent, "models.json"), "{}");
  const example = {
    name: "Trial / A",
    prompt: "--example @reference\n'$HOME'\n",
    expect: ["Answers the question"],
  };
  const setScenarios = (...items: Record<string, unknown>[]) =>
    put(yaml, Bun.YAML.stringify(items));
  setScenarios(example);
  function cli(
    token?: string,
    args = [yaml, example.name],
    extra: NodeJS.ProcessEnv = {},
    bunOptions = ["--no-env-file"],
  ) {
    return spawnSync(process.execPath, [...bunOptions, runner, ...args], {
      env: { ...env, ...(token === undefined ? {} : { EVAL_APPROVED_PLAN: token }), ...extra },
      cwd: dir,
      encoding: "utf8",
    });
  }
  function preview(extra: NodeJS.ProcessEnv = {}) {
    const result = cli(undefined, undefined, extra);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  function prepare() {
    const result = run(preview().digest);
    assert.equal(result.status, 0, result.stderr);
    return result.root;
  }
  function run(digest: string, extra: NodeJS.ProcessEnv = {}) {
    const result = cli(digest, undefined, extra);
    return { ...result, root: result.stdout.trimEnd().split("\n")[0]! };
  }
  return {
    dir,
    envsDirectory,
    entrypoint,
    worker,
    target,
    yaml,
    agent,
    setScenarios,
    example,
    cli,
    preview,
    prepare,
    run,
  };
}

test("help needs no worktree or approval and creates no files", () => {
  const cwd = mkdtempSync(join(tmpdir(), "eval-help-"));
  temp.push(cwd);
  for (const flag of ["-h", "--help"]) {
    const result = spawnSync(
      process.execPath,
      ["--no-env-file", join(import.meta.dir, "evaluate.ts"), flag],
      {
        cwd,
        env: { SystemRoot: process.env.SystemRoot, EVAL_APPROVED_PLAN: "stale" },
        encoding: "utf8",
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.match(result.stdout, /Usage: bun --no-env-file evaluate\.ts <FILE> <NAME>/);
    assert.match(result.stdout, /EVAL_APPROVED_PLAN/);
  }
  assert.deepEqual(readdirSync(cwd), []);
});

test("preview includes effective defaults and does not prepare trials", () => {
  const f = sandbox();
  const p = f.preview();
  assert.equal(p.targetKind, "skill");
  assert.equal(p.pi.path, realpathSync(join(bin, executableName)));
  assert.equal(p.totalRuns, 3);
  assert.equal(p.baseline, false);
  assert.deepEqual(p.skills, []);
  assert.deepEqual(p.tools, []);
  assert.equal(p.agentDir, "isolated");
  assert.equal(p.extensions, false);
  assert.equal(p.discoverSkills, false);
  if (process.platform === "linux") assert.match(p.writeBoundary.mode, /^cwd-only/);
  else assert.equal(p.writeBoundary, null);
  assert.equal(p.model, "test/local");
  assert.equal(p.thinking, "low");
  assert.equal(existsSync(join(f.dir, process.platform === "win32" ? "pi-work" : "work")), false);
  const root = f.prepare();
  assert.deepEqual(readdirSync(join(root, "target")).sort(), ["run-1", "run-2", "run-3"]);
  assert.equal(existsSync(join(root, "baseline")), false);
  const isolated = join(root, "target", "run-1", "agent");
  assert.equal(readlinkSync(join(isolated, "auth.json")), join(f.agent, "auth.json"));
  assert.deepEqual(JSON.parse(readFileSync(join(isolated, "settings.json"), "utf8")), {
    enabledModels: ["test/**"],
  });
  assert.equal(existsSync(join(root, "target/run-1/target/sand skill/.harness-evals")), false);
});

function stageTestToolProviders(dir: string) {
  const agent = join(dir, "dotfiles/.pi/agent");
  const ticket = join(dir, ".agents/cli/ticket");
  put(ticket, "#!/bin/sh\nexit 1\n");
  chmodSync(ticket, 0o755);
  put(join(agent, "extensions.exact/pi-extensions/tickets/extension.ts"), "export {};\n");

  const servers = {
    unrelated: { command: "unrelated" },
    stealthweb: {
      command: "uvx",
      args: ["--from", "git+https://example.invalid/stealthweb", "stealthweb", "mcp"],
      timeout: 360,
      exposure: "direct",
    },
  };
  put(join(agent, "mcp.merge.json"), JSON.stringify({ mcpServers: servers }));
  const uvx = join(bin, "installer", "uvx");
  put(
    uvx,
    '#!/bin/sh\nset -eu\ntest "$*" = "--from git+https://example.invalid/stealthweb /usr/bin/which stealthweb"\necho "$HOME/venv/bin/stealthweb"\n',
  );
  chmodSync(uvx, 0o755);
  put(join(dir, "venv/pyvenv.cfg"), "");
  put(join(dir, "runtime/bin/python"), "");
  const server = join(dir, "venv/bin/stealthweb");
  put(
    server,
    `#!/bin/sh
set -eu
test "$1" = mcp
test "$HOME" = /tmp
test ! -e "$(dirname "$0")/../../agent-source"
test ! -e /init
test -z "\${WSL_INTEROP:-}"
test ! -e /tmp/marker
touch /tmp/marker
`,
  );
  chmodSync(server, 0o755);
  symlinkSync(join(dir, "runtime/bin/python"), join(dir, "venv/bin/python"));
  return ticket;
}

test.skipIf(process.platform !== "linux")(
  "target and baseline load only the selected tools and isolate the MCP process",
  () => {
    const f = sandbox();
    const ticket = stageTestToolProviders(f.dir);
    const env = { PATH: realBwrapPath() };
    const initial = f.preview(env);
    const tools = ["mcp__stealthweb__fetch", "ticket_create"];
    f.setScenarios({ ...f.example, runtime: { tools, baseline: true, runs: 1 } });
    const plan = f.preview(env);
    assert.deepEqual(plan.tools, tools);
    assert.notEqual(plan.digest, initial.digest);
    const result = f.run(plan.digest, env);
    assert.equal(result.status, 0, result.stderr);
    for (const variant of ["target", "baseline"]) {
      const trial = join(result.root, variant, "run-1");
      assertUnsentBeforeReadiness(trial, plan.writeBoundary.mode);
      const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
      assert.equal(JSON.parse(session.ticket).ticket, ticket);
      assert.equal(session.tmp, session.cwd);
      assert.equal(session.env.NODE_DISABLE_COMPILE_CACHE, "1");
      assert.equal(session.args.includes("--no-mcp"), false);
      assert(session.args.includes("-ne") && session.args.includes("--no-approve"));
      assert.equal(session.args[session.args.indexOf("-e") + 1], "builtin:mcp");
      assert.equal(
        session.args[session.args.indexOf("--tools") + 1],
        "read,bash,edit,write," + tools.join(","),
      );
      const { mcpServers } = JSON.parse(readFileSync(join(trial, "agent/mcp.json"), "utf8"));
      assert.deepEqual(Object.keys(mcpServers), ["stealthweb"]);
      const { command, args, exposure, toolExposure } = mcpServers.stealthweb;
      assert.equal(exposure, "hidden");
      assert.deepEqual(toolExposure, { fetch: "direct" });
      const sandboxed = spawnSync(command, args, { encoding: "utf8" });
      assert.equal(sandboxed.status, 0, sandboxed.stderr);
    }
    f.setScenarios({
      ...f.example,
      runtime: { tools: ["mcp__stealthweb__search"], baseline: true, runs: 1 },
    });
    const stale = f.run(plan.digest, env);
    assert.equal(stale.status, 1);
    assert.match(stale.stderr, /Plan changed/);
    const searchPlan = f.preview(env);
    assert.deepEqual(searchPlan.writeBoundary.stealthweb.toolExposure, { search: "direct" });
    assert(
      !searchPlan.writeBoundary.sourcePaths.some((path: string) => path.includes("/tickets/")),
    );
  },
);

test.skipIf(process.platform !== "linux")(
  "ticket-only trials need the fixed CLI but no MCP configuration",
  () => {
    const f = sandbox();
    f.setScenarios({ ...f.example, runtime: { tools: ["ticket_create"], runs: 1 } });
    const missing = f.cli();
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Could not find ticket/);
    const ticket = stageTestToolProviders(f.dir);
    const trial = join(f.prepare(), "target/run-1");
    const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
    assert.equal(JSON.parse(session.ticket).ticket, ticket);
    assert(session.args.includes("--no-mcp"));
    assert.equal(session.env.NODE_DISABLE_COMPILE_CACHE, undefined);
    assert(!session.args.includes("builtin:mcp"));
    assert(!existsSync(join(trial, "agent/mcp.json")));
  },
);

function realBwrapPath() {
  const executable = Bun.which("bwrap");
  assert(executable, "Missing bwrap");
  return [
    join(bin, "installer"),
    dirname(executable),
    bin,
    dirname(process.execPath),
    process.env.PATH,
  ].join(delimiter);
}

function tmpfsTargets(args: string[]) {
  return args.flatMap((arg, index) => (arg === "--tmpfs" ? [args[index + 1]!] : []));
}

function assertUnsentBeforeReadiness(trial: string, mode: string) {
  const agent = join(trial, "agent");
  const observation = readdirSync(agent).find((name) => name.endsWith(".before-ready"));
  assert(observation, "The fake pi did not observe stdin before signaling readiness");
  assert.deepEqual(JSON.parse(readFileSync(join(agent, observation), "utf8")), {
    receivedBytes: 0,
    stdinEnded: false,
    mode,
  });
}

test.skipIf(process.platform !== "linux")(
  "the guarded trial waits for readiness without changing prompt or logs",
  () => {
    const f = sandbox();
    f.setScenarios({ ...f.example, runtime: { runs: 1 } });
    const plan = f.preview();
    assert.deepEqual(plan.writeBoundary.piArgs, ["--no-tools", "--tools", "read,bash,edit,write"]);
    assert.equal(
      plan.writeBoundary.entrypoint,
      "extensions.exact/pi-extensions/tools/evaluation.ts",
    );
    const root = f.prepare();
    const trial = join(root, "target", "run-1");
    const readAllow = (
      Bun.YAML.parse(readFileSync(join(trial, "agent/config/guardrails.yaml"), "utf8")) as {
        read: { allow: string[] }[];
      }
    ).read[0]!.allow;
    assert.equal(readAllow[0], ".");
    assert.equal(readAllow.includes("*"), false);
    const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
    const depsRoot = dirname(session.agentModules);
    assert(readAllow.includes(depsRoot));
    assert(!readAllow.includes(join(f.dir, "dotfiles/node_modules")));
    assert(!readAllow.includes(join(f.dir, "dotfiles/.pi/agent/node_modules")));
    assert(!existsSync(depsRoot));
    assert(!readdirSync(join(root, "write-boundary")).includes("node_modules"));
    const stagedEntrypoint = session.args.at(-1);
    const protectedArgs = [...plan.writeBoundary.piArgs, "-e", stagedEntrypoint];
    assert.deepEqual(session.args.slice(-protectedArgs.length), protectedArgs);
    assert(stagedEntrypoint.endsWith(join("write-boundary", plan.writeBoundary.entrypoint)));
    assert(!stagedEntrypoint.startsWith(root));
    assert.equal(existsSync(join(root, "write-boundary", plan.writeBoundary.entrypoint)), true);
    assert(session.args.includes("-ne"));
    assert.equal(session.prompt, f.example.prompt.trim());
    assertUnsentBeforeReadiness(trial, plan.writeBoundary.mode);
    assert.equal(readFileSync(join(trial, "final.txt"), "utf8"), "fake answer\n");
    assert.equal(readFileSync(join(trial, "stderr.log"), "utf8"), "fake diagnostic\n");
  },
);

test.skipIf(process.platform !== "linux")(
  "the neutral installation uses the pi agent manifest without workspace dependencies",
  () => {
    const boundary = selectWriteBoundary(
      { agentDir: "isolated", extensions: false },
      absoluteSearchPath(),
    );
    assert(boundary);
    const staging = mkdtempSync(join(tmpdir(), "trial-"));
    temp.push(staging);
    const depsRoot = mkdtempSync(join(tmpdir(), "w-"));
    temp.push(depsRoot);
    const source = readFileSync(agentManifest, "utf8");
    const stage = stageWriteBoundary(staging, boundary, depsRoot);
    const modules = join(depsRoot, "node_modules");
    assert.equal(readlinkSync(join(stage.root, "node_modules")), modules);
    assert.equal(readFileSync(agentManifest, "utf8"), source);
    assert.equal(readFileSync(join(stage.root, "package.json"), "utf8"), source);

    const expected = JSON.parse(source);
    for (const group of [expected.dependencies, expected.devDependencies]) {
      for (const [name, version] of Object.entries<string>(group ?? {})) {
        if (version.startsWith("workspace:")) {
          delete group[name];
          assert(!existsSync(join(modules, name)), name);
          continue;
        }
        const installed = JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8"));
        if (/^\d+\.\d+\.\d+$/.test(version)) assert.equal(installed.version, version, name);
      }
    }
    const manifest = JSON.parse(readFileSync(join(depsRoot, "package.json"), "utf8"));
    assert.deepEqual(manifest, expected);

    for (const entry of readdirSync(depsRoot, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (!entry.isSymbolicLink()) continue;
      const target = readlinkSync(path);
      assert(!isAbsolute(target), path);
      assert(!target.includes(homedir()), path);
      assert(realpathSync(path).startsWith(realpathSync(depsRoot) + sep), path);
    }
  },
  30_000,
);

test.skipIf(process.platform !== "linux")(
  "target and baseline share one neutral installation without checkout paths",
  () => {
    const f = sandbox();
    const tmp = mkdtempSync(join(tmpdir(), "trial-"));
    temp.push(tmp);
    const env = { TMPDIR: tmp };
    f.setScenarios({ ...f.example, runtime: { baseline: true, runs: 1 } });
    put(
      f.entrypoint,
      `
      import { realpathSync } from "node:fs";
      import { join } from "node:path";
      export default realpathSync(join(import.meta.dir, "../../../node_modules"));
    `,
    );
    const result = f.run(f.preview(env).digest, env);
    assert.equal(result.status, 0, result.stderr);
    const installations = new Set<string>();
    for (const variant of ["target", "baseline"]) {
      const trial = join(result.root, variant, "run-1");
      const { agentModules, args, bwrapArgs, protectedSource } = JSON.parse(
        readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"),
      );
      const policy = readFileSync(join(trial, "agent/config/guardrails.yaml"), "utf8");
      const depsRoot = dirname(agentModules);
      const stagedEntrypoint = args.at(-1);
      installations.add(depsRoot);
      assert.equal(dirname(depsRoot), realpathSync(tmp), variant);
      const observations = { bwrapArgs, policy, agentModules, protectedSource, stagedEntrypoint };
      assert(!JSON.stringify(observations).includes(basename(f.dir)), variant);
      const masked = dirname(dirname(result.root));
      assert(tmpfsTargets(bwrapArgs).includes(masked), variant);
      assert.equal(dirname(masked), dirname(depsRoot), variant);
      assert.equal(protectedSource, join(depsRoot, "node_modules"), variant);
      assert(!existsSync(depsRoot), variant);
    }
    assert.equal(installations.size, 1);
    assert.deepEqual(readdirSync(tmp), [basename(dirname(dirname(result.root)))]);
    const archive = readdirSync(result.root, { recursive: true, encoding: "utf8" });
    assert(!archive.some((path) => basename(path) === "node_modules"));
  },
);

test.skipIf(process.platform !== "linux")(
  "the real sandbox exposes no checkout path through its mounts",
  () => {
    const f = sandbox();
    const tmp = mkdtempSync(join(tmpdir(), "trial-"));
    temp.push(tmp);
    const env = { TMPDIR: tmp, PATH: realBwrapPath() };
    f.setScenarios({ ...f.example, runtime: { baseline: true, runs: 1 } });
    put(
      f.entrypoint,
      `
      import { readFileSync } from "node:fs";
      export default readFileSync("/proc/self/mountinfo", "utf8");
    `,
    );
    const result = f.run(f.preview(env).digest, env);
    assert.equal(result.status, 0, result.stderr);
    for (const variant of ["target", "baseline"]) {
      const { protectedSource: mounts } = JSON.parse(
        readFileSync(join(result.root, variant, "run-1/sessions/fake.jsonl"), "utf8"),
      );
      assert(mounts.includes(realpathSync(tmp)), variant);
      assert(!mounts.includes(basename(f.dir)), variant);
    }
  },
  15_000,
);

test.skipIf(process.platform !== "linux")(
  "the real launcher shows each target and baseline trial only its own files",
  () => {
    const f = sandbox();
    put(
      join(f.envsDirectory, "demo", "setup.ts"),
      'await Bun.write("setup-ticket-home", process.env.TICKET_HOME!);',
    );
    f.setScenarios({ ...f.example, env: "demo", runtime: { baseline: true, runs: 2 } });
    const env = { PATH: realBwrapPath(), FAKE_GUARD: "observe-trials" };
    const plan = f.preview(env);
    assert.equal(plan.pi.path, realpathSync(join(bin, executableName)));
    assert.equal(plan.writeBoundary.readBoundary, "trial-files");
    const result = f.run(plan.digest, env);
    assert.equal(result.status, 0, result.stderr);
    for (const variant of ["target", "baseline"]) {
      for (const name of ["run-1", "run-2"]) {
        const trial = join(result.root, variant, name);
        const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
        assert.deepEqual(session.trialView, {
          a: variant === "target" ? [name] : [],
          b: variant === "baseline" ? [name] : [],
        });
        assert.deepEqual(session.resultView[dirname(dirname(result.root))], []);
        const ticketHome = join(session.cwd, ".ticket-home");
        assert.equal(session.env.TICKET_HOME, ticketHome);
        assert.equal(readFileSync(join(trial, "before/setup-ticket-home"), "utf8"), ticketHome);
        assert(statSync(join(trial, "cwd", ".ticket-home")).isDirectory());
      }
    }
  },
  15_000,
);

test.skipIf(process.platform !== "linux")("does not launch pi when trial setup fails", () => {
  const f = sandbox();
  put(
    join(f.envsDirectory, "demo", "setup.ts"),
    'if (process.cwd().endsWith("/run-2/cwd")) throw new Error("second trial setup failed");',
  );
  f.setScenarios({ ...f.example, env: "demo", runtime: { runs: 2 } });
  const result = f.run(f.preview().digest);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /second trial setup failed/);
  assert.deepEqual(
    readdirSync(f.dir).filter((name) => name.startsWith("w-")),
    [],
  );
  assert(!readdirSync(join(result.root, "write-boundary")).includes("node_modules"));
  assert.deepEqual(readdirSync(join(result.root, "target/run-1/sessions")), []);
  assert.equal(existsSync(join(result.root, "target/run-1/final.txt")), false);
});

for (const failure of ["exit", "fail"]) {
  test.skipIf(process.platform !== "linux")(
    `the guarded batch stops without a prompt when startup reports ${failure}`,
    () => {
      const f = sandbox();
      const plan = f.preview();
      const result = f.run(plan.digest, { FAKE_GUARD: failure });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Evaluation Guardrails/);
      const first = join(result.root, "target", "run-1");
      assertUnsentBeforeReadiness(first, plan.writeBoundary.mode);
      assert.deepEqual(readdirSync(join(first, "sessions")), []);
      assert.equal(existsSync(join(result.root, "target/run-2/final.txt")), false);
    },
  );
}

test.skipIf(process.platform !== "linux")(
  "paired skills allow only each trial's configured inputs and runtime files",
  () => {
    const f = sandbox();
    put(
      join(f.envsDirectory, "demo", "setup.ts"),
      'await Bun.write(process.env.GIT_CONFIG_GLOBAL!, "[user]\\nname = Trial\\n");',
    );
    f.setScenarios({ ...f.example, env: "demo", runtime: { baseline: true, runs: 1 } });
    const plan = f.preview();
    const root = f.prepare();
    const readAllow = (variant: string) => {
      const trial = join(root, variant, "run-1");
      const { args, cwd, ancestorHasPlan } = JSON.parse(
        readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"),
      );
      assert.equal(ancestorHasPlan, false);
      assert(!args.some((arg: string) => arg.startsWith(root)));
      const { read } = Bun.YAML.parse(
        readFileSync(join(trial, "agent/config/guardrails.yaml"), "utf8"),
      ) as { read: { allow: string[] }[] };
      assert(!read[0]!.allow.includes("*"));
      assert(!read[0]!.allow.includes(f.target));
      const run = dirname(cwd);
      const gitConfig = join(run, "gitconfig");
      assert(read[0]!.allow.includes(gitConfig));
      if (plan.writeBoundary.executables.ticket) {
        assert(read[0]!.allow.includes(plan.writeBoundary.executables.ticket.path));
      }
      return { paths: read[0]!.allow, skill: join(run, "target/sand skill"), gitConfig };
    };
    const target = readAllow("target");
    const baseline = readAllow("baseline");
    assert(target.paths.includes(target.skill));
    assert(!target.paths.includes(baseline.gitConfig));
    assert(!baseline.paths.includes(target.skill));
    assert(!baseline.paths.includes(baseline.skill));
    assert(!baseline.paths.includes(target.gitConfig));
  },
);

function htmlshotSandbox() {
  const f = sandbox();
  const executable = join(f.dir, ".agents/cli/htmlshot");
  const cache = join(f.dir, ".cache/ms-playwright");
  const chromiumDirectory = join(cache, "chromium-10/chrome-linux64");
  put(join(f.dir, ".agents/skills/htmlshot/SKILL.md"), "# htmlshot\n");
  for (const path of [executable, join(chromiumDirectory, "chrome")]) {
    put(path, "#!/bin/sh\nexit 0\n");
    chmodSync(path, 0o755);
  }
  put(f.entrypoint, "export default process.env.CHROME_CONFIG_HOME ?? null;\n");
  f.setScenarios({ ...f.example, runtime: { additional_skills: ["htmlshot"], runs: 1 } });
  return { ...f, executable, cache, chromiumDirectory };
}

test.skipIf(process.platform !== "linux")(
  "htmlshot grants only the CLI and selected Chromium distribution and uses trial-local state",
  () => {
    const f = htmlshotSandbox();
    put(join(f.cache, "chromium-9/chrome-linux64/chrome"), "older");
    put(join(f.cache, "chromium-10/chrome-linux/chrome"), "alternate layout");
    put(join(f.cache, "chromium_headless_shell-11/chrome-linux64/chrome"), "unrelated");
    const plan = f.preview();
    assert.equal(plan.writeBoundary.htmlshot.executable.path, f.executable);
    assert.equal(plan.writeBoundary.htmlshot.chromiumDirectory, f.chromiumDirectory);
    const result = f.run(plan.digest);
    assert.equal(result.status, 0, result.stderr);
    const trial = join(result.root, "target/run-1");
    const policy = Bun.YAML.parse(
      readFileSync(join(trial, "agent/config/guardrails.yaml"), "utf8"),
    ) as {
      read: { allow: string[] }[];
      write: unknown;
    };
    const paths = policy.read[0]!.allow;
    assert.deepEqual(
      paths.filter(
        (path) => path.startsWith(join(f.dir, ".agents")) || path.startsWith(join(f.dir, ".cache")),
      ),
      [f.executable, f.chromiumDirectory],
    );
    assert.deepEqual(policy.write, [{ deny: "/" }, { allow: "." }]);
    assert.equal(readlinkSync(join(result.root, "write-boundary/bin/htmlshot")), f.executable);
    const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
    assert.equal(session.tmp, session.cwd);
    assert.equal(session.protectedSource, join(session.cwd, ".chrome"));
  },
);

test.skipIf(process.platform !== "linux")(
  "trials without the htmlshot skill do not grant its runtime or redirect temporary files",
  () => {
    const f = htmlshotSandbox();
    f.setScenarios({ ...f.example, runtime: { runs: 1 } });
    const plan = f.preview();
    assert.equal(plan.writeBoundary.htmlshot, undefined);
    const result = f.run(plan.digest);
    assert.equal(result.status, 0, result.stderr);
    const trial = join(result.root, "target/run-1");
    const policy = readFileSync(join(trial, "agent/config/guardrails.yaml"), "utf8");
    assert(!policy.includes(f.executable));
    assert(!policy.includes(f.cache));
    const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
    assert.equal(session.tmp, f.dir);
    assert.equal(session.protectedSource, null);
  },
);

for (const dependency of ["executable", "chromiumDirectory"] as const) {
  test.skipIf(process.platform !== "linux")(
    `htmlshot rejects a symlink redirecting ${dependency} before launch`,
    () => {
      const f = htmlshotSandbox();
      const plan = f.preview();
      const outside = join(f.dir, "outside");
      renameSync(f[dependency], outside);
      symlinkSync(outside, f[dependency]);
      const result = f.run(plan.digest);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /canonical executable path/);
    },
  );
}

test.skipIf(process.platform !== "linux")(
  "the guarded AGENTS.md trial reads only its own instructions, fixture and runtime",
  () => {
    const f = sandbox("AGENTS.md.data");
    put(join(f.target, "AGENTS.md.data", "10.md"), "# Target\n");
    put(join(f.envsDirectory, "demo", "input.txt"), "seed");
    f.setScenarios({ ...f.example, env: "demo", runtime: { runs: 1 } });
    const plan = f.preview();
    const root = f.prepare();
    const trial = join(root, "target", "run-1");
    const readAllow = (
      Bun.YAML.parse(readFileSync(join(trial, "agent/config/guardrails.yaml"), "utf8")) as {
        read: { allow: string[] }[];
      }
    ).read[0]!.allow;
    assert.equal(readAllow[0], ".");
    assert.equal(readAllow.includes("*"), false);
    assert.equal(readAllow.includes(f.target), false);
    assert.equal(readAllow.includes(plan.scenarioPath), false);
    const { cwd, probes } = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
    assert.deepEqual(probes, {
      hidden: [plan.scenarioPath],
      visible: [join(cwd, "AGENTS.md"), join(cwd, "input.txt")],
    });
  },
);

test.skipIf(process.platform !== "linux")(
  "losing the trusted entrypoint stops before trial creation",
  () => {
    const f = sandbox();
    const plan = f.preview();
    rmSync(f.entrypoint);
    const result = f.run(plan.digest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /evaluation\.ts/);
    assert.equal(existsSync(join(f.dir, "work")), false);
  },
);

test.skipIf(process.platform !== "linux")(
  "preview and install follow dependency additions and removals in the pi agent manifest",
  () => {
    const f = sandbox();
    f.setScenarios({ ...f.example, runtime: { runs: 1 } });
    const source = join(f.dir, "dotfiles/.pi/agent/package.json");
    const installed = join(f.dir, "installed.json");
    put(source, JSON.stringify({ dependencies: { previous: "1.0.0" } }));
    const original = f.preview();
    assert.deepEqual(original.writeBoundary.packages, ["previous@1.0.0"]);

    const manifest = {
      name: "test-agent",
      dependencies: { added: "^2.0.0", local: "workspace:^" },
      devDependencies: { "@types/added": "latest", helper: "workspace:*" },
    };
    put(source, JSON.stringify(manifest));
    const updated = f.preview({ FAIL_INSTALL: "1" });
    assert.deepEqual(updated.writeBoundary.packages, ["added@^2.0.0", "@types/added@latest"]);
    assert.notEqual(updated.digest, original.digest);
    const stale = f.run(original.digest);
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /Plan changed/);
    assert(!existsSync(installed));
    assert(!existsSync(join(f.dir, "work")));

    const result = f.run(updated.digest);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(installed, "utf8")), {
      name: manifest.name,
      dependencies: { added: "^2.0.0" },
      devDependencies: { "@types/added": "latest" },
    });
    assert.equal(readFileSync(source, "utf8"), JSON.stringify(manifest));
  },
);

test.skipIf(process.platform !== "linux")(
  "a failed bun install stops before launching pi and removes the temporary installation",
  () => {
    const f = sandbox();
    const result = f.run(f.preview().digest, { FAIL_INSTALL: "1" });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /install failed/);
    assert(!existsSync(join(result.root, "target")));
    assert(!readdirSync(f.dir).some((name) => name.startsWith("w-")));
  },
);

test.skipIf(process.platform !== "linux")(
  "changing the trusted boundary invalidates approval",
  () => {
    const f = sandbox();
    const plan = f.preview();
    put(f.entrypoint, 'throw new Error("different source");\n');
    const result = f.run(plan.digest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Plan changed/);
    assert.equal(existsSync(join(f.dir, "work")), false);

    const updatedPlan = f.preview();
    put(join(f.dir, "dotfiles", "bun.lock"), '{"updated":true}');
    const lockfileResult = f.run(updatedPlan.digest);
    assert.notEqual(lockfileResult.status, 0);
    assert.match(lockfileResult.stderr, /Plan changed/);
  },
);

test.skipIf(process.platform !== "linux")(
  "the child loads the approved sources even when fixture setup changes the checkout",
  () => {
    const f = sandbox();
    put(
      join(f.envsDirectory, "demo", "setup.ts"),
      `
      for (const checkoutFile of ${JSON.stringify([f.entrypoint, f.worker])}) {
        await Bun.write(checkoutFile, 'throw new Error("changed checkout");');
      }
    `,
    );
    f.setScenarios({ ...f.example, env: "demo", runtime: { runs: 1 } });
    const plan = f.preview();
    put(join(dirname(f.entrypoint), "unrelated.ts"), 'throw new Error("not used by evaluation");');
    assert.equal(f.preview().digest, plan.digest);
    assert.equal(JSON.stringify(plan.writeBoundary).includes("frozen entrypoint"), false);
    for (const source of [
      "tools/run-tools.ts",
      "shared/approval-dialog.ts",
      "agents/agent-approval.ts",
    ]) {
      assert(
        plan.writeBoundary.sourcePaths.includes(`extensions.exact/pi-extensions/${source}`),
        source,
      );
    }
    const result = f.run(plan.digest);
    assert.equal(result.status, 0, result.stderr);
    const session = JSON.parse(
      readFileSync(join(result.root, "target/run-1/sessions/fake.jsonl"), "utf8"),
    );
    assert.deepEqual(session.protectedSource, [
      "frozen entrypoint",
      ["frozen worker", "frozen Guardrails"],
    ]);
    assert.match(readFileSync(f.worker, "utf8"), /changed checkout/);
  },
);

test.skipIf(!isWsl)(
  "the planned WSL launcher masks interop without changing the host view",
  () => {
    const f = sandbox();
    const executable = Bun.which("bwrap");
    assert(executable, "Missing bwrap");
    const plan = f.preview({ PATH: realBwrapPath() });
    assert.equal(plan.writeBoundary.mode, "cwd-only-no-windows-interop");
    const [bwrap, ...args] = plan.writeBoundary.launchPrefix as string[];
    assert.equal(bwrap, realpathSync(executable));
    const init = statSync("/init");
    assert(init.isFile());
    const interopDirectory = statSync("/run/WSL");
    const interop = process.env.WSL_INTEROP;
    const child = spawnSync(
      bwrap!,
      [
        ...args,
        "--",
        process.execPath,
        "--no-env-file",
        "-e",
        `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const init = fs.statSync("/init");
    assert(init.isCharacterDevice());
    assert.equal(init.rdev, fs.statSync("/dev/null").rdev);
    assert.equal(fs.statfsSync("/run/WSL").type, 0x01021994);
    assert.deepEqual(fs.readdirSync("/run/WSL"), []);
    assert.equal(process.env.WSL_INTEROP, undefined);
    assert.equal(process.env.EVAL_ENV_CONTROL, "preserved");
  `,
      ],
      {
        env: { ...process.env, WSL_INTEROP: "fixture-env", EVAL_ENV_CONTROL: "preserved" },
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(statSync("/init").ino, init.ino);
    assert.equal(statSync("/run/WSL").ino, interopDirectory.ino);
    assert.equal(process.env.WSL_INTEROP, interop);
  },
  15_000,
);

test("dotenv cannot turn a preview into a paid run", () => {
  const f = sandbox();
  const plan = f.preview();
  put(join(f.dir, ".env"), `EVAL_APPROVED_PLAN=${plan.digest}\n`);
  assert.equal(f.preview().digest, plan.digest);
  for (const options of [[], ["--no-env-file", "--env-file=.env"]]) {
    const result = f.cli(undefined, undefined, {}, options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Run with bun --no-env-file and without --env-file/);
  }
  assert.equal(existsSync(join(f.dir, process.platform === "win32" ? "pi-work" : "work")), false);
});

test("a reviewed digest cannot select a changed prompt, skill or setup under the same name", () => {
  const f = sandbox();
  const setup = join(f.envsDirectory, "demo", "setup.ts");
  put(setup, 'await Bun.write("status", "prepared");');
  const scenario = { ...f.example, env: "demo" };
  f.setScenarios(scenario);
  let digest = f.preview().digest;
  f.setScenarios({ ...scenario, prompt: "Different" });
  const stale = f.run(digest);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /Plan changed/);
  f.setScenarios(scenario);
  put(join(f.target, "SKILL.md"), "Changed instructions");
  assert.match(f.cli(digest).stderr, /Plan changed/);
  digest = f.preview().digest;
  put(setup, 'await Bun.write("status", "updated");');
  assert.match(f.cli(digest).stderr, /Plan changed/);
  assert.equal(existsSync(join(f.dir, process.platform === "win32" ? "pi-work" : "work")), false);
});

test("the runner invokes pi for the frozen target and comparison with only the target removed", () => {
  const f = sandbox();
  const companion = join(f.dir, ".agents/skills/other-skill");
  put(join(companion, "SKILL.md"), "Other");
  put(
    join(f.envsDirectory, "demo", "setup.ts"),
    'if (process.env.PI_SESSION_ID) throw Error("Leaked session"); await Bun.write("setup-home", process.env.TICKET_HOME!);',
  );
  put(join(f.envsDirectory, "demo", "input.txt"), "seed");
  f.setScenarios({
    ...f.example,
    env: "demo",
    runtime: { baseline: true, runs: 1, additional_skills: ["other-skill"], extensions: true },
  });
  const plan = f.preview();
  assert.equal(plan.writeBoundary, null);
  const result = f.run(plan.digest);
  assert.equal(result.status, 0, result.stderr);
  const root = result.root;
  put(join(companion, "SKILL.md"), "Later version");
  for (const variant of ["target", "baseline"]) {
    const trial = join(root, variant, "run-1");
    const { args, env, prompt, cwd, ancestorHasPlan } = JSON.parse(
      readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"),
    );
    const live = dirname(cwd);
    assert.equal(ancestorHasPlan, false, variant);
    const slot = dirname(live);
    const batch = dirname(slot);
    assert.equal(dirname(batch), realpathSync(f.dir));
    assert.match(basename(batch), /^w-[a-zA-Z0-9]+$/);
    assert.equal(basename(slot), variant === "target" ? "a" : "b");
    assert.equal(basename(live), "run-1");
    assert.equal(prompt, f.example.prompt.trim());
    assert.deepEqual(args, [
      "--print",
      "--no-mcp",
      "--offline",
      "--session-dir",
      join(live, "sessions"),
      "--model",
      "test/local",
      "--thinking",
      "low",
      "--agent-dir",
      join(live, "agent"),
      "-ns",
      "--skill",
      join(live, "companions/0/other-skill"),
      ...(variant === "target" ? ["--skill", join(live, "target/sand skill")] : []),
    ]);
    assert.equal(readFileSync(join(trial, "companions/0/other-skill/SKILL.md"), "utf8"), "Other");
    assert.equal(
      Object.keys(env).some((key) => key.startsWith("PI_")),
      false,
    );
    assert.equal(env.GIT_DIR, undefined);
    assert.equal(env.GIT_INDEX_FILE, undefined);
    assert.equal(env.GIT_CONFIG_GLOBAL, join(live, "gitconfig"));
    assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
    assert.equal(env.GIT_TERMINAL_PROMPT, "0");
    assert.equal(readFileSync(join(trial, "before/setup-home"), "utf8"), env.TICKET_HOME);
    assert.equal(existsSync(join(trial, "cwd/setup.ts")), false);
    assert.equal(readFileSync(join(trial, "exit-code"), "utf8"), "0\n");
    assert.equal(readFileSync(join(trial, "final.txt"), "utf8"), "fake answer\n");
    assert.equal(readFileSync(join(trial, "stderr.log"), "utf8"), "fake diagnostic\n");
  }
});

test("turns are passed to pi in order as positional messages and saved per turn", () => {
  const f = sandbox();
  const turns = ["First turn.\n", "  Second '--example @reference' turn\n"];
  const expectedTurns = ["First turn.", "Second '--example @reference' turn"];
  f.setScenarios({
    ...f.example,
    prompt: undefined,
    turns,
    expect: ["Answers the question"],
    runtime: { runs: 1, extensions: true },
  });
  const plan = f.preview();
  assert.deepEqual(plan.turns, expectedTurns);
  assert.equal("prompt" in plan, false);
  const result = f.run(plan.digest);
  assert.equal(result.status, 0, result.stderr);
  const session = JSON.parse(
    readFileSync(join(result.root, "target", "run-1", "sessions/fake.jsonl"), "utf8"),
  );
  assert.deepEqual(session.args.slice(-3), ["--", ...expectedTurns]);
  assert.equal(session.prompt, "");
  const savedPlan = JSON.parse(readFileSync(join(result.root, "plan.json"), "utf8"));
  assert.deepEqual(savedPlan.turns, expectedTurns);
  assert.equal(readFileSync(join(result.root, "turn-1.txt"), "utf8"), expectedTurns[0]);
  assert.equal(readFileSync(join(result.root, "turn-2.txt"), "utf8"), expectedTurns[1]);
  assert.equal(existsSync(join(result.root, "prompt.txt")), false);
  const finalText = readFileSync(join(result.root, "target", "run-1", "final.txt"), "utf8");
  assert.equal(finalText, "fake answer\n");
});

test.skipIf(process.platform !== "linux")(
  "the guarded trial passes turns as positional messages after the entrypoint and readiness",
  () => {
    const f = sandbox();
    const turns = ["First turn.", "Second turn."];
    f.setScenarios({
      ...f.example,
      prompt: undefined,
      turns,
      expect: ["Answers the question"],
      runtime: { runs: 1 },
    });
    const plan = f.preview();
    const root = f.prepare();
    const trial = join(root, "target", "run-1");
    const session = JSON.parse(readFileSync(join(trial, "sessions/fake.jsonl"), "utf8"));
    const stagedEntrypoint = session.args.at(-4);
    const protectedArgs = [...plan.writeBoundary.piArgs, "-e", stagedEntrypoint, "--", ...turns];
    assert.deepEqual(session.args.slice(-protectedArgs.length), protectedArgs);
    assert(stagedEntrypoint.endsWith(join("write-boundary", plan.writeBoundary.entrypoint)));
    assert.equal(session.prompt, "");
    assertUnsentBeforeReadiness(trial, plan.writeBoundary.mode);
    assert.equal(readFileSync(join(root, "turn-2.txt"), "utf8"), "Second turn.");
    assert.equal(readFileSync(join(trial, "final.txt"), "utf8"), "fake answer\n");
    assert.equal(readFileSync(join(trial, "stderr.log"), "utf8"), "fake diagnostic\n");
  },
);

test("a reviewed digest cannot select changed turns", () => {
  const f = sandbox();
  const scenario = { ...f.example, prompt: undefined, turns: ["First turn."] };
  f.setScenarios(scenario);
  const digest = f.preview().digest;
  f.setScenarios({ ...scenario, turns: ["Different turn."] });
  const stale = f.run(digest);
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /Plan changed/);
  assert.equal(existsSync(join(f.dir, "work")), false);
});

for (const kind of ["AGENTS.md", "AGENTS.md.data"] as const) {
  test(`stages ${kind} only for target trials and configures discovery independently`, () => {
    const f = sandbox(kind);
    const content = "# One\n\n# Two\n";
    if (kind === "AGENTS.md") put(join(f.target, kind), content);
    else {
      put(join(f.target, kind, "20.md"), "# Two  \n");
      put(join(f.target, kind, "10.md"), "# One\n\n");
      put(join(f.target, kind, "ignore.txt"), "ignore");
    }
    put(
      join(f.envsDirectory, "demo", "setup.ts"),
      'if (await Bun.file("AGENTS.md").exists()) throw Error("Target instructions were loaded too early");',
    );
    f.setScenarios({
      ...f.example,
      env: "demo",
      runtime: {
        agent_dir: "current",
        skill_discovery: true,
        baseline: true,
        model: "mock/b",
        thinking: "off",
        runs: 1,
      },
    });
    const root = f.prepare();
    assert.equal(readFileSync(join(root, "target/run-1/cwd/AGENTS.md"), "utf8"), content);
    assert.equal(existsSync(join(root, "baseline/run-1/cwd/AGENTS.md")), false);
    const result = JSON.parse(readFileSync(join(root, "target/run-1/sessions/fake.jsonl"), "utf8"));
    assert.deepEqual(result.args.slice(5), [
      "--model",
      "mock/b",
      "--thinking",
      "off",
      "--agent-dir",
      f.agent,
      "-ne",
    ]);
  });
}

test("rejects scenarios outside the split AGENTS.md parts directory", () => {
  const f = sandbox("AGENTS.md.data");
  put(join(f.target, "AGENTS.md.data", "10.md"), "# Instructions\n");
  const misplaced = join(f.target, ".harness-evals", "case.yaml");
  put(misplaced, readFileSync(f.yaml, "utf8"));
  const result = f.cli(undefined, [misplaced, f.example.name]);
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /Place split AGENTS\.md scenarios in AGENTS\.md\.data\/\.harness-evals\//,
  );
});

test("changing a split AGENTS.md part invalidates the preview digest", () => {
  const f = sandbox("AGENTS.md.data");
  const part = join(f.target, "AGENTS.md.data", "10.md");
  put(part, "# Original\n");
  const initial = f.preview();
  assert.equal(initial.targetKind, "AGENTS.md.data");
  put(part, "# Updated\n");
  const updated = f.preview();
  assert.notEqual(updated.targetHash, initial.targetHash);
  assert.notEqual(updated.digest, initial.digest);
  const stale = f.cli(initial.digest);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Plan changed/);
});

test("rejects ambiguous selection, unknown options, invalid values, paths and extra CLI arguments", () => {
  const f = sandbox();
  f.setScenarios(f.example, f.example);
  assert.notEqual(f.cli().status, 0);
  for (const extra of [
    { runtime: { args: ["-h"] } },
    { argv: [] },
    { env: "../outside" },
    { runtime: { runs: 0 } },
    { runtime: { skill_discovery: "yes" } },
    { runtime: { tools: ["ticket_edit"] } },
    { runtime: { tools: ["ticket_create", "ticket_create"] } },
    { runtime: { tools: ["ticket_create"], extensions: true } },
    { runtime: { tools: ["mcp__stealthweb__fetch"], agent_dir: "current" } },
    { runtime: { additional_skills: [".."] } },
  ]) {
    f.setScenarios({ ...f.example, ...extra });
    assert.notEqual(f.cli().status, 0);
  }
  f.setScenarios(f.example);
  assert.notEqual(f.cli(undefined, [f.yaml, "missing"]).status, 0);
  assert.notEqual(f.cli(undefined, [f.yaml, f.example.name, "--help"]).status, 0);
});

test("a failed pi invocation stops the batch with diagnostics and no later sessions", () => {
  const f = sandbox();
  const result = f.run(f.preview().digest, { FAKE_EXIT: "1" });
  const root = result.root;
  assert.equal(result.status, 1);
  assert.equal(readFileSync(join(root, "target/run-1/exit-code"), "utf8"), "1\n");
  assert.equal(readFileSync(join(root, "target/run-1/stderr.log"), "utf8"), "fake diagnostic\n");
  assert.deepEqual(readdirSync(join(root, "target/run-2/sessions")), []);
});

test("a plan cannot launch an executable updated after preview", () => {
  const f = sandbox();
  const plan = f.preview();
  const stat = statSync(plan.pi.path);
  try {
    utimesSync(plan.pi.path, stat.atime, new Date(stat.mtimeMs - 10_000));
    const result = f.run(plan.digest);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Plan changed/);
    assert.equal(existsSync(join(f.dir, process.platform === "win32" ? "pi-work" : "work")), false);
  } finally {
    utimesSync(plan.pi.path, stat.atime, stat.mtime);
  }
});

test("a relative PATH entry does not select an executable in the worktree", () => {
  const f = sandbox();
  const exe = join(f.dir, executableName);
  copyFileSync(join(bin, executableName), exe);
  if (process.platform !== "win32") chmodSync(exe, 0o755);
  const result = f.cli(undefined, undefined, { PATH: "." });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Could not find .* on PATH/);
  assert.equal(existsSync(join(f.dir, process.platform === "win32" ? "pi-work" : "work")), false);
});

test("the Git fixture stages changes and uses only its local bare remote", () => {
  const f = sandbox();
  const fixture = "duration-git";
  cpSync(join(import.meta.dir, "..", "assets", "envs", fixture), join(f.envsDirectory, fixture), {
    recursive: true,
  });
  f.setScenarios({ ...f.example, env: fixture, runtime: { runs: 1 } });
  const cwd = join(f.prepare(), "target", "run-1", "cwd");
  function git(...args: string[]) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  assert.equal(git("rev-list", "--count", "HEAD"), "3");
  assert.equal(
    git("rev-parse", "HEAD"),
    git("--git-dir=.git/remote.git", "rev-parse", "refs/heads/main"),
  );
  assert.deepEqual(git("diff", "--cached", "--name-only").split(/\r?\n/), [
    ".env",
    "src/duration.ts",
  ]);
});
