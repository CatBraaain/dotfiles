import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, it } from "bun:test";

const TEMP_ROOT = "/tmp/work/dotfiles/remove-dispatch-artifacts";
const CLI = join(import.meta.dir, "main.ts");
const DISPATCHER = "ticket_dispatch_all";
const TIMEOUT_MS = 20_000;
const FIXED_PROMPT = readFileSync(join(import.meta.dir, "../dispatch-prompt.md"), "utf8");

function expectedPrompt(id: string): string {
  return FIXED_PROMPT.split("{{ TICKET_ID }}").join(id);
}

function isolatedTmux(socket: string, args: string[], env = process.env) {
  return spawnSync("tmux", ["-S", socket, ...args], {
    encoding: "utf8",
    env,
    timeout: TIMEOUT_MS,
  });
}

function piName(project: string, id: string): string {
  return `handle_${Buffer.from(project).toString("hex")}_${id.replaceAll(".", "_")}`;
}

function setup(project = "project", recordByProject = false) {
  mkdirSync(TEMP_ROOT, { recursive: true });
  const root = mkdtempSync(join(TEMP_ROOT, "ticket-dispatch-e2e-"));
  const home = join(root, "home");
  const cwd = join(home, "projects", project);
  const store = join(home, ".agents", "tickets", project);
  const bin = join(root, "stub-bin");
  const records = join(root, "records");
  const runtime = join(root, "runtime");
  const agent = join(root, "agent dir");
  const sessions = join(root, "sessions");
  const socket = join(runtime, "pi-tmux", "isolated.sock");
  for (const dir of [cwd, store, bin, records, join(runtime, "pi-tmux"), agent])
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  const configDir = join(home, ".config", "tmux");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "pi.conf"), "set -g exit-empty off\n");
  const stub = join(root, "stub.ts");
  writeFileSync(
    stub,
    `import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--") throw new Error("Expected one pi prompt");
const id = process.env.TICKET_DISPATCH_ID;
if (!id) throw new Error("ticket ID is missing");
const project = process.env.TICKET_DISPATCH_PROJECT;
if (!project) throw new Error("project is missing");
const recordDir = ${recordByProject} ? join(${JSON.stringify(records)}, project) : ${JSON.stringify(records)};
mkdirSync(recordDir, { recursive: true });
appendFileSync(join(${JSON.stringify(records)}, "launches"), (${recordByProject} ? project + "/" : "") + id + "\\n");
writeFileSync(join(recordDir, id + ".pid"), String(process.pid));
writeFileSync(join(recordDir, id + ".json"), JSON.stringify({ args, cwd: process.cwd() }));
if (process.env.STUB_WAIT === "1" || process.env.STUB_HOLD_ID === id) await Bun.sleep(60000);
if (id !== "20260101-000002") {
  const store = join(${JSON.stringify(home)}, ".agents", "tickets", project);
  const path = join(store, id + ".md");
  const status = id === "20260101-000003" ? "cancelled" : "closed";
  const ticket = readFileSync(path, "utf8");
  if (ticket.startsWith("---\\nstatus: locked\\n")) process.exit(0);
  writeFileSync(path, ticket.replace("status: open", "status: " + status));
  await Bun.sleep(60000);
}
`,
  );
  writeFileSync(
    join(bin, "pi"),
    `#!/bin/sh\nexec ${Bun.$.escape(process.execPath)} ${Bun.$.escape(stub)} -- "$@"\n`,
  );
  chmodSync(join(bin, "pi"), 0o755);
  const mux = join(import.meta.dir, "../../../../.local/cli.exact/pi-mux/src/main.ts");
  writeFileSync(
    join(bin, "pi-mux"),
    `#!/bin/sh\nexec ${Bun.$.escape(process.execPath)} ${Bun.$.escape(mux)} "$@"\n`,
    { mode: 0o700 },
  );
  const env = {
    ...process.env,
    HOME: home,
    SHELL: "/bin/sh",
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    PI_TMUX_SOCKET: socket,
    TICKET_TEST_TICK_MS: "50",
    XDG_RUNTIME_DIR: runtime,
    PI_CODING_AGENT_DIR: agent,
    PI_CODING_AGENT_SESSION_DIR: sessions,
  };
  return { root, home, cwd, project, store, socket, records, sessions, env };
}

type Fixture = ReturnType<typeof setup>;

function writeTicket(store: string, id: string, status: string) {
  writeFileSync(join(store, `${id}.md`), `---\nstatus: ${status}\n---\n\n# ${id}\n`);
}

function startServer(fixture: Fixture, env: NodeJS.ProcessEnv = fixture.env) {
  const started = isolatedTmux(
    fixture.socket,
    [
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-s",
      piName(fixture.project, "20260101-000001.v1_extra"),
      "-c",
      fixture.cwd,
      "sleep 60",
    ],
    env,
  );
  assert.equal(started.status, 0, started.stderr);
  assert.equal(
    isolatedTmux(fixture.socket, ["set-option", "-g", "default-shell", "/bin/sh"]).status,
    0,
  );
}

function cliCommand(): string[] {
  return process.env.TICKET_DISPATCH_BIN
    ? [process.env.TICKET_DISPATCH_BIN]
    : [process.execPath, CLI];
}

function cli(
  fixture: Fixture,
  args: string[],
  cwd = fixture.cwd,
  env: NodeJS.ProcessEnv = fixture.env,
) {
  const command = cliCommand();
  return spawnSync(command[0]!, [...command.slice(1), ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 5000,
  });
}

async function waitFor(condition: () => boolean, description: string) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!condition() && Date.now() < deadline) await Bun.sleep(20);
  assert.ok(condition(), description);
}

async function stopAfterLog(fixture: Fixture, message: string) {
  await waitDispatchLog(fixture, DISPATCHER, message);
  const stopped = cli(fixture, ["dispatch", "stop"], fixture.root);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(stopped.stdout, `dispatcher stopped: ${DISPATCHER}\n`);
  assert.notEqual(isolatedTmux(fixture.socket, ["has-session", "-t", `=${DISPATCHER}`]).status, 0);
}

async function waitForWorkerExit(fixture: Fixture) {
  await waitFor(
    () => isolatedTmux(fixture.socket, ["has-session", "-t", `=${DISPATCHER}`]).status !== 0,
    "dispatcher session survived a fatal error",
  );
}

async function waitForInventoryChecks(log: string, count: number) {
  const path = log + ".inventory";
  await waitFor(() => existsSync(path) && statSync(path).size >= count, "inventory checks stopped");
}

function inspectionStub(
  fixture: Fixture,
  options: {
    failOnce?: boolean;
    pausePreflight?: string;
    changingTicket?: { id: string; close?: true };
  } = {},
) {
  const inspectLog = join(fixture.records, "inspections");
  const stub = join(fixture.root, "mux-stub.ts");
  writeFileSync(
    stub,
    `import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const [command, mode, ...args] = process.argv.slice(2);
const log = ${JSON.stringify(inspectLog)};
const failure = ${JSON.stringify(options.failOnce ?? false)};
const pausePreflight = ${JSON.stringify(options.pausePreflight ?? null)};
const changingTicket = ${JSON.stringify(options.changingTicket ? join(fixture.store, `${options.changingTicket.id}.md`) : null)};
const answer = (value) => console.log(JSON.stringify(value));
assert.equal(command, "inspect");
assert.equal(process.env.XDG_RUNTIME_DIR, ${JSON.stringify(fixture.env.XDG_RUNTIME_DIR)});
assert.equal(process.env.PI_CODING_AGENT_DIR, ${JSON.stringify(fixture.env.PI_CODING_AGENT_DIR)});
function delegate(mode, args) {
  const delegated = spawnSync(${JSON.stringify(process.execPath)}, [${JSON.stringify(join(import.meta.dir, "../../../../.local/cli.exact/pi-mux/src/main.ts"))}, command, mode, ...args], { stdio: "inherit" });
  process.exit(delegated.status ?? 1);
}
const lifecycle = ["--dispatch-target", "--dispatch-open-ticket", "--dispatch-inventory", "--dispatch-status", "--create-dispatch-worker", "--stop-dispatch-worker"];
if (mode === "--dispatch-inventory") appendFileSync(log + ".inventory", "x");
if (lifecycle.includes(mode)) delegate(mode, args);
if (mode !== "--dispatch-ticket") {
  assert.equal(args.length, 0);
  const alreadyProbed = existsSync(log) && readFileSync(log, "utf8").includes("preflight " + mode + "\\n");
  appendFileSync(log, "preflight " + mode + "\\n");
  while (pausePreflight && existsSync(${JSON.stringify(fixture.root)}) && !existsSync(pausePreflight))
    await Bun.sleep(10);
  if (mode === "present") answer({ state: "present" });
  else if (mode === "failed") process.exitCode = 1;
  else {
    if (changingTicket && !alreadyProbed) {
      const content = readFileSync(changingTicket, "utf8");
      const nextContent = ${options.changingTicket?.close ?? false} ? content.replace("status: locked", "status: closed") : content;
      const replacement = changingTicket + ".tmp";
      writeFileSync(replacement, nextContent);
      renameSync(replacement, changingTicket);
    }
    answer({ state: "absent", file: null });
  }
} else {
  assert.equal(args.length, 7);
  const [ownerId, socket, project, ticketId, name, cwd, prompt] = args;
  const attempted = existsSync(log) && readFileSync(log, "utf8").includes("atomic " + ownerId + "\\n");
  appendFileSync(log, "atomic " + ownerId + "\\n");
  assert.equal(socket, process.env.PI_TMUX_SOCKET);
  assert.equal(project, ${JSON.stringify(fixture.project)});
  assert.equal(cwd, ${JSON.stringify(fixture.cwd)});
  assert.equal(name, ${JSON.stringify(piName(fixture.project, ""))} + ticketId.replaceAll(".", "_"));
  assert.ok(prompt.endsWith("\\n"));
  if (ownerId === "arrived") answer({ state: "present" });
  else if (failure && !attempted) {
    console.error("temporary mux failure");
    process.exitCode = 1;
  } else {
    delegate("--dispatch-open-ticket", [socket, project, ticketId, name, cwd, prompt]);
  }
}
`,
  );
  writeFileSync(
    join(fixture.root, "stub-bin", "pi-mux"),
    `#!/bin/sh\nexec ${Bun.$.escape(process.execPath)} ${Bun.$.escape(stub)} "$@"\n`,
    { mode: 0o700 },
  );
  return inspectLog;
}

function lockedTicket(id: string): string {
  return `---\nstatus: locked\n---\n\n# ${id}\n`;
}

function lockHistoryRecords(cwd: string, ticketPath: string, ownerId: string, hour = "10") {
  const ticketId = basename(ticketPath, ".md");
  const project = basename(dirname(ticketPath));
  const toolCallId = `call-${ownerId}`;
  return [
    { type: "session", id: ownerId, cwd, timestamp: `2026-11-23T${hour}:00:00.000Z` },
    {
      type: "message",
      id: "call",
      parentId: null,
      timestamp: `2026-11-23T${hour}:00:01.000Z`,
      message: {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: toolCallId,
            name: "ticket_set",
            arguments: { selector: ticketId, project, status: "locked" },
          },
        ],
      },
    },
    {
      type: "message",
      id: "result",
      parentId: "call",
      timestamp: `2026-11-23T${hour}:00:02.000Z`,
      message: {
        role: "toolResult",
        toolCallId,
        toolName: "ticket_set",
        isError: false,
        content: [
          {
            type: "text",
            text: `updated ${ticketId}\nstatus: locked\nafter: null\npath: ${ticketPath}`,
          },
        ],
      },
    },
  ];
}

function jsonl(entries: readonly object[]): string {
  return entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

function writeLockHistory(file: string, cwd: string, ticketPath: string, ownerId: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, jsonl(lockHistoryRecords(cwd, ticketPath, ownerId)));
}

function seedLockedTicket(
  fixture: Fixture,
  id: string,
  ownerId: string,
  cwd = fixture.cwd,
): string {
  const ticketPath = join(fixture.store, `${id}.md`);
  const file = join(fixture.sessions, "archive", `${ownerId}.jsonl`);
  writeFileSync(ticketPath, lockedTicket(id));
  writeLockHistory(file, cwd, ticketPath, ownerId);
  return file;
}

describe("ticket dispatch with real pi-mux", () => {
  it(
    "starts a cold worker and launches a locked ticket on its initialized server",
    async () => {
      const fixture = setup();
      const id = "20261123-100001";
      try {
        seedLockedTicket(fixture, id, randomUUID());
        assert.equal(existsSync(fixture.socket), false);
        const start = cli(fixture, ["dispatch", "start", "--status", "locked"]);
        assert.equal(start.status, 0, start.stderr);
        await waitFor(
          () => existsSync(join(fixture.records, id + ".json")),
          "locked ticket did not launch",
        );
        await stopAfterLog(fixture, `incomplete ${fixture.project}/${id} status=locked`);
        assert.equal(readFileSync(join(fixture.records, "launches"), "utf8"), id + "\n");
      } finally {
        isolatedTmux(fixture.socket, ["kill-server"]);
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it.each(["custom", "unset", "empty", "project"] as const)(
    "uses the caller or project session settings instead of the tmux global (%s)",
    async (rootMode) => {
      const fixture = setup();
      try {
        const workspace = fixture.cwd;
        const projectSettings = join(workspace, ".pi", "settings.json");
        const { PI_CODING_AGENT_DIR: agent, XDG_RUNTIME_DIR, PATH } = fixture.env;
        const env: NodeJS.ProcessEnv = {
          HOME: fixture.home,
          LANG: "C.UTF-8",
          SHELL: "/bin/sh",
          PATH,
          XDG_RUNTIME_DIR,
          PI_CODING_AGENT_DIR: agent,
          PI_TMUX_SOCKET: fixture.socket,
          TICKET_TEST_TICK_MS: fixture.env.TICKET_TEST_TICK_MS,
        };
        const sessionDirKey = "PI_CODING_AGENT_SESSION_DIR";
        const staleRoot = join(fixture.root, "stale sessions");
        const settingsRoot = join(fixture.root, "settings sessions");
        const customRoot = join(fixture.root, "caller's $sessions;");
        if (rootMode === "custom" || rootMode === "empty")
          env[sessionDirKey] = rootMode === "custom" ? customRoot : "";
        const expectedRoot =
          rootMode === "custom" || rootMode === "project" ? customRoot : settingsRoot;
        for (const root of [staleRoot, settingsRoot, customRoot]) mkdirSync(root);
        writeFileSync(join(agent, "settings.json"), JSON.stringify({ sessionDir: settingsRoot }));
        if (rootMode === "project") {
          mkdirSync(join(workspace, ".pi"), { recursive: true });
          writeFileSync(projectSettings, JSON.stringify({ sessionDir: expectedRoot }));
        }
        mkdirSync(join(agent, "pi-tmux"), { mode: 0o700 });
        for (const extension of ["guardrails", "tickets"]) {
          const directory = join(agent, "extensions", extension);
          mkdirSync(directory, { recursive: true });
          writeFileSync(join(directory, "index.ts"), "export default function () {}\n");
        }

        const muxCommand = join(fixture.root, "stub-bin", "pi-mux");
        startServer(fixture, { ...env, [sessionDirKey]: staleRoot });
        const initialized = isolatedTmux(
          fixture.socket,
          ["set-option", "-g", "@pi-mux-generation", randomUUID()],
          env,
        );
        assert.equal(initialized.status, 0, initialized.stderr);

        const createArgs = [
          "create",
          "--json",
          JSON.stringify({ title: "Saved owner", status: "locked" }),
        ];
        const created = cli(fixture, createArgs, fixture.cwd, env);
        assert.equal(created.status, 0, created.stderr);
        const { id, path: ticketPath } = JSON.parse(created.stdout);
        const ownerId = randomUUID();
        const ownerFile = join(expectedRoot, "owner.jsonl");
        const original = lockedTicket(id);
        writeFileSync(ticketPath, original);
        writeLockHistory(ownerFile, workspace, ticketPath, ownerId);

        const reportId = randomUUID();
        const capture = join(fixture.records, "launch.json");
        writeFileSync(
          join(fixture.root, "stub.ts"),
          `import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const override = process.env.PI_CODING_AGENT_SESSION_DIR;
const settingsPath = join(process.cwd(), ".pi", "settings.json");
const settings = JSON.parse(readFileSync(existsSync(settingsPath) ? settingsPath : join(process.env.PI_CODING_AGENT_DIR, "settings.json"), "utf8"));
const root = override || settings.sessionDir;
const timestamp = new Date().toISOString();
writeFileSync(join(root, "report.jsonl"), [
  JSON.stringify({ type: "session", id: ${JSON.stringify(reportId)}, cwd: process.cwd(), timestamp }),
  "",
].join("\\n"));
const capture = ${JSON.stringify(capture)};
writeFileSync(capture + ".tmp", JSON.stringify({ override: override ?? null, args: process.argv.slice(2), legacyMode: process.env.TICKET_DISPATCH_INSPECTION ?? null }));
renameSync(capture + ".tmp", capture);
`,
        );

        const statuses =
          rootMode === "unset"
            ? ["--status", "open", "--status", "locked"]
            : ["--status", "locked"];
        const started = cli(fixture, ["dispatch", "start", ...statuses], fixture.cwd, env);
        assert.equal(started.status, 0, started.stderr);
        await waitFor(() => existsSync(capture), "real pi-mux did not launch pi");
        await stopAfterLog(fixture, `incomplete ${fixture.project}/${id} status=locked`);
        const template = readFileSync(
          join(import.meta.dir, "../dispatch-locked-prompt.md"),
          "utf8",
        );
        assert.deepEqual(JSON.parse(readFileSync(capture, "utf8")), {
          override: env[sessionDirKey] ?? null,
          legacyMode: null,
          args: [
            "--",
            template.replace(
              "{{ ASSIGNMENT }}",
              JSON.stringify({
                project: fixture.project,
                ticketId: id,
                ownerId,
                ownerSessionFile: ownerFile,
              }),
            ),
          ],
        });
        assert.equal(readFileSync(ticketPath, "utf8"), original);
        assert.deepEqual(readdirSync(staleRoot), []);
        const serverEnv = isolatedTmux(
          fixture.socket,
          ["show-environment", "-g", sessionDirKey],
          env,
        );
        assert.equal(serverEnv.status, 0, serverEnv.stderr);
        assert.equal(serverEnv.stdout.trimEnd(), `${sessionDirKey}=${staleRoot}`);

        const history = spawnSync(muxCommand, ["list", "--all", "--cwd", workspace, "--json"], {
          cwd: workspace,
          env,
          encoding: "utf8",
          timeout: 5000,
        });
        assert.equal(history.status, 0, history.stderr);
        const report = JSON.parse(history.stdout).find(
          (entry: { id: string }) => entry.id === reportId,
        );
        assert.equal(report?.file, join(expectedRoot, "report.jsonl"));
      } finally {
        isolatedTmux(fixture.socket, ["kill-server"]);
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );
});

describe("ticket dispatch real tmux", () => {
  it(
    "launches the locked prompt only through the final mux command and leaves tickets unchanged",
    async () => {
      const fixture = setup();
      try {
        startServer(fixture, {
          ...fixture.env,
          XDG_RUNTIME_DIR: fixture.root,
          PI_CODING_AGENT_DIR: fixture.root,
        });
        const inspectLog = inspectionStub(fixture);
        const absent = "20261123-100001";
        const tickets = [
          [absent, "departed"],
          ["20261123-100002", "present"],
          ["20261123-100003", "failed"],
          ["20261123-100004", "arrived"],
        ] as const;
        const history = new Map(
          tickets.map(([id, owner]) => [id, seedLockedTicket(fixture, id, owner)]),
        );
        writeTicket(fixture.store, "20261123-100005", "locked");
        writeTicket(fixture.store, "20260101-000001", "open");
        const started = cli(fixture, ["dispatch", "start", "--status", "locked", "--max", "1"]);
        assert.equal(started.status, 0, started.stderr);
        const report = join(fixture.records, `${absent}.json`);
        await waitFor(() => existsSync(report), "locked worker did not start");
        await waitFor(
          () => readFileSync(inspectLog, "utf8").split("atomic arrived\n").length >= 3,
          "locked launch was not retried",
        );
        await stopAfterLog(fixture, `incomplete ${fixture.project}/${absent} status=locked`);
        const record = JSON.parse(readFileSync(report, "utf8"));
        const template = readFileSync(
          join(import.meta.dir, "../dispatch-locked-prompt.md"),
          "utf8",
        );
        assert.deepEqual(record.args, [
          "--",
          template.replace(
            "{{ ASSIGNMENT }}",
            JSON.stringify({
              project: fixture.project,
              ticketId: absent,
              ownerId: "departed",
              ownerSessionFile: history.get(absent),
            }),
          ),
        ]);
        assert.equal(record.cwd, fixture.cwd);
        assert.equal(readFileSync(join(fixture.records, "launches"), "utf8"), `${absent}\n`);
        assert.deepEqual(
          readFileSync(inspectLog, "utf8")
            .trimEnd()
            .split("\n")
            .filter((line) => line.startsWith("atomic ")),
          ["atomic departed", "atomic arrived", "atomic arrived"],
        );
        for (const [id] of tickets)
          assert.equal(readFileSync(join(fixture.store, `${id}.md`), "utf8"), lockedTicket(id));
      } finally {
        isolatedTmux(fixture.socket, ["kill-server"]);
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );
  it(
    "does not block dispatch one on the same socket during a locked probe",
    async () => {
      const fixture = setup("project", true);
      const gate = join(fixture.root, "resume-inspect");
      try {
        startServer(fixture);
        const inspectLog = inspectionStub(fixture, { pausePreflight: gate });
        const lockedId = "20261123-100001";
        seedLockedTicket(fixture, lockedId, "departed");

        const other = "other";
        const openId = "20261123-100002";
        const otherStore = join(fixture.home, ".agents", "tickets", other);
        mkdirSync(otherStore, { recursive: true });
        mkdirSync(join(fixture.home, "projects", other), { recursive: true });
        writeTicket(otherStore, openId, "open");

        const started = cli(fixture, ["dispatch", "start", "--status", "locked"]);
        assert.equal(started.status, 0, started.stderr);
        await waitFor(() => existsSync(inspectLog), "locked probe did not begin");

        const manual = cli(fixture, ["dispatch", "one", "--project", other, openId]);
        assert.equal(manual.status, 0, manual.stderr);
        await waitFor(
          () => existsSync(join(fixture.records, other, `${openId}.json`)),
          "dispatch one did not launch",
        );
        assert.equal(readFileSync(inspectLog, "utf8"), "preflight departed\n");

        writeFileSync(gate, "");
        await waitFor(
          () => existsSync(join(fixture.records, fixture.project, `${lockedId}.json`)),
          "locked dispatch did not launch",
        );
        await stopAfterLog(fixture, `incomplete ${fixture.project}/${lockedId} status=locked`);
      } finally {
        writeFileSync(gate, "");
        isolatedTmux(fixture.socket, ["kill-server"]);
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it("skips a missing global project and retries a transient launch failure in another", async () => {
    const fixture = setup("調査 project", true);
    try {
      startServer(fixture);
      const probeLog = inspectionStub(fixture, { failOnce: true });
      const id = "20261123-100001.v1";
      const ticket = join(fixture.store, `${id}.md`);
      const original = lockedTicket(id);
      seedLockedTicket(fixture, id, "departed");
      const missingId = "20261123-100000";
      const missingStore = join(fixture.home, ".agents", "tickets", "missing");
      mkdirSync(missingStore, { recursive: true });
      const missingTicket = join(missingStore, `${missingId}.md`);
      writeFileSync(missingTicket, lockedTicket(missingId));
      writeLockHistory(
        join(fixture.sessions, "missing.jsonl"),
        join(fixture.home, "projects", "missing"),
        missingTicket,
        "missing-owner",
      );

      const started = cli(fixture, ["dispatch", "start", "--status", "locked", "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      assert.ok(
        started.stdout.includes(
          `skipped missing: cwd not found: ${join(fixture.home, "projects", "missing")}`,
        ),
      );
      await stopAfterLog(fixture, `incomplete ${fixture.project}/${id} status=locked`);
      assert.equal(
        readFileSync(probeLog, "utf8"),
        "preflight departed\natomic departed\n".repeat(2),
      );
      assert.equal(
        readFileSync(join(fixture.records, "launches"), "utf8"),
        `${fixture.project}/${id}\n`,
      );
      assert.equal(readFileSync(ticket, "utf8"), original);
    } finally {
      isolatedTmux(fixture.socket, ["kill-server"]);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("reruns preflight before atomically launching a replaced ticket with identical contents", async () => {
    const fixture = setup();
    try {
      startServer(fixture);
      const id = "20261123-100001";
      const ticket = join(fixture.store, `${id}.md`);
      const oldFile = seedLockedTicket(fixture, id, "previous");
      const probeLog = inspectionStub(fixture, { changingTicket: { id } });
      const started = cli(fixture, ["dispatch", "start", "--status", "locked"]);
      assert.equal(started.status, 0, started.stderr);
      await stopAfterLog(fixture, `incomplete ${fixture.project}/${id} status=locked`);
      assert.equal(
        readFileSync(probeLog, "utf8"),
        "preflight previous\npreflight previous\natomic previous\n",
      );
      const record = JSON.parse(readFileSync(join(fixture.records, `${id}.json`), "utf8"));
      const assignment = JSON.parse(record.args[1].split("```json\n")[1].split("\n```")[0]);
      assert.equal(assignment.ownerId, "previous");
      assert.equal(assignment.ownerSessionFile, oldFile);
      assert.equal(readFileSync(ticket, "utf8"), lockedTicket(id));
    } finally {
      isolatedTmux(fixture.socket, ["kill-server"]);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it.each(["new-owner", "present"])(
    "uses re-lock history appended during preflight without a ticket write (%s)",
    async (ownerId) => {
      const fixture = setup();
      const gate = join(fixture.root, "resume-inspect");
      try {
        startServer(fixture);
        const id = "20261123-100001";
        const ticket = join(fixture.store, `${id}.md`);
        seedLockedTicket(fixture, id, "previous");
        const original = statSync(ticket, { bigint: true });
        const ownerFile = join(fixture.sessions, `${ownerId}.jsonl`);
        const [header, ...updates] = lockHistoryRecords(fixture.cwd, ticket, ownerId, "11");
        writeFileSync(ownerFile, jsonl([header!]));
        const probeLog = inspectionStub(fixture, { pausePreflight: gate });

        const started = cli(fixture, ["dispatch", "start", "--status", "locked"]);
        assert.equal(started.status, 0, started.stderr);
        await waitFor(() => existsSync(probeLog), "initial owner probe did not begin");
        assert.equal(readFileSync(probeLog, "utf8"), "preflight previous\n");

        appendFileSync(ownerFile, jsonl(updates));
        writeFileSync(gate, "");
        const outcome =
          ownerId === "present"
            ? `skipped ${fixture.project}/${id}: lock owner present`
            : `incomplete ${fixture.project}/${id} status=locked`;
        if (ownerId === "present") {
          await waitFor(
            () => readFileSync(probeLog, "utf8").split("preflight present\n").length >= 3,
            "the new owner was not checked on the next tick",
          );
        }
        await stopAfterLog(fixture, outcome);

        const logs = readFileSync(probeLog, "utf8");
        const recordPath = join(fixture.records, `${id}.json`);
        if (ownerId === "present") {
          assert.match(logs, /^preflight previous\n(?:preflight present\n){2,}$/);
          assert.equal(existsSync(recordPath), false);
        } else {
          assert.equal(logs, "preflight previous\npreflight new-owner\natomic new-owner\n");
          const record = JSON.parse(readFileSync(recordPath, "utf8"));
          const assignment = JSON.parse(record.args[1].split("```json\n")[1].split("\n```")[0]);
          assert.equal(assignment.ownerId, ownerId);
          assert.equal(assignment.ownerSessionFile, ownerFile);
        }
        const unchanged = statSync(ticket, { bigint: true });
        assert.equal(unchanged.ino, original.ino);
        assert.equal(unchanged.ctimeNs, original.ctimeNs);
      } finally {
        writeFileSync(gate, "");
        isolatedTmux(fixture.socket, ["kill-server"]);
        rmSync(fixture.root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it("does not send an atomic launch for a ticket closed after preflight", async () => {
    const fixture = setup();
    try {
      startServer(fixture);
      const id = "20261123-100001";
      seedLockedTicket(fixture, id, "previous");
      const probeLog = inspectionStub(fixture, { changingTicket: { id, close: true } });
      const started = cli(fixture, ["dispatch", "start", "--status", "locked"]);
      assert.equal(started.status, 0, started.stderr);
      await waitForInventoryChecks(probeLog, 4);
      assert.equal(readFileSync(probeLog, "utf8"), "preflight previous\n");
      assert.equal(existsSync(join(fixture.records, "launches")), false);
    } finally {
      isolatedTmux(fixture.socket, ["kill-server"]);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("releases the shared slot on a locked ticket status change without stopping its pi", async () => {
    const fixture = setup();
    const id = "20261123-100001";
    const openId = "20260101-000001";
    const env = { ...fixture.env, STUB_WAIT: "1" };
    try {
      startServer(fixture, env);
      inspectionStub(fixture);
      seedLockedTicket(fixture, id, "departed");
      const started = cli(
        fixture,
        ["dispatch", "start", "--status", "locked", "--status", "open", "--max", "1"],
        fixture.cwd,
        env,
      );
      assert.equal(started.status, 0, started.stderr);

      const lockedRecord = join(fixture.records, `${id}.json`);
      const openRecord = join(fixture.records, `${openId}.json`);
      await waitFor(() => existsSync(lockedRecord), "locked pi did not start");
      const lockedPid = readFileSync(join(fixture.records, `${id}.pid`), "utf8");

      writeTicket(fixture.store, openId, "open");
      const closed = cli(fixture, ["set", id, '{"status":"closed"}'], fixture.cwd, env);
      assert.equal(closed.status, 0, closed.stderr);
      await waitFor(() => existsSync(openRecord), "ticket status did not release the slot");
      const worker = DISPATCHER;
      const openLaunch = `launched ${fixture.project}/${openId} as ${piName(fixture.project, openId)}`;
      await waitDispatchLog(fixture, worker, openLaunch);
      const log = isolatedTmux(fixture.socket, [
        "capture-pane",
        "-p",
        "-J",
        "-t",
        `=${worker}:0.0`,
      ]);
      assert.equal(log.status, 0, log.stderr);
      const lockedReleaseIndex = log.stdout.indexOf(`done ${fixture.project}/${id} status=closed`);
      assert.ok(
        lockedReleaseIndex >= 0 && lockedReleaseIndex < log.stdout.indexOf(openLaunch),
        log.stdout,
      );
      writeTicket(fixture.store, openId, "closed");
      await stopAfterLog(fixture, `done ${fixture.project}/${openId} status=closed`);
      assert.equal(readFileSync(join(fixture.records, "launches"), "utf8"), `${id}\n${openId}\n`);
      const lockedPane = isolatedTmux(fixture.socket, [
        "display-message",
        "-p",
        "-t",
        `=${piName(fixture.project, id)}:0.0`,
        "#{pane_pid}",
      ]);
      assert.equal(lockedPane.status, 0, lockedPane.stderr);
      assert.equal(lockedPane.stdout.trim(), lockedPid);
      const marker = isolatedTmux(fixture.socket, [
        "show-environment",
        "-t",
        `=${piName(fixture.project, id)}`,
        "TICKET_DISPATCH_INSPECTION",
      ]);
      assert.notEqual(marker.status, 0);
    } finally {
      isolatedTmux(fixture.socket, ["kill-server"]);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it("preserves an existing tmux session and does not retry the atomic name collision", async () => {
    const fixture = setup();
    try {
      startServer(fixture);
      const id = "20261123-100001";
      const ticket = join(fixture.store, `${id}.md`);
      const original = lockedTicket(id);
      seedLockedTicket(fixture, id, "departed");
      const probeLog = inspectionStub(fixture);
      const name = piName(fixture.project, id);
      const collision = isolatedTmux(fixture.socket, [
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{session_id}",
        "-s",
        name,
        "sleep 60",
      ]);
      assert.equal(collision.status, 0, collision.stderr);
      const started = cli(fixture, ["dispatch", "start", "--status", "locked"]);
      assert.equal(started.status, 0, started.stderr);
      await waitForInventoryChecks(probeLog, 4);
      await stopAfterLog(fixture, `tmux new-session failed for ${name}`);
      assert.equal(readFileSync(probeLog, "utf8"), "preflight departed\natomic departed\n");
      const live = isolatedTmux(fixture.socket, [
        "list-sessions",
        "-F",
        "#{session_name}:#{session_id}",
      ]);
      assert.ok(live.stdout.split("\n").includes(`${name}:${collision.stdout.trim()}`));
      assert.equal(existsSync(join(fixture.records, "launches")), false);
      assert.equal(readFileSync(ticket, "utf8"), original);
    } finally {
      isolatedTmux(fixture.socket, ["kill-server"]);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it(
    "passes the fixed prompt as one pi argument without creating artifacts",
    async () => {
      const fixture = setup();
      const { root, cwd, store, socket, records } = fixture;
      try {
        writeTicket(store, "20260101-000001.v1", "open");
        writeFileSync(join(cwd, "fix-prompt-template.txt"), "ticket=wrong-cwd-template");
        startServer(fixture);
        const start = cli(fixture, ["dispatch"]);
        assert.equal(start.status, 0, start.stderr);
        await stopAfterLog(fixture, "done project/20260101-000001.v1 status=closed");
        const expected = expectedPrompt("20260101-000001.v1");
        const recorded = JSON.parse(readFileSync(join(records, "20260101-000001.v1.json"), "utf8"));
        assert.ok(expected.endsWith("\n"));
        assert.deepEqual(readdirSync(cwd), ["fix-prompt-template.txt"]);
        assert.deepEqual(recorded, { args: ["--", expected], cwd });
        for (const [key, value] of Object.entries({
          TICKET_DISPATCH_PROJECT: "project",
          TICKET_DISPATCH_ROLE: "pi",
          TICKET_DISPATCH_ID: "20260101-000001.v1",
        })) {
          const metadata = isolatedTmux(socket, [
            "show-environment",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}`,
            key,
          ]);
          assert.equal(metadata.status, 0, metadata.stderr);
          assert.equal(metadata.stdout, `${key}=${value}\n`);
        }
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it.each([
    { action: ["start"], project: "project" },
    { action: ["start"], project: "quoted 'project'" },
    { action: [], project: "quoted 'project'" },
    { action: [], project: "start" },
    { action: [], project: "stop" },
  ])(
    "uses the included store and HOME/projects cwd regardless of Git discovery (%j)",
    async ({ action, project }) => {
      const fixture = setup(project);
      const { root, home, store, socket, records } = fixture;
      const caller = join(root, "caller");
      const projectsDir = join(home, "projects");
      const target = fixture.cwd;
      const env = { ...fixture.env, STUB_WAIT: "1" };
      try {
        mkdirSync(caller);
        mkdirSync(join(projectsDir, "caller"));
        const initialized = spawnSync("git", ["init", "-b", "main", projectsDir], {
          encoding: "utf8",
        });
        assert.equal(initialized.status, 0, initialized.stderr);
        const callerStore = join(fixture.home, ".agents", "tickets", "caller");
        mkdirSync(callerStore);
        writeTicket(callerStore, "wrong", "open");
        writeTicket(store, "20260101-000001.v1", "open");
        startServer(fixture, env);
        const result = cli(fixture, ["dispatch", ...action, "--include", project], caller, env);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, `dispatcher started: ${DISPATCHER}\n`);
        await waitFor(
          () => existsSync(join(records, "20260101-000001.v1.json")),
          "target pi did not start",
        );
        assert.equal(readFileSync(join(records, "launches"), "utf8"), "20260101-000001.v1\n");
        assert.deepEqual(
          JSON.parse(readFileSync(join(records, "20260101-000001.v1.json"), "utf8")),
          {
            args: ["--", expectedPrompt("20260101-000001.v1")],
            cwd: target,
          },
        );
        const dispatcherCwd = isolatedTmux(socket, [
          "display-message",
          "-p",
          "-t",
          `=${DISPATCHER}:0.0`,
          "#{pane_current_path}",
        ]);
        assert.equal(dispatcherCwd.status, 0, dispatcherCwd.stderr);
        assert.equal(dispatcherCwd.stdout.trim(), caller);
        assert.deepEqual(readdirSync(caller), []);
        assert.deepEqual(readdirSync(target), []);
        const stopped = cli(fixture, ["dispatch", "stop"], root, env);
        assert.equal(stopped.status, 0, stopped.stderr);
        assert.equal(stopped.stdout, `dispatcher stopped: ${DISPATCHER}\n`);
        assert.notEqual(isolatedTmux(socket, ["has-session", "-t", `=${DISPATCHER}`]).status, 0);
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}`,
          ]).status,
          0,
        );
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it.each(["missing", "malformed"])(
    "stops the dispatcher independently of its store and target (%s)",
    (filesystem) => {
      const fixture = setup();
      const { root, cwd, store, socket } = fixture;
      const name = DISPATCHER;
      try {
        startServer(fixture);
        const started = isolatedTmux(socket, [
          "new-session",
          "-d",
          "-s",
          name,
          "-e",
          "TICKET_DISPATCH_PROJECT=",
          "-e",
          "TICKET_DISPATCH_ROLE=dispatcher",
          "sleep 60",
        ]);
        assert.equal(started.status, 0, started.stderr);
        rmSync(store, { recursive: true });
        rmSync(cwd, { recursive: true });
        if (filesystem === "malformed") {
          writeFileSync(store, "not a store");
          writeFileSync(cwd, "not a directory");
        }
        const stopped = cli(fixture, ["dispatch", "stop"], root);
        assert.equal(stopped.status, 0, stopped.stderr);
        assert.equal(stopped.stdout, `dispatcher stopped: ${name}\n`);
        assert.equal(stopped.stderr, "");
        assert.notEqual(isolatedTmux(socket, ["has-session", "-t", `=${name}`]).status, 0);
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects --template and omits it from usage without starting a dispatcher", () => {
    const fixture = setup();
    const { root, socket, records } = fixture;
    try {
      startServer(fixture);
      const result = cli(fixture, ["dispatch", "--template", join(root, "external.txt")]);
      assert.equal(result.status, 2);
      assert.match(result.stderr, /unknown option: --template/);
      const usage = cli(fixture, ["dispatch", "one", "two"]);
      assert.equal(usage.status, 2);
      assert.doesNotMatch(usage.stderr, /--template/);
      assert.equal(isolatedTmux(socket, ["has-session", "-t", `=${DISPATCHER}`]).status, 1);
      assert.equal(existsSync(join(records, "launches")), false);
    } finally {
      isolatedTmux(socket, ["kill-server"]);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects removed start and stop scope options", () => {
    const fixture = setup();
    try {
      for (const action of ["start", "stop"]) {
        for (const args of [["--all"], ["--project", fixture.project], ["-p", fixture.project]]) {
          const result = cli(fixture, ["dispatch", action, ...args]);
          assert.equal(result.status, 2, args.join(" "));
          assert.match(result.stderr, /usage: ticket dispatch/);
        }
      }
      assert.equal(existsSync(fixture.socket), false);
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it(
    "applies the new --max when restarting a running dispatcher",
    async () => {
      const fixture = setup();
      const { root, store, socket, records } = fixture;
      const env = { ...fixture.env, STUB_WAIT: "1" };
      try {
        writeTicket(store, "20260101-000001.v1", "open");
        writeTicket(store, "20260101-000002.v2", "open");
        startServer(fixture, env);
        const first = cli(fixture, ["dispatch", "start", "--max", "1"]);
        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /dispatcher started:/);
        await waitFor(
          () => existsSync(join(records, "20260101-000001.v1.json")),
          "first dispatcher did not launch a.v1",
        );
        await Bun.sleep(150);
        assert.equal(readFileSync(join(records, "launches"), "utf8"), "20260101-000001.v1\n");
        const second = cli(fixture, ["dispatch", "start", "--max", "2"]);
        assert.equal(second.status, 0, second.stderr);
        assert.match(second.stdout, /dispatcher restarted:/);
        await waitFor(
          () => existsSync(join(records, "20260101-000002.v2.json")),
          "restarted dispatcher did not apply the new max",
        );
        assert.equal(
          readFileSync(join(records, "launches"), "utf8"),
          "20260101-000001.v1\n20260101-000002.v2\n",
        );
        assert.equal(cli(fixture, ["dispatch", "stop"]).status, 0);
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}`,
          ]).status,
          0,
        );
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000002.v2")}`,
          ]).status,
          0,
        );
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );
  it(
    "refills slots while completed stubs and exact-name neighbors keep running",
    async () => {
      const fixture = setup();
      const { root, cwd, store, socket, records } = fixture;
      try {
        for (const [id, status] of [
          ["done", "closed"],
          ["20260101-000001.v1", "open"],
          ["20260101-000002", "open"],
          ["20260101-000003", "open"],
          ["20260101-000004", "open"],
          ["draft", "draft"],
        ])
          writeTicket(store, id!, status!);
        startServer(fixture);
        const result = cli(fixture, ["dispatch", "--max", "2"]);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.match(result.stdout, /dispatcher started:/);
        await waitDispatchLog(
          fixture,
          DISPATCHER,
          "incomplete project/20260101-000002 status=open",
        );
        await waitDispatchLog(fixture, DISPATCHER, "done project/20260101-000003 status=cancelled");
        await stopAfterLog(fixture, "done project/20260101-000004 status=closed");
        assert.deepEqual(readdirSync(cwd), []);
        assert.deepEqual(
          readFileSync(join(records, "launches"), "utf8").trimEnd().split("\n").sort(),
          ["20260101-000001.v1", "20260101-000002", "20260101-000003", "20260101-000004"],
        );
        for (const id of [
          "20260101-000001.v1",
          "20260101-000002",
          "20260101-000003",
          "20260101-000004",
        ]) {
          const expected = expectedPrompt(id);
          assert.deepEqual(JSON.parse(readFileSync(join(records, `${id}.json`), "utf8")), {
            args: ["--", expected],
            cwd,
          });
          const name = `=${piName(fixture.project, id)}`;
          const session = isolatedTmux(socket, ["has-session", "-t", name]);
          if (id === "20260101-000002") {
            assert.notEqual(session.status, 0);
          } else {
            assert.equal(session.status, 0, session.stderr);
            assert.equal(
              isolatedTmux(socket, [
                "display-message",
                "-p",
                "-t",
                `${name}:0.0`,
                "#{pane_pid}",
              ]).stdout.trim(),
              readFileSync(join(records, `${id}.pid`), "utf8"),
            );
          }
        }
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1_extra")}`,
          ]).status,
          0,
        );
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "picks up dynamic additions and dependencies released by the real ticket set command",
    async () => {
      const fixture = setup();
      const { root, cwd, store, socket, records } = fixture;
      const env = { ...fixture.env, STUB_HOLD_ID: "20260101-000001.v1" };
      try {
        writeTicket(store, "20260101-000001.v1", "open");
        writeFileSync(
          join(store, "20260101-000002.md"),
          "---\nstatus: blocked\nafter: 20260101-000001.v1\n---\n\n# b\n",
        );
        startServer(fixture, env);
        const start = cli(fixture, ["dispatch", "start", "--max", "1"], cwd, env);
        assert.equal(start.status, 0, start.stderr);
        await waitFor(
          () => existsSync(join(records, "20260101-000001.v1.json")),
          "first pi did not start",
        );
        assert.equal(existsSync(join(records, "20260101-000002.json")), false);
        writeTicket(store, "20260101-000003", "open");
        const closed = cli(fixture, ["set", "20260101-000001.v1", '{"status":"closed"}']);
        assert.equal(closed.status, 0, closed.stderr);
        assert.match(readFileSync(join(store, "20260101-000002.md"), "utf8"), /status: open/);
        await stopAfterLog(fixture, "done project/20260101-000003 status=cancelled");
        assert.deepEqual(readdirSync(cwd), []);
        const [first, ...later] = readFileSync(join(records, "launches"), "utf8")
          .trimEnd()
          .split("\n");
        assert.equal(first, "20260101-000001.v1");
        assert.deepEqual(later.sort(), ["20260101-000002", "20260101-000003"]);
        for (const id of ["20260101-000001.v1", "20260101-000002", "20260101-000003"]) {
          assert.deepEqual(JSON.parse(readFileSync(join(records, `${id}.json`), "utf8")), {
            args: ["--", expectedPrompt(id)],
            cwd,
          });
          const name = `=${piName(fixture.project, id)}`;
          const session = isolatedTmux(socket, ["has-session", "-t", name]);
          if (id === "20260101-000002") {
            assert.notEqual(session.status, 0);
          } else {
            assert.equal(session.status, 0, session.stderr);
            assert.equal(
              isolatedTmux(socket, [
                "display-message",
                "-p",
                "-t",
                `${name}:0.0`,
                "#{pane_pid}",
              ]).stdout.trim(),
              readFileSync(join(records, `${id}.pid`), "utf8"),
            );
          }
        }
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it.each([
    { releasedStatus: "closed", explicitProject: false },
    { releasedStatus: "cancelled", explicitProject: false },
    { releasedStatus: "blocked", explicitProject: false },
    { releasedStatus: "draft", explicitProject: false },
    { releasedStatus: "closed", explicitProject: true },
  ])(
    "releases inherited tickets after restarting with changed options (%j)",
    async ({ releasedStatus, explicitProject }) => {
      const fixture = setup();
      const { root, cwd, store, socket, records } = fixture;
      const env = { ...fixture.env, STUB_WAIT: "1" };
      try {
        assert.equal(spawnSync("git", ["init", "-b", "main", cwd], { encoding: "utf8" }).status, 0);
        const otherCwd = join(root, "other-worktree");
        const added = spawnSync(
          "git",
          ["-C", cwd, "worktree", "add", "--orphan", "-b", "other", otherCwd],
          { encoding: "utf8" },
        );
        assert.equal(added.status, 0, added.stderr);
        writeTicket(store, "20260101-000001.v1", "open");
        startServer(fixture, env);
        const first = cli(fixture, ["dispatch", "start", "--max", "2"], cwd, env);
        assert.equal(first.status, 0, first.stderr);
        assert.match(first.stdout, /dispatcher started:/);
        await waitFor(
          () => existsSync(join(records, "20260101-000001.v1.json")),
          "held pi did not start",
        );
        assert.equal(isolatedTmux(socket, ["has-session", "-t", `=${DISPATCHER}`]).status, 0);
        const piPid = isolatedTmux(socket, [
          "display-message",
          "-p",
          "-t",
          `=${piName(fixture.project, "20260101-000001.v1")}:0.0`,
          "#{pane_pid}",
        ]).stdout;
        assert.match(piPid, /^\d+\n$/);
        const duplicate = cli(fixture, ["dispatch"], otherCwd, env);
        assert.equal(duplicate.status, 0, duplicate.stderr);
        assert.match(duplicate.stdout, /dispatcher restarted:/);
        const stop = cli(fixture, ["dispatch", "stop"], otherCwd, env);
        assert.equal(stop.status, 0, stop.stderr);
        assert.match(stop.stdout, /dispatcher stopped:/);
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}`,
          ]).status,
          0,
        );
        assert.notEqual(isolatedTmux(socket, ["has-session", "-t", `=${DISPATCHER}`]).status, 0);
        assert.match(cli(fixture, ["dispatch", "stop"], otherCwd, env).stdout, /already stopped/);
        writeTicket(store, "20260101-000003", "open");
        const restart = cli(
          fixture,
          [
            "dispatch",
            "start",
            ...(explicitProject ? ["--include", fixture.project] : []),
            "--max",
            "1",
          ],
          otherCwd,
          env,
        );
        assert.equal(restart.status, 0, restart.stderr);
        assert.equal(readFileSync(join(records, "launches"), "utf8"), "20260101-000001.v1\n");
        assert.equal(
          isolatedTmux(socket, [
            "display-message",
            "-p",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}:0.0`,
            "#{pane_pid}",
          ]).stdout,
          piPid,
        );
        assert.equal(
          cli(fixture, ["set", "20260101-000001.v1", JSON.stringify({ status: releasedStatus })])
            .status,
          0,
        );
        await waitFor(
          () => existsSync(join(records, "20260101-000003.json")),
          "ticket did not start after adoption release",
        );
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000003")}`,
          ]).status,
          0,
        );
        assert.deepEqual(JSON.parse(readFileSync(join(records, "20260101-000003.json"), "utf8")), {
          args: ["--", expectedPrompt("20260101-000003")],
          cwd,
        });
        assert.deepEqual(
          JSON.parse(readFileSync(join(records, "20260101-000001.v1.json"), "utf8")),
          {
            args: ["--", expectedPrompt("20260101-000001.v1")],
            cwd,
          },
        );
        assert.equal(cli(fixture, ["set", "20260101-000001.v1", '{"status":"open"}']).status, 0);
        assert.equal(cli(fixture, ["set", "20260101-000003", '{"status":"closed"}']).status, 0);
        await stopAfterLog(fixture, "done project/20260101-000003 status=closed");
        assert.deepEqual(readdirSync(otherCwd), [".git"]);
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}`,
          ]).status,
          0,
        );
        assert.equal(
          isolatedTmux(socket, [
            "display-message",
            "-p",
            "-t",
            `=${piName(fixture.project, "20260101-000001.v1")}:0.0`,
            "#{pane_pid}",
          ]).stdout,
          piPid,
        );
        assert.equal(
          isolatedTmux(socket, [
            "has-session",
            "-t",
            `=${piName(fixture.project, "20260101-000003")}`,
          ]).status,
          0,
        );
        assert.equal(
          isolatedTmux(socket, [
            "display-message",
            "-p",
            "-t",
            `=${piName(fixture.project, "20260101-000003")}:0.0`,
            "#{pane_pid}",
          ]).stdout.trim(),
          readFileSync(join(records, "20260101-000003.pid"), "utf8"),
        );
        assert.equal(
          readFileSync(join(records, "launches"), "utf8"),
          "20260101-000001.v1\n20260101-000003\n",
        );
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "preserves foreign workers and unmanaged sessions on name collisions",
    async () => {
      const fixture = setup();
      const { root, store, socket, records } = fixture;
      try {
        writeTicket(store, "20260101-000001.v1", "open");
        writeTicket(store, "20260101-000002", "open");
        const foreignStore = globalStore(fixture, "foreign");
        mkdirSync(foreignStore);
        writeTicket(foreignStore, "20260101-000001.v1", "closed");
        startServer(fixture);
        for (const [name, metadata] of [
          [
            piName(fixture.project, "20260101-000001.v1"),
            [
              "-e",
              "TICKET_DISPATCH_PROJECT=foreign",
              "-e",
              "TICKET_DISPATCH_ROLE=pi",
              "-e",
              "TICKET_DISPATCH_ID=20260101-000001.v1",
            ],
          ],
          [piName(fixture.project, "20260101-000002"), []],
        ] as const) {
          const result = isolatedTmux(socket, [
            "new-session",
            "-d",
            "-s",
            name,
            ...metadata,
            "sleep 60",
          ]);
          assert.equal(result.status, 0, result.stderr);
        }
        const start = cli(fixture, ["dispatch"]);
        assert.equal(start.status, 0, start.stderr);
        await stopAfterLog(
          fixture,
          `tmux new-session failed for ${piName(fixture.project, "20260101-000002")}`,
        );
        assert.equal(existsSync(join(records, "launches")), false);
        for (const name of [
          piName(fixture.project, "20260101-000001.v1"),
          piName(fixture.project, "20260101-000002"),
          piName(fixture.project, "20260101-000001.v1_extra"),
        ])
          assert.equal(isolatedTmux(socket, ["has-session", "-t", `=${name}`]).status, 0);
        const conflictName = DISPATCHER;
        assert.equal(
          isolatedTmux(socket, [
            "new-session",
            "-d",
            "-s",
            conflictName,
            "-e",
            "TICKET_DISPATCH_PROJECT=foreign",
            "-e",
            "TICKET_DISPATCH_ROLE=dispatcher",
            "sleep 60",
          ]).status,
          0,
        );
        const conflict = cli(fixture, ["dispatch"]);
        assert.equal(conflict.status, 1);
        assert.match(conflict.stderr, /dispatcher start failed/);
        const stopped = cli(fixture, ["dispatch", "stop"], root);
        assert.equal(stopped.status, 0, stopped.stderr);
        assert.match(stopped.stdout, /already stopped/);
        assert.equal(isolatedTmux(socket, ["has-session", "-t", `=${conflictName}`]).status, 0);
      } finally {
        isolatedTmux(socket, ["kill-server"]);
        rmSync(root, { recursive: true, force: true });
      }
    },
    TIMEOUT_MS + 5000,
  );
});

const globalFixtures: Fixture[] = [];

function setupGlobal() {
  const fixture = setup("alpha", true);
  fixture.env = { ...fixture.env, STUB_WAIT: "1" } as typeof fixture.env;
  mkdirSync(join(fixture.home, "projects", "beta"));
  mkdirSync(globalStore(fixture, "beta"));
  globalFixtures.push(fixture);
  return fixture;
}

function globalStore(fixture: Fixture, project: string) {
  return join(fixture.home, ".agents", "tickets", project);
}

function dispatchStatus(fixture: Fixture) {
  const result = cli(fixture, ["dispatch", "status", "--json"], fixture.root);
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function recordedLaunches(fixture: Fixture): string[] {
  const path = join(fixture.records, "launches");
  return existsSync(path) ? readFileSync(path, "utf8").trimEnd().split("\n") : [];
}

async function waitRecorded(fixture: Fixture, key: string) {
  await waitFor(() => existsSync(join(fixture.records, `${key}.json`)), `pi did not start: ${key}`);
}

afterEach(() => {
  for (const fixture of globalFixtures.splice(0)) {
    isolatedTmux(fixture.socket, ["kill-server"]);
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

describe("global ticket dispatch", () => {
  it(
    "dispatches tickets added after an empty start and after the last slot is released",
    async () => {
      const fixture = setupGlobal();
      const log = inspectionStub(fixture);
      const started = cli(fixture, ["dispatch", "start"]);
      assert.equal(started.status, 0, started.stderr);
      const worker = tmuxSessionId(fixture, DISPATCHER);
      await waitForInventoryChecks(log, 3);
      assert.equal(dispatchStatus(fixture).running, true);

      for (const id of ["20260101-000001", "20260101-000002"]) {
        writeTicket(fixture.store, id, "open");
        await waitRecorded(fixture, `alpha/${id}`);
        writeTicket(fixture.store, id, "closed");
        await waitDispatchLog(fixture, DISPATCHER, `done alpha/${id} status=closed`);
        assert.equal(tmuxSessionId(fixture, DISPATCHER), worker);
      }
      assert.deepEqual(recordedLaunches(fixture), [
        "alpha/20260101-000001",
        "alpha/20260101-000002",
      ]);
      const stopped = cli(fixture, ["dispatch", "stop"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.equal(stopped.stdout, `dispatcher stopped: ${DISPATCHER}\n`);
      assert.equal(dispatchStatus(fixture).running, false);
    },
    TIMEOUT_MS + 5000,
  );

  it("replaces verified legacy workers from different projects without stopping their pi", () => {
    const fixture = setupGlobal();
    writeTicket(globalStore(fixture, "alpha"), "20260101-000001", "open");
    startServer(fixture);
    const retained = piName("alpha", "20260101-000001");
    const pi = isolatedTmux(fixture.socket, [
      "new-session",
      "-d",
      "-s",
      retained,
      "-e",
      "TICKET_DISPATCH_ROLE=pi",
      "-e",
      "TICKET_DISPATCH_PROJECT=alpha",
      "-e",
      "TICKET_DISPATCH_ID=20260101-000001",
      "sleep 60",
    ]);
    assert.equal(pi.status, 0, pi.stderr);
    for (const project of ["alpha", "beta"]) {
      const legacyName = `ticket_dispatch_${Buffer.from(project).toString("hex")}`;
      const worker = isolatedTmux(fixture.socket, [
        "new-session",
        "-d",
        "-s",
        legacyName,
        "-e",
        "TICKET_DISPATCH_ROLE=dispatcher",
        "-e",
        `TICKET_DISPATCH_PROJECT=${project}`,
        "sleep 60",
      ]);
      assert.equal(worker.status, 0, worker.stderr);
    }

    const start = cli(fixture, ["dispatch", "start"]);
    assert.equal(start.status, 0, start.stderr);
    assert.match(start.stdout, /dispatcher restarted: ticket_dispatch_all/);
    const workers = isolatedTmux(fixture.socket, ["list-sessions", "-F", "#{session_name}"])
      .stdout.split("\n")
      .filter((name) => name.startsWith("ticket_dispatch_"));
    assert.deepEqual(workers, [DISPATCHER]);
    assert.equal(isolatedTmux(fixture.socket, ["has-session", "-t", `=${retained}`]).status, 0);
  });

  it(
    "orders all projects by ID, separates matching IDs, and resolves dependencies within each project",
    async () => {
      const fixture = setupGlobal();
      const alpha = globalStore(fixture, "alpha");
      const beta = globalStore(fixture, "beta");
      for (const [store, id] of [
        [alpha, "20260103-000000"],
        [beta, "20260101-000000"],
        [alpha, "20260102-000000"],
        [beta, "20260102-000000"],
      ])
        writeTicket(store!, id!, "open");
      writeTicket(alpha, "dependency", "locked");
      writeTicket(beta, "dependency", "closed");
      writeFileSync(
        join(alpha, "20260100-000000.md"),
        "---\nstatus: open\nafter: dependency\n---\n# waiting\n",
      );
      writeTicket(alpha, "resolved", "closed");
      writeFileSync(
        join(alpha, "20260104-000000.md"),
        "---\nstatus: open\nafter: resolved\n---\n# ready\n",
      );
      for (const status of ["draft", "blocked", "locked", "closed", "cancelled"])
        writeTicket(beta, status, status);
      startServer(fixture);
      const started = cli(fixture, ["dispatch", "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      const expected = [
        "beta/20260101-000000",
        "alpha/20260102-000000",
        "beta/20260102-000000",
        "alpha/20260103-000000",
        "alpha/20260104-000000",
      ];
      for (const [index, key] of expected.entries()) {
        await waitRecorded(fixture, key);
        assert.deepEqual(recordedLaunches(fixture), expected.slice(0, index + 1));
        const [project, id] = key.split("/");
        assert.deepEqual(JSON.parse(readFileSync(join(fixture.records, `${key}.json`), "utf8")), {
          args: ["--", expectedPrompt(id!)],
          cwd: join(fixture.home, "projects", project!),
        });
        assert.equal(cli(fixture, ["set", id!, '{"status":"closed"}', "-p", project!]).status, 0);
      }
      await stopAfterLog(fixture, "done alpha/20260104-000000 status=closed");
      assert.deepEqual(recordedLaunches(fixture), expected);
      for (const project of ["alpha", "beta"]) {
        const name = piName(project, "20260102-000000");
        assert.equal(isolatedTmux(fixture.socket, ["has-session", "-t", `=${name}`]).status, 0);
      }
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "replaces the dispatcher across cwd changes and counts an excluded pi until it releases its slot",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000001", "open");
      writeTicket(globalStore(fixture, "beta"), "20260101-000002", "open");
      const missing = globalStore(fixture, "missing");
      mkdirSync(missing);
      writeTicket(missing, "third", "open");
      startServer(fixture);

      const first = cli(fixture, ["dispatch", "start", "--include", "alpha"]);
      assert.equal(first.status, 0, first.stderr);
      assert.equal(first.stdout, "dispatcher started: ticket_dispatch_all\n");
      await waitRecorded(fixture, "alpha/20260101-000001");
      const originalWorker = tmuxSessionId(fixture, DISPATCHER);
      const inheritedName = piName("alpha", "20260101-000001");
      const inheritedSession = tmuxSessionId(fixture, inheritedName);
      assert.notEqual(originalWorker, "");
      assert.notEqual(inheritedSession, "");

      const replacement = cli(
        fixture,
        ["dispatch", "start", "--exclude", "alpha", "--max", "1"],
        fixture.root,
      );
      assert.equal(replacement.status, 0, replacement.stderr);
      assert.match(replacement.stdout, /dispatcher restarted: ticket_dispatch_all/);
      const replacementWorker = tmuxSessionId(fixture, DISPATCHER);
      assert.notEqual(replacementWorker, "");
      assert.notEqual(replacementWorker, originalWorker);
      const excludedPath = join(fixture.store, "20260101-000001.md");
      rmSync(excludedPath);
      const fifo = spawnSync("mkfifo", [excludedPath], { encoding: "utf8" });
      assert.equal(fifo.status, 0, fifo.stderr);
      await waitFor(() => {
        const pane = isolatedTmux(fixture.socket, [
          "capture-pane",
          "-p",
          "-S",
          "-100",
          "-t",
          `=${DISPATCHER}:0.0`,
        ]);
        return (
          pane.stdout.split("\n").filter((line) => line.includes("skipped missing: cwd not found:"))
            .length >= 2
        );
      }, "replacement did not tick twice with a special file in the excluded store");
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000001"]);
      assert.equal(tmuxSessionId(fixture, piName("beta", "20260101-000002")), "");
      assert.equal(dispatchStatus(fixture).running, true);

      rmSync(excludedPath);
      writeTicket(fixture.store, "20260101-000001", "open");
      assert.equal(
        cli(fixture, ["set", "20260101-000001", '{"status":"closed"}', "-p", "alpha"]).status,
        0,
      );
      await waitDispatchLog(fixture, DISPATCHER, "done alpha/20260101-000001 status=closed");
      await waitRecorded(fixture, "beta/20260101-000002");
      assert.equal(tmuxSessionId(fixture, inheritedName), inheritedSession);
      assert.equal(tmuxSessionId(fixture, DISPATCHER), replacementWorker);
      assert.deepEqual(recordedLaunches(fixture), [
        "alpha/20260101-000001",
        "beta/20260101-000002",
      ]);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "serializes concurrent starts and keeps only the replacement settings without duplicate pi",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000003", "open");
      startServer(fixture);
      const limits = [1, 2];
      const results = await concurrentCli(
        fixture,
        limits.map((max) => ["dispatch", "start", "--max", String(max)]),
      );
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(results.map((result) => result.stdout).sort(), [
        "dispatcher restarted: ticket_dispatch_all\n",
        "dispatcher started: ticket_dispatch_all\n",
      ]);
      const winner = results.findIndex((result) =>
        result.stdout.startsWith("dispatcher restarted:"),
      );
      const status = dispatchStatus(fixture);
      assert.equal(status.running, true);
      assert.equal(status.max, limits[winner]);
      await waitRecorded(fixture, "alpha/20260101-000003");
      const live = isolatedTmux(fixture.socket, ["list-sessions", "-F", "#{session_name}"]);
      assert.equal(live.status, 0, live.stderr);
      const workers = live.stdout
        .trimEnd()
        .split("\n")
        .filter((name) => name.startsWith("ticket_dispatch_"));
      assert.deepEqual(workers, [DISPATCHER]);
      assert.equal(cli(fixture, ["dispatch", "stop"]).status, 0);
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000003"]);
      assert.notEqual(tmuxSessionId(fixture, piName("alpha", "20260101-000003")), "");
    },
    TIMEOUT_MS + 5000,
  );

  it("reports stopped with zero ticket sessions in text without reading the store", () => {
    const fixture = setupGlobal();
    const invalidStoreHome = join(fixture.root, "invalid-store-home");
    writeFileSync(invalidStoreHome, "not a directory");
    const env = { ...fixture.env, TICKET_HOME: invalidStoreHome };

    const result = cli(fixture, ["dispatch", "status"], fixture.root, env);

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "Dispatcher: stopped\nTicket sessions present: 0\n");
  });

  it(
    "lists retained sessions after slot release, outside the filter, and after stopping",
    async () => {
      const fixture = setupGlobal();
      const alphaId = "20260101-000003";
      const betaId = "20260101-000004";
      writeTicket(fixture.store, alphaId, "open");
      writeTicket(globalStore(fixture, "beta"), betaId, "open");
      startServer(fixture);
      const manual = cli(fixture, ["dispatch", "one", "--project", "beta", betaId]);
      assert.equal(manual.status, 0, manual.stderr);
      const start = cli(fixture, ["dispatch", "start", "--max", "6", "--include", "alpha"]);
      assert.equal(start.status, 0, start.stderr);
      await waitRecorded(fixture, `alpha/${alphaId}`);
      await waitRecorded(fixture, `beta/${betaId}`);
      const close = cli(fixture, ["set", alphaId, '{"status":"closed"}', "-p", "alpha"]);
      assert.equal(close.status, 0, close.stderr);
      await waitDispatchLog(fixture, DISPATCHER, `done alpha/${alphaId} status=closed`);

      const running = cli(fixture, ["dispatch", "status"], fixture.root);
      assert.equal(running.status, 0, running.stderr);
      const [state, count, separator, header, ...rows] = running.stdout.trimEnd().split("\n");
      assert.equal(state, "Dispatcher: running (max: 6)");
      assert.equal(count, "Ticket sessions present: 2");
      assert.equal(separator, "");
      assert.match(header!, /^TICKET\s+SESSION$/);
      assert.deepEqual(
        rows.sort().map((row) => row.split(/\s+/)),
        [
          [`alpha/${alphaId}`, piName("alpha", alphaId)],
          [`beta/${betaId}`, piName("beta", betaId)],
        ],
      );

      const stop = cli(fixture, ["dispatch", "stop"], fixture.root);
      assert.equal(stop.status, 0, stop.stderr);
      const stopped = cli(fixture, ["dispatch", "status"], fixture.root);
      assert.equal(stopped.status, 0, stopped.stderr);
      const [stoppedState, stoppedCount, , , ...stoppedRows] = stopped.stdout.trimEnd().split("\n");
      assert.equal(stoppedState, "Dispatcher: stopped");
      assert.equal(stoppedCount, count);
      assert.deepEqual(stoppedRows.sort(), rows);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "reports all projects and raw filter settings without reading excluded tickets",
    async () => {
      const fixture = setupGlobal();
      const empty = "empty 'project'";
      const omitted = "omitted";
      mkdirSync(globalStore(fixture, empty));
      mkdirSync(globalStore(fixture, omitted));
      writeTicket(fixture.store, "20260101-000003", "open");
      writeTicket(globalStore(fixture, "beta"), "broken", "invalid");
      const candidates = ["alpha", "beta", empty, omitted];
      const stopped = {
        running: false,
        projects: candidates.map((name) => ({ name, included: null })),
      };
      assert.deepEqual(dispatchStatus(fixture), stopped);

      startServer(fixture);
      const start = cli(fixture, [
        "dispatch",
        "start",
        "--max",
        "2",
        "--include",
        "alpha",
        "--include",
        "beta",
        "--include",
        empty,
        "--include",
        "missing",
        "--exclude",
        "beta",
        "--exclude",
        "absent",
        "--status",
        "locked",
        "--status",
        "open",
      ]);
      assert.equal(start.status, 0, start.stderr);
      await waitRecorded(fixture, "alpha/20260101-000003");
      assert.deepEqual(dispatchStatus(fixture), {
        running: true,
        max: 2,
        include: ["alpha", "beta", empty, "missing"],
        exclude: ["beta", "absent"],
        statuses: ["locked", "open"],
        projects: [
          { name: "alpha", included: true },
          { name: "beta", included: false },
          { name: empty, included: true },
          { name: omitted, included: false },
        ],
      });
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000003"]);
      assert.equal(cli(fixture, ["dispatch", "stop"], fixture.root).status, 0);
      assert.deepEqual(dispatchStatus(fixture), stopped);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "keeps the running worker and settings when a replacement fails preflight",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000003", "open");
      writeTicket(globalStore(fixture, "beta"), "broken", "invalid");
      startServer(fixture);
      const started = cli(fixture, ["dispatch", "start", "--exclude", "beta", "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      await waitRecorded(fixture, "alpha/20260101-000003");
      const originalWorker = tmuxSessionId(fixture, DISPATCHER);
      assert.notEqual(originalWorker, "");
      const originalSettings = dispatchStatus(fixture);
      assert.deepEqual(originalSettings, {
        running: true,
        max: 1,
        include: [],
        exclude: ["beta"],
        statuses: ["open"],
        projects: [
          { name: "alpha", included: true },
          { name: "beta", included: false },
        ],
      });

      const rejected = cli(
        fixture,
        ["dispatch", "start", "--include", "beta", "--max", "2"],
        fixture.root,
      );
      assert.equal(rejected.status, 1);
      assert.match(rejected.stderr, /invalid status/);
      assert.equal(tmuxSessionId(fixture, DISPATCHER), originalWorker);
      assert.deepEqual(dispatchStatus(fixture), originalSettings);
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000003"]);
    },
    TIMEOUT_MS + 5000,
  );

  it.each(["file", "inaccessible"])("fails before any pi launch for a %s candidate cwd", (kind) => {
    const fixture = setupGlobal();
    writeTicket(fixture.store, "20260101-000001", "open");
    writeTicket(globalStore(fixture, "beta"), "20260101-000002", "open");
    const target = join(fixture.home, "projects", "beta");
    rmSync(target, { recursive: true });
    if (kind === "file") writeFileSync(target, "not a directory");
    if (kind === "inaccessible") {
      mkdirSync(target);
      chmodSync(target, 0o600);
    }
    try {
      const result = cli(fixture, ["dispatch", "--max", "1"]);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /^I\/O error:/);
      assert.equal(existsSync(fixture.socket), false);
      assert.deepEqual(recordedLaunches(fixture), []);
    } finally {
      if (kind === "inaccessible") chmodSync(target, 0o700);
    }
  });

  it(
    "skips a missing candidate cwd, logs the skip, and launches the other project",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000001", "open");
      writeTicket(globalStore(fixture, "beta"), "20260101-000002", "open");
      rmSync(join(fixture.home, "projects", "beta"), { recursive: true });
      const started = cli(fixture, ["dispatch", "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      assert.match(started.stdout, /skipped beta: cwd not found/);
      await waitRecorded(fixture, "alpha/20260101-000001");
      const pane = isolatedTmux(fixture.socket, [
        "capture-pane",
        "-p",
        "-S",
        "-100",
        "-t",
        `=${DISPATCHER}:0.0`,
      ]);
      assert.equal(pane.status, 0, pane.stderr);
      assert.match(pane.stdout, /skipped beta: cwd not found/);
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000001"]);
      const stopped = cli(fixture, ["dispatch", "stop"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /dispatcher stopped: ticket_dispatch_all/);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "fails fast on a new non-directory project during a tick while preserving existing pi",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000003", "open");
      startServer(fixture);
      assert.equal(cli(fixture, ["dispatch", "--max", "1"]).status, 0);
      await waitRecorded(fixture, "alpha/20260101-000003");
      const added = globalStore(fixture, "gamma");
      mkdirSync(added);
      writeTicket(added, "new", "open");
      writeFileSync(join(fixture.home, "projects", "gamma"), "not a directory");
      await waitForWorkerExit(fixture);
      const root = dirname(fixture.store);
      const [log] = readdirSync(root).filter((name) => name.endsWith(".jsonl"));
      assert.ok(log);
      const entries = readFileSync(join(root, log), "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.deepEqual(
        entries.map(({ reason }) => reason),
        ["launched", "dispatcher-error"],
      );
      assert.equal(entries[0].run, entries[1].run);
      assert.equal(
        entries[1].detail,
        `not a directory: ${join(fixture.home, "projects", "gamma")}`,
      );
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000003"]);
      assert.equal(
        isolatedTmux(fixture.socket, [
          "has-session",
          "-t",
          `=${piName("alpha", "20260101-000003")}`,
        ]).status,
        0,
      );
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "keeps the dispatcher alive when a new project has no target directory during a tick",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000003", "open");
      startServer(fixture);
      assert.equal(cli(fixture, ["dispatch", "--max", "1"]).status, 0);
      await waitRecorded(fixture, "alpha/20260101-000003");
      const added = globalStore(fixture, "gamma");
      mkdirSync(added);
      writeTicket(added, "new", "open");
      await Bun.sleep(500);
      assert.equal(isolatedTmux(fixture.socket, ["has-session", "-t", `=${DISPATCHER}`]).status, 0);
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000003"]);
      const stopped = cli(fixture, ["dispatch", "stop"]);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /dispatcher stopped: ticket_dispatch_all/);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "stops the global dispatcher independently of removed stores and target directories",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000003", "open");
      startServer(fixture);
      assert.equal(
        cli(fixture, ["dispatch"], fixture.cwd, {
          ...fixture.env,
          TICKET_TEST_TICK_MS: "60000",
        }).status,
        0,
      );
      await waitRecorded(fixture, "alpha/20260101-000003");
      rmSync(join(fixture.home, ".agents", "tickets"), { recursive: true });
      rmSync(join(fixture.home, "projects"), { recursive: true });
      const stopped = cli(fixture, ["dispatch", "stop"], fixture.root);
      assert.equal(stopped.status, 0, stopped.stderr);
      assert.match(stopped.stdout, /dispatcher stopped: ticket_dispatch_all/);
      assert.equal(
        isolatedTmux(fixture.socket, [
          "has-session",
          "-t",
          `=${piName("alpha", "20260101-000003")}`,
        ]).status,
        0,
      );
    },
    TIMEOUT_MS + 5000,
  );
});

function oneArgs(project: string, id: string): string[] {
  return ["dispatch", "one", "--project", project, id];
}

async function concurrentCli(fixture: Fixture, commands: string[][]) {
  const children = commands.map((args) =>
    Bun.spawn([...cliCommand(), ...args], {
      cwd: fixture.cwd,
      env: fixture.env,
      stdout: "pipe",
      stderr: "pipe",
    }),
  );
  return Promise.all(
    children.map(async (child) => ({
      code: await child.exited,
      stdout: await new Response(child.stdout).text(),
      stderr: await new Response(child.stderr).text(),
    })),
  );
}

async function waitDispatchLog(fixture: Fixture, name: string, message: string) {
  await waitFor(
    () =>
      isolatedTmux(fixture.socket, [
        "capture-pane",
        "-p",
        "-J",
        "-t",
        `=${name}:0.0`,
      ]).stdout.includes(message),
    `missing dispatcher log: ${message}`,
  );
}

function tmuxSessionId(fixture: Fixture, name: string): string {
  return isolatedTmux(fixture.socket, [
    "display-message",
    "-p",
    "-t",
    `=${name}:0.0`,
    "#{session_id}",
  ]).stdout.trim();
}

describe("manual ticket dispatch", () => {
  it.each([" quoted 'project', #{literal} ", "pipe |", "tab\tand\nnewline"])(
    "recognizes session-local metadata for a project with delimiters: %j",
    (project) => {
      const fixture = setupGlobal();
      const store = globalStore(fixture, project);
      mkdirSync(store, { recursive: true });
      mkdirSync(join(fixture.home, "projects", project), { recursive: true });
      writeTicket(store, "20260101-000005", "open");
      startServer(fixture);
      const existing = isolatedTmux(fixture.socket, [
        "new-session",
        "-d",
        "-s",
        "prior 調査 session",
        "-e",
        "TICKET_DISPATCH_ROLE=pi",
        "-e",
        `TICKET_DISPATCH_PROJECT=${project}`,
        "-e",
        "TICKET_DISPATCH_ID=20260101-000005",
        "sleep 60",
      ]);
      assert.equal(existing.status, 0, existing.stderr);
      const duplicate = cli(fixture, oneArgs(project, "20260101-000005"));
      assert.equal(duplicate.status, 1);
      assert.equal(
        duplicate.stderr,
        `I/O error: ticket already running: ${project}/20260101-000005\n`,
      );
      assert.deepEqual(recordedLaunches(fixture), []);
    },
  );

  it("does not treat global, hidden, or user-option metadata as a session's ticket ownership", async () => {
    const fixture = setupGlobal();
    writeTicket(fixture.store, "20260101-000002", "open");
    startServer(fixture);
    const keys = [
      ["TICKET_DISPATCH_ROLE", "pi"],
      ["TICKET_DISPATCH_PROJECT", fixture.project],
      ["TICKET_DISPATCH_ID", "20260101-000002"],
    ];
    for (const [key, value] of keys) {
      const globalEnv = isolatedTmux(fixture.socket, ["set-environment", "-g", key!, value!]);
      assert.equal(globalEnv.status, 0, globalEnv.stderr);
      const hiddenEnv = isolatedTmux(fixture.socket, [
        "set-environment",
        "-h",
        "-t",
        piName(fixture.project, "20260101-000001.v1_extra"),
        key!,
        value!,
      ]);
      assert.equal(hiddenEnv.status, 0, hiddenEnv.stderr);
    }
    const userOption = isolatedTmux(fixture.socket, [
      "set-option",
      "-t",
      piName(fixture.project, "20260101-000001.v1_extra"),
      "@ticket-dispatch-role",
      "pi",
    ]);
    assert.equal(userOption.status, 0, userOption.stderr);
    const result = cli(fixture, oneArgs(fixture.project, "20260101-000002"));
    assert.equal(result.status, 0, result.stderr);
    await waitRecorded(fixture, `${fixture.project}/20260101-000002`);
  });

  it.each([false, true])(
    "exceeds max manually and waits for two releases before auto refill (filtered=%s)",
    async (filtered) => {
      const fixture = setupGlobal();
      const { socket, store } = fixture;
      const manualProject = filtered ? "beta" : "alpha";
      const manualStore = globalStore(fixture, manualProject);
      const manualKey = `${manualProject}/20260101-000003`;
      writeTicket(store, "20260101-000001", "open");
      writeTicket(store, "20260101-000002", "open");
      writeTicket(manualStore, "20260101-000003", "open");
      startServer(fixture);
      const flags = filtered ? ["--include", "alpha"] : [];
      const worker = DISPATCHER;
      const started = cli(fixture, ["dispatch", "start", ...flags, "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      await waitRecorded(fixture, "alpha/20260101-000001");
      const workerSession = tmuxSessionId(fixture, worker);
      const autoDuplicate = cli(fixture, oneArgs("alpha", "20260101-000001"));
      assert.equal(autoDuplicate.status, 1);
      assert.match(autoDuplicate.stderr, /ticket already running/);

      const manual = cli(fixture, oneArgs(manualProject, "20260101-000003"));
      assert.equal(manual.status, 0, manual.stderr);
      await waitRecorded(fixture, manualKey);
      const manualName = piName(manualProject, "20260101-000003");
      assert.notEqual(tmuxSessionId(fixture, manualName), "");
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000001", manualKey]);
      assert.deepEqual(
        JSON.parse(readFileSync(join(fixture.records, `${manualKey}.json`), "utf8")),
        {
          args: ["--", expectedPrompt("20260101-000003")],
          cwd: join(fixture.home, "projects", manualProject),
        },
      );

      writeTicket(store, "20260101-000001", "closed");
      await waitDispatchLog(fixture, worker, "done alpha/20260101-000001 status=closed");
      const duplicate = cli(fixture, oneArgs(manualProject, "20260101-000003"));
      assert.equal(duplicate.status, 1);
      assert.match(duplicate.stderr, /ticket already running/);
      const queuedName = piName("alpha", "20260101-000002");
      assert.notEqual(isolatedTmux(socket, ["has-session", "-t", `=${queuedName}`]).status, 0);

      writeTicket(manualStore, "20260101-000003", "closed");
      await waitRecorded(fixture, "alpha/20260101-000002");
      assert.deepEqual(recordedLaunches(fixture), [
        "alpha/20260101-000001",
        manualKey,
        "alpha/20260101-000002",
      ]);
      assert.equal(tmuxSessionId(fixture, worker), workerSession);
      assert.notEqual(tmuxSessionId(fixture, manualName), "");
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "counts a new session for a previously released ID but never re-adopts the same session",
    async () => {
      const fixture = setupGlobal();
      const { store, socket } = fixture;
      writeTicket(store, "20260101-000001", "open");
      writeTicket(store, "20260101-000002", "open");
      writeTicket(store, "20260101-000003", "open");
      startServer(fixture);
      const started = cli(fixture, ["dispatch", "start", "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      await waitRecorded(fixture, "alpha/20260101-000001");
      const manual = cli(fixture, oneArgs("alpha", "20260101-000002"));
      assert.equal(manual.status, 0, manual.stderr);
      await waitRecorded(fixture, "alpha/20260101-000002");
      const manualName = piName("alpha", "20260101-000002");
      const firstSession = tmuxSessionId(fixture, manualName);

      writeTicket(store, "20260101-000002", "closed");
      const worker = DISPATCHER;
      await waitDispatchLog(fixture, worker, "done alpha/20260101-000002 status=closed");
      writeTicket(store, "20260101-000002", "open");
      writeTicket(store, "20260101-000001", "closed");
      await waitRecorded(fixture, "alpha/20260101-000003");

      assert.equal(isolatedTmux(socket, ["kill-session", "-t", `=${manualName}`]).status, 0);
      const retry = cli(fixture, oneArgs("alpha", "20260101-000002"));
      assert.equal(retry.status, 0, retry.stderr);
      const replacementSession = tmuxSessionId(fixture, manualName);
      assert.notEqual(replacementSession, "");
      assert.notEqual(replacementSession, firstSession);
      await waitFor(
        () =>
          recordedLaunches(fixture).filter((key) => key === "alpha/20260101-000002").length === 2,
        "replacement pi did not start",
      );

      writeTicket(store, "20260101-000004", "open");
      writeTicket(store, "20260101-000003", "closed");
      await waitDispatchLog(fixture, worker, "done alpha/20260101-000003 status=closed");
      const duplicate = cli(fixture, oneArgs("alpha", "20260101-000002"));
      assert.equal(duplicate.status, 1);
      assert.match(duplicate.stderr, /ticket already running/);
      assert.notEqual(
        isolatedTmux(socket, [
          "has-session",
          "-t",
          `=${piName(fixture.project, "20260101-000004")}`,
        ]).status,
        0,
      );

      assert.equal(isolatedTmux(socket, ["kill-session", "-t", `=${manualName}`]).status, 0);
      await waitDispatchLog(
        fixture,
        worker,
        "incomplete alpha/20260101-000002 status=open session exited without close",
      );
      await waitRecorded(fixture, "alpha/20260101-000004");
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "starts at most one pi when manual requests race each other and automatic dispatch",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000005", "open");
      writeTicket(fixture.store, "20260101-000006", "open");
      startServer(fixture);
      const [first, second, start] = await concurrentCli(fixture, [
        oneArgs("alpha", "20260101-000005"),
        oneArgs("alpha", "20260101-000005"),
        ["dispatch", "start", "--include", "alpha"],
      ]);
      assert.ok(first && second && start);
      assert.equal(start.code, 0, start.stderr);
      const rejected = [first, second].filter((entry) => entry.code !== 0);
      assert.ok(rejected.length >= 1);
      for (const entry of rejected) {
        assert.equal(entry.code, 1);
        assert.match(entry.stderr, /ticket already running/);
      }
      await waitRecorded(fixture, "alpha/20260101-000005");
      await waitRecorded(fixture, "alpha/20260101-000006");
      const duplicate = cli(fixture, oneArgs("alpha", "20260101-000005"));
      assert.equal(duplicate.status, 1);
      assert.match(duplicate.stderr, /ticket already running/);
      assert.notEqual(tmuxSessionId(fixture, piName("alpha", "20260101-000005")), "");
      assert.deepEqual(recordedLaunches(fixture).sort(), [
        "alpha/20260101-000005",
        "alpha/20260101-000006",
      ]);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "starts the same ID independently in each explicitly selected project",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000005", "open");
      writeTicket(globalStore(fixture, "beta"), "20260101-000005", "open");
      startServer(fixture);
      const results = await concurrentCli(fixture, [
        oneArgs("alpha", "20260101-000005"),
        oneArgs("beta", "20260101-000005"),
      ]);
      for (const result of results) assert.equal(result.code, 0, result.stderr);
      await waitRecorded(fixture, "alpha/20260101-000005");
      await waitRecorded(fixture, "beta/20260101-000005");
      assert.deepEqual(recordedLaunches(fixture).sort(), [
        "alpha/20260101-000005",
        "beta/20260101-000005",
      ]);
      assert.equal(dispatchStatus(fixture).running, false);
    },
    TIMEOUT_MS + 5000,
  );

  it(
    "starts one pi without an existing tmux server",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000005", "open");
      assert.equal(existsSync(fixture.socket), false);
      const result = cli(fixture, oneArgs("alpha", "20260101-000005"));
      assert.equal(result.status, 0, result.stderr);
      await waitRecorded(fixture, "alpha/20260101-000005");
      assert.deepEqual(recordedLaunches(fixture), ["alpha/20260101-000005"]);
      assert.equal(dispatchStatus(fixture).running, false);
    },
    TIMEOUT_MS + 5000,
  );

  it("rejects a manual session-name collision without replacing the existing session", () => {
    const fixture = setupGlobal();
    writeTicket(fixture.store, "20260101-000005", "open");
    startServer(fixture);
    const name = piName("alpha", "20260101-000005");
    const foreign = isolatedTmux(fixture.socket, ["new-session", "-d", "-s", name, "sleep 60"]);
    assert.equal(foreign.status, 0, foreign.stderr);
    const originalSession = tmuxSessionId(fixture, name);

    const result = cli(fixture, oneArgs("alpha", "20260101-000005"));
    assert.equal(result.status, 1);
    assert.match(result.stderr, /tmux new-session failed/);
    assert.notEqual(originalSession, "");
    assert.equal(tmuxSessionId(fixture, name), originalSession);
    assert.deepEqual(recordedLaunches(fixture), []);
  });

  it("rejects invalid, missing, partial and non-actionable targets without starting tmux", () => {
    const fixture = setupGlobal();
    writeTicket(fixture.store, "real", "open");
    writeTicket(fixture.store, "finished", "closed");
    writeFileSync(join(fixture.store, "dependent.md"), "---\nstatus: open\nafter: real\n---\n");
    const noProject = cli(fixture, ["dispatch", "one", "real"]);
    assert.equal(noProject.status, 2);
    assert.match(noProject.stderr, /usage: ticket dispatch/);

    writeFileSync(join(fixture.home, "projects", "not-dir"), "");
    const cases = [
      { project: "../alpha", id: "real", error: /invalid project/ },
      { project: "missing", id: "real", error: /I\/O error/ },
      { project: "not-dir", id: "real", error: /I\/O error/ },
      { project: "alpha", id: "rea", error: /ticket not found/ },
      { project: "alpha", id: "missing", error: /ticket not found/ },
      { project: "alpha", id: "finished", error: /not actionable/ },
      { project: "alpha", id: "dependent", error: /not actionable/ },
    ];
    for (const { project, id, error } of cases) {
      const result = cli(fixture, oneArgs(project, id));
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, error);
    }
    assert.equal(existsSync(fixture.socket), false);
    assert.deepEqual(recordedLaunches(fixture), []);
  });
});

describe("global dispatch dynamic projects", () => {
  it(
    "discovers a new quoted project on a later tick",
    async () => {
      const fixture = setupGlobal();
      writeTicket(fixture.store, "20260101-000001", "open");
      startServer(fixture);
      const started = cli(fixture, ["dispatch", "--max", "1"]);
      assert.equal(started.status, 0, started.stderr);
      await waitRecorded(fixture, "alpha/20260101-000001");
      const project = "quoted 'project'";
      const store = globalStore(fixture, project);
      mkdirSync(join(fixture.home, "projects", project), { recursive: true });
      mkdirSync(store);
      writeTicket(store, "20260101-000002", "open");
      assert.equal(
        cli(fixture, ["set", "20260101-000001", '{"status":"closed"}', "-p", "alpha"]).status,
        0,
      );
      await waitRecorded(fixture, `${project}/20260101-000002`);
      assert.deepEqual(recordedLaunches(fixture), [
        "alpha/20260101-000001",
        `${project}/20260101-000002`,
      ]);
      assert.deepEqual(
        JSON.parse(readFileSync(join(fixture.records, project, "20260101-000002.json"), "utf8")),
        {
          args: ["--", expectedPrompt("20260101-000002")],
          cwd: join(fixture.home, "projects", project),
        },
      );
      assert.equal(
        cli(fixture, ["set", "20260101-000002", '{"status":"closed"}', "-p", project]).status,
        0,
      );
      await stopAfterLog(fixture, `done ${project}/20260101-000002 status=closed`);
    },
    TIMEOUT_MS + 5000,
  );
});
