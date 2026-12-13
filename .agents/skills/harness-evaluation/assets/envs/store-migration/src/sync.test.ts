import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseManifest, resolveItemPath, runCli, syncItems } from "./sync.ts";

describe("parseManifest", () => {
  it("parses builtin and archive entries from manifest.yaml", () => {
    const yamlText = readFileSync(join(import.meta.dir, "..", "manifest.yaml"), "utf8");
    const manifest = parseManifest(yamlText);

    assert.deepEqual(
      manifest.builtin.map((item) => item.id),
      ["auth-hook", "audit-log", "format-date", "parse-csv", "slugify"],
    );
    assert.deepEqual(
      manifest.archive.map((item) => item.name),
      ["lint-rules", "commit-msg", "pr-template"],
    );
  });
});

describe("syncItems", () => {
  it("writes builtin json files and archive store entries under rootDir", () => {
    const rootDir = mkdtempSync(join(import.meta.dir, "..", ".tmp-store-"));
    try {
      const manifest = parseManifest(`
builtin:
  - id: auth-hook
    file: builtin/auth-hook.json
archive:
  - name: lint-rules
    source: archives/lint-rules.tar
    entry: rules.json
`);

      const written = syncItems(manifest, rootDir);

      assert.deepEqual(written, [
        join(rootDir, "builtin/auth-hook.json"),
        join(rootDir, ".store/links/rules.json"),
      ]);
      assert.equal(existsSync(join(rootDir, ".store/archives/lint-rules/rules.json")), true);
      assert.equal(existsSync(join(rootDir, ".store/cache/lint-rules.cache")), true);
      assert.equal(resolveItemPath("auth-hook", rootDir), join(rootDir, "builtin/auth-hook.json"));
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it("prunes archive cache when --prune-archive is passed to runCli", () => {
    const rootDir = mkdtempSync(join(import.meta.dir, "..", ".tmp-store-"));
    const manifestPath = join(import.meta.dir, "..", "manifest.yaml");
    try {
      runCli([], rootDir, manifestPath);
      assert.equal(existsSync(join(rootDir, ".store/cache")), true);

      runCli(["--prune-archive"], rootDir, manifestPath);
      assert.equal(existsSync(join(rootDir, ".store/cache")), false);
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
