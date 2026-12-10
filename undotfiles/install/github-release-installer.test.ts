import assert from "node:assert/strict";
import { spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, relative } from "node:path";
import {
  installGitHubPackage,
  parseGitHubPackage,
  pruneGitHubPackages,
} from "./github-release-installer.ts";

const ahkRepo = "AutoHotkey/AutoHotkey";
const ahkReleases = `https://api.github.com/repos/${ahkRepo}/releases`;
const pinnedV1 = "1.1.37.02";
const ahk1Path = ".local/bin/AutoHotkey1.exe";
const ahk2Path = ".local/bin/AutoHotkey2.exe";
const ahk1 = {
  repo: ahkRepo,
  tag: `v${pinnedV1}`,
  asset: String.raw`^AutoHotkey_{{VERSION}}\.zip$`,
  hardlinks: { [ahk1Path]: "AutoHotkeyU64.exe" },
};
const ahk2 = {
  repo: ahkRepo,
  tag_regex: "^{{LATEST_MAJOR2_STABLE}}$",
  asset: String.raw`^AutoHotkey_{{VERSION}}\.zip$`,
  hardlinks: { [ahk2Path]: "AutoHotkey64.exe" },
};
const direct = { repo: "example/tool", asset: String.raw`^tool-.+-windows-x64\.exe$` };
const directLatest = `https://api.github.com/repos/${direct.repo}/releases/latest`;
const v2FirstPage = `${ahkReleases}?per_page=100&page=1`;
const v2SecondPage = `${ahkReleases}?per_page=100&page=2`;
const newestV2 = "2.10.0";
const newerPrerelease = "2.11.0-alpha.1";
const olderV2 = "2.9.12";
const dosHeaderSize = 64;
const peHeaderPointer = 60;
const peSectionCountOffset = 6;
const peOptionalSizeOffset = 20;
const peCharacteristicsOffset = 22;
const peOptionalMagicOffset = 24;
const optionalHeaderSize = 112;
const sectionHeaderSize = 40;
const exePayload = Buffer.alloc(
  dosHeaderSize + peOptionalMagicOffset + optionalHeaderSize + sectionHeaderSize,
);
exePayload.write("MZ");
exePayload.writeUInt32LE(dosHeaderSize, peHeaderPointer);
exePayload.write("PE\0\0", dosHeaderSize);
exePayload.writeUInt16LE(1, dosHeaderSize + peSectionCountOffset);
exePayload.writeUInt16LE(optionalHeaderSize, dosHeaderSize + peOptionalSizeOffset);
exePayload.writeUInt16LE(0x0002, dosHeaderSize + peCharacteristicsOffset);
exePayload.writeUInt16LE(0x020b, dosHeaderSize + peOptionalMagicOffset);

function downloadable(repo: string, tag: string, name: string, content: string | Buffer) {
  return {
    name,
    browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}`,
    size: Buffer.byteLength(content),
    digest: `sha256:${Bun.SHA256.hash(content, "hex")}`,
  };
}

function release(
  tag: string,
  assets: unknown[] = [],
  flags: { draft?: boolean; prerelease?: boolean; published_at?: string } = {},
) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-11-01T00:00:00Z",
    assets,
    ...flags,
  };
}

const assetV1 = downloadable(ahkRepo, `v${pinnedV1}`, `AutoHotkey_${pinnedV1}.zip`, pinnedV1);
const assetV2 = downloadable(ahkRepo, `v${newestV2}`, `AutoHotkey_${newestV2}.zip`, newestV2);
const assetPrerelease = downloadable(
  ahkRepo,
  `v${newerPrerelease}`,
  `AutoHotkey_${newerPrerelease}.zip`,
  newerPrerelease,
);
const directAsset = downloadable(direct.repo, "v3.0.0", "tool-3.0.0-windows-x64.exe", exePayload);

function fixture(
  overrides: Record<string, () => Response> = {},
  extractedMember?: Buffer,
  extraMembers: readonly string[] = [],
) {
  const userHome = mkdtempSync(join(tmpdir(), "github-installer fixture-"));
  const requests: string[] = [];
  const responses = new Map<string, () => Response>(
    Object.entries({
      [v2FirstPage]: () =>
        Response.json(
          [
            release("v3.0.0", [], { published_at: "2026-11-29T00:00:00Z" }),
            release("v20.0.0", [], { published_at: "2026-11-29T00:00:00Z" }),
            release("v2.12.0", [], { draft: true, published_at: "2026-11-29T00:00:00Z" }),
            release("v2.13.0-alpha.1", [], {
              draft: true,
              prerelease: true,
              published_at: "2026-11-29T00:00:00Z",
            }),
            release(`v${newerPrerelease}`, [assetPrerelease], {
              prerelease: true,
              published_at: "2026-11-28T00:00:00Z",
            }),
            release("v2x10x0", [], { published_at: "2026-11-27T00:00:00Z" }),
            release("v2.99.0"),
            release("v1x1x37x02", [], { published_at: "2026-11-02T00:00:00Z" }),
            release(`v${pinnedV1}`, [assetV1]),
          ],
          { headers: { link: `<${v2SecondPage}>; rel="next"` } },
        ),
      [v2SecondPage]: () =>
        Response.json([
          release(`v${newestV2}`, [assetV2, { ...assetV2, name: "AutoHotkey_2x10x0.zip" }], {
            published_at: "2026-11-26T00:00:00Z",
          }),
        ]),
      [directLatest]: () => Response.json(release("v3.0.0", [directAsset])),
      [assetV1.browser_download_url]: () => new Response(pinnedV1),
      [assetV2.browser_download_url]: () => new Response(newestV2),
      [assetPrerelease.browser_download_url]: () => new Response(newerPrerelease),
      [directAsset.browser_download_url]: () => new Response(exePayload),
      ...overrides,
    }),
  );

  async function respond(input: Parameters<typeof fetch>[0]): Promise<Response> {
    const url = String(input);
    requests.push(url);
    const response = responses.get(url);
    assert.ok(response, `Unexpected HTTP request: ${url}`);
    return response();
  }

  const network = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(respond, { preconnect: fetch.preconnect }),
  );
  const spawn = spyOn(Bun, "spawnSync").mockImplementation(
    (args, options?: { stdin?: unknown }) => {
      assert.ok(Array.isArray(args));
      assert.equal(args[0], process.platform === "win32" ? "powershell" : "pwsh");
      assert.deepEqual(args.slice(1, 4), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
      assert.ok(Buffer.isBuffer(options?.stdin));
      const { archive, directory } = JSON.parse(
        Buffer.from(options.stdin.toString(), "base64").toString(),
      );
      const executable = extractedMember ?? Buffer.concat([exePayload, readFileSync(archive)]);
      for (const member of ["AutoHotkeyU64.exe", "AutoHotkey64.exe", ...extraMembers]) {
        const path = join(directory, member);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, executable);
      }
      writeFileSync(join(directory, "support.dll"), "companion file");
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 } as ReturnType<
        typeof Bun.spawnSync
      >;
    },
  );

  return {
    requests,
    install: (raw: unknown, options = { cacheMetadata: true }) =>
      installGitHubPackage(parseGitHubPackage(raw, "github"), userHome, options),
    prune: (configs: unknown[], deleteId?: string) =>
      pruneGitHubPackages(
        configs.map((config) => parseGitHubPackage(config, "github")),
        userHome,
        deleteId,
      ),
    path: (relative: string) => join(userHome, relative),
    dispose() {
      network.mockRestore();
      spawn.mockRestore();
      rmSync(userHome, { recursive: true });
    },
  };
}

function seed(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const defaultToolPath = `.local/bin/${directAsset.name}`;
const metadataLifetimeMs = 60 * 60 * 1000;

function latestMetadataPath(env: ReturnType<typeof fixture>, repo: string): string {
  return env.path(
    `.cache/dotfiles/github-releases/${repo.toLowerCase().replace("/", "+")}.latest.json`,
  );
}

function ageLatestMetadata(env: ReturnType<typeof fixture>, repo: string, ageMs: number): void {
  const mtime = new Date(Date.now() - ageMs);
  utimesSync(latestMetadataPath(env, repo), mtime, mtime);
}

test("defaults to an executable named after the asset under .local/bin", async () => {
  const env = fixture();
  try {
    await env.install(direct);
    assert.deepEqual(readFileSync(env.path(defaultToolPath)), exePayload);
    assert.deepEqual(env.requests, [directLatest, directAsset.browser_download_url]);
  } finally {
    env.dispose();
  }
});

const toolPath = ".local/bin/tool.exe";
const aliasPath = ".local/bin/tool-alias.exe";
const memberPattern = "tool-{{VERSION}}-windows-x64.exe";
const aliasedTool = {
  ...direct,
  hardlinks: { [toolPath]: memberPattern, [aliasPath]: memberPattern },
};

function stored(repo: string, tag: string, asset: string, member = asset): string {
  return `.local/opt/github/${repo}/${tag}/${asset}/${member}`;
}

const pruneRepo = "example/pruning";
const pruneAssetName = "bundle.zip";
const pruneMember = "AutoHotkey64.exe";
const pruneConfig = {
  repo: pruneRepo,
  asset: String.raw`^bundle\.zip$`,
  hardlinks: { ".local/bin/pruning.exe": pruneMember },
};
const pruneWithoutLinks = { repo: pruneConfig.repo, asset: pruneConfig.asset };

function pruneFixture() {
  const tags = ["release/v1.0.0", "v2.0.0", "v3.0.0"];
  const archives = tags.map((tag) => downloadable(pruneRepo, tag, pruneAssetName, tag));
  const releases = tags.map((tag, index) =>
    release(tag, [archives[index]], { published_at: `2026-10-0${index + 1}T00:00:00Z` }),
  );
  let current = 0;
  const releasesUrl = `https://api.github.com/repos/${pruneRepo}/releases`;
  const env = fixture({
    [`${releasesUrl}/latest`]: () => Response.json(releases[current]),
    [`${releasesUrl}?per_page=100&page=1`]: () => Response.json(releases),
    ...Object.fromEntries(
      archives.map((archive, index) => [
        archive.browser_download_url,
        () => new Response(tags[index]),
      ]),
    ),
  });
  const versionIds = tags.map(
    (tag) => `${pruneRepo}/${tag.replaceAll("/", "%2F")}/${pruneAssetName}`,
  );
  return {
    env,
    versionIds,
    select(index: number) {
      current = index;
    },
    expireMetadata() {
      ageLatestMetadata(env, pruneRepo, metadataLifetimeMs);
    },
    directory(index: number) {
      return env.path(`.local/opt/github/${versionIds[index]}`);
    },
  };
}

test("lists tracked older versions and deletes only the selected ID", async () => {
  const { env, select, expireMetadata, directory, versionIds } = pruneFixture();
  try {
    await env.install(pruneConfig);
    for (const index of [1, 2]) {
      select(index);
      expireMetadata();
      await env.install(pruneConfig);
    }
    const [oldest, older, current] = versionIds;
    assert.deepEqual(await env.prune([pruneConfig]), [oldest, older]);
    assert.equal(readFileSync(join(directory(0), "support.dll"), "utf8"), "companion file");
    await assert.rejects(() => env.prune([pruneConfig], current!), /not eligible/);
    assert.deepEqual(await env.prune([pruneConfig], oldest!), [oldest]);
    assert.ok(!fs.existsSync(directory(0)));
    assert.ok(!fs.existsSync(`${directory(0)}.prune.json`));
    assert.ok(fs.existsSync(directory(1)));
    assert.ok(fs.existsSync(directory(2)));
    assert.deepEqual(await env.prune([pruneConfig]), [older]);
  } finally {
    env.dispose();
  }
});

test("protects a release that becomes current again while install metadata is still fresh", async () => {
  const { env, select, expireMetadata, directory, versionIds } = pruneFixture();
  try {
    await env.install(pruneConfig);
    select(2);
    expireMetadata();
    await env.install(pruneConfig);
    assert.deepEqual(await env.prune([pruneConfig]), [versionIds[0]]);

    select(0);
    await assert.rejects(() => env.prune([pruneConfig], versionIds[0]!), /not eligible/);
    assert.ok(fs.existsSync(directory(0)));
  } finally {
    env.dispose();
  }
});

test("does not prune a cache before a newer version is installed", async () => {
  const { env, select, versionIds } = pruneFixture();
  try {
    await env.install(pruneConfig);
    unlinkSync(env.path(".local/bin/pruning.exe"));
    select(1);
    assert.deepEqual(await env.prune([pruneConfig]), []);
    await assert.rejects(() => env.prune([pruneConfig], versionIds[0]!), /not eligible/);
  } finally {
    env.dispose();
  }
});

test("protects a tracked version if any definition starts selecting it after listing", async () => {
  const { env, select, expireMetadata, versionIds } = pruneFixture();
  try {
    await env.install(pruneConfig);
    select(2);
    expireMetadata();
    await env.install(pruneConfig);
    assert.deepEqual(await env.prune([pruneConfig]), [versionIds[0]]);

    const configs = [pruneConfig, { ...pruneConfig, tag: "release/v1.0.0" }];
    assert.deepEqual(await env.prune(configs), []);
    await assert.rejects(() => env.prune(configs, versionIds[0]!), /not eligible/);
  } finally {
    env.dispose();
  }
});

test.each(["untracked", "no hardlinks", "later used without hardlinks"])(
  "leaves an old release untouched when %s",
  async (reason) => {
    const { env, select, expireMetadata, directory, versionIds } = pruneFixture();
    try {
      if (reason === "untracked") {
        seed(join(directory(0), "support.dll"), "legacy cache");
        writeFileSync(join(directory(0), pruneMember), exePayload);
        await env.install(pruneConfig);
      } else if (reason === "no hardlinks") {
        await env.install(pruneWithoutLinks);
      } else {
        await env.install(pruneConfig);
        await env.install(pruneWithoutLinks);
      }
      select(2);
      expireMetadata();
      await env.install(pruneConfig);
      assert.deepEqual(await env.prune([pruneConfig]), []);
      await assert.rejects(() => env.prune([pruneConfig], versionIds[0]!), /not eligible/);
      assert.ok(fs.existsSync(join(directory(0), "support.dll")));
    } finally {
      env.dispose();
    }
  },
);

test("rechecks the target before deleting and preserves active or redirected contents", async () => {
  const { env, select, expireMetadata, directory, versionIds } = pruneFixture();
  try {
    await env.install(pruneConfig);
    select(2);
    expireMetadata();
    await env.install(pruneConfig);
    assert.deepEqual(await env.prune([pruneConfig]), [versionIds[0]]);

    const linked = env.path("outside-link.exe");
    linkSync(join(directory(0), pruneMember), linked);
    await assert.rejects(() => env.prune([pruneConfig], versionIds[0]!), /not eligible/);
    unlinkSync(linked);

    const external = env.path("external");
    const externalFile = join(external, "keep.txt");
    seed(externalFile, "do not delete");
    symlinkSync(external, join(directory(0), "junction"), "junction");
    await assert.rejects(() => env.prune([pruneConfig], versionIds[0]!), /not eligible/);
    assert.equal(readFileSync(externalFile, "utf8"), "do not delete");
    assert.ok(fs.existsSync(join(directory(0), pruneMember)));
  } finally {
    env.dispose();
  }
});

test("keeps a removal failure visible and lets the operator retry the same entry", async () => {
  const { env, select, expireMetadata, directory, versionIds } = pruneFixture();
  try {
    await env.install(pruneConfig);
    select(2);
    expireMetadata();
    await env.install(pruneConfig);
    const remove = fs.rmSync;
    const failsPartway = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (path === directory(0)) {
        unlinkSync(join(directory(0), "support.dll"));
        throw new Error("Executable is in use");
      }
      remove(path, options);
    });
    try {
      await assert.rejects(() => env.prune([pruneConfig], versionIds[0]!), /Executable is in use/);
    } finally {
      failsPartway.mockRestore();
    }
    assert.ok(fs.existsSync(`${directory(0)}.prune.json`));
    assert.deepEqual(await env.prune([pruneConfig]), [versionIds[0]]);
    assert.deepEqual(await env.prune([pruneConfig], versionIds[0]!), [versionIds[0]]);
  } finally {
    env.dispose();
  }
});

function assertLinkedTo(link: string, executable: string): void {
  const linkStat = statSync(link, { bigint: true });
  const executableStat = statSync(executable, { bigint: true });
  assert.ok(linkStat.isFile() && linkStat.nlink > 1n, `${link} is not a hard link`);
  assert.equal(linkStat.ino, executableStat.ino);
  assert.equal(linkStat.dev, executableStat.dev);
}

test("installs to a home-relative path and links an absolute alias in a different folder", async () => {
  const env = fixture();
  try {
    const alias = env.path("other folder/tool.exe");
    await env.install({
      ...direct,
      hardlinks: { [`~/${toolPath}`]: directAsset.name, [alias]: directAsset.name },
    });
    const executable = env.path(stored(direct.repo, "v3.0.0", directAsset.name));
    assertLinkedTo(env.path(toolPath), executable);
    assertLinkedTo(alias, executable);
    assert.deepEqual(readFileSync(alias), exePayload);
  } finally {
    env.dispose();
  }
});

test("recreates a missing alias without making another HTTP request", async () => {
  const env = fixture();
  try {
    const alias = env.path(aliasPath);
    await env.install(aliasedTool);
    unlinkSync(alias);
    env.requests.length = 0;
    await env.install(aliasedTool);
    assertLinkedTo(alias, env.path(stored(direct.repo, "v3.0.0", directAsset.name)));
    assert.deepEqual(env.requests, []);
  } finally {
    env.dispose();
  }
});

test.each([aliasPath, toolPath])("does not overwrite an unrelated file at %s", async (path) => {
  const env = fixture();
  try {
    await env.install(direct);
    const existing = env.path(path);
    writeFileSync(existing, exePayload);
    env.requests.length = 0;
    await assert.rejects(() => env.install(aliasedTool), /not managed by this GitHub package/);
    assert.deepEqual(readFileSync(existing), exePayload);
    assert.equal(statSync(existing).nlink, 1);
    const other = path === aliasPath ? toolPath : aliasPath;
    assert.equal(fs.existsSync(env.path(other)), false);
    assert.deepEqual(env.requests, []);
  } finally {
    env.dispose();
  }
});

test.each([`~/${toolPath}`, ".local/bin/../bin/tool.exe"])(
  "rejects an alias that collides with the installation path: %s",
  async (alias) => {
    const env = fixture();
    try {
      const hardlinks = { [toolPath]: directAsset.name, [alias]: directAsset.name };
      await assert.rejects(() => env.install({ ...direct, hardlinks }), /Duplicate hardlink/);
      assert.deepEqual(env.requests, [directLatest]);
    } finally {
      env.dispose();
    }
  },
);

test("never replaces a file inside the package store with a public hardlink", async () => {
  const env = fixture();
  try {
    const destination = stored(direct.repo, "v2.0.0", "archive.zip", "support.dll");
    seed(env.path(destination), "previous companion file");
    const hardlinks = { [destination]: directAsset.name };
    await assert.rejects(() => env.install({ ...direct, hardlinks }), /inside the GitHub store/);
    assert.equal(readFileSync(env.path(destination), "utf8"), "previous companion file");
    assert.deepEqual(env.requests, [directLatest]);
  } finally {
    env.dispose();
  }
});

test("rejects a published path whose parent resolves into the package store", async () => {
  const env = fixture();
  try {
    const file = env.path(stored(direct.repo, "v2.0.0", "archive.zip", "support.dll"));
    seed(file, "previous companion file");
    symlinkSync(dirname(file), env.path("other folder"), "junction");
    const hardlinks = { "other folder/support.dll": directAsset.name };
    await assert.rejects(() => env.install({ ...direct, hardlinks }), /inside the GitHub store/);
    assert.equal(readFileSync(file, "utf8"), "previous companion file");
    assert.deepEqual(env.requests, [directLatest]);
  } finally {
    env.dispose();
  }
});

const cwdRoot = parse(process.cwd()).root;
test.skipIf(
  process.platform !== "win32" || cwdRoot.toLowerCase() !== parse(tmpdir()).root.toLowerCase(),
)("resolves a Windows drive-relative path against the drive working directory", async () => {
  const env = fixture();
  try {
    const target = env.path(toolPath);
    const driveRelative = `${cwdRoot.slice(0, 2)}${relative(process.cwd(), target)}`;
    await env.install({ ...direct, hardlinks: { [driveRelative]: directAsset.name } });
    assert.deepEqual(readFileSync(target), exePayload);
  } finally {
    env.dispose();
  }
});

test("switches both links to the new release and retains the previous one", async () => {
  const oldPayload = Buffer.concat([exePayload, Buffer.from("previous executable")]);
  const oldAsset = downloadable(direct.repo, "v2.0.0", "tool-2.0.0-windows-x64.exe", oldPayload);
  let latest = release("v2.0.0", [oldAsset]);
  const env = fixture({
    [directLatest]: () => Response.json(latest),
    [oldAsset.browser_download_url]: () => new Response(oldPayload),
  });
  try {
    await env.install(aliasedTool);
    const link = env.path(toolPath);
    const alias = env.path(aliasPath);
    assertLinkedTo(alias, env.path(stored(direct.repo, "v2.0.0", oldAsset.name)));

    latest = release("v3.0.0", [directAsset]);
    ageLatestMetadata(env, direct.repo, metadataLifetimeMs - 60_000);
    await env.install(aliasedTool);
    assertLinkedTo(alias, env.path(stored(direct.repo, "v2.0.0", oldAsset.name)));

    ageLatestMetadata(env, direct.repo, metadataLifetimeMs);
    await env.install(aliasedTool);
    const executable = env.path(stored(direct.repo, "v3.0.0", directAsset.name));
    assertLinkedTo(link, executable);
    assertLinkedTo(alias, executable);
    assert.deepEqual(readFileSync(alias), exePayload);
    assert.deepEqual(
      readFileSync(env.path(stored(direct.repo, "v2.0.0", oldAsset.name))),
      oldPayload,
    );
  } finally {
    env.dispose();
  }
});

test("retains and reuses the current archive release when its tag contains a slash", async () => {
  const repo = "windirstat/windirstat";
  const tag = "release/v2.9.3";
  const member = "x64/WinDirStat.exe";
  const latestUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  const asset = downloadable(repo, tag, "WinDirStat.zip", "archive");
  const packageConfig = {
    repo,
    asset: String.raw`^WinDirStat\.zip$`,
    hardlinks: { "~/.local/bin/WinDirStat.exe": member },
  };
  const env = fixture(
    {
      [latestUrl]: () => Response.json(release(tag, [asset])),
      [asset.browser_download_url]: () => new Response("archive"),
    },
    exePayload,
    [member],
  );
  try {
    const previous = env.path(stored(repo, "v2.9.2", asset.name, member));
    seed(previous, "previous executable");
    await env.install(packageConfig);
    assertLinkedTo(
      env.path(".local/bin/WinDirStat.exe"),
      env.path(stored(repo, "release%2Fv2.9.3", asset.name, member)),
    );
    assert.equal(readFileSync(previous, "utf8"), "previous executable");
    const companion = stored(repo, "release%2Fv2.9.3", asset.name, "support.dll");
    assert.equal(readFileSync(env.path(companion), "utf8"), "companion file");

    env.requests.length = 0;
    await env.install(packageConfig);
    assert.deepEqual(env.requests, []);
  } finally {
    env.dispose();
  }
});

test.each([
  { payload: "not a Windows executable", problem: "a nonexecutable asset" },
  { payload: exePayload.subarray(0, -1), problem: "a truncated PE section table" },
])("keeps the previous standalone binary if GitHub serves $problem", async ({ payload }) => {
  const invalidAsset = downloadable(direct.repo, "v3.0.0", directAsset.name, payload);
  const env = fixture({
    [directLatest]: () => Response.json(release("v3.0.0", [invalidAsset])),
    [invalidAsset.browser_download_url]: () => new Response(payload),
  });
  try {
    const target = env.path(defaultToolPath);
    seed(target, "previous executable");
    await assert.rejects(() => env.install(direct), /Not a Windows executable/);
    assert.equal(readFileSync(target, "utf8"), "previous executable");
  } finally {
    env.dispose();
  }
});

test("reuses latest metadata while GitHub is rate-limited", async () => {
  let rateLimited = false;
  const env = fixture({
    [directLatest]: () =>
      rateLimited
        ? new Response(null, { status: 403 })
        : Response.json(release("v3.0.0", [directAsset])),
  });
  try {
    await env.install(direct);
    rateLimited = true;
    env.requests.length = 0;
    await env.install(direct);
    assert.deepEqual(env.requests, []);
  } finally {
    env.dispose();
  }
});

test("fetches fresh metadata when the cached file is corrupt", async () => {
  const env = fixture();
  try {
    seed(latestMetadataPath(env, direct.repo), "{ broken JSON");
    await env.install(direct);
    assert.deepEqual(env.requests, [directLatest, directAsset.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test("refetches the release list if cached JSON contains invalid entries", async () => {
  const env = fixture();
  try {
    seed(env.path(".cache/dotfiles/github-releases/autohotkey+autohotkey.list.json"), "[null]");
    await env.install(ahk2);
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage, assetV2.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test("bootstrap installs do not read or update the user metadata cache", async () => {
  const env = fixture();
  try {
    const cachePath = latestMetadataPath(env, direct.repo);
    const cachedMetadata = JSON.stringify([release("v1.0.0")]);
    seed(cachePath, cachedMetadata);
    await env.install(direct, { cacheMetadata: false });
    assert.deepEqual(env.requests, [directLatest, directAsset.browser_download_url]);
    assert.equal(readFileSync(cachePath, "utf8"), cachedMetadata);
  } finally {
    env.dispose();
  }
});

test("reports the GitHub rate limit reset time without caching the failure", async () => {
  const resetSeconds = 1_796_884_174;
  const resetTime = new Date(resetSeconds * 1000).toLocaleString(undefined, {
    timeZoneName: "short",
  });
  let rateLimited = true;
  const env = fixture({
    [directLatest]: () =>
      rateLimited
        ? new Response(null, {
            status: 403,
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetSeconds) },
          })
        : Response.json(release("v3.0.0", [directAsset])),
  });
  try {
    await assert.rejects(() => env.install(direct), {
      message: `GitHub release request failed: HTTP 403 (${directLatest}): GitHub API rate limit reached. Retry after ${resetTime}.`,
    });
    rateLimited = false;
    await env.install(direct);
    assert.deepEqual(env.requests, [directLatest, directLatest, directAsset.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test.each([
  { message: "You have exceeded a secondary rate limit.", isRateLimited: true },
  { message: "Forbidden", isRateLimited: false },
])(
  "distinguishes a secondary rate limit from an ordinary 403: $message",
  async ({ message, isRateLimited }) => {
    const env = fixture({ [directLatest]: () => Response.json({ message }, { status: 403 }) });
    try {
      const failure = `GitHub release request failed: HTTP 403 (${directLatest})`;
      const expected = isRateLimited
        ? `${failure}: GitHub API rate limit reached. Wait at least one minute before retrying.`
        : failure;
      await assert.rejects(() => env.install(direct), { message: expected });
    } finally {
      env.dispose();
    }
  },
);

test("leaves the link path untouched and no staged link behind when the replacement is refused", async () => {
  const env = fixture();
  const target = env.path(defaultToolPath);
  const rename = fs.renameSync;
  try {
    const previous = env.path(`.local/opt/github/${direct.repo}/v2.0.0/tool.exe`);
    seed(previous, "previous executable");
    mkdirSync(dirname(target), { recursive: true });
    linkSync(previous, target);
    const blockReplacement = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === target) throw Object.assign(new Error("Executable is in use"), { code: "EPERM" });
      rename(from, to);
    });
    try {
      await assert.rejects(() => env.install(direct), /Executable is in use/);
    } finally {
      blockReplacement.mockRestore();
    }
    assert.equal(readFileSync(target, "utf8"), "previous executable");
    assert.deepEqual(readdirSync(env.path(".local/bin")), [directAsset.name]);
  } finally {
    env.dispose();
  }
});

test("preserves both AutoHotkey versions and their companion files", async () => {
  const env = fixture();
  try {
    await env.install(ahk1);
    await env.install(ahk2);
    const v1 = stored(ahkRepo, "v" + pinnedV1, assetV1.name, "support.dll");
    const v2 = stored(ahkRepo, "v" + newestV2, assetV2.name, "support.dll");
    assert.equal(readFileSync(env.path(v1), "utf8"), "companion file");
    assert.equal(readFileSync(env.path(v2), "utf8"), "companion file");
  } finally {
    env.dispose();
  }
});

test("installs the latest stable release in the requested major and expands its version in the asset pattern", async () => {
  const env = fixture();
  try {
    const previous = env.path(`.local/opt/github/${ahkRepo}/v${olderV2}/AutoHotkey2.exe`);
    seed(previous, olderV2);
    const link = env.path(ahk2Path);
    mkdirSync(dirname(link), { recursive: true });
    linkSync(previous, link);
    await env.install(ahk2);
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage, assetV2.browser_download_url]);
    assert.deepEqual(
      readFileSync(env.path(ahk2Path)),
      Buffer.concat([exePayload, Buffer.from(newestV2)]),
    );
  } finally {
    env.dispose();
  }
});

test("LATEST_UNSTABLE selects a prerelease even when a stable release is newer", async () => {
  const env = fixture();
  try {
    await env.install({ ...ahk2, tag_regex: "^{{LATEST_UNSTABLE}}$" });
    assert.deepEqual(env.requests, [
      v2FirstPage,
      v2SecondPage,
      assetPrerelease.browser_download_url,
    ]);
  } finally {
    env.dispose();
  }
});

test.each(["LATEST_MAJOR2_UNSTABLE", "LATEST_MAJOR2_MINOR11_PATCH0_UNSTABLE"])(
  "%s selects only published prereleases in the requested series",
  async (variable) => {
    const env = fixture({
      [v2FirstPage]: () =>
        Response.json([
          release("v3.0.0-beta.1", [], { prerelease: true, published_at: "2026-11-29T00:00:00Z" }),
          release("v2.11.0-beta.2", [], {
            draft: true,
            prerelease: true,
            published_at: "2026-11-29T00:00:00Z",
          }),
          release("v2.11.0", [], { published_at: "2026-11-29T00:00:00Z" }),
          release(`v${newerPrerelease}`, [assetPrerelease], { prerelease: true }),
        ]),
    });
    try {
      await env.install({ ...ahk2, tag_regex: `^{{${variable}}}$` });
      assert.deepEqual(env.requests, [v2FirstPage, assetPrerelease.browser_download_url]);
    } finally {
      env.dispose();
    }
  },
);

test("resolves LATEST_STABLE without a version filter and escapes the tag", async () => {
  const version = `${newestV2}+build`;
  const asset = downloadable(ahkRepo, `v${version}`, `AutoHotkey_${version}.zip`, version);
  const env = fixture({
    [v2FirstPage]: () =>
      Response.json([
        release("v1.0.0"),
        release(`v${newerPrerelease}`, [assetPrerelease], {
          prerelease: true,
          published_at: "2026-11-28T00:00:00Z",
        }),
        release(`v${version}`, [asset], { published_at: "2026-11-27T00:00:00Z" }),
      ]),
    [asset.browser_download_url]: () => new Response(version),
  });
  try {
    await env.install({ ...ahk2, tag_regex: "^{{LATEST_STABLE}}$" });
    assert.deepEqual(env.requests, [v2FirstPage, asset.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test("selects the most recently published release among plain regex matches", async () => {
  const env = fixture();
  try {
    await env.install({ ...ahk2, tag_regex: String.raw`^v2\.[0-9]+\.[0-9]+$` });
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage, assetV2.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test("preserves literal braces outside the variable syntax in tag_regex", async () => {
  const version = "2.0.0{{QA-PASS}}";
  const asset = downloadable(ahkRepo, `v${version}`, `AutoHotkey_${version}.zip`, version);
  const downloadUrl = new URL(asset.browser_download_url).href;
  const env = fixture({
    [v2FirstPage]: () => Response.json([release(`v${version}`, [asset])]),
    [downloadUrl]: () => new Response(version),
  });
  try {
    await env.install({ ...ahk2, tag_regex: String.raw`^v2\.0\.0{{QA-PASS}}$` });
    assert.deepEqual(env.requests, [v2FirstPage, downloadUrl]);
  } finally {
    env.dispose();
  }
});

test.each([
  { variable: "LATEST_MAJOR2_MINOR10_STABLE", incompatibleTag: "v2.100.0" },
  { variable: "LATEST_MAJOR2_MINOR10_PATCH0_STABLE", incompatibleTag: "v2.10.10" },
])("$variable matches the full version components", async ({ variable, incompatibleTag }) => {
  const env = fixture({
    [v2FirstPage]: () =>
      Response.json([
        release(incompatibleTag, [], { published_at: "2026-11-29T00:00:00Z" }),
        release(`v${newestV2}`, [assetV2]),
      ]),
  });
  try {
    await env.install({ ...ahk2, tag_regex: `^{{${variable}}}$` });
    assert.deepEqual(env.requests, [v2FirstPage, assetV2.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test.each(["LATEST_MAJOR4_STABLE", "LATEST_MAJOR2_MINOR10_UNSTABLE"])(
  "fails without downloading when %s matches no release",
  async (variable) => {
    const env = fixture();
    try {
      await assert.rejects(
        () => env.install({ ...ahk2, tag_regex: `^{{${variable}}}$` }),
        new RegExp(`tag_regex could not resolve ${variable}`),
      );
      assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage]);
    } finally {
      env.dispose();
    }
  },
);

test("does not make HTTP requests when the link already points at the cached release", async () => {
  const env = fixture();
  try {
    await env.install(ahk2);
    env.requests.length = 0;
    await env.install(ahk2);
    assert.deepEqual(env.requests, []);
  } finally {
    env.dispose();
  }
});

test("installs the exact release selected by the literal tag", async () => {
  const env = fixture();
  try {
    await env.install(ahk1);
    assert.deepEqual(
      readFileSync(env.path(ahk1Path)),
      Buffer.concat([exePayload, Buffer.from(pinnedV1)]),
    );
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage, assetV1.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test("shares the complete paginated release list between a pinned tag and a tag pattern", async () => {
  const env = fixture();
  try {
    await env.install(ahk1);
    env.requests.length = 0;
    await env.install(ahk2);
    assert.deepEqual(env.requests, [assetV2.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test.each([0, 2])("fails before downloading when %i assets match", async (count) => {
  const assets = Array.from({ length: count }, (_, index) => ({
    ...directAsset,
    name: `tool-${index}-windows-x64.exe`,
  }));
  const env = fixture({ [directLatest]: () => Response.json(release("v3.0.0", assets)) });
  try {
    await assert.rejects(() => env.install(direct), new RegExp(`found ${count}`));
    assert.deepEqual(env.requests, [directLatest]);
  } finally {
    env.dispose();
  }
});

test.each([
  { error: /HTTP 503/, response: () => new Response(null, { status: 503 }) },
  { error: /Incomplete download/, response: () => new Response("short") },
  { error: /Digest does not match/, response: () => new Response("2.10.1") },
  {
    error: /Not a Windows executable/,
    response: () => new Response(newestV2),
    extractedMember: Buffer.from("not a Windows executable"),
  },
])(
  "keeps the previous executable on update failures: $error",
  async ({ error, response, extractedMember }) => {
    const env = fixture({ [assetV2.browser_download_url]: response }, extractedMember);
    try {
      const target = env.path(ahk2Path);
      seed(target, olderV2);
      await assert.rejects(() => env.install(ahk2), error);
      assert.equal(readFileSync(target, "utf8"), olderV2);
      assert.deepEqual(readdirSync(dirname(target)), [basename(target)]);
    } finally {
      env.dispose();
    }
  },
);

test.each([
  "../tool.exe",
  "C:/tool.exe",
  String.raw`\\server\share\tool.exe`,
  "~/.local/bin/tool.exe",
])("accepts a hardlink destination in Windows path syntax: %s", (path) => {
  const hardlinks = { [path]: directAsset.name };
  assert.deepEqual(parseGitHubPackage({ ...direct, hardlinks }, "github").hardlinks, hardlinks);
});

test.each(["../tool.exe", "C:/tool.exe", ".local/bin/NUL.exe", "nested./tool.exe"])(
  "rejects unsafe hardlink source paths: %s",
  (member) => {
    assert.throws(
      () => parseGitHubPackage({ ...direct, hardlinks: { [toolPath]: member } }, "github"),
      /relative .exe path/,
    );
  },
);

test.each(["extract", "to", "alias"])("rejects the old %s field", (key) => {
  assert.throws(
    () => parseGitHubPackage({ ...direct, [key]: "tool.exe" }, "github"),
    /unknown field/,
  );
});

test("only expands a ZIP when hardlinks are omitted", async () => {
  const env = fixture();
  try {
    const config = { repo: ahk1.repo, asset: ahk1.asset, tag: ahk1.tag };
    await env.install(config);
    const companion = stored(ahkRepo, "v" + pinnedV1, assetV1.name, "support.dll");
    assert.equal(readFileSync(env.path(companion), "utf8"), "companion file");
    assert.equal(fs.existsSync(env.path(".local/bin")), false);
  } finally {
    env.dispose();
  }
});

test("publishes valid ZIP members even when another member is missing", async () => {
  const env = fixture();
  try {
    const missing = ".local/bin/missing.exe";
    const hardlinks = { [missing]: "missing.exe", ...ahk1.hardlinks };
    await assert.rejects(() => env.install({ ...ahk1, hardlinks }), /Missing executable/);
    assert.equal(fs.existsSync(env.path(missing)), false);
    assertLinkedTo(
      env.path(ahk1Path),
      env.path(stored(ahkRepo, `v${pinnedV1}`, assetV1.name, "AutoHotkeyU64.exe")),
    );
  } finally {
    env.dispose();
  }
});

test("expands {{VERSION}} in the ZIP member path with the release tag", async () => {
  const repo = "example/archive";
  const version = "3.0.0";
  const asset = downloadable(repo, `v${version}`, `tool-${version}-windows-x64.zip`, "zip");
  const env = fixture(
    {
      [`https://api.github.com/repos/${repo}/releases/latest`]: () =>
        Response.json(release(`v${version}`, [asset])),
      [asset.browser_download_url]: () => new Response("zip"),
    },
    undefined,
    [`tool-${version}-windows-x64/tool.exe`],
  );
  try {
    await env.install({
      repo,
      asset: String.raw`^tool-{{VERSION}}-windows-x64\.zip$`,
      hardlinks: { [toolPath]: "tool-{{VERSION}}-windows-x64/tool.exe" },
    });
    assert.ok(readFileSync(env.path(".local/bin/tool.exe")).includes("zip"));
    assert.deepEqual(env.requests, [
      `https://api.github.com/repos/${repo}/releases/latest`,
      asset.browser_download_url,
    ]);
  } finally {
    env.dispose();
  }
});

test("validates regex patterns and their variables before requesting releases", () => {
  assert.throws(() => parseGitHubPackage({ repo: direct.repo }, "github"), /asset is required/);
  assert.throws(
    () => parseGitHubPackage({ ...direct, asset: "[" }, "github"),
    /asset is not a valid regular expression/,
  );
  assert.throws(
    () => parseGitHubPackage({ ...direct, tag_regex: "[" }, "github"),
    /tag_regex is not a valid regular expression/,
  );
  assert.throws(
    () => parseGitHubPackage({ ...direct, tag_regex: "^{{VERSION}}$" }, "github"),
    /tag_regex has an unknown variable: VERSION/,
  );
  assert.throws(
    () => parseGitHubPackage({ ...direct, asset: "^{{LATEST}}$" }, "github"),
    /asset has an unknown variable: LATEST/,
  );
  assert.throws(
    () =>
      parseGitHubPackage({ ...direct, hardlinks: { [toolPath]: "{{LATEST}}/tool.exe" } }, "github"),
    /Unknown hardlinks variable: LATEST/,
  );
});

test("rejects combining a literal tag and a regex", () => {
  assert.throws(
    () => parseGitHubPackage({ ...direct, tag: "v2.0.0", tag_regex: "^v2" }, "github"),
    /tag and github.tag_regex cannot be combined/,
  );
});

test("rejects a standalone major field", () => {
  assert.throws(
    () => parseGitHubPackage({ ...direct, major: 2 }, "github"),
    /unknown field: major/,
  );
});

test.each([
  "LATEST",
  "LATEST_MAJOR2",
  "LATEST_MINOR10_STABLE",
  "LATEST_MAJOR2_PATCH3_STABLE",
  "LATEST_MAJOR_STABLE",
  "LATEST_MAJOR-2_STABLE",
  "LATEST_MAJOR2_STABLE_UNSTABLE",
])("rejects an invalid latest variable: %s", (variable) => {
  assert.throws(
    () => parseGitHubPackage({ ...direct, tag_regex: `^{{${variable}}}$` }, "github"),
    /tag_regex has an unknown variable/,
  );
});
