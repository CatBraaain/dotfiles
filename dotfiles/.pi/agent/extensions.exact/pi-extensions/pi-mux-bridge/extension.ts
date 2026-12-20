import { resolve } from "node:path";
import * as sdk from "@earendil-works/pi-coding-agent";
import type {
  ExtensionAPI,
  ExtensionContext,
  InteractiveMode,
} from "@earendil-works/pi-coding-agent";
import { truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { isSubagentSession } from "../agents/session-path.ts";
import { registerLegacyDraftRecovery } from "./first-input-handoff.ts";
import {
  BridgeConnection,
  Failure,
  launchFor,
  UUID,
  type Launch,
  type Request,
  type Server,
} from "./ipc.ts";
import { Inbox } from "./messages.ts";
import { recordDispatchTicket, recordViewReceipt } from "./session-metadata.ts";
import { registerSessionState, SessionPublication } from "./session-state.ts";

const WIDGET = "pi-mux-bridge";
const PROCESS = Symbol.for("pi-mux-bridge.process");
const RETRY_MS = 1_000;
const MAX_WINDOWS_RETRY_MS = 30_000;
const MESSAGE_RECHECK_MS = 100;

type History = {
  key: string;
  server?: Server;
  accepted: boolean;
  observed: boolean;
  drained: boolean;
  inbox: Inbox;
  diagnostic?: string;
};
type ProcessState = { current?: Session; history?: History; closing?: Promise<void> };
const shared = globalThis as typeof globalThis & { [PROCESS]?: ProcessState };
const runtime: ProcessState = (shared[PROCESS] ??= {});

export default function fixedSessionExtension(pi: ExtensionAPI): void {
  let session: Session | undefined;
  const recoverDraft = registerLegacyDraftRecovery(pi);
  pi.on("session_start", (event, ctx) => {
    if (runtime.current) runtime.closing = runtime.current.stop();
    session = undefined;
    runtime.current = undefined;
    if (ctx.mode !== "tui" || isSubagentSession(ctx.sessionManager.getSessionDir())) return;
    const launch = launchFor(ctx.sessionManager.getSessionId());
    if (!launch) return;
    const file = ctx.sessionManager.getSessionFile();
    if (!file) return;
    const key = JSON.stringify([launch.socket, launch.token, launch.id, ctx.cwd, resolve(file)]);
    if (runtime.history?.key !== key) {
      if (event.reason === "reload" && runtime.history) return;
      runtime.history = {
        key,
        inbox: new Inbox(),
        accepted: false,
        observed: false,
        drained: false,
      };
    }
    const history = runtime.history;
    let screen: TUI | undefined;
    ctx.ui.setWidget(WIDGET, (tui, theme) => {
      screen = tui;
      return {
        render: (width) =>
          history.diagnostic
            ? [theme.fg("dim", truncateToWidth(history.diagnostic, width, "…"))]
            : [],
        invalidate() {},
      };
    });
    if (screen?.mode !== "fullscreen") {
      ctx.ui.setWidget(WIDGET, undefined);
      return;
    }
    session = new Session(pi, ctx, launch, resolve(file), history, screen, recoverDraft);
    runtime.current = session;
    session.start(runtime.closing);
  });

  function current(ctx?: ExtensionContext) {
    if (!session?.active || (ctx && session.launch.id !== ctx.sessionManager.getSessionId()))
      return;
    return session;
  }
  async function rejectSessionChange(ctx: ExtensionContext) {
    const owner = current(ctx);
    if (!owner) return;
    await owner.identified.promise;
    if (owner !== current(ctx) || !owner.managed) return;
    ctx.ui.notify("Conversation ID is fixed. Use pi-mux new or pi-mux open <session-id>.", "error");
    return { cancel: true };
  }
  pi.on("session_before_switch", (_event, ctx) => rejectSessionChange(ctx));
  pi.on("session_before_fork", (_event, ctx) => rejectSessionChange(ctx));
  pi.on("resources_discover", (_event, ctx) => current(ctx)?.ready());
  registerSessionState(pi, (ctx) => current(ctx)?.publication);
  pi.on("session_shutdown", async (event) => {
    if (!session || runtime.current !== session) return;
    runtime.current = undefined;
    if (event.reason !== "reload") runtime.history = undefined;
    runtime.closing = session.stop();
    await runtime.closing;
  });
}

export function nextRetryMs(previous: number, platform = process.platform): number {
  return platform === "win32" ? Math.min(previous * 2, MAX_WINDOWS_RETRY_MS) : RETRY_MS;
}

class Session {
  readonly publication: SessionPublication;
  readonly identified = Promise.withResolvers<void>();
  private previous?: Promise<void>;
  active = true;
  managed = false;
  private readonly create = process.env.PI_TMUX_STARTUP_MODE === "create";
  private readonly cwd: string;
  private connection?: BridgeConnection;
  private connected = false;
  private discovered = false;
  private notifiedReady = false;
  private publishing?: Promise<void>;
  private retry?: NodeJS.Timeout;
  private retryMs = RETRY_MS;
  private pendingMessage?: unknown;
  private replayedReceipt?: string;
  private recheck?: NodeJS.Timeout;
  private stopObserving?: () => void;

  constructor(
    private readonly pi: ExtensionAPI,
    private readonly ctx: ExtensionContext,
    readonly launch: Launch,
    private readonly file: string,
    private readonly history: History,
    private readonly screen: TUI,
    private readonly recoverDraft: (ctx: ExtensionContext) => void,
  ) {
    this.cwd = ctx.cwd;
    this.publication = new SessionPublication(
      pi,
      launch.id,
      ctx.sessionManager.getSessionName() ?? null,
      history.inbox,
      () => this.schedule(),
    );
  }

  start(closing?: Promise<void>): void {
    if (!this.history.observed) {
      this.stopObserving = observeInputWait(this.ctx, this.file, () => {
        this.history.observed = true;
        this.schedule();
      });
    }
    this.previous = closing;
    if (closing) void closing.then(() => this.connect());
    else this.connect();
  }

  ready(): void {
    this.discovered = true;
    this.publication.changed();
  }

  async stop(): Promise<void> {
    this.active = false;
    this.identified.resolve();
    this.stopObserving?.();
    clearTimeout(this.retry);
    clearTimeout(this.recheck);
    const connection = this.connection;
    if (!connection) return this.previous;
    try {
      await this.publishing;
      if (!this.connected) return;
      if (this.publication.needsDelayClear) {
        await connection
          .request({ op: "publish", notification: { kind: "send-delay", deadlineMs: null } })
          .catch(() => undefined);
      }
      if (this.connected)
        await connection.request({ op: "publish", notification: { kind: "clear" } });
    } catch {
      return;
    } finally {
      connection.close();
    }
  }

  private connect(): void {
    if (!this.active) return;
    try {
      this.connection = new BridgeConnection(this.launch, this.history.server, {
        bound: (server, acceptedMessageId) => {
          if (!this.active) return;
          this.connected = true;
          this.history.server = server;
          if (acceptedMessageId && acceptedMessageId === this.history.inbox.pendingReceipt) {
            this.replayedReceipt = acceptedMessageId;
            void this.acknowledge({ op: "consume", messageId: acceptedMessageId });
          }
          if (!this.managed) {
            this.managed = true;
            this.identified.resolve();
            this.retryMs = RETRY_MS;
            try {
              recordDispatchTicket(this.pi, this.ctx.sessionManager, process.env);
            } catch {
              this.report("ticket", "record failed");
            }
            this.publication.bind();
          } else this.schedule();
        },
        receive: (frame) => this.receive(frame),
        disconnected: (reason) => this.disconnected(reason),
      });
    } catch (error) {
      this.disconnected(error instanceof Failure ? error : new Failure("disconnected"));
    }
  }

  private disconnected(reason: Failure): void {
    this.connected = false;
    this.connection = undefined;
    this.pendingMessage = undefined;
    this.replayedReceipt = undefined;
    clearTimeout(this.recheck);
    this.recheck = undefined;
    if (!this.active) return;
    if (reason.kind === "absent" || reason.kind === "mismatch") {
      this.active = false;
      this.identified.resolve();
      this.stopObserving?.();
      clearTimeout(this.retry);
      return;
    }
    this.report("receive", reason.kind);
    this.recover();
  }

  private recover(): void {
    if (this.retry || !this.active) return;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (this.connected) this.schedule();
      else this.connect();
    }, this.retryMs);
    this.retryMs = nextRetryMs(this.retryMs);
  }

  private schedule(): void {
    const connection = this.connection;
    if (!this.active || !this.connected || !connection) return;
    this.deliver();
    if (this.retry || this.publishing) return;
    const publication = this.next();
    if (!publication) return;
    this.publishing = connection
      .request(publication.request)
      .then(
        () => {
          if (!this.active) return;
          this.retryMs = RETRY_MS;
          publication.commit();
        },
        () => {
          if (this.connected) this.recover();
        },
      )
      .finally(() => {
        this.publishing = undefined;
        this.schedule();
      });
  }

  private next(): { request: Request; commit(): void } | undefined {
    const accept = this.create && !this.history.accepted;
    if (accept || (this.discovered && !this.notifiedReady)) {
      return {
        request: {
          op: "metadata",
          startup: accept ? "accepted" : "ready",
          file: this.file,
          cwd: this.cwd,
          reloadReadiness: this.stopObserving || this.history.observed ? "pending" : undefined,
        },
        commit: () => {
          if (accept) this.history.accepted = true;
          else {
            this.notifiedReady = true;
            this.recoverDraft(this.ctx);
          }
        },
      };
    }
    if (!this.discovered) return;
    if (this.history.observed && !this.history.drained) {
      return {
        request: { op: "publish", notification: { kind: "startup-input-drained" } },
        commit: () => {
          this.history.drained = true;
        },
      };
    }
    const state = this.publication.next();
    if (state)
      return { request: { op: "publish", notification: state.notification }, commit: state.commit };
  }

  private receive(frame: Record<string, unknown>): void {
    if (!this.active || this.ctx.sessionManager.getSessionId() !== this.launch.id) return;
    const { event, viewId } = frame;
    switch (event) {
      case "paint":
        this.screen.requestRender(true);
        return;
      case "quit":
        this.ctx.shutdown();
        return;
      case "message":
        if (this.pendingMessage !== undefined || !frame.message) throw new Failure("protocol");
        this.pendingMessage = frame.message;
        this.deliver();
        return;
      case "view":
      case "cancelView": {
        if (typeof viewId !== "string" || !UUID.test(viewId)) throw new Failure("protocol");
        const views = this.history.inbox.views;
        if (event === "cancelView") {
          views.delete(viewId);
          return;
        }
        let recorded = views.get(viewId);
        if (recorded === undefined) {
          try {
            recorded = recordViewReceipt(this.pi, this.ctx.sessionManager, frame.receipt);
          } catch {
            this.report("view", "record failed");
            recorded = false;
          }
          views.set(viewId, recorded);
        }
        void this.acknowledge({ op: "viewed", viewId, recorded });
        return;
      }
      default:
        throw new Failure("protocol");
    }
  }

  private deliver(): void {
    if (!this.discovered || this.pendingMessage === undefined || this.recheck) return;
    if (this.publication.waitingForApproval && this.ctx.isIdle()) return;
    try {
      const receipt = this.history.inbox.deliver(this.pi, this.ctx, this.pendingMessage);
      if (receipt) {
        if (receipt.discarded) this.report("message", "invalid envelope");
        this.pendingMessage = undefined;
        if (receipt.messageId !== this.replayedReceipt) void this.acknowledge(receipt);
        return;
      }
    } catch (error) {
      if (error instanceof Failure) {
        this.connection?.close(error);
        return;
      }
      this.report("message", "injection failed");
    }
    this.recheck = setTimeout(() => {
      this.recheck = undefined;
      this.deliver();
    }, MESSAGE_RECHECK_MS);
  }

  private async acknowledge(
    receipt: Extract<Request, { op: "consume" | "viewed" }>,
  ): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    try {
      await connection.request(receipt);
    } catch (error) {
      if (this.active && this.connection === connection)
        connection.close(error instanceof Failure ? error : new Failure("disconnected"));
      return;
    }
    if (!this.active || this.connection !== connection) return;
    if (receipt.op === "viewed") this.history.inbox.views.delete(receipt.viewId);
    else {
      if (this.replayedReceipt === receipt.messageId) this.replayedReceipt = undefined;
      this.history.inbox.confirm(receipt.messageId);
      this.schedule();
    }
  }

  private report(operation: string, failure: string): void {
    const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    this.history.diagnostic = `${timestamp} pi-mux last error: ${operation}: ${failure}`;
    this.screen.requestRender();
  }
}

// Pi exposes no event after CLI inputs finish: https://github.com/earendil-works/pi/blob/v1.8.0/packages/coding-agent/src/modes/interactive/interactive-mode.ts
function observeInputWait(ctx: ExtensionContext, file: string, observed: () => void) {
  const prototype = sdk.InteractiveMode?.prototype;
  const original = prototype?.getUserInput;
  const manager = ctx.sessionManager;
  const id = manager.getSessionId();
  const cwd = ctx.cwd;
  if (
    !prototype ||
    typeof original !== "function" ||
    !Reflect.set(prototype, "getUserInput", getUserInput)
  ) {
    ctx.ui.notify("pi-mux: cannot observe initial input completion", "warning");
    return;
  }
  return stop;

  function stop() {
    if (prototype.getUserInput === getUserInput) prototype.getUserInput = original;
  }

  function getUserInput(this: InteractiveMode): Promise<string> {
    if (this["sessionManager"] !== manager) return original.call(this);
    const pending = this["pendingUserInputs"];
    const empty = Array.isArray(pending) && pending.length === 0;
    const previous = this["onInputCallback"];
    const input = original.call(this);
    const callback = this["onInputCallback"];
    if (!empty || typeof callback !== "function" || callback === previous) return input;
    stop();
    const currentFile = manager.getSessionFile();
    if (
      manager.getSessionId() === id &&
      manager.getCwd() === cwd &&
      currentFile &&
      resolve(currentFile) === file
    )
      observed();
    return input;
  }
}
