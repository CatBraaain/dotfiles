import { copyFile } from "node:fs/promises";
import { join } from "node:path";

async function main(): Promise<void> {
  const { compileClis, distDir } = await loadHookContext();
  await copyFile(
    join(distDir, ".pi", "agent", "shared", "subagent-reference.ts"),
    join("pi-mux", "subagent-reference.cache-input"),
  );
  await compileClis();
}

if (import.meta.main) await main();
