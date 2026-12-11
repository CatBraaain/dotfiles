import { spawn } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const CAMOUFOX_PACKAGE_VERSION = "0.5.9";
const CAMOUFOX_PAIRED_BUILD = "158.0.1-beta.41";
const OFFICIAL_BROWSERS_DIR = join("browsers", "official");

export type CamoufoxBrowserLocation =
  | { readonly status: "installed"; readonly executablePath: string }
  | { readonly status: "missing"; readonly pairedBuild: string; readonly installDir: string };

export function locateCamoufoxBrowser(): CamoufoxBrowserLocation {
  const override = process.env.CAMOUFOX_EXECUTABLE_PATH;
  if (override) return { status: "installed", executablePath: resolve(override) };

  const installDir = camoufoxBrowserInstallDir();
  const executablePath = findPairedCamoufoxBrowser(installDir, CAMOUFOX_PAIRED_BUILD);
  if (executablePath === undefined) {
    return { status: "missing", pairedBuild: CAMOUFOX_PAIRED_BUILD, installDir };
  }
  return { status: "installed", executablePath };
}

export async function provisionCamoufoxBrowser(): Promise<void> {
  const browser = locateCamoufoxBrowser();
  if (browser.status === "installed") return;
  await fetchCamoufoxBrowser();
  if (locateCamoufoxBrowser().status === "missing") {
    throw new Error(
      `Camoufox ${browser.pairedBuild} is still not installed under ${browser.installDir} after camoufox fetch`,
    );
  }
}

function fetchCamoufoxBrowser(): Promise<void> {
  const bunxName = process.platform === "win32" ? "bunx.exe" : "bunx";
  const bunx = Bun.which(bunxName, { PATH: process.env.PATH });
  if (!bunx) throw new Error(`${bunxName} not found on PATH`);

  const args = [
    `camoufox@${CAMOUFOX_PACKAGE_VERSION}`,
    "fetch",
    `official/${CAMOUFOX_PAIRED_BUILD}`,
  ];
  const command = ["bunx", ...args].join(" ");
  return new Promise((settle, reject) => {
    const child = spawn(bunx, args, { stdio: "inherit", windowsHide: true });
    let childError: Error | undefined;
    let forwardedSignal: NodeJS.Signals | undefined;
    const forwardSignal = (signal: NodeJS.Signals) => {
      forwardedSignal = signal;
      child.kill(signal);
    };
    process.on("SIGTERM", forwardSignal);
    process.on("SIGINT", forwardSignal);
    child.on("error", (error) => {
      childError = error;
    });
    child.once("close", (code, signal) => {
      process.off("SIGTERM", forwardSignal);
      process.off("SIGINT", forwardSignal);
      const interruption = signal ?? forwardedSignal ?? null;
      if (childError) reject(new Error(`${command}: ${childError.message}`));
      else if (code === 0 && interruption === null) settle();
      else reject(new Error(`${command} ${exitOutcome(code, interruption)}`));
    });
  });
}

function exitOutcome(code: number | null, signal: NodeJS.Signals | null): string {
  return signal === null ? `exited with code ${code}` : `was killed by signal ${signal}`;
}

export function camoufoxBrowserInstallDir(): string {
  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA;
    const base =
      localAppData && isAbsolute(localAppData) ? localAppData : join(homedir(), "AppData", "Local");
    return join(base, "camoufox", "camoufox", "Cache");
  }
  const xdgCacheHome = process.env.XDG_CACHE_HOME ?? "";
  return join(xdgCacheHome.trim() ? xdgCacheHome : join(homedir(), ".cache"), "camoufox");
}

export function findPairedCamoufoxBrowser(
  installDir: string,
  pairedBuild: string,
): string | undefined {
  const officialDir = join(installDir, OFFICIAL_BROWSERS_DIR);
  const executableName = process.platform === "win32" ? "camoufox.exe" : "camoufox-bin";
  let installedBuilds: string[];
  try {
    installedBuilds = readdirSync(officialDir).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }

  const prefix = pairedBuild + "-";
  const matches = installedBuilds
    .filter((name) => name.startsWith(prefix) && /^[0-9a-f]{8}$/i.test(name.slice(prefix.length)))
    .map((name) => join(officialDir, name, executableName))
    .filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (matches.length > 1) {
    throw new Error(
      `Multiple Camoufox ${pairedBuild} installs under ${officialDir}: ${matches.join(", ")}`,
    );
  }
  return matches[0];
}
