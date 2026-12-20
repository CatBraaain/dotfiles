import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "bun:test";
import { firstInputDirectory, parseOperation } from "pi-mux-cli";
import { createTestServer, until, type Frame } from "./test-server.ts";

const TIMEOUT_MS = 30_000;
const manifest = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/package.json"));
const cli = join(dirname(manifest), JSON.parse(readFileSync(manifest, "utf8")).bin.pi);
const bridge = fileURLToPath(new URL("./extension.ts", import.meta.url));

function readEvents(file: string): Frame[] {
  if (!existsSync(file)) return [];
  const contents = readFileSync(file, "utf8");
  return contents
    .slice(0, contents.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function fixture(test: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try {
    await test(f);
  } finally {
    await f.close();
  }
}

async function setup() {
  const server = await createTestServer();
  const { root, launch, packets } = server;
  const agent = join(root, "agent");
  mkdirSync(agent);
  writeFileSync(
    join(agent, "settings.json"),
    JSON.stringify({
      defaultProvider: "fixture",
      defaultModel: "fixture",
      defaultProjectTrust: "never",
      quietStartup: true,
      compaction: { enabled: false },
      retry: { enabled: false },
    }),
  );
  writeFileSync(
    join(agent, "models.json"),
    JSON.stringify({
      providers: {
        fixture: {
          baseUrl: "http://127.0.0.1:1/v1",
          api: "openai-completions",
          apiKey: "fixture",
          models: [
            {
              id: "fixture",
              name: "Fixture",
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 10000,
              maxTokens: 100,
            },
          ],
        },
      },
    }),
  );
  const observer = join(root, "observer.ts");
  writeFileSync(
    observer,
    `
import { appendFileSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import bridge from ${JSON.stringify(bridge)};
export default function (pi) {
  function record(kind, payload) {
    appendFileSync(process.env.PROBE_LOG, JSON.stringify({ kind, payload }) + "\\n");
  }
  if (process.env.PROBE_STEERING) {
    async function hold(name, signal) {
      record(name);
      while (!existsSync(name + "-released") && !signal?.aborted) await delay(20);
    }
    pi.on("before_provider_request", async (_event, ctx) => hold("provider", ctx.signal));
    if (process.env.PROBE_STEERING === "boundary") {
      pi.on("agent_before_settle", async (_event, ctx) => {
        record("availability", { idle: ctx.isIdle(), signal: !!ctx.signal });
        await hold("boundary");
      });
    }
    pi.on("agent_settled", async (event) => {
      if (event.aborted) await hold("aborted");
    });
    pi.on("before_agent_start", async (event) => {
      if (event.messageType === "custom") await hold("deferred");
    });
  }
  if (!process.env.PROBE_BASELINE) bridge(pi);
  pi.on("session_start", async () => {
    if (process.env.PROBE_BLOCK) while (!existsSync("init-released")) await delay(20);
  });
  pi.on("input", ({ text, images, source }) => {
    record("input", { text, images, source });
    if (!text.startsWith("/skill:") && text.includes("fixture-initial")) return { action: "handled" };
  });
  pi.on("before_agent_start", (event) => record("start", { prompt: event.prompt, messageType: event.messageType }));
  pi.on("tool_call", (event) => record("tool", event.toolName));
  pi.registerCommand("fixture-initial-command", { async handler(args) {
    record("command", args);
    if (args === "blocked") while (!existsSync("command-released")) await delay(20);
  }});
  pi.on("resources_discover", () => record("discovered"));
}`,
  );
  const children: Bun.Subprocess[] = [];
  function start(
    request?: string,
    options: { standard?: boolean; block?: boolean; steering?: string; resume?: string } = {},
  ) {
    const id = options.standard ? randomUUID() : launch.PI_TMUX_SESSION_ID;
    const log = join(root, `${id}.jsonl`);
    const output: string[] = [];
    const node = Bun.which("node");
    assert.ok(node);
    const child = Bun.spawn(
      [
        node,
        cli,
        "--tui-mode",
        "fullscreen",
        ...(options.resume ? ["--session", options.resume] : ["--session-id", id]),
        "-e",
        observer,
        ...(request ? ["--", request] : []),
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          USERPROFILE: root,
          LOCALAPPDATA: root,
          HOME: root,
          TEMP: root,
          TMP: root,
          TERM: "xterm-256color",
          LANG: "C.UTF-8",
          PI_OFFLINE: "1",
          PI_SKIP_VERSION_CHECK: "1",
          PI_CODING_AGENT_DIR: agent,
          PROBE_LOG: log,
          PROBE_BASELINE: options.standard && request ? "1" : undefined,
          PROBE_STEERING: options.steering,
          PROBE_BLOCK: options.block ? "1" : undefined,
          ...(options.standard
            ? {}
            : {
                ...launch,
                PI_TMUX_STARTUP_MODE: options.resume ? undefined : request ? "create" : "warm",
              }),
        },
        terminal: {
          cols: 100,
          rows: 30,
          data(_terminal, bytes) {
            output.push(Buffer.from(bytes).toString());
          },
        },
        windowsHide: true,
      },
    );
    children.push(child);
    if (!options.standard) server.hello.source.pid = child.pid;
    return { child, events: () => readEvents(log), output: () => output.join("") };
  }
  function drained() {
    return packets.find((packet) => packet.notification?.kind === "startup-input-drained");
  }
  return {
    root,
    agent,
    id: launch.PI_TMUX_SESSION_ID,
    start,
    packets,
    drained,
    send: server.send,
    async close() {
      server.peer?.destroy();
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited;
        child.terminal?.close();
      }
      await server.close();
    },
  };
}

describe("pi-mux workspace and temporary arguments", () => {
  for (const action of ["register", "unregister"]) {
    it(`resolves a relative workspace for ${action}`, () => {
      assert.deepEqual(parseOperation(["workspace", action, "./workspace"]), {
        kind: "workspace",
        action,
        cwd: resolve("./workspace"),
      });
    });
  }

  for (const args of [
    ["workspace"],
    ["workspace", "register"],
    ["workspace", "delete", "/tmp"],
    ["workspace", "register", ""],
    ["workspace", "register", "/tmp", "extra"],
    ["open", "--temporary"],
    ["open", "complete-id", "--temporary"],
    ["open", "--temporary", "--temporary", "complete-id"],
    ["create"],
    ["restore", "extra"],
    ["list", "extra"],
    ["list", "--json", "--json"],
    ["snapshot", "one", "two"],
    ["open", "-partial"],
  ]) {
    it(`rejects invalid arguments ${JSON.stringify(args)}`, () => {
      assert.throws(() => parseOperation(args), /usage:/);
    });
  }

  for (const temporary of [true, false]) {
    it(`parses open with temporary=${temporary}`, () => {
      assert.deepEqual(
        parseOperation(["open", ...(temporary ? ["--temporary"] : []), "complete-id"]),
        {
          kind: "open",
          temporary,
          detached: false,
          id: "complete-id",
        },
      );
    });
  }
});

describe("pi-mux new argument contract", () => {
  it("defaults to an attached empty new session", () => {
    assert.deepEqual(parseOperation([]), { kind: "new", detached: false, clientPid: undefined });
    assert.deepEqual(parseOperation(["new"]), {
      kind: "new",
      detached: false,
      clientPid: undefined,
      cwd: undefined,
    });
    assert.deepEqual(parseOperation(["new", "--detached"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      cwd: undefined,
    });
  });

  it("consumes only the first --detached and keeps the next argument as a request", () => {
    assert.deepEqual(parseOperation(["new", "--detached", "--detached"]), {
      kind: "new",
      detached: true,
      clientPid: undefined,
      request: "--detached",
      cwd: undefined,
    });
  });

  for (const detached of [false, true]) {
    for (const request of [
      "  'quoted' $(literal) `literal`\nnext line  ",
      "--option-like",
      "--detached is part of this request",
      "--fresh",
      "--initial-request",
      "--window-name",
      "--",
      "@/file with spaces.txt",
    ]) {
      it(`keeps one literal request with detached=${detached}: ${JSON.stringify(request)}`, () => {
        const args = ["new", ...(detached ? ["--detached"] : []), request];
        assert.deepEqual(parseOperation(args), {
          kind: "new",
          detached,
          clientPid: undefined,
          request,
          cwd: undefined,
        });
      });
    }
  }

  for (const args of [
    ["create", "name", "--", "request"],
    ["new", ""],
    ["new", " \n"],
    ["new", "a\0b"],
    ["new", "--detached", "a\0b"],
    ["new", "request", "--detached"],
    ["new", "first", "second"],
    ["new", "--", "request"],
    ["new", "--detached", "--", "request"],
  ]) {
    it("rejects malformed input: " + JSON.stringify(args), () => {
      assert.throws(() => parseOperation(args), /usage: pi-mux/);
    });
  }
});

describe("pi-mux conditional close", () => {
  it("parses only the leading --if-temporary flag", () => {
    assert.deepEqual(parseOperation(["close", "--if-temporary", "complete-id"]), {
      kind: "close",
      id: "complete-id",
      ifTemporary: true,
      force: false,
    });
    assert.deepEqual(parseOperation(["close", "complete-id"]), {
      kind: "close",
      id: "complete-id",
      ifTemporary: false,
      force: false,
    });
    for (const argv of [
      ["close", "complete-id", "--if-temporary"],
      ["close", "--if-temporary", "--if-temporary", "complete-id"],
      ["close", "--if-temporary"],
    ])
      assert.throws(() => parseOperation(argv), /usage:/);
  });
});

describe("pi-mux standard CLI initial input", () => {
  for (const kind of [
    "text",
    "image",
    "empty",
    "missing",
    "literal",
    "dash",
    "detached",
    "separator",
    "slash",
    "skill",
    "history",
  ] as const) {
    it(
      `preserves standard pi CLI ${kind} input without startup control text`,
      async () =>
        fixture(async (f) => {
          const file = join(f.root, "fixture-initial " + kind + ".txt");
          if (kind === "text") writeFileSync(file, "fixture-initial file 'quoted'\nnext line\n");
          if (kind === "image")
            writeFileSync(
              file,
              Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
                "base64",
              ),
            );
          if (kind === "empty") writeFileSync(file, "");
          if (kind === "skill") {
            const skill = join(f.agent, "skills/fixture-initial/SKILL.md");
            mkdirSync(dirname(skill), { recursive: true });
            writeFileSync(
              skill,
              "---\nname: fixture-initial\ndescription: Fixture skill\n---\nfixture-initial skill body\n",
            );
          }
          const request = ["text", "image", "empty", "missing"].includes(kind)
            ? "@" + file
            : kind === "dash"
              ? "--fixture-initial 'quoted'\nnext line"
              : kind === "detached"
                ? "--detached"
                : kind === "separator"
                  ? "--"
                  : kind === "slash"
                    ? "/fixture-initial-command quoted arguments"
                    : kind === "skill"
                      ? "/skill:fixture-initial extra arguments"
                      : kind === "history"
                        ? "saved initial request 'quoted'\nnext line"
                        : "  fixture-initial 'quoted' $(literal) `literal`\nnext line  ";
          const standard = f.start(request, { standard: true });
          const managed = f.start(request);
          if (kind === "missing") {
            for (const { child, output } of [standard, managed]) {
              assert.notEqual(await child.exited, 0);
              assert.match(output(), /File not found/);
            }
            assert.deepEqual(f.packets, []);
            return;
          }
          await until(f.drained, 12_000);
          assert.deepEqual(
            f.packets.filter((p) => p.op === "metadata").map((p) => p.startup),
            ["accepted", "ready"],
          );
          const actual = managed.events();
          await until(() => standard.events().length >= actual.length || undefined, 12_000);
          assert.deepEqual(actual, standard.events());
          const inputs = actual.filter((e) => e.kind === "input");
          assert.equal(inputs.length, ["empty", "slash"].includes(kind) ? 0 : 1);
          if (inputs.length) assert.equal(inputs[0]!.payload.source, "interactive");
          if (kind === "image") assert.equal(inputs[0]!.payload.images.length, 1);
          if (kind === "text") assert.match(inputs[0]!.payload.text, /^<file name=/);
          if (kind === "slash")
            assert.deepEqual(
              actual.filter((e) => e.kind === "command"),
              [{ kind: "command", payload: "quoted arguments" }],
            );
          if (kind === "skill")
            assert.match(
              actual.find((e) => e.kind === "start")!.payload.prompt,
              /<skill name="fixture-initial"/,
            );
          const filePath = f.packets.find((p) => p.startup === "ready")!.file;
          if (kind === "empty") assert.equal(existsSync(filePath), false);
          if (kind === "history" || kind === "skill") {
            const messages = readEvents(filePath).filter(
              (e) => e.type === "message" && e.message.role === "user",
            );
            assert.equal(messages.length, 1);
            assert.match(
              JSON.stringify(messages),
              kind === "skill" ? /skill body/ : /saved initial request/,
            );
          }
          assert.equal(
            actual.some((e) => e.kind === "tool"),
            false,
          );
        }),
      TIMEOUT_MS,
    );
  }

  it(
    "accepts during extension initialization and distinguishes ready from a blocked CLI command",
    () =>
      fixture(async (f) => {
        const managed = f.start("/fixture-initial-command blocked", { block: true });
        await until(() => f.packets.find((p) => p.startup === "accepted"), 10_000);
        assert.equal(
          f.packets.some((p) => p.startup === "ready"),
          false,
        );
        writeFileSync(join(f.root, "init-released"), "");
        await until(() => managed.events().find((e) => e.kind === "command"));
        await until(() => f.packets.find((p) => p.startup === "ready"));
        assert.equal(f.drained(), undefined);
        writeFileSync(join(f.root, "command-released"), "");
        await until(f.drained);
        assert.equal(managed.events().filter((e) => e.kind === "command").length, 1);
        f.send({ event: "quit" });
        assert.equal(await managed.child.exited, 0);
        assert.equal(f.packets.at(-1)?.notification?.kind, "clear");
      }),
    TIMEOUT_MS,
  );

  it(
    "keeps a warm editor through paint and reload, consumes an attributed message once and records the run",
    () =>
      fixture(async (f) => {
        const { child, output } = f.start();
        await until(f.drained, 10_000);
        assert.deepEqual(
          f.packets.filter((p) => p.op === "metadata").map((p) => p.startup),
          ["ready"],
        );
        child.terminal!.write("draft-preserved");
        await until(() => output().includes("draft-preserved") || undefined);
        const before = output().length;
        f.send({ event: "paint" });
        await until(() => output().slice(before).includes("draft-preserved") || undefined);
        child.terminal!.write("\x15/reload\r");
        await until(() => f.packets.filter((p) => p.startup === "ready")[1], 10_000);
        assert.deepEqual(
          f.packets.filter((p) => p.op === "bridge").map((p) => p.pid),
          [child.pid, child.pid],
        );
        const message = {
          id: randomUUID(),
          v: 1,
          from: randomUUID(),
          at: new Date().toISOString(),
          text: "handover from another session",
        };
        f.send({ event: "message", message });
        await until(() => f.packets.find((p) => p.op === "consume" && p.messageId === message.id));
        await until(
          () =>
            f.packets.find(
              (p) =>
                p.notification?.settledMessageId === message.id &&
                p.notification.state === "waiting-user",
            ),
          10_000,
        );
        const file = f.packets.find((p) => p.startup === "ready")!.file;
        const entries = readEvents(file);
        assert.deepEqual(
          entries.filter((e) => e.customType === "agent-message").map((e) => e.content),
          [`Message from pi session ${message.from} at ${message.at}:\n${message.text}`],
        );
        assert.equal(entries.filter((e) => e.customType === "pi-mux-last-run").length, 1);
      }),
    TIMEOUT_MS,
  );
});

describe("pi-mux first input", () => {
  for (const saved of ["none", "different", "accepted"]) {
    it(
      `checks a first input draft without resending it: ${saved}`,
      () =>
        fixture(async (f) => {
          const text = "draft awaiting manual review";
          const directory = firstInputDirectory(
            join(f.agent, "pi-tmux"),
            f.id,
            process.platform,
            f.root,
          )!;
          mkdirSync(directory, { recursive: true, mode: 0o700 });
          writeFileSync(
            join(directory, "context.json"),
            JSON.stringify({ id: f.id, cwd: f.root, request: randomUUID() }),
            { mode: 0o600 },
          );
          writeFileSync(join(directory, "text"), text, { mode: 0o600 });
          const resume = saved === "none" ? undefined : join(f.root, "history.jsonl");
          if (resume) {
            writeFileSync(join(directory, "attempted"), "", { mode: 0o600 });
            const timestamp = new Date().toISOString();
            const entries: Frame[] = [
              { type: "session", version: 3, id: f.id, timestamp, cwd: f.root },
              {
                type: "message",
                id: "11111111",
                parentId: null,
                timestamp,
                message: { role: "user", content: "first stored message", timestamp: Date.now() },
              },
              {
                type: "message",
                id: "22222222",
                parentId: "11111111",
                timestamp,
                message: {
                  role: "assistant",
                  content: [{ type: "text", text: "answer" }],
                  timestamp: Date.now(),
                  stopReason: "stop",
                  usage: {
                    input: 1,
                    output: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 2,
                    cost: { total: 0 },
                  },
                },
              },
            ];
            if (saved === "accepted")
              entries.push({
                type: "message",
                id: "33333333",
                parentId: "22222222",
                timestamp,
                message: { role: "user", content: [{ type: "text", text }], timestamp: Date.now() },
              });
            writeFileSync(resume, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
          }
          const { child, events, output } = f.start(undefined, { resume });
          await until(f.drained, 10_000);
          const file = f.packets.find((p) => p.startup === "ready")!.file;
          if (resume) assert.equal(file, resume);
          else assert.equal(existsSync(file), false);
          assert.deepEqual(
            events().filter((e) => e.kind === "input" || e.kind === "start"),
            [],
          );
          if (saved === "accepted") {
            assert.equal(existsSync(directory), false);
            assert.equal(output().includes("Recovered first input"), false);
          } else {
            await until(() => output().includes(text) || undefined);
            assert.equal(readFileSync(join(directory, "text"), "utf8"), text);
            assert.equal(existsSync(join(directory, "attempted")), !!resume);
            child.terminal!.write("\r");
            await until(() => !existsSync(directory) || undefined);
            assert.deepEqual(
              events()
                .filter((e) => e.kind === "input")
                .map((e) => e.payload.text),
              [text],
            );
          }
          const users = readEvents(file)
            .filter((e) => e.message?.role === "user")
            .map((e) =>
              typeof e.message.content === "string" ? e.message.content : e.message.content[0].text,
            );
          assert.deepEqual(users, resume ? ["first stored message", text] : [text]);
        }),
      TIMEOUT_MS,
    );
  }

  for (const standard of [false, true]) {
    it(
      `keeps the first interactive prompt in its original process, standard=${standard}`,
      () =>
        fixture(async (f) => {
          const { child, events, output } = f.start(undefined, { standard });
          await until(() => events().find((e) => e.kind === "discovered"), 10_000);
          const text = 'first interactive input: $HOME "quotes" # literal';
          if (!standard) {
            await until(f.drained);
            child.terminal!.write("/fixture-initial-command slash-stays\r");
            await until(() =>
              events().find((e) => e.kind === "command" && e.payload === "slash-stays"),
            );
            child.terminal!.write("/reload\r");
            await until(() => f.packets.filter((p) => p.startup === "ready")[1], 10_000);
            child.terminal!.write("!printf '%s%s' shell-context- sentinel\r");
            await until(() => output().includes("shell-context-sentinel") || undefined);
            assert.equal(existsSync(f.packets.find((p) => p.startup === "ready")!.file), false);
          }
          child.terminal!.write(text);
          await until(() => output().includes(text) || undefined);
          child.terminal!.write("\r");
          await until(() => events().find((e) => e.kind === "start"));
          assert.deepEqual(
            events()
              .filter((e) => e.kind === "input")
              .map((e) => e.payload),
            [{ text, source: "interactive" }],
          );
          assert.equal(child.exitCode, null);
          assert.equal(existsSync(join(f.agent, "pi-tmux/first-input")), false);
          if (standard) assert.deepEqual(f.packets, []);
          else {
            const file = f.packets.find((p) => p.startup === "ready")!.file;
            await until(() => readEvents(file).find((e) => e.customType === "pi-mux-last-run"));
            const entries = readEvents(file);
            assert.ok(entries.some((e) => e.message?.role === "bashExecution"));
            assert.equal(entries.filter((e) => e.message?.role === "user").length, 1);
            assert.equal(
              f.packets.filter((p) => p.op === "bridge").every((p) => p.pid === child.pid),
              true,
            );
          }
        }),
      TIMEOUT_MS,
    );
  }
});

function envelope(text: string) {
  return { id: randomUUID(), v: 1, from: "external", at: new Date().toISOString(), text };
}

describe("pi-mux steering in a real pi run", () => {
  for (const steering of ["discard", "aborted", "boundary"]) {
    it(
      `tracks queued and canceled messages across Escape: ${steering}`,
      () =>
        fixture(async (f) => {
          const { child, events } = f.start(undefined, { steering });
          const wait = (kind: string) => until(() => events().find((e) => e.kind === kind));
          const release = (kind: string) => writeFileSync(join(f.root, kind + "-released"), "");
          const consumed = (id: string) =>
            f.packets.find((p) => p.op === "consume" && p.messageId === id);
          const settled = (id: string) =>
            f.packets.find(
              (p) =>
                p.notification?.state === "waiting-user" && p.notification.settledMessageId === id,
            );
          const canceled = envelope("discard this steering message");
          const followUp = envelope("keep this deferred follow-up");
          const second = envelope("keep this second follow-up");
          await until(f.drained, 10_000);
          const file = f.packets.find((p) => p.startup === "ready")!.file;
          child.terminal!.write("keep this run active\r");
          await wait("provider");
          if (steering === "boundary") {
            release("provider");
            await wait("boundary");
            assert.deepEqual((await wait("availability")).payload, { idle: false, signal: false });
            f.send({ event: "message", message: followUp });
            await Bun.sleep(200);
            assert.equal(consumed(followUp.id), undefined);
          } else {
            f.send({ event: "message", message: canceled });
            await until(() => consumed(canceled.id));
            assert.ok(!JSON.stringify(readEvents(file)).includes(canceled.text));
          }
          child.terminal!.write("\x1b");
          if (steering === "boundary") {
            await Bun.sleep(200);
            release("boundary");
          }
          await wait("aborted");
          if (steering === "aborted") {
            f.send({ event: "message", message: followUp });
            await until(() => consumed(followUp.id));
            assert.equal(
              events().some((e) => e.kind === "deferred"),
              false,
            );
          }
          release("provider");
          release("aborted");
          if (steering !== "discard") {
            await until(() => consumed(followUp.id));
            if (steering === "boundary") f.send({ event: "message", message: second });
            await wait("deferred");
            assert.equal(settled(followUp.id), undefined);
            assert.equal(settled(second.id), undefined);
            assert.ok(!JSON.stringify(readEvents(file)).includes(followUp.text));
            release("deferred");
            if (steering === "boundary") await until(() => consumed(second.id));
          }
          const expected =
            steering === "boundary" ? [followUp, second] : steering === "aborted" ? [followUp] : [];
          await until(() => settled(expected.at(-1)?.id ?? canceled.id), 10_000);
          const entries = readEvents(file);
          assert.deepEqual(
            entries.filter((e) => e.customType === "agent-message").map((e) => e.details.messageId),
            expected.map((m) => m.id),
          );
          assert.equal(
            entries.filter((e) => e.customType === "pi-mux-last-run").at(-1)?.data.aborted,
            steering === "discard",
          );
        }),
      TIMEOUT_MS,
    );
  }

  it(
    "settles a dequeued steering message without aborting the run",
    () =>
      fixture(async (f) => {
        writeFileSync(
          join(f.agent, "keybindings.json"),
          JSON.stringify({ "app.message.dequeue": "alt+q" }),
        );
        const requests: string[] = [];
        const release = Promise.withResolvers<void>();
        const response = {
          id: "fixture-response",
          object: "chat.completion.chunk",
          model: "fixture",
          choices: [
            { index: 0, delta: { content: "Fixture completed normally" }, finish_reason: "stop" },
          ],
        };
        const provider = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(request) {
            requests.push(await request.text());
            await release.promise;
            return new Response(`data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`, {
              headers: { "Content-Type": "text/event-stream" },
            });
          },
        });
        try {
          const modelPath = join(f.agent, "models.json");
          const models = JSON.parse(readFileSync(modelPath, "utf8"));
          models.providers.fixture.baseUrl = `${provider.url.origin}/v1`;
          writeFileSync(modelPath, JSON.stringify(models));
          const { child, output } = f.start();
          await until(f.drained, 10_000);
          child.terminal!.write("finish without steering\r");
          await until(() => requests[0]);
          const message = envelope("discard this steering by dequeue");
          f.send({ event: "message", message });
          await until(() =>
            f.packets.find((p) => p.op === "consume" && p.messageId === message.id),
          );
          child.terminal!.write("\x1bq");
          await until(() => output().includes("No queued messages to restore") || undefined);
          release.resolve();
          await until(() =>
            f.packets.find(
              (p) =>
                p.notification?.state === "waiting-user" &&
                p.notification.settledMessageId === message.id,
            ),
          );
          const transcript = readFileSync(
            f.packets.find((p) => p.startup === "ready")!.file,
            "utf8",
          );
          assert.match(transcript, /Fixture completed normally/);
          assert.match(transcript, /"stopReason":"stop"/);
          assert.match(transcript, /"aborted":false/);
          assert.equal(requests.length, 1);
          assert.equal(requests[0]?.includes(message.text), false);
          assert.equal(transcript.includes(message.text), false);
        } finally {
          release.resolve();
          provider.stop(true);
        }
      }),
    TIMEOUT_MS,
  );
});
