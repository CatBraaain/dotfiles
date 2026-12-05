import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, release } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { transformLivePreview } from "./live-preview.ts";
import { replaceWorkbenchFile } from "./workbench-bundle.ts";

const id = "ms-vscode.live-server";
const version = "0.4.20";
const directoryName = `${id}-${version}`;
const originalSha256 = "7003ad882d3d58c3c841c49e344811eecc2329fd44eb2b1d8977512895e97492";

export function livePreviewExtensionRoots(): string[] {
  if (process.platform !== "linux" && process.platform !== "win32") return [];
  const roots = [join(homedir(), ".vscode", "extensions")];
  if (
    process.platform === "linux" &&
    (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(release()))
  ) {
    const server = process.env.VSCODE_AGENT_FOLDER || join(homedir(), ".vscode-server");
    if (isAbsolute(server)) roots.push(join(server, "extensions"));
  }
  return roots;
}

function regularFile(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || relative(realpathSync.native(path), path) !== "") return;
  return stat;
}

export function patchInstalledLivePreview(root: string, mode: "ensure" | "remove") {
  const location = join(root, directoryName);
  if (!lstatSync(location, { throwIfNoEntry: false })) return "absent";
  const registryPath = join(root, "extensions.json");
  if (!regularFile(registryPath)) return "unrecognized";
  const entries = JSON.parse(readFileSync(registryPath, "utf8"));
  if (!Array.isArray(entries)) return "unrecognized";
  const matches = entries.filter((entry) => entry?.identifier?.id === id);
  if (!matches.length) return "absent";
  if (
    matches.length !== 1 ||
    matches[0].version !== version ||
    matches[0].relativeLocation !== directoryName
  )
    return "unrecognized";

  const manifestPath = join(location, "package.json");
  const script = join(location, "out", "extension.js");
  const stat = regularFile(script);
  if (!stat || !regularFile(manifestPath)) return "unrecognized";
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    manifest?.publisher !== "ms-vscode" ||
    manifest.name !== "live-server" ||
    manifest.version !== version ||
    manifest.main !== "./out/extension.js"
  )
    return "unrecognized";

  const bytes = readFileSync(script);
  const current = bytes.toString("utf8");
  if (!Buffer.from(current).equals(bytes)) return "unrecognized";
  const original = transformLivePreview(current, "remove");
  if (
    original === undefined ||
    createHash("sha256").update(original).digest("hex") !== originalSha256
  )
    return "unrecognized";
  const desired = mode === "remove" ? original : transformLivePreview(original, "ensure");
  if (desired === undefined) return "unrecognized";
  if (desired === current) return "fresh";
  replaceWorkbenchFile(script, desired, stat.mode);
  return mode === "ensure" ? "patched" : "unpatched";
}
