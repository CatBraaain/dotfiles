import type { Config } from "./configuration";
import { findSession, piLaunch, requireSessionDirectory, waitForSession } from "./launch-session";
import { LockBusyError, withLock } from "./locks";
import { findMux, type MuxClient } from "./mux-client";
import { MuxError, type Inventory, type MuxSession } from "./mux-protocol";
import type { ServerHooks } from "./mux-runtime";
import {
  readSnapshot,
  writeSnapshot,
  uniqueCandidates,
  SnapshotReadError,
  type RestoreState,
} from "./restore-state";
import { createRestoreLookup } from "./saved-sessions";
import { errorMessage, POLL_INTERVAL_MS, type Candidate } from "./session-model";

const MAX_RESTORE_READY_WAITS = 2;

export type RestorePlanEntry =
  | { id: string; cwd: string; action: "keep"; state: "running" | "starting" }
  | { id: string; cwd: string; action: "start"; file: string }
  | { id: string; cwd: string; action: "remove"; reason: string }
  | { id: string; cwd: string; action: "fail"; reason: string };

export function restorePlanJson(entries: RestorePlanEntry[]) {
  return entries.map((entry) =>
    entry.action === "keep" ? { id: entry.id, cwd: entry.cwd, action: entry.action } : entry,
  );
}

export async function planRestore(config: Config): Promise<RestorePlanEntry[]> {
  const candidates = uniqueCandidates(readSnapshot(config)?.sessions ?? []);
  using client = await findMux(config.socket);
  const inventory = await client?.call({ op: "inventory" });
  const lookup = createRestoreLookup(config, "plan");
  const entries: RestorePlanEntry[] = [];
  for (const candidate of candidates)
    entries.push(await planCandidate(lookup, candidate, inventory));
  return entries;
}

async function planCandidate(
  lookup: ReturnType<typeof createRestoreLookup>,
  candidate: Candidate,
  inventory?: Inventory,
): Promise<RestorePlanEntry> {
  const { id, cwd } = candidate;
  try {
    if (inventory?.sessions.some((session) => session.id === id && session.temporary))
      return { ...candidate, action: "remove", reason: "temporary session" };
    const saved = await lookup(id);
    if (!saved) return { ...candidate, action: "remove", reason: "saved conversation not found" };
    if (saved.cwd !== cwd)
      throw new Error(`Saved working directory differs from snapshot: ${saved.cwd}`);
    const current = inventory && findSession(inventory, id);
    if (current) {
      if (current.cwd !== cwd)
        throw new Error(`Conflicting working directories for conversation ${id}`);
      if (current.metadata?.startup === "accepted")
        throw new Error("Running pi has not confirmed initialization completion");
      return { ...candidate, action: "keep", state: current.metadata ? "running" : "starting" };
    }
    requireSessionDirectory(cwd);
    return { ...candidate, action: "start", file: saved.file };
  } catch (error) {
    return { ...candidate, action: "fail", reason: errorMessage(error) };
  }
}

export async function restoreSessions(
  config: Config,
  client: MuxClient,
  temporaryTarget?: string,
): Promise<number> {
  const previous = readSnapshot(config);
  const candidates = uniqueCandidates(previous?.sessions ?? []);
  await client.call({ op: "restore", restoring: candidates, restored: false });
  writeSnapshot(config, {
    version: 1,
    generation: client.generation,
    cwds: previous?.cwds ?? [],
    sessions: candidates,
  });
  let failures = 0;
  const pending = new Map<string, Promise<{ id: string; error?: string }>>();
  function report(id: string, reason: string) {
    console.error(`pi-mux: restore ${id}: ${reason}`);
    failures++;
  }
  async function finishNext() {
    const { id, error } = await Promise.race(pending.values());
    pending.delete(id);
    if (error !== undefined) report(id, error);
    else await client.call({ op: "finishRestore", ids: [id] });
  }
  const lookup = createRestoreLookup(config, candidates.length > 1 ? "restore" : "plan");
  for (const candidate of candidates) {
    const { id, cwd } = candidate;
    if (id === temporaryTarget) continue;
    if (pending.size >= MAX_RESTORE_READY_WAITS) await finishNext();
    const inventory = await client.call({ op: "inventory" });
    const plan = await planCandidate(lookup, candidate, inventory);
    if (plan.action === "fail") {
      report(id, plan.reason);
      continue;
    }
    if (plan.action === "remove" || (plan.action === "keep" && plan.state === "running")) {
      if (plan.action === "remove" && plan.reason !== "temporary session")
        console.error(`pi-mux: restore ${id}: ${plan.reason}; removed`);
      await client.call({ op: "finishRestore", ids: [id] });
      continue;
    }
    try {
      const target =
        plan.action === "start"
          ? await client.call({
              op: "start",
              launch: piLaunch(config, { id, cwd, file: plan.file }),
            })
          : findSession(inventory, id)!;
      pending.set(
        id,
        waitForSession(client, target).then(
          () => ({ id }),
          (error: unknown) => ({ id, error: errorMessage(error) }),
        ),
      );
    } catch (error) {
      report(id, errorMessage(error));
    }
  }
  while (pending.size) await finishNext();
  await client.call({ op: "finishRestore", ids: [], completed: true });
  saveInventory(config, await client.call({ op: "inventory" }));
  return failures ? 2 : 0;
}

export async function restoreResult(config: Config, client: MuxClient): Promise<number> {
  try {
    return await restoreSessions(config, client);
  } catch (error) {
    console.error(`pi-mux: restore failed: ${errorMessage(error)}`);
    return 2;
  }
}

export function saveInventory(config: Config, inventory: Inventory): void {
  const previous = readSnapshot(config);
  const { generation, sessions, restoring, deferred } = inventory;
  if (
    previous?.generation &&
    previous.generation !== generation &&
    previous.generation !== deferred?.generation
  )
    throw new Error("Snapshot belongs to another server generation");
  const temporary = new Set(sessions.filter((s) => s.temporary).map((s) => s.id));
  const deferredIds = new Set(deferred?.ids);
  const retained = [
    ...(previous?.sessions ?? []).filter((c) => deferredIds.has(c.id)),
    ...restoring,
  ];
  const active = sessions.filter((s) => !s.temporary).map(({ id, cwd }) => ({ id, cwd }));
  const candidates = uniqueCandidates([...retained.filter((c) => !temporary.has(c.id)), ...active]);
  const cwds = [...new Set([...(previous?.cwds ?? []), ...sessions.map((s) => s.cwd)])];
  writeSnapshot(config, { version: 1, generation, cwds, sessions: candidates });
}

export function serverHooks(config: Config): ServerHooks {
  let scheduled = false;
  const hooks: ServerHooks = {
    deferred: deferredSnapshot(config),
    async snapshot(generation, runtime) {
      if (scheduled || runtime.stopping) return;
      scheduled = true;
      const timer = setTimeout(() => {
        scheduled = false;
        if (runtime.stopping) return;
        void withLock(
          config,
          async () => {
            if (!runtime.stopping) saveInventory(config, runtime.inventory());
          },
          "try",
        ).catch((error: unknown) => {
          if (error instanceof LockBusyError) void hooks.snapshot!(generation, runtime);
          else console.error(`pi-mux: snapshot: ${errorMessage(error)}`);
        });
      }, POLL_INTERVAL_MS);
      timer.unref();
    },
    async repair(generation, session, runtime) {
      if (!session.temporary && enrolled(readSnapshot(config), generation, session)) return;
      try {
        await withLock(
          config,
          async () => {
            if (runtime.stopping) throw new Error("Dedicated server is stopping");
            const current = runtime.current(session).session;
            current.temporary = false;
            saveInventory(config, runtime.inventory());
          },
          "try",
        );
      } catch (error) {
        if (error instanceof LockBusyError) throw new MuxError(error.message, 75);
        throw error;
      }
    },
  };
  return hooks;
}

function deferredSnapshot(config: Config): Inventory["deferred"] {
  try {
    const previous = readSnapshot(config);
    if (previous)
      return { generation: previous.generation, ids: previous.sessions.map((c) => c.id) };
  } catch (error) {
    if (!(error instanceof SnapshotReadError)) throw error;
    console.error(`pi-mux: ${error.message}`);
  }
}

function enrolled(previous: RestoreState | undefined, generation: string, session: MuxSession) {
  return (
    previous?.generation === generation &&
    previous.sessions.some((c) => c.id === session.id && c.cwd === session.cwd)
  );
}
