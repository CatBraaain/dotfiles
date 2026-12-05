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
let path: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "pi-image-test-"));
  path = join(temp, "image");
  await writeFile(path, png);
});
afterEach(async () => {
  await rm(temp, { recursive: true, force: true });
});

describe("display-only local images", () => {
  it.skipIf(supportedOS)("fails closed without supported file descriptor checks", async () => {
    assert.equal(await readLocalImage(path, signal), undefined);
  });

  it.skipIf(!supportedOS)("reads supported image formats by content from any path", async () => {
    const subdir = join(temp, "nested");
    await mkdir(subdir);
    const target = join(subdir, "no-extension");
    for (const [format, encoded] of Object.entries(fixtures)) {
      const bytes = Buffer.from(encoded, "base64");
      await writeFile(target, bytes);
      assert.deepEqual(await readLocalImage(target, signal), {
        bytes,
        mimeType: `image/${format}`,
      });
    }
  });

  it("rejects relative paths, special path syntax, and aborted reads", async () => {
    assert.equal(await readLocalImage("image", signal), undefined);
    assert.equal(await readLocalImage(temp + "/missing/../image", signal), undefined);
    assert.equal(await readLocalImage(path + "/", signal), undefined);
    for (const target of ["/" + path, path + ":stream", path + "\\share"]) {
      if (target.startsWith(path)) await writeFile(target, png);
      assert.equal(await readLocalImage(target, signal), undefined);
    }
    assert.equal(await readLocalImage(path, AbortSignal.abort()), undefined);
  });

  it.skipIf(!supportedOS)(
    "rejects directories, symbolic links in the path, and hard-linked files",
    async () => {
      const outside = join(temp, "outside");
      await writeFile(outside, png);
      const alias = join(temp, "alias");
      const subdir = join(temp, "subdir");
      const tempAlias = join(temp, "temp-alias");
      const linked = join(temp, "linked");
      await symlink(outside, alias);
      await symlink(temp, subdir);
      await symlink(temp, tempAlias);
      await link(outside, linked);
      const directory = join(temp, "directory");
      await mkdir(directory);
      for (const target of [directory, alias, join(subdir, "outside"), linked]) {
        assert.equal(await readLocalImage(target, signal), undefined);
      }
      assert.equal(await readLocalImage(join(tempAlias, "image"), signal), undefined);
    },
  );

  it.skipIf(!supportedOS)(
    "rejects non-images, invalid dimensions and files above the byte limit",
    async () => {
      const target = join(temp, "test.png");
      await writeFile(target, "not an image");
      assert.equal(await readLocalImage(target, signal), undefined);
      for (const [width, height] of [
        [0, 1],
        [16385, 1],
        [5000, 5000],
      ] as const) {
        const bytes = Buffer.from(png);
        bytes.writeUInt32BE(width, 16);
        bytes.writeUInt32BE(height, 20);
        await writeFile(target, bytes);
        assert.equal(await readLocalImage(target, signal), undefined);
      }
      await writeFile(target, png);
      await truncate(target, 5 * 1024 * 1024 + 1);
      assert.equal(await readLocalImage(target, signal), undefined);
    },
  );
});
