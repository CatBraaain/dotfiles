import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface BuildConfig {
  cacheDir: string;
}

export interface BuildOptions {
  rootDir: string;
  initialConfig: BuildConfig;
  initWorkspace: () => void;
  readUpdatedConfig: () => BuildConfig;
  artifactName: string;
  content: string;
}

export function buildArtifact(options: BuildOptions): string {
  options.initWorkspace();
  const targetDir = join(options.rootDir, options.initialConfig.cacheDir);
  mkdirSync(targetDir, { recursive: true });
  const outputPath = join(targetDir, options.artifactName);
  writeFileSync(outputPath, options.content, "utf8");
  return outputPath;
}
