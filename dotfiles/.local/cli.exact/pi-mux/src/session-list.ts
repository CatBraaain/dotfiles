import { existsSync } from "node:fs";
import { prepareDirectory, type TmuxConfig } from "./configuration";
import { type HistorySummaryCache, type LastRun, parseLastRun } from "./history-summary";
import { withLock } from "./locks";
import { livePanes, readTemporarySession, temporarySessionQuery } from "./pane-inventory";
import {
  isSessionState,
  parsePublishPending,
  parseSessionOption,
  type PublishPending,
  type SessionState,
  WAITING_SEND_STATE,
} from "./pane-state";
import { platform } from "./platform";
import {
  readReloadWaiting,
  readReloadWaitingRevision,
  type ReplacingTarget,
  waitingKey,
} from "./reload-waiting";
import { readSnapshot, registerWorkspaces } from "./restore-state";
import { isRecord, type Pane } from "./session-model";
import { serverIsAbsent, tmux, tmuxQueries } from "./mux";

const STATE_OPTION = "@pi_session_state";
const PUBLISH_PENDING_OPTION = "@pi_session_state_pending";
const PANE_OPTIONS_COMPLETE = "pi-mux-pane-options-complete";
const MAX_ACTIVE_LIST_ATTEMPTS = 3;
export const REPLACING_PANES_FORMAT =
  "#{session_id}\t#{session_name}\t#{pane_id}\t#{pane_pid}\t#{pane_dead}\t#{@pi-mux-launch}";

type ReloadStatus = { reloadStatus?: "waiting-reload" | "reloading" };

type PaneIdentity = { session?: string; name?: string; pane?: string };

export type ListedSession = ReloadStatus & {
  id: string;
  file: string;
  state: SessionState | typeof WAITING_SEND_STATE | null;
  title: string | null;
  publishPending: PublishPending | null;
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
  config: TmuxConfig,
  summaries: HistorySummaryCache,
  reload: "include-reload" | "omit-reload" = "omit-reload",
  registration: WorkspaceRegistration = "register",
): Promise<ListedWorkspace[]> {
  if (reload === "omit-reload")
    return await listWorkspacesOnce(config, summaries, reload, registration);
  for (let attempt = 0; attempt < MAX_ACTIVE_LIST_ATTEMPTS; attempt++) {
    const revision = readReloadWaitingRevision(config);
    const workspaces = await listWorkspacesOnce(config, summaries, reload, registration);
    if (revision === readReloadWaitingRevision(config)) return workspaces;
  }
  throw new Error(
    `Cannot list active sessions: reload waiting records changed during all ${MAX_ACTIVE_LIST_ATTEMPTS} attempts`,
  );
}

async function listWorkspacesOnce(
  config: TmuxConfig,
  summaries: HistorySummaryCache,
  reload: "include-reload" | "omit-reload",
  registration: WorkspaceRegistration,
): Promise<ListedWorkspace[]> {
  const purpose = reload === "include-reload" ? "active-json-list" : "list";
  const panes = await livePanes(config, purpose);
  const current = readSnapshot(config);
  const hasUnregisteredCwd = panes.some(({ cwd }) => !current?.cwds.includes(cwd));
  if (registration === "register" && hasUnregisteredCwd) {
    prepareDirectory(config.stateDirectory);
    return await withLock(config, async () =>
      collectWorkspaceList(config, await livePanes(config, purpose), summaries, reload, "register"),
    );
  }
  return await collectWorkspaceList(
    config,
    panes,
    summaries,
    reload,
    registration === "read" ? "read" : "registered-only",
  );
}

async function collectWorkspaceList(
  config: TmuxConfig,
  panes: Pane[],
  summaries: HistorySummaryCache,
  reload: "include-reload" | "omit-reload",
  registration: WorkspaceRegistration | "registered-only",
): Promise<ListedWorkspace[]> {
  const reloadWaiting = reload === "include-reload" ? await readReloadWaiting(config) : undefined;
  const replacing = await liveReplacingTargets(config, reloadWaiting?.reloading ?? []);
  const published = panes.filter(
    (pane) => !replacing.some((target) => isSamePane(target, pane) && target.id === pane.id),
  );
  const saved = published.filter((pane) => existsSync(pane.file));
  const unsaved = published.filter((pane) => !existsSync(pane.file));
  const savedQueryCount = platform.windows ? 2 : 3;
  const savedQueries = saved.flatMap(({ name, pane, session }) => [
    ...paneOptionQueries(name, pane),
    temporarySessionQuery(session),
  ]);
  const commands = [
    ...savedQueries,
    ...unsaved.map(({ session }) => temporarySessionQuery(session)),
  ];
  const results = await listTmuxQueries(config, commands);
  const nowMs = Date.now();
  function isWaitingToSend(pane: Pane): boolean {
    return pane.sendDelayDeadlineMs !== undefined && pane.sendDelayDeadlineMs > nowMs;
  }
  function statusFor(pane: Pane): ReloadStatus {
    return reloadWaiting?.waiting.has(waitingKey(pane)) ? { reloadStatus: "waiting-reload" } : {};
  }
  const sessions = saved.map((pane, index) => {
    const { id, cwd, file, session, reloadedAt } = pane;
    const queryIndex = index * savedQueryCount;
    const temporaryIndex = queryIndex + savedQueryCount - 1;
    const [metadata, pending] = results.slice(queryIndex, temporaryIndex).map((result) => {
      if (result.exitCode !== 0)
        throw new Error(`tmux show-options failed: ${result.stderr.trim()}`);
      if (platform.windows && !hasPaneOptionsCompletion(result.stdout))
        throw new Error(`tmux show-options failed: incomplete pane option response for ${id}`);
      return result.stdout;
    });
    const stateValue = platform.windows ? namedPaneOption(metadata!, STATE_OPTION) : metadata;
    const pendingValue = platform.windows
      ? namedPaneOption(metadata!, PUBLISH_PENDING_OPTION)
      : pending;
    const temporary = readTemporarySession(
      config,
      session,
      id,
      results[temporaryIndex]!,
      "allow-missing",
    );
    return {
      cwd,
      session: {
        id,
        file,
        ...parseSessionMetadata(stateValue, id, file, summaries),
        ...(isWaitingToSend(pane) ? { state: WAITING_SEND_STATE } : {}),
        publishPending: parsePublishPending(pendingValue, id),
        ...statusFor(pane),
        ...(reloadedAt === undefined ? {} : { reloadedAt }),
        ...(temporary ? { temporary: true as const } : {}),
      } satisfies ListedSession,
    };
  });
  const empty = unsaved.map((pane, index) => {
    const { id, cwd, file, session } = pane;
    const result = results[savedQueries.length + index]!;
    const temporary = readTemporarySession(config, session, id, result, "allow-missing");
    return {
      cwd,
      session: {
        id,
        file,
        ...(isWaitingToSend(pane) ? { state: WAITING_SEND_STATE } : {}),
        ...statusFor(pane),
        ...(temporary ? { temporary: true as const } : {}),
      } satisfies EmptySession,
    };
  });
  const paneCwds = panes.map(({ cwd }) => cwd);
  if (registration === "register") registerWorkspaces(config, paneCwds);
  const registeredCwds = readSnapshot(config)?.cwds ?? [];
  const listedCwds =
    registration === "read" ? new Set([...registeredCwds, ...paneCwds]) : registeredCwds;
  const workspaces = new Map<string, ListedWorkspace>(
    Array.from(listedCwds, (cwd) => [cwd, { cwd, sessions: [], empty: [] }]),
  );
  for (const { cwd, session } of sessions) workspaces.get(cwd)?.sessions.push(session);
  for (const { cwd, session } of empty) workspaces.get(cwd)?.empty.push(session);
  for (const target of replacing) appendReloadingRow(target, workspaces, summaries);
  return [...workspaces.values()];
}

async function liveReplacingTargets(
  config: TmuxConfig,
  targets: readonly ReplacingTarget[],
): Promise<ReplacingTarget[]> {
  if (!targets.length) return [];
  const result = await tmux(config, ["list-panes", "-a", "-F", REPLACING_PANES_FORMAT], true);
  if (isEmptyPaneInventory(config, result)) return [];
  if (result.exitCode !== 0)
    throw new Error(`Cannot inspect replacing panes: ${result.stderr.trim()}`);
  const rows = result.stdout
    .trimEnd()
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));
  return targets.filter((target) => rows.some((row) => isLiveReplacingPane(target, row)));
}

function isEmptyPaneInventory(
  config: TmuxConfig,
  result: Awaited<ReturnType<typeof tmux>>,
): boolean {
  return (
    result.exitCode !== 0 &&
    (serverIsAbsent(config, result.stderr) ||
      /^(no sessions|no current target)$/.test(result.stderr.trim()))
  );
}

function isLiveReplacingPane(target: ReplacingTarget, row: string[]): boolean {
  const [session, name, pane, pid, dead, launch] = row;
  if (dead !== "0" || !isSamePane(target, { session, name, pane })) return false;
  const currentLaunchId = launchRecordIdFor(launch, Number(pid));
  return currentLaunchId === undefined || currentLaunchId === target.id;
}

function launchRecordIdFor(launch: string | undefined, panePid: number): string | undefined {
  if (!launch) return;
  let record: unknown;
  try {
    record = JSON.parse(launch);
  } catch {
    return;
  }
  return isRecord(record) && record.pid === panePid && typeof record.id === "string"
    ? record.id
    : undefined;
}

function isSamePane(left: PaneIdentity, right: PaneIdentity): boolean {
  return (
    left.session === right.session &&
    left.pane === right.pane &&
    (!platform.windows || left.name === right.name)
  );
}

function appendReloadingRow(
  target: ReplacingTarget,
  workspaces: ReadonlyMap<string, ListedWorkspace>,
  summaries: HistorySummaryCache,
): void {
  const workspace = workspaces.get(target.cwd);
  if (!workspace) return;
  const temporary = target.temporary ? { temporary: true as const } : {};
  if (!existsSync(target.file)) {
    workspace.empty.push({
      id: target.id,
      file: target.file,
      ...temporary,
      reloadStatus: "reloading",
    });
    return;
  }
  workspace.sessions.push({
    id: target.id,
    file: target.file,
    state: null,
    title: summaries.resolve(target.file).title,
    publishPending: null,
    ...temporary,
    reloadStatus: "reloading",
  });
}

function paneOptionQueries(name: string, pane: string): string[][] {
  const target = platform.windows ? `=${name}:.${pane}` : pane;
  const flags = platform.windows ? "-pq" : "-pqv";
  const showOption = ["show-options", flags, "-t", target];
  const state = [...showOption, STATE_OPTION];
  const pending = [...showOption, PUBLISH_PENDING_OPTION];
  return platform.windows
    ? [
        [
          ...state,
          ";",
          ...pending,
          ";",
          "display-message",
          "-p",
          "-t",
          target,
          PANE_OPTIONS_COMPLETE,
        ],
      ]
    : [state, pending];
}

function hasPaneOptionsCompletion(stdout: string): boolean {
  const completionLine = `${PANE_OPTIONS_COMPLETE}\n`;
  return stdout === completionLine || stdout.endsWith(`\n${completionLine}`);
}

function namedPaneOption(stdout: string, option: string): string | undefined {
  const prefix = `${option} `;
  return stdout
    .split("\n")
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length);
}

async function listTmuxQueries(config: TmuxConfig, commands: string[][]) {
  const batch = platform.windows
    ? undefined
    : await tmuxQueries(config, commands).catch(() => undefined);
  if (batch !== undefined) return batch;
  return Promise.all(commands.map((command) => tmux(config, command, true)));
}

function parseSessionMetadata(
  encoded: string | undefined,
  id: string,
  file: string,
  summaries: HistorySummaryCache,
): Pick<ListedSession, "state" | "title" | "lastRun"> {
  const published = parseSessionOption(encoded, id);
  const state = isSessionState(published?.state) ? published.state : null;
  const title =
    typeof published?.title === "string" ? published.title : summaries.resolve(file).title;
  const lastRun = parseLastRun(published?.lastRun);
  return { state, title, ...(lastRun ? { lastRun } : {}) };
}
