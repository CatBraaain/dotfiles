import { statSync } from "node:fs";
import { dirname } from "node:path";
import type { Operation } from "./cli-arguments";
import { type Config, prepareDirectory, type TmuxConfig } from "./configuration";
import { InitialRequestFiles } from "./initial-request-files";
import { createNew, openSaved, resolveSaved, type SessionTarget } from "./launch-session";
import { windowsClaimLock, withLock } from "./locks";
import { promoteSession } from "./pane-inventory";
import { platform } from "./platform";
import { snapshotSessions, startAndRestore, type WindowsBootstrap } from "./restoration";
import { registerWorkspaces, SnapshotReadError } from "./restore-state";
import { configuredSessionRoot, rememberSessionRoot } from "./saved-sessions";
import { errorMessage, type Pane } from "./session-model";
import { windowsManagement } from "./mux";
import { switchSession, switchWindowsNewClient } from "./tmux-clients";
import { watchWindowsClientResize } from "./windows/windows-client-resize";
import { attachWindowsEarlyClient } from "./windows/windows-early-attach";

type SessionStartOperation = Extract<Operation, { kind: "new" | "open" | "restore" }>;

const CLIENT_TERMINATION_GRACE_MS = 1_000;

type EarlyAttachment = {
  wait: () => Promise<number>;
  disconnect: () => Promise<void>;
};

export async function startSession(
  config: Config,
  operation: SessionStartOperation,
): Promise<number> {
  if (operation.kind === "new" && operation.cwd !== undefined) {
    if (!statSync(operation.cwd).isDirectory())
      throw new Error(`Workspace is not a directory: ${operation.cwd}`);
    process.chdir(operation.cwd);
  }
  const canAttachEarly =
    (platform.windows || process.platform === "linux") &&
    operation.kind === "new" &&
    operation.request === undefined &&
    !operation.detached &&
    operation.clientPid === undefined &&
    process.stdin.isTTY &&
    process.stdout.isTTY;
  let earlyAttachment: EarlyAttachment | undefined;
  function attachOnLaunch(target: SessionTarget) {
    if (platform.windows) {
      earlyAttachment = attachWindowsEarlyClient(config, target.name, () =>
        attachClient(config, target),
      );
      return;
    }
    const client = attachClient(config, target);
    earlyAttachment = {
      wait: () => client.exited,
      disconnect: () => disconnectEarlyClient(client),
    };
  }

  const result = await withLock(config, () =>
    secureSession(config, operation, canAttachEarly ? attachOnLaunch : undefined),
  ).catch(async (error: unknown) => {
    try {
      if (earlyAttachment) await earlyAttachment.disconnect();
    } catch (cleanupError) {
      throw new Error(`${errorMessage(error)}; ${errorMessage(cleanupError)}`);
    }
    throw error;
  });
  if (typeof result === "number") return result;
  const clientPid = operation.kind === "new" ? operation.clientPid : undefined;
  if (operation.kind !== "restore" && (operation.detached || clientPid !== undefined)) {
    printDetachedSession(config, result);
    return 0;
  }
  if (earlyAttachment) return await earlyAttachment.wait();
  return await attachClient(config, result).exited;
}

export async function startDetachedSession(
  config: Config,
  {
    cwd,
    request,
    signal,
    canLaunch,
  }: { cwd: string; request: string; signal: AbortSignal; canLaunch: () => boolean },
): Promise<Pane | undefined> {
  prepareDirectory(config.stateDirectory);
  const operation: SessionStartOperation = { kind: "new", detached: true, cwd, request };
  const callerCwd = process.cwd();
  process.chdir(cwd);
  try {
    const outcome = await withLock(config, async () =>
      isLaunchPermitted() ? secureSession(config, operation) : undefined,
    );
    return typeof outcome === "object" ? outcome : undefined;
  } finally {
    process.chdir(callerCwd);
  }

  function isLaunchPermitted(): boolean {
    return !signal.aborted && canLaunch();
  }
}

async function secureSession(
  config: Config,
  operation: SessionStartOperation,
  onCreated?: (target: SessionTarget) => void,
): Promise<Pane | number> {
  prepareDirectory(config.directory);
  if (operation.kind === "new") {
    if (platform.windows || process.platform === "linux") InitialRequestFiles.sweep(config);
    const preferred = await configuredSessionRoot(config);
    if (preferred) rememberSessionRoot(config, preferred);
  }
  let temporaryTarget: string | undefined;
  let bootstrap: WindowsBootstrap = "start";
  if (operation.kind === "open" && operation.temporary) {
    const selected = await resolveSaved(config, operation.id);
    if (!selected.running && !selected.managed) temporaryTarget = operation.id;
    if (platform.windows) bootstrap = selected.windowsBasis ?? "fresh";
  }
  const { failures, basis } = await startAndRestore(
    config,
    operation.kind === "restore",
    temporaryTarget,
    bootstrap,
  );
  if (operation.kind === "restore") return failures > 0 ? 2 : 0;
  const management = basis ? windowsManagement(config) : undefined;
  const target =
    operation.kind === "open"
      ? await openSaved(config, operation.id, operation.temporary ? "temporary" : "normal", basis)
      : await createNew(config, operation.request, {
          windowsBasis: basis,
          onCreated,
          groupId: operation.groupId,
          max: operation.max,
        });
  if (management && basis) await management.assertLive(basis);
  if (operation.kind === "open") {
    try {
      if (management && target.startup === "ready") {
        if (!basis || !management.startupState(basis)?.restored)
          throw new Error("Cannot verify the Windows pi-mux startup state");
        if (management.startupState(basis)?.restoring.includes(target.id.toLowerCase()))
          await management.clearRestoring(basis, target.id, windowsClaimLock(management));
      }
      if (!operation.temporary) await promoteSession(config, target.session, target.id);
      await snapshotSessions(config, basis?.instance, "repair");
    } catch (error) {
      if (!(error instanceof SnapshotReadError))
        throw new Error(`Cannot update open session ${operation.id}: ${errorMessage(error)}`);
    }
  }
  try {
    registerWorkspaces(config, [target.cwd]);
  } catch (error) {
    if (!(error instanceof SnapshotReadError)) throw error;
    console.error(`pi-mux: workspace registration deferred: ${errorMessage(error)}`);
  }
  rememberSessionRoot(config, dirname(target.file));
  if (management && basis) await management.assertLive(basis);
  if (operation.kind === "new" && operation.clientPid !== undefined) {
    if (platform.windows) {
      if (!management || !basis) throw new Error("Missing Windows pi-mux management generation");
      await switchWindowsNewClient(config, target, operation.clientPid, management, basis);
    } else await switchSession(config, target.id, operation.clientPid);
  }
  return target;
}

export function printDetachedSession(config: TmuxConfig, target: Pane): void {
  const attach = platform.quoteCommand(attachCommand(config, attachTarget(target)));
  console.log(`Pi session ${target.id}\nAttach with: ${attach}`);
}

function attachClient(config: TmuxConfig, target: SessionTarget) {
  const client = Bun.spawn(attachCommand(config, attachTarget(target)), {
    env: config.env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  if (platform.windows) void watchWindowsClientResize(config, target.name, client);
  return client;
}

async function disconnectEarlyClient(client: ReturnType<typeof attachClient>): Promise<void> {
  client.kill("SIGTERM");
  client.kill("SIGCONT");
  const deadline = setTimeout(() => client.kill("SIGKILL"), CLIENT_TERMINATION_GRACE_MS);
  try {
    await client.exited;
  } finally {
    clearTimeout(deadline);
  }
}

function attachTarget(pane: SessionTarget): string {
  return platform.windows ? `=${pane.name}` : pane.session;
}

function attachCommand(config: TmuxConfig, target: string): string[] {
  return [config.tmux, "-S", config.socket, "attach-session", "-t", target];
}
