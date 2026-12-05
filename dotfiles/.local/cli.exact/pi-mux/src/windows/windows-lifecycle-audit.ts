import { isAbsolute } from "node:path";
import type { TmuxConfig } from "../configuration";
import {
  launchHasInitialRequest,
  launchRecordToken,
  matchesLaunch,
  PANE_FORMAT,
  parseLivePaneRows,
} from "../pane-inventory";
import { parseSessionState, parseSource } from "../pane-state";
import { isRecord, type ManagedSession, SESSION_ID_PATTERN } from "../session-model";
import type { RestartReadiness } from "../restart-wait-status";
import { conversationLaunchKey, type SpawnedRight } from "./windows-launch-rights";
import type { WindowsManagement } from "./windows-management";
import type { PsmuxPeer } from "./windows-psmux";

const WINDOWS_LIFECYCLE_FORMAT = `${PANE_FORMAT}\t#{PI_TMUX_SESSION_ID}\t#{PI_TMUX_TEMPORARY}\t#{session_path}\t#{@pi-mux-launch}\t#{TICKET_DISPATCH_ROLE}\t#{@pi-mux-windows-start-right}\t#{@pi_session_state}\t#{@pi-mux-state-source}\t#{@pi-mux-pending-restart-blocker}`;

export async function auditWindowsLifecycle(
  management: WindowsManagement,
  mode: "restart" | "reload" | "conversation" = "restart",
) {
  const requireUniqueOwners = mode === "restart";
  const format = requireUniqueOwners
    ? WINDOWS_LIFECYCLE_FORMAT
    : `${WINDOWS_LIFECYCLE_FORMAT}\t#{PI_MUX_WINDOWS_START_RIGHT}`;
  const audit = await management.audit(format, { requireRestored: false });
  if (!audit.startup) throw new Error("Dedicated psmux management has not been initialized");
  const managed: ManagedSession[] = [];
  const ownership: { peer: WindowsLifecyclePeer; session: ManagedSession }[] = [];
  const pids: number[] = [];
  const activeIds = new Set<string>();
  const entries = audit.panes.flatMap(({ peer, rows }) => {
    const sessions = new Map<string, ManagedSession>();
    const panes = rows.flatMap((row) => {
      const fields = row.split("\t");
      const [
        paneId,
        sessionId,
        name,
        metadata,
        pid,
        dead,
        ,
        ,
        id,
        temporary,
        cwd,
        launch,
        role,
        right,
        state,
        owner,
        blocker,
        inheritedRight,
      ] = fields;
      const hasValidOwner = Boolean(id && SESSION_ID_PATTERN.test(id) && isAbsolute(cwd ?? ""));
      if (
        fields.length !== (requireUniqueOwners ? 17 : 18) ||
        !/^%\d+$/.test(paneId ?? "") ||
        !sessionId ||
        name !== peer.name ||
        !["0", "1"].includes(dead ?? "") ||
        (requireUniqueOwners && ((id && !hasValidOwner) || (temporary && temporary !== id)))
      )
        throw new Error(`Invalid Windows pi-mux lifecycle inventory in ${peer.name}`);
      if (id && hasValidOwner) {
        const candidate = { id, cwd: cwd!, session: sessionId, temporary: Boolean(temporary) };
        const key = JSON.stringify(candidate);
        if (requireUniqueOwners && sessions.size && !sessions.has(key))
          throw new Error(`Conflicting Windows conversation ownership in ${peer.name}`);
        sessions.set(key, candidate);
      }
      if (dead !== "0") return [];
      if (!/^[1-9]\d*$/.test(pid ?? ""))
        throw new Error(`Cannot identify a live pane process in ${peer.name}`);
      pids.push(Number(pid));
      const [pane] = metadata ? parseLivePaneRows(fields.slice(0, 8).join("\t"), "list") : [];
      if (metadata) {
        if (!pane || (requireUniqueOwners && activeIds.has(pane.id.toLowerCase())))
          throw new Error(`Cannot uniquely identify Windows pi in ${peer.name}`);
        activeIds.add(pane.id.toLowerCase());
        pids.push(pane.pid);
      }
      return [
        {
          peer,
          paneId: paneId!,
          panePid: Number(pid),
          pi: pane,
          temporary: temporary === (pane?.id ?? id) && Boolean(temporary),
          observedId: id!,
          observedTemporary: temporary!,
          observedCwd: cwd!,
          inheritedRight: inheritedRight ?? "",
          launch,
          role,
          right,
          state,
          owner,
          blocker,
        },
      ];
    });
    for (const session of sessions.values()) {
      managed.push(session);
      ownership.push({ peer, session });
    }
    const unresolved = [...sessions.values()].some(
      ({ id }) => !panes.some(({ pi }) => pi?.id === id),
    );
    const dispatchUnpublished =
      panes.some(({ role }) => role === "pi") && !panes.some(({ pi }) => pi);
    return panes.map((pane) => ({ ...pane, unresolved: unresolved || dispatchUnpublished }));
  });
  if (
    requireUniqueOwners &&
    new Set(managed.map(({ id }) => id.toLowerCase())).size !== managed.length
  )
    throw new Error("Multiple Windows psmux sessions own the same conversation");
  return { ...audit, startup: audit.startup, managed, ownership, pids, entries };
}

export type WindowsLifecycleAudit = Awaited<ReturnType<typeof auditWindowsLifecycle>>;

export type WindowsLifecycleEntry = WindowsLifecycleAudit["entries"][number];

export type WindowsLifecyclePeer = PsmuxPeer;

export function startingConversationId(entry: WindowsLifecycleEntry): string | undefined {
  if (entry.pi || !entry.launch) return;
  let record: unknown;
  try {
    record = JSON.parse(entry.launch);
  } catch {
    return;
  }
  if (!isRecord(record) || typeof record.id !== "string" || !SESSION_ID_PATTERN.test(record.id))
    return;
  const token = launchRecordToken(entry.launch);
  return token && matchesLaunch(entry.launch, record.id, entry.panePid, token)
    ? record.id
    : undefined;
}

export function windowsPublishedState(
  config: Pick<TmuxConfig, "socket">,
  entry: WindowsLifecycleEntry,
) {
  const { pi, peer, paneId, launch, state, owner, blocker } = entry;
  if (!pi || blocker || !owner) return null;
  const phase = parseSessionState(state, pi.id);
  if (!phase) return null;
  try {
    const raw: unknown = JSON.parse(owner);
    if (!isRecord(raw) || raw.id !== pi.id) return null;
    const source = parseSource(raw);
    const metadata = JSON.parse(Buffer.from(pi.metadata, "base64").toString("utf8"));
    return source.socket === config.socket &&
      String(source.serverPid) === peer.identity.split(":")[0] &&
      source.pane === paneId &&
      source.pid === pi.pid &&
      source.token === metadata.token &&
      (!launch || matchesLaunch(launch, pi.id, pi.panePid, source.token))
      ? phase
      : null;
  } catch {
    return null;
  }
}

export function windowsRestartReadiness(
  config: Pick<TmuxConfig, "socket">,
  audit: WindowsLifecycleAudit,
  launchesOutsidePanes: readonly SpawnedRight[] = [],
): RestartReadiness {
  const startingEntries = new Set<WindowsLifecycleEntry>();
  let unassigned = 0;
  for (const { token, basis, completed, keys } of launchesOutsidePanes) {
    const matches = audit.entries.filter((entry) => entry.right === token);
    const entry =
      matches.length === 1 && basis.instance === audit.basis.instance ? matches[0] : undefined;
    if (!entry) {
      unassigned++;
      continue;
    }
    if (!completed || !entry.pi || !keys.includes(conversationLaunchKey(entry.pi.id))) {
      startingEntries.add(entry);
    }
  }

  const readiness: RestartReadiness = { busy: [], total: 0 };
  for (const entry of audit.entries) {
    const { pi, observedId, blocker } = entry;
    if (!pi && !entry.unresolved && !entry.launch && !entry.right) continue;
    readiness.total++;
    const starting = startingConversationId(entry);
    const requestPiDrained =
      pi !== undefined &&
      launchHasInitialRequest(entry.launch, pi) &&
      pi.reloadReadiness === "drained";
    const state = blocker
      ? "blocked"
      : startingEntries.has(entry) ||
          (pi?.startup === "accepted" && !requestPiDrained) ||
          (starting && (!observedId || starting === observedId))
        ? "startup"
        : (windowsPublishedState(config, entry) ?? "unpublished");
    if (state !== "waiting-user")
      readiness.busy.push({ id: pi?.id ?? (observedId || starting || ""), state });
  }
  readiness.total += unassigned;
  for (let i = 0; i < unassigned; i++) readiness.busy.push({ id: "", state: "startup" });
  return readiness;
}
