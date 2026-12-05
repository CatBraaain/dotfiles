import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { installOpenWhispr } from "./openwhispr-linux.ts";

describe("OpenWhispr Linux release", () => {
  let root: string;
  let data: string;
  let app: string;
  let menu: string;
  let tag: string;
  let downloads: number;

  beforeEach(() => {
    const work = "/tmp/work/dotfiles";
    mkdirSync(work, { recursive: true });
    root = mkdtempSync(join(work, "openwhispr-test-"));
    data = join(root, 'data space %F $ ` " \\ =');
    app = join(data, "openwhispr/app");
    menu = join(data, "applications/open-whispr-dotfiles.desktop");
    tag = "v1.12.2";
    downloads = 0;
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function fixture(
    options: { change?: (payload: string) => void; failPublish?: boolean; machine?: string } = {},
  ) {
    return {
      output(command: readonly string[]) {
        if (command[0] === "uname") return options.machine ?? "x86_64";
        if (command[0] === "tar")
          return execFileSync("tar", command.slice(1), { encoding: "utf8" }).trimEnd();
        assert.deepEqual(command, [
          "gh",
          "release",
          "view",
          "--repo",
          "OpenWhispr/openwhispr",
          "--json",
          "tagName",
          "--jq",
          ".tagName",
        ]);
        return tag;
      },
      execute(command: readonly string[]) {
        const [program, ...args] = command;
        if (program === "tar" || program === "mv") {
          if (program === "mv" && options.failPublish && args.at(-2)?.includes("/OpenWhispr-")) {
            throw new Error("fixture publication failure");
          }
          execFileSync(program, args);
          return;
        }
        const name = `OpenWhispr-${tag.slice(1)}-linux-x64`;
        const archive = `${name}.tar.gz`;
        const staging = args.at(-1)!;
        assert.deepEqual(command, [
          "gh",
          "release",
          "download",
          tag,
          "--repo",
          "OpenWhispr/openwhispr",
          "--pattern",
          archive,
          "--dir",
          staging,
        ]);
        downloads++;
        const source = mkdtempSync(join(root, "source-"));
        const payload = join(source, name);
        mkdirSync(join(payload, "resources/src/assets"), { recursive: true });
        for (const binary of ["open-whispr", "open-whispr-app"])
          writeFileSync(join(payload, binary), "launcher fixture", { mode: 0o755 });
        writeFileSync(join(payload, "resources/app.asar"), tag);
        writeFileSync(join(payload, "resources/src/assets/icon.png"), "icon fixture");
        options.change?.(payload);
        execFileSync("tar", ["-czf", join(staging, archive), "-C", source, name]);
      },
    };
  }

  it("publishes the desktop launcher and icon for a data home containing desktop metacharacters", async () => {
    await installOpenWhispr(fixture(), data);
    assert.equal(readFileSync(join(app, "resources/app.asar"), "utf8"), tag);
    assert.equal(existsSync(join(data, "applications/open-whispr.desktop")), false);
    const lines = readFileSync(menu, "utf8").split("\n");
    const escapedData = 'data space %%F \\\\$ \\\\` \\\\" \\\\\\\\ =';
    assert.ok(
      lines.includes(
        `Exec=/usr/bin/env -C "${root}/${escapedData}/openwhispr/app" ./open-whispr %U`,
      ),
    );
    assert.ok(lines.includes(`Icon=${app.replaceAll("\\", "\\\\")}/resources/src/assets/icon.png`));
  });

  it("keeps the existing desktop ID and leaves its scheme handler unchanged", async () => {
    const original = join(data, "applications/open-whispr.desktop");
    const contents = "[Desktop Entry]\nName=OpenWhispr\nMimeType=x-scheme-handler/openwhispr;\n";
    mkdirSync(dirname(original), { recursive: true });
    writeFileSync(original, contents);

    await installOpenWhispr(fixture(), data);

    assert.equal(readFileSync(original, "utf8"), contents);
    const entry = readFileSync(menu, "utf8");
    assert.match(entry, /^Name=OpenWhispr \(User\)$/m);
    assert.doesNotMatch(entry, /^MimeType=/m);
  });

  it("repairs a missing desktop entry without overwriting a same-tag patch", async () => {
    await installOpenWhispr(fixture(), data);
    const entry = readFileSync(menu);
    const asar = join(app, "resources/app.asar");
    writeFileSync(asar, "patched");
    rmSync(menu);
    await installOpenWhispr(fixture(), data);
    assert.deepEqual(readFileSync(menu), entry);
    assert.equal(readFileSync(asar, "utf8"), "patched");
    assert.equal(downloads, 1);
  });

  it("replaces the previous release at the same path without changing the desktop entry", async () => {
    await installOpenWhispr(fixture(), data);
    const entry = readFileSync(menu);
    tag = "v1.13.0";
    await installOpenWhispr(fixture(), data);
    assert.equal(readFileSync(join(app, "resources/app.asar"), "utf8"), tag);
    assert.deepEqual(readFileSync(menu), entry);
  });

  it.each(["missing ASAR", "archive symlink", "publication error"])(
    "keeps the old app after failed validation or publication: %s",
    async (reason) => {
      await installOpenWhispr(fixture(), data);
      tag = "v1.13.0";
      const change = (payload: string) => {
        if (reason === "missing ASAR") rmSync(join(payload, "resources/app.asar"));
        if (reason === "archive symlink") symlinkSync(root, join(payload, "outside"));
      };
      await assert.rejects(
        installOpenWhispr(fixture({ change, failPublish: reason === "publication error" }), data),
        /Invalid OpenWhispr file|Unexpected OpenWhispr archive member|fixture publication failure/,
      );
      assert.equal(readFileSync(join(app, "resources/app.asar"), "utf8"), "v1.12.2");
      assert.ok(existsSync(menu));
      await installOpenWhispr(fixture(), data);
      assert.equal(readFileSync(join(app, "resources/app.asar"), "utf8"), tag);
    },
  );

  it.each(["app", "menu", "app symlink"])("does not replace an unmanaged %s", async (kind) => {
    const path = kind === "menu" ? menu : app;
    mkdirSync(dirname(path), { recursive: true });
    if (kind === "app") mkdirSync(app);
    else if (kind === "menu") writeFileSync(menu, "user's entry");
    else symlinkSync(join(root, "missing"), app);
    await assert.rejects(installOpenWhispr(fixture(), data), /Keeping unmanaged/);
    assert.equal(downloads, 0);
    if (kind === "menu") assert.equal(readFileSync(menu, "utf8"), "user's entry");
    else assert.equal(existsSync(menu), false);
  });

  it("uses HOME for a relative XDG_DATA_HOME", async () => {
    await installOpenWhispr(fixture(), "relative", root);
    assert.ok(existsSync(join(root, ".local/share/openwhispr/app/resources/app.asar")));
    assert.ok(existsSync(join(root, ".local/share/applications/open-whispr-dotfiles.desktop")));
  });

  it("rejects an unsupported architecture before download", async () => {
    await assert.rejects(installOpenWhispr(fixture({ machine: "aarch64" }), data), /x86_64 only/);
    assert.equal(downloads, 0);
    assert.equal(existsSync(data), false);
  });
});
