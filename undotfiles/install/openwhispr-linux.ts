import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { link, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { Runtime } from "./linux.ts";

type ReleaseRuntime = Pick<Runtime, "execute" | "output">;
const repo = "OpenWhispr/openwhispr";
const releaseTag = /^v?\d[\w.+-]*$/;
const marker = ".dotfiles-openwhispr-tag";
const icon = "resources/src/assets/icon.png";

function lstatIfPresent(path: string) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function installedTag(app: string): string | undefined {
  const existing = lstatIfPresent(app);
  if (!existing) return;
  const path = join(app, marker);
  if (existing.isDirectory() && lstatIfPresent(path)?.isFile()) {
    const tag = readFileSync(path, "utf8").trimEnd();
    if (releaseTag.test(tag)) return tag;
  }
  throw new Error(`Keeping unmanaged OpenWhispr path: ${app}`);
}

function desktopValue(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

function desktopEntry(app: string): string {
  const argument = app.replace(/[\\"$`]/g, "\\$&").replaceAll("%", "%%");
  return [
    "[Desktop Entry]",
    "Type=Application",
    "Name=OpenWhispr (User)",
    `Exec=/usr/bin/env -C "${desktopValue(argument)}" ./open-whispr %U`,
    `Icon=${desktopValue(join(app, icon))}`,
    "StartupWMClass=OpenWhispr",
    "Categories=Utility;",
    "",
  ].join("\n");
}

function hasDesktopEntry(path: string, contents: string): boolean {
  const existing = lstatIfPresent(path);
  if (!existing) return false;
  if (existing.isFile() && readFileSync(path, "utf8") === contents) return true;
  throw new Error(`Keeping unmanaged desktop entry: ${path}`);
}

async function ensureDesktopEntry(path: string, contents: string): Promise<boolean> {
  if (hasDesktopEntry(path, contents)) return false;
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".openwhispr-menu-"));
  try {
    const entry = join(staging, "entry");
    await writeFile(entry, contents);
    await link(entry, path);
    return true;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

function validateApp(app: string): void {
  for (const name of ["open-whispr", "open-whispr-app", "resources/app.asar", icon]) {
    const path = join(app, name);
    const file = lstatIfPresent(path);
    if (!file?.isFile() || !file.size) throw new Error(`Invalid OpenWhispr file: ${path}`);
  }
  for (const name of ["open-whispr", "open-whispr-app"])
    accessSync(join(app, name), constants.X_OK);
}

async function stageRelease(
  runtime: ReleaseRuntime,
  tag: string,
  staging: string,
): Promise<string> {
  const root = `OpenWhispr-${tag.replace(/^v/, "")}-linux-x64`;
  const asset = `${root}.tar.gz`;
  const archive = join(staging, asset);
  runtime.execute([
    "gh",
    "release",
    "download",
    tag,
    "--repo",
    repo,
    "--pattern",
    asset,
    "--dir",
    staging,
  ]);
  const listing = runtime.output([
    "tar",
    "-tvzf",
    archive,
    "--numeric-owner",
    "--quoting-style=escape",
  ]);
  for (const line of listing.split("\n")) {
    const name = /^[-d]\S*\s+\d+\/\d+\s+\d+\s+\S+\s+\S+ (.+)$/.exec(line)?.[1];
    if (!name?.startsWith(`${root}/`) || name.split("/").includes("..") || name.includes("\\")) {
      throw new Error(`Unexpected OpenWhispr archive member: ${line}`);
    }
  }
  runtime.execute([
    "tar",
    "-xzf",
    archive,
    "--no-same-owner",
    "--no-same-permissions",
    "-C",
    staging,
  ]);
  const app = join(staging, root);
  validateApp(app);
  await writeFile(join(app, marker), `${tag}\n`, { flag: "wx" });
  return app;
}

function moveWithoutReplacing(runtime: ReleaseRuntime, from: string, to: string): void {
  runtime.execute(["mv", "-T", "-n", "--", from, to]);
  if (lstatIfPresent(from))
    throw new Error(`Keeping path created during OpenWhispr installation: ${to}`);
}

export async function installOpenWhispr(
  runtime: ReleaseRuntime,
  xdgDataHome = process.env.XDG_DATA_HOME,
  home = homedir(),
): Promise<void> {
  if (runtime.output(["uname", "-m"]) !== "x86_64") {
    throw new Error("OpenWhispr Linux release supports x86_64 only");
  }
  const tag = runtime.output([
    "gh",
    "release",
    "view",
    "--repo",
    repo,
    "--json",
    "tagName",
    "--jq",
    ".tagName",
  ]);
  if (!releaseTag.test(tag)) throw new Error(`Invalid OpenWhispr release tag: ${tag}`);

  const dataHome =
    xdgDataHome && isAbsolute(xdgDataHome) ? xdgDataHome : join(home, ".local/share");
  const parent = join(dataHome, "openwhispr");
  const app = join(parent, "app");
  const menu = join(dataHome, "applications", "open-whispr-dotfiles.desktop");
  const entry = desktopEntry(app);
  const existing = lstatIfPresent(parent);
  if (existing && !existing.isDirectory())
    throw new Error(`Keeping unmanaged OpenWhispr path: ${parent}`);
  const previous = installedTag(app);
  hasDesktopEntry(menu, entry);
  if (previous === tag) {
    validateApp(app);
    await ensureDesktopEntry(menu, entry);
    return;
  }

  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, ".openwhispr-install-"));
  const backup = join(staging, "previous");
  let keepBackup = false;
  try {
    const payload = await stageRelease(runtime, tag, staging);
    const createdMenu = await ensureDesktopEntry(menu, entry);
    try {
      if (installedTag(app) !== previous)
        throw new Error(`OpenWhispr installation changed: ${app}`);
      if (previous) {
        await rename(app, backup);
        keepBackup = true;
      }
      moveWithoutReplacing(runtime, payload, app);
      keepBackup = false;
    } catch (error) {
      if (keepBackup) {
        try {
          moveWithoutReplacing(runtime, backup, app);
          keepBackup = false;
        } catch (restoreError) {
          throw new Error(`Cannot restore previous OpenWhispr installation from ${backup}`, {
            cause: restoreError,
          });
        }
      }
      if (createdMenu && hasDesktopEntry(menu, entry)) await rm(menu);
      throw error;
    }
  } finally {
    if (!keepBackup) await rm(staging, { recursive: true, force: true });
  }
}
