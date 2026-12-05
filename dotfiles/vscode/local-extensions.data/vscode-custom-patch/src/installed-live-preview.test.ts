import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "bun:test";
import { patchInstalledLivePreview } from "./installed-live-preview.ts";

const id = "ms-vscode.live-server";
const version = "0.4.20";
const entry = { identifier: { id }, version, relativeLocation: `${id}-${version}` };
const manifest = {
  publisher: "ms-vscode",
  name: "live-server",
  version,
  main: "./out/extension.js",
};
let root: string;
let directory: string;
let script: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "live-preview-install-"));
  directory = join(root, entry.relativeLocation);
  mkdirSync(join(directory, "out"), { recursive: true });
  script = join(directory, "out", "extension.js");
  writeFileSync(join(root, "extensions.json"), JSON.stringify([entry]));
  writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
  writeFileSync(script, "unknown");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("ignores leftover versions and rejects an ambiguous or redirected registry entry", () => {
  writeFileSync(join(root, "extensions.json"), "[]");
  assert.equal(patchInstalledLivePreview(root, "ensure"), "absent");
  for (const entries of [[entry, entry], [{ ...entry, relativeLocation: "../other" }]]) {
    writeFileSync(join(root, "extensions.json"), JSON.stringify(entries));
    assert.equal(patchInstalledLivePreview(root, "ensure"), "unrecognized");
  }
  assert.equal(readFileSync(script, "utf8"), "unknown");
});

it("leaves unknown extension bytes intact in both modes", () => {
  for (const mode of ["ensure", "remove"] as const) {
    assert.equal(patchInstalledLivePreview(root, mode), "unrecognized");
    assert.equal(readFileSync(script, "utf8"), "unknown");
  }
});

it.skipIf(process.platform === "win32")(
  "does not follow links in the extension path or its manifest",
  () => {
    const outside = join(root, "other-extension");
    mkdirSync(outside);
    writeFileSync(join(outside, "package.json"), "invalid JSON");
    const manifestPath = join(directory, "package.json");
    rmSync(manifestPath);
    symlinkSync(join(outside, "package.json"), manifestPath);
    assert.equal(patchInstalledLivePreview(root, "ensure"), "unrecognized");
    rmSync(directory, { recursive: true });
    mkdirSync(join(outside, "out"));
    writeFileSync(join(outside, "out", "extension.js"), "not Live Preview");
    symlinkSync(outside, directory, "dir");
    assert.equal(patchInstalledLivePreview(root, "ensure"), "unrecognized");
    assert.equal(readFileSync(join(outside, "out", "extension.js"), "utf8"), "not Live Preview");
  },
);
