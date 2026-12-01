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
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, parse, relative } from "node:path";
import { installGitHubPackage, parseGitHubPackage } from "./github-release-installer.ts";

const ahkRepo = "AutoHotkey/AutoHotkey";
const ahkReleases = `https://api.github.com/repos/${ahkRepo}/releases`;
const pinnedV1 = "1.1.37.02";
const ahk1 = {
  repo: ahkRepo,
  tag: `v${pinnedV1}`,
  asset: String.raw`^AutoHotkey_{{VERSION}}\.zip$`,
  extract: "AutoHotkeyU64.exe",
  to: ".local/bin/AutoHotkey1.exe",
};
const ahk2 = {
  repo: ahkRepo,
  tag_regex: "^{{LATEST_MAJOR2_STABLE}}$",
  asset: String.raw`^AutoHotkey_{{VERSION}}\.zip$`,
  extract: "AutoHotkey64.exe",
  to: ".local/bin/AutoHotkey2.exe",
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
  allowedMembers: readonly string[] = [],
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
    (args, options?: { stdout?: unknown }) => {
      assert.ok(Array.isArray(args));
      const [command, flag, archive, separator, member] = args;
      assert.deepEqual([command, flag, separator], ["tar.exe", "-xOf", "--"]);
      assert.ok(
        [ahk1.extract, ahk2.extract, ...allowedMembers].some((expected) => expected === member),
      );
      assert.ok(archive && typeof options?.stdout === "number");
      writeSync(
        options.stdout,
        extractedMember ?? Buffer.concat([exePayload, readFileSync(archive)]),
      );
      return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), exitCode: 0 } as ReturnType<
        typeof Bun.spawnSync
      >;
    },
  );

  return {
    requests,
    install: (raw: unknown) => installGitHubPackage(parseGitHubPackage(raw, "github"), userHome),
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

test("defaults to an executable named after the repo under .local/bin", async () => {
  const env = fixture();
  try {
    await env.install(direct);
    assert.deepEqual(readFileSync(env.path(".local/bin/tool.exe")), exePayload);
    assert.deepEqual(env.requests, [directLatest, directAsset.browser_download_url]);
  } finally {
    env.dispose();
  }
});

const toolPath = ".local/bin/tool.exe";
const aliasPath = ".local/bin/tool-alias.exe";
const aliasedTool = { ...direct, alias: `~/${aliasPath}` };

function stored(repo: string, tag: string, name: string): string {
  return `.local/opt/github/${repo}/${tag}/${name}`;
}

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
    await env.install({ ...direct, to: `~/${toolPath}`, alias });
    const executable = env.path(stored(direct.repo, "v3.0.0", "tool.exe"));
    assertLinkedTo(env.path(toolPath), executable);
    assertLinkedTo(alias, executable);
    assert.deepEqual(readFileSync(alias), exePayload);
  } finally {
    env.dispose();
  }
});

test("recreates a missing alias without downloading the executable again", async () => {
  const env = fixture();
  try {
    const target = env.path(toolPath);
    const alias = env.path(aliasPath);
    await env.install({ ...aliasedTool, to: target });
    unlinkSync(alias);
    env.requests.length = 0;
    await env.install({ ...aliasedTool, to: target });
    assertLinkedTo(alias, env.path(stored(direct.repo, "v3.0.0", "tool.exe")));
    assert.deepEqual(env.requests, [directLatest]);
  } finally {
    env.dispose();
  }
});

test("rejects an existing unrelated alias even if its bytes match", async () => {
  const env = fixture();
  try {
    await env.install(direct);
    const alias = env.path(aliasPath);
    writeFileSync(alias, exePayload);
    env.requests.length = 0;
    await assert.rejects(() => env.install(aliasedTool), /Alias already exists/);
    assert.deepEqual(readFileSync(alias), exePayload);
    assert.equal(statSync(alias).nlink, 1);
    assert.deepEqual(env.requests, []);
  } finally {
    env.dispose();
  }
});

test.each([toolPath, ".local/bin/../bin/tool.exe"])(
  "rejects an alias that collides with the installation path: %s",
  async (alias) => {
    const env = fixture();
    try {
      await assert.rejects(() => env.install({ ...direct, alias }), /Alias must differ/);
      assert.deepEqual(env.requests, []);
    } finally {
      env.dispose();
    }
  },
);

const cwdRoot = parse(process.cwd()).root;
test.skipIf(
  process.platform !== "win32" || cwdRoot.toLowerCase() !== parse(tmpdir()).root.toLowerCase(),
)("resolves a Windows drive-relative path against the drive working directory", async () => {
  const env = fixture();
  try {
    const target = env.path(toolPath);
    const driveRelative = `${cwdRoot.slice(0, 2)}${relative(process.cwd(), target)}`;
    await env.install({ ...direct, to: driveRelative });
    assert.deepEqual(readFileSync(target), exePayload);
  } finally {
    env.dispose();
  }
});

test("switches both links to the new release and removes the previous one", async () => {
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
    assertLinkedTo(alias, env.path(stored(direct.repo, "v2.0.0", "tool.exe")));

    latest = release("v3.0.0", [directAsset]);
    await env.install(aliasedTool);
    const executable = env.path(stored(direct.repo, "v3.0.0", "tool.exe"));
    assertLinkedTo(link, executable);
    assertLinkedTo(alias, executable);
    assert.deepEqual(readFileSync(alias), exePayload);
    assert.deepEqual(readdirSync(env.path(`.local/opt/github/${direct.repo}`)), ["v3.0.0"]);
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
    const target = env.path(".local/bin/tool.exe");
    seed(target, "previous executable");
    await assert.rejects(() => env.install(direct), /Not a Windows executable/);
    assert.equal(readFileSync(target, "utf8"), "previous executable");
  } finally {
    env.dispose();
  }
});

test("skips fetching when the link already points at the stored release", async () => {
  const env = fixture();
  try {
    await env.install(direct);
    env.requests.length = 0;
    await env.install(direct);
    assert.deepEqual(env.requests, [directLatest]);
  } finally {
    env.dispose();
  }
});

test("leaves the link path untouched and no staged link behind when the replacement is refused", async () => {
  const env = fixture();
  const target = env.path(toolPath);
  const rename = fs.renameSync;
  try {
    seed(target, "previous executable");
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
    assert.deepEqual(readdirSync(env.path(".local/bin")), ["tool.exe"]);
  } finally {
    env.dispose();
  }
});

test("keeps the previous release while it is in use and removes it on the next run", async () => {
  const oldPayload = Buffer.concat([exePayload, Buffer.from("previous executable")]);
  const oldAsset = downloadable(direct.repo, "v2.0.0", "tool-2.0.0-windows-x64.exe", oldPayload);
  let latest = release("v2.0.0", [oldAsset]);
  const env = fixture({
    [directLatest]: () => Response.json(latest),
    [oldAsset.browser_download_url]: () => new Response(oldPayload),
  });
  const rm = fs.rmSync;
  try {
    await env.install(direct);
    const previous = env.path(stored(direct.repo, "v2.0.0", "tool.exe"));
    latest = release("v3.0.0", [directAsset]);
    const blockRemoval = spyOn(fs, "rmSync").mockImplementation((path, options) => {
      if (String(path) === dirname(previous)) {
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      }
      rm(path, options);
    });
    try {
      await env.install(direct);
    } finally {
      blockRemoval.mockRestore();
    }
    assert.deepEqual(readFileSync(env.path(toolPath)), exePayload);
    assert.deepEqual(readFileSync(previous), oldPayload);

    env.requests.length = 0;
    await env.install(direct);
    assert.equal(fs.existsSync(previous), false);
    assert.deepEqual(env.requests, [directLatest]);
  } finally {
    env.dispose();
  }
});

test("installs the latest stable release in the requested major and expands its version in the asset pattern", async () => {
  const env = fixture();
  try {
    seed(env.path(ahk2.to), olderV2);
    await env.install(ahk2);
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage, assetV2.browser_download_url]);
    assert.deepEqual(
      readFileSync(env.path(ahk2.to)),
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
    const { repo, asset, extract, to } = ahk2;
    await env.install({ repo, asset, extract, to, tag_regex: String.raw`^v2\.[0-9]+\.[0-9]+$` });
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

test("does not fetch the archive when the link already points at the selected release", async () => {
  const env = fixture();
  try {
    await env.install(ahk2);
    env.requests.length = 0;
    await env.install(ahk2);
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage]);
  } finally {
    env.dispose();
  }
});

test("installs the exact release selected by the literal tag", async () => {
  const env = fixture();
  try {
    await env.install(ahk1);
    assert.deepEqual(
      readFileSync(env.path(ahk1.to)),
      Buffer.concat([exePayload, Buffer.from(pinnedV1)]),
    );
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage, assetV1.browser_download_url]);
  } finally {
    env.dispose();
  }
});

test("does not fetch the archive again for a stored pinned release", async () => {
  const env = fixture();
  try {
    await env.install(ahk1);
    env.requests.length = 0;
    await env.install(ahk1);
    assert.deepEqual(env.requests, [v2FirstPage, v2SecondPage]);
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
      const target = env.path(ahk2.to);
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
])("accepts a destination or alias in Windows path syntax: %s", (path) => {
  assert.equal(parseGitHubPackage({ ...direct, to: path }, "github").to, path);
  assert.equal(parseGitHubPackage({ ...direct, alias: path }, "github").alias, path);
});

test.each(["../tool.exe", "C:/tool.exe", ".local/bin/NUL.exe", "nested/[tool].exe"])(
  "rejects unsafe ZIP member paths: %s",
  (extract) => {
    assert.throws(
      () => parseGitHubPackage({ ...direct, to: toolPath, extract }, "github"),
      /relative .exe path/,
    );
  },
);

test("requires an explicit destination for an executable selected from a ZIP", () => {
  assert.throws(
    () => parseGitHubPackage({ ...direct, extract: "tool.exe" }, "github"),
    /to is required/,
  );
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
      extract: "tool-{{VERSION}}-windows-x64/tool.exe",
      to: ".local/bin/tool.exe",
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
    () => parseGitHubPackage({ ...direct, to: toolPath, extract: "{{LATEST}}/tool.exe" }, "github"),
    /extract has an unknown variable: LATEST/,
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
