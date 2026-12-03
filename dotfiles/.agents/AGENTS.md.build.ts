import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const partsDirName = "AGENTS.md.data.parts";
const outputName = "AGENTS.md";

async function readPart(name: string): Promise<string> {
  const content = await readFile(join(import.meta.dir, partsDirName, name), "utf8");
  return `${content.trimEnd()}\n`;
}

async function main(): Promise<void> {
  const entries = await readdir(join(import.meta.dir, partsDirName), { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();
  if (names.length === 0) throw new Error(`${partsDirName}: no markdown parts found`);
  const parts = await Promise.all(names.map(readPart));
  await writeFile(join(import.meta.dir, outputName), parts.join("\n"));
}

if (import.meta.main) await main();
