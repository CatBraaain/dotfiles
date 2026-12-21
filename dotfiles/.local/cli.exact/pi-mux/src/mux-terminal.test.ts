import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { readFrames, type PiMetadata } from "./mux-protocol";
import { INITIAL_SIZE, Terminals, type TerminalTask } from "./mux-terminal";

function channel() {
  const socket = new PassThrough() as unknown as Socket;
  const events: string[] = [];
  const output: string[] = [];
  readFrames(socket, ({ event, bytes }) => {
    events.push(String(event));
    if (typeof bytes === "string") output.push(Buffer.from(bytes, "base64").toString());
  });
  return { socket, events, output };
}

function fixture() {
  const terminals = new Terminals();
  const viewer = channel();
  const bridge = channel();
  const sizes: number[][] = [];
  const written: Buffer[] = [];
  const terminal = {
    resize(cols: number, rows: number) {
      sizes.push([cols, rows]);
    },
    write(bytes: Buffer) {
      written.push(bytes);
    },
  };
  function task(metadata?: PiMetadata) {
    return {
      session: { stopping: false, metadata },
      proc: { terminal },
      bridge: bridge.socket,
      size: INITIAL_SIZE,
    } as TerminalTask;
  }
  function attach(target: TerminalTask, peer = viewer) {
    terminals.attach(
      peer.socket,
      {
        op: "attach",
        pid: process.pid,
        parentPid: process.ppid,
        target: { id: "A", token: "token" },
        ...INITIAL_SIZE,
      },
      target,
    );
  }
  return { terminals, viewer, bridge, sizes, written, task, attach };
}

describe("terminal focus", () => {
  it("restores only the current title on attach, switch and reconnect", () => {
    const { terminals, viewer, task, attach } = fixture();
    const first = task();
    const second = task();
    const titleA = "\x1b]0;π - Fixture A - project-a\x07";
    const titleB = "\x1b]2;π - Fixture B - project-b\x1b\\";
    terminals.output(
      first,
      Buffer.from(
        `old screen\x1b]0;old title\x07${titleA}\x1b]8;;https://example.com\x1b\\old link`,
      ),
    );
    for (const byte of Buffer.from(titleB)) terminals.output(second, Uint8Array.of(byte));
    attach(first);
    assert.deepEqual(viewer.output, [titleA]);
    terminals.switch(second);
    assert.deepEqual(viewer.output, [titleA, titleB]);
    terminals.output(first, Buffer.from("\x1b]0;hidden update\x07hidden text"));
    terminals.switch(first);
    assert.deepEqual(viewer.output, [titleA, titleB, "\x1b]0;hidden update\x07"]);
    const updated = "\x1b]0;live update\x07";
    terminals.output(first, Buffer.from(`current output${updated}`));
    assert.equal(viewer.output.at(-1), `current output${updated}`);
    terminals.detach(first);
    const reconnect = channel();
    attach(first, reconnect);
    assert.deepEqual(reconnect.output, [updated]);
  });

  it("discards oversized, cancelled and incomplete titles without replaying other OSC commands", () => {
    const { terminals, viewer, task, attach } = fixture();
    const first = task();
    const title = "\x1b]0;current\x07";
    terminals.output(
      first,
      Buffer.from(
        `${title}\x1b]0;${"x".repeat(100_000)}\x07\x1b]52;c;selection\x07\x1b]2;cancelled\x18\x07\x1b]0;unfinished`,
      ),
    );
    attach(first);
    assert.deepEqual(viewer.output, [title]);
    terminals.output(first, Buffer.from("\x1b]2;replacement\x07"));
    const next = channel();
    attach(first, next);
    assert.ok(next.output.join("").endsWith("\x1b]2;replacement\x07"));
  });

  it("completes a title split across attachment without printing its suffix as text", () => {
    const { terminals, viewer, task, attach } = fixture();
    const first = task();
    const title = "\x1b]2;π - current\x1b\\";
    const bytes = Buffer.from(title);
    terminals.output(first, bytes.subarray(0, 5));
    attach(first);
    assert.deepEqual(viewer.output, []);
    terminals.output(first, bytes.subarray(5));
    assert.deepEqual(viewer.output, [title]);
  });

  it("keeps icon and window updates independent after a combined title", () => {
    const { terminals, viewer, task, attach } = fixture();
    const first = task();
    terminals.output(first, Buffer.from("\x1b]0;both\x07\x1b]1;icon\x07"));
    attach(first);
    assert.deepEqual(viewer.output, ["\x1b]1;icon\x07\x1b]2;both\x07"]);
  });

  it("uses one same-size redraw per focus and ignores redundant resize events", () => {
    const { terminals, viewer, task, attach, bridge, sizes } = fixture();
    const first = task();
    attach(first);
    terminals.receive(viewer.socket, { op: "resize", epoch: 1, ...INITIAL_SIZE });
    const windows = process.platform === "win32";
    assert.deepEqual(bridge.events, windows ? [] : ["paint"]);
    assert.deepEqual(sizes, windows ? [[INITIAL_SIZE.cols, INITIAL_SIZE.rows]] : []);
    terminals.switch(task());
    terminals.receive(viewer.socket, { op: "resize", epoch: 2, ...INITIAL_SIZE });
    assert.equal(bridge.events.length, windows ? 0 : 2);
    assert.equal(sizes.length, windows ? 2 : 0);
  });
});

describe("terminal input", () => {
  function piMetadata(startup: PiMetadata["startup"]): PiMetadata {
    return { startup, cwd: "/project", file: "/project/session.jsonl" };
  }

  function input(terminals: Terminals, socket: Socket, bytes: string) {
    terminals.receive(socket, {
      op: "input",
      epoch: 1,
      bytes: Buffer.from(bytes).toString("base64"),
    });
  }

  it("drops focus reports until the displayed pi reports startup ready", () => {
    for (const metadata of [undefined, piMetadata("accepted")]) {
      const { terminals, viewer, written, task, attach } = fixture();
      attach(task(metadata));
      input(terminals, viewer.socket, "\x1b[I");
      input(terminals, viewer.socket, "\x1b[O");
      assert.deepEqual(written, [], `startup: ${metadata?.startup ?? "none"}`);
    }
  });

  it("forwards focus reports once the displayed pi reports startup ready", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    attach(task(piMetadata("ready")));
    input(terminals, viewer.socket, "\x1b[I");
    assert.deepEqual(written, [Buffer.from("\x1b[I")]);
  });

  it("drops a focus report split across frames", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    attach(task());
    input(terminals, viewer.socket, "\x1b[");
    input(terminals, viewer.socket, "I");
    input(terminals, viewer.socket, "\x1b[");
    input(terminals, viewer.socket, "O");
    assert.deepEqual(written, []);
  });

  it("forwards a lone escape key at once during startup", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    attach(task());
    input(terminals, viewer.socket, "\x1b");
    input(terminals, viewer.socket, "a");
    assert.deepEqual(written, [Buffer.from("\x1b"), Buffer.from("a")]);
  });

  it("releases a held sequence prefix with the next frame", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    attach(task());
    input(terminals, viewer.socket, "\x1b[");
    input(terminals, viewer.socket, "A");
    assert.deepEqual(written, [Buffer.from("\x1b[A")]);
  });

  it("forwards a held sequence prefix once the displayed pi reports startup ready", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    const target = task();
    attach(target);
    input(terminals, viewer.socket, "\x1b[");
    target.session.metadata = piMetadata("ready");
    input(terminals, viewer.socket, "I");
    assert.deepEqual(written, [Buffer.from("\x1b[I")]);
  });

  it("keeps the other input sharing a frame with a dropped focus report", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    attach(task());
    input(terminals, viewer.socket, "a\x1b[Ib");
    assert.deepEqual(written, [Buffer.from("ab")]);
  });

  it("keeps multi-byte input intact when dropping a focus report", () => {
    const { terminals, viewer, written, task, attach } = fixture();
    attach(task());
    input(terminals, viewer.socket, "あ\x1b[Iい");
    assert.deepEqual(written, [Buffer.from("あい")]);
  });
});
