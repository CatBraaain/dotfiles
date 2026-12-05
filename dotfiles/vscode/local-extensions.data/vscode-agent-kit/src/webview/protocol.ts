export interface TicketDispatchSettings {
  max: number;
  include: string[];
  exclude: string[];
  statuses: ("open" | "locked")[];
}

export type TicketDispatchChange =
  | { max: number }
  | Pick<TicketDispatchSettings, "include" | "exclude">;

export type TicketDispatchViewState =
  | { state: "loading" | "unknown" }
  | {
      state: "ready";
      running: boolean;
      settings: TicketDispatchSettings;
      projects: { name: string; included: boolean | null }[];
      busy?: boolean;
    };

export type TicketDispatchRequest =
  | { type: "refreshTicketDispatch"; requestId?: string }
  | { type: "toggleTicketDispatch"; running: boolean }
  | { type: "configureTicketDispatch"; change: TicketDispatchChange };

export type WebviewRequest =
  | TicketDispatchRequest
  | { type: "ready"; requestId?: string }
  | { type: "refresh" }
  | { type: "reloadAllSessions" }
  | { type: "newSession"; cwd: string; requestId?: string }
  | { type: "addWorkspace"; path: string }
  | { type: "openWorkspaceTerminal" | "unregisterWorkspace"; cwd: string }
  | { type: "openSession" | "reloadSession" | "copySessionId"; sessionId: string }
  | { type: "deactivateSession"; sessionId: string; requestId?: string }
  | { type: "activateSession"; sessionId: string; requestId?: string };

/** Live execution phase of a session, mirrored from the session state store. */
export type SessionPhase =
  | "running"
  | "compacting"
  | "waiting-approval"
  | "waiting-user"
  | "waiting-send";

export interface WebviewSession {
  sessionId: string;
  displayName: string;
  updatedAtMs: number | null;
  isInactive: boolean;
  isLive?: boolean;
  /** Live execution phase; undefined when the phase is unknown. */
  state?: SessionPhase;
  hasUnread?: boolean;
  /** True while a state publication is known to be incomplete for the session. */
  publishDelayed?: boolean;
  reloadPending?: boolean;
  reloading?: boolean;
  reloadedAt?: number;
}

export interface WebviewSessionGroup {
  cwd: string;
  label: string;
  sessions: WebviewSession[];
}

export interface WebviewState {
  groups: WebviewSessionGroup[];
  /** Session the shared display terminal currently shows; undefined when it shows none. */
  displayedSessionId?: string;
}

export type ExtensionMessage =
  | {
      type: "loading";
      displayedSessionId?: string | null;
      manual: boolean;
      state?: WebviewState;
      requestId?: string;
    }
  | { type: "sessions"; state: WebviewState; requestId?: string }
  | { type: "workspaceAdded" }
  | { type: "ticketDispatch"; state: TicketDispatchViewState; requestId?: string }
  | { type: "newSessionFinished"; requestId: string }
  | { type: "deactivateFinished"; requestId: string }
  | { type: "activateFinished"; requestId: string }
  | { type: "sessionsError"; state?: WebviewState; requestId?: string }
  | { type: "error"; message: string };

export function parseWebviewRequest(value: unknown): WebviewRequest | undefined {
  if (!isRecord(value) || typeof value.type !== "string") return undefined;
  switch (value.type) {
    case "refresh":
      return { type: value.type };
    case "reloadAllSessions":
      return { type: value.type };
    case "refreshTicketDispatch":
      if (value.requestId !== undefined && !isSessionId(value.requestId)) return undefined;
      return {
        type: value.type,
        ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
      };
    case "toggleTicketDispatch":
      return typeof value.running === "boolean"
        ? { type: value.type, running: value.running }
        : undefined;
    case "configureTicketDispatch": {
      const change = value.change;
      if (!isRecord(change)) return undefined;
      if ("max" in change) {
        if (
          typeof change.max !== "number" ||
          !Number.isInteger(change.max) ||
          change.max < 1 ||
          change.max > 20 ||
          "include" in change ||
          "exclude" in change
        )
          return undefined;
        return { type: value.type, change: { max: change.max } };
      }
      if (!isProjectList(change.include) || !isProjectList(change.exclude)) return undefined;
      return {
        type: value.type,
        change: { include: [...new Set(change.include)], exclude: [...new Set(change.exclude)] },
      };
    }
  }
  if (value.type === "ready") {
    if (value.requestId !== undefined && !isNonEmptyPath(value.requestId)) return undefined;
    return {
      type: "ready",
      ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
    };
  }
  if (value.type === "newSession" && isNonEmptyPath(value.cwd)) {
    if (value.requestId !== undefined && !isNonEmptyPath(value.requestId)) return undefined;
    return {
      type: "newSession",
      cwd: value.cwd,
      ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
    };
  }
  if (value.type === "addWorkspace" && isNonEmptyPath(value.path)) {
    return { type: "addWorkspace", path: value.path };
  }
  if (
    (value.type === "openWorkspaceTerminal" || value.type === "unregisterWorkspace") &&
    isNonEmptyPath(value.cwd)
  ) {
    return { type: value.type, cwd: value.cwd };
  }
  if (!isSessionId(value.sessionId)) return undefined;
  if (
    value.type === "openSession" ||
    value.type === "reloadSession" ||
    value.type === "copySessionId"
  ) {
    return { type: value.type, sessionId: value.sessionId };
  }
  if (value.type === "deactivateSession" || value.type === "activateSession") {
    if (value.requestId !== undefined && !isNonEmptyPath(value.requestId)) return undefined;
    return {
      type: value.type,
      sessionId: value.sessionId,
      ...(value.requestId === undefined ? {} : { requestId: value.requestId }),
    };
  }
  return undefined;
}

// Pi session id shape per pi's assertValidSessionId (UUID by default, custom ids allowed)
const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** Path arguments must arrive trimmed and non-empty; the webview trims input values. */
function isNonEmptyPath(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

export function isProjectName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value !== "." &&
    value !== ".." &&
    !/[\\/\0]/.test(value)
  );
}

export function isProjectList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isProjectName);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
