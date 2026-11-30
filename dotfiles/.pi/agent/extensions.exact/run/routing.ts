import type { AssistantMessage } from "@earendil-works/pi-ai";

export const QUOTA_ROUTED_EVENT = "retry:quota-routed";

export interface QuotaRoute {
  failedMessage: AssistantMessage;
  modelKey: string;
  isCurrent(): boolean;
}

export function modelKey(model: { provider: string; id: string } | undefined): string | undefined {
  return model && `${model.provider}/${model.id}`;
}
