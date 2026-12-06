import assert from "node:assert/strict";
import * as childProcess from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, spyOn } from "bun:test";
import { expandPathSection, parseGuardrailConfig } from "./config.ts";
import { executeGuardedTool } from "./execute.ts";
import { Guardrail } from "./guardrail.ts";
import { normalizeToolPath } from "./normalize-path.ts";
import type { PathPlatform } from "./path-variables.ts";
import { createWindowsPathCache, type WindowsPath } from "./windows-environment.ts";

const powershell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const wslpath = "/usr/bin/wslpath";
const primary = "GUARDRAIL_TEST_PRIMARY";
const secondary = "GUARDRAIL_TEST_SECONDARY";
const primaryRef = `\${WINDOWS:${primary}}`;
const secondaryRef = `\${WINDOWS:${secondary}}`;
const linuxPrimaryRef = `\${LINUX:${primary}}`;

function resolved(path: string): WindowsPath {
  return { status: "resolved", path };
}

function wslOptions(windowsCache = createWindowsPathCache()) {
  return { platform: "wsl" as const, windowsCache };
}

function mockWsl(paths: ReadonlyMap<string, WindowsPath>) {
  return wslOptions(createWindowsPathCache(() => paths));
}

function setLocalVariable(name: string, value: string | undefined): () => void {
  const previous = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  return () => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  };
}

function hasBind(args: string[], option: string, source: string, target = source): boolean {
  return args.some(
    (arg, index) => arg === option && args[index + 1] === source && args[index + 2] === target,
  );
}

describe("Guardrails Windows path acquisition", () => {
  it("queries only trusted path references across every action and credentials in one invocation", () => {
    const config = JSON.stringify({
      read: [
        { allow: "${WINDOWS:READ_ALLOW}" },
        { ask: "${WINDOWS:READ_ASK}" },
        { deny: "${WINDOWS:READ_DENY}" },
        { ask: "${WINDOWS:SKIPPED}/${MACOS:UNDEFINED}" },
      ],
      write: [
        {
          allow: [
            "${WINDOWS:WRITE_ALLOW}",
            "${WINDOWS:read_allow}",
            "${REPOSITORY_NAME}",
            "${GIT_MAIN_WORKTREE_PATH}",
          ],
        },
        { ask: "${WINDOWS:WRITE_ASK}" },
        { deny: "${WINDOWS:WRITE_DENY}" },
        { allow: "${LINUX:XDG_RUNTIME_DIR}/${LOCAL_CHILD}/${WINDOWS:RUNTIME_CHILD}" },
      ],
      credentials: ["${WINDOWS:CREDENTIAL}"],
      commands: [{ "${WINDOWS:COMMAND_NAME}": [{ allow: ["${WINDOWS:COMMAND_ARG}"] }] }],
    });
    const requested = [
      "READ_ALLOW",
      "READ_ASK",
      "READ_DENY",
      "WRITE_ALLOW",
      "WRITE_ASK",
      "WRITE_DENY",
      "RUNTIME_CHILD",
      "CREDENTIAL",
    ];
    const exec = spyOn(childProcess, "execFileSync")
      .mockReturnValueOnce(`${powershell}\n`)
      .mockReturnValueOnce(
        JSON.stringify(Object.fromEntries(requested.map((name) => [name, "C:\\work"]))),
      )
      .mockReturnValue("/mnt/c/work\n");
    try {
      parseGuardrailConfig(config, wslOptions());
      const probeCalls = exec.mock.calls.filter(([file]) => file === powershell);
      assert.equal(probeCalls.length, 1);
      const [, args, options] = probeCalls[0]! as [
        string,
        string[],
        childProcess.ExecFileSyncOptions,
      ];
      assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
      assert.match(
        Buffer.from(args[3]!, "base64").toString("utf16le"),
        /\[Environment\]::GetEnvironmentVariable\(\$name\)/,
      );
      assert.deepEqual(JSON.parse(String(options.input)), requested);
      assert.equal(options.env?.WSLENV, "");
      assert.deepEqual(exec.mock.calls[0]?.slice(0, 2), [
        wslpath,
        ["-a", "-u", "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"],
      ]);
    } finally {
      exec.mockRestore();
    }
  });

  it("does not start a helper outside WSL or after an empty startup request", () => {
    const exec = spyOn(childProcess, "execFileSync").mockReturnValue("unused");
    try {
      const cache = createWindowsPathCache();
      for (const platform of ["linux", "darwin", "win32"] as const) {
        parseGuardrailConfig(JSON.stringify({ read: [{ allow: primaryRef }] }), {
          platform,
          windowsCache: cache,
        });
      }
      assert.deepEqual(cache([]), new Map());
      assert.match(JSON.stringify(cache([primary])?.get(primary)), /not requested at startup/);
      assert.equal(exec.mock.calls.length, 0);
    } finally {
      exec.mockRestore();
    }
  });

  it("distinguishes missing, malformed and unconvertible Windows values without exposing them", () => {
    const invalidValues: Record<string, unknown> = {
      RELATIVE: "private-relative-value",
      DRIVE_RELATIVE: "C:private-drive-relative-value",
      MISSING_SHARE: "\\\\private-missing-share",
      PATH_LIST: "C:\\private;D:\\also-private",
      INVALID_TYPE: { hidden: "private-type" },
      UNCONVERTIBLE: "C:\\private-conversion-value",
    };
    const exec = spyOn(childProcess, "execFileSync")
      .mockReturnValueOnce(`${powershell}\n`)
      .mockReturnValueOnce(JSON.stringify({ MISSING: null, EMPTY: "", ...invalidValues }))
      .mockImplementationOnce(() => {
        throw new Error("private subprocess stderr");
      });
    try {
      const cache = createWindowsPathCache();
      const paths = cache(["MISSING", "EMPTY", ...Object.keys(invalidValues)])!;
      assert.equal(paths.get("MISSING")?.status, "missing");
      assert.equal(paths.get("EMPTY")?.status, "missing");
      for (const name of Object.keys(invalidValues)) {
        assert.equal(paths.get(name)?.status, "invalid", name);
      }
      assert.match(JSON.stringify(paths.get("UNCONVERTIBLE")), /cannot convert/);
      assert.doesNotMatch(JSON.stringify([...paths]), /private/);
      assert.equal(exec.mock.calls.length, 3);
      assert.equal(cache(["UNCONVERTIBLE"])?.get("UNCONVERTIBLE")?.status, "invalid");
      assert.equal(exec.mock.calls.length, 3);
    } finally {
      exec.mockRestore();
    }
  });

  it("caches a sanitized acquisition failure even after another settings read", () => {
    const exec = spyOn(childProcess, "execFileSync")
      .mockReturnValueOnce(`${powershell}\n`)
      .mockImplementationOnce(() => {
        throw new Error("private subprocess stderr");
      });
    const cache = createWindowsPathCache();
    const settings = JSON.stringify({ credentials: [primaryRef] });
    const restore = setLocalVariable(primary, "/local");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.throws(
          () => parseGuardrailConfig(settings, wslOptions(cache)),
          (error: Error) => {
            assert.match(
              error.message,
              /GUARDRAIL_TEST_PRIMARY Windows environment acquisition failed/,
            );
            assert.doesNotMatch(error.message, /private|\/local/);
            return true;
          },
        );
      }
      assert.equal(exec.mock.calls.length, 2);
    } finally {
      restore();
      exec.mockRestore();
    }
  });

  it.skipIf(process.platform !== "linux")(
    "keeps the production cache across module reloads in one process",
    () => {
      const modulePath = fileURLToPath(new URL("./windows-environment.ts", import.meta.url));
      const script = `
      import assert from "node:assert/strict";
      import { spyOn } from "bun:test";
      import * as childProcess from "node:child_process";
      const exec = spyOn(childProcess, "execFileSync")
        .mockReturnValueOnce(${JSON.stringify(`${powershell}\n`)})
        .mockReturnValueOnce(JSON.stringify({FIRST: "C:\\\\First"}))
        .mockReturnValue("/mnt/c/First\\n");
      const modulePath = ${JSON.stringify(modulePath)};
      const original = await import(modulePath);
      assert.equal(original.cachedWindowsPaths(["First"]).get("FIRST").path, "/mnt/c/First");
      const reloaded = await import(modulePath + "?reload");
      assert.notEqual(reloaded, original);
      const current = reloaded.cachedWindowsPaths(["FIRST", "ADDED"]);
      assert.equal(current.get("FIRST").path, "/mnt/c/First");
      assert.match(current.get("ADDED").reason, /not requested at startup/);
      assert.equal(exec.mock.calls.length, 3);
    `;
      childProcess.execFileSync(process.execPath, ["-e", script], {
        env: { ...process.env, WSL_DISTRO_NAME: "GuardrailsTest" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "shares the first asynchronous probe across concurrent calls and module reloads",
    () => {
      const modulePath = fileURLToPath(new URL("./windows-environment.ts", import.meta.url));
      const script = `
      import assert from "node:assert/strict";
      import { spyOn } from "bun:test";
      import * as childProcess from "node:child_process";
      import { Writable } from "node:stream";
      import { setImmediate } from "node:timers/promises";
      const powershell = ${JSON.stringify(powershell)};
      const wslpath = ${JSON.stringify(wslpath)};
      let requested;
      let finishPowerShell;
      const exec = spyOn(childProcess, "execFile").mockImplementation((file, args, options, done) => {
        const stdin = new Writable({ write(chunk, encoding, callback) {
          requested = JSON.parse(String(chunk));
          callback();
        }});
        if (file === powershell) {
          assert.equal(options.env.WSLENV, "");
          assert.deepEqual(args.slice(0, 3), ["-NoProfile", "-NonInteractive", "-EncodedCommand"]);
          finishPowerShell = () => done(null, JSON.stringify({ FIRST: String.raw\`C:\\First\` }));
        } else {
          assert.equal(file, wslpath);
          assert.deepEqual(args.slice(0, 2), ["-a", "-u"]);
          const output = args[2].endsWith("powershell.exe") ? powershell : "/mnt/c/First";
          queueMicrotask(() => done(null, output + "\\n"));
        }
        return { stdin };
      });
      const original = await import(${JSON.stringify(modulePath)});
      const reloaded = await import(${JSON.stringify(`${modulePath}?reload`)});
      const first = original.cachedWindowsPathsAsync(["First", "FIRST"]);
      const second = reloaded.cachedWindowsPathsAsync(["FIRST", "ADDED"]);
      await setImmediate();
      assert.deepEqual(requested, ["FIRST"]);
      assert.equal(exec.mock.calls.length, 2);
      finishPowerShell();
      const [originalPaths, reloadedPaths] = await Promise.all([first, second]);
      assert.deepEqual(reloadedPaths.get("FIRST"), originalPaths.get("FIRST"));
      assert.equal(originalPaths.get("FIRST").path, "/mnt/c/First");
      assert.match(reloadedPaths.get("ADDED").reason, /not requested at startup/);
      assert.deepEqual(reloaded.cachedWindowsPaths(["FIRST", "ADDED"]), reloadedPaths);
      assert.equal(exec.mock.calls.length, 3);
    `;
      childProcess.execFileSync(process.execPath, ["-e", script], {
        env: { ...process.env, WSL_DISTRO_NAME: "GuardrailsTest" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    },
  );

  it.skipIf(process.platform !== "linux")(
    "applies the same cached path and credentials checks to ask_permission",
    () => {
      const root = mkdtempSync(join(tmpdir(), "guardrails-windows-permission-"));
      try {
        const config = join(root, "config.yaml");
        writeFileSync(
          config,
          JSON.stringify({
            write: [{ allow: primaryRef }],
            credentials: [`${primaryRef}/credential`],
          }),
        );
        const apiPath = fileURLToPath(new URL("./api.ts", import.meta.url));
        const response = JSON.stringify({ [primary]: "C:\\Permission" });
        const script = `
        import assert from "node:assert/strict";
        import { spyOn } from "bun:test";
        import * as childProcess from "node:child_process";
        const exec = spyOn(childProcess, "execFileSync")
          .mockReturnValueOnce(${JSON.stringify(`${powershell}\n`)})
          .mockReturnValueOnce(${JSON.stringify(response)})
          .mockReturnValueOnce(${JSON.stringify(`${root}\n`)})
          .mockReturnValue("");
        delete process.env[${JSON.stringify(primary)}];
        const { createGuardrailsAPI } = await import(${JSON.stringify(apiPath)});
        let askPermission;
        createGuardrailsAPI({ registerTool: (tool) => { askPermission = tool; }, on() {} }, { configPath: ${JSON.stringify(config)} });
        const allowed = await askPermission.execute("request", { path: ${JSON.stringify(`@${primaryRef}/allowed`)}, reason: "test" }, undefined, undefined, { hasUI: false });
        assert.equal(allowed.details.status, "already granted");
        assert.equal(allowed.details.grantedPath, ${JSON.stringify(join(root, "allowed"))});
        await assert.rejects(askPermission.execute("request", { path: ${JSON.stringify(`@${primaryRef}/credential`)}, reason: "test" }, undefined, undefined, { hasUI: false }), /credential path/);
        assert.equal(exec.mock.calls.filter(([file]) => file === ${JSON.stringify(powershell)}).length, 1);
      `;
        childProcess.execFileSync(process.execPath, ["-e", script], {
          env: { ...process.env, WSL_DISTRO_NAME: "GuardrailsTest" },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("Guardrails OS path selectors", () => {
  const nativeCases = [
    ["linux", "LINUX", "WINDOWS"],
    ["win32", "WINDOWS", "MACOS"],
    ["darwin", "MACOS", "LINUX"],
  ] as const satisfies readonly (readonly [PathPlatform, string, string])[];

  it.each(nativeCases)(
    "uses only the local source for its native platform %s",
    (platform, prefix, ignored) => {
      const restore = setLocalVariable(primary, "local");
      try {
        const active = `\${${prefix}:${primary}}`;
        const unsupported = `\${${ignored}:${primary}}`;
        const settings = JSON.stringify({
          read: [{ allow: active }, { deny: unsupported }],
          write: [{ allow: `\${${primary}}` }],
          credentials: [`\${${ignored}:UNDEFINED}/\${UNDEFINED}`],
        });
        const config = parseGuardrailConfig(settings, {
          platform,
          windowsCache: () => assert.fail("Native lookup probed Windows"),
        });
        const cwd = process.cwd();
        assert.deepEqual(
          expandPathSection(config.read, cwd).map(({ paths }) => paths),
          [[join(cwd, "local")]],
        );
        assert.deepEqual(expandPathSection(config.write, cwd)[0]?.paths, [join(cwd, "local")]);
        assert.deepEqual(config.credentials, []);
        assert.equal(normalizeToolPath(active, undefined, platform), "local");
        assert.throws(
          () => normalizeToolPath(unsupported, undefined, platform),
          /not available on this platform/,
        );
      } finally {
        restore();
      }
    },
  );

  it("preserves rules declared with an explicitly empty pattern list", () => {
    const config = parseGuardrailConfig('{"read":[{"deny":[]}],"write":[{"allow":[]}]}');
    assert.deepEqual(config.read, [{ action: "deny", patterns: [] }]);
    assert.deepEqual(config.write, [{ action: "allow", patterns: [] }]);
  });

  it.skipIf(process.platform === "win32")(
    "does not change POSIX read authorization when an unsupported deny is appended",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "guardrails-unsupported-deny-"));
      const configPath = join(root, "guardrails.yaml");
      const unsupported = "${MACOS:UNDEFINED}";
      const read = [{ deny: ["./private-*", unsupported] }, { allow: "./private-approved" }];
      try {
        for (const platform of ["linux", "wsl"] as const) {
          for (const rules of [read, [...read, { deny: unsupported }]]) {
            writeFileSync(configPath, JSON.stringify({ read: rules }));
            const policy = new Guardrail(root, configPath, {
              platform,
              windowsCache: createWindowsPathCache(() => assert.fail("Unexpected Windows probe")),
            });
            await policy.authorizePath("read", join(root, "private-approved"), {});
            await assert.rejects(
              policy.authorizePath("read", join(root, "private-future"), {}),
              /Access denied:/,
            );
          }
        }
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("rejects unknown or lowercase selectors before querying Windows", () => {
    for (const invalid of ["${FREEBSD:UNDEFINED}", "${windows:UNDEFINED}"]) {
      assert.throws(
        () =>
          parseGuardrailConfig(
            JSON.stringify({ read: [{ allow: `${primaryRef}/${invalid}` }] }),
            wslOptions(() => assert.fail("Invalid config probed Windows")),
          ),
        /Unknown OS prefix .* for environment variable UNDEFINED/,
      );
      assert.throws(() => normalizeToolPath(invalid, undefined, "wsl"), /Unknown OS prefix/);
    }
    assert.equal(
      normalizeToolPath("${UNDEFINED:-default}", undefined, "wsl"),
      "${UNDEFINED:-default}",
    );
  });

  it("keeps computed names unprefixed and in settings only", () => {
    const restore = setLocalVariable("REPOSITORY_NAME", "from-environment");
    try {
      const cwd = join(tmpdir(), "from-cwd");
      const config = parseGuardrailConfig(
        JSON.stringify({
          write: [{ allow: ["./${REPOSITORY_NAME}", "./${LINUX:REPOSITORY_NAME}"] }],
        }),
        { platform: "linux" },
      );
      assert.deepEqual(expandPathSection(config.write, cwd, false, cwd)[0]?.paths, [
        join(cwd, "from-cwd"),
        join(cwd, "from-environment"),
      ]);
      assert.equal(normalizeToolPath("${REPOSITORY_NAME}", undefined, "linux"), "from-environment");
    } finally {
      restore();
    }
  });
});

describe.skipIf(process.platform === "win32")("Guardrails Windows path policies under WSL", () => {
  it("combines only the explicitly selected sources on WSL", () => {
    const restorePrimary = setLocalVariable(primary, "/local");
    const restoreSecondary = setLocalVariable(secondary, undefined);
    try {
      const options = mockWsl(
        new Map([
          [primary, resolved("/mnt/c/primary")],
          [secondary, resolved("/mnt/c/secondary")],
        ]),
      );
      const config = parseGuardrailConfig(
        JSON.stringify({
          write: [
            { allow: [`${linuxPrimaryRef}/${secondaryRef}`, `${primaryRef}/file`] },
            { allow: `\${${secondary}}` },
          ],
        }),
        options,
      );
      const section = expandPathSection(config.write, "/cwd");
      assert.deepEqual(
        section.map(({ paths }) => paths),
        [["/local/mnt/c/secondary", "/mnt/c/primary/file"]],
      );
    } finally {
      restorePrimary();
      restoreSecondary();
    }
  });

  it("rejects applicable protections on a missing or invalid value from the selected source", () => {
    const restoreXdg = setLocalVariable("XDG_RUNTIME_DIR", "");
    const restorePrimary = setLocalVariable(primary, "/local");
    const restoreSecondary = setLocalVariable(secondary, "/local");
    try {
      for (const [settings, expected] of [
        [
          { credentials: ["${XDG_RUNTIME_DIR}"] },
          /credentials path: environment variable XDG_RUNTIME_DIR is undefined or empty/,
        ],
        [
          { read: [{ ask: "${LINUX:XDG_RUNTIME_DIR}" }] },
          /ask path: environment variable XDG_RUNTIME_DIR is undefined or empty/,
        ],
        [
          { credentials: [primaryRef] },
          /credentials path: environment variable GUARDRAIL_TEST_PRIMARY is undefined or empty/,
        ],
        [
          { write: [{ deny: secondaryRef }] },
          /deny path: environment variable GUARDRAIL_TEST_SECONDARY invalid absolute path/,
        ],
      ] as const) {
        const options = mockWsl(
          new Map([
            [primary, { status: "missing" }],
            [secondary, { status: "invalid", reason: "invalid absolute path" }],
          ]),
        );
        assert.throws(() => parseGuardrailConfig(JSON.stringify(settings), options), expected);
      }
    } finally {
      restoreXdg();
      restorePrimary();
      restoreSecondary();
    }
  });

  it("uses both sides for deny globs, credentials and write binds", async () => {
    const root = mkdtempSync(join(tmpdir(), "guardrails-windows-policy-"));
    const localRoot = join(root, "linux");
    const windowsRoot = join(root, "windows[1],${REPOSITORY_NAME}");
    const restore = setLocalVariable(primary, localRoot);
    try {
      for (const directory of [localRoot, windowsRoot]) {
        mkdirSync(join(directory, "blocked"), { recursive: true });
        writeFileSync(join(directory, "credential"), "secret");
        writeFileSync(join(directory, "private-existing"), "hidden");
      }
      const path = join(root, "guardrails.yaml");
      writeFileSync(
        path,
        JSON.stringify({
          read: [
            { allow: [linuxPrimaryRef, primaryRef] },
            { deny: [`${linuxPrimaryRef}/private-*`, `${primaryRef}/private-*`] },
          ],
          write: [
            { allow: [linuxPrimaryRef, primaryRef] },
            { deny: [`${linuxPrimaryRef}/blocked`, `${primaryRef}/blocked`] },
          ],
          credentials: [`${linuxPrimaryRef}/credential`, `${primaryRef}/credential`],
        }),
      );
      const policy = new Guardrail(
        root,
        path,
        mockWsl(new Map([[primary, resolved(windowsRoot)]])),
      );
      const fsArgs = policy.buildArgs("fs");
      const bashArgs = policy.buildArgs("bash");
      for (const directory of [localRoot, windowsRoot]) {
        await policy.authorizePath("read", join(directory, "document"), {});
        await policy.authorizePath("write", join(directory, "document"), {});
        await assert.rejects(
          policy.authorizePath("read", join(directory, "private-future"), {}),
          /Access denied:/,
        );
        await assert.rejects(
          policy.authorizePath("write", join(directory, "blocked", "new"), {}),
          /Access denied:/,
        );
        for (const operation of ["read", "write"] as const) {
          await assert.rejects(
            policy.authorizePath(operation, join(directory, "credential"), {}),
            /credential path/,
          );
        }
        assert.throws(
          () => policy.assertScopedWriteAllowed([join(directory, "credential")]),
          /credential path/,
        );
        assert.ok(hasBind(fsArgs, "--bind-try", directory));
        assert.ok(hasBind(fsArgs, "--ro-bind-try", "/dev/null", join(directory, "credential")));
        assert.ok(
          hasBind(fsArgs, "--ro-bind-try", "/dev/null", join(directory, "private-existing")),
        );
        assert.ok(hasBind(bashArgs, "--ro-bind-try", join(directory, "credential")));
        assert.ok(hasBind(bashArgs, "--ro-bind-try", join(directory, "blocked")));
      }
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses explicit tool sources, limits Windows lookup to the current config and leaves Bash unchanged", async () => {
    const root = mkdtempSync(join(tmpdir(), "guardrails-windows-tool-"));
    const restorePrimary = setLocalVariable(primary, "linux");
    const restoreSecondary = setLocalVariable(secondary, undefined);
    let probes = 0;
    const cache = createWindowsPathCache(() => {
      probes++;
      return new Map([
        [primary, resolved(root)],
        [secondary, resolved(join(root, "${REPOSITORY_NAME}"))],
      ]);
    });
    try {
      const path = join(root, "guardrails.yaml");
      writeFileSync(
        path,
        JSON.stringify({
          read: [{ allow: [primaryRef, secondaryRef] }],
          commands: [{ echo: [{ allow: [] }] }],
        }),
      );
      const policy = new Guardrail(root, path, wslOptions(cache));
      const executor = { entrypoint: join(root, "executor.ts") };
      let executions = 0;
      const pool = {
        async runTool(_tool: string, params: unknown) {
          executions++;
          return { content: [], details: params };
        },
      };
      const context = { hasUI: false, model: undefined, thinkingLevel: "off" as const };
      const request = { id: "call", executor, context };
      const input = `@\${WINDOWS:${primary.toLowerCase()}}/${secondaryRef}/file`;
      const result = await executeGuardedTool(policy, pool, root, {
        ...request,
        toolName: "read",
        params: { path: input },
      });
      assert.deepEqual(result.details, { path: join(root, root, "${REPOSITORY_NAME}", "file") });
      assert.equal(policy.resolveToolPath("$" + primary), join(root, "linux"));
      assert.equal(policy.resolveToolPath(linuxPrimaryRef), join(root, "linux"));
      assert.equal(policy.resolveToolPath(primaryRef), root);
      assert.throws(() => policy.resolveToolPath("$" + secondary), /undefined or empty/);
      assert.throws(
        () => policy.resolveToolPath("$" + primary.toLowerCase()),
        /undefined or empty/,
      );
      assert.equal(process.env[secondary], undefined);
      const bashParams = { command: `echo ${primaryRef}`, path: "${MACOS:UNCONFIGURED_TOOL_VAR}" };
      const bash = await executeGuardedTool(policy, pool, root, {
        ...request,
        toolName: "bash",
        params: bashParams,
      });
      assert.deepEqual(bash.details, bashParams);
      await assert.rejects(
        executeGuardedTool(policy, pool, root, {
          ...request,
          toolName: "read",
          params: { path: "${WINDOWS:UNCONFIGURED_TOOL_VAR}" },
        }),
        /environment variable UNCONFIGURED_TOOL_VAR is not configured/,
      );
      await assert.rejects(
        executeGuardedTool(policy, pool, root, {
          ...request,
          toolName: "read",
          params: { path: "${MACOS:UNCONFIGURED_TOOL_VAR}" },
        }),
        /MACOS is not available on this platform/,
      );
      assert.equal(executions, 2);

      writeFileSync(path, JSON.stringify({ read: [{ allow: primaryRef }] }));
      const reloaded = new Guardrail(root, path, wslOptions(cache));
      assert.throws(() => reloaded.resolveToolPath(secondaryRef), /is not configured/);
      assert.equal(probes, 1);
    } finally {
      restorePrimary();
      restoreSecondary();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
