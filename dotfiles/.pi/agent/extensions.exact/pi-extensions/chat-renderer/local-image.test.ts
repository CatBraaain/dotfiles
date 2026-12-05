import assert from "node:assert/strict";
import { link, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "bun:test";
import { readLocalImage } from "./local-image.ts";

const fixtures = {
  png: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j5HkAAAAASUVORK5CYII=",
  jpeg: "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYyLjExLjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgACAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAA//2Q==",
  gif: "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
  webp: "UklGRiQAAABXRUJQVlA4IBgAAABQAQCdASoCAAIAAgA0JaQABHQAAORAAAA=",
};
const png = Buffer.from(fixtures.png, "base64");
const signal = new AbortController().signal;
const supportedOS = process.platform === "linux" && ["x64", "arm64"].includes(process.arch);
let temp: string;
let root: string;
let path: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "pi-image-test-"));
  root = join(temp, "images");
  await mkdir(root);
  path = join(root, "image");
  await writeFile(path, png);
});
afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

describe("display-only local images", () => {
  it.skipIf(supportedOS)("fails closed without supported file descriptor checks", async () => {
    assert.equal(await readLocalImage(root, path, signal), undefined);
  });

  it.skipIf(!supportedOS)(
    "reads supported image formats by content inside the configured folder",
    async () => {
      const subdir = join(root, "nested");
      await mkdir(subdir);
      const target = join(subdir, "no-extension");
      for (const [format, encoded] of Object.entries(fixtures)) {
        const bytes = Buffer.from(encoded, "base64");
        await writeFile(target, bytes);
        assert.deepEqual(await readLocalImage(root, target, signal), {
          bytes,
          mimeType: `image/${format}`,
        });
      }
    },
  );

  it("rejects missing or relative roots, outside paths, and aborted reads", async () => {
    const sibling = join(temp, "images-sibling");
    await mkdir(sibling);
    const outside = join(sibling, "image");
    await writeFile(outside, png);
    assert.equal(await readLocalImage(undefined, path, signal), undefined);
    assert.equal(await readLocalImage("images", path, signal), undefined);
    assert.equal(await readLocalImage(root, "image", signal), undefined);
    assert.equal(await readLocalImage(root, outside, signal), undefined);
    assert.equal(await readLocalImage(root, path, AbortSignal.abort()), undefined);
  });

  it.skipIf(!supportedOS)(
    "rejects special path syntax even when normalization would find an image",
    async () => {
      for (const target of [
        "/" + path,
        root + "/../images/image",
        path + ":stream",
        path + "\\share",
      ]) {
        if (target.startsWith(path)) await writeFile(target, png);
        assert.equal(await readLocalImage(root, target, signal), undefined);
      }
    },
  );

  it.skipIf(!supportedOS)(
    "rejects directories, symbolic links in the path, and hard-linked files",
    async () => {
      const outside = join(temp, "outside");
      await writeFile(outside, png);
      const alias = join(root, "alias");
      const subdir = join(root, "subdir");
      const rootAlias = join(temp, "alias");
      const linked = join(root, "linked");
      await symlink(outside, alias);
      await symlink(temp, subdir);
      await symlink(root, rootAlias);
      await link(outside, linked);
      const directory = join(root, "directory");
      await mkdir(directory);
      for (const target of [directory, alias, join(subdir, "outside"), linked]) {
        assert.equal(await readLocalImage(root, target, signal), undefined);
      }
      assert.equal(await readLocalImage(rootAlias, join(rootAlias, "image"), signal), undefined);
    },
  );

  it.skipIf(!supportedOS)(
    "rejects non-images, invalid dimensions and files above the byte limit",
    async () => {
      const target = join(root, "test.png");
      await writeFile(target, "not an image");
      assert.equal(await readLocalImage(root, target, signal), undefined);
      for (const [width, height] of [
        [0, 1],
        [16385, 1],
        [5000, 5000],
      ] as const) {
        const bytes = Buffer.from(png);
        bytes.writeUInt32BE(width, 16);
        bytes.writeUInt32BE(height, 20);
        await writeFile(target, bytes);
        assert.equal(await readLocalImage(root, target, signal), undefined);
      }
      await writeFile(target, png);
      await truncate(target, 5 * 1024 * 1024 + 1);
      assert.equal(await readLocalImage(root, target, signal), undefined);
    },
  );
});
