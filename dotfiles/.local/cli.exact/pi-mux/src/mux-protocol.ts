import { createHmac } from "node:crypto";
import type { Socket } from "node:net";
import type { LastRun } from "./history-summary";
import type { ViewReceipt } from "./session-metadata";
import { isRecord, type Candidate, type Session } from "./session-model";

export const SERVER_COMMAND = "--mux-server";
export type WindowsEndpoint = { pipe: string; secret: string };
export type ServerIdentity = { generation: string; serverPid: number };
export type Target = { id: string; token: string };
export type Source = { socket: string; serverPid: number; pid: number; token: string };
export type Phase = "running" | "compacting" | "waiting-approval" | "waiting-user";
export type Notification =
  | { kind: "state"; state: Phase; title: string | null; settledMessageId?: string }
  | { kind: "clear" }
  | { kind: "send-delay"; deadlineMs: number | null }
  | { kind: "startup-input-drained" };

export type PiMetadata = {
  startup: "accepted" | "ready";
  cwd: string;
  file: string;
  reloadReadiness?: "pending" | "drained";
};
export type AgentMessage = { v: 1; id: string; from: string; at: string; text: string };
export type BridgeRequest =
  | ({ op: "bridge"; pid: number } & Target)
  | ({ op: "metadata" } & PiMetadata)
  | { op: "publish"; notification: Notification }
  | { op: "consume"; messageId: string; discarded?: true }
  | { op: "viewed"; viewId: string; recorded: boolean };
export type BridgeEvent =
  | { event: "paint" | "quit" }
  | { event: "message"; message: AgentMessage }
  | { event: "view"; viewId: string; receipt: ViewReceipt }
  | { event: "cancelView"; viewId: string };
export type BridgeHello = ServerIdentity & { source: Source; acceptedMessageId?: string };

export type ProcessSpec = { command: string[]; env: Record<string, string> };
export type Ticket = { name: string; project: string; ticketId: string };
export type PiLaunch = Candidate &
  ProcessSpec & {
    file?: string;
    mode?: "warm" | "create";
    groupId?: string;
    temporary?: boolean;
    ticket?: Ticket;
    ownerId?: string;
  };
export type WorkerLaunch = ProcessSpec & {
  cwd: string;
  name: string;
  project: string;
  token: string;
  settings: string;
};
export type MuxWorker = Pick<WorkerLaunch, "name" | "token" | "settings"> & { pid: number };
export type MuxSession = Candidate &
  Target & {
    pid: number;
    instanceId: string;
    created: number;
    ticket?: Ticket;
    temporary: boolean;
    displayed?: true;
    warm: boolean;
    launchRequest: boolean;
    stopping: boolean;
    expectedFile?: string;
    metadata?: PiMetadata;
    state: Phase | null;
    title: string | null;
    lastRun?: LastRun;
    sendDelayDeadlineMs?: number;
    publishPending: { attemptAt: number } | null;
    blocked: boolean;
    reloadStatus?: "waiting-reload" | "reloading";
    previous?: Session & { temporary: boolean };
    reloadedAt?: number;
  };
export type Inventory = ServerIdentity & {
  restored: boolean;
  deferred?: { generation: string; ids: string[] };
  restoring: Candidate[];
  sessions: MuxSession[];
  workers: MuxWorker[];
};
export type Displayed = Session & { clientPid: number; target: string };
export type Size = { cols: number; rows: number };
export type ViewerEvent =
  | { event: "display"; epoch: number }
  | { event: "output"; epoch: number; bytes: string }
  | { event: "detached" };
export type ViewerRequest =
  | ({ op: "attach"; target: Target; pid: number; parentPid: number } & Size)
  | ({ op: "resize"; epoch: number } & Size)
  | { op: "input"; epoch: number; bytes: string };

export type ManagementRequest =
  | { op: "inventory" }
  | { op: "restore"; restoring: Candidate[]; restored: boolean }
  | { op: "finishRestore"; ids: string[]; completed?: boolean }
  | { op: "start"; launch: PiLaunch }
  | { op: "promote"; target: Target }
  | { op: "notify"; id: string; source: Source; notification: Notification }
  | { op: "send"; target: Target; from: string; text: string; waitMs?: number }
  | { op: "view"; target: Target; receipt: ViewReceipt }
  | { op: "displayed"; clientPid?: number }
  | { op: "switch"; target: Target; clientPid?: number }
  | { op: "close"; target: Target; ifTemporary?: boolean }
  | { op: "worker"; launch: WorkerLaunch }
  | { op: "stopWorker"; worker: Pick<MuxWorker, "name" | "token" | "pid"> }
  | { op: "waiting"; targets: Target[] }
  | { op: "replace"; target: Target; launch: ProcessSpec & { file?: string } }
  | { op: "published"; target: Target }
  | { op: "shutdown"; targets: Target[]; force: boolean };

export type Results = {
  inventory: Inventory;
  restore: null;
  finishRestore: null;
  start: MuxSession;
  promote: null;
  notify: null;
  send: string;
  view: null;
  displayed: Displayed[];
  switch: null;
  close: boolean;
  worker: MuxWorker;
  stopWorker: boolean;
  waiting: null;
  replace: MuxSession | null;
  published: number;
  shutdown: boolean;
  attach: null;
  hello: ServerIdentity;
  bridge: BridgeHello;
  metadata: null;
  publish: null;
  consume: null;
  viewed: null;
};
export type Request = ManagementRequest | BridgeRequest | ViewerRequest | { op: "hello" };
export type Packet = Request & { seq: number; proof?: string };
export type Reply = { seq: number } & (
  | { ok: true; result: Results[keyof Results] }
  | { ok: false; code: number; error: string }
);
export type ServerEvent =
  | BridgeEvent
  | ViewerEvent
  | { event: "challenge"; nonce: string; proof: string };
export type Frame = Packet | Reply | ServerEvent | { nonce: string };

export class MuxError extends Error {
  constructor(
    message: string,
    readonly code = 1,
  ) {
    super(message);
  }
}

export function proof(secret: string, text: string): string {
  return createHmac("sha256", secret).update(text).digest("hex");
}

const MAX_FRAME_BYTES = 16 * 1024 * 1024;

export function sendFrame(socket: Socket, frame: Frame): void {
  if (socket.destroyed || socket.writableEnded) return;
  const line = JSON.stringify(frame) + "\n";
  if (Buffer.byteLength(line) > MAX_FRAME_BYTES || socket.writableLength > MAX_FRAME_BYTES) {
    socket.destroy(new Error("pi-mux IPC buffer limit exceeded"));
    return;
  }
  socket.write(line);
}

export function readFrames(
  socket: Socket,
  receive: (frame: Record<string, unknown>) => void,
): void {
  let pending = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk: string) => {
    try {
      pending += chunk;
      let start = 0;
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n", start)) {
        if (end - start > MAX_FRAME_BYTES) throw new Error("Frame too large");
        const frame: unknown = JSON.parse(pending.slice(start, end));
        if (!isRecord(frame)) throw new Error("Invalid frame");
        receive(frame);
        if (socket.destroyed) return;
        start = end + 1;
      }
      pending = pending.slice(start);
      if (pending.length > MAX_FRAME_BYTES) throw new Error("Frame too large");
    } catch {
      socket.destroy(new Error("Invalid pi-mux IPC frame"));
    }
  });
}
