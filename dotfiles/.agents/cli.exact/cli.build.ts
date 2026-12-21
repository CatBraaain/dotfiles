// Build hook: compile each CLI folder under dist/cli that has src/main.ts
// into a single executable named after the folder (bun build --compile), so
// applying dist leaves only the executables under ~/.agents/cli.
import { existsSync } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

async function main(): Promise<void> {
  const { compileWithCache } = await loadHookContext();
  const distCliDir = process.cwd();
  const entries = await readdir(distCliDir, { withFileTypes: true });
  const exeSuffix = process.platform === "win32" ? ".exe" : "";
  await Promise.all(
    entries.map(async (entry) => {
      const cliDir = join(distCliDir, entry.name);
      if (!entry.isDirectory() || !existsSync(join(cliDir, "src", "main.ts"))) return;
      const buildPath = `${cliDir}.compile${exeSuffix}`;
      await compileWithCache({ cliDir, buildPath, aot: true });
      await rm(cliDir, { recursive: true });
      await rename(buildPath, `${cliDir}${exeSuffix}.executable`);
    }),
  );
}

if (import.meta.main) await main();
