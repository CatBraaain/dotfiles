import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { type EnsureResult, ensurePatched, installRoots, workbenchSearchDirs } from "./patch.ts";
import { isVersionedWindowsApp, watchWindowsUpdate } from "./windows-update.ts";
import { readInstalledWorkbenchRevision } from "./workbench-bundle.ts";
import {
  isWorkbenchRevision,
  RELAUNCH_COMMAND,
  WORKBENCH_STATE_COMMAND,
} from "./workbench-state.ts";

declare const BUNDLED_SCM_SELECTION: string;

const WORKBENCH_STATE_TIMEOUT_MS = 3_000;
const RELAUNCH_VSCODE = "Relaunch VS Code";
const QUIT_AND_REOPEN = "Quit VS Code completely, then reopen it.";

type WorkbenchRestart = { reason: "different" | "unconfirmed"; canRelaunch: boolean };

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const { appRoot } = vscode.env;
  const isVersioned = isVersionedWindowsApp(appRoot);
  const result = applyPatch(isVersioned ? [join(appRoot, "out")] : undefined);
  reportPatchWarning(result);
  if (isVersioned) watchWindowsUpdate(context, appRoot, applyPatch);

  const workbenchRestart = await getWorkbenchRestart();
  if (workbenchRestart) {
    void promptWorkbenchRestart(workbenchRestart);
  } else if (result === "patched") {
    promptReload("Custom scripts patch updated. Restart to apply.");
  } else if (result === "unpatched") {
    promptReload("Custom scripts patch removed. Restart to finish.");
  }
}

function applyPatch(searchDirs?: string[]): EnsureResult | undefined {
  try {
    return ensurePatched({
      searchDirs:
        searchDirs ??
        workbenchSearchDirs({
          execPath: process.execPath,
          mainFilename: require.main?.filename,
          extraRoots: installRoots(),
        }),
      plugins: [],
      scmSelectionSource: BUNDLED_SCM_SELECTION,
      sortFiles: true,
      sortWorkspaceFolders: true,
      editorPreview: true,
    });
  } catch (error) {
    console.warn("Custom patch: could not apply the workbench patch.", error);
  }
}

function reportPatchWarning(result: EnsureResult | undefined): void {
  if (result === "unwritable")
    vscode.window.showWarningMessage("Custom scripts: workbench.html is not writable.");
  else if (result === "bundle-unwritable")
    vscode.window.showWarningMessage("Custom patch: workbench.desktop.main.js cannot be updated.");
  else if (result === "bundle-invalid")
    vscode.window.showWarningMessage(
      "Custom patch: workbench.desktop.main.js has an invalid patch boundary; leaving it in place.",
    );
  else if (result === "backup-missing")
    vscode.window.showWarningMessage(
      "Custom scripts: patch backup is missing; leaving the patch in place.",
    );
}

async function getWorkbenchRestart(): Promise<WorkbenchRestart | undefined> {
  const installedRevision = installedWorkbenchRevision();
  if (installedRevision === undefined) return undefined;
  const timeout = new AbortController();
  try {
    const running = await Promise.race([
      vscode.commands.executeCommand<{ revision?: unknown; canRelaunch?: unknown }>(
        WORKBENCH_STATE_COMMAND,
      ),
      delay(WORKBENCH_STATE_TIMEOUT_MS, undefined, { signal: timeout.signal }),
    ]);
    if (running?.revision === installedRevision) return undefined;
    if (running && isWorkbenchRevision(running.revision)) {
      return { reason: "different", canRelaunch: running.canRelaunch === true };
    }
  } catch (error) {
    console.info("Custom Patch could not read the running workbench revision.", error);
  } finally {
    timeout.abort();
  }
  return { reason: "unconfirmed", canRelaunch: false };
}

function installedWorkbenchRevision(): string | undefined {
  try {
    const { appRoot } = vscode.env;
    if (appRoot !== "") return readInstalledWorkbenchRevision(join(appRoot, "out"));
  } catch (error) {
    console.warn("Custom Patch could not read the installed workbench revision.", error);
  }
}

async function promptWorkbenchRestart({ reason, canRelaunch }: WorkbenchRestart): Promise<void> {
  const state =
    reason === "different"
      ? "This window is not using the installed Custom Patch."
      : "Could not confirm that this window is using the installed Custom Patch.";
  if (!canRelaunch) {
    void vscode.window.showInformationMessage(`${state} ${QUIT_AND_REOPEN}`);
    return;
  }

  const action = await vscode.window.showInformationMessage(
    `${state} Relaunch VS Code to apply it.`,
    RELAUNCH_VSCODE,
  );
  if (action !== RELAUNCH_VSCODE) return;

  try {
    await vscode.commands.executeCommand(RELAUNCH_COMMAND);
  } catch (error) {
    console.warn("Custom Patch could not relaunch VS Code.", error);
    void vscode.window.showWarningMessage(`Could not relaunch VS Code. ${QUIT_AND_REOPEN}`);
  }
}

function promptReload(message: string) {
  vscode.window.showInformationMessage(message, "Restart").then((button) => {
    if (button === "Restart") vscode.commands.executeCommand("workbench.action.reloadWindow");
  });
}

export function deactivate(): void {}
