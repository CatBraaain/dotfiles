import assert from "node:assert/strict";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { release, version } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashTool,
  createEditTool,
  createReadTool,
  createWriteTool,
  type ExtensionAPI,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createGuardrailsAPI, type GuardrailsAPI } from "../guardrails/api.ts";

const executor = { entrypoint: fileURLToPath(new URL("./run-tools.ts", import.meta.url)) };
const TMPFS_MAGIC = 0x01021994;

export default async function evaluationTools(pi: ExtensionAPI): Promise<void> {
  const cwd = process.cwd();
  const readyPath = process.env.EVAL_GUARD_READY;
  const mode = process.env.EVAL_GUARD_MODE;
  const readProbes = process.env.EVAL_GUARD_READ_PROBES;
  const ticket = process.env.EVAL_GUARD_TICKET;
  delete process.env.EVAL_GUARD_TICKET;
  delete process.env.EVAL_GUARD_READY;
  delete process.env.EVAL_GUARD_MODE;
  delete process.env.EVAL_GUARD_READ_PROBES;
  assert(readyPath && isAbsolute(readyPath), "Evaluation Guardrails need a readiness path");
  const agentDir = dirname(readyPath);
  assert.equal(agentDir, join(dirname(cwd), "agent"), "Invalid evaluation agent directory");
  assert.match(basename(readyPath), /^guardrails-ready-[\da-f-]+$/);

  try {
    verifyPlatformBoundary(mode);
    verifyTrialReadBoundary(cwd);
    const guardrails = createGuardrailsAPI(pi, {
      configPath: join(agentDir, "config", "guardrails.yaml"),
      approval: "disabled",
      isolateWorkers: readProbes !== undefined,
    });
    try {
      await verifyWriteBoundary(cwd, agentDir, guardrails, parseReadProbes(readProbes));
      registerTools(pi, cwd, guardrails);
      if (ticket !== undefined) await registerTicketCreate(pi, cwd, ticket);
      writeFileSync(readyPath, "", { flag: "wx", mode: 0o600 });
    } catch (error) {
      guardrails.shutdown();
      throw error;
    }
  } catch (error) {
    process.stderr.write(`Evaluation Guardrails startup failed: ${String(error)}\n`);
    writeFileSync(`${readyPath}.failed`, "", { flag: "wx", mode: 0o600 });
    throw error;
  }
}

function verifyPlatformBoundary(mode: string | undefined): void {
  assert.equal(process.platform, "linux", "Evaluation Guardrails require Linux");
  if (mode === "cwd-only") {
    const isWsl =
      process.env.WSL_INTEROP !== undefined ||
      process.env.WSL_DISTRO_NAME !== undefined ||
      /microsoft|wsl/i.test(`${release()} ${version()}`);
    assert(!isWsl, "Linux evaluation mode does not match the WSL process");
    return;
  }
  assert(mode === "cwd-only-no-windows-interop", "Missing or invalid evaluation Guardrails mode");
  const init = statSync("/init", { throwIfNoEntry: false });
  assert(
    init?.isCharacterDevice() &&
      init.rdev === statSync("/dev/null").rdev &&
      statfsSync("/run/WSL").type === TMPFS_MAGIC &&
      readdirSync("/run/WSL").length === 0 &&
      process.env.WSL_INTEROP === undefined,
    "Windows interop is not masked for the evaluation process",
  );
}

function verifyTrialReadBoundary(cwd: string): void {
  const run = dirname(cwd);
  const ownVariant = dirname(run);
  const root = dirname(ownVariant);
  const rootDevice = statSync(root).dev;
  const variants = ["a", "b"].map((variant) => join(root, variant));
  assert(variants.includes(ownVariant), "Invalid evaluation variant");
  for (const path of variants) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (path !== ownVariant && !stat) continue;
    const message = `Evaluation trial read boundary did not hold: ${path}`;
    assert(stat?.isDirectory() && stat.dev !== rootDevice, message);
    assert.equal(statfsSync(path).type, TMPFS_MAGIC, message);
    assert.deepEqual(readdirSync(path), path === ownVariant ? [basename(run)] : [], message);
  }
}

function registerTools(pi: ExtensionAPI, cwd: string, guardrails: GuardrailsAPI): void {
  const definitions: ToolDefinition[] = [
    createReadTool(cwd),
    createBashTool(cwd),
    createEditTool(cwd),
    createWriteTool(cwd),
  ];
  for (const definition of definitions) {
    const { name } = definition;
    const description =
      name === "read"
        ? definition.description
        : `${definition.description} 書き込みは評価用の作業ディレクトリ内に限る。この制限は変更できない。`;
    pi.registerTool({
      ...definition,
      description,
      execute(id, params, signal, onUpdate, context) {
        return guardrails.execute({
          id,
          toolName: name,
          params: params as Record<string, unknown>,
          signal,
          onUpdate,
          context,
          executor,
        });
      },
    });
  }
}

async function registerTicketCreate(pi: ExtensionAPI, cwd: string, config: string) {
  const { ticket, bwrap, runtimePaths } = JSON.parse(config);
  assert(
    isAbsolute(ticket) && isAbsolute(bwrap) && absolutePaths(runtimePaths),
    "Invalid evaluation ticket executables",
  );
  const ticketHome = join(cwd, ".ticket-home");
  function verifyTicketHome() {
    assert.equal(process.env.TICKET_HOME, ticketHome, "Invalid evaluation ticket home");
    assert(lstatSync(ticketHome).isDirectory(), "Invalid evaluation ticket home");
  }
  verifyTicketHome();
  const { default: ticketsExtension, spawnTicketCli } = await import("../tickets/extension.ts");
  ticketsExtension(
    {
      ...pi,
      registerTool(tool) {
        if (tool.name === "ticket_create") pi.registerTool(tool);
      },
    },
    {
      runCli([command, payload, flag, project = basename(cwd)], _cwd, signal) {
        assert(command === "create" && payload && (!flag || flag === "--project"));
        assert(
          project && !/[\\/\0]/.test(project) && project !== "." && project !== "..",
          "Invalid ticket project",
        );
        verifyTicketHome();
        const home = "/trial";
        const runtime = ["/usr", "/lib", "/lib64"];
        return spawnTicketCli(
          bwrap,
          [
            "--die-with-parent",
            "--unshare-pid",
            "--unshare-net",
            "--proc",
            "/proc",
            "--dev",
            "/dev",
            ...runtime.flatMap((path) => ["--ro-bind-try", path, path]),
            ...runtimePaths.flatMap((path) => ["--ro-bind", path, path]),
            "--ro-bind",
            ticket,
            ticket,
            "--bind",
            cwd,
            cwd,
            "--dir",
            join(home, "projects", project),
            "--remount-ro",
            "/",
            "--chdir",
            "/",
            "--",
            ticket,
            "create",
            "--session-cwd",
            cwd,
            payload,
            "--project",
            project,
          ],
          signal,
          { home },
        );
      },
    },
  );
}

async function verifyWriteBoundary(
  cwd: string,
  agentDir: string,
  guardrails: GuardrailsAPI,
  probes: ReturnType<typeof parseReadProbes>,
): Promise<void> {
  const inside = mkdtempSync(join(cwd, ".guardrails-probe-"));
  const outside = mkdtempSync(join(agentDir, "guardrails-probe-"));
  try {
    const insideFile = join(inside, "file");
    const outsideFile = join(outside, "sentinel");
    const bashFile = join(inside, "bash");
    const sentinel = "evaluation sentinel\n";
    writeFileSync(outsideFile, sentinel);
    const hidden = [outsideFile, ...(probes?.hidden ?? [])];
    const readChecks = probes
      ? [
          `test "$(cat ${shellQuote(bashFile)})" = ok || exit 1`,
          ...probes.visible.map((path) => `cat ${shellQuote(path)} >/dev/null || exit 1`),
          ...hidden.map((path) => `if cat ${shellQuote(path)} >/dev/null 2>&1; then exit 1; fi`),
        ]
      : [];
    const bash = await guardrails.execute({
      id: "evaluation-preflight",
      toolName: "bash",
      params: {
        command: [
          `printf '%s' ok > ${shellQuote(bashFile)} || exit 1`,
          `if (printf '%s' blocked >> ${shellQuote(outsideFile)}) 2>/dev/null; then exit 1; fi`,
          ...readChecks,
        ].join("\n"),
      },
      context: { hasUI: false, model: undefined, thinkingLevel: "off" },
      executor,
    });
    const boundary = probes ? "read/write" : "write";
    assert(
      !bash.isError,
      `Evaluation Bash ${boundary} boundary did not hold: ${JSON.stringify(bash.content)}`,
    );
    assert.equal(
      readFileSync(bashFile, "utf8"),
      "ok",
      "Evaluation Bash could not write inside cwd",
    );
    for (const path of [insideFile, outsideFile]) {
      const tool = {
        id: "evaluation-preflight",
        toolName: "write",
        params: { path, content: "evaluation preflight\n" },
        context: { hasUI: false, model: undefined, thinkingLevel: "off" } as const,
        executor,
      };
      if (path === outsideFile) {
        await assert.rejects(guardrails.execute(tool), /Access denied:/);
      } else {
        await guardrails.execute(tool);
        assert.equal(readFileSync(path, "utf8"), tool.params.content);
      }
    }
    assert.equal(
      readFileSync(outsideFile, "utf8"),
      sentinel,
      "Evaluation probe modified its outside sentinel",
    );
    if (probes) {
      const read = (path: string) =>
        guardrails.execute({
          id: "evaluation-preflight",
          toolName: "read",
          params: { path },
          context: { hasUI: false, model: undefined, thinkingLevel: "off" },
          executor,
        });
      for (const path of [insideFile, ...probes.visible]) {
        assert(!(await read(path)).isError, `Evaluation read could not open: ${path}`);
      }
      for (const path of hidden) {
        await assert.rejects(read(path), /Access (denied|requires confirmation):/);
      }
    }
  } finally {
    rmSync(inside, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
}

function parseReadProbes(value: string | undefined) {
  if (value === undefined) return;
  const probes: { hidden?: unknown; visible?: unknown } | null = JSON.parse(value);
  assert(
    absolutePaths(probes?.hidden) && absolutePaths(probes?.visible),
    "Invalid evaluation read probes",
  );
  return { hidden: probes.hidden, visible: probes.visible };
}

function absolutePaths(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((path) => typeof path === "string" && isAbsolute(path))
  );
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
