import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface ArchiveItem {
  name: string;
  source: string;
  entry: string;
}

export function archiveStoreDir(rootDir: string): string {
  return join(rootDir, ".store", "archives");
}

export function archiveCacheDir(rootDir: string): string {
  return join(rootDir, ".store", "cache");
}

export function archiveLinksDir(rootDir: string): string {
  return join(rootDir, ".store", "links");
}

export function syncArchiveItem(item: ArchiveItem, rootDir: string): string {
  const storeDir = join(archiveStoreDir(rootDir), item.name);
  const cacheDir = archiveCacheDir(rootDir);
  const linksDir = archiveLinksDir(rootDir);

  mkdirSync(storeDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(linksDir, { recursive: true });

  const cachePath = join(cacheDir, `${item.name}.cache`);
  const extractedPath = join(storeDir, item.entry);
  const linkPath = join(linksDir, item.entry);

  writeFileSync(cachePath, item.source, "utf8");
  writeFileSync(extractedPath, `archive:${item.name}`, "utf8");
  writeFileSync(linkPath, extractedPath, "utf8");
  return linkPath;
}

export function pruneArchiveStore(rootDir: string): void {
  const cacheDir = archiveCacheDir(rootDir);
  if (existsSync(cacheDir)) {
    rmSync(cacheDir, { recursive: true, force: true });
  }
}
