import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createTestServer, until, type Frame } from "./test-server.ts";
import { describe, it } from "bun:test";
import {
  createEventBus,
  InteractiveMode,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { SESSION_STATE_EVENT } from "./session-state-tmux.ts";
import extension from "./extension.ts";

type Handler = (event: Frame, ctx: ExtensionContext) => unknown;
const message = {
  v: 1,
  id: randomUUID(),
  from: "external",
  text: "test message",
  at: new Date().toISOString(),
};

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
  const { launch, root, packets } = server;
  const id = launch.PI_TMUX_SESSION_ID;
  const file = join(root, "session.jsonl");
  const previous = new Map<string, string | undefined>();
  for (const key of [
    ...Object.keys(launch),
    "PI_TMUX_STARTUP_MODE",
    "PI_SUBAGENT_SESSION_DIR",
    "PI_CODING_AGENT_DIR",
    "TICKET_DISPATCH_ROLE",
  ]) {
    previous.set(key, process.env[key]);
    delete process.env[key];
  }
  Object.assign(process.env, launch, { PI_CODING_AGENT_DIR: root });
  const handlers = new Map<string, Handler>();
  const entries: Frame[] = [];
  const messages: Frame[] = [];
  const notices: string[] = [];
  const statuses: Frame[] = [];
  const paints: boolean[] = [];
  let shutdowns = 0;
  let diagnostic: (() => string[]) | undefined;
  const screen = {
    mode: "fullscreen",
    requestRender(force = false) {
      paints.push(force);
    },
  };
  const manager = {
    getSessionId: () => id,
    getSessionDir: () => root,
    getSessionName: () => "saved title",
    getSessionFile: () => file,
    getCwd: () => root,
    getBranch: () => [],
    getEntries: () => entries,
  };
  const context = {
    mode: "tui",
    cwd: root,
    sessionManager: manager,
    isIdle: () => true,
    signal: undefined as AbortSignal | undefined,
    shutdown() {
      shutdowns++;
    },
    ui: {
      notify(line: string) {
        notices.push(line);
      },
      setWidget(_key: string, factory?: Function) {
        const widget = factory?.(screen, { fg: (_color: string, line: string) => line });
        diagnostic = () => widget?.render(180) ?? [];
      },
    },
  };
  function install() {
    handlers.clear();
    const events = createEventBus();
    events.on(SESSION_STATE_EVENT, (event) => statuses.push(event as Frame));
    extension({
      events,
      on(name: string, handler: Handler) {
        handlers.set(name, handler);
      },
      appendEntry(customType: string, data: unknown) {
        entries.push({ customType, data });
      },
      sendMessage(input: Frame, options: Frame) {
        messages.push({ ...input, options });
      },
    } as unknown as ExtensionAPI);
  }
  install();
  async function emit(type: string, fields = {}) {
    return await handlers.get(type)?.({ type, ...fields }, context as unknown as ExtensionContext);
  }
  async function start(reason = "startup") {
    await emit("session_start", { reason });
    await emit("resources_discover", { reason });
  }
  function states() {
    return packets.filter((p) => p.notification?.kind === "state").map((p) => p.notification);
  }
  return {
    ...server,
    file,
    entries,
    messages,
    notices,
    statuses,
    screen,
    paints,
    context,
    manager,
    emit,
    start,
    install,
    states,
    get peer() {
      return server.peer;
    },
    get shutdowns() {
      return shutdowns;
    },
    get diagnostic() {
      return diagnostic?.() ?? [];
    },
    async close() {
      await emit("session_shutdown", { reason: "quit" });
      await server.close();
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

describe("startup and identity", () => {
  it("accepts create before discovery, publishes the newest state after discovery and drains only at the real editor wait", () =>
    fixture(async (f) => {
      process.env.PI_TMUX_STARTUP_MODE = "create";
      await f.emit("session_start");
      await until(() => f.packets[1]);
      const { id, token, pid, op } = f.packets[0]!;
      assert.deepEqual(
        { id, token, pid, op },
        {
          id: f.launch.PI_TMUX_SESSION_ID,
          token: f.launch.PI_TMUX_LAUNCH_TOKEN,
          pid: process.pid,
          op: "bridge",
        },
      );
      assert.deepEqual(f.packets[1], {
        op: "metadata",
        startup: "accepted",
        cwd: f.root,
        file: f.file,
        reloadReadiness: "pending",
        seq: 2,
      });
      await f.emit("session_info_changed", { name: "updated" });
      await f.emit("agent_start");
      await f.emit("resources_discover");
      await until(() => f.states()[0]);
      assert.equal(f.packets[2]!.startup, "ready");
      assert.deepEqual(f.states(), [{ kind: "state", state: "running", title: "updated" }]);
      const mode: InteractiveMode = Object.create(InteractiveMode.prototype, {
        sessionManager: { value: f.manager },
        pendingUserInputs: { value: ["queued"] },
        onInputCallback: { value: undefined, writable: true },
      });
      assert.equal(await mode.getUserInput(), "queued");
      await f.emit("agent_settled", { aborted: false });
      await until(() => f.states()[1]);
      assert.equal(
        f.packets.some((p) => p.notification?.kind === "startup-input-drained"),
        false,
      );
      void mode.getUserInput();
      await until(() => f.packets.find((p) => p.notification?.kind === "startup-input-drained"));
      await f.emit("session_shutdown", { reason: "reload" });
      f.install();
      await f.start("reload");
      await until(() => f.states()[2]);
      assert.deepEqual(
        f.packets.filter((p) => p.op === "metadata").map((p) => p.startup),
        ["accepted", "ready", "ready"],
      );
      assert.equal(
        f.packets.filter((p) => p.notification?.kind === "startup-input-drained").length,
        1,
      );
      assert.equal(f.packets.filter((p) => p.op === "bridge").length, 2);
    }));

  for (const verified of [true, false]) {
    it(`resolves a concurrent session switch only after launch verification, verified=${verified}`, () =>
      fixture(async (f) => {
        f.respond(() => {});
        await f.start();
        const change = f.emit("session_before_switch");
        const hello = await until(() => f.packets[0]);
        f.respond(f.reply);
        if (verified) f.reply(hello);
        else f.send({ seq: hello.seq, ok: false, code: 2, error: "No matching pi" });
        assert.deepEqual(await change, verified ? { cancel: true } : undefined);
        assert.equal(f.notices.length, verified ? 1 : 0);
      }));
  }

  it("does not follow a changed launch token through a factory reload", () =>
    fixture(async (f) => {
      await f.start();
      await until(() => f.states()[0]);
      await f.emit("session_shutdown", { reason: "reload" });
      process.env.PI_TMUX_LAUNCH_TOKEN = randomUUID();
      f.install();
      await f.start("reload");
      await f.emit("agent_settled", { aborted: false });
      assert.equal(f.packets.at(-1)?.notification?.kind, "clear");
      assert.equal(f.entries.length, 0);
      assert.equal(await f.emit("session_before_switch"), undefined);
    }));

  it("keeps warm sessions fixed after binding and handles paint and quit without editor input", () =>
    fixture(async (f) => {
      process.env.PI_TMUX_STARTUP_MODE = "warm";
      await f.start();
      await until(() => f.states()[0]);
      assert.equal(f.packets[1]!.startup, "ready");
      assert.deepEqual(f.states()[0], {
        kind: "state",
        state: "waiting-user",
        title: "saved title",
      });
      assert.ok(f.statuses.some((s) => s.managed && s.sessionId === f.manager.getSessionId()));
      for (const type of ["session_before_switch", "session_before_fork"]) {
        assert.deepEqual(await f.emit(type), { cancel: true });
        assert.match(f.notices.at(-1)!, /Conversation ID is fixed/);
      }
      assert.equal(await f.emit("session_before_tree"), undefined);
      f.send({ event: "paint" }, { event: "quit" });
      await until(() => f.shutdowns || undefined);
      assert.deepEqual(f.paints, [true]);
      assert.equal(f.entries.length, 0);
      assert.equal(f.messages.length, 0);
    }));

  for (const reason of ["new", "resume", "fork", "rpc", "regular", "foreign", "missing token"]) {
    it(`does not manage ${reason} outside the launch contract`, () =>
      fixture(async (f) => {
        if (["new", "resume", "fork"].includes(reason))
          process.env.PI_SUBAGENT_SESSION_DIR = f.root;
        if (reason === "rpc") f.context.mode = "rpc";
        if (reason === "regular") f.screen.mode = "regular";
        if (reason === "foreign") process.env.PI_TMUX_SESSION_ID = "other";
        if (reason === "missing token") delete process.env.PI_TMUX_LAUNCH_TOKEN;
        await f.start(reason);
        await f.emit("agent_start");
        await f.emit("agent_settled", { aborted: false });
        assert.equal(await f.emit("session_before_switch"), undefined);
        assert.equal(await f.emit("session_before_fork"), undefined);
        assert.deepEqual(f.statuses, []);
        assert.equal(f.entries.length, 0);
        assert.deepEqual(f.packets, []);
        assert.equal(existsSync(join(f.root, "pi-tmux", "pi-mux-restore.json")), false);
      }));
  }

  for (const field of ["socket", "pid", "token", "serverPid"]) {
    it(`stops before handling any events after a ${field} mismatch`, () =>
      fixture(async (f) => {
        Object.assign(f.hello.source, {
          [field]: field === "token" ? randomUUID() : field === "socket" ? f.file : process.pid + 1,
        });
        f.respond(({ seq }) => f.send({ seq, ok: true, result: f.hello }, { event: "quit" }));
        await f.start();
        await until(() => f.peer?.destroyed || undefined);
        assert.equal(await f.emit("session_before_switch"), undefined);
        assert.equal(f.packets.length, 1);
        assert.equal(f.shutdowns, 0);
        assert.deepEqual(f.diagnostic, []);
      }));
  }
});

describe("publication and recovery", () => {
  it("captures settlements while binding and retries incomplete replies without blocking resources", () =>
    fixture(async (f) => {
      let first = true;
      f.respond((packet) => {
        if (first) {
          first = false;
          f.send({ seq: packet.seq, ok: true, result: {} });
        } else f.reply(packet);
      });
      await f.start();
      await f.emit("agent_settled", { aborted: true });
      assert.equal(f.entries.length, 0);
      await until(() => f.states()[0]);
      assert.equal(f.entries.length, 1);
      assert.equal(f.entries[0]!.customType, "pi-mux-last-run");
      assert.equal(f.entries[0]!.data.aborted, true);
      assert.equal(f.packets.filter((p) => p.op === "bridge").length, 2);
    }));

  it("coalesces changes across a lock failure and accepts messages independently of publication", () =>
    fixture(async (f) => {
      f.respond((p) => {
        if (p.notification?.state === "running")
          f.send({ seq: p.seq, ok: false, code: 75, error: "lock busy" });
        else f.reply(p);
      });
      await f.start();
      await until(() => f.states()[0]);
      await f.emit("agent_start");
      await until(() => f.states()[1]);
      await f.emit("session_info_changed", { name: "discarded" });
      await f.emit("ui_prompt_start");
      await f.emit("session_info_changed", { name: "latest" });
      f.context.isIdle = () => false;
      f.context.signal = new AbortController().signal;
      f.send({ event: "message", message });
      await until(() => f.packets.find((p) => p.op === "consume"));
      assert.equal(f.states().length, 2);
      await until(() => f.states()[2]);
      assert.deepEqual(f.states()[2], {
        kind: "state",
        state: "waiting-approval",
        title: "latest",
      });
    }));

  it("orders an in-flight state, shutdown clear and a new factory without publishing stale queued edits", () =>
    fixture(async (f) => {
      f.respond((p) => {
        if (p.notification?.state !== "running") f.reply(p);
      });
      await f.start();
      await until(() => f.states()[0]);
      await f.emit("agent_start");
      const held = await until(() => f.packets.find((p) => p.notification?.state === "running"));
      await f.emit("session_info_changed", { name: "expired" });
      const stopping = f.emit("session_shutdown", { reason: "reload" });
      f.install();
      await f.start("reload");
      f.install();
      await f.start("reload");
      assert.equal(f.packets.at(-1), held);
      f.reply(held);
      await stopping;
      await until(() => f.states()[2]);
      assert.deepEqual(
        f.packets.map((p) => p.notification?.kind ?? p.op),
        ["bridge", "metadata", "state", "state", "clear", "bridge", "metadata", "state"],
      );
      assert.ok(f.states().every((p) => p.title === "saved title"));
    }));

  it("requires a fresh binding after timeout and never clears through an unconfirmed connection", () =>
    fixture(async (f) => {
      f.respond((p) => {
        if (!p.notification) f.reply(p);
      });
      await f.start();
      await until(() => f.states()[0]);
      await f.emit("session_shutdown", { reason: "reload" });
      assert.equal(
        f.packets.some((p) => p.notification?.kind === "clear"),
        false,
      );
      f.respond(f.reply);
      f.install();
      await f.start("reload");
      await until(() => f.states()[1]);
      assert.deepEqual(
        f.packets.map((p) => p.op),
        ["bridge", "metadata", "publish", "bridge", "metadata", "publish"],
      );
    }));

  it("rejects a replacement server generation even with the same pid", () =>
    fixture(async (f) => {
      await f.start();
      await until(() => f.states()[0]);
      f.hello.generation = randomUUID();
      f.peer.destroy();
      await until(() => f.packets.filter((p) => p.op === "bridge")[1]);
      await until(() => f.peer.destroyed || undefined);
      assert.equal(f.packets.at(-1)?.op, "bridge");
    }));
});

describe("server push", () => {
  it("does not start a new turn under an idle user prompt", () =>
    fixture(async (f) => {
      await f.start();
      await until(() => f.states()[0]);
      await f.emit("ui_prompt_start");
      f.send({ event: "message", message }, { event: "paint" });
      await until(() => f.paints[0]);
      assert.equal(f.messages.length, 0);
      await f.emit("ui_prompt_end");
      await until(() => f.packets.find((p) => p.op === "consume"));
      assert.equal(f.messages.length, 1);
    }));

  it("defers between runs and reports the last message only after its own settlement", () =>
    fixture(async (f) => {
      await f.start();
      await until(() => f.states()[0]);
      f.context.isIdle = () => false;
      f.context.signal = AbortSignal.abort();
      f.send({ event: "message", message }, { event: "paint" });
      await until(() => f.paints[0]);
      assert.equal(f.messages.length, 0);
      await f.emit("agent_settled", { aborted: true });
      f.context.isIdle = () => true;
      const receipt = await until(() => f.packets.find((p) => p.op === "consume"));
      assert.equal(receipt.messageId, message.id);
      assert.equal(f.messages.length, 1);
      assert.deepEqual(f.messages[0]!.options, { deliverAs: "steer", triggerTurn: true });
      assert.equal(
        f.states().some((p) => p.settledMessageId),
        false,
      );
      await f.emit("before_agent_start", { messageType: "custom", message: f.messages[0] });
      await f.emit("agent_start");
      await f.emit("agent_settled", { aborted: true });
      await until(() => f.states().find((p) => p.settledMessageId === message.id));
    }));

  it("retries an unconfirmed consume after reconnect even when the server already removed the message", () =>
    fixture(async (f) => {
      await f.start();
      await until(() => f.states()[0]);
      f.respond((p) => {
        if (p.op !== "consume") return f.reply(p);
        Object.assign(f.hello, { acceptedMessageId: message.id });
        f.peer.destroy();
      });
      f.send({ event: "message", message });
      await until(() => f.diagnostic[0]);
      await f.emit("before_agent_start", { messageType: "custom", message: f.messages[0] });
      await f.emit("agent_settled", { aborted: false });
      f.respond((p) => {
        if (p.op !== "consume") f.reply(p);
      });
      const replay = await until(() => f.packets.filter((p) => p.op === "consume")[1]);
      assert.equal(replay.messageId, message.id);
      assert.equal(
        f.states().some((s) => s.settledMessageId),
        false,
      );
      f.reply(replay);
      await until(() => f.states().find((s) => s.settledMessageId === message.id));
      assert.equal(f.messages.length, 1);
    }));

  it("deduplicates replay after lost consume and view replies and keeps a single redacted diagnostic through reload", () =>
    fixture(async (f) => {
      writeFileSync(f.file, "");
      const stat = statSync(f.file, { bigint: true });
      const viewId = randomUUID();
      const receipt = {
        file: f.file,
        fileIdentity: [stat.dev, stat.ino, stat.birthtimeNs].join(":"),
        responseId: null,
        viewedAt: new Date().toISOString(),
      };
      const frames = [
        { event: "view", receipt, viewId },
        { event: "message", message },
      ];
      f.respond((p) => {
        if (p.op === "viewed") return;
        if (p.op === "consume") f.peer.destroy();
        else f.reply(p);
      });
      await f.start();
      await until(() => f.states()[0]);
      f.send(...frames);
      await until(() => f.diagnostic[0]);
      f.respond(f.reply);
      await f.emit("session_shutdown", { reason: "reload" });
      f.install();
      await f.start("reload");
      await until(() => f.states()[1]);
      f.send(...frames);
      await until(() => f.packets.filter((p) => p.op === "consume")[1]);
      assert.equal(f.entries.length, 1);
      assert.equal(f.entries[0]!.customType, "pi-mux-viewed");
      assert.equal(f.messages.length, 1);
      assert.equal(f.diagnostic.length, 1);
      assert.match(f.diagnostic[0]!, /pi-mux last error: receive: disconnected/);
      assert.deepEqual(
        f.packets.filter((p) => p.op === "viewed").map((p) => p.recorded),
        [true, true],
      );
      f.send({ event: "message", message: { ...message, id: randomUUID(), v: 2 } });
      await until(() => f.packets.find((p) => p.discarded));
      assert.equal(f.messages.length, 1);
      assert.equal(f.diagnostic.length, 1);
      assert.match(f.diagnostic[0]!, /message: invalid envelope/);
      assert.equal(f.diagnostic[0]!.includes(message.text), false);
      assert.deepEqual(f.notices, []);
    }));

  it("reconnects, handles frames in the bind reply and rejects a view of another file", () =>
    fixture(async (f) => {
      await f.start();
      await until(() => f.states()[0]);
      const viewId = randomUUID();
      f.respond((p) => {
        if (p.op === "bridge")
          f.send(
            { seq: p.seq, ok: true, result: f.hello },
            { event: "view", viewId, receipt: { file: "other" } },
            { event: "message", message },
          );
        else f.reply(p);
      });
      f.peer.destroy();
      await until(() => f.packets.find((p) => p.op === "consume"));
      const view = f.packets.find((p) => p.op === "viewed");
      assert.equal(view?.viewId, viewId);
      assert.equal(view?.recorded, false);
      assert.equal(f.messages.length, 1);
      assert.equal(f.entries.length, 0);
    }));
});
