import { afterEach, beforeEach, describe, it, spyOn, type Mock } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { camoufoxBrowserInstallDir, findPairedCamoufoxBrowser } from "./camoufox-browser";

const pairedBuild = "158.0.1-beta.41";

function withTempRoot(run: (root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "browse-camoufox-browser-"));
  try {
    run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function withCacheHome(value: string | undefined, run: () => void): void {
  const saved = process.env.XDG_CACHE_HOME;
  try {
    if (value === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = value;
    run();
  } finally {
    if (saved === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = saved;
  }
}

describe.skipIf(process.platform === "win32")("camoufoxBrowserInstallDir", () => {
  let homedirSpy: Mock<typeof os.homedir>;
  const home = "/fixture/home";
  beforeEach(() => {
    homedirSpy = spyOn(os, "homedir").mockReturnValue(home);
  });
  afterEach(() => homedirSpy.mockRestore());

  it("places the browser cache under XDG_CACHE_HOME when it is set", () => {
    withCacheHome("/fixture/cache", () => {
      assert.equal(camoufoxBrowserInstallDir(), join("/fixture/cache", "camoufox"));
    });
  });

  for (const value of [undefined, "", "   "]) {
    it(`falls back to ~/.cache when XDG_CACHE_HOME is ${JSON.stringify(value)}`, () => {
      withCacheHome(value, () => {
        assert.equal(camoufoxBrowserInstallDir(), join(home, ".cache", "camoufox"));
      });
    });
  }
});

describe.skipIf(process.platform === "win32")("findPairedCamoufoxBrowser", () => {
  function installBrowser(installDir: string, buildDir: string): string {
    const executable = join(installDir, "browsers", "official", buildDir, "camoufox-bin");
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, "browser fixture");
    return executable;
  }

  it("returns undefined when no browser is installed", () => {
    withTempRoot((root) => {
      assert.equal(findPairedCamoufoxBrowser(join(root, "camoufox"), pairedBuild), undefined);
    });
  });

  it("finds the paired build by its prefix and ignores other builds", () => {
    withTempRoot((root) => {
      const installDir = join(root, "camoufox");
      installBrowser(installDir, "152.0.4-beta.30-5720d45b");
      installBrowser(installDir, "158.0.1-beta.4-aaaaaaaa");
      const paired = installBrowser(installDir, `${pairedBuild}-3f2eb1d0`);
      assert.equal(findPairedCamoufoxBrowser(installDir, pairedBuild), paired);
    });
  });

  it("ignores paired build directories without an eight-digit hexadecimal suffix", () => {
    withTempRoot((root) => {
      const installDir = join(root, "camoufox");
      for (const suffix of ["backup", "abcdefg0", "1234567", "123456789"]) {
        installBrowser(installDir, `${pairedBuild}-${suffix}`);
      }
      const paired = installBrowser(installDir, `${pairedBuild}-3F2EB1D0`);
      assert.equal(findPairedCamoufoxBrowser(installDir, pairedBuild), paired);
    });
  });

  it("ignores a paired build directory without the browser executable", () => {
    withTempRoot((root) => {
      const installDir = join(root, "camoufox");
      mkdirSync(join(installDir, "browsers", "official", `${pairedBuild}-3f2eb1d0`), {
        recursive: true,
      });
      assert.equal(findPairedCamoufoxBrowser(installDir, pairedBuild), undefined);
    });
  });

  it("rejects a paired build that is installed more than once", () => {
    withTempRoot((root) => {
      const installDir = join(root, "camoufox");
      const installs = [
        installBrowser(installDir, `${pairedBuild}-3f2eb1d0`),
        installBrowser(installDir, `${pairedBuild}-2644bd14`),
      ].sort();
      assert.throws(
        () => findPairedCamoufoxBrowser(installDir, pairedBuild),
        new RegExp(`Multiple Camoufox ${pairedBuild} installs under .*: ${installs.join(", ")}`),
      );
    });
  });
});
