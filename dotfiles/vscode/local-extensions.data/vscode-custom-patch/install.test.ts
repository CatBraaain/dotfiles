import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, it, spyOn } from "bun:test";
import { applyCustomPatch, selectPatchTargets } from "../../vscode-custom-patch.apply.ts";
import { buildProject, buildScmSelection } from "./scripts/build.ts";
import { ensurePatched } from "./src/patch.ts";

const first = "a".repeat(64);
const second = "b".repeat(64);
const installed = "catbraaain.vscode-custom-patch@1.0.0";
const linux = { platform: "linux" as const, codeCommand: ["code"] };
const windows = { platform: "windows", powershell: "powershell.exe" } as const;
const windowsFromWsl = { ...windows, fromWsl: true } as const;
const activeAppOut = "C:\\Program Files\\VS Code\\O’Brien\\8a14f0cc1b\\resources\\app\\out";
const locateApp =
  "if (!(Get-Command code -ErrorAction SilentlyContinue)) { exit 0 }; code --locate-shell-integration-path pwsh";
const shellIntegrationPath = `${activeAppOut}\\vs\\workbench\\contrib\\terminal\\common\\scripts\\shellIntegration.ps1`;
let root: string;
let vscodeDir: string;
let vsix: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "vscode-install-test-"));
  vscodeDir = join(root, "dist");
  await mkdir(vscodeDir);
  vsix = join(vscodeDir, "vscode-custom-patch-1.0.0.data.vsix");
  await writeFile(vsix, "");
  await writeFile(vsix + ".sha256", first);
  await writeFile(
    vsix + ".content.json",
    JSON.stringify({
      manifest: { publisher: "catbraaain", name: "vscode-custom-patch", version: "1.0.0" },
      extensionSha256: first,
    }),
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function linuxReceipt() {
  return join(
    root,
    ".cache/dotfiles/vscode-extensions",
    "linux",
    "catbraaain.vscode-custom-patch.sha256",
  );
}

function linuxInjectPath() {
  return join(vscodeDir, "vscode-custom-patch", "inject.data.js");
}

it("installs a same-version VSIX on first apply and injects only after installation succeeds", async () => {
  const calls: string[][] = [];
  await applyCustomPatch(vscodeDir, root, linux, async (argv) => {
    calls.push(argv);
    if (argv[1] === linuxInjectPath()) {
      assert.equal((await readFile(linuxReceipt(), "utf8")).trim(), first);
    }
    return argv.includes("--list-extensions") ? installed : "";
  });
  assert.deepEqual(calls, [
    ["code", "--list-extensions", "--show-versions"],
    ["code", "--install-extension", vsix, "--force"],
    [process.execPath, linuxInjectPath()],
  ]);
});

it("reports the extension ID without echoing the installer success output", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    await applyCustomPatch(vscodeDir, root, linux, async (argv) =>
      argv.includes("--install-extension") ? "Extension was successfully installed.\n" : "",
    );
    assert.deepEqual(log.mock.calls, [["[linux] install catbraaain.vscode-custom-patch"]]);
    assert.deepEqual(stdout.mock.calls, []);
  } finally {
    stdout.mockRestore();
    log.mockRestore();
  }
});

it("skips only the VSIX installation on a content hit, and reinstalls if absent", async () => {
  await applyCustomPatch(vscodeDir, root, linux, async () => "");
  const calls: string[] = [];
  await applyCustomPatch(vscodeDir, root, linux, async (argv) => {
    calls.push(argv[1]!);
    return argv.includes("--list-extensions") ? installed : "";
  });
  assert.deepEqual(calls, ["--list-extensions", linuxInjectPath()]);
  calls.length = 0;
  await applyCustomPatch(vscodeDir, root, linux, async (argv) => {
    calls.push(argv[1]!);
    return "";
  });
  assert.deepEqual(calls, ["--list-extensions", "--install-extension", linuxInjectPath()]);
});

it("skips injection on a failed same-version update, then retries it before injecting", async () => {
  await applyCustomPatch(vscodeDir, root, linux, async () => "");
  await writeFile(vsix + ".sha256", second);
  await assert.rejects(
    applyCustomPatch(vscodeDir, root, linux, async (argv) => {
      if (argv.includes("--install-extension")) throw new Error("install failed");
      if (argv[1] === linuxInjectPath()) assert.fail("injection must not run");
      return installed;
    }),
    /install failed/,
  );
  assert.equal((await readFile(linuxReceipt(), "utf8")).trim(), first);
  const calls: string[] = [];
  await applyCustomPatch(vscodeDir, root, linux, async (argv) => {
    calls.push(argv[1]!);
    return argv.includes("--list-extensions") ? installed : "";
  });
  assert.deepEqual(calls, ["--list-extensions", "--install-extension", linuxInjectPath()]);
  assert.equal((await readFile(linuxReceipt(), "utf8")).trim(), second);
});

it.skipIf(process.platform !== "linux")(
  "selects Windows through PowerShell and adds only a native Linux desktop CLI from WSL",
  async () => {
    const windowsBin = join(root, "windows", "bin");
    const remoteBin = join(root, "server", "bin", "remote-cli");
    const aliases = join(root, "aliases");
    const wrappers = join(root, "wrapper", "bin");
    for (const bin of [windowsBin, remoteBin, aliases, wrappers])
      await mkdir(bin, { recursive: true });
    await writeFile(join(windowsBin, "code"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(windowsBin, "..", "Code.exe"), "");
    const powershell = join(windowsBin, "powershell.exe");
    await writeFile(powershell, "", { mode: 0o755 });
    await symlink(join(windowsBin, "code"), join(aliases, "code"));
    await writeFile(join(remoteBin, "code"), "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(
      join(wrappers, "code"),
      `#!/bin/sh\nexec "${join(windowsBin, "code")}" "$@"\n`,
      { mode: 0o755 },
    );
    const path = [aliases, windowsBin, remoteBin, wrappers].join(delimiter);

    const windowsTarget = { ...windowsFromWsl, powershell };
    assert.deepEqual(await selectPatchTargets("linux", true, path), [windowsTarget]);
    assert.deepEqual(await selectPatchTargets("win32", false, path), [windows]);

    const desktopBin = join(root, "linux", "bin");
    await mkdir(desktopBin, { recursive: true });
    const desktopCode = join(desktopBin, "code");
    await writeFile(desktopCode, "#!/bin/sh\n", { mode: 0o755 });
    await writeFile(join(desktopBin, "..", "code"), "\x7fELF");
    assert.deepEqual(await selectPatchTargets("linux", true, [path, desktopBin].join(delimiter)), [
      { platform: "linux", codeCommand: ["env", "-u", "VSCODE_IPC_HOOK_CLI", desktopCode] },
      windowsTarget,
    ]);
    assert.deepEqual(await selectPatchTargets("linux", false, [desktopBin, path].join(delimiter)), [
      { platform: "linux", codeCommand: [desktopCode] },
    ]);
  },
);

it("stages a WSL-built VSIX locally and injects into the active Windows app", async () => {
  const windowsTemp = "C:\\Temp\\";
  const windowsVsix = `${windowsTemp}dotfiles-vsix-fixture\\vscode-custom-patch-1.0.0.data.vsix`;
  const wslTemp = join(root, "windows-temp");
  const wslAppOut = join(root, "windows-app", "out");
  await mkdir(wslTemp);
  await writeFile(vsix, "WSL build");
  let stagedVsix: string | undefined;
  const calls: string[][] = [];
  await applyCustomPatch(vscodeDir, root, windowsFromWsl, async (argv) => {
    calls.push(argv);
    if (argv[0] === "wslpath") {
      if (argv[1] === "-w") {
        stagedVsix = argv[2];
        assert.ok(stagedVsix?.startsWith(join(wslTemp, "dotfiles-vsix-")));
        assert.equal(await readFile(stagedVsix!, "utf8"), "WSL build");
        return `${windowsVsix}\r\n`;
      }
      return argv[2] === windowsTemp ? `${wslTemp}\n` : `${wslAppOut}\n`;
    }
    if (argv[0] === process.execPath) return "";
    const script = Buffer.from(argv.at(-1)!, "base64").toString("utf16le");
    assert.match(script, /Remove-Item Env:VSCODE_IPC_HOOK_CLI/);
    const command = windowsCommand(argv);
    if (command.includes("'Windows VSIX staging required'"))
      return "Windows VSIX staging required\r\n";
    if (command === "[IO.Path]::GetTempPath()") return `${windowsTemp}\r\n`;
    return command === locateApp ? shellIntegrationPath : "";
  });
  assert.equal(calls.length, 8);
  assert.match(windowsCommand(calls[0]!), /--locate-extension 'catbraaain\.vscode-custom-patch'/);
  assert.equal(windowsCommand(calls[1]!), locateApp);
  assert.ok(windowsCommand(calls[5]!).includes(`Install-Extension $code '${windowsVsix}'`));
  assert.deepEqual(calls[6], ["wslpath", "-u", activeAppOut]);
  assert.ok(stagedVsix);
  await assert.rejects(readFile(stagedVsix), { code: "ENOENT" });
  assert.deepEqual(calls[7], [
    process.execPath,
    join(vscodeDir, "vscode-custom-patch", "cli.js"),
    "ensure",
    "--app-out",
    wslAppOut,
  ]);
});

it("skips the Windows target from WSL when Windows Code is unavailable", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    const calls: string[][] = [];
    await applyCustomPatch(vscodeDir, root, windowsFromWsl, async (argv) => {
      calls.push(argv);
      if (windowsCommand(argv) === locateApp) return "";
      return "VS Code CLI not found; skipping\r\n";
    });
    assert.equal(calls.length, 2);
    assert.match(windowsCommand(calls[0]!), /--locate-extension/);
    assert.equal(windowsCommand(calls[1]!), locateApp);
    assert.deepEqual(warning.mock.calls, [["[windows] VS Code CLI not found; skipping"]]);
  } finally {
    warning.mockRestore();
  }
});

it("locates the Windows app during VSIX sync but waits for sync before injection", async () => {
  const calls: string[][] = [];
  const lookupStarted = Promise.withResolvers<void>();
  const events: string[] = [];
  await applyCustomPatch(vscodeDir, root, windows, async (argv) => {
    calls.push(argv);
    if (argv[0] === process.execPath) {
      events.push("inject");
      return "";
    }
    if (windowsCommand(argv) === locateApp) {
      events.push("lookup");
      lookupStarted.resolve();
      return shellIntegrationPath;
    }
    events.push("sync started");
    await lookupStarted.promise;
    events.push("sync finished");
    return "";
  });
  assert.deepEqual(events, ["sync started", "lookup", "sync finished", "inject"]);
  assert.equal(calls.length, 3);
  assert.ok(windowsCommand(calls[0]!).includes(`Install-Extension $code '${vsix}'`));
  assert.equal(windowsCommand(calls[1]!), locateApp);
  assert.deepEqual(calls[2], [
    process.execPath,
    join(vscodeDir, "vscode-custom-patch", "cli.js"),
    "ensure",
    "--app-out",
    activeAppOut,
  ]);
});

it("propagates a Windows sync failure without injecting even if lookup succeeds", async () => {
  const calls: string[][] = [];
  await assert.rejects(
    applyCustomPatch(vscodeDir, root, windows, async (argv) => {
      calls.push(argv);
      if (windowsCommand(argv) === locateApp) return shellIntegrationPath;
      throw new Error("sync failed");
    }),
    /sync failed/,
  );
  assert.equal(calls.length, 2);
  assert.equal(windowsCommand(calls[1]!), locateApp);
});

it("warns and leaves startup to retry when Windows injection fails", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await applyCustomPatch(vscodeDir, root, windows, async (argv) => {
      if (argv[0] === process.execPath) throw new Error("not writable");
      return windowsCommand(argv) === locateApp ? shellIntegrationPath : "";
    });
    assert.match(String(warning.mock.calls[0]?.[0]), /will retry at startup.*not writable/);
  } finally {
    warning.mockRestore();
  }
});

it("skips Windows injection when code does not identify an app output directory", async () => {
  const warning = spyOn(console, "warn").mockImplementation(() => {});
  const calls: string[][] = [];
  try {
    await applyCustomPatch(vscodeDir, root, windows, async (argv) => {
      calls.push(argv);
      return windowsCommand(argv) === locateApp ? shellIntegrationPath.slice(2) : "";
    });
    assert.equal(windowsCommand(calls.at(-1)!), locateApp);
    assert.match(
      String(warning.mock.calls[0]?.[0]),
      /could not locate the VS Code app output directory/,
    );
  } finally {
    warning.mockRestore();
  }
});

it("reuses a successful workbench patch only while the CLI and bundle match", async () => {
  const html = join(root, "vs/code/electron-browser/workbench/workbench.html");
  const bundle = join(root, "vs/workbench/workbench.desktop.main.js");
  const cli = join(vscodeDir, "cli.js");
  const receipt = join(root, ".cache/dotfiles/vscode-extensions/cli.js.workbench.sha256");
  await mkdir(dirname(html), { recursive: true });
  await mkdir(dirname(bundle), { recursive: true });
  await writeFile(html, "<html></html>");
  const original = `var Sorter = class {
    constructor(explorer, context) { this.explorerService = explorer; this.contextService = context; }
    compare(left, right) { if (left.isRoot) return -1; return 0; }
  };`;
  await writeFile(bundle, original);
  await buildProject(import.meta.dir, vscodeDir, async () => {});
  function ensure() {
    const result = Bun.spawnSync([process.execPath, cli, "ensure", "--app-out", root], {
      env: { ...process.env, DOTFILES_HOME_ROOT: root },
    });
    assert.equal(result.exitCode, 0, result.stderr.toString());
    return result.stdout.toString();
  }

  assert.match(ensure(), /patched into workbench/);
  const patched = await readFile(bundle, "utf8");
  const firstReceipt = await readFile(receipt, "utf8");
  await utimes(receipt, 1, 1);
  assert.match(ensure(), /already matches/);
  assert.equal((await stat(receipt)).mtimeMs, 1000);

  await writeFile(cli, (await readFile(cli, "utf8")) + "\n");
  assert.match(ensure(), /already matches/);
  assert.notEqual(await readFile(receipt, "utf8"), firstReceipt);
  await writeFile(bundle, original);
  assert.match(ensure(), /patched into workbench/);
  assert.equal(await readFile(bundle, "utf8"), patched);
});

it("replaces the old HTML injection only in the selected app and keeps the SCM bridge", async () => {
  const oldOut = join(root, "old", "out");
  const selectedOut = join(root, "selected", "out");
  const original = "<html><head></head></html>";
  const workbenchFile = join("vs", "code", "electron-browser", "workbench", "workbench.html");
  const bundleFile = join("vs", "workbench", "workbench.desktop.main.js");
  const originalBundle = `
var viewService = createDecorator("scmView");
registry.registerCommand("scm.setActiveProvider", accessor => { accessor.get(viewService); });
class View {
  constructor() { this.selectionModeConfig = config("scm.repositories.selectionMode"); }
  set visibleRepositories(repositories) {}
}
var Sorter = class {
  constructor(explorer, context) { this.explorerService = explorer; this.contextService = context; }
  compare(left, right) {
    if (left.isRoot) return -1;
    if (right.isRoot) return 1;
    return left.name.localeCompare(right.name);
  }
};`;
  for (const out of [oldOut, selectedOut]) {
    const html = join(out, workbenchFile);
    const bundle = join(out, bundleFile);
    await mkdir(dirname(html), { recursive: true });
    await mkdir(dirname(bundle), { recursive: true });
    await writeFile(html, original);
    await writeFile(bundle, originalBundle);
  }
  const scmSelectionSource = await buildScmSelection(import.meta.dir);
  assert.equal(
    ensurePatched({
      searchDirs: [selectedOut],
      plugins: [{ name: "scm-collapse.js", content: "window.legacyCollapse = true;" }],
      scmSelectionSource,
    }),
    "patched",
  );
  assert.match(await readFile(join(selectedOut, workbenchFile), "utf8"), /legacyCollapse/);
  const legacyBundle = await readFile(join(selectedOut, bundleFile), "utf8");
  const legacyBridge = legacyBundle.slice(
    legacyBundle.indexOf("\n// vscode-custom-patch: SCM bridge start"),
  );

  await buildProject(import.meta.dir, vscodeDir, async () => {});
  const cli = join(vscodeDir, "cli.js");
  const patch = Bun.spawnSync([process.execPath, cli, "ensure", "--app-out", selectedOut]);
  assert.equal(patch.exitCode, 0, patch.stderr.toString());
  assert.equal(await readFile(join(selectedOut, workbenchFile), "utf8"), original);
  assert.equal(await readFile(join(oldOut, workbenchFile), "utf8"), original);
  const patchedBundle = await readFile(join(selectedOut, bundleFile), "utf8");
  assert.match(patchedBundle, /vscode-custom-patch: sort-explorer start/);
  assert.ok(patchedBundle.endsWith(legacyBridge));
  assert.match(legacyBridge, /agentKit\.scm\.selectRepositories/);
  assert.equal(await readFile(join(oldOut, bundleFile), "utf8"), originalBundle);

  const repeat = Bun.spawnSync([process.execPath, cli, "ensure", "--app-out", selectedOut]);
  assert.equal(repeat.exitCode, 0, repeat.stderr.toString());
  assert.match(repeat.stdout.toString(), /patch already matches/);

  const restore = Bun.spawnSync([process.execPath, cli, "remove", "--app-out", selectedOut]);
  assert.equal(restore.exitCode, 0, restore.stderr.toString());
  assert.equal(await readFile(join(selectedOut, workbenchFile), "utf8"), original);
  assert.equal(await readFile(join(selectedOut, bundleFile), "utf8"), originalBundle);
});

function windowsCommand(argv: string[]): string {
  assert.deepEqual(argv.slice(0, -1), [
    windows.powershell,
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
  ]);
  const script = Buffer.from(argv.at(-1)!, "base64").toString("utf16le");
  const afterSetup = "; Set-Location -LiteralPath $env:SystemRoot; ";
  const exit = "; exit $LASTEXITCODE";
  assert.ok(script.includes(afterSetup));
  assert.ok(script.endsWith(exit));
  return script.slice(script.indexOf(afterSetup) + afterSetup.length, -exit.length);
}
