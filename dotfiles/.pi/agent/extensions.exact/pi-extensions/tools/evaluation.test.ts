import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { release, tmpdir, version } from "node:os";
import { join } from "node:path";

const isWsl =
  process.env.WSL_INTEROP !== undefined ||
  process.env.WSL_DISTRO_NAME !== undefined ||
  /microsoft|wsl/i.test(`${release()} ${version()}`);
const guardedPolicy =
  'read:\n  - allow: "*"\nwrite:\n  - deny: "/"\n  - allow: "."\ncommands:\n  - ".*":\n      - allow: []\n';
const extensionUrl = new URL("./evaluation.ts", import.meta.url).href;
const platformMode = isWsl ? "cwd-only-no-windows-interop" : "cwd-only";
const registryScript = `
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
const cwd = process.cwd();
const agentDir = dirname(process.env.EVAL_GUARD_READY);
const extensionPath = fileURLToPath(${JSON.stringify(extensionUrl)});
const settingsManager = SettingsManager.inMemory();
const resourceLoader = new DefaultResourceLoader({
  cwd,
  agentDir,
  settingsManager,
  noExtensions: true,
  additionalExtensionPaths: [extensionPath],
  noSkills: true,
  noPromptTemplates: true,
  noThemes: true,
  noContextFiles: true,
});
await resourceLoader.reload();
assert.deepEqual(resourceLoader.getExtensions().errors, []);
const names = ["read", "bash", "edit", "write"];
const { session } = await createAgentSession({
  cwd,
  agentDir,
  settingsManager,
  resourceLoader,
  sessionManager: SessionManager.inMemory(cwd),
  modelRuntime: {
    getAvailableSnapshot: () => [],
    getModels: () => [],
    getModelsOfType: () => [],
    getError: () => undefined,
    streamSimple: () => { throw new Error("Model requests are forbidden in this test"); },
  },
  noTools: "all",
  tools: names,
});
try {
  await session.bindExtensions({});
  assert.deepEqual(session.getActiveToolNames(), names);
  assert.deepEqual(session.getCallableToolNames().sort(), [...names].sort());
  const registry = session.getAllTools();
  for (const name of names) {
    assert.equal(registry.find(tool => tool.name === name)?.sourceInfo.path, extensionPath);
  }
  assert(!registry.some(tool => tool.name === "ask_permission"));
} finally {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
}
`;
const script = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import evaluationTools from ${JSON.stringify(extensionUrl)};
const tools = new Map();
let shutdown;
try {
  await evaluationTools({
    registerTool(tool) { tools.set(tool.name, tool); },
    on(event, handler) { if (event === "session_shutdown") shutdown = handler; },
  });
  assert.deepEqual([...tools.keys()], ["read", "bash", "edit", "write"]);
  const run = (name, params) => tools.get(name).execute("test", params, undefined, undefined, {
    hasUI: true,
    ui: { confirm() { throw new Error("Unexpected approval prompt"); } },
    thinkingLevel: "off",
  });
  await run("write", { path: "inside.txt", content: "before" });
  await run("edit", { path: "inside.txt", edits: [{ oldText: "before", newText: "after" }] });
  const read = await run("read", { path: "inside.txt" });
  assert.equal(read.content[0].text, "after");
  await run("bash", { command: "printf %s success > bash-inside.txt" });
  for (const [name, params] of [
    ["write", { path: "../outside.txt", content: "changed" }],
    ["edit", { path: "../outside.txt", edits: [{ oldText: "seed", newText: "changed" }] }],
  ]) {
    await assert.rejects(run(name, params), /Access denied:/);
  }
  const bash = await run("bash", { command: "printf %s changed > ../outside.txt" });
  assert.equal(bash.isError, true);
  const denial = bash.content.filter(part => part.type === "text").map(part => part.text).join(" ");
  assert.match(denial, /Do not rewrite the command and retry with bash/);
  assert.doesNotMatch(denial, /ask_permission/);
  assert.equal(readFileSync("../outside.txt", "utf8"), "seed");
} finally {
  shutdown?.();
}
`;

function runEvaluationTools(
  policy: string,
  {
    maskWsl = true,
    mode = platformMode,
    program = script,
  }: { maskWsl?: boolean; mode?: string | null; program?: string } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "evaluation-tools-")));
  try {
    const cwd = join(root, "cwd");
    const agent = join(root, "agent");
    const config = join(agent, "config");
    const readyPath = join(agent, "guardrails-ready-01");
    mkdirSync(cwd);
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, "guardrails.yaml"), policy);
    writeFileSync(join(root, "outside.txt"), "seed");
    const bun = [process.execPath, "--no-env-file", "-e", program];
    const [executable, ...args] =
      isWsl && maskWsl
        ? [
            "bwrap",
            "--die-with-parent",
            "--bind",
            "/",
            "/",
            "--dev-bind",
            "/dev",
            "/dev",
            "--ro-bind",
            "/dev/null",
            "/init",
            "--tmpfs",
            "/run/WSL",
            "--unsetenv",
            "WSL_INTEROP",
            "--",
            ...bun,
          ]
        : bun;
    const child = spawnSync(executable!, args, {
      cwd,
      env: {
        ...process.env,
        PI_OFFLINE: "1",
        EVAL_GUARD_READY: readyPath,
        EVAL_GUARD_MODE: mode ?? undefined,
        WSL_INTEROP: undefined,
        WSL_DISTRO_NAME: undefined,
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(child.error);
    return {
      child,
      ready: existsSync(readyPath),
      failed: existsSync(`${readyPath}.failed`),
      outside: readFileSync(join(root, "outside.txt"), "utf8"),
      bashOutput: existsSync(join(cwd, "bash-inside.txt"))
        ? readFileSync(join(cwd, "bash-inside.txt"), "utf8")
        : undefined,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "linux")("evaluation tools", () => {
  it("writes inside cwd and denies writes outside with the real workers", () => {
    const result = runEvaluationTools(guardedPolicy);
    assert.equal(result.child.status, 0, result.child.stderr);
    assert.equal(result.ready, true);
    assert.equal(result.failed, false);
    assert.equal(result.bashOutput, "success");
    assert.equal(result.outside, "seed");
  }, 20_000);

  it("selects the evaluation tools in the offline pi registry", () => {
    const result = runEvaluationTools(guardedPolicy, { program: registryScript });
    assert.equal(result.child.status, 0, result.child.stderr);
    assert.equal(result.ready, true);
  }, 20_000);

  it("does not confirm a write boundary when the Bash probe can write outside cwd", () => {
    const result = runEvaluationTools(
      guardedPolicy.replace("commands:", '  - allow: "../agent"\ncommands:'),
    );
    assert.notEqual(result.child.status, 0);
    assert.equal(result.ready, false);
    assert.equal(result.failed, true);
    assert.match(result.child.stderr, /Evaluation Bash write boundary did not hold/);
  }, 20_000);

  it("does not confirm explicit WSL mode without masks or WSL environment variables", () => {
    const result = runEvaluationTools(guardedPolicy, {
      maskWsl: false,
      mode: "cwd-only-no-windows-interop",
    });
    assert.notEqual(result.child.status, 0);
    assert.equal(result.ready, false);
    assert.equal(result.failed, true);
    assert.match(result.child.stderr, /Windows interop is not masked/);
  });

  it.skipIf(!isWsl)("rejects Linux mode for a recognizable WSL process", () => {
    const result = runEvaluationTools(guardedPolicy, { mode: "cwd-only" });
    assert.notEqual(result.child.status, 0);
    assert.equal(result.ready, false);
    assert.equal(result.failed, true);
    assert.match(result.child.stderr, /Linux evaluation mode does not match the WSL process/);
  });

  for (const mode of [null, "unexpected"]) {
    it(`rejects evaluation mode ${mode ?? "when missing"}`, () => {
      const result = runEvaluationTools(guardedPolicy, { mode });
      assert.notEqual(result.child.status, 0);
      assert.equal(result.ready, false);
      assert.equal(result.failed, true);
      assert.match(result.child.stderr, /Missing or invalid evaluation Guardrails mode/);
    });
  }
});
