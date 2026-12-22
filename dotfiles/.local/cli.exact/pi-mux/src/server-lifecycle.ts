import type { Operation } from "./cli-arguments";
import type { Config } from "./configuration";
import { targetOf } from "./launch-session";
import { withLock } from "./locks";
import { findMux, launchMux } from "./mux-client";
import type { MuxSession } from "./mux-protocol";
import { canStop } from "./mux-runtime";
import { RestartWaitStatus, type BusyPi } from "./restart-wait-status";
import { restoreResult, saveInventory } from "./restoration";
import { readSnapshot, writeSnapshot } from "./restore-state";
import { confirmedMissingSessionIds } from "./saved-sessions";
import { errorMessage, POLL_INTERVAL_MS } from "./session-model";

type ServerOperation = Extract<Operation, { kind: "stop" | "restart" }>;

export async function serverLifecycle(config: Config, operation: ServerOperation): Promise<number> {
  const status = new RestartWaitStatus(operation.kind);
  let generation: string | undefined;
  try {
    while (true) {
      const result = await withLock(config, async () => {
        using client = await findMux(config.socket);
        if (generation && client?.generation !== generation)
          throw new Error("Dedicated server changed while waiting to stop");
        let browserStatus = 0;
        if (client) {
          generation = client.generation;
          const inventory = await client.call({ op: "inventory" });
          const { sessions } = inventory;
          if (!operation.force) {
            const busy = sessions.filter((s) => !canStop(s)).map(waitReason);
            if (status.report({ busy, total: sessions.length })) return;
          }
          saveInventory(config, inventory);
          const stopped = await client.call({
            op: "shutdown",
            targets: sessions.map(targetOf),
            force: operation.force,
          });
          if (!stopped) return;
          status.done();
          if (operation.kind === "stop")
            await pruneStoppedEmptySessions(config, generation, sessions);
          browserStatus = await stopSharedBrowser(config);
        }
        if (operation.kind === "stop") return browserStatus;
        using replacement = await launchMux(config.socket);
        return (await restoreResult(config, replacement)) || browserStatus;
      });
      if (result !== undefined) return result;
      await Bun.sleep(POLL_INTERVAL_MS);
    }
  } finally {
    status.done();
  }
}

function waitReason(session: MuxSession): BusyPi {
  const { id, blocked, metadata, launchRequest, state } = session;
  if (blocked) return { id, state: "blocked" };
  if (metadata?.startup !== "ready" || (launchRequest && metadata.reloadReadiness !== "drained"))
    return { id, state: "startup" };
  if (state === "running" || state === "compacting" || state === "waiting-approval")
    return { id, state };
  return { id, state: "unpublished" };
}

async function pruneStoppedEmptySessions(
  config: Config,
  generation: string,
  sessions: MuxSession[],
) {
  const ready = sessions.flatMap((s) =>
    s.metadata?.startup === "ready" && !s.temporary
      ? [{ id: s.id, cwd: s.cwd, file: s.metadata.file }]
      : [],
  );
  if (!ready.length) return;
  const snapshot = readSnapshot(config);
  if (snapshot?.generation !== generation) return;
  const missing = await confirmedMissingSessionIds(config, ready).catch(() => new Set<string>());
  if (missing.size)
    writeSnapshot(config, {
      ...snapshot,
      sessions: snapshot.sessions.filter((s) => !missing.has(s.id)),
    });
}

async function stopSharedBrowser(config: Config): Promise<number> {
  try {
    const child = Bun.spawn(
      [
        "uvx",
        "--from",
        "git+https://github.com/CatBraaain/stealthweb",
        "stealthweb",
        "server",
        "stop",
      ],
      { env: config.env, stdin: "ignore", stdout: "ignore", stderr: "inherit" },
    );
    const exitCode = await child.exited;
    if (!child.signalCode && exitCode === 0) return 0;
    const reason = child.signalCode ?? `exit code ${exitCode}`;
    console.error(`pi-mux: stealthweb server stop failed with ${reason}`);
  } catch (error) {
    console.error(`pi-mux: cannot run stealthweb server stop via uvx: ${errorMessage(error)}`);
  }
  return 1;
}
