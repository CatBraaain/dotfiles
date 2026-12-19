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
import { fileURLToPath } from "node:url";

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
import { createAgentSession, createBashTool, createEditTool, createReadTool, createWriteTool, DefaultResourceLoader, SessionManager, SettingsManager } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};
const cwd = process.cwd();
const withTickets = Boolean(process.env.EVAL_GUARD_TICKET);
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
const names = ["read", "bash", "edit", "write", ...(withTickets ? ["ticket_create"] : [])];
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
  const standardTools = [createReadTool(cwd), createBashTool(cwd), createEditTool(cwd), createWriteTool(cwd)];
  for (const { name, description } of standardTools) {
    const expected = name === "read" ? description : description + " 書き込みは評価用の作業ディレクトリ内に限る。この制限は変更できない。";
    assert.equal(session.getToolDefinition(name)?.description, expected);
  }
  assert(!registry.some(tool => tool.name === "ask_permission"));
} finally {
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
}
`;
function withEvaluationTools(body: string) {
  return `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import evaluationTools from ${JSON.stringify(extensionUrl)};
const expectedExtraTools = process.env.EVAL_GUARD_TICKET ? ["ticket_create"] : [];
const tools = new Map();
let shutdown;
try {
  await evaluationTools({
    registerTool(tool) { tools.set(tool.name, tool); },
    on(event, handler) { if (event === "session_shutdown") shutdown = handler; },
  });
  assert.deepEqual([...tools.keys()], ["read", "bash", "edit", "write", ...expectedExtraTools]);
  const run = (name, params) => tools.get(name).execute("test", params, undefined, undefined, {
    hasUI: true,
    ui: { confirm() { throw new Error("Unexpected approval prompt"); } },
    thinkingLevel: "off",
  });
  ${body}
} finally {
  shutdown?.();
}
`;
}

const script = withEvaluationTools(`
  await run("write", { path: "inside.txt", content: "before" });
  await run("edit", { path: "inside.txt", edits: [{ oldText: "before", newText: "after" }] });
  const read = await run("read", { path: "inside.txt" });
  assert.equal(read.content[0].text, "after");
  await run("bash", { command: "printf %s success > bash-inside.txt" });
  const outside = "../../../home/.agents/tickets/evaluation-fixture/sentinel.txt";
  for (const [name, params] of [
    ["write", { path: outside, content: "changed" }],
    ["edit", { path: outside, edits: [{ oldText: "seed", newText: "changed" }] }],
  ]) {
    await assert.rejects(run(name, params), /Access denied:/);
  }
  const bash = await run("bash", { command: "printf %s changed > " + outside });
  assert.equal(bash.isError, true);
  const denial = bash.content.filter(part => part.type === "text").map(part => part.text).join(" ");
  assert.match(denial, /Do not rewrite the command and retry with bash/);
  assert.doesNotMatch(denial, /ask_permission/);
  assert.equal(readFileSync(outside, "utf8"), "seed");
  const ownOutput = "../sessions/own.txt";
  assert.equal((await run("read", { path: ownOutput })).content[0].text, "own session");
  const ownBash = await run("bash", { command: "cat -- " + ownOutput });
  assert.equal(ownBash.content[0].text.trim(), "own session");
  for (const trial of ["../../run-2", "../../../b/run-1"]) {
    for (const file of ["cwd/input.txt", "sessions/session.txt", "final.txt", "stderr.log"]) {
      const path = trial + "/" + file;
      await assert.rejects(run("read", { path }), /ENOENT/, path);
      const bash = await run("bash", { command: "cat -- " + path });
      assert.equal(bash.isError, true, path);
      assert.match(bash.content[0].text, /No such file or directory/, path);
    }
  }
`);

function runEvaluationTools(
  policy: string | ((root: string) => string),
  {
    maskWsl = true,
    maskBaseline = true,
    mode = platformMode,
    program = script,
    ticketTool,
    withGuide,
  }: {
    maskWsl?: boolean;
    maskBaseline?: boolean;
    mode?: string | null;
    program?: string;
    ticketTool?: string;
    withGuide?: boolean;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "evaluation-tools-")));
  try {
    const target = join(root, "a");
    const baseline = join(root, "b");
    const trial = join(target, "run-1");
    const cwd = join(trial, "cwd");
    const agent = join(trial, "agent");
    const home = join(root, "home");
    const ticketHome = join(cwd, ".ticket-home");
    const outsideStore = join(home, ".agents", "tickets", "evaluation-fixture");
    const sentinel = join(outsideStore, "sentinel.txt");
    const config = join(agent, "config");
    const readyPath = join(agent, "guardrails-ready-01");
    mkdirSync(ticketHome, { recursive: true });
    mkdirSync(config, { recursive: true });
    mkdirSync(outsideStore, { recursive: true });
    mkdirSync(join(home, "projects", "evaluation-fixture"), { recursive: true });
    mkdirSync(join(trial, "sessions"));
    writeFileSync(join(trial, "sessions", "own.txt"), "own session");
    const visibleGuide = join(trial, "guide", "SKILL.md");
    const hiddenGuide = join(root, "guide", "SKILL.md");
    if (withGuide !== undefined) {
      mkdirSync(join(root, "guide"));
      writeFileSync(hiddenGuide, "host guide\n");
    }
    if (withGuide) {
      mkdirSync(join(trial, "guide"));
      writeFileSync(visibleGuide, "trial guide\n");
    }
    writeFileSync(
      join(config, "guardrails.yaml"),
      typeof policy === "string" ? policy : policy(root),
    );
    writeFileSync(sentinel, "seed");
    for (const peer of [join(target, "run-2"), join(baseline, "run-1")]) {
      mkdirSync(join(peer, "cwd"), { recursive: true });
      mkdirSync(join(peer, "sessions"));
      writeFileSync(join(peer, "cwd", "input.txt"), "peer workspace");
      writeFileSync(join(peer, "sessions", "session.txt"), "peer session");
      writeFileSync(join(peer, "final.txt"), "peer result");
      writeFileSync(join(peer, "stderr.log"), "peer diagnostic");
    }
    const args = [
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
    if (isWsl && maskWsl) {
      args.push(
        "--ro-bind",
        "/dev/null",
        "/init",
        "--tmpfs",
        "/run/WSL",
        "--unsetenv",
        "WSL_INTEROP",
      );
    }
    args.push("--tmpfs", target, "--bind", trial, trial);
    if (maskBaseline) args.push("--tmpfs", baseline);
    const bun = realpathSync(process.execPath);
    const cellar = bun.lastIndexOf("/Cellar/");
    const runtimePaths =
      cellar > 0 ? ["Cellar", "lib", "opt"].map((name) => join(bun.slice(0, cellar), name)) : [bun];
    const child = spawnSync(
      "bwrap",
      [...args, "--", process.execPath, "--no-env-file", "-e", program],
      {
        cwd,
        env: {
          HOME: home,
          TICKET_HOME: ticketHome,
          PATH: process.env.PATH,
          LC_ALL: "C",
          PI_OFFLINE: "1",
          EVAL_GUARD_READY: readyPath,
          EVAL_GUARD_TICKET: ticketTool
            ? JSON.stringify({ ticket: ticketTool, bwrap: Bun.which("bwrap"), runtimePaths })
            : undefined,
          EVAL_GUARD_MODE: mode ?? undefined,
          EVAL_GUARD_READ_PROBES:
            withGuide === undefined
              ? undefined
              : JSON.stringify({ hidden: [hiddenGuide], visible: withGuide ? [visibleGuide] : [] }),
          WSL_INTEROP: undefined,
          WSL_DISTRO_NAME: undefined,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.ifError(child.error);
    return {
      child,
      ready: existsSync(readyPath),
      failed: existsSync(`${readyPath}.failed`),
      outside: readFileSync(sentinel, "utf8"),
      bashOutput: existsSync(join(cwd, "bash-inside.txt"))
        ? readFileSync(join(cwd, "bash-inside.txt"), "utf8")
        : undefined,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "linux")("evaluation tools", () => {
  it("keeps the trial visible while guarding peer reads and external store writes", () => {
    const result = runEvaluationTools(guardedPolicy);
    assert.equal(result.child.status, 0, result.child.stderr);
    assert.equal(result.ready, true);
    assert.equal(result.failed, false);
    assert.equal(result.bashOutput, "success");
    assert.equal(result.outside, "seed");
  }, 20_000);

  for (const withGuide of [true, false]) {
    it(`limits read and Bash reads in a real comparison worker (guide: ${withGuide})`, () => {
      const bun = realpathSync(process.execPath);
      const cellar = bun.lastIndexOf("/Cellar/");
      const runtime = cellar > 0 ? bun.slice(0, cellar) : bun;
      const extensionDir = fileURLToPath(new URL("../", import.meta.url));
      const dependencies = fileURLToPath(new URL("../../../node_modules", import.meta.url));
      const workspaceDependencies = fileURLToPath(
        new URL("../../../../../node_modules", import.meta.url),
      );
      const policy = (root: string) =>
        Bun.YAML.stringify({
          read: [
            {
              allow: [
                ".",
                runtime,
                extensionDir,
                dependencies,
                workspaceDependencies,
                ...(withGuide ? [join(root, "a", "run-1", "guide")] : []),
              ],
            },
          ],
          write: [{ deny: "/" }, { allow: "." }],
          commands: [{ ".*": [{ allow: [] }] }],
        });
      const program = withEvaluationTools(`
        const hidden = "../../../guide/SKILL.md";
        for (const path of [hidden, "../../run-2/cwd/input.txt", "../../../b/run-1/sessions/session.txt"]) {
          await assert.rejects(run("read", { path }), /Access (denied|requires confirmation):/);
          const result = await run("bash", { command: "cat -- " + path });
          assert.equal(result.isError, true);
        }
        const path = "../guide/SKILL.md";
        const cat = await run("bash", { command: "cat -- " + path });
        assert.equal(Boolean(cat.isError), ${!withGuide});
        if (${withGuide}) {
          assert.equal(cat.content[0].text.trim(), "trial guide");
          assert.equal((await run("read", { path })).content[0].text.trim(), "trial guide");
        } else {
          await assert.rejects(run("read", { path }), /Access (denied|requires confirmation):/);
        }
      `);
      const result = runEvaluationTools(policy, { program, withGuide });
      assert.equal(result.child.status, 0, result.child.stderr);
      assert.equal(result.ready, true);
      assert.equal(result.outside, "seed");
    }, 20_000);
  }

  const ticket = Bun.which("ticket");
  it.skipIf(!ticket)(
    "creates and lists tickets only in the writable trial store",
    () => {
      const program = withEvaluationTools(`
      const { resolve, join } = await import("node:path");
      const quote = path => "'" + path.replaceAll("'", "'\\\\''") + "'";
      const cwd = process.cwd();
      const home = resolve(cwd, "../../../home");
      const ticketHome = join(cwd, ".ticket-home");
      const guardEnv = 'test "$HOME" = ' + quote(home)
        + ' && test "$TICKET_HOME" = ' + quote(ticketHome) + ' || exit 1; ';
      const executable = quote(${JSON.stringify(ticket)});
      const project = " --project evaluation-fixture --json";
      const create = await run("bash", {
        command: guardEnv + executable + " create " + quote('{"title":"trial-only ticket"}') + project,
      });
      assert(!create.isError, create.content[0].text);
      const created = JSON.parse(create.content[0].text);
      assert.equal(created.path, join(ticketHome, ".agents/tickets/evaluation-fixture", created.id + ".md"));
      const list = await run("bash", { command: guardEnv + executable + " list" + project });
      assert(!list.isError, list.content[0].text);
      assert.deepEqual(JSON.parse(list.content[0].text), [created]);
    `);
      const result = runEvaluationTools(guardedPolicy, { program });
      assert.equal(result.child.status, 0, result.child.stderr);
      assert.equal(result.ready, true);
      assert.equal(result.outside, "seed");
    },
    20_000,
  );

  it.skipIf(!ticket)(
    "registers only ticket_create and confines the real CLI to the trial store",
    () => {
      const program = withEvaluationTools(`
        const { readdirSync, renameSync, symlinkSync } = await import("node:fs");
        const { join, resolve } = await import("node:path");
        const project = "dotfiles";
        const input = { title: "Trial only", body: "Do not run $(touch unexpected)", project };
        const result = await run("ticket_create", input);
        assert(!result.isError, result.content[0].text);
        const home = process.env.TICKET_HOME;
        const store = join(home, ".agents", "tickets", project);
        const [file] = readdirSync(store);
        assert.match(result.content[0].text, /created [0-9]{8}-[0-9]{6}/);
        assert(result.content[0].text.includes(join(store, file)));
        assert(readFileSync(join(store, file), "utf8").includes(input.body));
        await assert.rejects(run("ticket_create", { ...input, project: "../../outside" }), /Invalid ticket project/);
        renameSync(home, home + "-saved");
        const outside = resolve("../../../home");
        symlinkSync(outside, home);
        await assert.rejects(run("ticket_create", input), /Invalid evaluation ticket home/);
        assert.deepEqual(readdirSync(join(outside, ".agents", "tickets")), ["evaluation-fixture"]);
      `);
      const result = runEvaluationTools(guardedPolicy, { program, ticketTool: ticket! });
      assert.equal(result.child.status, 0, result.child.stderr);
      assert.equal(result.ready, true);
      assert.equal(result.outside, "seed");
    },
    20_000,
  );

  it("does not confirm readiness when the baseline is visible", () => {
    const result = runEvaluationTools(guardedPolicy, { maskBaseline: false });
    assert.notEqual(result.child.status, 0);
    assert.equal(result.ready, false);
    assert.equal(result.failed, true);
    assert.match(result.child.stderr, /Evaluation trial read boundary did not hold: .*\/b/);
  }, 20_000);

  it("selects the evaluation tools in the offline pi registry", () => {
    const result = runEvaluationTools(guardedPolicy, { program: registryScript });
    assert.equal(result.child.status, 0, result.child.stderr);
    assert.equal(result.ready, true);
  }, 20_000);

  it.skipIf(!ticket)(
    "keeps ticket_create active with the four guarded tools in the offline registry",
    () => {
      const result = runEvaluationTools(guardedPolicy, {
        program: registryScript,
        ticketTool: ticket!,
      });
      assert.equal(result.child.status, 0, result.child.stderr);
      assert.equal(result.ready, true);
    },
    20_000,
  );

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
