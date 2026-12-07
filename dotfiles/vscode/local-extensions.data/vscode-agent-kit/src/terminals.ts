import * as vscode from "vscode";
import { homedir } from "node:os";
import type { PiSession } from "./pi-mux";

const OWNER_KEY = "PI_SESSIONS_DISPLAY";
const OWNER_VALUE = "1";

export interface DisplayTerminals {
  find(): vscode.Terminal | undefined;
  retire(terminal: vscode.Terminal): void;
  isRetired(terminal: vscode.Terminal): boolean;
  create(session: PiSession): vscode.Terminal;
  createNew(cwd: string): vscode.Terminal;
  canFocus(terminal: vscode.Terminal): boolean;
}

export function editorTerminals() {
  const retired = new WeakSet<vscode.Terminal>();

  function isRetired(terminal: vscode.Terminal): boolean {
    return retired.has(terminal);
  }

  function owns(terminal: vscode.Terminal | undefined): boolean {
    return terminal !== undefined && !isRetired(terminal) && hasDisplayMarker(terminal);
  }

  function createDisplay(shellArgs: string[]): vscode.Terminal {
    return vscode.window.createTerminal({
      cwd: vscode.Uri.file(homedir()),
      location: vscode.TerminalLocation.Editor,
      shellPath: "pi-mux",
      shellArgs,
      env: { [OWNER_KEY]: OWNER_VALUE, TMUX: null, TMUX_PANE: null },
      isTransient: true,
    });
  }

  return {
    owns,
    retire(terminal: vscode.Terminal): void {
      retired.add(terminal);
    },
    isRetired,
    canFocus(terminal: vscode.Terminal): boolean {
      return (
        vscode.window.state.focused &&
        vscode.window.activeTerminal === terminal &&
        vscode.window.tabGroups.activeTabGroup.activeTab?.input instanceof vscode.TabInputTerminal
      );
    },
    find(): vscode.Terminal | undefined {
      return vscode.window.terminals.find(owns);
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
