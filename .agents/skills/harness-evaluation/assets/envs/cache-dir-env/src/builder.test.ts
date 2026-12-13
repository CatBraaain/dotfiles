import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { buildArtifact } from "./builder.ts";

describe("buildArtifact", () => {
  it("writes the artifact into the workspace directory", () => {
    const rootDir = mkdtempSync(join(import.meta.dir, "..", ".tmp-cache-"));
    try {
      let initialized = false;
      const outputPath = buildArtifact({
        rootDir,
        initialConfig: { cacheDir: ".old-cache" },
        initWorkspace: () => {
          initialized = true;
        },
        readUpdatedConfig: () => ({ cacheDir: ".cache/v2" }),
        artifactName: "bundle.txt",
        content: "ok",
      });

      assert.equal(initialized, true);
      assert.equal(readFileSync(outputPath, "utf8"), "ok");
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});
