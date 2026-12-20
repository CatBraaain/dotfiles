import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Failure, isRecord, UUID, type Request } from "./ipc.ts";

const MESSAGE_TEXT_MAX_CODE_POINTS = 2800;

export function decodeAgentMessage(envelope: unknown) {
  if (!isRecord(envelope)) return;
  const { v, id, from, at, text } = envelope;
  if (v !== 1 || typeof id !== "string" || !UUID.test(id)) return;
  if (
    typeof from !== "string" ||
    !from.trim() ||
    typeof at !== "string" ||
    !Number.isFinite(Date.parse(at))
  )
    return;
  if (
    typeof text !== "string" ||
    !text.trim() ||
    text.includes("\0") ||
    [...text].length > MESSAGE_TEXT_MAX_CODE_POINTS
  )
    return;
  return { v, id, from, at, text };
}

export class Inbox {
  private readonly runs = new Map<string, "queued" | "current">();
  private injected?: string;
  private consumed?: string;
  readonly views = new Map<string, boolean>();

  deliver(
    pi: Pick<ExtensionAPI, "sendMessage">,
    ctx: Pick<ExtensionContext, "isIdle" | "signal">,
    envelope: unknown,
  ): Extract<Request, { op: "consume" }> | undefined {
    if (!isRecord(envelope) || typeof envelope.id !== "string" || !UUID.test(envelope.id))
      throw new Failure("protocol");
    const messageId = envelope.id;
    if (this.injected === messageId) return { op: "consume", messageId };
    const message = decodeAgentMessage(envelope);
    if (!message) return { op: "consume", messageId, discarded: true };
    const idle = ctx.isIdle();
    if (!idle && (!ctx.signal || ctx.signal.aborted)) return;
    const { from, at, text } = message;
    this.runs.set(messageId, idle ? "queued" : "current");
    try {
      pi.sendMessage(
        {
          customType: "agent-message",
          content: `Message from pi session ${from} at ${at}:\n${text}`,
          display: true,
          details: { from, at, messageId },
        },
        { deliverAs: "steer", triggerTurn: true },
      );
    } catch (error) {
      this.runs.delete(messageId);
      throw error;
    }
    this.injected = messageId;
    return { op: "consume", messageId };
  }

  get pendingReceipt(): string | undefined {
    return this.consumed === this.injected ? undefined : this.injected;
  }

  confirm(messageId: string): void {
    if (messageId === this.injected) this.consumed = messageId;
  }

  include(message: { customType: string; details?: unknown }): void {
    if (message.customType !== "agent-message" || !isRecord(message.details)) return;
    const { messageId } = message.details;
    if (typeof messageId === "string" && this.runs.has(messageId))
      this.runs.set(messageId, "current");
  }

  settle(): void {
    for (const [id, status] of this.runs) {
      if (status === "current") this.runs.delete(id);
    }
  }

  get settledMessageId(): string | undefined {
    if (this.runs.size || this.injected !== this.consumed) return;
    return this.consumed;
  }
}
