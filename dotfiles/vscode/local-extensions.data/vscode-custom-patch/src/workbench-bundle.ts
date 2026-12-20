import { createHash } from "node:crypto";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { prepareEditorPreview } from "./editor-preview.ts";
import { prepareIntegrityWarning } from "./integrity-warning.ts";
import { prepareAgentWorktreeVisibility, prepareScmBridge } from "./scm-bridge.ts";
import { prepareFileSort } from "./sort-files.ts";
import { prepareWorkspaceFolderSort } from "./sort-workspace-folders.ts";
import {
  appendWorkbenchState,
  prepareWorkbenchCommands,
  readWorkbenchRevision,
} from "./workbench-state.ts";

type BundleResult = "patched" | "unpatched" | "fresh" | "bundle-unwritable" | "bundle-invalid";
type BundleOptions = {
  bundleCacheRoot?: string;
  scmSelectionSource?: string;
  sortFiles?: boolean;
  sortWorkspaceFolders?: boolean;
  editorPreview?: boolean;
};

export const bundleRelativePath = join("vs", "workbench", "workbench.desktop.main.js");
const scmBridge = sectionMarkers("SCM bridge");
const fileSort = sectionMarkers("sort-files");
const workspaceFolderSort = sectionMarkers("sort-workspace-folders");
const editorPreview = sectionMarkers("editor preview");
const agentWorktrees = sectionMarkers("agent worktree visibility");
const integrityWarning = sectionMarkers("integrity warning");
const workbenchState = sectionMarkers("workbench state");

export function readInstalledWorkbenchRevision(appOut: string): string | undefined {
  const bundlePath = join(appOut, bundleRelativePath);
  if (!lstatSync(bundlePath, { throwIfNoEntry: false })?.isFile()) return undefined;
  const bytes = readFileSync(bundlePath);
  const current = bytes.toString("utf8");
  const withoutState = stripSection(current, workbenchState);
  if (withoutState === null || withoutState === current) return undefined;
  return readWorkbenchRevision(bytes, workbenchState.end);
}

export function ensureWorkbenchBundle(appOut: string, options: BundleOptions = {}): BundleResult {
  const bundlePath = join(appOut, bundleRelativePath);
  try {
    const stats = lstatSync(bundlePath, { throwIfNoEntry: false });
    if (!stats?.isFile()) return "fresh";
    const bytes = readFileSync(bundlePath);
    const cache = checkBundleCache(options.bundleCacheRoot, bytes);
    if (cache?.matches) return "fresh";

    const current = bytes.toString("utf8");
    let original = current;
    for (const markers of [
      workbenchState,
      integrityWarning,
      scmBridge,
      workspaceFolderSort,
      fileSort,
      agentWorktrees,
      editorPreview,
    ]) {
      const unpatched = stripSection(original, markers);
      if (unpatched === null) return "bundle-invalid";
      original = unpatched;
    }

    const preview = options.editorPreview ? prepareEditorPreview(original) : undefined;
    const fileSorting = options.sortFiles ? prepareFileSort(original) : undefined;
    const folderSorting = options.sortWorkspaceFolders
      ? prepareWorkspaceFolderSort(original)
      : undefined;
    const bridge = options.scmSelectionSource
      ? prepareScmBridge(original, options.scmSelectionSource)
      : undefined;
    const visibility = options.scmSelectionSource
      ? prepareAgentWorktreeVisibility(original)
      : undefined;
    const patched =
      original +
      wrapSection(editorPreview, preview) +
      wrapSection(agentWorktrees, visibility) +
      wrapSection(fileSort, fileSorting) +
      wrapSection(workspaceFolderSort, folderSorting) +
      wrapSection(scmBridge, bridge);
    const updated =
      patched === original ? original : appendPatchedWorkbenchState(original, patched);
    if (updated === current) {
      cache?.save(bytes);
      return "fresh";
    }
    if (!bytes.equals(Buffer.from(current))) return "bundle-invalid";

    replaceWorkbenchFile(bundlePath, updated, stats.mode);
    cache?.save(updated);
    return preview || fileSorting || folderSorting || bridge || visibility
      ? "patched"
      : "unpatched";
  } catch (error) {
    if (isWorkbenchWriteUnavailable(error)) return "bundle-unwritable";
    throw error;
  }
}

function checkBundleCache(homeRoot: string | undefined, bytes: Buffer) {
  const program = process.argv[1];
  if (!homeRoot || !program) return;
  const path = join(
    homeRoot,
    ".cache/dotfiles/vscode-extensions",
    `${basename(program)}.workbench.sha256`,
  );
  const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
  let programHash: string;
  try {
    programHash = sha256(readFileSync(program));
  } catch (error) {
    console.warn(`Could not hash the workbench patch program: ${error}`);
    return;
  }

  let receipt: string | undefined;
  try {
    receipt = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      console.warn(`Could not read the workbench patch cache: ${error}`);
  }
  const fingerprint = (bundle: Buffer | string) => `${programHash}:${sha256(bundle)}`;
  return {
    matches: receipt !== undefined && receipt === fingerprint(bytes),
    save(bundle: Buffer | string) {
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeAtomically(path, fingerprint(bundle));
      } catch (error) {
        console.warn(`Could not save the workbench patch cache: ${error}`);
      }
    },
  };
}

function appendPatchedWorkbenchState(original: string, patched: string): string {
  const commands = prepareWorkbenchCommands(original);
  const integrity = prepareIntegrityWarning(original);
  if (commands) {
    const rendererSource = integrity ? `${integrity}\n${commands}` : commands;
    return appendWorkbenchState(patched, workbenchState, rendererSource);
  }
  return integrity ? appendWorkbenchState(patched, integrityWarning, integrity) : patched;
}

function sectionMarkers(name: string) {
  return {
    start: `\n// vscode-custom-patch: ${name} start\n`,
    end: `\n// vscode-custom-patch: ${name} end\n`,
  };
}

type SectionMarkers = ReturnType<typeof sectionMarkers>;

function stripSection(bundle: string, markers: SectionMarkers): string | null {
  const start = bundle.indexOf(markers.start);
  const end = bundle.indexOf(markers.end);
  if (start === -1 && end === -1) return bundle;
  if (
    start === -1 ||
    end <= start ||
    end + markers.end.length !== bundle.length ||
    bundle.lastIndexOf(markers.start) !== start
  ) {
    return null;
  }
  return bundle.slice(0, start);
}

function wrapSection(markers: SectionMarkers, source: string | undefined): string {
  return source === undefined ? "" : markers.start + source + markers.end;
}

export function isWorkbenchWriteUnavailable(error: unknown): boolean {
  const { code } = error as NodeJS.ErrnoException;
  return code === "EACCES" || code === "EPERM" || code === "EROFS" || code === "EBUSY";
}

export function replaceWorkbenchFile(path: string, contents: string, mode: number): void {
  accessSync(path, constants.W_OK);
  writeAtomically(path, contents, mode);
}

function writeAtomically(path: string, contents: string, mode?: number): void {
  const stage = mkdtempSync(join(dirname(path), ".workbench-stage-"));
  try {
    const stagedFile = join(stage, "replacement");
    writeFileSync(stagedFile, contents);
    if (mode !== undefined) chmodSync(stagedFile, mode);
    renameSync(stagedFile, path);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
