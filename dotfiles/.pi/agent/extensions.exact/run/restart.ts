import type { EventBus, ExtensionContext } from "@earendil-works/pi-coding-agent";

export const RUN_RESTART_EVENT = "run:restart";
const RUN_BLOCKED_INPUT_EVENT = "run:blocked-input";
export const RUN_RESTART_MARKER = "run:restart-marker";

export interface RunRestartRequest {
  context: ExtensionContext;
  isCommitted(context: ExtensionContext): boolean;
  accepted: boolean;
}

export function requestRunRestart(
  events: EventBus,
  context: ExtensionContext,
  isCommitted: RunRestartRequest["isCommitted"],
): boolean {
  const request: RunRestartRequest = { context, isCommitted, accepted: false };
  events.emit(RUN_RESTART_EVENT, request);
  return request.accepted;
}

export interface RunBlockedInputQuery {
  blocked: boolean;
}

export function onBlockedRunInput(events: EventBus, isBlocked: () => boolean): void {
  events.on(RUN_BLOCKED_INPUT_EVENT, (request) => {
    if (isBlocked()) (request as RunBlockedInputQuery).blocked = true;
  });
}

export function isRunInputBlocked(events: EventBus): boolean {
  const query: RunBlockedInputQuery = { blocked: false };
  events.emit(RUN_BLOCKED_INPUT_EVENT, query);
  return query.blocked;
}

export interface RunRestartMarker {
  token: string;
  latestPrompt: boolean;
}

export function getRunRestartMarker(message: object): RunRestartMarker | undefined {
  if (
    "role" in message &&
    message.role === "custom" &&
    "customType" in message &&
    message.customType === RUN_RESTART_MARKER &&
    "display" in message &&
    message.display === false &&
    "details" in message &&
    typeof message.details === "object" &&
    message.details !== null &&
    "token" in message.details &&
    typeof message.details.token === "string" &&
    "latestPrompt" in message.details &&
    typeof message.details.latestPrompt === "boolean"
  ) {
    return { token: message.details.token, latestPrompt: message.details.latestPrompt };
  }
}
