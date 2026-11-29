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
    if (persistence === undefined || managed !== undefined) return;
    const pid = persistence.state.get<unknown>(DISPLAY_PID_KEY);
    if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return;
    const terminal = await findTerminalByPid(pid);
    const current = await persistence.mux.current(pid);
    if (managed !== undefined || current === undefined) return;
    if (terminal === undefined) {
      throw new Error(`VS Code has not restored the Pi display terminal (PID ${pid}). Try again.`);
    }
    if (terminal.exitStatus !== undefined || !vscode.window.terminals.includes(terminal)) return;
    managed = terminal;
    persistence.onRestored();
  }

  return {
    owns(terminal: vscode.Terminal | undefined): boolean {
      if (terminal === undefined || terminal.exitStatus !== undefined) return false;
      return terminal === managed || hasDisplayMarker(terminal);
    },
    forget(terminal: vscode.Terminal): void {
      if (managed !== terminal) return;
      managed = undefined;
      writePid(undefined);
    },
    restore(): Promise<void> {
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
      return vscode.window.terminals.find(hasDisplayMarker);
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

async function findTerminalByPid(pid: number): Promise<vscode.Terminal | undefined> {
  const timeout = new AbortController();
  let onOpen: vscode.Disposable | undefined;
  try {
    const match = new Promise<vscode.Terminal>((resolve) => {
      function inspect(terminal: vscode.Terminal): void {
        void terminal.processId.then(
          (candidatePid) => {
            if (candidatePid === pid && terminal.exitStatus === undefined) resolve(terminal);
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
