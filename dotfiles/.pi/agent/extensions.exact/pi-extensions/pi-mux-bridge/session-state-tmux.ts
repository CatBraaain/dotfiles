export type SessionState = "running" | "compacting" | "waiting-approval" | "waiting-user";

export const SESSION_STATE_EVENT = "pi-mux-bridge:session-state";

export interface SessionStateStatus {
  sessionId: string;
  state: SessionState;
  managed: boolean;
}
