export const STARTUP_MODEL_EVENT = "agents:startup-model";

export interface StartupModelUpdate {
  sessionId: string;
  model?: { provider: string; id: string };
}
