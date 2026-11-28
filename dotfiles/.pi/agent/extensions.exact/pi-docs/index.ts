import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  getAgentDir,
  getDocsPath,
  getExamplesPath,
  getReadmePath,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

export default function piDocsExtension(pi: ExtensionAPI): void {
  pi.on("resources_discover", async () => {
    const template = await readFile(new URL("./skill-template.md", import.meta.url), "utf8");
    const content = Buffer.from(
      template
        .replaceAll("{{README_PATH}}", () => getReadmePath())
        .replaceAll("{{DOCS_PATH}}", () => getDocsPath())
        .replaceAll("{{EXAMPLES_PATH}}", () => getExamplesPath()),
    );
    const contentHash = createHash("sha256").update(content).digest("hex");
    const directory = join(getAgentDir(), "cache", "pi-docs", contentHash);
    const skillPath = join(directory, "SKILL.md");
    if (await canReuseCachedSkill(skillPath, content)) return { skillPaths: [skillPath] };

    const temporaryPath = join(directory, `${randomUUID()}.tmp`);
    await mkdir(directory, { recursive: true });
    try {
      await writeFile(temporaryPath, content);
      await rename(temporaryPath, skillPath);
    } catch (error) {
      if (!(await canReuseCachedSkill(skillPath, content))) throw error;
    } finally {
      await rm(temporaryPath, { force: true });
    }
    return { skillPaths: [skillPath] };
  });
}

async function canReuseCachedSkill(path: string, content: Buffer): Promise<boolean> {
  try {
    const cached = await lstat(path);
    return (
      cached.isFile() && cached.size === content.length && (await readFile(path)).equals(content)
    );
  } catch {
    return false;
  }
}
