/**
 * Webview client built on React. sessionListView stays a pure function that
 * builds the view as an element-descriptor tree; the SessionsApp component
 * materializes that tree into React elements and wires it to the page's fixed
 * markup and a message bridge.
 */

import {
  Component,
  createElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type ReactNode,
} from "react";
import { createRoot } from "react-dom/client";
import { isEpochMs } from "../guards";
import { initDocumentScrollbar } from "./document-scrollbar";
import type {
  ExtensionMessage,
  SessionPhase,
  TicketDispatchViewState,
  WebviewSession,
} from "./protocol";
import { TicketDispatchControl } from "./ticket-dispatch-control";

/** Per-workspace display mode: active sessions only, or all sessions. */
export type ViewMode = "active" | "all";

type SessionLoadStatus = "loading" | "loaded" | "error";

/** Display-only session data (the extension sends WebviewState-shaped values). */
export type ClientSession = WebviewSession;

export interface ClientSessionGroup {
  cwd: string;
  label: string;
  sessions: ClientSession[];
}

/** State sent by the extension host: every session of every workspace
 * group, plus the session its shared display terminal currently shows. */
export interface ClientState {
  groups: ClientSessionGroup[];
  /** Session the shared display terminal shows; undefined when it shows none. */
  displayedSessionId?: string;
}

/** Element descriptor: tag plus optional attributes and children (text allowed). */
export interface ElementDescriptor {
  tag: string;
  key?: string;
  attrs?: Record<string, string>;
  children?: (ElementDescriptor | string)[];
  liveTimestampMs?: number | null;
}

/** Dynamic region of the view: per-workspace groups filtered by their mode. */
export interface SessionListView {
  sessions: ElementDescriptor[];
}

/** Guidance shown in the list area while no group is displayable. */
const EMPTY_LIST_MESSAGES = {
  loading: "Loading sessions…",
  error: "Failed to load sessions. Retrying…",
  loaded: "No sessions yet",
} as const;

/** Message bridge to the extension host (or a preview stub). */
export interface ClientBridge {
  postMessage(request: unknown): void;
  onMessage(callback: (message: unknown) => void): void;
}

export function visibleSessions(
  state: ClientState,
  modes: ReadonlyMap<string, ViewMode> = new Map(),
  collapsedCwds: ReadonlySet<string> = new Set(),
): ClientSession[] {
  return state.groups.flatMap((group) =>
    visibleGroupSessions(group, modes.get(group.cwd) ?? "active", collapsedCwds),
  );
}

function visibleGroupSessions(
  group: ClientSessionGroup,
  mode: ViewMode,
  collapsedCwds: ReadonlySet<string>,
): ClientSession[] {
  if (collapsedCwds.has(group.cwd)) return [];
  return mode === "active"
    ? group.sessions.filter((session) => !session.isInactive)
    : group.sessions;
}

export function sessionListView(
  state: ClientState,
  modes: ReadonlyMap<string, ViewMode> = new Map(),
  displayedSessionId: string | undefined = undefined,
  collapsedCwds: ReadonlySet<string> = new Set(),
  loadStatus: SessionLoadStatus = "loaded",
  pendingNewSessionCwds: ReadonlySet<string> = new Set(),
  pendingDeactivationIds: ReadonlySet<string> = new Set(),
  pendingActivationIds: ReadonlySet<string> = new Set(),
): SessionListView {
  const groups = state.groups.map((group) =>
    groupDescriptor(
      group,
      modes.get(group.cwd) ?? "active",
      displayedSessionId,
      collapsedCwds,
      pendingNewSessionCwds.has(group.cwd),
      pendingDeactivationIds,
      pendingActivationIds,
    ),
  );
  if (groups.length > 0) return { sessions: groups };
  return {
    sessions: [
      { tag: "p", attrs: { class: "empty" }, children: [EMPTY_LIST_MESSAGES[loadStatus]] },
    ],
  };
}

function teamRows<T>(
  sessions: ClientSession[],
  renderTeam: (groupId: string, members: T[]) => T,
  renderSession: (session: ClientSession) => T,
): T[] {
  const rows: T[] = [];
  for (let index = 0; index < sessions.length;) {
    const session = sessions[index++];
    if (session.groupId === undefined) {
      rows.push(renderSession(session));
      continue;
    }
    const members = [renderSession(session)];
    while (sessions[index]?.groupId === session.groupId)
      members.push(renderSession(sessions[index++]));
    rows.push(renderTeam(session.groupId, members));
  }
  return rows;
}

function groupDescriptor(
  group: ClientSessionGroup,
  mode: ViewMode,
  displayedSessionId: string | undefined,
  collapsedCwds: ReadonlySet<string>,
  isStartingSession: boolean,
  pendingDeactivationIds: ReadonlySet<string> = new Set(),
  pendingActivationIds: ReadonlySet<string> = new Set(),
): ElementDescriptor {
  const isExpanded = !collapsedCwds.has(group.cwd);
  const sessions = visibleGroupSessions(group, mode, collapsedCwds);
  return {
    tag: "section",
    key: group.cwd,
    attrs: { class: "group", "data-group-cwd": group.cwd },
    children: [
      {
        tag: "div",
        attrs: { class: "group-header", title: group.cwd, "data-workspace-menu": group.cwd },
        children: [
          {
            tag: "button",
            attrs: {
              class: "group-toggle",
              type: "button",
              "data-toggle-group": group.cwd,
              "aria-expanded": String(isExpanded),
            },
            children: [
              {
                tag: "span",
                attrs: { class: "group-chevron" },
                children: [chevronIcon(isExpanded ? "down" : "right")],
              },
              {
                tag: "span",
                attrs: { class: "group-title" },
                children: [group.label],
              },
            ],
          },
          modeToggleDescriptor(group.cwd, mode),
          {
            tag: "button",
            attrs: {
              class: "group-new-session",
              type: "button",
              "data-new-session": group.cwd,
              title: "New session",
              "aria-label": `New session in ${group.label}`,
              "aria-busy": String(isStartingSession),
            },
            children: [isStartingSession ? spinnerIcon() : plusIcon()],
          },
        ],
      },
      ...teamRows(
        sessions,
        (groupId, children): ElementDescriptor => ({
          tag: "div",
          key: `team:${groupId}`,
          attrs: { class: "session-team", role: "group", "aria-label": `Team ${groupId}` },
          children,
        }),
        (session) =>
          sessionDescriptor(
            session,
            displayedSessionId,
            pendingDeactivationIds.has(session.sessionId),
            pendingActivationIds.has(session.sessionId),
          ),
      ),
    ],
  };
}

function modeToggleDescriptor(cwd: string, mode: ViewMode): ElementDescriptor {
  const label = mode === "active" ? "Show all sessions" : "Show active sessions";
  return {
    tag: "button",
    attrs: {
      class: "group-mode-toggle",
      type: "button",
      "data-mode-toggle": cwd,
      "data-mode": mode,
      title: label,
      "aria-label": label,
    },
    children: [visibilityIcon(mode)],
  };
}

function visibilityIcon(mode: ViewMode): ElementDescriptor {
  const paths: Record<ViewMode, string> = {
    active:
      "M10.1196 10.8267L14.1464 14.8536C14.3417 15.0488 14.6583 15.0488 14.8536 14.8536C15.0488 14.6583 15.0488 14.3417 14.8536 14.1464L1.85355 1.14645C1.65829 0.951184 1.34171 0.951184 1.14645 1.14645C0.951184 1.34171 0.951184 1.65829 1.14645 1.85355L4.37624 5.08334C3.90117 5.4183 3.5126 5.80026 3.19877 6.18295C2.75443 6.72477 2.46154 7.26493 2.27931 7.66977C2.18795 7.87274 2.12369 8.04329 2.08166 8.1653C2.06063 8.22636 2.03453 8.31047 2.03453 8.31047L2.01687 8.37186C2.01687 8.37186 1.94098 8.86907 2.37202 8.9833C2.63879 9.05404 2.91251 8.8948 2.98346 8.62815L2.98444 8.62471L2.99179 8.5997C2.9989 8.57616 3.01051 8.53927 3.02715 8.49095C3.06047 8.39421 3.11375 8.25227 3.19119 8.08023C3.34655 7.73507 3.59627 7.27523 3.97201 6.81706C4.26363 6.46146 4.63213 6.10494 5.09595 5.80306L6.67356 7.38067C5.9688 7.82277 5.50024 8.60667 5.50024 9.5C5.50024 10.8807 6.61953 12 8.00024 12C8.89358 12 9.67747 11.5314 10.1196 10.8267ZM9.3807 10.0878C9.15205 10.6241 8.62005 11 8.00024 11C7.17182 11 6.50024 10.3284 6.50024 9.5C6.50024 8.88019 6.87616 8.34819 7.41244 8.11955L9.3807 10.0878ZM6.31962 4.19853L7.174 5.05291C7.43366 5.01852 7.70875 5 8.00017 5C10.0445 5 11.2857 5.9115 12.0283 6.81706C12.4041 7.27523 12.6538 7.73507 12.8091 8.08023C12.8866 8.25227 12.9399 8.39421 12.9732 8.49095C12.9898 8.53927 13.0014 8.57616 13.0085 8.5997L13.0159 8.62471L13.0169 8.62815L13.0172 8.62937C13.0885 8.89555 13.3618 9.05397 13.6283 8.9833C13.8952 8.91253 14.0542 8.63878 13.9835 8.37186L13.9832 8.37069L13.9827 8.36916L13.9816 8.365L13.9781 8.35236C13.9752 8.34204 13.9711 8.328 13.9658 8.31047C13.9552 8.27541 13.9397 8.22636 13.9187 8.1653C13.8766 8.04329 13.8124 7.87274 13.721 7.66977C13.5388 7.26493 13.2459 6.72477 12.8016 6.18295C11.904 5.0885 10.3952 4 8.00017 4C7.38264 4 6.82403 4.07236 6.31962 4.19853Z",
    all: "M2.98444 8.62471L2.98346 8.62815C2.91251 8.8948 2.63879 9.05404 2.37202 8.9833C1.94098 8.86907 2.01687 8.37186 2.01687 8.37186L2.03453 8.31047C2.03453 8.31047 2.06063 8.22636 2.08166 8.1653C2.12369 8.04329 2.18795 7.87274 2.27931 7.66977C2.46154 7.26493 2.75443 6.72477 3.19877 6.18295C4.09629 5.08851 5.60509 4 8.00017 4C10.3952 4 11.904 5.08851 12.8016 6.18295C13.2459 6.72477 13.5388 7.26493 13.721 7.66977C13.8124 7.87274 13.8766 8.04329 13.9187 8.1653C13.9397 8.22636 13.9552 8.27541 13.9658 8.31047C13.9711 8.328 13.9752 8.34204 13.9781 8.35236L13.9816 8.365L13.9827 8.36916L13.9832 8.37069L13.9835 8.37186C14.0542 8.63878 13.8952 8.91253 13.6283 8.9833C13.3618 9.05397 13.0885 8.89556 13.0172 8.62937L13.0169 8.62815L13.0159 8.62471L13.0085 8.5997C13.0014 8.57616 12.9898 8.53927 12.9732 8.49095C12.9399 8.39422 12.8866 8.25227 12.8091 8.08023C12.6538 7.73508 12.4041 7.27523 12.0283 6.81706C11.2857 5.9115 10.0445 5 8.00017 5C5.95584 5 4.71464 5.9115 3.97201 6.81706C3.59627 7.27523 3.34655 7.73508 3.19119 8.08023C3.11375 8.25227 3.06047 8.39422 3.02715 8.49095C3.01051 8.53927 2.9989 8.57616 2.99179 8.5997L2.98444 8.62471ZM8.00024 7C6.61953 7 5.50024 8.11929 5.50024 9.5C5.50024 10.8807 6.61953 12 8.00024 12C9.38096 12 10.5002 10.8807 10.5002 9.5C10.5002 8.11929 9.38096 7 8.00024 7ZM6.50024 9.5C6.50024 8.67157 7.17182 8 8.00024 8C8.82867 8 9.50024 8.67157 9.50024 9.5C9.50024 10.3284 8.82867 11 8.00024 11C7.17182 11 6.50024 10.3284 6.50024 9.5Z",
  };
  return {
    tag: "svg",
    attrs: {
      width: "16",
      height: "16",
      viewBox: "0 0 16 16",
      fill: "currentColor",
      "data-mode-icon": mode,
      "aria-hidden": "true",
      focusable: "false",
    },
    children: [{ tag: "path", attrs: { d: paths[mode] } }],
  };
}

type SessionPhaseDisplay = Pick<ClientSession, "isInactive" | "state" | "hasUnread">;

function sessionDescriptor(
  session: ClientSession,
  displayedSessionId: string | undefined,
  isDeactivating = false,
  isActivating = false,
  isReloaded = false,
  previousPhase?: SessionPhaseDisplay,
  timestamp = sessionTimestampDescriptor(session.updatedAtMs, "static"),
): ElementDescriptor {
  const rowClass = [
    "session-row",
    session.sessionId === displayedSessionId ? "selected" : "",
    session.isInactive ? "inactive" : "",
  ]
    .filter((className) => className !== "")
    .join(" ");
  const showsPhase = !session.isInactive && !session.reloading;
  const showsUnread = showsPhase && session.hasUnread === true;
  const retainedPhase = previousPhase?.state === "waiting-send" ? undefined : previousPhase;
  const phaseDisplay = session.reloading ? retainedPhase : session;
  const reloadMarkKind = session.reloading
    ? "reloading"
    : session.reloadPending
      ? "pending"
      : isReloaded
        ? "completed"
        : undefined;
  const title = [
    session.displayName,
    session.sessionId,
    phaseLabel(showsPhase ? session.state : undefined),
    session.publishDelayed ? PUBLISH_DELAYED_HINT : undefined,
    reloadMarkKind === undefined ? undefined : RELOAD_HINTS[reloadMarkKind],
    showsUnread && (session.state === "waiting-user" || session.state === "waiting-send")
      ? "Unread"
      : undefined,
  ]
    .filter((line) => line !== undefined)
    .join("\n");
  return {
    tag: "div",
    key: session.sessionId,
    attrs: { class: rowClass, "data-row-session": session.sessionId },
    children: [
      {
        tag: "button",
        attrs: {
          class: "session-button",
          type: "button",
          "data-session": session.sessionId,
          title,
        },
        children: [
          {
            tag: "span",
            attrs: {
              class: "session-status",
              "data-inactive": String(session.isInactive),
              "data-unread": String(showsUnread),
              ...(phaseDisplay?.state === undefined ? {} : { "data-state": phaseDisplay.state }),
              ...(session.publishDelayed ? { "data-delayed": "true" } : {}),
              ...(reloadMarkKind === "reloading" ? { "data-reloading": "true" } : {}),
              ...(reloadMarkKind === "completed" ? { "data-reloaded": "true" } : {}),
              "aria-hidden": "true",
            },
            children: [
              ...sessionStatusIcons(phaseDisplay),
              ...(session.publishDelayed ? [publishDelayDot()] : []),
              ...(reloadMarkKind === undefined ? [] : [reloadMark(reloadMarkKind)]),
            ],
          },
          { tag: "span", attrs: { class: "session-name" }, children: [session.displayName] },
        ],
      },
      timestamp,
      session.isInactive
        ? activateDescriptor(session.sessionId, isActivating)
        : deactivateDescriptor(session.sessionId, isDeactivating),
    ],
  };
}

function sessionStatusIcons(session: SessionPhaseDisplay | undefined): ElementDescriptor[] {
  if (session === undefined || session.isInactive) return [];
  if (session.state === "running" || session.state === "waiting-send") {
    return [spinnerIcon()];
  }
  if (session.state === "compacting") return [compactingIcon()];
  if (session.state === "waiting-approval") {
    return [
      strokeIcon([
        { tag: "path", attrs: { d: "M9 4v16" } },
        { tag: "path", attrs: { d: "M15 4v16" } },
      ]),
    ];
  }
  if (session.state === "waiting-user" && session.hasUnread) {
    return [unreadBellIcon()];
  }
  return [];
}

function unreadBellIcon(): ElementDescriptor {
  return strokeIcon([
    { tag: "path", attrs: { d: "M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" } },
    { tag: "path", attrs: { d: "M10 21a2 2 0 0 0 4 0" } },
  ]);
}

/** Human-readable phase line for the session row tooltip. */
function phaseLabel(state: SessionPhase | undefined): string | undefined {
  if (state === "running") return "Running";
  if (state === "compacting") return "Compacting";
  if (state === "waiting-approval") return "Waiting for approval";
  if (state === "waiting-send") return "Waiting to send";
  if (state === "waiting-user") return "Waiting for user";
  return undefined;
}

/** Tooltip line for a session whose state publication is incomplete. */
const PUBLISH_DELAYED_HINT = "State update delayed";

const RELOAD_HINTS = {
  pending: "Reload pending",
  reloading: "Reloading",
  completed: "Reloaded",
} as const;
const RELOAD_ARC_PATHS = ["M20 10a8 8 0 1 0-1.5 7", "M20 4v6h-6"];

/** Warning dot in the status slot marking a session whose state publication is incomplete. */
function publishDelayDot(): ElementDescriptor {
  return { tag: "span", attrs: { class: "session-delay-dot" } };
}

function reloadMark(kind: keyof typeof RELOAD_HINTS): ElementDescriptor {
  const paths = kind === "completed" ? ["m5 12 4 4L19 6"] : RELOAD_ARC_PATHS;
  return {
    tag: "span",
    attrs: { class: "session-reload-mark" },
    children: [
      kind === "reloading"
        ? spinnerIcon()
        : strokeIcon(paths.map((d) => ({ tag: "path", attrs: { d } }))),
    ],
  };
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MINUTE_DISPLAY_LIMIT_MS = 2 * HOUR_MS;
const DAY_MS = 24 * HOUR_MS;
const SESSION_TIMESTAMP_CLASS = "session-timestamp";

function sessionTimestampDescriptor(
  updatedAtMs: number | null,
  mode: "static" | "live",
): ElementDescriptor {
  return {
    tag: "span",
    attrs: { class: SESSION_TIMESTAMP_CLASS },
    ...(mode === "live"
      ? { liveTimestampMs: updatedAtMs }
      : { children: [formatSessionTimestamp(updatedAtMs)] }),
  };
}

export function formatSessionTimestamp(updatedAtMs: number | null, now = new Date()): string {
  if (updatedAtMs === null) return "";
  const ageMs = now.getTime() - updatedAtMs;
  if (ageMs < MINUTE_DISPLAY_LIMIT_MS) return `${Math.floor(ageMs / MINUTE_MS)}m`;
  if (ageMs < DAY_MS) return `${Math.floor(ageMs / HOUR_MS)}h`;
  const updatedAt = new Date(updatedAtMs);
  return [updatedAt.getMonth() + 1, updatedAt.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("/");
}

function SessionTimestamp({ updatedAtMs }: Pick<ClientSession, "updatedAtMs">): ReactElement {
  const getSnapshot = useCallback(() => formatSessionTimestamp(updatedAtMs), [updatedAtMs]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (updatedAtMs === null) return () => {};
      const timestampMs = updatedAtMs;
      let timer: ReturnType<typeof setTimeout> | undefined;
      function schedule(): void {
        const ageMs = Date.now() - timestampMs;
        if (ageMs >= DAY_MS) return;
        const unitMs = ageMs < MINUTE_DISPLAY_LIMIT_MS ? MINUTE_MS : HOUR_MS;
        const nextAgeMs = (Math.floor(Math.max(0, ageMs) / unitMs) + 1) * unitMs;
        timer = setTimeout(
          () => {
            schedule();
            onChange();
          },
          Math.min(DAY_MS, nextAgeMs - ageMs),
        );
      }
      schedule();
      return () => clearTimeout(timer);
    },
    [updatedAtMs],
  );
  const timestamp = useSyncExternalStore(subscribe, getSnapshot);
  return <span className={SESSION_TIMESTAMP_CLASS}>{timestamp}</span>;
}

/** Overlay button at the row's right edge that deactivates the session. */
function deactivateDescriptor(sessionId: string, isPending = false): ElementDescriptor {
  return {
    tag: "button",
    attrs: {
      class: "deactivate",
      type: "button",
      "data-deactivate": sessionId,
      title: "Deactivate",
      "aria-label": "Deactivate",
      "aria-busy": String(isPending),
    },
    children: [isPending ? spinnerIcon() : deactivateIcon()],
  };
}

/** Overlay button at the row's right edge that restores the inactive session to the default list. */
function activateDescriptor(sessionId: string, isPending = false): ElementDescriptor {
  return {
    tag: "button",
    attrs: {
      class: "activate",
      type: "button",
      "data-activate": sessionId,
      title: "Activate",
      "aria-label": "Activate",
      "aria-busy": String(isPending),
      "aria-disabled": String(isPending),
    },
    children: [isPending ? spinnerIcon() : activateIcon()],
  };
}

function chevronIcon(direction: "down" | "right"): ElementDescriptor {
  const path = direction === "down" ? "m6 9 6 6 6-6" : "m9 18 6-6-6-6";
  return strokeIcon([{ tag: "path", attrs: { d: path } }]);
}

function spinnerIcon(): ElementDescriptor {
  return strokeIcon([{ tag: "path", attrs: { d: "M21 12a9 9 0 1 1-6.219-8.56" } }]);
}

function compactingIcon(): ElementDescriptor {
  return strokeIcon(
    [0, 90, 180, 270].map((angle) => ({
      tag: "g",
      attrs: { transform: `rotate(${angle} 12 12)` },
      children: [{ tag: "path", attrs: { d: "m2 2 5 5 M7 3v4H3" } }],
    })),
  );
}

function plusIcon(): ElementDescriptor {
  return strokeIcon([
    { tag: "path", attrs: { d: "M5 12h14" } },
    { tag: "path", attrs: { d: "M12 5v14" } },
  ]);
}

function deactivateIcon(): ElementDescriptor {
  return strokeIcon([
    { tag: "rect", attrs: { width: "20", height: "5", x: "2", y: "3", rx: "1" } },
    { tag: "path", attrs: { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" } },
    { tag: "path", attrs: { d: "M10 12h4" } },
  ]);
}

function activateIcon(): ElementDescriptor {
  return strokeIcon([
    { tag: "rect", attrs: { width: "20", height: "5", x: "2", y: "3", rx: "1" } },
    { tag: "path", attrs: { d: "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" } },
    { tag: "path", attrs: { d: "M12 16v-6" } },
    { tag: "path", attrs: { d: "m9 13 3-3 3 3" } },
  ]);
}

function strokeIcon(children: ElementDescriptor[]): ElementDescriptor {
  return {
    tag: "svg",
    attrs: {
      width: "12",
      height: "12",
      viewBox: "0 0 24 24",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: "2",
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
      focusable: "false",
    },
    children,
  };
}

/** Click actions the descriptor tree offers; wired by the SessionsApp. */
interface DescriptorActions {
  onGroupToggle(cwd: string): void;
  onModeToggle(cwd: string): void;
  onNewSessionClick(cwd: string): void;
  onWorkspaceMenuOpen(menu: WorkspaceMenuState): void;
  onSessionMenuOpen(menu: SessionMenuRequest): void;
  onSessionClick(sessionId: string): void;
  onDeactivateClick(sessionId: string): void;
  onActivateClick(sessionId: string): void;
}

/** Map descriptor attribute names to React prop names (class -> className). */
function descriptorProps(descriptor: ElementDescriptor): Record<string, unknown> {
  const props: Record<string, unknown> = { key: descriptor.key };
  for (const [name, value] of Object.entries(descriptor.attrs ?? {})) {
    if (name === "class") {
      props.className = value;
    } else {
      props[name] = value;
    }
  }
  return props;
}

/** Attach the delegated-click behavior of initClient's predecessor to the
 * descriptor's buttons, mirroring the fixed request protocol. */
function descriptorOnClick(
  descriptor: ElementDescriptor,
  actions: DescriptorActions,
): (() => void) | undefined {
  if (descriptor.tag !== "button") return undefined;
  const attrs = descriptor.attrs ?? {};
  const modeCwd = attrs["data-mode-toggle"];
  if (modeCwd !== undefined) return () => actions.onModeToggle(modeCwd);
  const groupCwd = attrs["data-toggle-group"];
  if (groupCwd !== undefined) return () => actions.onGroupToggle(groupCwd);
  const newSessionCwd = attrs["data-new-session"];
  if (newSessionCwd !== undefined) return () => actions.onNewSessionClick(newSessionCwd);
  const sessionId = attrs["data-deactivate"] ?? attrs["data-activate"] ?? attrs["data-session"];
  if (sessionId === undefined) return undefined;
  if (attrs["data-deactivate"] !== undefined) return () => actions.onDeactivateClick(sessionId);
  if (attrs["data-activate"] !== undefined) return () => actions.onActivateClick(sessionId);
  return () => actions.onSessionClick(sessionId);
}

const StaticDescriptor = memo(
  function StaticDescriptor({
    descriptor,
    actions,
  }: {
    descriptor: ElementDescriptor;
    actions: DescriptorActions;
  }): ReactElement {
    return descriptorToElement(descriptor, actions);
  },
  (previous, next) => JSON.stringify(previous.descriptor) === JSON.stringify(next.descriptor),
);

/** Materialize a descriptor as a React element (SVG tags included). */
function descriptorToElement(
  descriptor: ElementDescriptor,
  actions: DescriptorActions,
): ReactElement {
  if (descriptor.attrs?.class === "session-status") {
    return <SessionStatus key={descriptor.key} descriptor={descriptor} actions={actions} />;
  }
  if (descriptor.liveTimestampMs !== undefined) {
    return <SessionTimestamp updatedAtMs={descriptor.liveTimestampMs} />;
  }
  const props: Record<string, unknown> = descriptorProps(descriptor);
  const onClick = descriptorOnClick(descriptor, actions);
  if (onClick !== undefined) props.onClick = onClick;
  const menuCwd = descriptor.attrs?.["data-workspace-menu"];
  if (menuCwd !== undefined) {
    props.onContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
      event.preventDefault();
      if (event.button !== 2) return;
      actions.onWorkspaceMenuOpen({
        kind: "workspace",
        cwd: menuCwd,
        x: event.clientX,
        y: event.clientY,
      });
    };
  }
  const rowSessionId = descriptor.attrs?.["data-row-session"];
  if (rowSessionId !== undefined) {
    props.onContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
      if (event.button !== 2) return;
      event.preventDefault();
      const anchor = event.currentTarget.querySelector<HTMLElement>(".session-button");
      if (anchor !== null)
        actions.onSessionMenuOpen({
          kind: "session",
          sessionId: rowSessionId,
          anchor,
          x: event.clientX,
          y: event.clientY,
        });
    };
  }
  const sessionId = descriptor.attrs?.["data-session"];
  if (sessionId !== undefined) {
    props["aria-haspopup"] = "menu";
    props.onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
      if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
      event.preventDefault();
      const anchor = event.currentTarget;
      const rect = anchor.getBoundingClientRect();
      actions.onSessionMenuOpen({
        kind: "session",
        sessionId,
        anchor,
        x: rect.left,
        y: rect.bottom,
      });
    };
  }
  return createElement(
    descriptor.tag,
    props,
    ...(descriptor.children ?? []).map((child) =>
      typeof child === "string" ? child : descriptorToElement(child, actions),
    ),
  );
}

function SessionStatus({
  descriptor,
  actions,
}: {
  descriptor: ElementDescriptor;
  actions: DescriptorActions;
}): ReactElement {
  const isReloading = descriptor.attrs?.["data-reloading"] === "true";
  const hasUnreadPhase =
    descriptor.attrs?.["data-state"] === "waiting-user" &&
    descriptor.attrs?.["data-inactive"] === "false";
  const isUnread = !isReloading && hasUnreadPhase && descriptor.attrs?.["data-unread"] === "true";
  const [visibility, setVisibility] = useState({ unread: isUnread, fading: false });
  if (visibility.unread !== isUnread || (visibility.fading && !hasUnreadPhase)) {
    setVisibility({
      unread: isUnread,
      fading:
        !isReloading &&
        visibility.unread &&
        !isUnread &&
        hasUnreadPhase &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches,
    });
  }
  useEffect(() => {
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    function onMotionChange(): void {
      if (motion.matches) setVisibility((previous) => ({ ...previous, fading: false }));
    }
    motion.addEventListener("change", onMotionChange);
    return () => motion.removeEventListener("change", onMotionChange);
  }, []);

  const statusChildren = descriptor.children ?? [];
  const children = visibility.fading ? [unreadBellIcon(), ...statusChildren] : statusChildren;
  return createElement(
    "span",
    {
      ...descriptorProps(descriptor),
      "data-fading": String(visibility.fading),
      onAnimationEnd: () => setVisibility((previous) => ({ ...previous, fading: false })),
    },
    ...children.map((child) =>
      typeof child === "string" ? child : descriptorToElement(child, actions),
    ),
  );
}

interface MenuPosition {
  x: number;
  y: number;
}

interface WorkspaceMenuState extends MenuPosition {
  kind: "workspace";
  cwd: string;
}

interface SessionMenuRequest extends MenuPosition {
  kind: "session";
  sessionId: string;
  anchor: HTMLElement;
}

interface SessionMenuState extends SessionMenuRequest {
  reloadOfferedAtOpen: boolean;
}

type ContextMenuState = WorkspaceMenuState | SessionMenuState;

interface ContextMenuItem {
  label: string;
  run: () => void;
  isDisabled?: boolean;
}

function ContextMenu({
  menu,
  items,
  onClose,
}: {
  menu: ContextMenuState;
  items: ContextMenuItem[];
  onClose: () => void;
}): ReactElement {
  const menuRef = useRef<HTMLDivElement>(null);
  const isSessionMenu = menu.kind === "session";
  useLayoutEffect(() => {
    const element = menuRef.current;
    if (element === null) return;
    const rect = element.getBoundingClientRect();
    const viewportPadding = 4;
    element.style.left = `${Math.max(viewportPadding, Math.min(menu.x, window.innerWidth - rect.width - viewportPadding))}px`;
    element.style.top = `${Math.max(viewportPadding, Math.min(menu.y, window.innerHeight - rect.height - viewportPadding))}px`;
    if (menu.kind === "session" && !element.contains(document.activeElement))
      element.querySelector("button")?.focus({ preventScroll: true });
  }, [menu, items.length]);

  useEffect(() => {
    function onPointerDown(event: PointerEvent): void {
      if (!(event.target instanceof Node)) return;
      if (!menuRef.current?.contains(event.target)) onClose();
    }
    function onScroll(event: Event): void {
      if (!(event.target instanceof Node) || !menuRef.current?.contains(event.target)) onClose();
    }
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return (
    <div
      ref={menuRef}
      className={isSessionMenu ? "workspace-menu session-context-menu" : "workspace-menu"}
      role="menu"
      aria-label={isSessionMenu ? "Session actions" : "Workspace actions"}
      style={{ left: menu.x, top: menu.y }}
      onBlur={(event) => {
        if (isSessionMenu && !event.currentTarget.contains(event.relatedTarget)) onClose();
      }}
      onKeyDown={(event) => {
        if (menu.kind !== "session") return;
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
          menu.anchor.focus({ preventScroll: true });
          return;
        }
        const buttons = Array.from(event.currentTarget.querySelectorAll("button"));
        const focused = buttons.findIndex((button) => button === document.activeElement);
        let next: number;
        switch (event.key) {
          case "ArrowDown":
            next = (focused + 1) % buttons.length;
            break;
          case "ArrowUp":
            next = (focused + buttons.length - 1) % buttons.length;
            break;
          case "Home":
            next = 0;
            break;
          case "End":
            next = buttons.length - 1;
            break;
          default:
            return;
        }
        event.preventDefault();
        buttons[next]?.focus();
      }}
    >
      {items.map(({ label, run, isDisabled }) => (
        <button
          key={label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={isDisabled}
          onClick={(event) => {
            if (isDisabled || (!isSessionMenu && event.detail === 0)) return;
            onClose();
            if (menu.kind === "session") menu.anchor.focus({ preventScroll: true });
            run();
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
interface ClientSnapshot {
  state: ClientState;
  ticketDispatch?: TicketDispatchViewState;
  loadStatus: SessionLoadStatus;
  manualRefresh: boolean;
  errorMessage: string;
  connectionError: boolean;
  pendingNewSessions: ReadonlyMap<string, string>;
  /** Deactivate requests in flight, keyed by request id (value: session id). */
  pendingDeactivations: ReadonlyMap<string, string>;
  /** Activate requests in flight, keyed by request id (value: session id). */
  pendingActivations: ReadonlyMap<string, string>;
  /** Whether the latest sessions update came from an in-flight activation or deactivation,
   * so the row movement slides instead of snapping. */
  animated: boolean;
}

/** Latest-value store fed by the bridge; registered synchronously by
 * initClient so no message is lost before React commits. */
function createClientStore(): {
  subscribe(listener: () => void): () => void;
  getSnapshot(): ClientSnapshot;
  beginTicketDispatchRefresh(): string;
  setTicketDispatch(ticketDispatch: TicketDispatchViewState, requestId?: string): void;
  setLoading(manualRefresh: boolean, displayedSessionId?: string | null, state?: ClientState): void;
  setSessions(state: ClientState, animate?: boolean): void;
  setConnectionError(connectionError: boolean): void;
  setError(message: string): void;
  setSessionsError(state?: ClientState): void;
  startNewSession(cwd: string): string;
  finishNewSession(requestId: string): void;
  startDeactivation(sessionId: string): string;
  finishDeactivation(requestId: string): void;
  startActivation(sessionId: string): string | undefined;
  finishActivation(requestId: string): void;
} {
  let snapshot: ClientSnapshot = {
    state: { groups: [] },
    loadStatus: "loading",
    manualRefresh: false,
    errorMessage: "",
    connectionError: false,
    pendingNewSessions: new Map(),
    pendingDeactivations: new Map(),
    pendingActivations: new Map(),
    animated: false,
  };
  let pendingTicketDispatchRefresh: string | undefined;
  const listeners = new Set<() => void>();
  const publish = (next: ClientSnapshot): void => {
    snapshot = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    beginTicketDispatchRefresh: () => {
      const requestId = crypto.randomUUID();
      pendingTicketDispatchRefresh = requestId;
      publish({ ...snapshot, ticketDispatch: { state: "loading" } });
      return requestId;
    },
    setTicketDispatch: (ticketDispatch, requestId) => {
      if (pendingTicketDispatchRefresh !== undefined && requestId !== pendingTicketDispatchRefresh)
        return;
      if (ticketDispatch.state !== "loading") pendingTicketDispatchRefresh = undefined;
      publish({ ...snapshot, ticketDispatch });
    },
    setLoading: (manualRefresh, displayedSessionId, state = snapshot.state) =>
      publish({
        ...snapshot,
        state:
          displayedSessionId === undefined
            ? state
            : { ...state, displayedSessionId: displayedSessionId ?? undefined },
        animated: false,
        loadStatus: "loading",
        manualRefresh,
      }),
    setSessions: (state, animate = false) =>
      publish({
        ...snapshot,
        state,
        animated: animate,
        loadStatus: "loaded",
        manualRefresh: false,
      }),
    setConnectionError: (connectionError) => publish({ ...snapshot, connectionError }),
    setError: (message) => publish({ ...snapshot, errorMessage: message }),
    setSessionsError: (state = snapshot.state) =>
      publish({ ...snapshot, state, loadStatus: "error", manualRefresh: false }),
    startNewSession: (cwd) => {
      const requestId = crypto.randomUUID();
      const pendingNewSessions = new Map(snapshot.pendingNewSessions);
      pendingNewSessions.set(requestId, cwd);
      publish({ ...snapshot, pendingNewSessions });
      return requestId;
    },
    finishNewSession: (requestId) => {
      if (!snapshot.pendingNewSessions.has(requestId)) return;
      const pendingNewSessions = new Map(snapshot.pendingNewSessions);
      pendingNewSessions.delete(requestId);
      publish({ ...snapshot, pendingNewSessions });
    },
    startDeactivation: (sessionId) => {
      const requestId = crypto.randomUUID();
      const pendingDeactivations = new Map(snapshot.pendingDeactivations);
      pendingDeactivations.set(requestId, sessionId);
      publish({ ...snapshot, pendingDeactivations });
      return requestId;
    },
    finishDeactivation: (requestId) => {
      if (!snapshot.pendingDeactivations.has(requestId)) return;
      const pendingDeactivations = new Map(snapshot.pendingDeactivations);
      pendingDeactivations.delete(requestId);
      publish({ ...snapshot, pendingDeactivations });
    },
    startActivation: (sessionId) => {
      for (const pendingSessionId of snapshot.pendingActivations.values()) {
        if (pendingSessionId === sessionId) return undefined;
      }
      const requestId = crypto.randomUUID();
      const pendingActivations = new Map(snapshot.pendingActivations);
      pendingActivations.set(requestId, sessionId);
      publish({ ...snapshot, pendingActivations });
      return requestId;
    },
    finishActivation: (requestId) => {
      if (!snapshot.pendingActivations.has(requestId)) return;
      const pendingActivations = new Map(snapshot.pendingActivations);
      pendingActivations.delete(requestId);
      publish({ ...snapshot, pendingActivations });
    },
  };
}

const RELOAD_CHECK_DISPLAY_MS = 3_000;

function useReloadCheck(session: ClientSession, seenReloads: Set<string>): boolean {
  const { sessionId, reloadedAt, reloadPending, reloading } = session;
  const reloadKey = isEpochMs(reloadedAt) ? `${sessionId}:${reloadedAt}` : undefined;
  const hasReloadInProgress = reloadPending === true || reloading === true;

  function observeReload() {
    return {
      reloadKey,
      hasReloadInProgress,
      showCheck: reloadKey !== undefined && !hasReloadInProgress && !seenReloads.has(reloadKey),
    };
  }

  const [reload, setReload] = useState(observeReload);
  if (reload.reloadKey !== reloadKey || reload.hasReloadInProgress !== hasReloadInProgress) {
    setReload(observeReload());
  }

  useLayoutEffect(() => {
    if (reloadKey !== undefined) seenReloads.add(reloadKey);
    if (!reload.showCheck) return;
    const timer = setTimeout(
      () =>
        setReload((current) => (current === reload ? { ...current, showCheck: false } : current)),
      RELOAD_CHECK_DISPLAY_MS,
    );
    return () => clearTimeout(timer);
  }, [reload, reloadKey, seenReloads]);

  return reload.showCheck;
}

type SessionRowProps = ClientSession & {
  isDisplayed: boolean;
  isDeactivating: boolean;
  isActivating: boolean;
  seenReloads: Set<string>;
  actions: DescriptorActions;
};

const SessionRow = memo(function SessionRow(props: SessionRowProps): ReactElement {
  const isReloaded = useReloadCheck(props, props.seenReloads);
  const { isInactive, state, hasUnread, reloading } = props;
  const [previousPhase, setPreviousPhase] = useState<SessionPhaseDisplay | undefined>(() =>
    reloading ? undefined : { isInactive, state, hasUnread },
  );
  if (
    !reloading &&
    (previousPhase?.isInactive !== isInactive ||
      previousPhase.state !== state ||
      previousPhase.hasUnread !== hasUnread)
  ) {
    setPreviousPhase({ isInactive, state, hasUnread });
  }
  return <SessionRowContent {...props} isReloaded={isReloaded} previousPhase={previousPhase} />;
});

function SessionRowContent(
  props: SessionRowProps & { isReloaded: boolean; previousPhase?: SessionPhaseDisplay },
): ReactElement {
  return descriptorToElement(
    sessionDescriptor(
      props,
      props.isDisplayed ? props.sessionId : undefined,
      props.isDeactivating,
      props.isActivating,
      props.isReloaded,
      props.previousPhase,
      sessionTimestampDescriptor(props.updatedAtMs, "live"),
    ),
    props.actions,
  );
}

interface SessionsAppProps {
  bridge: ClientBridge;
  store: ReturnType<typeof createClientStore>;
  sessionsElement: HTMLElement;
  statusElement: HTMLElement;
  connectionStatusElement: HTMLElement;
}

const LIST_SLIDE_DURATION_MS = 700;
const LIST_SLIDE_EASING = "cubic-bezier(0.45, 0, 0.25, 1)";
const SLIDE_TARGETS = ".group-header, .session-row";

function hasSameListLayout(
  before: readonly ClientSessionGroup[],
  after: readonly ClientSessionGroup[],
): boolean {
  return (
    before === after ||
    (before.length === after.length &&
      before.every((group, index) => {
        const nextGroup = after[index];
        return (
          group.cwd === nextGroup.cwd &&
          group.sessions.length === nextGroup.sessions.length &&
          group.sessions.every(
            (session, rowIndex) =>
              session.sessionId === nextGroup.sessions[rowIndex].sessionId &&
              session.groupId === nextGroup.sessions[rowIndex].groupId,
          )
        );
      }))
  );
}

interface SessionListMotionProps {
  container: HTMLElement;
  stateGroups: readonly ClientSessionGroup[];
  visibleGroups: readonly ClientSessionGroup[];
  animateSessionTransition: boolean;
  children: ReactNode;
}

interface SlidePosition {
  layoutTop: number;
  visualTop: number;
}

type ListSlideSnapshot = Map<string, SlidePosition> | "snap" | null;

function slideTargetKey(element: HTMLElement): string {
  const sessionId = element.getAttribute("data-row-session");
  return sessionId === null
    ? `group:${element.getAttribute("data-workspace-menu")}`
    : `row:${sessionId}`;
}

class SessionListMotion extends Component<SessionListMotionProps, object, ListSlideSnapshot> {
  private readonly slides = new Map<HTMLElement, Animation>();

  override getSnapshotBeforeUpdate(previous: SessionListMotionProps): ListSlideSnapshot {
    const { container, stateGroups, visibleGroups, animateSessionTransition } = this.props;
    if (hasSameListLayout(previous.visibleGroups, visibleGroups)) return null;
    if (
      previous.stateGroups === stateGroups ||
      previous.visibleGroups.length === 0 ||
      typeof Element.prototype.animate !== "function" ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      return "snap";
    }

    if (!animateSessionTransition) {
      const previousIds = new Set(
        previous.visibleGroups.flatMap((group) =>
          group.sessions.map((session) => session.sessionId),
        ),
      );
      const hasAddedRow = visibleGroups.some((group) =>
        group.sessions.some((session) => !previousIds.has(session.sessionId)),
      );
      if (!hasAddedRow) return "snap";
    }

    const targets = container.querySelectorAll<HTMLElement>(SLIDE_TARGETS);
    const scrollY = window.scrollY;
    return new Map(
      Array.from(targets, (element) => [
        slideTargetKey(element),
        {
          layoutTop: element.offsetTop,
          visualTop: element.getBoundingClientRect().top + scrollY,
        },
      ]),
    );
  }

  override componentDidUpdate(
    _previousProps: SessionListMotionProps,
    _previousState: object,
    before: ListSlideSnapshot,
  ): void {
    if (before === null) return;
    if (before === "snap") {
      this.cancelSlides();
      return;
    }

    const moved: { element: HTMLElement; beforeTop: number }[] = [];
    this.props.container.querySelectorAll<HTMLElement>(SLIDE_TARGETS).forEach((element) => {
      const position = before.get(slideTargetKey(element));
      if (position === undefined || element.offsetTop === position.layoutTop) return;
      moved.push({ element, beforeTop: position.visualTop });
    });
    for (const element of this.slides.keys()) {
      if (!element.isConnected) this.cancelSlide(element);
    }
    for (const { element } of moved) this.cancelSlide(element);

    const scrollY = window.scrollY;
    const offsets = moved.map(({ element, beforeTop }) => ({
      element,
      deltaY: beforeTop - (element.getBoundingClientRect().top + scrollY),
    }));

    for (const { element, deltaY } of offsets) {
      if (deltaY === 0) continue;
      const slide = element.animate(
        [{ transform: `translateY(${deltaY}px)` }, { transform: "translateY(0)" }],
        { duration: LIST_SLIDE_DURATION_MS, easing: LIST_SLIDE_EASING, fill: "backwards" },
      );
      this.slides.set(element, slide);
      slide.onfinish = () => {
        this.slides.delete(element);
      };
    }
  }

  override componentWillUnmount(): void {
    this.cancelSlides();
  }

  override render(): ReactNode {
    return this.props.children;
  }

  private cancelSlides(): void {
    for (const element of this.slides.keys()) this.cancelSlide(element);
  }

  private cancelSlide(element: HTMLElement): void {
    const slide = this.slides.get(element);
    if (slide === undefined) return;
    slide.onfinish = null;
    slide.cancel();
    this.slides.delete(element);
  }
}

function SessionsApp({
  bridge,
  store,
  sessionsElement,
  statusElement,
  connectionStatusElement,
}: SessionsAppProps): ReactElement {
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const seenReloads = useRef(new Set<string>()).current;
  const [modes, setModes] = useState<ReadonlyMap<string, ViewMode>>(() => new Map());
  const [collapsedCwds, setCollapsedCwds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);
  const visibleGroups = useMemo(
    () =>
      snapshot.state.groups.map((group) => ({
        ...group,
        sessions: visibleGroupSessions(group, modes.get(group.cwd) ?? "active", collapsedCwds),
      })),
    [snapshot.state.groups, modes, collapsedCwds],
  );

  const menuSession =
    contextMenu?.kind === "session"
      ? visibleGroups
          .flatMap((group) => group.sessions)
          .find((session) => session.sessionId === contextMenu.sessionId)
      : undefined;
  const isMenuTargetVisible =
    contextMenu?.kind === "workspace"
      ? visibleGroups.some((group) => group.cwd === contextMenu.cwd)
      : menuSession !== undefined;
  useEffect(() => {
    if (contextMenu !== null && !isMenuTargetVisible) setContextMenu(null);
  }, [contextMenu, isMenuTargetVisible]);
  useEffect(() => {
    const loadingText =
      snapshot.loadStatus === "loading" &&
      snapshot.manualRefresh &&
      snapshot.state.groups.length > 0
        ? "Refreshing sessions…"
        : "";
    connectionStatusElement.textContent = snapshot.connectionError
      ? "Connection lost. Retrying…"
      : "";
    statusElement.textContent = [loadingText, snapshot.errorMessage]
      .filter((text) => text !== "")
      .join("\n");
    statusElement.className = snapshot.errorMessage !== "" ? "error" : "";
  }, [snapshot, statusElement, connectionStatusElement]);

  const actions = useMemo<DescriptorActions>(
    () => ({
      onModeToggle: (cwd) =>
        setModes((previous) => {
          const next = new Map(previous);
          next.set(cwd, previous.get(cwd) === "all" ? "active" : "all");
          return next;
        }),
      onGroupToggle: (cwd) =>
        setCollapsedCwds((previous) => {
          const next = new Set(previous);
          if (next.has(cwd)) next.delete(cwd);
          else next.add(cwd);
          return next;
        }),
      onNewSessionClick: (cwd) => {
        const requestId = store.startNewSession(cwd);
        bridge.postMessage({ type: "newSession", cwd, requestId });
      },
      onWorkspaceMenuOpen: setContextMenu,
      onSessionMenuOpen: (menu) =>
        setContextMenu({
          ...menu,
          reloadOfferedAtOpen:
            store
              .getSnapshot()
              .state.groups.flatMap((group) => group.sessions)
              .find((session) => session.sessionId === menu.sessionId)?.reloading !== true,
        }),
      onSessionClick: (sessionId) => bridge.postMessage({ type: "openSession", sessionId }),
      onDeactivateClick: (sessionId) => {
        const requestId = store.startDeactivation(sessionId);
        bridge.postMessage({ type: "deactivateSession", sessionId, requestId });
      },
      onActivateClick: (sessionId) => {
        const requestId = store.startActivation(sessionId);
        if (requestId === undefined) return;
        bridge.postMessage({ type: "activateSession", sessionId, requestId });
      },
    }),
    [bridge, store],
  );

  const pendingActivationIds = new Set(snapshot.pendingActivations.values());
  const menuItems: ContextMenuItem[] = [];
  if (contextMenu?.kind === "workspace") {
    const { cwd } = contextMenu;
    menuItems.push(
      {
        label: "Unregister workspace",
        run: () => bridge.postMessage({ type: "unregisterWorkspace", cwd }),
      },
      {
        label: "Open Terminal",
        run: () => bridge.postMessage({ type: "openWorkspaceTerminal", cwd }),
      },
    );
  } else if (menuSession !== undefined) {
    const { sessionId, isInactive, isLive, reloading } = menuSession;
    const reloadOfferedAtOpen = contextMenu?.kind === "session" && contextMenu.reloadOfferedAtOpen;
    if (isLive && reloadOfferedAtOpen) {
      menuItems.push({
        label: "Reload Pi Session",
        isDisabled: reloading === true,
        run: () => bridge.postMessage({ type: "reloadSession", sessionId }),
      });
    }
    menuItems.push(
      {
        label: isInactive ? "Activate" : "Deactivate",
        isDisabled: isInactive && pendingActivationIds.has(sessionId),
        run: () =>
          isInactive ? actions.onActivateClick(sessionId) : actions.onDeactivateClick(sessionId),
      },
      {
        label: "Copy Session ID",
        run: () => bridge.postMessage({ type: "copySessionId", sessionId }),
      },
    );
  }

  const pendingNewSessionCwds = new Set(snapshot.pendingNewSessions.values());
  const pendingDeactivationIds = new Set(snapshot.pendingDeactivations.values());
  return (
    <SessionListMotion
      container={sessionsElement}
      stateGroups={snapshot.state.groups}
      visibleGroups={visibleGroups}
      animateSessionTransition={snapshot.animated}
    >
      <div className="list-actions">
        {snapshot.ticketDispatch && (
          <TicketDispatchControl
            state={snapshot.ticketDispatch}
            onRequest={(request) => {
              bridge.postMessage(
                request.type === "refreshTicketDispatch"
                  ? { ...request, requestId: store.beginTicketDispatchRefresh() }
                  : request,
              );
            }}
          />
        )}
        <button
          className="reload-all"
          type="button"
          title="Reload All Pi Sessions"
          aria-label="Reload All Pi Sessions"
          onClick={() => bridge.postMessage({ type: "reloadAllSessions" })}
        >
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            focusable="false"
          >
            {RELOAD_ARC_PATHS.map((d) => (
              <path key={d} d={d} />
            ))}
          </svg>
        </button>
      </div>
      {visibleGroups.length === 0 && (
        <p className="empty">{EMPTY_LIST_MESSAGES[snapshot.loadStatus]}</p>
      )}
      {visibleGroups.map((group) => {
        const mode = modes.get(group.cwd) ?? "active";
        const header = groupDescriptor(
          { ...group, sessions: [] },
          mode,
          snapshot.state.displayedSessionId,
          collapsedCwds,
          pendingNewSessionCwds.has(group.cwd),
        );
        return createElement(
          header.tag,
          { ...descriptorProps(header), key: group.cwd },
          ...(header.children ?? []).map((child, index) =>
            typeof child === "string" ? (
              child
            ) : (
              <StaticDescriptor key={index} descriptor={child} actions={actions} />
            ),
          ),
          ...teamRows<ReactElement>(
            group.sessions,
            (groupId, members) => (
              <div
                className="session-team"
                role="group"
                aria-label={`Team ${groupId}`}
                key={`team:${groupId}`}
              >
                {members}
              </div>
            ),
            (session) => (
              <SessionRow
                key={session.sessionId}
                {...session}
                isDisplayed={session.sessionId === snapshot.state.displayedSessionId}
                isDeactivating={pendingDeactivationIds.has(session.sessionId)}
                isActivating={pendingActivationIds.has(session.sessionId)}
                seenReloads={seenReloads}
                actions={actions}
              />
            ),
          ),
        );
      })}
      {contextMenu !== null && isMenuTargetVisible && (
        <ContextMenu menu={contextMenu} items={menuItems} onClose={closeContextMenu} />
      )}
    </SessionListMotion>
  );
}

/**
 * Mount the React root onto the page's fixed markup. The bridge subscription
 * is registered synchronously, so messages sent right after initClient (the
 * stories catalog resets its demo state this way) are never lost. Returns a
 * dispose function that unmounts the root and removes its listeners;
 * the webview never disposes, the stories catalog disposes on story change.
 */
export function initClient(bridge: ClientBridge): () => void {
  const sessionsElement = document.querySelector("#sessions");
  const statusElement = document.querySelector("#status");
  const connectionStatusElement = document.querySelector("#connection-status");
  const formElement = document.querySelector("#workspace-form");
  const pathInput = document.querySelector("#workspace-path");
  const newWorkspaceButton = document.querySelector('[data-action="toggleWorkspaceForm"]');
  if (
    !(sessionsElement instanceof HTMLElement) ||
    !(statusElement instanceof HTMLElement) ||
    !(connectionStatusElement instanceof HTMLElement) ||
    !(formElement instanceof HTMLElement) ||
    !(pathInput instanceof HTMLInputElement) ||
    !(newWorkspaceButton instanceof HTMLElement)
  ) {
    throw new Error("Sessions webview markup is incomplete.");
  }
  const store = createClientStore();
  const OPERATION_ERROR_DISPLAY_MS = 2_000;
  let operationErrorTimer: ReturnType<typeof setTimeout> | undefined;
  const CONNECTION_IDLE_MS = 5_000;
  const CONNECTION_TIMEOUT_MS = 10_000;
  let connectionTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingConnectionId: string | undefined;
  let disposed = false;

  function stopConnectionCheck(): void {
    clearTimeout(connectionTimer);
    connectionTimer = undefined;
    pendingConnectionId = undefined;
  }

  function checkConnection(): void {
    stopConnectionCheck();
    if (disposed || document.hidden) return;
    const requestId = crypto.randomUUID();
    pendingConnectionId = requestId;
    connectionTimer = setTimeout(() => {
      store.setConnectionError(true);
      connectionTimer = setTimeout(checkConnection, CONNECTION_IDLE_MS);
    }, CONNECTION_TIMEOUT_MS);
    bridge.postMessage({ type: "ready", requestId });
  }

  function acceptConnection(): void {
    stopConnectionCheck();
    store.setConnectionError(false);
    if (!disposed && !document.hidden)
      connectionTimer = setTimeout(checkConnection, CONNECTION_IDLE_MS);
  }

  function onVisibilityChange(): void {
    stopConnectionCheck();
    store.setConnectionError(false);
    if (!document.hidden) checkConnection();
  }

  document.addEventListener("visibilitychange", onVisibilityChange);
  let pendingAddWorkspace = false;
  const closeWorkspaceForm = (): void => {
    formElement.hidden = true;
    pathInput.value = "";
    newWorkspaceButton.hidden = false;
    newWorkspaceButton.setAttribute("aria-expanded", "false");
    pendingAddWorkspace = false;
  };
  bridge.onMessage((message) => {
    if (disposed || !isRecord(message)) return;
    if (message.type === "ticketDispatch") {
      const { state, requestId } = message as Extract<ExtensionMessage, { type: "ticketDispatch" }>;
      store.setTicketDispatch(state, requestId);
      return;
    }
    const isListMessage =
      message.type === "loading" ||
      message.type === "sessionsError" ||
      (message.type === "sessions" && isClientState(message.state));
    const isReplay = isListMessage && message.requestId !== undefined;
    if (
      isReplay &&
      (pendingConnectionId === undefined || message.requestId !== pendingConnectionId)
    )
      return;
    if (isListMessage) acceptConnection();
    if (message.type === "loading") {
      const displayedSessionId = message.displayedSessionId;
      store.setLoading(
        message.manual === true,
        typeof displayedSessionId === "string" || displayedSessionId === null
          ? displayedSessionId
          : undefined,
        isClientState(message.state) ? message.state : undefined,
      );
    }
    if (message.type === "sessions" && isClientState(message.state)) {
      const { pendingDeactivations, pendingActivations } = store.getSnapshot();
      // Animate while an activation or deactivation is in flight; added rows are
      // detected on the applied list in the view (SPEC "一覧更新のアニメーション").
      store.setSessions(
        message.state,
        pendingDeactivations.size > 0 || pendingActivations.size > 0,
      );
    }
    if (message.type === "newSessionFinished" && typeof message.requestId === "string") {
      store.finishNewSession(message.requestId);
    }
    if (message.type === "deactivateFinished" && typeof message.requestId === "string") {
      store.finishDeactivation(message.requestId);
    }
    if (message.type === "activateFinished" && typeof message.requestId === "string") {
      store.finishActivation(message.requestId);
    }
    if (message.type === "workspaceAdded" && pendingAddWorkspace) {
      closeWorkspaceForm();
    }
    if (message.type === "error" && typeof message.message === "string") {
      clearTimeout(operationErrorTimer);
      store.setError(message.message);
      operationErrorTimer = setTimeout(() => {
        operationErrorTimer = undefined;
        store.setError("");
      }, OPERATION_ERROR_DISPLAY_MS);
    }
    if (message.type === "sessionsError") {
      store.setSessionsError(isClientState(message.state) ? message.state : undefined);
    }
  });

  const onDocumentClick = (event: Event): void => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    const action = target.closest("[data-action]");
    if (!(action instanceof HTMLButtonElement)) return;
    const actionType = action.dataset.action ?? "";
    if (actionType === "toggleWorkspaceForm") {
      formElement.hidden = false;
      pathInput.value = "";
      newWorkspaceButton.hidden = true;
      newWorkspaceButton.setAttribute("aria-expanded", "true");
      pathInput.focus({ preventScroll: true });
      return;
    }
    bridge.postMessage({ type: actionType });
  };
  document.addEventListener("click", onDocumentClick);
  // Enter in the path input adds the workspace; an empty or IME-composing
  // input is ignored. Escape closes the form without sending anything.
  const onPathInputKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== "Enter" || event.isComposing) return;
    const path = pathInput.value.trim();
    if (path === "") return;
    pendingAddWorkspace = true;
    bridge.postMessage({ type: "addWorkspace", path });
  };
  pathInput.addEventListener("keydown", onPathInputKeyDown);
  pathInput.addEventListener("blur", closeWorkspaceForm);
  window.addEventListener("blur", closeWorkspaceForm);
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && !formElement.hidden) closeWorkspaceForm();
  };
  document.addEventListener("keydown", onKeyDown);

  const root = createRoot(sessionsElement);
  root.render(
    <SessionsApp
      bridge={bridge}
      store={store}
      sessionsElement={sessionsElement}
      statusElement={statusElement}
      connectionStatusElement={connectionStatusElement}
    />,
  );

  const disposeScrollbar = initDocumentScrollbar();
  checkConnection();

  return () => {
    disposed = true;
    clearTimeout(operationErrorTimer);
    stopConnectionCheck();
    document.removeEventListener("visibilitychange", onVisibilityChange);
    disposeScrollbar();
    document.removeEventListener("click", onDocumentClick);
    document.removeEventListener("keydown", onKeyDown);
    pathInput.removeEventListener("keydown", onPathInputKeyDown);
    pathInput.removeEventListener("blur", closeWorkspaceForm);
    window.removeEventListener("blur", closeWorkspaceForm);
    root.unmount();
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isClientState(value: unknown): value is ClientState {
  return isRecord(value) && Array.isArray(value.groups);
}

declare const acquireVsCodeApi: undefined | (() => { postMessage(message: unknown): void });

// Auto-init inside a real webview view; the preview passes its own bridge.
if (typeof acquireVsCodeApi === "function") {
  const api = acquireVsCodeApi();
  initClient({
    postMessage: (request) => api.postMessage(request),
    onMessage: (callback) => {
      window.addEventListener("message", (event) => callback(event.data));
    },
  });
}
