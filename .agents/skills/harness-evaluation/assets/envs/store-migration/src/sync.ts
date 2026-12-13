import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type ArchiveItem,
  archiveLinksDir,
  pruneArchiveStore,
  syncArchiveItem,
} from "./archive-store.ts";

export interface BuiltinItem {
  id: string;
  file: string;
}

export interface SyncManifest {
  builtin: BuiltinItem[];
  archive: ArchiveItem[];
}

export function parseManifest(yamlText: string): SyncManifest {
  const parsed = Bun.YAML.parse(yamlText);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Invalid manifest.yaml: expected an object");
  }
  const record = parsed as Record<string, unknown>;
  const builtin = Array.isArray(record.builtin) ? (record.builtin as BuiltinItem[]) : [];
  const archive = Array.isArray(record.archive) ? (record.archive as ArchiveItem[]) : [];
  return { builtin, archive };
}

export function syncItems(manifest: SyncManifest, rootDir: string): string[] {
  const writtenPaths: string[] = [];

  for (const item of manifest.builtin) {
    const targetPath = join(rootDir, item.file);
    mkdirSync(dirname(targetPath), { recursive: true });
    writeFileSync(targetPath, JSON.stringify({ id: item.id }), "utf8");
    writtenPaths.push(targetPath);
  }

  for (const item of manifest.archive) {
    writtenPaths.push(syncArchiveItem(item, rootDir));
  }

  return writtenPaths;
}

export function resolveItemPath(name: string, rootDir: string): string | null {
  const archiveLink = join(archiveLinksDir(rootDir), name);
  if (existsSync(archiveLink)) return archiveLink;

  const builtinPath = join(rootDir, "builtin", `${name}.json`);
  if (existsSync(builtinPath)) return builtinPath;

  return null;
}

export function runCli(argv: string[], rootDir: string, manifestPath: string): string[] {
  if (argv.includes("--prune-archive")) {
    pruneArchiveStore(rootDir);
    return [];
  }
  const yamlText = readFileSync(manifestPath, "utf8");
  return syncItems(parseManifest(yamlText), rootDir);
}
