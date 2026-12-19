import { isAbsolute, parse } from "node:path";
import {
  livePreviewExtensionRoots,
  patchInstalledLivePreview,
} from "./src/installed-live-preview.ts";
import { ensurePatched, installRoots, workbenchSearchDirs } from "./src/patch.ts";

declare const BUNDLED_SCM_SELECTION: string;

const command = process.argv[2] ?? "ensure";
if (command !== "ensure" && command !== "remove") {
  console.error(`unknown command: ${command} (expected ensure or remove)`);
  process.exit(1);
}
const pathOption = process.argv[3];
if (pathOption === undefined || pathOption === "--live-preview-only") {
  for (const root of livePreviewExtensionRoots()) {
    try {
      const result = patchInstalledLivePreview(root, command);
      if (result === "unrecognized")
        console.warn(`Live Preview in ${root} is not recognized; leaving it unchanged`);
      else if (result === "patched" || result === "unpatched")
        console.log(`Live Preview ${result} in ${root}`);
    } catch (error) {
      console.error(`Could not update Live Preview in ${root}: ${error}`);
      process.exitCode = 1;
    }
  }
  if (pathOption === "--live-preview-only") process.exit(process.exitCode ?? 0);
}
const useAppOut = pathOption === "--app-out";
const appOut = useAppOut ? (process.argv[4] ?? "") : undefined;
if (appOut !== undefined && !isAbsoluteAppOut(appOut)) {
  console.error(`usage: ${command} --app-out <absolute-directory>`);
  process.exit(1);
}
const searchDirs =
  appOut === undefined ? workbenchSearchDirs({ extraRoots: installRoots() }) : [appOut];

const result = ensurePatched({
  searchDirs,
  ...(useAppOut || pathOption === undefined
    ? {
        plugins: [],
        bundleCacheRoot: process.env.DOTFILES_HOME_ROOT,
        scmSelectionSource: BUNDLED_SCM_SELECTION,
        sortFiles: true,
        sortWorkspaceFolders: true,
        editorPreview: true,
      }
    : { pluginsDir: pathOption }),
  mode: command,
});

const failures: Record<string, string> = {
  "no-workbench": "workbench.html not found",
  unwritable: "workbench.html is not writable",
  "backup-missing": "patch backup is missing; leaving the patch in place",
  "bundle-unwritable": "Custom patch: workbench.desktop.main.js cannot be updated",
  "bundle-invalid":
    "Custom patch: workbench.desktop.main.js has an invalid patch boundary; leaving it in place",
};
if (result in failures) {
  console.error(failures[result]);
  process.exit(1);
}
const messages: Record<string, string> = {
  patched: "custom scripts patched into workbench",
  unpatched: "custom scripts patch removed from workbench",
  fresh: "workbench patch already matches",
};
console.log(messages[result]);

function isAbsoluteAppOut(path: string): boolean {
  return isAbsolute(path) && (process.platform !== "win32" || parse(path).root.length > 1);
}
