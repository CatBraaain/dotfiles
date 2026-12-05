import { join } from "node:path";

async function main(): Promise<void> {
  const distHookDir = process.cwd();
  const applyHook = join(distHookDir, "patch.apply.ts");
  const { outputs } = await Bun.build({
    entrypoints: [applyHook],
    target: "bun",
    packages: "external",
  });
  const [script] = outputs;
  if (!script)
    throw new Error(
      `OpenWhispr patch apply hook build did not produce ${applyHook}`,
    );
  await Bun.write(applyHook, script);
}

if (import.meta.main) await main();
