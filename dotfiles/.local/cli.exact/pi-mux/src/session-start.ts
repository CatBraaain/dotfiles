import { statSync, realpathSync } from "node:fs";
import type { Operation } from "./cli-arguments";
import { type Config, prepareDirectory } from "./configuration";
import {
  findSession,
  newConversation,
  piLaunch,
  resolveOpen,
  targetOf,
  waitForSession,
  type StartedSession,
} from "./launch-session";
import { withLock } from "./locks";
import { attachMux, connectMux, startMux, type Attachment, type MuxClient } from "./mux-client";
import type { MuxSession } from "./mux-protocol";
import { restoreResult, restoreSessions, saveInventory } from "./restoration";
import { SnapshotReadError } from "./restore-state";
import { configuredSessionRoot, findExactSaved } from "./saved-sessions";
import { errorMessage } from "./session-model";

type SessionStartOperation = Extract<
  Operation,
  { kind: "new" | "open" | "restore" | "open-exact" }
>;

export async function startSession(
  config: Config,
  operation: SessionStartOperation,
): Promise<number> {
  let attachment: Attachment | undefined;
  async function attach(client: MuxClient, target: MuxSession) {
    attachment = await attachMux(config.socket, client.generation, targetOf(target));
  }
  try {
    const result = await withLock(
      config,
      async () => {
        if (operation.kind === "restore") {
          using client = await startMux(config.socket);
          return await restoreResult(config, client);
        }
        if (operation.kind === "open-exact") {
          using client = await connectMux(config.socket);
          return await openExact(config, client, operation.id, operation.file);
        }
        const early =
          operation.kind === "new" &&
          operation.request === undefined &&
          !operation.detached &&
          operation.clientPid === undefined;
        using client = await startMux(config.socket);
        const target = await secureSession(config, client, operation, early ? attach : undefined);
        if (
          !operation.detached &&
          !(operation.kind === "new" && operation.clientPid !== undefined) &&
          !attachment
        )
          await attach(client, target);
        return target;
      },
      operation.kind === "open-exact" ? "try" : "wait",
    );
    if (typeof result === "number") return result;
    if (!attachment) {
      console.log(
        `Pi session ${result.id}\nAttach with: pi-mux open ${result.temporary ? "--temporary " : ""}${result.id}`,
      );
      return 0;
    }
  } catch (error) {
    await attachment?.disconnect();
    throw error;
  }
  return await attachment.wait();
}

export async function startDetachedSession(
  config: Config,
  {
    cwd,
    request,
    signal,
    canLaunch,
  }: { cwd: string; request: string; signal: AbortSignal; canLaunch: () => boolean },
) {
  prepareDirectory(config.stateDirectory);
  return await withLock(config, async () => {
    if (signal.aborted || !canLaunch()) return;
    using client = await startMux(config.socket);
    const target = await secureSession(config, client, {
      kind: "new",
      cwd,
      request,
      detached: true,
    });
    return { ...target, generation: client.generation };
  });
}

async function secureSession(
  config: Config,
  client: MuxClient,
  operation: Extract<Operation, { kind: "new" | "open" }>,
  onCreated?: (client: MuxClient, target: MuxSession) => Promise<void>,
): Promise<StartedSession> {
  const inventory = await client.call({ op: "inventory" });
  let temporaryTarget: string | undefined;
  if (operation.kind === "open" && operation.temporary && !inventory.restored) {
    const resolved = await resolveOpen(config, inventory, operation.id);
    if (!resolved.running) temporaryTarget = operation.id;
  }
  if (!inventory.restored) {
    try {
      await restoreSessions(config, client, temporaryTarget);
    } catch (error) {
      if (!(error instanceof SnapshotReadError)) throw error;
    }
  }
  const current = await client.call({ op: "inventory" });
  let target: MuxSession;
  if (operation.kind === "open") {
    const { running, candidate } = await resolveOpen(config, current, operation.id);
    target =
      running ??
      (await client.call({
        op: "start",
        launch: piLaunch(config, { ...candidate!, temporary: operation.temporary }),
      }));
  } else {
    const cwd = realpathSync(operation.cwd ?? process.cwd());
    await configuredSessionRoot(config, cwd);
    const { request, max, groupId } = operation;
    let warm =
      request === undefined
        ? current.sessions.find(
            (s) =>
              s.warm &&
              !s.stopping &&
              s.cwd === cwd &&
              (!s.metadata || !statSync(s.metadata.file, { throwIfNoEntry: false })),
          )
        : undefined;
    if (warm && !warm.metadata) {
      const ready = await waitForSession(client, warm);
      warm = statSync(ready.metadata.file, { throwIfNoEntry: false }) ? undefined : ready;
    }
    if (warm) target = warm;
    else {
      target = await client.call({
        op: "start",
        launch: piLaunch(config, {
          ...newConversation(cwd),
          request,
          max,
          groupId,
          warm: request === undefined,
        }),
      });
      if (onCreated) await onCreated(client, target);
    }
  }
  const required = target.launchRequest ? "accepted" : "ready";
  const started = await waitForSession(client, target, required);
  if (operation.kind === "open" && !operation.temporary && started.temporary) {
    await client.call({ op: "promote", target: targetOf(started) });
    started.temporary = false;
  }
  await updateRecord(config, client, started);
  if (operation.kind === "new" && operation.clientPid !== undefined)
    await client.call({ op: "switch", target: targetOf(started), clientPid: operation.clientPid });
  return started;
}

async function openExact(config: Config, client: MuxClient, id: string, file: string) {
  const inventory = await client.call({ op: "inventory" });
  if (!inventory.restored) throw new Error("Dedicated server has not completed startup restore");
  if (inventory.restoring.some((candidate) => candidate.id === id))
    throw new Error(`Cannot confirm the exact file of a restoring session: ${id}`);
  const saved = await findExactSaved(config, id, file);
  const running = findSession(inventory, id);
  if (running && running.metadata?.startup !== "ready")
    throw new Error(`Cannot confirm the exact file of a starting session: ${id}`);
  const target = running ?? (await client.call({ op: "start", launch: piLaunch(config, saved) }));
  const started = await waitForSession(client, target);
  if (started.metadata.file !== saved.file || started.metadata.cwd !== saved.cwd)
    throw new Error(`Running session does not match the expected file and cwd: ${id}`);
  await findExactSaved(config, id, file);
  await updateRecord(config, client, started);
  return started;
}

async function updateRecord(config: Config, client: MuxClient, target: StartedSession) {
  try {
    const inventory = await client.call({ op: "inventory" });
    if (findSession(inventory, target.id)?.token !== target.token)
      throw new Error("Pi exited or changed during startup");
    saveInventory(config, inventory);
  } catch (error) {
    if (!(error instanceof SnapshotReadError))
      throw new Error(`Cannot update session ${target.id}: ${errorMessage(error)}`);
    console.error(`pi-mux: workspace registration deferred: ${errorMessage(error)}`);
  }
}
