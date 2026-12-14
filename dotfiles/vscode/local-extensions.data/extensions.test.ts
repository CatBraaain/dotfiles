import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, it } from "bun:test";
import {
  applyExtensions,
  hasWslDistro,
  selectExtensionTarget,
  syncAgentKit,
  syncMarketplaceExtensions,
  syncUnbundledExtension,
} from "../extensions.apply.ts";

it.skipIf(process.platform !== "linux")(
  "uses the WSL Server CLI even if the Windows launcher is first",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "vscode-extension-target-"));
    try {
      const windows = join(root, "windows", "bin", "code");
      const remote = join(root, "vscode-server", "bin", "remote-cli", "code");
      const serverBin = dirname(dirname(remote));
      const server = join(serverBin, "code-server");
      for (const cli of [windows, remote, server]) {
        await mkdir(dirname(cli), { recursive: true });
        await writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
      }
      await writeFile(join(serverBin, "..", "node"), "\x7fELF");
      const path = [dirname(windows), dirname(remote)].join(delimiter);
      assert.deepEqual(await selectExtensionTarget("linux", true, path, root), {
        label: "wsl",
        code: server,
      });
      assert.equal(await selectExtensionTarget("linux", true, dirname(windows), root), undefined);

      await rm(server);
      await symlink(windows, server);
      assert.equal(await selectExtensionTarget("linux", true, path, root), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform !== "linux")(
  "uses the only installed WSL Server without a remote terminal and skips ambiguous installs",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "vscode-extension-server-"));
    try {
      const oldRoot = join(root, "bin", "older");
      const currentRoot = join(root, "cli", "servers", "Stable-current", "server");
      async function installServerFixture(serverRoot: string) {
        const bin = join(serverRoot, "bin");
        await mkdir(bin, { recursive: true });
        await writeFile(join(serverRoot, "node"), "\x7fELF");
        const cli = join(bin, "code-server");
        await writeFile(cli, "#!/bin/sh\n", { mode: 0o755 });
        return cli;
      }
      const path = join(root, "no-cli-on-path");
      const currentCli = await installServerFixture(currentRoot);
      assert.deepEqual(await selectExtensionTarget("linux", true, path, root), {
        label: "wsl",
        code: currentCli,
      });

      await installServerFixture(oldRoot);
      assert.equal(await selectExtensionTarget("linux", true, path, root), undefined);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("uses only the native Windows CLI to sync the Windows allowlist", async () => {
  const code = "C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd";
  const calls: string[][] = [];
  const existing = [
    "MS-VSCODE-REMOTE.REMOTE-WSL@1.0.0",
    "catbraaain.vscode-custom-patch@1.0.0",
    "todo-lsp.todo@1.0.0",
    "agent-kit.agent-kit@1.0.0",
    "catbraaain.vscode-svg-fit-preview@0.1.0",
    "catbraaain.vscode-html-viewer@0.1.0",
    "some.other@1.0.0",
  ].join("\r\n");
  await syncMarketplaceExtensions({ label: "windows", code }, "windows-wsl", async (argv) => {
    calls.push(argv);
    return argv.includes("--list-extensions") ? existing : "";
  });

  assert.deepEqual(calls, [
    [code, "--list-extensions", "--show-versions"],
    [code, "--install-extension", "tomoki1207.pdf"],
    [code, "--uninstall-extension", "some.other"],
  ]);
});

async function syncWithUninstallFailure(stderr: string) {
  const root = await mkdtemp(join(tmpdir(), "vscode-extension-uninstall-"));
  try {
    const code = join(root, "code-fixture");
    await writeFile(join(root, "failure.txt"), stderr);
    await writeFile(
      code,
      `#!/bin/sh
case "$1:$2" in
  --list-extensions:--show-versions)
    printf '%s\\n' ms-vscode-remote.remote-wsl@1 tomoki1207.pdf@1 pack.parent@1 pack.child@1 pack.remaining@1 ;;
  --uninstall-extension:pack.child)
    printf '%s\\n' 'Removed pack.child and pack.parent' ;;
  --uninstall-extension:pack.parent)
    cat "\${0%/*}/failure.txt" >&2
    exit 1 ;;
  --uninstall-extension:pack.remaining)
    printf '%s\\n' 'Removed pack.remaining' ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 },
    );
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { applyExtensions } from ${JSON.stringify(new URL("../extensions.apply.ts", import.meta.url).href)};
         await applyExtensions("win32", false, {
           selectTarget: async () => ({ label: "windows", code: process.argv[1] }),
           hasWsl: async () => true,
           installUnbundled: async () => {},
           installWindowsAgentKit: async () => {},
         });`,
        code,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [exitCode, stdout, stderrOutput] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { exitCode, stdout, stderr: stderrOutput };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

it.skipIf(process.platform === "win32")(
  "does not report a bundled extension already removed by the preceding uninstall",
  async () => {
    const result = await syncWithUninstallFailure(
      "Extension 'pack.parent' is not installed.\r\n" +
        "Make sure you use the full extension ID, including the publisher, e.g.: ms-dotnettools.csharp\r\n",
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stderr, "");
    assert.doesNotMatch(result.stdout, /is not installed/);
    assert.match(result.stdout, /Removed pack\.child and pack\.parent/);
    assert.match(result.stdout, /Removed pack\.remaining/);
  },
);

it.skipIf(process.platform === "win32")("reports other uninstall failures", async () => {
  const result = await syncWithUninstallFailure("Permission denied\n");
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /Permission denied/);
});

it.skipIf(process.platform === "win32")(
  "reports a missing extension with a different ID",
  async () => {
    const result = await syncWithUninstallFailure("Extension 'pack.other' is not installed.\n");
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /Extension 'pack\.other' is not installed\./);
  },
);

const powershell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

function bridgeCommand(argv: string[]) {
  assert.deepEqual(argv.slice(0, -1), [
    powershell,
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
  ]);
  const encoded = argv.at(-1);
  assert.ok(encoded);
  const script = Buffer.from(encoded, "base64").toString("utf16le");
  assert.match(script, /Get-Command code\.cmd -CommandType Application/);
  const invocation = script.match(/& \$code\.Source ([^;]+); exit \$LASTEXITCODE$/);
  assert.ok(invocation?.[1]);
  return invocation[1];
}

it("syncs each WSL and Windows extension list with its own CLI and policy", async () => {
  const server = "/vscode-server/bin/code-server";
  const wslCalls: string[][] = [];
  const windowsCalls: string[] = [];
  const localInstalls: string[] = [];
  await applyExtensions("linux", true, {
    selectTarget: async () => ({ label: "wsl", code: server }),
    findPowerShell: () => powershell,
    installLocal: async (target) => {
      localInstalls.push(target.code);
    },
    installUnbundled: async (target, extension) => {
      localInstalls.push(`${extension}:${target.code}`);
    },
    run: async (argv, options) => {
      if (argv[0] === server) {
        wslCalls.push(argv.slice(1));
        return "tomoki1207.pdf@1.0.0";
      }
      const command = bridgeCommand(argv);
      windowsCalls.push(command);
      if (command === "'--uninstall-extension' 'some.other'") {
        assert.equal(options?.ignoreFailure?.("Extension 'some.other' is not installed."), true);
      }
      return "ms-vscode-remote.remote-wsl@1.0.0\r\ncatbraaain.vscode-custom-patch@1.0.0\r\nsome.other@1.0.0";
    },
  });
  assert.deepEqual(localInstalls, [
    server,
    `vscode-svg-fit-preview:${server}`,
    `vscode-html-viewer:${server}`,
  ]);
  assert.deepEqual(wslCalls[0], ["--list-extensions", "--show-versions"]);
  assert.deepEqual(wslCalls.at(-1), ["--uninstall-extension", "tomoki1207.pdf"]);
  assert.deepEqual(windowsCalls, [
    "'--list-extensions' '--show-versions'",
    "'--install-extension' 'tomoki1207.pdf'",
    "'--uninstall-extension' 'some.other'",
  ]);
});

it("syncs Windows even when no WSL Server CLI was found", async () => {
  const windowsCalls: string[] = [];
  await applyExtensions("linux", true, {
    selectTarget: async () => undefined,
    findPowerShell: () => powershell,
    run: async (argv) => {
      windowsCalls.push(bridgeCommand(argv));
      return "ms-vscode-remote.remote-wsl@1.0.0\ntomoki1207.pdf@1.0.0";
    },
  });
  assert.deepEqual(windowsCalls, ["'--list-extensions' '--show-versions'"]);
});

it("finishes WSL sync without mutating Windows when Windows listing fails", async () => {
  const server = "/vscode-server/bin/code-server";
  const wslCalls: string[][] = [];
  const windowsCalls: string[] = [];
  await assert.rejects(
    applyExtensions("linux", true, {
      selectTarget: async () => ({ label: "wsl", code: server }),
      installLocal: async () => {},
      installUnbundled: async () => {},
      findPowerShell: () => powershell,
      run: async (argv) => {
        if (argv[0] === server) {
          wslCalls.push(argv.slice(1));
          return "some.other@1.0.0";
        }
        windowsCalls.push(bridgeCommand(argv));
        throw new Error("listing failed");
      },
    }),
    (error: unknown) =>
      error instanceof AggregateError &&
      /could not list windows extensions: Error: listing failed/.test(String(error.errors[0])),
  );
  assert.deepEqual(wslCalls.at(-1), ["--uninstall-extension", "some.other"]);
  assert.deepEqual(windowsCalls, ["'--list-extensions' '--show-versions'"]);
});

it("installs local editor extensions and Agent Kit on Windows without WSL interop", async () => {
  const target = { label: "windows", code: "code.cmd" } as const;
  const installs: string[] = [];
  await applyExtensions("win32", false, {
    selectTarget: async () => target,
    hasWsl: async () => true,
    findPowerShell: () => assert.fail("Windows interop should not run"),
    installLocal: async () => assert.fail("Other local extensions should not be installed"),
    installUnbundled: async (selected, extension) => {
      installs.push(`${extension}:${selected.code}`);
    },
    installWindowsAgentKit: async (selected) => {
      installs.push(`agent-kit:${selected.code}`);
    },
    run: async (argv) => {
      assert.deepEqual(argv, ["code.cmd", "--list-extensions", "--show-versions"]);
      return "ms-vscode-remote.remote-wsl@1.0.0\ntomoki1207.pdf@1.0.0";
    },
  });
  assert.deepEqual(installs, [
    `agent-kit:${target.code}`,
    `vscode-svg-fit-preview:${target.code}`,
    `vscode-html-viewer:${target.code}`,
  ]);
});

it("uses a separate Agent Kit receipt for Windows and reuses it after install", async () => {
  const root = await mkdtemp(join(tmpdir(), "agent-kit-receipt-"));
  const project = join(root, "source");
  const receiptDir = join(root, ".cache", "dotfiles", "vscode-extensions");
  const windowsReceipt = join(receiptDir, "windows", "agent-kit.agent-kit.sha256");
  const linuxReceipt = join(receiptDir, "linux", "agent-kit.agent-kit.sha256");
  const buildSteps: string[] = [];
  const installCalls: string[][] = [];
  try {
    await mkdir(project);
    await writeFile(join(project, "package.json"), JSON.stringify({ version: "1.0.0" }));
    const options = {
      run: async (argv: string[]) => {
        if (argv.includes("--list-extensions")) return "agent-kit.agent-kit@1.0.0";
        installCalls.push(argv);
        return "";
      },
      runStep: async (step: string, argv: string[]) => {
        buildSteps.push(step);
        if (step === "Package VSIX") await writeFile(argv.at(-1)!, "vsix");
        return "";
      },
    };
    const target = { label: "windows", code: "code.exe" } as const;
    await syncAgentKit({ ...target }, { homeRoot: root, project }, options);
    const receipt = await readFile(windowsReceipt, "utf8");
    assert.match(receipt, /^[a-f0-9]{64}\n$/);
    await assert.rejects(readFile(linuxReceipt), { code: "ENOENT" });
    await syncAgentKit({ ...target }, { homeRoot: root, project }, options);
    assert.deepEqual(buildSteps, ["Install dependencies", "Build extension", "Package VSIX"]);
    assert.deepEqual(installCalls, [
      ["code.exe", "--install-extension", join(project, "agent-kit.vsix"), "--force"],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("reports SVG Fit Preview failures without interrupting the rest of the apply hook", async () => {
  const hook = new URL("../extensions.apply.ts", import.meta.url).href;
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `import { applyExtensions } from ${JSON.stringify(hook)};
       await applyExtensions("win32", false, {
         selectTarget: async () => ({ label: "windows", code: "mock-code" }),
         hasWsl: async () => true,
         run: async () => "ms-vscode-remote.remote-wsl@1.0.0\\ntomoki1207.pdf@1.0.0",
         installWindowsAgentKit: async () => {},
         installUnbundled: async (target, extension) => {
           if (extension === "vscode-svg-fit-preview") throw new Error("Packaging failed");
           console.log("Installed", extension);
         },
       });
       console.log("Apply can continue");`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  assert.equal(exitCode, 1);
  assert.match(stdout, /Installed vscode-html-viewer/);
  assert.match(stdout, /Apply can continue/);
  assert.match(stderr, /catbraaain\.vscode-svg-fit-preview: Error: Packaging failed/);
});

it("packages HTML Viewer without a build and repackages changed sources", async () => {
  const root = await mkdtemp(join(tmpdir(), "html-viewer-receipt-"));
  const project = join(root, "source");
  const receipt = join(
    root,
    ".cache/dotfiles/vscode-extensions/windows/catbraaain.vscode-html-viewer.sha256",
  );
  const packages: string[] = [];
  const installs: string[][] = [];
  try {
    await mkdir(project);
    await writeFile(join(project, "package.json"), JSON.stringify({ version: "0.1.0" }));
    const source = join(project, "extension.js");
    await writeFile(source, "// first revision\n");
    const options = {
      run: async (argv: string[]) => {
        if (argv.includes("--list-extensions")) return "catbraaain.vscode-html-viewer@0.1.0";
        assert.equal(await readFile(argv[2]!, "utf8"), "vsix");
        installs.push(argv);
        return "";
      },
      runStep: async (step: string, argv: string[], cwd?: string) => {
        assert.equal(step, "Package VSIX");
        assert.equal(cwd, project);
        assert.deepEqual(argv.slice(0, 3), ["bunx", "@vscode/vsce", "package"]);
        assert.ok(argv.includes("--no-dependencies"));
        const vsixPath = argv.at(-1)!;
        assert.notEqual(dirname(vsixPath), project);
        await writeFile(vsixPath, "vsix");
        packages.push(vsixPath);
        return "";
      },
    };
    const target = { label: "windows", code: "code.exe" } as const;
    const paths = { homeRoot: root, project };
    await syncUnbundledExtension(target, "vscode-html-viewer", paths, options);
    const firstReceipt = await readFile(receipt, "utf8");
    await syncUnbundledExtension(target, "vscode-html-viewer", paths, options);
    assert.equal(packages.length, 1);

    await writeFile(source, "// second revision\n");
    await syncUnbundledExtension(target, "vscode-html-viewer", paths, options);
    assert.notEqual(await readFile(receipt, "utf8"), firstReceipt);
    assert.deepEqual(
      installs,
      packages.map((path) => ["code.exe", "--install-extension", path, "--force"]),
    );
    assert.equal(packages.length, 2);
    for (const path of packages) await assert.rejects(readFile(path), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("does not change Windows or WSL extensions if listing fails", async () => {
  const cases = [
    { label: "windows", profile: "windows-wsl" },
    { label: "windows", profile: "windows-standalone" },
    { label: "wsl", profile: "wsl" },
  ] as const;
  for (const { label, profile } of cases) {
    const calls: string[][] = [];
    const code = label === "windows" ? "code.cmd" : "code-server";
    await assert.rejects(
      syncMarketplaceExtensions({ label, code }, profile, async (argv) => {
        calls.push(argv);
        throw new Error("listing failed");
      }),
      /could not list .* extensions/,
      `profile: ${profile}`,
    );
    assert.deepEqual(
      calls,
      [[code, "--list-extensions", "--show-versions"]],
      `profile: ${profile}`,
    );
  }
});

describe("marketplace extension profiles", () => {
  const scenarios = [
    {
      name: "40 standalone Windows extensions when no WSL distro is present",
      platform: "win32" as const,
      isWsl: false,
      target: { label: "windows" as const, code: "code.cmd" },
      hasWslResult: false,
      listed: "ms-vscode-remote.remote-wsl@1.0.0\r\njnoortheen.nix-ide@1.0.0",
      expectedCount: 40,
      expectedIncluded: ["eamodio.gitlens", "tomoki1207.pdf"],
      expectedExcluded: ["ms-vscode-remote.remote-wsl", "jnoortheen.nix-ide"],
      expectedUninstalled: ["jnoortheen.nix-ide", "ms-vscode-remote.remote-wsl"],
      expectedWindowsBridged: [] as string[],
      expectedLocalInstalls: [
        "agent-kit:code.cmd",
        "vscode-svg-fit-preview:code.cmd",
        "vscode-html-viewer:code.cmd",
      ],
    },
    {
      name: "only the 2 WSL-host Windows extensions when a WSL distro is present",
      platform: "win32" as const,
      isWsl: false,
      target: { label: "windows" as const, code: "code.cmd" },
      hasWslResult: true,
      listed: "eamodio.gitlens@1.0.0",
      expectedCount: 2,
      expectedIncluded: ["ms-vscode-remote.remote-wsl", "tomoki1207.pdf"],
      expectedExcluded: ["eamodio.gitlens", "jnoortheen.nix-ide"],
      expectedUninstalled: ["eamodio.gitlens"],
      expectedWindowsBridged: [] as string[],
      expectedLocalInstalls: [
        "agent-kit:code.cmd",
        "vscode-svg-fit-preview:code.cmd",
        "vscode-html-viewer:code.cmd",
      ],
    },
    {
      name: "41 extensions on native Linux including PDF and Nix IDE",
      platform: "linux" as const,
      isWsl: false,
      target: { label: "linux" as const, code: "/usr/bin/code" },
      hasWslResult: undefined,
      listed: "ms-vscode-remote.remote-wsl@1.0.0",
      expectedCount: 41,
      expectedIncluded: ["eamodio.gitlens", "jnoortheen.nix-ide", "tomoki1207.pdf"],
      expectedExcluded: ["ms-vscode-remote.remote-wsl"],
      expectedUninstalled: ["ms-vscode-remote.remote-wsl"],
      expectedWindowsBridged: [] as string[],
      expectedLocalInstalls: [
        "local:/usr/bin/code",
        "vscode-svg-fit-preview:/usr/bin/code",
        "vscode-html-viewer:/usr/bin/code",
      ],
    },
    {
      name: "40 extensions on WSL excluding PDF and Remote WSL",
      platform: "linux" as const,
      isWsl: true,
      target: { label: "wsl" as const, code: "/vscode-server/bin/code-server" },
      hasWslResult: undefined,
      listed: "tomoki1207.pdf@1.0.0",
      expectedCount: 40,
      expectedIncluded: ["eamodio.gitlens", "jnoortheen.nix-ide"],
      expectedExcluded: ["tomoki1207.pdf", "ms-vscode-remote.remote-wsl"],
      expectedUninstalled: ["tomoki1207.pdf"],
      expectedWindowsBridged: ["ms-vscode-remote.remote-wsl", "tomoki1207.pdf"],
      expectedLocalInstalls: [
        "local:/vscode-server/bin/code-server",
        "vscode-svg-fit-preview:/vscode-server/bin/code-server",
        "vscode-html-viewer:/vscode-server/bin/code-server",
      ],
    },
  ];

  it.each(scenarios)(
    "installs $name",
    async ({
      platform,
      isWsl,
      target,
      hasWslResult,
      listed,
      expectedCount,
      expectedIncluded,
      expectedExcluded,
      expectedUninstalled,
      expectedWindowsBridged,
      expectedLocalInstalls,
    }) => {
      const installed: string[] = [];
      const uninstalled: string[] = [];
      const windowsBridged: string[] = [];
      const localInstalls: string[] = [];

      await applyExtensions(platform, isWsl, {
        selectTarget: async () => ({ ...target }),
        hasWsl: async () => {
          if (hasWslResult === undefined) {
            assert.fail(`WSL detection should not run on ${target.label}`);
          }
          return hasWslResult;
        },
        findPowerShell: () => powershell,
        installLocal: async (selected) => {
          localInstalls.push(`local:${selected.code}`);
        },
        installWindowsAgentKit: async (selected) => {
          localInstalls.push(`agent-kit:${selected.code}`);
        },
        installUnbundled: async (selected, extension) => {
          localInstalls.push(`${extension}:${selected.code}`);
        },
        run: async (argv) => {
          if (argv[0] === target.code) {
            if (argv[1] === "--list-extensions") return listed;
            if (argv[1] === "--install-extension" && argv[2]) installed.push(argv[2]);
            if (argv[1] === "--uninstall-extension" && argv[2]) uninstalled.push(argv[2]);
            return "";
          }
          const command = bridgeCommand(argv);
          if (command === "'--list-extensions' '--show-versions'") return "";
          const match = command.match(/^'--install-extension' '([^']+)'$/);
          if (match?.[1]) windowsBridged.push(match[1]);
          return "";
        },
      });

      assert.equal(installed.length, expectedCount);
      for (const extension of expectedIncluded) {
        assert.ok(installed.includes(extension), `expected ${extension} to be installed`);
      }
      for (const extension of expectedExcluded) {
        assert.ok(!installed.includes(extension), `expected ${extension} not to be installed`);
      }
      assert.deepEqual(uninstalled, expectedUninstalled);
      assert.deepEqual(windowsBridged, expectedWindowsBridged);
      assert.deepEqual(localInstalls, expectedLocalInstalls);
    },
  );

  it("skips WSL detection on Windows when no VS Code CLI is found", async () => {
    await applyExtensions("win32", false, {
      selectTarget: async () => undefined,
      hasWsl: async () => assert.fail("WSL detection should not run without a target"),
      run: async () => assert.fail("VS Code CLI should not run without a target"),
    });
  });

  it("aborts Windows sync without mutating extensions when WSL detection fails", async () => {
    await assert.rejects(
      applyExtensions("win32", false, {
        selectTarget: async () => ({ label: "windows", code: "code.cmd" }),
        hasWsl: async () => {
          throw new Error("Timed out after 5000ms");
        },
        run: async () => assert.fail("VS Code CLI should not run when WSL detection fails"),
        installWindowsAgentKit: async () =>
          assert.fail("Agent Kit should not install when WSL detection fails"),
        installUnbundled: async () =>
          assert.fail("Unbundled extensions should not install when WSL detection fails"),
      }),
      /Timed out after 5000ms/,
    );
  });
});

describe("hasWslDistro", () => {
  const scenarios = [
    {
      name: "a UTF-8 distro list",
      stdout: Buffer.from("Ubuntu-24.04\n", "utf8"),
      expected: true,
    },
    {
      name: "empty output",
      stdout: Buffer.from(""),
      expected: false,
    },
    {
      name: "whitespace-only output",
      stdout: Buffer.from("  \r\n\n"),
      expected: false,
    },
    {
      name: "docker-desktop distros only",
      stdout: Buffer.from("docker-desktop\r\ndocker-desktop-data\r\nDOCKER-DESKTOP\r\n"),
      expected: false,
    },
    {
      name: "user distros mixed with docker-desktop distros in UTF-8",
      stdout: Buffer.from("docker-desktop\r\ndocker-desktop-data\r\nUbuntu\r\n"),
      expected: true,
    },
    {
      name: "a UTF-16LE list with BOM",
      stdout: Buffer.from("\uFEFFUbuntu\r\n", "utf16le"),
      expected: true,
    },
    {
      name: "a UTF-16LE list with BOM containing only docker-desktop distros",
      stdout: Buffer.from("\uFEFFdocker-desktop\r\ndocker-desktop-data\r\n", "utf16le"),
      expected: false,
    },
    {
      name: "user distros mixed with docker-desktop distros in UTF-16LE",
      stdout: Buffer.from("\uFEFFdocker-desktop\r\nUbuntu-24.04\r\n", "utf16le"),
      expected: true,
    },
  ];

  it.each(scenarios)("returns $expected for $name", async ({ stdout, expected }) => {
    assert.strictEqual(await hasWslDistro(fakeWsl(stdout)), expected);
  });

  it("returns false when wsl.exe is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "wsl-missing-"));
    try {
      const detected = await hasWslDistro({
        command: { executable: join(root, "missing-wsl.exe"), arguments: [] },
      });
      assert.strictEqual(detected, false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns false when wsl.exe exits with a non-zero status", async () => {
    const detected = await hasWslDistro(fakeWsl(Buffer.from("Ubuntu\n"), 1));
    assert.strictEqual(detected, false);
  });

  it("passes WSL_UTF8=1 to wsl.exe", async () => {
    const detected = await hasWslDistro({
      command: {
        executable: process.execPath,
        arguments: [
          "-e",
          'if (process.env.WSL_UTF8 !== "1") process.exit(2); await Bun.stdout.write("Ubuntu-24.04\\n")',
        ],
      },
    });
    assert.strictEqual(detected, true);
  });

  it("throws when wsl.exe does not exit within the timeout", async () => {
    const command = {
      executable: process.execPath,
      arguments: ["-e", "setTimeout(() => {}, 10000)"],
    };
    await assert.rejects(
      hasWslDistro({ command, timeoutMs: 50 }),
      new Error(
        `Timed out after 50ms while running "${command.executable} ${command.arguments.join(" ")}"`,
      ),
    );
  });
});

function fakeWsl(stdout: Uint8Array, exitCode = 0) {
  return {
    command: {
      executable: process.execPath,
      arguments: [
        "-e",
        `await Bun.stdout.write(Buffer.from(${JSON.stringify([...stdout])})); process.exit(${exitCode})`,
      ],
    },
  };
}
