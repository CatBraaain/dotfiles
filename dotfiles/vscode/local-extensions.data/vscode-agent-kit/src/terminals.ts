import * as vscode from "vscode";
import { homedir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import type { PiMux, PiSession } from "./pi-mux";

const OWNER_KEY = "PI_SESSIONS_DISPLAY";
const OWNER_VALUE = "1";
const DISPLAY_PID_KEY = "displayTerminalPid";
const RESTORED_TERMINAL_WAIT_MS = 1_000;

export interface DisplayTerminals {
  find(): vscode.Terminal | undefined;
  retire(terminal: vscode.Terminal): void;
  isRetired(terminal: vscode.Terminal): boolean;
  restore(): Promise<void>;
  create(session: PiSession): vscode.Terminal;
  createNew(cwd: string): vscode.Terminal;
  canFocus(terminal: vscode.Terminal): boolean;
}

interface DisplayPersistence {
  state: vscode.Memento;
  mux: Pick<PiMux, "current">;
  onRestored(): void;
  log: vscode.LogOutputChannel;
}

export function editorTerminals(persistence?: DisplayPersistence) {
  let managed: vscode.Terminal | undefined;
  let restoration: Promise<void> | undefined;
  let needsRestoration = persistence !== undefined;
  const retired = new WeakSet<vscode.Terminal>();

  function isRetired(terminal: vscode.Terminal): boolean {
    return retired.has(terminal);
  }

  function writePid(pid: number | undefined): void {
    if (persistence === undefined) return;
    void Promise.resolve(persistence.state.update(DISPLAY_PID_KEY, pid)).catch((error: unknown) =>
      persistence.log.error("Could not store the Pi display terminal PID", error),
    );
  }

  function createDisplay(shellArgs: string[]): vscode.Terminal {
    const terminal = vscode.window.createTerminal({
      cwd: vscode.Uri.file(homedir()),
      location: vscode.TerminalLocation.Editor,
      shellPath: "pi-mux",
      shellArgs,
      env: { [OWNER_KEY]: OWNER_VALUE, TMUX: null, TMUX_PANE: null },
      isTransient: false,
    });
    if (persistence !== undefined) {
      needsRestoration = false;
      managed = terminal;
      void terminal.processId.then(
        (pid) => {
          if (managed === terminal && terminal.exitStatus === undefined) writePid(pid);
        },
        (error: unknown) =>
          persistence.log.error("Could not get the Pi display terminal PID", error),
      );
    }
    return terminal;
  }

  async function restoreDisplay(): Promise<void> {
    if (persistence === undefined) return;
    const pid = persistence.state.get<unknown>(DISPLAY_PID_KEY);
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return;
    const terminal = await findTerminalByPid(pid, isRetired);
    if (!needsRestoration) return;
    const current = await persistence.mux.current(pid);
    if (!needsRestoration || current === undefined) return;
    if (terminal === undefined) {
      throw new Error(`VS Code has not restored the Pi display terminal (PID ${pid}). Try again.`);
    }
    if (isRetired(terminal) || terminal.exitStatus !== undefined) return;
    if (!vscode.window.terminals.includes(terminal)) return;
    needsRestoration = false;
    managed = terminal;
    persistence.onRestored();
  }

  return {
    owns(terminal: vscode.Terminal | undefined): boolean {
      if (terminal === undefined || isRetired(terminal) || terminal.exitStatus !== undefined)
        return false;
      return terminal === managed || hasDisplayMarker(terminal);
    },
    retire(terminal: vscode.Terminal): void {
      if (isRetired(terminal)) return;
      retired.add(terminal);
      if (managed !== terminal && !(needsRestoration && hasDisplayMarker(terminal))) return;
      needsRestoration = false;
      managed = undefined;
      writePid(undefined);
    },
    isRetired,
    async restore(): Promise<void> {
      if (!needsRestoration) return;
      restoration ??= restoreDisplay()
        .catch((error: unknown) => {
          persistence?.log.error("Could not restore the Pi display terminal", error);
          throw error;
        })
        .finally(() => {
          restoration = undefined;
        });
      return restoration;
    },
    canFocus(terminal: vscode.Terminal): boolean {
      return (
        vscode.window.state.focused &&
        vscode.window.activeTerminal === terminal &&
        vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTerminal
      );
    },
    find(): vscode.Terminal | undefined {
      if (managed !== undefined && managed.exitStatus === undefined) return managed;
      return vscode.window.terminals.find(
        (terminal) => !isRetired(terminal) && hasDisplayMarker(terminal),
      );
    },
    create(session: PiSession): vscode.Terminal {
      return createDisplay(
        session.temporary
          ? ["open", "--temporary", session.sessionId]
          : ["open", session.sessionId],
      );
    },
    createNew(cwd: string): vscode.Terminal {
      return createDisplay(["new", "--cwd", cwd]);
    },
  };
}

function hasDisplayMarker(terminal: vscode.Terminal): boolean {
  const options = terminal.creationOptions;
  return (
    "env" in options &&
    options.env?.[OWNER_KEY] === OWNER_VALUE &&
    terminal.exitStatus === undefined
  );
}

async function findTerminalByPid(
  pid: number,
  isRetired: (terminal: vscode.Terminal) => boolean,
): Promise<vscode.Terminal | undefined> {
  const timeout = new AbortController();
  let onOpen: vscode.Disposable | undefined;
  try {
    const match = new Promise<vscode.Terminal>((resolve) => {
      function inspect(terminal: vscode.Terminal): void {
        if (isRetired(terminal)) return;
        void terminal.processId.then(
          (candidatePid) => {
            if (candidatePid === pid && !isRetired(terminal) && terminal.exitStatus === undefined)
              resolve(terminal);
          },
          () => {},
        );
      }
      onOpen = vscode.window.onDidOpenTerminal(inspect);
      vscode.window.terminals.forEach(inspect);
    });
    return await Promise.race([
      match,
      sleep(RESTORED_TERMINAL_WAIT_MS, undefined, { signal: timeout.signal }),
    ]);
  } finally {
    onOpen?.dispose();
    timeout.abort();
  }
}
