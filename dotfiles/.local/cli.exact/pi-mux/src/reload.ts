import { statSync } from "node:fs";
import type { Config } from "./configuration";
import { findSession, piLaunch, targetOf } from "./launch-session";
import { withLock } from "./locks";
import { findMux, launchMux, type MuxClient } from "./mux-client";
import type { MuxSession } from "./mux-protocol";
import { canStop } from "./mux-runtime";
import { restoreResult, saveInventory } from "./restoration";
import { readSnapshot } from "./restore-state";
import { ensureScheduler } from "./scheduler-worker";
import { errorMessage, POLL_INTERVAL_MS, STARTUP_TIMEOUT_MS } from "./session-model";

type Pending = { original: MuxSession; replacement?: MuxSession; deadline?: number };

export async function reloadSessions(config: Config, id?: string): Promise<number> {
  using client = await findMux(config.socket);
  if (client) return await reloadLive(config, client, id);
  if (id) throw new Error(`No running pi session: ${id}`);
  await ensureScheduler(config);
  return await withLock(config, async () => {
    using current = await findMux(config.socket);
    if (current) throw new Error("Dedicated server changed before restore");
    using server = await launchMux(config.socket);
    return await restoreResult(config, server);
  });
}

async function reloadLive(config: Config, client: MuxClient, id?: string) {
  const first = await client.call({ op: "inventory" });
  const targets = id ? first.sessions.filter((s) => s.id === id) : first.sessions;
  if (id && !targets.length) throw new Error(`No running pi session: ${id}`);
  const pending = new Map<string, Pending>(targets.map((original) => [original.id, { original }]));
  let failed = false;
  await client.call({ op: "waiting", targets: targets.map(targetOf) });
  while (pending.size) {
    const inventory = await client.call({ op: "inventory" });
    let changed = false;
    for (const [sessionId, item] of pending) {
      try {
        const current = findSession(inventory, sessionId);
        if (!current || current.instanceId !== item.original.instanceId)
          throw new Error("Original session is gone");
        if (current.cwd !== item.original.cwd) throw new Error("Working directory changed");
        if (item.replacement) {
          if (current.token !== item.replacement.token || current.stopping)
            throw new Error("Replacement exited or changed");
          if (current.metadata?.startup !== "ready") {
            if (Date.now() >= item.deadline!)
              throw new Error("Timed out waiting for replacement metadata");
            continue;
          }
          await client.call({ op: "published", target: targetOf(current) });
        } else {
          if (current.reloadStatus === "reloading") continue;
          if (current.token === item.original.token && !item.original.previous) {
            if (current.metadata?.startup === "ready" && !current.metadata.reloadReadiness)
              throw new Error("Pi does not report startup input readiness");
            if (!canStop(current) || current.metadata?.reloadReadiness !== "drained") continue;
            const replacement = await replace(config, client, current);
            if (replacement) {
              item.replacement = replacement;
              item.deadline = Date.now() + STARTUP_TIMEOUT_MS;
            }
            continue;
          }
          if (!current.reloadedAt) throw new Error("Cannot confirm concurrent replacement");
        }
        console.log(`reloaded ${sessionId}`);
      } catch (error) {
        failed = true;
        console.error(`pi-mux: reload ${sessionId}: ${errorMessage(error)}`);
      }
      pending.delete(sessionId);
      changed = true;
    }
    if (changed) {
      const targets = [...pending.values()].map((item) =>
        targetOf(item.replacement ?? item.original),
      );
      await client.call({ op: "waiting", targets });
    }
    if (pending.size) await Bun.sleep(POLL_INTERVAL_MS);
  }
  return failed ? 2 : 0;
}

async function replace(config: Config, client: MuxClient, target: MuxSession) {
  return await withLock(config, async () => {
    const inventory = await client.call({ op: "inventory" });
    const current = findSession(inventory, target.id);
    if (
      !current ||
      current.token !== target.token ||
      current.reloadStatus === "reloading" ||
      !canStop(current)
    )
      return;
    const { id, cwd, metadata } = current;
    if (!metadata || metadata.reloadReadiness !== "drained") return;
    if (readSnapshot(config)?.sessions.some((entry) => entry.id === id && entry.cwd !== cwd))
      throw new Error("Snapshot working directory differs from pi");
    saveInventory(config, inventory);
    const file = statSync(metadata.file, { throwIfNoEntry: false }) ? metadata.file : undefined;
    const { command, env } = piLaunch(config, { id, cwd, file });
    return await client.call({
      op: "replace",
      target: targetOf(current),
      launch: { command, env, file },
    });
  });
}
