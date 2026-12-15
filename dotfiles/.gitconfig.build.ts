import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const repo = "GitAlias/gitalias";

async function main(): Promise<void> {
  if (process.platform === "darwin") return;

  const { syncGithubMirror } = await loadHookContext();
  const sourceMirror = await syncGithubMirror(repo);
  const configPath = join(import.meta.dir, ".gitconfig");
  const [config, aliases] = await Promise.all([
    readFile(configPath, "utf8"),
    readFile(join(sourceMirror, "gitalias.txt"), "utf8"),
  ]);
  // Git uses the last definition of an alias. Replay the hand-written sections
  // after the upstream append so existing overrides keep their effective value.
  const localAliases = config
    .split(/(?=^\[)/m)
    .filter((section) => /^\[alias\]\s*(?:\r?\n|$)/.test(section))
    .join("");
  const appended = config + (config.endsWith("\n") ? "" : "\n") + aliases;
  await writeFile(
    configPath,
    appended + (localAliases ? (appended.endsWith("\n") ? "" : "\n") + localAliases : ""),
  );
}

if (import.meta.main) await main();
