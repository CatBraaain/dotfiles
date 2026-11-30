export const SEND_DELAY_STATUS_EVENT = "send-delay:status";

export type SendDelayStatus = {
  sessionId: string;
  deadlineMs: number | null;
};
