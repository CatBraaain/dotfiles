import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { writeWindowsNpmPiFixture } from "./test-support/windows-npm-fixture";

const node = process.platform === "win32" && Bun.which("node.exe");
const npm = process.platform === "win32" && Bun.which("npm.cmd");
const nativeTest = test.skipIf(!node || !npm);
const PI_PACKAGE = "@earendil-works/pi-coding-agent";
const syntheticToken = "synthetic-npm-auth-token";
const resolver = join(import.meta.dir, "windows-pi-command.ts");

function withFixture(run: (fixture: ReturnType<typeof createFixture>) => void): void {
  const root = mkdtempSync(join(tmpdir(), "pi-mux-npm-cache-"));
  try {
    run(createFixture(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function createFixture(root: string) {
  assert.ok(node && npm);
  const appData = join(root, "roaming");
  const localAppData = join(root, "local");
  const profile = join(root, "home");
  const userConfig = join(profile, ".npmrc");
  const prefix = join(appData, "npm");
  const cache = join(localAppData, "pi-mux", "npm-pi-command.json");
  const program = join(root, "probe.ts");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        /^(SystemRoot|SystemDrive|ComSpec|PATHEXT|PROCESSOR_ARCHITECTURE)$/i.test(key),
      ),
    ),
    APPDATA: appData,
    LOCALAPPDATA: localAppData,
    USERPROFILE: profile,
    TMP: root,
    TEMP: root,
    PATH: [dirname(node), dirname(npm)].join(";"),
    NODE_UNC_HOST_ALLOWLIST: "wsl.localhost",
  };
  mkdirSync(profile);
  writeFileSync(userConfig, `//registry.npmjs.org/:_authToken=${syntheticToken}\n`);
  writeWindowsNpmPiFixture(prefix, "");
  writeFileSync(
    program,
    `
import { windowsNpmPiCommand } from ${JSON.stringify(resolver)};
const original = Bun.spawnSync;
let npmQueries = 0;
Bun.spawnSync = (...args) => {
  const command = args[0];
  if (Array.isArray(command) && command.slice(2).join(" ") === "root --global") npmQueries++;
  return original(...args);
};
try {
  const [, entry] = windowsNpmPiCommand();
  console.log(JSON.stringify({ entry, npmQueries }));
} catch (error) {
  console.log(JSON.stringify({ npmQueries, error: error.message }));
}
`,
  );
  return { env, root, prefix, cache, userConfig, program };
}

function probe(fixture: ReturnType<typeof createFixture>, extraEnv: NodeJS.ProcessEnv = {}) {
  const result = Bun.spawnSync([process.execPath, fixture.program], {
    cwd: fixture.root,
    env: { ...fixture.env, ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 10_000,
    windowsHide: true,
  });
  assert.equal(result.exitCode, 0, result.stderr.toString());
  return JSON.parse(result.stdout.toString()) as {
    entry?: string;
    npmQueries: number;
    error?: string;
  };
}

function packageDirectory(prefix: string): string {
  return join(prefix, "node_modules", PI_PACKAGE);
}

function resolvedEntry(prefix: string, entry = "cli.js"): string {
  return realpathSync(join(packageDirectory(prefix), entry));
}

nativeTest("reuses the verified default npm entry in a new process without starting npm", () => {
  withFixture((fixture) => {
    assert.equal(existsSync(fixture.cache), false);
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry, npmQueries: 0 });
    assert.equal(readFileSync(fixture.cache, "utf8").includes(syntheticToken), false);
  });
});

nativeTest("re-resolves a missing or corrupt cache and ignores a substituted entry", () => {
  withFixture((fixture) => {
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    const cache = readFileSync(fixture.cache, "utf8");
    const otherPrefix = join(fixture.root, "valid-other-installation");
    writeWindowsNpmPiFixture(otherPrefix, "");
    const substitutedCache = cache.replace(
      JSON.stringify(entry),
      JSON.stringify(resolvedEntry(otherPrefix)),
    );
    assert.notEqual(substitutedCache, cache);
    for (const replacement of ["{invalid JSON", substitutedCache, undefined]) {
      if (replacement === undefined) rmSync(fixture.cache);
      else writeFileSync(fixture.cache, replacement);
      assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
      assert.deepEqual(probe(fixture), { entry, npmQueries: 0 });
    }
  });
});

nativeTest("re-resolves an updated or missing package entry", () => {
  withFixture((fixture) => {
    const directory = packageDirectory(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry: resolvedEntry(fixture.prefix), npmQueries: 1 });
    writeFileSync(join(directory, "cli.js"), "// updated\n");
    assert.deepEqual(probe(fixture), { entry: resolvedEntry(fixture.prefix), npmQueries: 1 });
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: PI_PACKAGE, bin: { pi: "updated.js" } }),
    );
    writeFileSync(join(directory, "updated.js"), "");
    assert.deepEqual(probe(fixture), {
      entry: resolvedEntry(fixture.prefix, "updated.js"),
      npmQueries: 1,
    });
    assert.deepEqual(probe(fixture), {
      entry: resolvedEntry(fixture.prefix, "updated.js"),
      npmQueries: 0,
    });
    rmSync(join(directory, "updated.js"));
    const missing = probe(fixture);
    assert.equal(missing.npmQueries, 1);
    assert.match(missing.error ?? "", /Cannot resolve npm-installed Windows pi/);
  });
});

nativeTest(
  "re-resolves a changed absolute prefix and does not reuse the old existing entry",
  () => {
    withFixture((fixture) => {
      const first = join(fixture.root, "first");
      const second = join(fixture.root, "second prefix");
      writeWindowsNpmPiFixture(first, "");
      writeWindowsNpmPiFixture(second, "");
      for (const prefix of [first, second]) {
        const env = { npm_config_prefix: prefix };
        const entry = resolvedEntry(prefix);
        assert.deepEqual(probe(fixture, env), { entry, npmQueries: 1 });
        assert.deepEqual(probe(fixture, env), { entry, npmQueries: 0 });
      }
    });
  },
);

nativeTest("re-resolves when user or global npm configuration changes", () => {
  withFixture((fixture) => {
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    writeFileSync(fixture.userConfig, "registry=https://registry.npmjs.org/\n");
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry, npmQueries: 0 });

    const configuredPrefix = join(fixture.root, "global-config-prefix");
    writeWindowsNpmPiFixture(configuredPrefix, "");
    const globalConfig = join(fixture.prefix, "etc", "npmrc");
    mkdirSync(dirname(globalConfig));
    writeFileSync(globalConfig, `prefix=${configuredPrefix}\n`);
    const changedEntry = resolvedEntry(configuredPrefix);
    assert.deepEqual(probe(fixture), { entry: changedEntry, npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry: changedEntry, npmQueries: 1 });
  });
});

nativeTest("reuses the cache when PATH still selects the same Node and npm", () => {
  withFixture((fixture) => {
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    const env = { PATH: `${fixture.env.PATH};${fixture.root}` };
    assert.deepEqual(probe(fixture, env), { entry, npmQueries: 0 });
  });
});

nativeTest("re-resolves when PATH selects a different Node executable", () => {
  withFixture((fixture) => {
    assert.ok(node);
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    const alternate = join(fixture.root, "other-node");
    mkdirSync(alternate);
    copyFileSync(node, join(alternate, "node.exe"));
    const env = { PATH: `${alternate};${fixture.env.PATH}` };
    assert.deepEqual(probe(fixture, env), { entry, npmQueries: 1 });
    assert.deepEqual(probe(fixture, env), { entry, npmQueries: 0 });
  });
});

nativeTest(
  "reuses the cache across processes with registry and scoped auth environment settings",
  () => {
    withFixture((fixture) => {
      const registry = "https://registry.example.test/";
      const env = {
        NPM_CONFIG_REGISTRY: registry,
        "npm_config_//registry.example.test/:_authToken": syntheticToken,
      };
      const entry = resolvedEntry(fixture.prefix);
      assert.deepEqual(probe(fixture, env), { entry, npmQueries: 1 });
      assert.deepEqual(probe(fixture, env), { entry, npmQueries: 0 });
      const cached = readFileSync(fixture.cache, "utf8");
      assert.equal(cached.includes(registry) || cached.includes(syntheticToken), false);
    });
  },
);

nativeTest("uses npm for custom config locations, Node options and npmrc substitutions", () => {
  withFixture((fixture) => {
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry, npmQueries: 0 });
    for (const env of [
      { HOME: dirname(fixture.userConfig) },
      { NODE_OPTIONS: "--no-warnings" },
      { npm_config_userconfig: fixture.userConfig },
      { NPM_CONFIG_REGISTRY: "${REGISTRY_URL}", REGISTRY_URL: "https://registry.example.test/" },
    ]) {
      assert.deepEqual(probe(fixture, env), { entry, npmQueries: 1 });
    }
    writeFileSync(fixture.userConfig, "${NPM_SETTING}=${NPM_LOCATION}\n");
    const configuredPrefix = join(fixture.root, "substitution-prefix");
    writeWindowsNpmPiFixture(configuredPrefix, "");
    const env = { NPM_SETTING: "prefix", NPM_LOCATION: configuredPrefix };
    const changedEntry = resolvedEntry(configuredPrefix);
    assert.deepEqual(probe(fixture, env), { entry: changedEntry, npmQueries: 1 });
    assert.deepEqual(probe(fixture, env), { entry: changedEntry, npmQueries: 1 });
  });
});

nativeTest("re-resolves a retargeted pi package junction", () => {
  withFixture((fixture) => {
    const directory = packageDirectory(fixture.prefix);
    const first = join(fixture.root, "linked-first");
    const second = join(fixture.root, "linked-second");
    writeWindowsNpmPiFixture(first, "");
    writeWindowsNpmPiFixture(second, "");
    rmSync(directory, { recursive: true });
    symlinkSync(packageDirectory(first), directory, "junction");
    assert.deepEqual(probe(fixture), { entry: resolvedEntry(first), npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry: resolvedEntry(first), npmQueries: 0 });
    rmSync(directory);
    symlinkSync(packageDirectory(second), directory, "junction");
    assert.deepEqual(probe(fixture), { entry: resolvedEntry(second), npmQueries: 1 });
  });
});

nativeTest("rejects an entry whose real path moved outside the package", () => {
  withFixture((fixture) => {
    const directory = packageDirectory(fixture.prefix);
    const binDirectory = join(directory, "bin");
    mkdirSync(binDirectory);
    writeFileSync(join(binDirectory, "cli.js"), "");
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: PI_PACKAGE, bin: { pi: "bin/cli.js" } }),
    );
    const entry = resolvedEntry(fixture.prefix, "bin/cli.js");
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry, npmQueries: 0 });
    const outside = join(fixture.root, "outside-package");
    writeWindowsNpmPiFixture(outside, "");
    rmSync(binDirectory, { recursive: true });
    symlinkSync(packageDirectory(outside), binDirectory, "junction");
    const rejected = probe(fixture);
    assert.equal(rejected.npmQueries, 1);
    assert.match(rejected.error ?? "", /Pi entry point resolves outside its package/);
  });
});

nativeTest("returns the verified entry even when cache I/O fails", () => {
  withFixture((fixture) => {
    mkdirSync(fixture.cache, { recursive: true });
    const entry = resolvedEntry(fixture.prefix);
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
    assert.deepEqual(probe(fixture), { entry, npmQueries: 1 });
  });
});
