import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
const workspaceRoot = fileURLToPath(new URL("../../../../dotfiles/", import.meta.url));
const agentSource = join(workspaceRoot, ".pi", "agent");
const extensionDirectory = "extensions.exact/pi-extensions";
const entrypoint = `${extensionDirectory}/tools/evaluation.ts`;
type WriteBoundaryMode = "cwd-only" | "cwd-only-no-windows-interop";

export function absoluteSearchPath(): string {
  return (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
}

export function resolveExecutable(name: string, searchPath: string) {
  const executable = findExecutable(name, searchPath);
  assert(executable, `Could not find ${name} in an absolute directory on PATH`);
  return executable;
}

function findExecutable(name: string, searchPath: string) {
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
    ticket: findExecutable("ticket", searchPath),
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
  const manifest = sourceFiles.find(({ relative }) => relative === "package.json");
  assert(manifest, "Missing pi agent package.json");
  const { installManifest, packages } = prepareDependencyManifest(manifest.bytes);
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
    installManifest,
    plan: {
      mode,
      readBoundary: "trial-files",
      ticketHome: "cwd/.ticket-home",
      sourceRoot: agentSource,
      packages,
      sourcePaths: sourceFiles.map(({ relative }) => relative),
      sources: sources.digest("hex"),
      entrypoint,
      launchPrefix,
      piArgs: ["--no-tools", "--tools", "read,bash,edit,write"],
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
    `${extensionDirectory}/shared/approval-dialog.ts`,
    `${extensionDirectory}/agents/agent-approval.ts`,
    "package.json",
  ];
  return [
    ...paths.map((relative) => ({ relative, bytes: readRegular(join(agentSource, relative)) })),
    { relative: "bun.lock", bytes: readRegular(join(workspaceRoot, "bun.lock")) },
  ];
}

function prepareDependencyManifest(bytes: Buffer) {
  const manifest = JSON.parse(bytes.toString("utf8"));
  assert(
    manifest && typeof manifest === "object" && !Array.isArray(manifest),
    "Invalid pi agent package.json",
  );
  const packages: string[] = [];
  for (const field of ["dependencies", "devDependencies"]) {
    const dependencies = manifest[field];
    if (dependencies === undefined) continue;
    assert(
      dependencies && typeof dependencies === "object" && !Array.isArray(dependencies),
      `Invalid ${field} in pi agent package.json`,
    );
    for (const [name, version] of Object.entries(dependencies)) {
      assert(typeof version === "string", `Invalid ${field}.${name} in pi agent package.json`);
      if (version.startsWith("workspace:")) delete dependencies[name];
      else packages.push(`${name}@${version}`);
    }
  }
  return { installManifest: JSON.stringify(manifest), packages };
}

type WriteBoundary = NonNullable<ReturnType<typeof selectWriteBoundary>>;

function installDependencies(boundary: WriteBoundary, depsRoot: string) {
  writeFileSync(join(depsRoot, "package.json"), boundary.installManifest, { flag: "wx" });
  execFileSync(boundary.plan.executables.bun.path, ["install", "--ignore-scripts"], {
    cwd: depsRoot,
  });
}

export function stageWriteBoundary(runRoot: string, boundary: WriteBoundary, depsRoot: string) {
  const stage = join(runRoot, "write-boundary");
  mkdirSync(stage, { mode: 0o700 });
  for (const { relative, bytes } of boundary.sourceFiles) {
    const path = join(stage, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes, { flag: "wx", mode: 0o400 });
  }
  const bin = join(stage, "bin");
  mkdirSync(bin);
  symlinkSync(boundary.plan.executables.bun.path, join(bin, "bun"), "file");
  const ticket = boundary.plan.executables.ticket;
  if (ticket) symlinkSync(ticket.path, join(bin, "ticket"), "file");
  installDependencies(boundary, depsRoot);
  symlinkSync(join(depsRoot, "node_modules"), join(stage, "node_modules"), "dir");
  return { root: stage, depsRoot, entrypoint: join(stage, boundary.plan.entrypoint), bin };
}

type BoundaryStage = ReturnType<typeof stageWriteBoundary>;

function restrictedReadPolicy(
  boundary: WriteBoundary["plan"],
  stage: BoundaryStage,
  inputs: string[],
) {
  const bun = boundary.executables.bun.path;
  const brewCellar = bun.lastIndexOf("/Cellar/");
  const runtime =
    brewCellar > 0
      ? ["Cellar", "lib", "opt"].map((name) => join(bun.slice(0, brewCellar), name))
      : [bun];
  const allowed = [
    stage.root,
    stage.depsRoot,
    ...runtime,
    ...(boundary.executables.ticket ? [boundary.executables.ticket.path] : []),
    ...inputs,
  ];
  for (const path of allowed) {
    assert(!/[[\]*?{}]/.test(path), `Evaluation read allowlist needs literal paths: ${path}`);
  }
  return Bun.YAML.stringify({
    read: [{ allow: [".", ...new Set(allowed)] }],
    write: [{ deny: "/" }, { allow: "." }],
    commands: [{ ".*": [{ allow: [] }] }],
  });
}

export function prepareWriteBoundary(
  agentDir: string,
  boundary: WriteBoundary["plan"],
  stage: BoundaryStage,
  inputs: string[],
): string {
  const config = join(agentDir, "config");
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(config, "guardrails.yaml"), restrictedReadPolicy(boundary, stage, inputs), {
    flag: "wx",
    mode: 0o600,
  });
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
  readProbes?: { hidden: string[]; visible: string[] };
  prompt?: string;
}) {
  const [executable, ...args] = trial.command;
  assert(executable, "Missing evaluation executable");
  const child = spawn(executable, args, {
    cwd: trial.cwd,
    env: {
      ...trial.env,
      EVAL_GUARD_READY: trial.readyPath,
      EVAL_GUARD_MODE: trial.mode,
      EVAL_GUARD_READ_PROBES:
        trial.readProbes === undefined ? undefined : JSON.stringify(trial.readProbes),
    },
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
    await sendPrompt(child.stdin!, trial.prompt ?? "");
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
