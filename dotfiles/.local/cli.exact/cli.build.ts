async function main(): Promise<void> {
  const { compileClis } = await loadHookContext();
  await compileClis();
}

if (import.meta.main) await main();
