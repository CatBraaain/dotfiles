import { it } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseGuardrailConfig, resolvePathAction } from "./config.ts";
import { writePaths } from "./sandbox.ts";
import { createWindowsPathCache } from "./windows-environment.ts";

it.skipIf(process.platform !== "linux")(
  "uses the migrated defaults without losing the /mnt approval rule",
  () => {
    const source = readFileSync(
      new URL("../../../../../.agents/config.exact/guardrails.yaml", import.meta.url),
      "utf8",
    );
    const runtime = "/run/user/12345";
    const profile = "/mnt/c/Users/GuardrailsTest";
    const localProfile = "/mnt/d/LocalProfile";
    const workSuffix = "/AppData/Local/Temp/pi-work";
    const previousRuntime = process.env.XDG_RUNTIME_DIR;
    const previousProfile = process.env.USERPROFILE;
    try {
      process.env.XDG_RUNTIME_DIR = runtime;
      process.env.USERPROFILE = localProfile;
      const wsl = parseGuardrailConfig(source, {
        platform: "wsl",
        windowsCache: createWindowsPathCache((names) => {
          assert.deepEqual(names, ["USERPROFILE"]);
          return new Map([["USERPROFILE", { status: "resolved", path: profile }]]);
        }),
      });
      const section = writePaths(wsl, "/tmp", new Map());
      assert.equal(resolvePathAction(section, `${runtime}/socket`), "allow");
      assert.equal(resolvePathAction(section, `${profile}${workSuffix}/file`), "allow");
      assert.equal(resolvePathAction(section, `${localProfile}${workSuffix}/file`), "ask");
      assert.equal(resolvePathAction(section, `${profile}/unrelated`), "ask");

      const invalidWindowsPath = parseGuardrailConfig(source, {
        platform: "wsl",
        windowsCache: createWindowsPathCache(
          () =>
            new Map([
              ["USERPROFILE", { status: "invalid", reason: "not a Windows absolute path" }],
            ]),
        ),
      });
      const invalidSection = writePaths(invalidWindowsPath, "/tmp", new Map());
      assert.equal(resolvePathAction(invalidSection, `${profile}${workSuffix}/file`), "ask");
      assert.equal(resolvePathAction(invalidSection, `${localProfile}${workSuffix}/file`), "ask");

      for (const platform of ["linux", "darwin"] as const) {
        const native = parseGuardrailConfig(source, {
          platform,
          windowsCache: () => assert.fail("Native lookup probed Windows"),
        });
        const nativeSection = writePaths(native, "/tmp", new Map());
        assert.equal(
          resolvePathAction(nativeSection, `${runtime}/socket`),
          platform === "linux" ? "allow" : "deny",
        );
        assert.equal(resolvePathAction(nativeSection, `${localProfile}${workSuffix}/file`), "ask");
      }
    } finally {
      if (previousRuntime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = previousRuntime;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
    }
  },
);
