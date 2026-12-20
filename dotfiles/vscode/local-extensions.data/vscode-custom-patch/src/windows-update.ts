import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import * as vscode from "vscode";
import { type EnsureResult, findWorkbenchHtml } from "./patch.ts";
import { bundleRelativePath } from "./workbench-bundle.ts";

const UPDATE_POLL_MS = 5_000;
const COMMIT_PREFIX_LENGTH = 10;

type UpdateState = { type?: unknown; update?: { version?: unknown } };

export function isVersionedWindowsApp(appRoot: string): boolean {
  if (process.platform !== "win32" || !isAbsolute(appRoot)) return false;
  const versionDir = dirname(dirname(appRoot));
  return (
    /^[0-9a-f]{10}$/.test(basename(versionDir)) &&
    relative(versionDir, appRoot) === join("resources", "app")
  );
}

export function watchWindowsUpdate(
  context: vscode.ExtensionContext,
  appRoot: string,
  applyPatch: (searchDirs: string[]) => EnsureResult | undefined,
): void {
  try {
    const updates = vscode.workspace.getConfiguration("update");
    if (updates.get("enableWindowsBackgroundUpdates") !== true || !userSetupCommit(appRoot)) return;
  } catch (error) {
    console.warn("Custom Patch could not identify Windows User Setup.", error);
    return;
  }

  let disposed = false;
  let timer: NodeJS.Timeout | undefined;
  let attemptedCommit: string | undefined;
  context.subscriptions.push({
    dispose() {
      disposed = true;
      clearTimeout(timer);
    },
  });

  void poll();

  async function poll(): Promise<void> {
    let state: UpdateState;
    try {
      state = await vscode.commands.executeCommand<UpdateState>("_update.state");
    } catch (error) {
      console.warn("Custom Patch could not check the Windows update.", error);
      return;
    }
    if (disposed) return;
    timer = setTimeout(poll, UPDATE_POLL_MS);
    const commit = state?.update?.version;
    if (state?.type !== "ready" || !isCommit(commit) || commit === attemptedCommit) return;
    attemptedCommit = commit;

    try {
      const appOut = preparedAppOut(appRoot, commit);
      if (!appOut) return;
      const result = applyPatch([appOut]);
      if (result !== "patched" && result !== "fresh") {
        console.warn(`Custom Patch could not prepare update ${commit}: ${result}`);
      }
    } catch (error) {
      console.warn(`Custom Patch could not prepare update ${commit}.`, error);
    }
  }
}

function preparedAppOut(appRoot: string, commit: string): string | undefined {
  const current = dirname(dirname(appRoot));
  const prefix = commit.slice(0, COMMIT_PREFIX_LENGTH);
  if (prefix === basename(current)) return;

  const next = join(dirname(current), prefix, "resources", "app");
  if (userSetupCommit(next) !== commit) return;
  const appOut = join(next, "out");
  const html = findWorkbenchHtml([appOut]);
  if (!html || !isDirectPath(html) || !isDirectPath(join(appOut, bundleRelativePath))) return;
  return appOut;
}

function userSetupCommit(appRoot: string): string | undefined {
  const path = join(appRoot, "product.json");
  if (!isDirectPath(path)) return;
  const product = JSON.parse(readFileSync(path, "utf8"));
  if (product?.target !== "user" || product.win32VersionedUpdate !== true) return;
  const commit: unknown = product.commit;
  if (isCommit(commit) && commit.startsWith(basename(dirname(dirname(appRoot))))) return commit;
}

function isCommit(commit: unknown): commit is string {
  return typeof commit === "string" && /^[0-9a-f]{40}$/.test(commit);
}

function isDirectPath(path: string): boolean {
  return relative(path, realpathSync.native(path)) === "";
}
