import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export function linuxDataHome(env: {
  XDG_DATA_HOME?: string;
  HOME?: string;
}): string {
  if (env.XDG_DATA_HOME && isAbsolute(env.XDG_DATA_HOME))
    return env.XDG_DATA_HOME;
  return join(env.HOME || homedir(), ".local", "share");
}

export function linuxOpenWhisprAppDir(env: {
  XDG_DATA_HOME?: string;
  HOME?: string;
}): string {
  return join(linuxDataHome(env), "openwhispr", "app");
}

export function isManagedLinuxOpenWhisprApp(app: string): boolean {
  const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
  const resources = join(app, "resources");
  const releaseTag = join(app, ".dotfiles-openwhispr-tag");
  return Boolean(
    stat(dirname(app))?.isDirectory() &&
    stat(app)?.isDirectory() &&
    stat(resources)?.isDirectory() &&
    stat(join(resources, "app.asar"))?.isFile() &&
    stat(join(app, "open-whispr-app"))?.isFile() &&
    stat(releaseTag)?.isFile() &&
    /^v?\d[\w.+-]*$/.test(readFileSync(releaseTag, "utf8").trimEnd()),
  );
}
