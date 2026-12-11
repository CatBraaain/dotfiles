import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function main(): Promise<void> {
  const { compileWithCache } = await loadHookContext();
  const cliDir = join(process.cwd(), "pi-mux");
  const isWindows = process.platform === "win32";
  const exeSuffix = isWindows ? ".exe" : "";
  const buildPath = `${cliDir}.compile${exeSuffix}`;
  const installArgs = ["install", "--frozen-lockfile", "--production"];
  const isWindowsUnc = isWindows && pathToFileURL(cliDir).hostname !== "";
  if (isWindowsUnc) installArgs.push("--backend=copyfile");
  const installer = Bun.spawn([process.execPath, ...installArgs], {
    cwd: cliDir,
    stdout: "inherit",
    stderr: "inherit",
  });
  const exitCode = await installer.exited;
  if (exitCode !== 0)
    throw new Error(`pi-mux dependency installation failed: exit code ${exitCode}`);
  await compileWithCache({ cliDir, buildPath, bytecode: true });
  await rm(cliDir, { recursive: true });
  await rename(buildPath, `${cliDir}${exeSuffix}.executable`);
}

if (import.meta.main) await main();
