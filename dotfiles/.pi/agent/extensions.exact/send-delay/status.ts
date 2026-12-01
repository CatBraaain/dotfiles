export const SEND_DELAY_STATUS_EVENT = "send-delay:status";

export type SendDelayOutcome = "send" | "discard";

export type SendDelayStatus =
  | { sessionId: string; deadlineMs: number }
  | { sessionId: string; deadlineMs: null; outcome: SendDelayOutcome };
