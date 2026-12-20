import type {
  ExtensionAPI,
  ExtensionContext,
  SessionBeforeCompactEvent,
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import { SEND_DELAY_STATUS_EVENT } from "../send-delay/status.ts";
import { isRecord, type Notification } from "./ipc.ts";
import type { Inbox } from "./messages.ts";
import {
  SESSION_STATE_EVENT,
  type SessionState,
  type SessionStateStatus,
} from "./session-state-tmux.ts";

const SEND_DELAY_HOLD_MS = 5_000;
const LAST_RUN_ENTRY_TYPE = "pi-mux-last-run";
const MAX_APPEND_ATTEMPTS = 2;

type Settlement = { atMs: number; aborted: boolean };
type Snapshot = Extract<Notification, { kind: "state" }>;

export class SessionPublication {
  private readonly pendingSettlements: Settlement[] = [];
  private revision = 0;
  private publishedRevision = 0;
  private lastPublished?: Snapshot;
  private retryState = false;
  private deadline?: number | null;
  private publishedDeadline?: number | null;
  private retryDeadline = false;
  private managed = false;
  running = false;
  compacting = false;
  waitingForApproval = false;

  constructor(
    private readonly pi: ExtensionAPI,
    readonly sessionId: string,
    public title: string | null,
    readonly inbox: Inbox,
    private readonly schedule: () => void,
  ) {}

  bind(): void {
    this.managed = true;
    for (const settlement of this.pendingSettlements) this.record(settlement);
    this.pendingSettlements.length = 0;
    this.changed();
  }

  settle(aborted: boolean): void {
    const settlement = { atMs: Date.now(), aborted };
    this.running = false;
    this.inbox.settle();
    if (this.managed) this.record(settlement);
    else this.pendingSettlements.push(settlement);
    this.changed();
  }

  private record(settlement: Settlement): void {
    this.revision++;
    for (let attempt = 1; attempt <= MAX_APPEND_ATTEMPTS; attempt++) {
      try {
        this.pi.appendEntry(LAST_RUN_ENTRY_TYPE, { sessionId: this.sessionId, ...settlement });
        return;
      } catch {
        if (attempt === MAX_APPEND_ATTEMPTS) console.error("pi-mux: could not record the last run");
      }
    }
  }

  private phase(): SessionState {
    if (this.waitingForApproval) return "waiting-approval";
    if (this.compacting) return "compacting";
    return this.running ? "running" : "waiting-user";
  }

  changed(): void {
    this.pi.events.emit(SESSION_STATE_EVENT, {
      sessionId: this.sessionId,
      state: this.phase(),
      managed: this.managed,
    } satisfies SessionStateStatus);
    this.schedule();
  }

  sendDelay(event: unknown): void {
    if (!isRecord(event) || event.sessionId !== this.sessionId) return;
    const { deadlineMs, outcome } = event;
    if (deadlineMs === null) {
      if (outcome === "send" && !clearsDelay(this.lastPublished?.state)) return;
      this.deadline = null;
    } else {
      if (
        typeof deadlineMs !== "number" ||
        !Number.isSafeInteger(deadlineMs) ||
        deadlineMs <= Date.now() ||
        deadlineMs > Number.MAX_SAFE_INTEGER - SEND_DELAY_HOLD_MS
      )
        return;
      this.deadline = deadlineMs + SEND_DELAY_HOLD_MS;
    }
    this.schedule();
  }

  get needsDelayClear(): boolean {
    return this.retryDeadline || this.deadline != null || this.publishedDeadline != null;
  }

  next(): { notification: Notification; commit(): void } | undefined {
    const deadlineMs = this.deadline;
    if (
      deadlineMs !== undefined &&
      (this.retryDeadline || deadlineMs !== this.publishedDeadline) &&
      (deadlineMs === null || deadlineMs > Date.now())
    ) {
      this.retryDeadline = true;
      return {
        notification: { kind: "send-delay", deadlineMs },
        commit: () => {
          this.retryDeadline = false;
          this.publishedDeadline = deadlineMs;
        },
      };
    }
    const state = this.phase();
    const settledMessageId = state === "waiting-user" ? this.inbox.settledMessageId : undefined;
    const revision = this.revision;
    const hasSettlement = state === "waiting-user" && this.publishedRevision !== revision;
    const previous = this.lastPublished;
    if (
      !this.retryState &&
      !hasSettlement &&
      previous?.state === state &&
      previous.title === this.title &&
      previous.settledMessageId === settledMessageId
    )
      return;
    const notification: Snapshot = { kind: "state", state, title: this.title, settledMessageId };
    this.retryState = true;
    return {
      notification,
      commit: () => {
        this.retryState = false;
        this.lastPublished = notification;
        if (state === "waiting-user") this.publishedRevision = revision;
        if (this.deadline != null && this.deadline === deadlineMs && clearsDelay(state))
          this.deadline = null;
      },
    };
  }
}

function clearsDelay(state?: SessionState): boolean {
  return state === "running" || state === "waiting-approval";
}

export function registerSessionState(
  pi: ExtensionAPI,
  current: (ctx?: ExtensionContext) => SessionPublication | undefined,
): void {
  pi.events.on(SEND_DELAY_STATUS_EVENT, (event) => current()?.sendDelay(event));
  pi.on("session_info_changed", (event, ctx) => {
    const publication = current(ctx);
    if (!publication) return;
    publication.title = event.name ?? null;
    publication.changed();
  });
  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType === "custom") current(ctx)?.inbox.include(event.message);
  });
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role === "custom") current(ctx)?.inbox.include(message);
  });
  pi.on("agent_start", (_event, ctx) => {
    const publication = current(ctx);
    if (!publication) return;
    publication.running = true;
    publication.changed();
  });
  pi.on("agent_settled", (event, ctx) => current(ctx)?.settle(event.aborted));

  function onCompaction(
    event: SessionBeforeCompactEvent | SessionCompactEvent | SessionCompactFailedEvent,
    ctx: ExtensionContext,
  ): void {
    if (event.reason !== "manual") return;
    const publication = current(ctx);
    if (!publication) return;
    const active = event.type === "session_before_compact";
    if (publication.compacting === active) return;
    publication.compacting = active;
    publication.changed();
  }
  pi.on("session_before_compact", onCompaction);
  pi.on("session_compact", onCompaction);
  pi.on("session_compact_failed", onCompaction);
  pi.on("ui_prompt_start", (_event, ctx) => {
    const publication = current(ctx);
    if (!publication) return;
    publication.waitingForApproval = true;
    publication.changed();
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    const publication = current(ctx);
    if (!publication) return;
    publication.waitingForApproval = false;
    publication.changed();
  });
}
