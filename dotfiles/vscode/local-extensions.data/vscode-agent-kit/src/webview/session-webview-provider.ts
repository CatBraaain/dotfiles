import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { WorkspaceStore } from "../workspace-store";
import {
  listSessionSnapshot,
  projectSessionSnapshot,
  sessionFileExists,
  type SessionSummary,
} from "../session-store";
import {
  expandWorkDirectoryInput,
  requireWorkDirectory,
  sameWorkDirectory,
} from "../work-directory";
import {
  DisplayRecoveryCancelledError,
  SwitchTargetExitedError,
  type TerminalRegistry,
} from "../terminal-registry";
import { errorMessage, isEpochMs } from "../guards";
import type { createTicketDispatch } from "../ticket-dispatch";
import { cwdGroupKey } from "../grouping";
import {
  flattenPiMuxSessions,
  type PiMuxHistoryEntry,
  type PiMuxReloadStatus,
  type PiMuxViewTarget,
  type PiMuxWorkspace,
} from "../pi-mux";
import {
  parseWebviewRequest,
  type ExtensionMessage,
  type SessionPhase,
  type WebviewState,
} from "./protocol";
import { sessionViewGroups } from "./session-view-data";
import { webviewHtml } from "./webview-html";

export const VIEW_ID = "agentKit.sessions";
export const LIST_REFRESH_INTERVAL_MS = 250;
const HIDDEN_LIST_REFRESH_INTERVAL_MS = 1_000;
const DISPATCH_REFRESH_INTERVAL_MS = 3_000;
/** A publication attempt older than this is no longer shown as delayed (retries refresh it about every second). */
export const PUBLISH_DELAY_FRESH_MS = 10_000;
const INITIAL_HISTORY_RETRY_MS = 1_000;
const MAX_HISTORY_RETRY_MS = 30_000;

export interface SessionWebviewDeps {
  extensionUri: string;
  registry: TerminalRegistry;
  workspaceStore: Pick<WorkspaceStore, "list" | "add" | "remove">;
  sessionOpenState: Pick<vscode.Memento, "get" | "update">;
  dispatchTicket?: ReturnType<typeof createTicketDispatch>;
  startNewSession: (cwd: string, onPresented: () => void) => Promise<string | undefined>;
  onWorkspaces?: (cwds: readonly string[]) => void;
  onSessionFiles?: (files: readonly { id: string; file: string; isSaved: boolean }[]) => void;
  log?: Pick<vscode.LogOutputChannel, "error">;
}

/** Owns the WebviewView and translates its fixed message protocol into extension actions. */
export class SessionWebviewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  private view: vscode.WebviewView | undefined;
  private hasDeliveredList = false;
  private unconfirmedHiddenList: { state: WebviewState } | undefined;
  private hasRequestedDispatchStatus = false;
  private stopDispatchPolling?: () => void;
  private hasRequestedInitialRestore = false;
  private listVisibleSinceMs = Number.POSITIVE_INFINITY;
  private registeredCwds = new Set<string>();
  private addedCwds = new Set<string>();
  private workspaceUpdates: Promise<void> = Promise.resolve();
  private sessionsById = new Map<string, SessionSummary>();
  private inactiveSessionIds = new Set<string>();
  private temporarySessionIds = new Set<string>();
  private publishedLiveFiles = new Map<string, string>();
  private hasCorrectedLiveRows = false;
  private state: WebviewState | undefined;
  private postedStateJson: string | undefined;
  private publishedSessions:
    | {
        workspaces: PiMuxWorkspace[];
        history: PiMuxHistoryEntry[];
        addedCwds: ReadonlySet<string>;
        unreadIds: ReadonlySet<string>;
        delayedIds: ReadonlySet<string>;
        state: WebviewState;
      }
    | undefined;
  private readonly openedAtBySession = new Map<string, number>();
  private refreshVersion = 0;
  private settledRefreshVersion = 0;
  private latestSelection: symbol | undefined;
  private readonly pendingOpens = new Map<AbortController, string>();
  private readonly pendingHistoryViews = new Map<string, Promise<void>>();
  private historyViewVersion = 0;
  private pendingRefresh: Promise<void> | undefined;
  private isDrainingListRequests = false;
  private refreshRequested = false;
  private showRefreshRequestedFor: vscode.WebviewView | undefined;
  private manualLoadingRequested = false;
  private isAwaitingListSnapshot = false;
  private disposed = false;
  private listRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  private lastListCompletedAtMs: number | undefined;
  private pendingList: Promise<PiMuxWorkspace[]> | undefined;
  private pendingHistoryRefresh: Promise<void> | undefined;
  private latestWorkspaces: PiMuxWorkspace[] = [];
  private latestWorkspacesVersion = 0;
  private listFailed = false;
  private historySnapshot: PiMuxHistoryEntry[] | undefined;
  private publishedSessionFiles:
    | {
        history: PiMuxHistoryEntry[] | undefined;
        registeredCwds: ReadonlySet<string>;
        liveFileKeys: ReadonlySet<string>;
      }
    | undefined;
  private historyRequested = true;
  private historyFailed = false;
  private historyGeneration = 0;
  private historyRetryMs = INITIAL_HISTORY_RETRY_MS;
  private historyRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private latestListMessage:
    | Extract<ExtensionMessage, { type: "loading" | "sessions" | "sessionsError" }>
    | undefined;

  constructor(private readonly deps: SessionWebviewDeps) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.postedStateJson = undefined;
    this.hasDeliveredList = false;
    this.unconfirmedHiddenList = undefined;
    this.stopDispatchPolling?.();
    this.hasRequestedDispatchStatus = false;
    this.view = webviewView;
    this.listVisibleSinceMs = webviewView.visible ? Date.now() : Number.POSITIVE_INFINITY;
    const extensionUri = vscode.Uri.file(this.deps.extensionUri);
    const clientRoot = vscode.Uri.joinPath(extensionUri, "dist-webview");
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [clientRoot],
    };
    const scriptUri = webviewView.webview.asWebviewUri(
      vscode.Uri.joinPath(clientRoot, "webview", "client.js"),
    );
    webviewView.onDidDispose(() => {
      if (this.view !== webviewView) return;
      this.view = undefined;
      this.stopDispatchPolling?.();
      this.scheduleListRefresh();
    });
    webviewView.webview.onDidReceiveMessage((message: unknown) => this.handleMessage(message));
    webviewView.onDidChangeVisibility(() => {
      if (this.view !== webviewView) return;
      this.listVisibleSinceMs = webviewView.visible ? Date.now() : Number.POSITIVE_INFINITY;
      this.stopDispatchPolling?.();
      if (webviewView.visible) {
        if (this.hasRequestedDispatchStatus) this.startDispatchPolling("show");
        const unconfirmedList = this.unconfirmedHiddenList;
        if (unconfirmedList !== undefined) {
          const latest = this.latestListMessage;
          this.post(
            latest?.state === undefined ? { type: "sessions", ...unconfirmedList } : latest,
          );
        }
        void this.requestRefresh("show");
        return;
      }
      if (this.listRefreshTimer !== undefined) this.scheduleListRefresh();
    });
    webviewView.webview.html = webviewHtml({
      scriptUri: scriptUri.toString(),
      nonce: randomBytes(16).toString("base64"),
    });
    if (webviewView.visible) void this.requestRefresh("show");
    else if (this.listRefreshTimer !== undefined) this.scheduleListRefresh();
  }

  dispose(): void {
    this.disposed = true;
    this.stopListPolling();
    this.stopDispatchPolling?.();
    clearTimeout(this.historyRetryTimer);
    this.view = undefined;
    this.refreshVersion += 1;
  }

  async refresh(refreshHistory = true): Promise<void> {
    if (refreshHistory) this.invalidateAllHistory();
    return this.requestRefresh("automatic");
  }

  async refreshManually(): Promise<void> {
    this.invalidateAllHistory();
    return this.requestRefresh("manual");
  }

  private invalidateAllHistory(): void {
    clearTimeout(this.historyRetryTimer);
    this.historyRetryTimer = undefined;
    this.historyGeneration += 1;
    this.historyRequested = true;
  }

  async onSessionFileChanged(): Promise<void> {
    if (this.disposed) return;
    this.historyRequested = true;
    if (!this.view?.visible) return;
    if (this.listFailed || this.historySnapshot === undefined) {
      void this.refresh(false);
      return;
    }
    this.post({
      type: "loading",
      manual: false,
      displayedSessionId: this.deps.registry.displayedSessionId ?? null,
    });
    void this.refreshHistory();
  }

  private startInitialRestore(): void {
    if (this.hasRequestedInitialRestore) return;
    this.hasRequestedInitialRestore = true;
    void this.deps.registry.mux.restoreSessions().catch((error: unknown) => {
      this.deps.log?.error(`Failed to restore Pi sessions: ${errorMessage(error)}`);
    });
  }

  private async requestRefresh(trigger: "automatic" | "manual" | "show"): Promise<void> {
    if (this.disposed) return;
    if (trigger === "show") {
      this.startInitialRestore();
      this.showRefreshRequestedFor = this.view;
      const previousState = this.state;
      if (previousState !== undefined) {
        const visibleState = withVisibleReloads(previousState, this.listVisibleSinceMs);
        if (visibleState !== previousState)
          this.post({ type: "loading", manual: false, state: visibleState });
      }
    } else {
      this.refreshVersion += 1;
      this.refreshRequested = true;
    }
    this.manualLoadingRequested ||= trigger === "manual";
    if (this.isDrainingListRequests) {
      const latest = this.latestListMessage;
      const lastSelection =
        latest?.type === "loading" && latest.displayedSessionId !== undefined
          ? latest.displayedSessionId
          : (latest?.state?.displayedSessionId ?? null);
      const displayedSessionId = this.deps.registry.displayedSessionId ?? null;
      if (this.view?.visible && displayedSessionId !== lastSelection) {
        this.post({
          type: "loading",
          manual: latest?.type === "loading" && latest.manual,
          displayedSessionId,
          state: latest?.state,
        });
      }
      return this.pendingRefresh;
    }
    this.isDrainingListRequests = true;
    const pending = this.drainRefreshes();
    this.pendingRefresh = pending;
    try {
      await pending;
    } finally {
      if (this.pendingRefresh === pending) this.pendingRefresh = undefined;
    }
  }

  private hasPendingViewRefresh(): boolean {
    return this.view?.visible === true && this.showRefreshRequestedFor === this.view;
  }

  private async drainRefreshes(): Promise<void> {
    let pendingPublication: Promise<void> | undefined;
    try {
      while (
        !this.disposed &&
        (this.refreshRequested || this.showRefreshRequestedFor !== undefined)
      ) {
        if (this.pendingList !== undefined) {
          await this.pendingList.catch(() => undefined);
          continue;
        }
        const isViewRefreshCurrent = this.hasPendingViewRefresh();
        this.showRefreshRequestedFor = undefined;
        if (!this.refreshRequested && !isViewRefreshCurrent) continue;
        const keepEmptyList =
          isViewRefreshCurrent &&
          this.hasDeliveredList &&
          !this.refreshRequested &&
          this.latestListMessage?.type === "sessions" &&
          this.latestListMessage.state.groups.length === 0;
        if (isViewRefreshCurrent) this.refreshVersion += 1;
        this.refreshRequested = false;
        const manual = this.manualLoadingRequested;
        this.manualLoadingRequested = false;
        const version = this.refreshVersion;
        this.isAwaitingListSnapshot = true;
        if (this.view?.visible && !keepEmptyList) {
          this.post({
            type: "loading",
            manual,
            displayedSessionId: this.deps.registry.displayedSessionId ?? null,
          });
        }
        try {
          const workspaces = await this.readWorkspaces();
          if (workspaces === undefined || this.disposed || version !== this.refreshVersion)
            continue;
          pendingPublication = this.publishRefreshedSessions(workspaces, version);
        } catch (error) {
          this.reportListError(error, version);
        }
      }
    } finally {
      this.isDrainingListRequests = false;
    }
    await pendingPublication;
  }

  private stopListPolling(): void {
    clearTimeout(this.listRefreshTimer);
    this.listRefreshTimer = undefined;
  }

  private scheduleListRefresh(): void {
    if (this.disposed || this.pendingList !== undefined) return;
    this.stopListPolling();
    const intervalMs = this.view?.visible
      ? LIST_REFRESH_INTERVAL_MS
      : HIDDEN_LIST_REFRESH_INTERVAL_MS;
    const nowMs = performance.now();
    const elapsedMs = nowMs - (this.lastListCompletedAtMs ?? nowMs);
    const delayMs = Math.max(0, Math.ceil(intervalMs - elapsedMs));
    this.listRefreshTimer = setTimeout(() => void this.pollList(), delayMs);
    this.listRefreshTimer.unref();
  }

  private async readWorkspaces(): Promise<PiMuxWorkspace[] | undefined> {
    if (this.disposed) return;
    if (this.pendingList !== undefined) {
      await this.pendingList.catch(() => undefined);
      return this.readWorkspaces();
    }
    this.stopListPolling();
    const pending = this.deps.registry.mux.list();
    this.pendingList = pending;
    try {
      return await pending;
    } finally {
      this.pendingList = undefined;
      this.lastListCompletedAtMs = performance.now();
      this.scheduleListRefresh();
    }
  }

  private updateAddedWorkspaces(
    cwds: readonly string[],
    version: number,
    removedCwd?: string,
  ): Promise<void> {
    const pending = this.workspaceUpdates.then(async () => {
      const added = await this.deps.workspaceStore.list();
      if (this.disposed || (removedCwd === undefined && version !== this.refreshVersion)) return;
      for (const cwd of cwds) {
        if (added.has(cwd)) continue;
        await this.deps.workspaceStore.add(cwd);
        added.add(cwd);
      }
      if (removedCwd !== undefined) {
        await this.deps.workspaceStore.remove(removedCwd);
        added.delete(removedCwd);
      }
      this.addedCwds = added;
    });
    this.workspaceUpdates = pending.catch(() => undefined);
    return pending.catch((error) => {
      throw new Error(`Failed to save Session List workspaces: ${errorMessage(error)}`);
    });
  }

  private async acceptWorkspaces(workspaces: PiMuxWorkspace[], version: number): Promise<boolean> {
    await this.updateAddedWorkspaces(
      workspaces.map(({ cwd }) => cwd),
      version,
    );
    if (this.disposed || version !== this.refreshVersion) return false;
    this.isAwaitingListSnapshot = false;
    this.listFailed = false;
    const previousWorkspaces = this.latestWorkspaces;
    const registered = new Set(workspaces.map(({ cwd }) => cwd));
    const removed = [...this.registeredCwds].some((cwd) => !registered.has(cwd));
    const added = [...registered].some((cwd) => !this.registeredCwds.has(cwd));
    if (removed) {
      this.historyGeneration += 1;
      this.historySnapshot = this.historySnapshot?.filter(({ cwd }) => registered.has(cwd));
      if (this.pendingHistoryRefresh !== undefined) this.historyRequested = true;
    }
    const previousFiles = new Set(
      previousWorkspaces.flatMap(({ sessions }) => sessions.map(({ file }) => file)),
    );
    const newlySaved = workspaces.some(({ sessions }) =>
      sessions.some(
        ({ file }) =>
          !previousFiles.has(file) && !this.historySnapshot?.some((entry) => entry.file === file),
      ),
    );
    this.historyRequested ||= added || newlySaved;
    this.latestWorkspaces = workspaces;
    this.latestWorkspacesVersion = version;
    this.acknowledgeAnsweredSessions(previousWorkspaces, workspaces);
    this.registeredCwds = registered;
    if (registered.size === 0) {
      if (this.historySnapshot?.length !== 0) this.historySnapshot = [];
      this.historyRequested = false;
      this.historyFailed = false;
      clearTimeout(this.historyRetryTimer);
      this.historyRetryTimer = undefined;
      this.historyRetryMs = INITIAL_HISTORY_RETRY_MS;
    }
    const live = flattenPiMuxSessions(workspaces);
    this.temporarySessionIds = new Set(
      live.filter(({ temporary }) => temporary).map(({ id }) => id),
    );
    this.correctDepartedLiveRows(workspaces, live);
    this.publishSessionFiles();
    this.deps.onWorkspaces?.([...this.registeredCwds]);
    return true;
  }

  private correctDepartedLiveRows(
    workspaces: PiMuxWorkspace[],
    live: ReturnType<typeof flattenPiMuxSessions>,
  ): void {
    if (this.state === undefined || this.publishedLiveFiles.size === 0) return;
    const affectedIds = new Set(this.publishedLiveFiles.keys());
    for (const { id, file } of live) {
      if (this.publishedLiveFiles.get(id) === file) affectedIds.delete(id);
    }
    if (affectedIds.size === 0) return;

    const affectedWorkspaces = workspaces.map(({ cwd, sessions }) => ({
      cwd,
      sessions: sessions.filter(({ id }) => affectedIds.has(id)),
      empty: [],
    }));
    const ordinaryHistory = (this.historySnapshot ?? []).filter(
      ({ id, source }) => affectedIds.has(id) && source === "normal",
    );
    const replacements = projectSessionSnapshot(ordinaryHistory, affectedWorkspaces);
    for (const id of affectedIds) {
      this.publishedLiveFiles.delete(id);
      this.sessionsById.delete(id);
      this.inactiveSessionIds.delete(id);
    }
    for (const session of replacements.sessions) this.sessionsById.set(session.sessionId, session);
    for (const id of replacements.inactiveIds) this.inactiveSessionIds.add(id);
    for (const { id, file } of flattenPiMuxSessions(affectedWorkspaces))
      this.publishedLiveFiles.set(id, file);

    const previousGroups = this.state.groups;
    const previousRows = new Map(
      previousGroups.flatMap(({ sessions }) =>
        sessions.map((row) => [row.sessionId, row] as const),
      ),
    );
    const groups = this.projectGroups(
      [...this.sessionsById.values()],
      this.inactiveSessionIds,
      affectedWorkspaces,
      [...previousGroups.map(({ cwd }) => cwd), ...replacements.sessions.map(({ cwd }) => cwd)],
    );
    const state = {
      groups: groups.map((group) => ({
        ...group,
        sessions: group.sessions.map((row) =>
          affectedIds.has(row.sessionId) ? row : (previousRows.get(row.sessionId) ?? row),
        ),
      })),
      displayedSessionId: this.deps.registry.displayedSessionId,
    };
    this.state = state;
    this.hasCorrectedLiveRows = true;
    const latest = this.latestListMessage;
    const message: NonNullable<typeof latest> = this.historyFailed
      ? { type: "sessionsError", state }
      : latest?.type === "loading"
        ? { ...latest, state, displayedSessionId: state.displayedSessionId ?? null }
        : { type: "sessions", state };
    if (this.view?.visible) {
      if (message.type === "sessions") this.postState(state);
      else this.post(message);
    } else {
      this.postedStateJson = undefined;
      this.latestListMessage = message;
    }
  }

  private async pollList(): Promise<void> {
    const version = this.refreshVersion;
    try {
      const workspaces = await this.readWorkspaces();
      if (workspaces === undefined || this.disposed || version !== this.refreshVersion) return;
      if (!(await this.acceptWorkspaces(workspaces, version))) return;
      if (!this.view?.visible) await this.publishSessions("retained");
      else if (this.pendingHistoryRefresh !== undefined) await this.publishSessions();
      else void this.refreshHistory();
    } catch (error) {
      this.reportListError(error, version);
    }
  }

  private async refreshHistory(): Promise<void> {
    if (this.pendingHistoryRefresh !== undefined) return this.pendingHistoryRefresh;
    if (!this.historyRequested || this.historyRetryTimer !== undefined) {
      if (this.historyFailed) this.postHistoryError();
      else await this.publishSessions();
      return;
    }
    const pending = this.loadHistory();
    this.pendingHistoryRefresh = pending;
    try {
      await pending;
    } catch (error) {
      this.reportAcquisitionError(error, "history");
    } finally {
      this.pendingHistoryRefresh = undefined;
    }
  }

  private async loadHistory(): Promise<void> {
    while (
      this.historyRequested &&
      !this.disposed &&
      this.view?.visible &&
      this.registeredCwds.size > 0 &&
      this.historyRetryTimer === undefined
    ) {
      const generation = this.historyGeneration;
      this.historyRequested = false;
      try {
        const entries = await this.deps.registry.mux.history();
        if (this.disposed) return;
        if (generation !== this.historyGeneration) continue;
        this.historySnapshot = entries;
        this.historyFailed = false;
        this.historyRetryMs = INITIAL_HISTORY_RETRY_MS;
      } catch (error) {
        if (this.disposed) return;
        if (generation !== this.historyGeneration) continue;
        this.historyFailed = true;
        this.historyRequested = true;
        this.historyRetryTimer = setTimeout(() => {
          this.historyRetryTimer = undefined;
          if (this.view?.visible) void this.refresh(false);
        }, this.historyRetryMs);
        this.historyRetryTimer.unref();
        this.historyRetryMs = Math.min(this.historyRetryMs * 2, MAX_HISTORY_RETRY_MS);
        this.reportAcquisitionError(error, "history");
        return;
      }
      this.publishSessionFiles();
      await this.publishSessions();
    }
  }

  private publishSessionFiles(): void {
    if (this.deps.onSessionFiles === undefined) return;
    const history = this.historySnapshot;
    const registeredCwds = this.registeredCwds;
    const liveFiles = this.latestWorkspaces.flatMap(({ sessions, empty }) => [
      ...sessions.map(({ id, file }) => ({ id, file, isSaved: true })),
      ...empty.map(({ id, file }) => ({ id, file, isSaved: false })),
    ]);
    const liveFileKeys = new Set(
      liveFiles.map(({ id, file, isSaved }) => JSON.stringify([id, file, isSaved])),
    );
    const published = this.publishedSessionFiles;
    if (
      published !== undefined &&
      history === published.history &&
      isDeepStrictEqual(registeredCwds, published.registeredCwds) &&
      isDeepStrictEqual(liveFileKeys, published.liveFileKeys)
    )
      return;

    this.deps.onSessionFiles([
      ...(history ?? [])
        .filter(({ cwd, source }) => source === "normal" && registeredCwds.has(cwd))
        .map(({ id, file }) => ({ id, file, isSaved: true })),
      ...liveFiles,
    ]);
    this.publishedSessionFiles = { history, registeredCwds, liveFileKeys };
  }

  private async publishSessions(target: "visible" | "retained" = "visible"): Promise<void> {
    const view = this.view;
    const canPublishWhileHidden = target === "retained" && this.hasDeliveredList;
    if (
      this.disposed ||
      view === undefined ||
      (!view.visible && !canPublishWhileHidden) ||
      this.hasPendingViewRefresh() ||
      this.isAwaitingListSnapshot ||
      this.listFailed ||
      this.historyFailed ||
      this.historySnapshot === undefined
    )
      return;
    const workspaces = this.latestWorkspaces;
    const workspacesVersion = this.latestWorkspacesVersion;
    const history = this.historySnapshot;
    const published = this.publishedSessions;
    const delayedIds = delayedSessionIdsFromWorkspaces(workspaces, Date.now());
    const unreadIds = this.unreadIdsFor(workspaces);
    if (
      published !== undefined &&
      this.postedStateJson !== undefined &&
      this.state === published.state &&
      history === published.history &&
      this.deps.registry.displayedSessionId === published.state.displayedSessionId &&
      isDeepStrictEqual(workspaces, published.workspaces) &&
      isDeepStrictEqual(this.addedCwds, published.addedCwds) &&
      isDeepStrictEqual(unreadIds, published.unreadIds) &&
      isDeepStrictEqual(delayedIds, published.delayedIds)
    ) {
      this.settledRefreshVersion = workspacesVersion;
      return;
    }
    const version = this.refreshVersion;
    const addedCwds = this.addedCwds;
    const { sessions, inactiveIds } = await listSessionSnapshot(history, workspaces);
    if (
      this.disposed ||
      this.view !== view ||
      (!view.visible && !canPublishWhileHidden) ||
      this.hasPendingViewRefresh() ||
      this.isAwaitingListSnapshot ||
      this.listFailed ||
      this.historyFailed ||
      version !== this.refreshVersion ||
      workspaces !== this.latestWorkspaces ||
      history !== this.historySnapshot ||
      addedCwds !== this.addedCwds
    )
      return;
    this.sessionsById = new Map(sessions.map((session) => [session.sessionId, session]));
    this.inactiveSessionIds = inactiveIds;
    this.publishedLiveFiles = new Map(
      flattenPiMuxSessions(workspaces).map(({ id, file }) => [id, file]),
    );
    const currentUnreadIds = this.unreadIdsFor(workspaces);
    const state: WebviewState = {
      groups: this.projectGroups(sessions, inactiveIds, workspaces, [...addedCwds], {
        unreadIds: currentUnreadIds,
        delayedIds,
      }),
      displayedSessionId: this.deps.registry.displayedSessionId,
    };
    this.hasCorrectedLiveRows = false;
    this.settledRefreshVersion = workspacesVersion;
    this.postState(state);
    this.publishedSessions = {
      workspaces,
      history,
      addedCwds,
      unreadIds: currentUnreadIds,
      delayedIds,
      state,
    };
  }

  private projectGroups(
    sessions: SessionSummary[],
    inactiveIds: ReadonlySet<string>,
    workspaces: PiMuxWorkspace[],
    groupCwds: string[],
    indicators = {
      unreadIds: this.unreadIdsFor(workspaces),
      delayedIds: delayedSessionIdsFromWorkspaces(workspaces, Date.now()),
    },
  ) {
    const live = flattenPiMuxSessions(workspaces);
    return sessionViewGroups(sessions, {
      registeredCwds: groupCwds,
      inactiveIds,
      liveIds: new Set(live.map(({ id }) => id)),
      phases: phasesFromWorkspaces(workspaces),
      ...indicators,
      reloadPendingIds: reloadStatusIds(live, "waiting-reload"),
      reloadingIds: reloadStatusIds(live, "reloading"),
      reloadedAtById: new Map(
        live.flatMap(({ id, reloadedAt }) => (reloadedAt === undefined ? [] : [[id, reloadedAt]])),
      ),
    });
  }

  private reportAcquisitionError(error: unknown, source: "list" | "history"): void {
    if (this.disposed) return;
    this.deps.log?.error(`Failed to read Pi sessions: ${errorMessage(error)}`);
    if (source === "history") this.postHistoryError();
    else if (this.view?.visible && !this.hasPendingViewRefresh())
      this.post({ type: "sessionsError" });
  }

  private postHistoryError(): void {
    if (
      this.view?.visible &&
      !this.hasPendingViewRefresh() &&
      !this.isAwaitingListSnapshot &&
      !this.listFailed
    ) {
      this.settledRefreshVersion = this.latestWorkspacesVersion;
      const latest = this.latestListMessage;
      if (
        latest?.type === "sessionsError" &&
        latest.state !== undefined &&
        latest.state === this.state &&
        latest.state.displayedSessionId === this.deps.registry.displayedSessionId
      )
        return;
      this.post({ type: "sessionsError" });
    }
  }

  private reportListError(error: unknown, version: number): void {
    if (this.disposed || version !== this.refreshVersion) return;
    this.isAwaitingListSnapshot = false;
    this.listFailed = true;
    this.settledRefreshVersion = version;
    this.reportAcquisitionError(error, "list");
  }

  private async publishRefreshedSessions(
    workspaces: PiMuxWorkspace[],
    version: number,
  ): Promise<void> {
    try {
      if (!(await this.acceptWorkspaces(workspaces, version))) return;
      if (!this.view?.visible) {
        await this.publishSessions("retained");
        if (version === this.refreshVersion && !this.view?.visible)
          this.settledRefreshVersion = version;
        return;
      }
      const pendingHistory = this.pendingHistoryRefresh;
      if (pendingHistory === undefined) {
        await this.refreshHistory();
        return;
      }
      await pendingHistory;
      if (version !== this.refreshVersion) return;
      if (!this.historyFailed) await this.publishSessions();
      else if (this.latestListMessage?.type === "loading") this.postHistoryError();
    } catch (error) {
      this.reportListError(error, version);
    }
  }

  private unreadIdsFor(workspaces: readonly PiMuxWorkspace[]): Set<string> {
    const unreadIds = new Set<string>();
    for (const { sessions } of workspaces) {
      for (const { id, state, temporary, lastRun } of sessions) {
        const hasUnreadPhase = state === "waiting-user" || state === "waiting-send";
        if (temporary || !hasUnreadPhase || lastRun?.aborted !== false) continue;
        if (lastRun.atMs > this.lastOpenedAtMs(id)) unreadIds.add(id);
      }
    }
    return unreadIds;
  }

  private lastOpenedAtMs(sessionId: string): number {
    const stored: unknown = this.deps.sessionOpenState.get(sessionOpenKey(sessionId));
    return Math.max(this.openedAtBySession.get(sessionId) ?? 0, isEpochMs(stored) ? stored : 0);
  }

  private async saveSessionOpen(sessionId: string, openedAtMs: number): Promise<void> {
    const latestOpenedAtMs = Math.max(openedAtMs, this.lastOpenedAtMs(sessionId));
    this.openedAtBySession.set(sessionId, latestOpenedAtMs);
    try {
      await this.deps.sessionOpenState.update(sessionOpenKey(sessionId), latestOpenedAtMs);
    } catch (error) {
      this.deps.log?.error(
        `Failed to save open time for Pi session ${sessionId}: ${errorMessage(error)}`,
      );
    }
  }

  private acknowledgeAnsweredSessions(
    previous: readonly PiMuxWorkspace[],
    current: readonly PiMuxWorkspace[],
  ): void {
    const statesBefore = new Map(
      flattenPiMuxSessions(previous).map(({ id, state }) => [id, state] as const),
    );
    for (const { id, state, temporary } of flattenPiMuxSessions(current)) {
      if (temporary || statesBefore.get(id) !== "waiting-user") continue;
      if (state === "waiting-send" || state === "running")
        void this.saveSessionOpen(id, Date.now());
    }
  }

  private acknowledgePublishedCompletion(sessionId: string): void {
    const { state, publishedSessions } = this;
    if (
      state === undefined ||
      !this.view?.visible ||
      !publishedSessions?.unreadIds.has(sessionId) ||
      this.unreadIdsFor(publishedSessions.workspaces).has(sessionId)
    )
      return;

    this.postState({
      ...state,
      groups: state.groups.map((group) => ({
        ...group,
        sessions: group.sessions.map((row) =>
          row.sessionId === sessionId ? { ...row, hasUnread: false } : row,
        ),
      })),
      displayedSessionId: this.deps.registry.displayedSessionId,
    });
  }

  private startDispatchPolling(trigger: "ready" | "show"): void {
    if (!this.deps.dispatchTicket || !this.view?.visible) return;
    const dispatch = this.deps.dispatchTicket;
    const post = this.post.bind(this);
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function poll(): Promise<void> {
      await dispatch({ type: "pollTicketDispatch", signal }, (state) =>
        post({ type: "ticketDispatch", state }, "log"),
      );
      schedule();
    }

    function schedule(): void {
      if (!signal.aborted) timer = setTimeout(poll, DISPATCH_REFRESH_INTERVAL_MS);
    }

    this.stopDispatchPolling = () => {
      controller.abort();
      clearTimeout(timer);
    };
    if (trigger === "show") void poll();
    else schedule();
  }

  private async handleMessage(message: unknown): Promise<void> {
    const request = parseWebviewRequest(message);
    if (request === undefined) return;
    if (
      request.type === "refreshTicketDispatch" ||
      request.type === "configureTicketDispatch" ||
      request.type === "toggleTicketDispatch"
    ) {
      const requestId = request.type === "refreshTicketDispatch" ? request.requestId : undefined;
      await this.deps.dispatchTicket?.(request, (state) =>
        this.post({ type: "ticketDispatch", state, requestId }),
      );
      return;
    }
    if (request.type === "ready") {
      if (!this.hasRequestedDispatchStatus) {
        this.hasRequestedDispatchStatus = true;
        void this.deps.dispatchTicket?.(
          { type: "refreshTicketDispatch" },
          (state) => this.post({ type: "ticketDispatch", state }),
          false,
        );
        this.startDispatchPolling("ready");
      }
      if (request.requestId !== undefined) {
        if (this.latestListMessage !== undefined)
          this.post({ ...this.latestListMessage, requestId: request.requestId });
        return;
      }
      if (this.latestListMessage !== undefined) this.post(this.latestListMessage);
      await this.pendingRefresh;
      return;
    }
    if (request.type === "refresh") {
      await this.refreshManually();
      return;
    }
    if (request.type === "reloadAllSessions") {
      await vscode.commands.executeCommand("agentKit.reloadAllPiSessions");
      return;
    }
    if (request.type === "newSession") {
      let finished = false;
      const requestId = request.requestId;
      const post = this.post.bind(this);
      function finish(): void {
        if (finished || requestId === undefined) return;
        finished = true;
        post({ type: "newSessionFinished", requestId });
      }
      let previousSessionId: string | undefined;
      try {
        await requireWorkDirectory(request.cwd);
        previousSessionId = await this.deps.startNewSession(request.cwd, finish);
      } catch (error) {
        if (this.disposed || error instanceof DisplayRecoveryCancelledError) return;
        this.postError(`Failed to start Pi session in ${request.cwd}: ${errorMessage(error)}`);
        return;
      } finally {
        finish();
      }
      await this.deps.registry.run(() => this.stopTemporaryDisplayedSession(previousSessionId));
      await this.refresh(false);
      return;
    }
    if (request.type === "addWorkspace") {
      await this.deps.registry.run(() => this.addWorkspace(request.path));
      return;
    }
    if (request.type === "openWorkspaceTerminal") {
      await this.openWorkspaceTerminal(request.cwd);
      return;
    }
    if (request.type === "unregisterWorkspace") {
      this.deps.registry.cancelDisplayRecovery(request.cwd);
      for (const [controller, cwd] of this.pendingOpens) {
        if (cwdGroupKey(cwd) === cwdGroupKey(request.cwd)) controller.abort();
      }
      await this.deps.registry.run(() => this.unregisterWorkspace(request.cwd));
      return;
    }
    if (request.type === "openSession") {
      const selection = Symbol();
      this.latestSelection = selection;
      await this.queueOpenSession(request.sessionId, "select", selection);
      return;
    }
    if (request.type === "reloadSession" || request.type === "copySessionId") {
      const { sessionId } = request;
      if (!this.sessionsById.has(sessionId)) {
        this.postError(`Session not found: ${sessionId}`);
        return;
      }
      if (request.type === "reloadSession") {
        try {
          const isLive = this.state?.groups.some(({ sessions }) =>
            sessions.some((row) => row.sessionId === sessionId && row.isLive),
          );
          if (!isLive) throw new Error("The session is not running");
          await this.deps.registry.mux.reloadSession(sessionId);
        } catch (error) {
          this.postError(`Failed to reload Pi session ${sessionId}: ${errorMessage(error)}`);
        }
      } else {
        try {
          await vscode.env.clipboard.writeText(sessionId);
        } catch (error) {
          this.postError(`Failed to copy session ID ${sessionId}: ${errorMessage(error)}`);
        }
      }
      return;
    }
    if (request.type === "deactivateSession") {
      try {
        const stopped = await this.deps.registry.run(() =>
          this.deactivateSession(request.sessionId),
        );
        await stopped?.refreshed;
      } finally {
        if (request.requestId !== undefined)
          this.post({ type: "deactivateFinished", requestId: request.requestId });
      }
      return;
    }
    if (request.type === "activateSession") {
      try {
        await this.queueOpenSession(request.sessionId, "activate");
      } finally {
        if (request.requestId !== undefined)
          this.post({ type: "activateFinished", requestId: request.requestId });
      }
      return;
    }
  }

  private async deactivateSession(
    sessionId: string,
  ): Promise<{ refreshed: Promise<void> } | undefined> {
    const session = this.sessionsById.get(sessionId);
    if (session === undefined) {
      this.postError(`Session not found: ${sessionId}`);
      return;
    }
    try {
      await this.deps.registry.stop(sessionId);
    } catch (error) {
      this.postError(
        `Failed to stop Pi session ${sessionId} in ${session.cwd}: ${errorMessage(error)}`,
      );
      return;
    }

    this.inactiveSessionIds.add(sessionId);
    this.temporarySessionIds.delete(sessionId);
    this.refreshVersion += 1;
    if (this.state !== undefined) {
      this.postState({
        ...this.state,
        groups: this.state.groups.map((group) => ({
          ...group,
          sessions: group.sessions.map((row) =>
            row.sessionId === sessionId
              ? { ...row, isLive: undefined, state: undefined, hasUnread: false }
              : row,
          ),
        })),
        displayedSessionId: this.deps.registry.displayedSessionId,
      });
    }
    return { refreshed: this.refreshAfterDeactivate() };
  }

  private async refreshAfterDeactivate(): Promise<void> {
    const refresh = this.refresh(false);
    const requestedVersion = this.refreshVersion;
    await refresh;
    let latest = this.pendingRefresh;
    while (this.settledRefreshVersion < requestedVersion && latest !== undefined) {
      await latest;
      if (latest === this.pendingRefresh) return;
      latest = this.pendingRefresh;
    }
  }

  private postState(state: WebviewState): void {
    this.state = state;
    const stateJson = JSON.stringify(state);
    if (stateJson === this.postedStateJson) return;
    this.postedStateJson = stateJson;
    this.post({ type: "sessions", state });
  }

  private async addWorkspace(path: string): Promise<void> {
    let directory: string;
    try {
      directory = await requireWorkDirectory(expandWorkDirectoryInput(path));
    } catch (error) {
      this.postError(`Invalid workspace path: ${errorMessage(error)}`);
      return;
    }
    while (!this.disposed) {
      const registered = this.registeredCwds;
      const alreadyRegistered =
        registered.has(directory) || (await this.matchesRegisteredDirectory(registered, directory));
      if (this.disposed) return;
      if (!isDeepStrictEqual(registered, this.registeredCwds)) continue;
      if (alreadyRegistered) {
        this.post({ type: "workspaceAdded" });
        return;
      }
      try {
        await this.deps.registry.mux.registerWorkspace(directory);
      } catch (error) {
        this.postError(`Failed to register workspace ${directory}: ${errorMessage(error)}`);
        return;
      }
      this.post({ type: "workspaceAdded" });
      await this.refresh(false);
      return;
    }
  }

  private async matchesRegisteredDirectory(
    registered: ReadonlySet<string>,
    directory: string,
  ): Promise<boolean> {
    const matches = await Promise.allSettled(
      [...registered].map((cwd) => sameWorkDirectory(cwd, directory)),
    );
    return matches.some((match) => match.status === "fulfilled" && match.value);
  }

  private async openWorkspaceTerminal(cwd: string): Promise<void> {
    try {
      if (!this.addedCwds.has(cwd)) throw new Error("Workspace not found in the session list");
      const directory = await requireWorkDirectory(cwd);
      if (this.disposed) return;
      if (!this.addedCwds.has(cwd)) throw new Error("Workspace not found in the session list");

      const terminal = vscode.window.createTerminal({
        cwd: vscode.Uri.file(directory),
        location: vscode.TerminalLocation.Editor,
      });
      terminal.show();
    } catch (error) {
      if (this.disposed) return;
      this.postError(`Failed to open terminal in ${cwd}: ${errorMessage(error)}`);
    }
  }

  private async unregisterWorkspace(cwd: string): Promise<void> {
    this.refreshVersion += 1;
    this.stopListPolling();
    try {
      await this.deps.registry.mux.unregisterWorkspace(cwd);
      await this.updateAddedWorkspaces([], this.refreshVersion, cwd);
    } catch (error) {
      this.postError(`Failed to unregister workspace ${cwd}: ${errorMessage(error)}`);
      this.scheduleListRefresh();
      return;
    }
    await this.refresh(false);
  }

  private async queueOpenSession(
    sessionId: string,
    intent: "select" | "activate",
    selection?: symbol,
  ): Promise<void> {
    const controller = new AbortController();
    const present = this.deps.registry.preparePresentation("focus");
    const requested = this.sessionsById.get(sessionId);
    const requiredLiveFile = requested === undefined ? undefined : this.liveOnlyFile(requested);
    if (requested !== undefined) this.pendingOpens.set(controller, requested.cwd);
    try {
      await this.deps.registry.run(async () => {
        if (controller.signal.aborted) return;
        if (selection !== undefined && selection !== this.latestSelection) return;
        const session = this.sessionsById.get(sessionId);
        if (
          session === undefined ||
          (requiredLiveFile !== undefined && session.filePath !== requiredLiveFile)
        ) {
          this.postError(`Session not found: ${sessionId}`);
          return;
        }
        await this.openKnownSession(session, intent, controller.signal, present, requiredLiveFile);
      });
    } finally {
      this.pendingOpens.delete(controller);
    }
  }

  private liveOnlyFile({ sessionId, filePath }: SessionSummary): string | undefined {
    if (this.publishedLiveFiles.get(sessionId) !== filePath) return;
    const hasOrdinaryFile = this.historySnapshot?.some(
      ({ id, file, cwd, source }) =>
        source === "normal" &&
        id === sessionId &&
        file === filePath &&
        this.registeredCwds.has(cwd),
    );
    return hasOrdinaryFile ? undefined : filePath;
  }

  private async openKnownSession(
    session: SessionSummary,
    intent: "select" | "activate",
    signal: AbortSignal,
    present: (terminal: vscode.Terminal) => boolean,
    requiredLiveFile?: string,
  ): Promise<void> {
    const previousSessionId = this.deps.registry.displayedSessionId;
    const { sessionId } = session;
    const temporary = intent === "select" && this.inactiveSessionIds.has(sessionId);
    let hasSavedFile: boolean;
    try {
      hasSavedFile = await sessionFileExists(session.filePath);
      if (
        !hasSavedFile &&
        requiredLiveFile === undefined &&
        !(await this.deps.registry.mux.aliveSessionIds([sessionId]))?.has(sessionId)
      ) {
        if (signal.aborted) return;
        this.postError(`Session file no longer exists: ${sessionId}`);
        return;
      }
    } catch (error) {
      if (signal.aborted) return;
      this.postError(`Failed to read session file: ${errorMessage(error)}`);
      return;
    }

    let terminal: vscode.Terminal;
    let viewTarget: PiMuxViewTarget | undefined;
    try {
      signal.throwIfAborted();
      [, viewTarget] = await Promise.all([
        requireWorkDirectory(session.cwd),
        hasSavedFile ? this.readHistoryViewTarget(session) : undefined,
      ]);
      signal.throwIfAborted();
      ({ terminal } = await this.deps.registry.open(
        {
          sessionId,
          cwd: session.cwd,
          ...(temporary ? { temporary: true as const } : {}),
        },
        intent,
        signal,
        requiredLiveFile,
      ));
      if (this.disposed || signal.aborted || !present(terminal)) return;
    } catch (error) {
      if (this.disposed || signal.aborted || error instanceof DisplayRecoveryCancelledError) return;
      this.postError(
        `Failed to open session ${sessionId} in ${session.cwd}: ${errorMessage(error)}`,
      );
      if (error instanceof SwitchTargetExitedError) void this.refresh(false);
      return;
    }

    const saving = this.saveSessionOpen(sessionId, Date.now());
    const version = ++this.historyViewVersion;
    if (viewTarget !== undefined) this.saveHistoryView(terminal, sessionId, viewTarget, version);
    this.acknowledgePublishedCompletion(sessionId);
    if (temporary) this.temporarySessionIds.add(sessionId);
    else this.temporarySessionIds.delete(sessionId);
    await this.stopTemporaryDisplayedSession(previousSessionId);
    await this.refresh(false);
    await saving;
  }

  private async readHistoryViewTarget({
    sessionId,
    filePath,
  }: SessionSummary): Promise<PiMuxViewTarget | undefined> {
    try {
      return await this.deps.registry.mux.viewTarget(sessionId, filePath);
    } catch (error) {
      this.deps.log?.error(
        `Cannot read view target for Pi session ${sessionId}: ${errorMessage(error)}`,
      );
      return undefined;
    }
  }

  private saveHistoryView(
    terminal: vscode.Terminal,
    sessionId: string,
    target: PiMuxViewTarget,
    version: number,
  ): void {
    const registry = this.deps.registry;
    const isCurrent = () => !this.disposed && version === this.historyViewVersion;
    const saving = registry
      .confirmSessionDisplay(terminal, sessionId, target.file, isCurrent)
      .then(async (confirmed) => {
        if (confirmed && isCurrent()) await registry.mux.recordView(sessionId, target, Date.now());
      })
      .catch((error) => {
        this.deps.log?.error(
          `Cannot record view of Pi session ${sessionId}: ${errorMessage(error)}`,
        );
      })
      .finally(() => {
        if (this.pendingHistoryViews.get(sessionId) === saving)
          this.pendingHistoryViews.delete(sessionId);
      });
    this.pendingHistoryViews.set(sessionId, saving);
  }

  private async stopTemporaryDisplayedSession(
    previousSessionId: string | undefined,
  ): Promise<void> {
    if (
      previousSessionId === undefined ||
      previousSessionId === this.deps.registry.displayedSessionId ||
      !this.temporarySessionIds.has(previousSessionId)
    ) {
      return;
    }
    const registry = this.deps.registry;
    const pending = this.pendingHistoryViews.get(previousSessionId);
    if (pending) {
      void pending.then(() =>
        registry.run(() => this.stopTemporaryDisplayedSession(previousSessionId)),
      );
      return;
    }
    try {
      await registry.mux.closeTemporarySession(previousSessionId);
    } catch (error) {
      this.postError(
        `Failed to close temporary Pi session ${previousSessionId}: ${errorMessage(error)}`,
      );
    }
  }

  private post(outgoing: ExtensionMessage, onFailure: "notify" | "log" = "notify"): void {
    const message = this.withCurrentPartialState(outgoing);
    const isListMessage =
      message.type === "loading" || message.type === "sessions" || message.type === "sessionsError";
    const isReplay = isListMessage && message.requestId !== undefined;
    if (
      !isReplay &&
      (message.type === "loading" || message.type === "sessionsError" || message.type === "error")
    ) {
      this.postedStateJson = undefined;
    }
    if (isListMessage && !isReplay) this.latestListMessage = message;
    const view = this.view;
    if (view === undefined) return;
    const tracksHiddenList =
      (!view.visible && message.type === "sessions") || this.unconfirmedHiddenList !== undefined;
    const hiddenListDelivery =
      tracksHiddenList && isListMessage && message.state !== undefined
        ? { state: message.state }
        : undefined;
    if (hiddenListDelivery !== undefined) this.unconfirmedHiddenList = hiddenListDelivery;
    const log = this.deps.log;
    function reportDeliveryFailure(): void {
      if (isListMessage) return;
      const reason = "Failed to update the Sessions view.";
      if (onFailure === "log") log?.error(reason);
      else void vscode.window.showErrorMessage(reason);
    }
    const visibleMessage =
      isListMessage && message.state !== undefined
        ? { ...message, state: withVisibleReloads(message.state, this.listVisibleSinceMs) }
        : message;
    void view.webview.postMessage(visibleMessage).then(
      (delivered) => {
        if (!delivered) {
          if (this.view === view) this.postedStateJson = undefined;
          reportDeliveryFailure();
        } else if (this.view === view) {
          if (message.type === "sessions") this.hasDeliveredList = true;
          if (hiddenListDelivery !== undefined && this.unconfirmedHiddenList === hiddenListDelivery)
            this.unconfirmedHiddenList = undefined;
        }
      },
      () => {
        if (this.view === view) this.postedStateJson = undefined;
        reportDeliveryFailure();
      },
    );
  }

  private withCurrentPartialState(message: ExtensionMessage): ExtensionMessage {
    if (
      !this.hasCorrectedLiveRows ||
      this.state === undefined ||
      (message.type !== "loading" && message.type !== "sessionsError")
    )
      return message;
    const displayedSessionId = this.deps.registry.displayedSessionId;
    if (this.state.displayedSessionId !== displayedSessionId)
      this.state = { ...this.state, displayedSessionId };
    return message.type === "loading"
      ? { ...message, state: this.state, displayedSessionId: displayedSessionId ?? null }
      : { ...message, state: this.state };
  }

  private postError(message: string): void {
    void vscode.window.showErrorMessage(message);
    this.post({ type: "error", message });
  }
}

function withVisibleReloads(state: WebviewState, visibleSinceMs: number): WebviewState {
  function isAtOrBeforeViewStart(row: { reloadedAt?: number }): boolean {
    return row.reloadedAt !== undefined && row.reloadedAt <= visibleSinceMs;
  }
  if (!state.groups.some(({ sessions }) => sessions.some(isAtOrBeforeViewStart))) return state;
  return {
    ...state,
    groups: state.groups.map((group) => ({
      ...group,
      sessions: group.sessions.map((row) => {
        if (!isAtOrBeforeViewStart(row)) return row;
        const visibleRow = { ...row };
        delete visibleRow.reloadedAt;
        return visibleRow;
      }),
    })),
  };
}

function sessionOpenKey(sessionId: string): string {
  return `sessionLastOpenedAtMs:${sessionId}`;
}

function reloadStatusIds(
  live: ReturnType<typeof flattenPiMuxSessions>,
  reloadStatus: PiMuxReloadStatus,
): Set<string> {
  return new Set(
    live.filter((session) => session.reloadStatus === reloadStatus).map(({ id }) => id),
  );
}

function phasesFromWorkspaces(workspaces: readonly PiMuxWorkspace[]): Map<string, SessionPhase> {
  const phases = new Map<string, SessionPhase>();
  for (const { id, state, temporary } of flattenPiMuxSessions(workspaces)) {
    if (
      !temporary &&
      (state === "running" ||
        state === "compacting" ||
        state === "waiting-approval" ||
        state === "waiting-user" ||
        state === "waiting-send")
    )
      phases.set(id, state);
  }
  return phases;
}

/** Sessions whose `publishPending` marks an unresolved publication attempt at `nowMs`.
 * Unlike phases, delayed rows include inactive (temporary) sessions. */
function delayedSessionIdsFromWorkspaces(
  workspaces: readonly PiMuxWorkspace[],
  nowMs: number,
): Set<string> {
  const delayedIds = new Set<string>();
  for (const { id, publishPending } of flattenPiMuxSessions(workspaces)) {
    if (
      publishPending !== null &&
      publishPending !== undefined &&
      nowMs - publishPending.attemptAt <= PUBLISH_DELAY_FRESH_MS
    )
      delayedIds.add(id);
  }
  return delayedIds;
}
