export const AGENT_STATUS_EVENT = "agents:identity";

export interface AgentStatusUpdate {
  sessionId: string;
  text: string;
}
