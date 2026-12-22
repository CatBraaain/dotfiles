import { realpathSync, statSync } from "node:fs";
import { parseOperation } from "./cli-arguments";
import { configuration, prepareDirectory, resolveAgentDirectory } from "./configuration";
import { inspect, resolveDispatchTarget } from "./dispatch-lifecycle";
import { archiveStaleSessions, compactArchives } from "./gc";
import { HistorySummaryCache } from "./history-summary";
import {
  mergeSessionLists,
  renderActiveTable,
  renderHistoryTable,
  renderRestorePlanTable,
  renderTable,
  renderUnifiedTable,
} from "./list-output";
import { LockBusyError, withLock } from "./locks";
import { connectMux, findMux } from "./mux-client";
import { SERVER_COMMAND } from "./mux-protocol";
import { runMuxServer } from "./mux-server";
import { reloadSessions } from "./reload";
import { planRestore, restorePlanJson, saveInventory, serverHooks } from "./restoration";
import { registerWorkspaces } from "./restore-state";
import { historySessions, readSessionMetadata } from "./saved-sessions";
import {
  ensureScheduler,
  runSchedulerWorker,
  SCHEDULER_WORKER_COMMAND,
  stopSchedulerThen,
} from "./scheduler-worker";
import { serverLifecycle } from "./server-lifecycle";
import { listWorkspaces } from "./session-list";
import { controlSession } from "./session-message";
import { readViewTarget, sessionMetadata } from "./session-metadata";
import { errorMessage } from "./session-model";
import { closeSession, unregisterWorkspace } from "./session-removal";
import { startSession } from "./session-start";
import { getWorktreeSnapshot } from "./worktree-snapshot";

export { parseOperation };
export { firstInputDirectory } from "./launch-session";
export type { Source as StateSource } from "./mux-protocol";

export async function main(argv = process.argv.slice(2)): Promise<number> {
  try {
    if (argv[0] === SERVER_COMMAND && argv.length === 2) {
      const config = configuration();
      if (config.socket !== argv[1])
        throw new Error("Dedicated server socket does not match configuration");
      prepareDirectory(config.stateDirectory);
      await runMuxServer(config.socket, serverHooks(config));
      return 0;
    }
    if (argv[0] === SCHEDULER_WORKER_COMMAND && argv.length === 2) {
      await runSchedulerWorker(configuration(), argv[1]!);
      return 0;
    }
    const operation = parseOperation(argv);
    if (operation.kind === "help") {
      console.log(`Usage:
  pi-mux
  pi-mux -h | --help
  pi-mux new [--detached] [--max] [--client-pid <pid>] [--cwd <absolute-cwd>] [--group-id <group-id>] [initial-request]
  pi-mux open [--temporary] [--detached] <session-id>
  pi-mux open --detached --expect-file <absolute-jsonl-path> <session-id>
  pi-mux inspect <session-id>
  pi-mux inspect --paths
  pi-mux metadata <session-id>
  pi-mux state <session-id> <state> --source <JSON> --title <JSON>
  pi-mux state <session-id> --clear --source <JSON>
  pi-mux state <session-id> --send-delay <JSON> --source <JSON>
  pi-mux send [--wait <seconds>] <session-id> <text...>
  pi-mux close [--if-temporary | --force] <session-id>
  pi-mux list [--json]
  pi-mux list --active [--json]
  pi-mux list --all [--cwd <absolute-cwd>] [--json]
  pi-mux list --displayed [--client-pid <pid>] [--json]
  pi-mux gc [--exclude <session-id>]... [--json]
  pi-mux compact-archives [--dry-run]
  pi-mux switch <session-id> [--client-pid <pid>]
  pi-mux workspace register <cwd>
  pi-mux workspace unregister <cwd>
  pi-mux snapshot [server-generation]
  pi-mux restore
  pi-mux restore --dry-run [--json]
  pi-mux stop [--force]
  pi-mux reload [<session-id>]
  pi-mux restart [--force]`);
      return 0;
    }
    if (operation.kind === "new") {
      const origin = process.env.PI_MUX_AGENT_ORIGIN;
      if (origin !== undefined && origin !== "machine")
        throw new Error("PI_MUX_AGENT_ORIGIN must be machine");
      if (origin === "machine" && operation.request === undefined)
        throw new Error("PI_MUX_AGENT_ORIGIN=machine requires an initial request");
    }
    if (operation.kind === "worktree-snapshot") {
      console.log(JSON.stringify(getWorktreeSnapshot(operation.request)));
      return 0;
    }
    if (operation.kind === "metadata") {
      const { id, viewFile } = operation;
      if (viewFile !== undefined) {
        console.log(JSON.stringify(await readViewTarget(id, realpathSync(viewFile))));
      } else {
        const config = { agentDir: resolveAgentDirectory(), env: process.env };
        const history = await readSessionMetadata(config, id);
        console.log(JSON.stringify(sessionMetadata(id, history.summary)));
      }
      return 0;
    }

    if (operation.kind === "new" && operation.cwd !== undefined) {
      if (!statSync(operation.cwd).isDirectory())
        throw new Error(`Workspace is not a directory: ${operation.cwd}`);
      process.chdir(operation.cwd);
    }
    const config = configuration();
    if (operation.kind === "inspect-paths") {
      console.log(JSON.stringify({ socket: config.socket }));
      return 0;
    }
    if (operation.kind === "inspect-dispatch-target") {
      console.log(JSON.stringify(resolveDispatchTarget(config)));
      return 0;
    }
    if (operation.kind === "inspect" || "socket" in operation) {
      const result = await inspect(config, operation);
      if (result !== undefined) console.log(JSON.stringify(result));
      return 0;
    }
    if (
      operation.kind === "record-view" ||
      operation.kind === "state" ||
      operation.kind === "switch" ||
      operation.kind === "send"
    )
      return await controlSession(config, operation);
    if (operation.kind === "list" && operation.scope === "saved") {
      const summaries = new HistorySummaryCache();
      const { entries } = await historySessions(config, summaries, {
        scope: "history",
        cwd: operation.cwd,
      });
      summaries.flush();
      console.log(operation.json ? JSON.stringify(entries) : renderHistoryTable(entries));
      return 0;
    }
    if (operation.kind === "list") {
      if (operation.scope === "displayed") {
        using client = await findMux(config.socket);
        const sessions =
          (await client?.call({ op: "displayed", clientPid: operation.clientPid })) ?? [];
        console.log(
          operation.json
            ? JSON.stringify(sessions)
            : renderTable(
                ["CLIENT PID", "WORKSPACE", "SESSION ID", "TARGET", "FILE"],
                sessions.map(({ clientPid, cwd, id, target, file }) => [
                  String(clientPid),
                  cwd,
                  id,
                  target,
                  file,
                ]),
              ),
        );
        return 0;
      }
      const summaries = new HistorySummaryCache();
      const active = await listWorkspaces(
        config,
        summaries,
        operation.scope === "active" && operation.json ? "include-reload" : "omit-reload",
      );
      if (operation.scope === "active") {
        if (operation.json) {
          for (const { sessions } of active)
            for (const row of sessions) {
              const groupId = summaries.resolveGroupId(row.file, row.id);
              if (groupId !== undefined) row.groupId = groupId;
            }
        }
        summaries.flush();
        console.log(operation.json ? JSON.stringify(active) : renderActiveTable(active));
      } else {
        const { entries, resolveLiveFile } = await historySessions(config, summaries, {
          scope: "list",
          includeGroup: operation.json,
        });
        const unified = mergeSessionLists(active, entries, resolveLiveFile);
        summaries.flush();
        console.log(operation.json ? JSON.stringify(unified) : renderUnifiedTable(unified));
      }
      return 0;
    }
    if (operation.kind === "restore-dry-run") {
      const entries = await planRestore(config);
      console.log(
        operation.json ? JSON.stringify(restorePlanJson(entries)) : renderRestorePlanTable(entries),
      );
      return 0;
    }
    if (operation.kind === "compact-archives") {
      const { files, images, references, savedBytes, failed } = await compactArchives(
        config,
        operation.dryRun,
      );
      console.log(
        `${operation.dryRun ? "dry run" : "compacted"}: sessions=${files} images=${images} subagent-references=${references} saved-bytes=${savedBytes} failed=${failed}`,
      );
      return failed ? 1 : 0;
    }
    if (operation.kind === "gc") {
      prepareDirectory(config.stateDirectory);
      const result = await withLock(config, () => archiveStaleSessions(config, operation.excludes));
      await compactArchives(config, false, result.moved);
      console.log(
        operation.json
          ? JSON.stringify(result)
          : `archived ${result.moved.length} sessions to archive/`,
      );
      return 0;
    }
    if (operation.kind === "close") {
      prepareDirectory(config.stateDirectory);
      return await withLock(config, async () => {
        await closeSession(config, operation.id, operation.ifTemporary, operation.force);
        return 0;
      });
    }
    if (operation.kind === "workspace") {
      prepareDirectory(config.stateDirectory);
      return await withLock(config, async () => {
        if (operation.action === "register") {
          if (!statSync(operation.cwd).isDirectory())
            throw new Error(`Workspace is not a directory: ${operation.cwd}`);
          registerWorkspaces(config, [operation.cwd]);
        } else await unregisterWorkspace(config, operation.cwd);
        return 0;
      });
    }

    if (
      (operation.kind === "restart" || operation.kind === "stop" || operation.kind === "reload") &&
      (process.env.PI_TMUX_LAUNCH_TOKEN ||
        process.env.PI_TMUX_SESSION_ID ||
        process.env.TICKET_DISPATCH_ROLE === "dispatcher")
    )
      throw new Error(`Run ${operation.kind} from a terminal outside the dedicated server`);
    prepareDirectory(config.stateDirectory);
    if (operation.kind === "stop")
      return await stopSchedulerThen(config, () => serverLifecycle(config, operation));
    if (operation.kind === "restart") {
      config.piCommand();
      const exitCode = await serverLifecycle(config, operation);
      await ensureScheduler(config);
      return exitCode;
    }
    if (operation.kind === "reload") return await reloadSessions(config, operation.id);
    if (operation.kind === "snapshot") {
      return await withLock(config, async () => {
        using client = await connectMux(config.socket);
        if (operation.generation === undefined || operation.generation === client.generation)
          saveInventory(config, await client.call({ op: "inventory" }));
        return 0;
      });
    }
    if (operation.kind === "open-exact") {
      const result = await startSession(config, operation);
      await ensureScheduler(config);
      return result;
    }
    await ensureScheduler(config);
    return await startSession(config, operation);
  } catch (error) {
    console.error(`pi-mux: ${errorMessage(error)}`);
    return error instanceof LockBusyError && argv[0] === "inspect" ? 75 : 1;
  }
}

if (import.meta.main) process.exitCode = await main();
