import { afterEach, test } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDirectory() {
  const path = mkdtempSync(join(tmpdir(), "scenario-test-"));
  directories.push(path);
  return realpathSync(path);
}

function project() {
  const cwd = tempDirectory();
  mkdirSync(join(cwd, ".git"));
  const file = join("subject", ".harness-evals", "trial.yaml");
  const path = join(cwd, file);
  mkdirSync(join(cwd, "subject"));
  function cli(...args: string[]) {
    return spawnSync(
      process.execPath,
      ["--no-env-file", join(import.meta.dir, "scenario.ts"), ...args],
      {
        cwd,
        env: { SystemRoot: process.env.SystemRoot },
        encoding: "utf8",
      },
    );
  }
  function setYaml(yaml: string) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, yaml);
  }
  return { cwd, file, path, cli, setYaml };
}

const scenario = { name: "Example", prompt: "Answer this.", expect: ["Returns the answer."] };

test("help works before choosing a file or entering a worktree", () => {
  const cwd = tempDirectory();
  for (const flag of ["-h", "--help"]) {
    for (const prefix of [[], ["init"], ["validate"]]) {
      const result = spawnSync(
        process.execPath,
        ["--no-env-file", join(import.meta.dir, "scenario.ts"), ...prefix, flag],
        { cwd, env: { SystemRoot: process.env.SystemRoot }, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      assert.match(result.stdout, /scenario\.ts init <FILE> <NAME>/);
      assert.match(result.stdout, /scenario\.ts validate <FILE>/);
    }
  }
});

test("init writes a one-scenario draft and quotes special characters in the name", () => {
  const { cli, file, path } = project();
  const name = `名前: '" #1"'`;
  const result = cli("init", file, name);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), path);
  assert.deepEqual(Bun.YAML.parse(readFileSync(path, "utf8")), [{ name, prompt: "", expect: [] }]);
  const validation = cli("validate", file);
  assert.equal(validation.status, 1);
  assert.match(validation.stderr, /Invalid prompt/);
});

test("init refuses to overwrite an existing file", () => {
  const { cli, file, path, setYaml } = project();
  const original = Bun.YAML.stringify([scenario]);
  setYaml(original);
  assert.equal(cli("init", file, "New name").status, 1);
  assert.equal(readFileSync(path, "utf8"), original);
});

test("init accepts only scenario locations inside the worktree", () => {
  const { cli, cwd } = project();
  const outside = tempDirectory();
  assert.equal(cli("init", "wrong/misplaced.yaml", "Name").status, 1);
  assert.equal(cli("init", join(outside, ".harness-evals", "other.yaml"), "Name").status, 1);
  symlinkSync(outside, join(cwd, "subject", ".harness-evals"), "junction");
  const result = cli("init", "subject/.harness-evals/escaped.yaml", "Name");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside the current project/);
  assert.equal(existsSync(join(outside, "escaped.yaml")), false);
});

test("validate checks a file without parent model settings or rewriting it", () => {
  const { cli, file, path, setYaml } = project();
  const yaml = Bun.YAML.stringify([
    scenario,
    { ...scenario, name: "Second", runtime: { runs: 1 } },
  ]);
  setYaml(yaml);
  const result = cli("validate", file);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Validated 2 scenario/);
  assert.equal(readFileSync(path, "utf8"), yaml);
});

test("validate reports duplicate names and malformed values across the file", () => {
  const { cli, file, setYaml } = project();
  setYaml(
    Bun.YAML.stringify([
      scenario,
      { ...scenario, expect: [] },
      { ...scenario, name: "Bad runtime", runtime: { runs: 0 } },
      { ...scenario, name: "Bad model", runtime: { model: "local" } },
      { ...scenario, name: "Unknown field", anything: true },
    ]),
  );
  const result = cli("validate", file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Scenario 2 \("Example"\): Duplicate name/);
  assert.match(result.stderr, /Scenario 2 .*: Expected at least one item in expect/);
  assert.match(result.stderr, /Scenario 3 \("Bad runtime"\): Invalid runtime.runs/);
  assert.match(result.stderr, /Scenario 4 .*: Set runtime.model to provider\/model/);
  assert.match(result.stderr, /Scenario 5 .*: Unknown field: anything/);
});

test("validate allows only distinct additional tools in isolated trials", () => {
  const { cli, file, setYaml } = project();
  const tools = ["mcp__stealthweb__search", "mcp__stealthweb__fetch", "ticket_create"];
  setYaml(
    Bun.YAML.stringify([
      { ...scenario, runtime: { tools } },
      {
        ...scenario,
        name: "Current",
        runtime: { agent_dir: "current", extensions: true, tools: [] },
      },
    ]),
  );
  const valid = cli("validate", file);
  assert.equal(valid.status, 0, valid.stderr);
  for (const runtime of [
    { tools: "ticket_create" },
    { tools: ["ticket_create", "ticket_create"] },
    { tools: ["mcp__stealthweb__*"] },
    { tools: ["ticket_list"] },
    { agent_dir: "current", tools },
    { extensions: true, tools },
  ]) {
    setYaml(Bun.YAML.stringify([{ ...scenario, runtime }]));
    const result = cli("validate", file);
    assert.equal(result.status, 1, JSON.stringify(runtime));
    assert.match(result.stderr, /runtime\.tools/);
  }
});

test("validate rejects invalid YAML and empty scenario lists", () => {
  const { cli, file, setYaml } = project();
  for (const input of ["- invalid: [", "[]"]) {
    setYaml(input);
    assert.equal(cli("validate", file).status, 1);
  }
});

test("validate accepts turns in place of prompt", () => {
  const { cli, file, setYaml } = project();
  setYaml(
    Bun.YAML.stringify([
      { name: "Example", turns: ["First turn.", "Second turn."], expect: ["Returns the answer."] },
    ]),
  );
  const result = cli("validate", file);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Validated 1 scenario/);
});

test("validate rejects a scenario with both prompt and turns or with neither", () => {
  const { cli, file, setYaml } = project();
  for (const input of [
    { ...scenario, turns: ["First turn."] },
    { name: "Example", expect: ["Returns the answer."] },
  ]) {
    setYaml(Bun.YAML.stringify([input]));
    const result = cli("validate", file);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Scenario 1 \("Example"\): Use either prompt or turns/);
  }
});

test("validate rejects blank turns and turns that start with @", () => {
  const { cli, file, setYaml } = project();
  const base = { name: "Example", expect: ["Returns the answer."] };
  for (const [turns, message] of [
    [["First turn.", " "], /Scenario 1 \("Example"\): Invalid turns/],
    [["@notes.md"], /Scenario 1 \("Example"\): Invalid turns: pi reads a leading @ as a file path/],
  ] as const) {
    setYaml(Bun.YAML.stringify([{ ...base, turns }]));
    const result = cli("validate", file);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  }
});

test("validate rejects an empty turns list", () => {
  const { cli, file, setYaml } = project();
  setYaml(Bun.YAML.stringify([{ name: "Example", turns: [], expect: ["Returns the answer."] }]));
  const result = cli("validate", file);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Scenario 1 \("Example"\): Expected at least one item in turns/);
});

test("both commands reject extra CLI arguments and init rejects a blank name", () => {
  const { cli, file, path } = project();
  assert.equal(cli("init", file, "Name", "--force").status, 1);
  assert.equal(cli("init", file, " ").status, 1);
  const result = cli("validate", file, "extra");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
  assert.equal(existsSync(path), false);
});
