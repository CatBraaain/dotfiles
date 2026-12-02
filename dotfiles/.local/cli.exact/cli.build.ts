import { rename, rm } from "node:fs/promises";
import { join } from "node:path";

async function main(): Promise<void> {
  const { compileWithCache } = await loadHookContext();
  const cliDir = join(process.cwd(), "pi-mux");
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  const buildPath = `${cliDir}.compile${exeSuffix}`;
  await compileWithCache({ cliDir, buildPath });
  await rm(cliDir, { recursive: true });
  await rename(buildPath, `${cliDir}${exeSuffix}.executable`);
}

if (import.meta.main) await main();
