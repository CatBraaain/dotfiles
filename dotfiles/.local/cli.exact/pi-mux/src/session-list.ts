import { existsSync } from "node:fs";
import { prepareDirectory, type Config } from "./configuration";
import { type HistorySummaryCache, type LastRun, parseLastRun } from "./history-summary";
import { withLock } from "./locks";
import { findMux } from "./mux-client";
import type { MuxSession, Phase } from "./mux-protocol";
import { readSnapshot, registerWorkspaces } from "./restore-state";

export const WAITING_SEND_STATE = "waiting-send";
type ReloadStatus = { reloadStatus?: "waiting-reload" | "reloading" };

export type ListedSession = ReloadStatus & {
  id: string;
  file: string;
  state: Phase | typeof WAITING_SEND_STATE | null;
  title: string | null;
  publishPending: MuxSession["publishPending"];
  lastRun?: LastRun;
  groupId?: string;
  reloadedAt?: number;
  temporary?: true;
};

export type EmptySession = ReloadStatus & {
  id: string;
  file: string;
  state?: typeof WAITING_SEND_STATE;
  temporary?: true;
};

export type ListedWorkspace = { cwd: string; sessions: ListedSession[]; empty: EmptySession[] };

type WorkspaceRegistration = "read" | "register";

export async function listWorkspaces(
  config: Config,
  summaries: HistorySummaryCache,
  reload: "include-reload" | "omit-reload" = "omit-reload",
  registration: WorkspaceRegistration = "register",
): Promise<ListedWorkspace[]> {
  using client = await findMux(config.socket);
  const sessions = (await client?.call({ op: "inventory" }))?.sessions ?? [];
  const registered = readSnapshot(config)?.cwds ?? [];
  const needsRegistration = sessions.some(
    (s) => !s.stopping && s.metadata && !registered.includes(s.cwd),
  );
  if (client && registration === "register" && needsRegistration) {
    prepareDirectory(config.stateDirectory);
    return await withLock(config, async () => {
      const current = await client.call({ op: "inventory" });
      const cwds = current.sessions.filter((s) => !s.stopping && s.metadata).map((s) => s.cwd);
      registerWorkspaces(config, cwds);
      return collect(current.sessions, readSnapshot(config)?.cwds ?? []);
    });
  }
  return collect(sessions, registered);

  function collect(sessions: MuxSession[], cwds: string[]) {
    const workspaces = new Map<string, ListedWorkspace>();
    function workspace(cwd: string): ListedWorkspace {
      let entry = workspaces.get(cwd);
      if (!entry) {
        entry = { cwd, sessions: [], empty: [] };
        workspaces.set(cwd, entry);
      }
      return entry;
    }
    for (const cwd of cwds) workspace(cwd);
    const now = Date.now();
    for (const session of sessions) {
      const { id, metadata } = session;
      const status = reload === "include-reload" ? session.reloadStatus : undefined;
      const previous = status === "reloading" ? session.previous : undefined;
      if (!previous && (!metadata || session.stopping)) continue;
      if (previous && !workspaces.has(previous.cwd)) continue;
      const { cwd, file } = previous ?? metadata!;
      const group = workspace(cwd);
      const common = {
        id,
        file,
        ...((previous ?? session).temporary ? { temporary: true as const } : {}),
        ...(status ? { reloadStatus: status } : {}),
      };
      const delayed = !previous && (session.sendDelayDeadlineMs ?? 0) > now;
      if (!existsSync(file)) {
        group.empty.push({ ...common, ...(delayed ? { state: WAITING_SEND_STATE } : {}) });
        continue;
      }
      const lastRun = previous ? undefined : parseLastRun(session.lastRun);
      const reloadedAt = reload === "include-reload" && !previous ? session.reloadedAt : undefined;
      const title = previous ? null : session.title;
      group.sessions.push({
        ...common,
        state: previous ? null : delayed ? WAITING_SEND_STATE : session.state,
        title: title ?? summaries.resolve(file).title,
        publishPending: previous ? null : session.publishPending,
        ...(lastRun ? { lastRun } : {}),
        ...(reloadedAt ? { reloadedAt } : {}),
      });
    }
    return [...workspaces.values()];
  }
}
