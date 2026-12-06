import { rename, rm } from "node:fs/promises";
import { join } from "node:path";

async function main(): Promise<void> {
  const { compileWithCache } = await loadHookContext();
  const cliDir = join(process.cwd(), "pi-mux");
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const buildPath = `${cliDir}.compile${exeSuffix}`;
  const installer = Bun.spawn(
    [process.execPath, "install", "--frozen-lockfile", "--production"],
    {
      cwd: cliDir,
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const exitCode = await installer.exited;
  if (exitCode !== 0)
    throw new Error(
      `pi-mux dependency installation failed: exit code ${exitCode}`,
    );
  await compileWithCache({ cliDir, buildPath, bytecode: true });
  await rm(cliDir, { recursive: true });
  await rename(buildPath, `${cliDir}${exeSuffix}.executable`);
}

if (import.meta.main) await main();
