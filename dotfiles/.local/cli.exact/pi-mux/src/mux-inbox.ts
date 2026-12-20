import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import type { Socket } from "node:net";
import { readSessionLastRun } from "./history-summary";
import {
  MuxError,
  sendFrame,
  type AgentMessage,
  type MuxSession,
  type Notification,
} from "./mux-protocol";
import { isViewReceipt, metadataFileIdentity, type ViewReceipt } from "./session-metadata";
import { isRecord, UUID } from "./session-model";

export type Repair = (session: MuxSession) => Promise<void>;

type Delivery = { message: AgentMessage; finish?: (error?: string) => void };
const VIEW_TIMEOUT_MS = 5000;
const MAX_MESSAGE_LENGTH = 2800;
const MAX_TIMER_MS = 2_147_483_647;

export class Inbox {
  private readonly queue = new Map<string, Delivery>();
  private readonly views = new Map<
    string,
    { receipt: ViewReceipt; finish: (reason?: string) => void }
  >();
  private publications?: Promise<void>;
  private binding?: Socket;
  private lastConsumed?: string;
  acceptedMessageId?: string;
  bridge?: Socket;

  constructor(
    private readonly session: MuxSession,
    private readonly repair?: Repair,
  ) {}

  async bind(socket: Socket): Promise<void> {
    this.bridge?.destroy();
    this.bridge = undefined;
    this.binding?.destroy();
    this.binding = socket;
    socket.once("close", () => {
      if (this.binding === socket) this.binding = undefined;
      if (this.bridge === socket) this.bridge = undefined;
    });
    await this.publications;
    if (socket !== this.binding || this.session.stopping)
      throw new MuxError("Pi bridge is no longer current", 2);
    this.binding = undefined;
    this.bridge = socket;
  }

  resume(): void {
    if (!this.bridge) return;
    this.deliverNext();
    for (const [viewId, { receipt }] of this.views)
      sendFrame(this.bridge, { event: "view", viewId, receipt });
  }

  close(): void {
    this.binding?.destroy();
    this.bridge?.destroy();
    for (const delivery of this.queue.values())
      delivery.finish?.("Pi exited before consuming message");
    this.queue.clear();
    for (const view of this.views.values()) view.finish("Pi exited before recording view");
  }

  publish(notification: Notification): Promise<void> {
    const publication = this.publications
      ? this.publications.then(() => this.apply(notification))
      : this.apply(notification);
    const settled = publication.then(
      () => undefined,
      () => undefined,
    );
    this.publications = settled;
    void settled.then(() => {
      if (this.publications === settled) this.publications = undefined;
    });
    return publication;
  }

  async send(from: string, text: string, waitMs?: number): Promise<string> {
    if (
      typeof from !== "string" ||
      !from ||
      typeof text !== "string" ||
      !text.trim() ||
      text.includes("\0") ||
      Array.from(text).length > MAX_MESSAGE_LENGTH
    )
      throw new Error("Invalid pi-mux message");
    if (waitMs !== undefined && (!Number.isSafeInteger(waitMs) || waitMs <= 0))
      throw new Error("Invalid message timeout");
    const id = randomUUID();
    const delivery: Delivery = { message: { v: 1, id, from, at: new Date().toISOString(), text } };
    this.queue.set(id, delivery);
    this.acceptedMessageId = id;
    if (this.session.state === "waiting-user") {
      this.session.state = null;
      delete this.session.lastRun;
    }
    if (this.queue.size === 1) this.deliverNext();
    if (waitMs !== undefined) {
      await new Promise<void>((resolve, reject) => {
        const deadline = performance.now() + waitMs;
        let timer: ReturnType<typeof setTimeout>;
        function wait() {
          const remaining = deadline - performance.now();
          if (remaining <= 0) delivery.finish?.("Timed out waiting for message");
          else timer = setTimeout(wait, Math.min(MAX_TIMER_MS, Math.ceil(remaining)));
        }
        delivery.finish = (reason) => {
          clearTimeout(timer);
          delete delivery.finish;
          if (reason) reject(new Error(`${reason}: ${id}`));
          else resolve();
        };
        wait();
      });
    }
    return id;
  }

  consume(id: string, discarded?: true): void {
    if (typeof id !== "string" || !UUID.test(id) || (discarded !== undefined && discarded !== true))
      throw new Error("Invalid message acknowledgement");
    if (id === this.lastConsumed) return;
    const delivery = this.queue.values().next().value;
    if (!delivery || id !== delivery.message.id)
      throw new Error("Unexpected message acknowledgement");
    this.queue.delete(id);
    this.lastConsumed = id;
    delivery.finish?.(discarded ? "Bridge discarded message" : undefined);
    if (discarded && !this.queue.size) this.acceptedMessageId = undefined;
    this.deliverNext();
  }

  async view(receipt: ViewReceipt): Promise<void> {
    const file = this.session.metadata?.file;
    if (
      !file ||
      !isViewReceipt(receipt) ||
      realpathSync(file) !== receipt.file ||
      metadataFileIdentity(receipt.file) !== receipt.fileIdentity
    )
      throw new Error("View receipt does not match the active session file");
    const viewId = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.bridge) sendFrame(this.bridge, { event: "cancelView", viewId });
        this.views.get(viewId)?.finish("Timed out waiting for view receipt");
      }, VIEW_TIMEOUT_MS);
      this.views.set(viewId, {
        receipt,
        finish: (reason) => {
          clearTimeout(timer);
          this.views.delete(viewId);
          if (reason) reject(new Error(reason));
          else resolve();
        },
      });
      if (this.bridge) sendFrame(this.bridge, { event: "view", viewId, receipt });
    });
  }

  viewed(id: string, recorded: boolean): void {
    const view = this.views.get(id);
    if (!view || typeof recorded !== "boolean") throw new Error("Unexpected view acknowledgement");
    view.finish(recorded ? undefined : "Bridge rejected view receipt");
  }

  private deliverNext(): void {
    const next = this.queue.values().next().value;
    if (next && this.bridge) sendFrame(this.bridge, { event: "message", message: next.message });
  }

  private async apply(notification: Notification): Promise<void> {
    const session = this.session;
    if (session.stopping) throw new MuxError("Pi is stopping", 2);
    if (!isRecord(notification)) throw new Error("Invalid notification");
    switch (notification.kind) {
      case "send-delay": {
        const deadline = notification.deadlineMs;
        if (deadline === null) delete session.sendDelayDeadlineMs;
        else if (Number.isSafeInteger(deadline) && deadline > 0)
          session.sendDelayDeadlineMs = deadline;
        else throw new Error("Invalid send delay");
        return;
      }
      case "startup-input-drained":
        if (!session.metadata) throw new Error("Missing pi startup notification");
        session.metadata.reloadReadiness = "drained";
        return;
      case "clear":
        session.state = null;
        session.title = null;
        session.blocked = false;
        session.publishPending = null;
        delete session.lastRun;
        return;
      case "state":
        break;
      default:
        throw new Error("Invalid notification kind");
    }
    const { state, title, settledMessageId } = notification;
    if (
      !["running", "compacting", "waiting-approval", "waiting-user"].includes(state) ||
      (title !== null && typeof title !== "string") ||
      (settledMessageId !== undefined &&
        (state !== "waiting-user" ||
          typeof settledMessageId !== "string" ||
          !UUID.test(settledMessageId)))
    )
      throw new Error("Invalid session state");
    if (state === "waiting-user") {
      if (
        this.queue.size ||
        (this.acceptedMessageId && this.acceptedMessageId !== settledMessageId)
      )
        return;
      this.acceptedMessageId = undefined;
    }
    session.state = state;
    session.title = title;
    session.lastRun =
      state === "waiting-user" && session.metadata
        ? readSessionLastRun(session.metadata.file, session.id)
        : undefined;
    session.blocked = false;
    if (state !== "running") return;
    try {
      if (this.repair) await this.repair({ ...session });
      if (session.temporary) throw new Error("Temporary session promotion is incomplete");
      session.publishPending = null;
    } catch (error) {
      if (error instanceof MuxError && error.code === 75) {
        session.blocked = true;
        session.publishPending = { attemptAt: Date.now() };
      }
      throw error;
    }
  }
}
