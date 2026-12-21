import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, release, version } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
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

function selectHtmlshot() {
  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright");
  const chrome = readdirSync(cache)
    .filter((name) => /^chromium-\d+$/.test(name))
    .sort((a, b) => Number(b.slice("chromium-".length)) - Number(a.slice("chromium-".length)))
    .flatMap((version) =>
      ["chrome-linux64", "chrome-linux"].map((layout) => join(cache, version, layout, "chrome")),
    )
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  assert(chrome, `Missing Playwright Chromium for htmlshot in ${cache}`);
  return {
    executable: checkedExecutable(join(homedir(), ".agents", "cli", "htmlshot")),
    chromiumDirectory: dirname(chrome),
    chromium: checkedExecutable(chrome),
  };
}

function checkedExecutable(path: string) {
  assert.equal(realpathSync(path), path, `Expected a canonical executable path: ${path}`);
  accessSync(path, constants.X_OK);
  const stat = statSync(path);
  assert(stat.isFile(), `Expected an executable file: ${path}`);
  return { path, size: stat.size, modified: stat.mtimeMs };
}

export function selectWriteBoundary(
  runtime: { agentDir: string; extensions: unknown; tools?: string[]; skills?: string[] },
  searchPath: string,
) {
  const { tools = [] } = runtime;
  if (
    process.platform !== "linux" ||
    runtime.agentDir !== "isolated" ||
    runtime.extensions !== false
  ) {
    assert(!tools.length, "runtime.tools requires an isolated Linux trial");
    return null;
  }

  const withTickets = tools.includes("ticket_create");
  const webTools = tools.filter((name) => name.startsWith("mcp__stealthweb__"));

  const executables = {
    bwrap: resolveExecutable("bwrap", searchPath),
    bun: resolveExecutable("bun", searchPath),
    unshare: resolveExecutable("unshare", searchPath),
    ticket: withTickets
      ? resolveExecutable("ticket", join(homedir(), ".agents", "cli"))
      : findExecutable("ticket", searchPath),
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

  const sourceFiles = captureEvaluationSources(withTickets);
  const stealthweb = webTools.length ? selectStealthweb(webTools, searchPath) : undefined;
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
  const bun = executables.bun.path;
  const brewCellar = bun.lastIndexOf("/Cellar/");
  const runtimePaths =
    brewCellar > 0
      ? ["Cellar", "lib", "opt"].map((name) => join(bun.slice(0, brewCellar), name))
      : [bun];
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
      piArgs: [
        "--no-tools",
        "--tools",
        ["read", "bash", "edit", "write", ...tools].join(","),
        ...(stealthweb ? ["--no-approve", "-e", "builtin:mcp"] : []),
      ],
      stealthweb,
      htmlshot: runtime.skills?.includes("htmlshot") ? selectHtmlshot() : undefined,
      runtimePaths,
      executables,
      searchPath,
    },
  };
}

function captureEvaluationSources(withTickets: boolean) {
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
    ...(withTickets ? [`${extensionDirectory}/tickets/extension.ts`] : []),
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

function selectStealthweb(webTools: string[], searchPath: string) {
  const path = join(agentSource, "mcp.merge.json");
  const server = JSON.parse(readRegular(path).toString("utf8"))?.mcpServers?.stealthweb;
  assert(
    server?.command === "uvx" && Array.isArray(server.args),
    `Invalid stealthweb server: ${path}`,
  );
  const [from, source, command, mode] = server.args;
  assert(
    from === "--from" &&
      typeof source === "string" &&
      source.startsWith("git+https://") &&
      command === "stealthweb" &&
      mode === "mcp" &&
      server.args.length === 4 &&
      Number.isSafeInteger(server.timeout) &&
      server.timeout > 0,
    `Invalid stealthweb command or timeout: ${path}`,
  );
  return {
    uvx: resolveExecutable(server.command, searchPath),
    source,
    timeout: Number(server.timeout),
    toolExposure: Object.fromEntries(
      webTools.map((name) => [name.slice("mcp__stealthweb__".length), "direct"]),
    ),
  };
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

function prepareStealthweb(boundary: WriteBoundary["plan"]) {
  const server = boundary.stealthweb;
  if (!server) return;
  const executable = execFileSync(
    server.uvx.path,
    ["--from", server.source, "/usr/bin/which", "stealthweb"],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: boundary.searchPath },
    },
  ).trim();
  assert(
    isAbsolute(executable) && executable.endsWith("/bin/stealthweb"),
    "Invalid stealthweb executable",
  );
  const venv = dirname(dirname(executable));
  assert(statSync(join(venv, "pyvenv.cfg")).isFile(), "Missing stealthweb environment");
  const python = readlinkSync(join(venv, "bin", "python"));
  assert(
    isAbsolute(python) && basename(dirname(python)) === "bin",
    "Invalid stealthweb interpreter",
  );
  const pythonRoot = dirname(dirname(python));
  assert(pythonRoot !== "/", "Invalid stealthweb interpreter root");
  const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "camoufox");
  const browser = join(cache, "camoufox-bin");
  const runtime = [
    "/usr",
    "/bin",
    "/lib",
    "/lib64",
    "/etc/ssl",
    "/etc/fonts",
    "/etc/hosts",
    "/etc/nsswitch.conf",
    "/etc/resolv.conf",
    "/etc/ld.so.cache",
  ];
  const args = [
    "--die-with-parent",
    "--unshare-pid",
    "--clearenv",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--chdir",
    "/tmp",
    "--setenv",
    "HOME",
    "/tmp",
    "--setenv",
    "PATH",
    "/usr/bin:/bin",
    ...runtime.flatMap((path) => ["--ro-bind-try", path, path]),
    "--ro-bind",
    venv,
    venv,
    "--ro-bind",
    pythonRoot,
    pythonRoot,
  ];
  if (existsSync(browser)) {
    const binary = realpathSync(browser);
    assert(dirname(binary) !== "/", "Invalid Camoufox directory");
    args.push(
      "--ro-bind",
      dirname(binary),
      "/browser",
      "--setenv",
      "CAMOUFOX_EXECUTABLE_PATH",
      join("/browser", basename(binary)),
    );
    for (const name of ["addons", "fpgen", "geoip", "fontconfig"]) {
      args.push("--ro-bind-try", join(cache, name), join("/tmp/.cache/camoufox", name));
    }
  }
  args.push("--remount-ro", "/", "--", executable, "mcp");
  return {
    mcpServers: {
      stealthweb: {
        command: boundary.executables.bwrap.path,
        args,
        timeout: server.timeout,
        exposure: "hidden",
        toolExposure: server.toolExposure,
      },
    },
  };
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
  const htmlshot = boundary.plan.htmlshot;
  if (htmlshot) symlinkSync(htmlshot.executable.path, join(bin, "htmlshot"), "file");
  const mcp = prepareStealthweb(boundary.plan);
  installDependencies(boundary, depsRoot);
  symlinkSync(join(depsRoot, "node_modules"), join(stage, "node_modules"), "dir");
  return { root: stage, depsRoot, entrypoint: join(stage, boundary.plan.entrypoint), bin, mcp };
}

type BoundaryStage = ReturnType<typeof stageWriteBoundary>;

function restrictedReadPolicy(
  boundary: WriteBoundary["plan"],
  stage: BoundaryStage,
  inputs: string[],
) {
  const { htmlshot } = boundary;
  const allowed = [
    stage.root,
    stage.depsRoot,
    ...boundary.runtimePaths,
    ...(boundary.executables.ticket ? [boundary.executables.ticket.path] : []),
    ...(htmlshot ? [htmlshot.executable.path, htmlshot.chromiumDirectory] : []),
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
  if (stage.mcp)
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(stage.mcp), {
      flag: "wx",
      mode: 0o600,
    });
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
