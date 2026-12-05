import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import * as vscode from "vscode";
import { type EnsureResult, ensurePatched, installRoots, workbenchSearchDirs } from "./patch.ts";
import { SCM_BRIDGE_REVISION_COMMAND } from "./scm-bridge.ts";
import { readInstalledScmBridgeRevision } from "./workbench-bundle.ts";

declare const BUNDLED_SCM_SELECTION: string;

const SCM_BRIDGE_REVISION_TIMEOUT_MS = 3_000;

export async function activate(): Promise<void> {
  const result = applyPatch();
  reportPatchWarning(result);

  if (await shouldReopenForScmBridge()) {
    void vscode.window.showInformationMessage(
      "Could not confirm that this window is using the installed Agent Kit SCM patch. Close and reopen this VS Code window.",
    );
  } else if (result === "patched") {
    promptReload("Custom scripts patch updated. Restart to apply.");
  } else if (result === "unpatched") {
    promptReload("Custom scripts patch removed. Restart to finish.");
  }
}

function applyPatch(): EnsureResult | undefined {
  try {
    return ensurePatched({
      searchDirs: workbenchSearchDirs({
        execPath: process.execPath,
        mainFilename: require.main?.filename,
        extraRoots: installRoots(),
      }),
      plugins: [],
      scmSelectionSource: BUNDLED_SCM_SELECTION,
      sortExplorer: true,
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

async function shouldReopenForScmBridge(): Promise<boolean> {
  const installedRevision = installedScmBridgeRevision();
  if (installedRevision === undefined) return false;
  const timeout = new AbortController();
  try {
    const runningRevision = await Promise.race([
      vscode.commands.executeCommand<unknown>(SCM_BRIDGE_REVISION_COMMAND),
      delay(SCM_BRIDGE_REVISION_TIMEOUT_MS, undefined, { signal: timeout.signal }),
    ]);
    return runningRevision !== installedRevision;
  } catch {
    return true;
  } finally {
    timeout.abort();
  }
}

function installedScmBridgeRevision(): string | undefined {
  try {
    const { appRoot } = vscode.env;
    if (appRoot !== "") return readInstalledScmBridgeRevision(join(appRoot, "out"));
  } catch (error) {
    console.warn("Custom patch: could not read the installed SCM bridge revision.", error);
  }
}

function promptReload(message: string) {
  vscode.window.showInformationMessage(message, "Restart").then((button) => {
    if (button === "Restart") vscode.commands.executeCommand("workbench.action.reloadWindow");
  });
}

export function deactivate(): void {}
