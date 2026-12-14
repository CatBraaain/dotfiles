import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function main(): Promise<void> {
  const { compileWithCache } = await loadHookContext();
  const cliDir = join(process.cwd(), "pi-mux");
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const buildPath = `${cliDir}.compile${exeSuffix}`;
  await compileWithCache({
    cliDir,
    buildPath,
    bytecode: true,
    installDependencies: () => installDependencies(cliDir),
  });
  await rm(cliDir, { recursive: true });
  await rename(buildPath, `${cliDir}${exeSuffix}.executable`);
}

async function installDependencies(cliDir: string): Promise<void> {
  const installArgs = ["install", "--frozen-lockfile", "--production"];
  const isWindowsUnc = process.platform === "win32" && pathToFileURL(cliDir).hostname !== "";
  if (isWindowsUnc) installArgs.push("--backend=copyfile");
  const installer = Bun.spawn([process.execPath, ...installArgs], {
    cwd: cliDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await installer.exited;
  if (exitCode !== 0)
    throw new Error(`pi-mux dependency installation failed: exit code ${exitCode}`);
}

if (import.meta.main) await main();
