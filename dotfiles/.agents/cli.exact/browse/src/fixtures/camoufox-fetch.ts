import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const CAMOUFOX_PAIRED_BUILD = "158.0.1-beta.41";
export const CAMOUFOX_FETCH_ARGS = ["camoufox@0.5.9", "fetch", `official/${CAMOUFOX_PAIRED_BUILD}`];
export const CAMOUFOX_BROWSER_SHA8 = "3f2eb1d0";

export function writeBunxFixture(root: string): string {
  const binDir = join(root, "bin");
  mkdirSync(binDir, { recursive: true });
  for (const name of ["bunx", "bunx.exe"]) {
    writeFileSync(join(binDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  return binDir;
}

export function camoufoxBrowserExecutable(
  installDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const executableName = platform === "win32" ? "camoufox.exe" : "camoufox-bin";
  return join(
    installDir,
    "browsers",
    "official",
    `${CAMOUFOX_PAIRED_BUILD}-${CAMOUFOX_BROWSER_SHA8}`,
    executableName,
  );
}

export function writeCamoufoxBrowserFixture(
  installDir: string,
  platform?: NodeJS.Platform,
): string {
  const executable = camoufoxBrowserExecutable(installDir, platform);
  mkdirSync(dirname(executable), { recursive: true });
  writeFileSync(executable, "browser fixture");
  return executable;
}
