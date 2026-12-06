import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { release, version } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { readRegular } from "./scenario-schema.ts";

const readinessTimeoutMs = 30_000;
const readinessPollMs = 25;
const agentSource = fileURLToPath(new URL("../../../../dotfiles/.pi/agent/", import.meta.url));
const extensionDirectory = "extensions.exact/pi-extensions";
const entrypoint = `${extensionDirectory}/tools/evaluation.ts`;
type WriteBoundaryMode = "cwd-only" | "cwd-only-no-windows-interop";
const policy =
  'read:\n  - allow: "*"\nwrite:\n  - deny: "/"\n  - allow: "."\ncommands:\n  - ".*":\n      - allow: []\n';

export function absoluteSearchPath(): string {
  return (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
}

export function resolveExecutable(name: string, searchPath: string) {
  for (const directory of searchPath.split(delimiter).filter(isAbsolute)) {
    const candidate = join(directory, name);
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    const path = realpathSync(candidate);
    const stat = statSync(path);
    if (stat.isFile()) return { path, size: stat.size, modified: stat.mtimeMs };
  }
  throw new Error(`Could not find ${name} in an absolute directory on PATH`);
}

export function selectWriteBoundary(
  runtime: { agentDir: string; extensions: unknown },
  searchPath: string,
) {
  if (
    process.platform !== "linux" ||
    runtime.agentDir !== "isolated" ||
    runtime.extensions !== false
  )
    return null;

  const executables = {
    bwrap: resolveExecutable("bwrap", searchPath),
    bun: resolveExecutable("bun", searchPath),
    unshare: resolveExecutable("unshare", searchPath),
  };
  const isWsl =
    process.env.WSL_INTEROP !== undefined ||
    process.env.WSL_DISTRO_NAME !== undefined ||
    /microsoft|wsl/i.test(`${release()} ${version()}`);
  const launchPrefix = [
    executables.bwrap.path,
    "--die-with-parent",
    "--unshare-pid",
    "--bind",
    "/",
    "/",
    "--dev-bind",
    "/dev",
    "/dev",
    "--proc",
    "/proc",
  ];
  if (isWsl) {
    assert(statSync("/init").isFile(), "WSL /init is not a regular file");
    assert(statSync("/run/WSL").isDirectory(), "WSL /run/WSL is not a directory");
    launchPrefix.push(
      "--ro-bind",
      "/dev/null",
      "/init",
      "--tmpfs",
      "/run/WSL",
      "--unsetenv",
      "WSL_INTEROP",
    );
  }

  const sourceFiles = captureEvaluationSources();
  const dependencies = join(agentSource, "node_modules");
  assert(
    statSync(dependencies, { throwIfNoEntry: false })?.isDirectory(),
    `Pi extension dependencies are not installed: ${dependencies}`,
  );
  const sources = createHash("sha256");
  for (const path of [
    import.meta.path,
    ...["evaluate.ts", "fixture.ts"].map((name) => join(import.meta.dir, name)),
  ]) {
    const bytes = readRegular(path);
    sources.update(JSON.stringify([path, bytes.length])).update(bytes);
  }
  for (const { relative, bytes } of sourceFiles) {
    sources.update(JSON.stringify([relative, bytes.length])).update(bytes);
  }
  const mode: WriteBoundaryMode = isWsl ? "cwd-only-no-windows-interop" : "cwd-only";
  return {
    sourceFiles,
    plan: {
      mode,
      readBoundary: "other-trials",
      ticketHome: "cwd/.ticket-home",
      sourceRoot: agentSource,
      sourcePaths: sourceFiles.map(({ relative }) => relative),
      sources: sources.digest("hex"),
      entrypoint,
      launchPrefix,
      piArgs: ["--no-tools", "--tools", "read,bash,edit,write"],
      policy,
      executables,
      searchPath,
    },
  };
}

function captureEvaluationSources() {
  const guardrails = `${extensionDirectory}/guardrails`;
  const guardrailFiles = readdirSync(join(agentSource, guardrails))
    .filter(
      (name) =>
        name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "bwrap-test-support.ts",
    )
    .sort();
  assert(guardrailFiles.includes("api.ts"), "Missing evaluation Guardrails API");
  const paths = [
    entrypoint,
    `${extensionDirectory}/tools/run-tools.ts`,
    `${extensionDirectory}/tools/read.ts`,
    ...guardrailFiles.map((name) => `${guardrails}/${name}`),
    "package.json",
    "bun.lock",
  ];
  return paths.map((relative) => ({ relative, bytes: readRegular(join(agentSource, relative)) }));
}

type WriteBoundary = NonNullable<ReturnType<typeof selectWriteBoundary>>;

export function stageWriteBoundary(runRoot: string, boundary: WriteBoundary): string {
  const stage = join(runRoot, "write-boundary");
  mkdirSync(stage, { mode: 0o700 });
  for (const { relative, bytes } of boundary.sourceFiles) {
    const path = join(stage, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
  }
  symlinkSync(join(boundary.plan.sourceRoot, "node_modules"), join(stage, "node_modules"), "dir");
  return join(stage, boundary.plan.entrypoint);
}

export function prepareWriteBoundary(agentDir: string, boundary: WriteBoundary["plan"]): string {
  const config = join(agentDir, "config");
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(config, "guardrails.yaml"), boundary.policy, { flag: "wx", mode: 0o600 });
  return join(agentDir, `guardrails-ready-${randomUUID()}`);
}

export function trialReadMounts(run: string, variantDirectories: string[]): string[] {
  for (const path of [run, join(run, "cwd"), ...variantDirectories]) {
    assert(
      statSync(path).isDirectory() && realpathSync(path) === path,
      `Invalid trial directory: ${path}`,
    );
  }
  return [...variantDirectories.flatMap((path) => ["--tmpfs", path]), "--bind", run, run];
}

export async function runGuardedTrial(trial: {
  command: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: number;
  stderr: number;
  readyPath: string;
  mode: WriteBoundaryMode;
  prompt: string;
}) {
  const [executable, ...args] = trial.command;
  assert(executable, "Missing evaluation executable");
  const child = spawn(executable, args, {
    cwd: trial.cwd,
    env: { ...trial.env, EVAL_GUARD_READY: trial.readyPath, EVAL_GUARD_MODE: trial.mode },
    stdio: ["pipe", trial.stdout, trial.stderr],
  });
  const exited = new Promise<{ status: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("close", (status, signal) => resolve({ status, signal }));
    },
  );
  const controller = new AbortController();
  let failure: unknown;
  try {
    await Promise.race([
      waitForReadiness(trial.readyPath, controller.signal),
      exited.then(() => {
        throw new Error("Pi exited before confirming Evaluation Guardrails");
      }),
    ]);
    await sendPrompt(child.stdin!, trial.prompt);
  } catch (error) {
    failure = error;
    child.kill("SIGKILL");
  } finally {
    controller.abort();
  }
  return { ...(await exited), failure };
}

async function waitForReadiness(readyPath: string, signal: AbortSignal): Promise<void> {
  const deadline = performance.now() + readinessTimeoutMs;
  while (performance.now() < deadline) {
    if (existsSync(`${readyPath}.failed`)) throw new Error("Evaluation Guardrails startup failed");
    if (existsSync(readyPath)) return;
    await delay(readinessPollMs, undefined, { signal });
  }
  throw new Error("Pi did not confirm Evaluation Guardrails before the startup timeout");
}

function sendPrompt(input: Writable, prompt: string): Promise<void> {
  return new Promise((resolve, reject) => {
    input.once("error", reject);
    input.end(prompt, resolve);
  });
}
