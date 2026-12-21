import { isUtf8 } from "node:buffer";
import { readFileSync } from "node:fs";
import type { Socket } from "node:net";
import {
  MuxError,
  sendFrame,
  type Displayed,
  type MuxSession,
  type Size,
  type ViewerRequest,
} from "./mux-protocol";
import { inspectWindowsProcess } from "./windows/windows-process";

export type TerminalTask = {
  session: MuxSession;
  proc: Bun.Subprocess;
  bridge?: Socket;
  size: Size;
  titles?: TerminalTitles;
  heldInput?: Buffer;
};

type Viewer = Size & {
  socket: Socket;
  pid: number;
  parentPid: number;
  started: string;
  task: TerminalTask;
  epoch: number;
};

export const INITIAL_SIZE: Size = { cols: 120, rows: 40 };
const MAX_DIMENSION = 32767;

export class Terminals {
  private readonly viewers = new Map<Socket, Viewer>();

  attach(
    socket: Socket,
    request: Extract<ViewerRequest, { op: "attach" }>,
    task: TerminalTask,
  ): void {
    const { pid, parentPid, cols, rows } = request;
    validateSize(request);
    if (!positiveInteger(pid) || !Number.isSafeInteger(parentPid) || parentPid < 0)
      throw new Error("Invalid client identity");
    const started = processStart(pid);
    const viewer = { socket, task, pid, parentPid, started, cols, rows, epoch: 0 };
    this.viewers.set(socket, viewer);
    socket.once("close", () => this.remove(viewer));
    this.focus(viewer, task);
    this.paint(task, "display");
  }

  receive(socket: Socket, request: Exclude<ViewerRequest, { op: "attach" }>): void {
    const viewer = this.viewers.get(socket);
    if (!viewer || viewer.epoch !== request.epoch) return;
    const { task } = viewer;
    if (request.op === "resize") {
      validateSize(request);
      if (viewer.cols === request.cols && viewer.rows === request.rows) return;
      viewer.cols = request.cols;
      viewer.rows = request.rows;
      this.paint(task, "display");
      return;
    }
    if (typeof request.bytes !== "string") throw new Error("Invalid terminal input");
    const input = this.takeForwardableInput(task, Buffer.from(request.bytes, "base64"));
    if (input.length && !task.session.stopping && !task.proc.terminal?.closed)
      task.proc.terminal?.write(input);
  }

  switch(task: TerminalTask, clientPid?: number): void {
    const matches = this.select(clientPid);
    const viewer = matches[0];
    if (!viewer) throw new MuxError("No matching pi-mux client", 3);
    if (matches.length > 1) throw new MuxError("Multiple pi-mux clients match");
    const previous = viewer.task;
    this.focus(viewer, task);
    if (previous !== task) this.paint(previous, "remaining");
    this.paint(task, "display");
    if (!viewer.socket.writable || viewer.socket.destroyed || viewer.task !== task)
      throw new MuxError("Cannot confirm the client display target");
  }

  displayed(clientPid?: number): Displayed[] {
    const matches = this.select(clientPid);
    if (clientPid !== undefined && matches.length > 1)
      throw new MuxError("Multiple pi-mux clients match");
    return matches.flatMap(({ pid, task }) => {
      const { id, instanceId, metadata, stopping } = task.session;
      if (!metadata || stopping) return [];
      return [{ clientPid: pid, id, cwd: metadata.cwd, file: metadata.file, target: instanceId }];
    });
  }

  isDisplayed(task: TerminalTask): boolean {
    return this.peers(task).length > 0;
  }

  replace(previous: TerminalTask, next: TerminalTask): void {
    for (const viewer of this.peers(previous)) this.focus(viewer, next);
    this.paint(next, "display");
  }

  detach(task: TerminalTask): void {
    for (const { socket } of this.peers(task)) {
      this.viewers.delete(socket);
      sendFrame(socket, { event: "detached" });
      socket.end();
    }
  }

  output(task: TerminalTask, chunk: Uint8Array): void {
    if (task.session.stopping) return;
    task.titles ??= new TerminalTitles();
    const peers = this.peers(task);
    const output = task.titles.observe(chunk, peers.length);
    if (!output?.length) return;
    const bytes = output.toString("base64");
    for (const viewer of peers)
      sendFrame(viewer.socket, { event: "output", epoch: viewer.epoch, bytes });
  }

  paint(task: TerminalTask, reason: "startup" | "display" | "remaining" = "startup"): void {
    const peers = this.peers(task);
    const terminal = task.proc.terminal;
    if (!peers.length || !terminal || terminal.closed || task.session.stopping) return;
    const cols = Math.min(...peers.map((peer) => peer.cols));
    const rows = Math.min(...peers.map((peer) => peer.rows));
    const changed = cols !== task.size.cols || rows !== task.size.rows;
    if (!changed && reason === "remaining") return;
    const conpty = process.platform === "win32";
    if (changed || (conpty && reason === "display")) {
      terminal.resize(cols, rows);
      task.size = { cols, rows };
      if (conpty) return;
    }
    if (task.bridge) sendFrame(task.bridge, { event: "paint" });
  }

  private select(clientPid?: number): Viewer[] {
    const viewers = [...this.viewers.values()].filter(
      ({ socket }) => socket.writable && !socket.destroyed,
    );
    if (clientPid === undefined) return viewers;
    if (!positiveInteger(clientPid)) throw new Error("Invalid client PID");
    return viewers.filter((viewer) => {
      if (viewer.pid !== clientPid && viewer.parentPid !== clientPid) return false;
      if (processStart(viewer.pid) !== viewer.started) throw new Error("Client process changed");
      if (viewer.pid === clientPid) return true;
      if (process.platform === "win32") {
        const parent = inspectWindowsProcess(clientPid);
        if (parent.state === "unknown") throw new Error("Cannot verify client parent");
        return (
          parent.state === "live" && BigInt(parent.identity.creationTime) < BigInt(viewer.started)
        );
      }
      return linuxProcess(viewer.pid).parent === clientPid;
    });
  }

  private peers(task: TerminalTask): Viewer[] {
    return [...this.viewers.values()].filter((viewer) => viewer.task === task);
  }

  private focus(viewer: Viewer, task: TerminalTask): void {
    viewer.task = task;
    viewer.epoch++;
    sendFrame(viewer.socket, { event: "display", epoch: viewer.epoch });
    const title = task.titles?.current();
    if (title) sendFrame(viewer.socket, { event: "output", epoch: viewer.epoch, bytes: title });
  }

  private takeForwardableInput(task: TerminalTask, received: Buffer): Buffer {
    const input = task.heldInput ? Buffer.concat([task.heldInput, received]) : received;
    if (task.session.metadata?.startup === "ready") {
      task.heldInput = undefined;
      return input;
    }
    const text = input.toString("latin1").replace(FOCUS_REPORT, "");
    const prefix = FOCUS_REPORT_PREFIX.exec(text)?.[0];
    task.heldInput = prefix ? Buffer.from(prefix, "latin1") : undefined;
    return Buffer.from(prefix ? text.slice(0, -prefix.length) : text, "latin1");
  }

  private remove(viewer: Viewer): void {
    if (!this.viewers.delete(viewer.socket)) return;
    this.paint(viewer.task, "remaining");
  }
}

const ESC = "\x1b";
const BEL = "\x07";
const FOCUS_REPORT = new RegExp(`${ESC}\\[[IO]`, "g");
const FOCUS_REPORT_PREFIX = new RegExp(`${ESC}\\[$`);
const MAX_TITLE_BYTES = 8192;
const TITLE_HEADER_BYTES = "\x1b]0;".length;
const TITLE_BODY = "[^\x00-\x1f]*";
const TITLE = new RegExp(`${ESC}\\]([012]);(${TITLE_BODY})(?:${BEL}|${ESC}\\\\)`, "g");
const PARTIAL_TITLE = new RegExp(`${ESC}(?:\\](?:[012](?:;${TITLE_BODY}${ESC}?)?)?)?$`);

class TerminalTitles {
  private pending = Buffer.alloc(0);
  private hiddenPrefix = false;
  private icon = "";
  private window = "";

  observe(chunk: Uint8Array, viewers: number): Buffer | undefined {
    if (!this.pending.length && !chunk.includes(ESC.charCodeAt(0)))
      return viewers ? Buffer.from(chunk) : undefined;
    const data = this.pending.length ? Buffer.concat([this.pending, chunk]) : Buffer.from(chunk);
    const bytes = data.toString("latin1");
    let start = this.hiddenPrefix ? this.pending.length : 0;
    for (const match of bytes.matchAll(TITLE)) {
      const [sequence, code, payload] = match;
      if (!code || payload === undefined || payload.length > MAX_TITLE_BYTES) continue;
      const encoded = Buffer.from(payload, "latin1");
      if (!isUtf8(encoded) || /\p{Cc}/u.test(encoded.toString())) continue;
      if (match.index === 0) start = 0;
      this.update(code, sequence);
    }
    const partial = PARTIAL_TITLE.exec(bytes);
    const end =
      partial && partial[0].length <= MAX_TITLE_BYTES + TITLE_HEADER_BYTES + 1
        ? partial.index
        : data.length;
    this.pending = Buffer.from(data.subarray(end));
    this.hiddenPrefix = viewers === 0 || (end === 0 && this.hiddenPrefix);
    return viewers ? data.subarray(start, end) : undefined;
  }

  current(): string {
    const title = this.icon === this.window ? this.window : this.icon + this.window;
    return Buffer.from(title, "latin1").toString("base64");
  }

  private update(code: string, sequence: string): void {
    if (code === "0" || code === "1") this.icon = sequence;
    if (code === "0" || code === "2") this.window = sequence;
    if (code === "1" && this.window.startsWith("\x1b]0;"))
      this.window = "\x1b]2;" + this.window.slice(TITLE_HEADER_BYTES);
    if (code === "2" && this.icon.startsWith("\x1b]0;"))
      this.icon = "\x1b]1;" + this.icon.slice(TITLE_HEADER_BYTES);
  }
}

function positiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function validateSize({ cols, rows }: Size): void {
  if (
    !positiveInteger(cols) ||
    !positiveInteger(rows) ||
    cols > MAX_DIMENSION ||
    rows > MAX_DIMENSION
  )
    throw new Error("Invalid terminal size");
}

function processStart(pid: number): string {
  if (process.platform !== "win32") return linuxProcess(pid).started;
  const processInfo = inspectWindowsProcess(pid);
  if (processInfo.state !== "live") throw new Error(`Cannot verify client process ${pid}`);
  return processInfo.identity.creationTime;
}

function linuxProcess(pid: number) {
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const parent = Number(fields[1]);
  const started = fields[19];
  if (!started || !Number.isSafeInteger(parent) || /^[ZXx]$/.test(fields[0] ?? ""))
    throw new Error(`Cannot verify client process ${pid}`);
  return { parent, started };
}
