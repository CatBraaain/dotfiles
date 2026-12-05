import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "bun:test";
import { applyCustomPatch } from "../../vscode-custom-patch.apply.ts";

const windows = { platform: "windows", powershell: "powershell.exe" } as const;
const windowsFromWsl = { ...windows, fromWsl: true } as const;
const extensionId = "catbraaain.vscode-custom-patch";
const vsixName = "vscode-custom-patch-1.0.0.data.vsix";
const manifest = { publisher: "catbraaain", name: "vscode-custom-patch", version: "1.0.0" };
const oldReceipt = "a".repeat(64);

it.skipIf(process.platform !== "win32")(
  "compares the installed Windows extension and serializes Windows and WSL updates",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "dotfiles-vscode-windows-"));
    try {
      const home = join(root, "home");
      const temp = join(root, "temp");
      const installedDirectory = join(root, "installed-extension");
      const installedPath = join(installedDirectory, "extension.js");
      const installedManifest = join(installedDirectory, "package.json");
      const packagedManifest = join(root, "package.json");
      const installsPath = join(root, "installs");
      const receiptPath = join(
        home,
        ".cache",
        "dotfiles",
        "vscode-extensions",
        "windows",
        `${extensionId}.sha256`,
      );
      const native = join(root, "native input");
      const wsl = join(root, "wsl input");
      const nativeInstalled = join(root, "native-installed");
      const wslTriedMutex = join(root, "wsl-tried-mutex");
      const mutexPrefix = `Global\\dotfiles.test.${randomUUID()}.`;
      const assertMutexHeld = encodeWindowsScript(String.raw`
$ErrorActionPreference = 'Stop'
$userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$mutex = [Threading.Mutex]::OpenExisting("${mutexPrefix}${extensionId}.$userSid")
try { if ($mutex.WaitOne(0)) { $mutex.ReleaseMutex(); exit 1 } }
finally { $mutex.Dispose() }
`);
      await Promise.all([temp, native, wsl, installedDirectory].map((path) => mkdir(path)));
      await mkdir(dirname(receiptPath), { recursive: true });
      await Promise.all([
        writePackage(native, "A"),
        writePackage(wsl, "B"),
        writeFile(receiptPath, oldReceipt),
        writeFile(
          packagedManifest,
          JSON.stringify({ ...manifest, __metadata: { source: "vsix" } }),
        ),
        writeFile(
          join(root, "code.cmd"),
          [
            "@echo off",
            'if "%FIXTURE_REQUIRE_MUTEX%"=="1" (',
            `  "%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -NonInteractive -EncodedCommand ${assertMutexHeld}`,
            "  if errorlevel 1 exit /b 5",
            ")",
            'if "%~1"=="--locate-extension" (',
            `  if not "%~2"=="${extensionId}" exit /b 2`,
            '  if exist "%FIXTURE_INSTALLED%\\extension.js" echo %FIXTURE_INSTALLED%',
            "  exit /b 0",
            ")",
            'if not "%~1"=="--install-extension" exit /b 2',
            'if not "%~3"=="--force" exit /b 3',
            'if "%FIXTURE_FAIL_INSTALL%"=="1" exit /b 7',
            'copy /y "%~2" "%FIXTURE_INSTALLED%\\extension.js" > nul || exit /b 4',
            'copy /y "%FIXTURE_MANIFEST%" "%FIXTURE_INSTALLED%\\package.json" > nul || exit /b 4',
            '>> "%FIXTURE_INSTALLS%" echo %~2',
          ].join("\r\n"),
        ),
      ]);
      const overrides = {
        PATH: root,
        USERPROFILE: home,
        TMP: temp,
        TEMP: temp,
        FIXTURE_INSTALLED: installedDirectory,
        FIXTURE_MANIFEST: packagedManifest,
        FIXTURE_INSTALLS: installsPath,
        FIXTURE_NATIVE_INSTALLED: nativeInstalled,
        FIXTURE_WSL_TRIED_MUTEX: wslTriedMutex,
        FIXTURE_REQUIRE_MUTEX: "0",
        FIXTURE_FAIL_INSTALL: "0",
      };
      const inherited = Object.entries(process.env).filter(
        ([name]) => !(name.toUpperCase() in overrides),
      );
      const environment = { ...Object.fromEntries(inherited), ...overrides };
      const powershellExe =
        Bun.which(windows.powershell) ?? assert.fail("Windows PowerShell not found");
      const installExtension = /^[ \t]*Install-Extension \$code .+$/m;
      let testOverlap = true;
      let injections = 0;
      async function run(argv: string[]): Promise<string> {
        if (argv[0] === "wslpath") return argv[2]!;
        if (argv[0] === process.execPath) {
          injections++;
          return "";
        }
        const script = decodeWindowsScript(argv);
        if (script.includes("--locate-shell-integration-path")) {
          return `${root}\\out\\vs\\workbench\\contrib\\terminal\\common\\scripts\\shellIntegration.ps1`;
        }
        let isolatedScript = script.replace("Global\\dotfiles.", mutexPrefix);
        const isWsl = script.includes("Remove-Item Env:VSCODE_IPC_HOOK_CLI");
        const hasPackage = script.includes("[windows] install");
        if (testOverlap && hasPackage && !isWsl) {
          assert.match(script, installExtension);
          isolatedScript = isolatedScript.replace(
            installExtension,
            String.raw`$&
      [IO.File]::WriteAllText($env:FIXTURE_NATIVE_INSTALLED, '')
      $deadline = [DateTime]::UtcNow.AddSeconds(8)
      while (![IO.File]::Exists($env:FIXTURE_WSL_TRIED_MUTEX)) {
        if ([DateTime]::UtcNow -ge $deadline) { throw 'WSL did not try the mutex' }
        Start-Sleep -Milliseconds 20
      }`,
          );
        }
        if (testOverlap && isWsl && !hasPackage && script.includes("--locate-extension")) {
          const acquireMutex = /^[ \t]*try \{ \$null = \$mutex\.WaitOne\(\) \}$/m;
          assert.match(script, acquireMutex);
          isolatedScript = isolatedScript.replace(
            acquireMutex,
            String.raw`    if ($mutex.WaitOne(0)) { $mutex.ReleaseMutex(); throw 'Expected native apply to hold the mutex' }
    [IO.File]::WriteAllText($env:FIXTURE_WSL_TRIED_MUTEX, '')
$&`,
          );
        }
        const child = Bun.spawn(
          [powershellExe, ...argv.slice(1, -1), encodeWindowsScript(isolatedScript)],
          {
            env: environment,
            stdout: "pipe",
            stderr: "pipe",
          },
        );
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        if (exitCode !== 0) throw new Error(`PowerShell exited with code ${exitCode}: ${stderr}`);
        return stdout;
      }

      const applyA = applyCustomPatch(native, home, windows, run);
      try {
        await Promise.race([
          waitForFile(nativeInstalled),
          applyA.then(() => assert.fail("A did not pause after installing")),
        ]);
        assert.equal(await readFile(installedPath, "utf8"), "A");
        await applyCustomPatch(wsl, root, windowsFromWsl, run);
      } finally {
        await writeFile(wslTriedMutex, "");
        await applyA;
        testOverlap = false;
      }

      assert.equal(await readFile(installedPath, "utf8"), "B");
      const installs = (await readFile(installsPath, "utf8")).trim().split(/\r?\n/);
      assert.equal(installs[0], join(native, vsixName));
      assert.ok(installs[1]?.startsWith(join(temp, "dotfiles-vsix-")));
      await assert.rejects(readFile(installs[1]!), { code: "ENOENT" });

      environment.FIXTURE_REQUIRE_MUTEX = "1";
      await applyCustomPatch(wsl, root, windowsFromWsl, run);
      assert.equal((await readFile(installsPath, "utf8")).trim().split(/\r?\n/).length, 2);

      const injectionsBeforeFailure = injections;
      environment.FIXTURE_FAIL_INSTALL = "1";
      await assert.rejects(
        applyCustomPatch(native, home, windows, run),
        /PowerShell exited with code 7/,
      );
      assert.equal(injections, injectionsBeforeFailure);
      environment.FIXTURE_FAIL_INSTALL = "0";

      await applyCustomPatch(native, home, windows, run);
      await applyCustomPatch(native, home, windows, run);
      assert.equal((await readFile(installsPath, "utf8")).trim().split(/\r?\n/).length, 3);
      assert.equal(await readFile(installedPath, "utf8"), "A");

      await writeFile(
        installedManifest,
        JSON.stringify({ ...manifest, __METADATA: { changed: true } }),
      );
      await applyCustomPatch(native, home, windows, run);
      assert.equal(
        await readFile(installedManifest, "utf8"),
        await readFile(packagedManifest, "utf8"),
      );
      assert.equal((await readFile(installsPath, "utf8")).trim().split(/\r?\n/).length, 4);
      assert.equal(await readFile(receiptPath, "utf8"), oldReceipt);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  25_000,
);

async function writePackage(directory: string, extension: string): Promise<void> {
  const vsix = join(directory, vsixName);
  const extensionSha256 = new Bun.CryptoHasher("sha256").update(extension).digest("hex");
  await writeFile(vsix, extension);
  await writeFile(`${vsix}.content.json`, JSON.stringify({ manifest, extensionSha256 }));
}

async function waitForFile(path: string): Promise<void> {
  const deadline = performance.now() + 8_000;
  while (!(await Bun.file(path).exists())) {
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for ${path}`);
    await Bun.sleep(20);
  }
}

function decodeWindowsScript(argv: string[]): string {
  return Buffer.from(argv.at(-1)!, "base64").toString("utf16le");
}

function encodeWindowsScript(script: string): string {
  return Buffer.from(script, "utf16le").toString("base64");
}
