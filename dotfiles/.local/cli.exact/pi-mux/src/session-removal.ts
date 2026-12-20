import type { Config } from "./configuration";
import { findSession, targetOf } from "./launch-session";
import { findMux, type MuxClient } from "./mux-client";
import type { MuxSession } from "./mux-protocol";
import { readSnapshot, writeSnapshot } from "./restore-state";
import { remainingWorktrees } from "./saved-sessions";
import { errorMessage } from "./session-model";

export async function closeSession(
  config: Config,
  id: string,
  ifTemporary: boolean,
  force: boolean,
): Promise<void> {
  try {
    if (!ifTemporary && !force) {
      const remaining = await remainingWorktrees(config, id);
      if (remaining.length)
        throw new Error(`Worktrees remain: ${remaining.join(", ")} (use --force to close anyway)`);
    }
    using client = await findMux(config.socket);
    const target = client && findSession(await client.call({ op: "inventory" }), id);
    if (ifTemporary && (!target?.temporary || target.displayed)) return;

    const previous = readSnapshot(config);
    if (client) {
      if (target && !(await stopSession(client, target, ifTemporary))) return;
      await client.call({ op: "finishRestore", ids: [id] });
    }
    if (previous?.sessions.some((s) => s.id === id)) {
      writeSnapshot(config, {
        ...previous,
        sessions: previous.sessions.filter((s) => s.id !== id),
      });
    }
  } catch (error) {
    throw new Error(`Cannot close session ${id}: ${errorMessage(error)}`);
  }
}

async function stopSession(client: MuxClient, session: MuxSession, ifTemporary = false) {
  const closed = await client.call({ op: "close", target: targetOf(session), ifTemporary });
  if (closed && findSession(await client.call({ op: "inventory" }), session.id))
    throw new Error(`Cannot confirm pi exit: ${session.id}`);
  return closed;
}

export async function unregisterWorkspace(config: Config, cwd: string): Promise<void> {
  const previous = readSnapshot(config);
  using client = await findMux(config.socket);
  if (client) {
    const { sessions, restoring } = await client.call({ op: "inventory" });
    for (const session of sessions) if (session.cwd === cwd) await stopSession(client, session);
    const ids = restoring.filter((c) => c.cwd === cwd).map((c) => c.id);
    await client.call({ op: "finishRestore", ids });
  }
  if (previous?.cwds.includes(cwd)) {
    writeSnapshot(config, {
      ...previous,
      cwds: previous.cwds.filter((dir) => dir !== cwd),
      sessions: previous.sessions.filter((c) => c.cwd !== cwd),
    });
  }
}
