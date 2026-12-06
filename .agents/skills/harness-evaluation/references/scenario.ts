import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  assertScenarioPath,
  parseScenario,
  projectRoot,
  readScenarioFile,
  requiredString,
  scenarioName,
} from "./scenario-schema.ts";

function init(file: string, name: string) {
  const root = projectRoot();
  const path = resolve(file);
  assertScenarioPath(root, path);
  const target = realpathSync(dirname(dirname(path)));
  const directory = join(target, ".harness-evals");
  assertScenarioPath(root, join(directory, basename(path)));
  mkdirSync(directory, { recursive: true });
  const destination = join(realpathSync(directory), basename(path));
  assertScenarioPath(root, destination);
  writeFileSync(destination, `- name: ${JSON.stringify(name)}\n  prompt: |-\n  expect: []\n`, {
    flag: "wx",
  });
  console.log(destination);
}

function validate(file: string) {
  const { scenarios } = readScenarioFile(file);
  const names = new Set<string>();
  const errors: string[] = [];
  for (const [index, item] of scenarios.entries()) {
    const name = scenarioName(item);
    const location = `Scenario ${index + 1}${typeof name === "string" ? ` (${JSON.stringify(name)})` : ""}`;
    if (typeof name === "string") {
      if (names.has(name)) errors.push(`${location}: Duplicate name`);
      names.add(name);
    }
    try {
      parseScenario(item);
    } catch (error) {
      errors.push(`${location}: ${message(error)}`);
    }
  }
  assert(!errors.length, errors.join("\n"));
  console.log(`Validated ${scenarios.length} scenario(s)`);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

const usage = `Usage: bun scenario.ts init <FILE> <NAME>
       bun scenario.ts validate <FILE>
       bun scenario.ts --help`;

const help = `${usage}

Create or check evaluation scenario YAML files from the worktree root.

Commands:
  init      Create a new draft with the given name. Never overwrite a file.
  validate  Check every entry in a file without running an evaluation.

Arguments:
  <FILE>  YAML file in .harness-evals/ in the current worktree.
  <NAME>  Name of the new scenario.

Options:
  -h, --help  Show this help and exit. Also accepted after init or validate.`;

function main(args: string[]) {
  const [command, file, name, ...extra] = args;
  const helpFlag = args.at(-1);
  const subcommand = command === "init" || command === "validate";
  if (
    (helpFlag === "-h" || helpFlag === "--help") &&
    (args.length === 1 || (subcommand && args.length === 2))
  ) {
    console.log(help);
    return;
  }
  if (command === "init" && file && name !== undefined && !extra.length) {
    init(file, requiredString(name, "name"));
  } else if (command === "validate" && file && name === undefined) {
    validate(file);
  } else {
    throw new Error(usage);
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(message(error));
  process.exitCode = 1;
}
