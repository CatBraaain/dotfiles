import assert from "node:assert/strict";
import { spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import type { InstallProfile } from "./marking";
import {
  checkGoTargetAsUser,
  installPiAsUser,
  installWindows,
  syncPackagesAsUser,
} from "./windows";
import { PI_LAUNCHER_NAME } from "./windows-pi";

const wingetSourceId = "Microsoft.Winget.Source_8wekyb3d8bbwe";
const customManifestApps = new Set(["runx", "flock"]);
const refreshPath = [
  "powershell",
  "-NoProfile",
  "-Command",
  "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')",
];
const piBuild = [
  process.execPath,
  "build",
  "--compile",
  "--no-compile-autoload-dotenv",
  "--no-compile-autoload-bunfig",
  join(import.meta.dir, "windows-pi.ts"),
  "--outfile",
  "<staged pi.exe>",
];
const bunInstall = [process.execPath, "add", "-g", "--silent"];
const pinnedBunInstall = [...bunInstall, "@example/cli@1.2.3"];
const prettierInstall = [...bunInstall, "prettier"];
const markdownTableInstall = [...bunInstall, "prettier-markdown-table"];
const uvPythonInstallCommand =
  '$uv = "$HOME/scoop/shims/uv.exe"; & $uv python install 3.15 --default --preview-features python-install-default; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; & $uv python upgrade';

const devWinget = `Git.Git Microsoft.VisualStudioCode`;
const workWinget = `w4po.ExplorerTabUtility AdrienAllard.FileConverter LocalSend.LocalSend
  M2Team.NanaZip OpenWhispr.OpenWhispr ShareX.ShareX Rime.Weasel Microsoft.WindowsTerminal`;
const personalWinget = `HaraldBoegeholz.h2testw Mojang.MinecraftLauncher Valve.Steam`;

const devScoopApps = ["nodejs-lts", "microsoft-coreutils", "gh", "uv", "ripgrep", "flock"];
const workScoopApps = [
  "autologon",
  "easy-context-menu",
  "imageglass",
  "mpc-be",
  "windirstat",
  "context-menu-manager",
  "runx",
  "komac",
  "autohotkey",
];
const personalScoopApps = [
  "msiafterburner",
  "cpu-z",
  "fancontrol",
  "obs-studio",
  "rtss",
  "anki",
  "losslesscut",
  "gimp",
  "shotcut",
  "unigetui",
];

type FailingCommand =
  | "winget"
  | "bun"
  | "pi"
  | "pi-child"
  | "pi-elevated"
  | "pi-build"
  | "pinned-bun"
  | "uv"
  | "chromium"
  | "pwsh"
  | "pwsh-spawn"
  | "running-apps"
  | "running-packages"
  | `scoop-uninstall:${string}`
  | "checkver"
  | `unresolved:${string}`
  | "scoop-batch-update"
  | `scoop-install:${string}`
  | `scoop-update:${string}`
  | `scoop-bucket:${string}`;

function wingetInstall(packageIds: string, ...options: string[]): string[] {
  return [
    "winget",
    "install",
    ...packageIds.trim().split(/\s+/),
    ...options,
    "--ignore-unavailable",
    "--source",
    "winget",
  ];
}

function windowsFixture(
  configText?: string,
  refreshedPath: string | ((userProfile: string) => string) = "machine;user",
) {
  const userProfile = mkdtempSync(join(tmpdir(), "windows-installer-test-"));
  const resolvedRefreshedPath =
    typeof refreshedPath === "function" ? refreshedPath(userProfile) : refreshedPath;
  const appData = join(userProfile, "AppData", "Local");
  const desktop = join(userProfile, "Desktop");
  const winget = join(appData, "Microsoft", "WinGet");
  const packages = join(winget, "Packages");
  const links = join(winget, "Links");
  mkdirSync(desktop);
  mkdirSync(links, { recursive: true });
  const desktopShortcut = join(desktop, "App.lnk");
  writeFileSync(desktopShortcut, "desktop shortcut");
  const npmPrefix = join(appData, "custom npm prefix");
  mkdirSync(npmPrefix);

  function scoopShim(name: string): string {
    return join(userProfile, "scoop", "shims", name);
  }

  function scoopAppCurrent(app: string): string {
    return join(userProfile, "scoop", "apps", app, "current");
  }

  const gsudo = join(scoopAppCurrent("gsudo"), "gsudo.exe");
  function uvInstall(spec: string): string[] {
    return [gsudo, "-i", "Medium", "-d", scoopShim("uv.exe"), "tool", "install", "-q", spec];
  }
  const stealthwebInstall = uvInstall("stealthweb @ git+https://github.com/CatBraaain/stealthweb");
  const chromiumInstall = [
    gsudo,
    "-i",
    "Medium",
    "-d",
    scoopShim("uvx.exe"),
    "playwright",
    "install",
    "chrome-for-testing",
    "--no-shell",
  ];
  function userPowerShell(command: string): string[] {
    return [gsudo, "-i", "Medium", "-d", "pwsh", "-NoProfile", "-Command", command];
  }
  const vitePlusInstall = userPowerShell("$env:CI = 'true'; irm https://vite.plus/ps1 | iex");
  const bucketDir = join(userProfile, "local bucket");
  const checkverScript = join(scoopAppCurrent("scoop"), "bin", "checkver.ps1");
  const checkver = [
    gsudo,
    "-i",
    "Medium",
    "-d",
    "powershell",
    "-NoProfile",
    "-File",
    checkverScript,
    "-Dir",
    "<stage>",
    "-Update",
  ];
  function scoopTarget(app: string): string {
    return customManifestApps.has(app) ? join(bucketDir, `${app}.json`) : app;
  }

  const scoopCmd = scoopShim("scoop.cmd");

  function seedScoopBucket(name: string): string {
    const bucketPath = join(userProfile, "scoop", "buckets", name);
    mkdirSync(bucketPath, { recursive: true });
    return bucketPath;
  }

  function removeScoopBucket(name: string): void {
    rmSync(join(userProfile, "scoop", "buckets", name), { recursive: true, force: true });
  }

  function seedScoopApp(app: string, version = "1.0.0"): string {
    const currentPath = scoopAppCurrent(app);
    mkdirSync(currentPath, { recursive: true });
    writeFileSync(join(currentPath, "scoop-manifest.json"), JSON.stringify({ version }));
    writeFileSync(join(currentPath, "scoop-install.json"), "{}");
    return currentPath;
  }

  function seedFailedScoopApp(app: string, version = "1.0.0"): string {
    const versionPath = join(userProfile, "scoop", "apps", app, version);
    mkdirSync(versionPath, { recursive: true });
    return versionPath;
  }

  mkdirSync(dirname(gsudo), { recursive: true });
  writeFileSync(gsudo, "gsudo");
  seedScoopBucket("extras");
  seedScoopBucket("sysinternals");

  const scoopAppsWin32Dir = win32.join(userProfile, "scoop", "apps");
  const elevationCheck = [gsudo, "status", "IsElevated"];
  const piChild = [
    gsudo,
    "-i",
    "Medium",
    "-d",
    process.execPath,
    "-e",
    "(await import(process.argv[1])).installPiAsUser()",
    join(import.meta.dir, "windows.ts"),
  ];
  const nodeDir = scoopAppCurrent("nodejs-lts");
  const nodeExe = join(nodeDir, "node.exe");
  const npm = [nodeExe, join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js")];
  for (const file of [...npm, scoopCmd]) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "tool");
  }
  function seedShim(name: string, app: string) {
    const file = scoopShim(`${name}.exe`);
    const target = win32.join(scoopAppCurrent(app), "bin", `${name}.exe`);
    writeFileSync(file, "tool");
    writeFileSync(scoopShim(`${name}.shim`), `path = "${target}"\r\n`);
    return file;
  }
  seedShim("uv", "uv");
  seedShim("uvx", "uv");
  seedShim("gh", "gh");
  const piInstall = [
    ...npm,
    "install",
    "-g",
    "--ignore-scripts",
    "@earendil-works/pi-coding-agent",
  ];
  const piPrefixQuery = [...npm, "prefix", "--global"];
  const piCommands = [piChild, elevationCheck, piInstall, piPrefixQuery, piBuild];
  const runningAppsQuery = [
    "powershell",
    "-NoProfile",
    "-Command",
    `Get-Process | Where-Object { $_.Path -like '${scoopAppsWin32Dir.replaceAll("'", "''")}\\*' } | Select-Object -ExpandProperty Path`,
  ];

  function directScoop(...args: string[]): string[] {
    return ["cmd", "/c", scoopCmd, ...args];
  }

  function userScoop(...args: string[]): string[] {
    return [gsudo, "-i", "Medium", "-d", "cmd", "/c", scoopCmd, ...args];
  }

  function scoopArgsOf(args: readonly string[]): readonly string[] | undefined {
    if (args[0] === "cmd" && args[1] === "/c" && args[2] === scoopCmd) {
      return args.slice(3);
    }
    if (
      args[0] === gsudo &&
      args[1] === "-i" &&
      args[2] === "Medium" &&
      args[3] === "-d" &&
      args[4] === "cmd" &&
      args[5] === "/c" &&
      args[6] === scoopCmd
    ) {
      return args.slice(7);
    }
    return undefined;
  }

  function packageExe(folder: string, file: string) {
    const executable = join(packages, folder, file);
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, "installed app");
    return executable;
  }

  const commands: string[][] = [];
  const uv = [scoopShim("uv.exe"), "tool"];
  const npmList = [...npm, "ls", "-g", "--prefix", npmPrefix, "--depth=0", "--json"];
  const bunList = [process.execPath, "pm", "ls", "-g"];
  const bunRoot = join(userProfile, "bun global");
  const bunBin = join(userProfile, "bun bin");
  const uvRoot = join(userProfile, "uv tools");
  const uvBin = join(userProfile, "uv bin");
  const outputs = new Map([
    [bunList.join(" "), `${bunRoot} node_modules (0 installed)`],
    [npmList.join(" "), "{}"],
    [[...uv, "list"].join(" "), "No tools installed"],
    [[...uv, "dir"].join(" "), uvRoot],
    [[...uv, "dir", "--bin"].join(" "), uvBin],
  ]);
  const syncCalls: { args: string[]; elevated: boolean; cwd?: string }[] = [];
  function result(stdout = "", exitCode = 0, stderr = "") {
    return { stdout: Buffer.from(stdout), stderr: Buffer.from(stderr), exitCode } as ReturnType<
      typeof Bun.spawnSync
    >;
  }

  async function execute(
    profile: InstallProfile,
    elevated: boolean,
    failingCommands: readonly FailingCommand[],
    relaunchExitCode = 7,
    expectedError?: RegExp,
  ) {
    const previousPath = process.env.Path;
    const previousAppData = process.env.LOCALAPPDATA;
    const previousUserProfile = process.env.USERPROFILE;
    const previousCargoHome = process.env.CARGO_HOME;
    const previousCargoRoot = process.env.CARGO_INSTALL_ROOT;
    const commandPaths: (string | undefined)[] = [];
    const npmPaths: (string | undefined)[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const relaunches: string[][] = [];
    const relaunchPaths: (string | undefined)[] = [];
    const workingDirectoryOverrides: { args: string[]; cwd: string }[] = [];
    const browserEnvOverrides: {
      args: string[];
      env: NodeJS.ProcessEnv;
      path: string | undefined;
    }[] = [];
    const stopped = new Error("parent process exited");
    let exitedCode: number | undefined;
    let currentProcessElevated = elevated;
    let syncing = false;
    const whichSpy = spyOn(Bun, "which").mockImplementation((exe) => {
      if (exe === "cargo.exe" && outputs.has("cargo install --list")) return exe;
      if (exe === "go.exe" && outputs.has("go env -json GOPATH GOBIN")) return exe;
      return null;
    });

    const homedirSpy = spyOn(os, "homedir").mockReturnValue(userProfile);
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(
      (args, options?: { cwd?: string; env?: NodeJS.ProcessEnv; stdin?: Buffer }) => {
        assert.ok(Array.isArray(args), "expected an argument vector");
        const queriesPackages =
          args[0] === "powershell" && args[3]?.includes("Get-CimInstance Win32_Process");
        if (queriesPackages) syncing = true;
        if (syncing) syncCalls.push({ args, elevated: currentProcessElevated, cwd: options?.cwd });
        if (queriesPackages) {
          return result(
            JSON.stringify([
              ...fixture.runningProcessPaths.map((ExecutablePath) => ({
                ExecutablePath,
                CommandLine: null,
              })),
              { ExecutablePath: process.execPath, CommandLine: fixture.runningCommandLine },
            ]),
            failingCommands.includes("running-packages") ? 1 : 0,
            "cannot list processes",
          );
        }
        const userChild = args[0] === gsudo && args[4] === process.execPath;
        const checksGo = userChild && args[6]?.includes("checkGoTargetAsUser");
        const syncsTools = userChild && args[6]?.includes("syncPackagesAsUser");
        if (checksGo || syncsTools) {
          assert.deepEqual(args.slice(0, 6), [gsudo, "-i", "Medium", "-d", process.execPath, "-e"]);
          if (checksGo) {
            commands.push(args);
            commandPaths.push(options?.env?.Path);
            if (options?.cwd) workingDirectoryOverrides.push({ args, cwd: options.cwd });
          }
          currentProcessElevated = fixture.syncElevated;
          try {
            if (checksGo) return result(checkGoTargetAsUser(args[8]!, args.slice(9)));
            syncPackagesAsUser(JSON.parse(options!.stdin!.toString()));
          } finally {
            currentProcessElevated = elevated;
          }
          return result();
        }
        if (syncing || (!currentProcessElevated && args[0] === "go")) {
          const scoopArgs = scoopArgsOf(args);
          if (scoopArgs?.[0] === "uninstall") {
            const app = scoopArgs[1]!;
            if (failingCommands.includes(`scoop-uninstall:${app}`)) return result("", 1);
            if (!fixture.stillInstalled.has(app)) rmSync(scoopAppCurrent(app), { recursive: true });
          }
          if (args[1] === "status") return result("", currentProcessElevated ? 0 : 1);
          const query = args.join(" ");
          if (fixture.failedQueries.has(query)) return result("", 1, "query failed");
          if (args[0] === nodeExe && args[2] === "prefix") return result(fixture.npmPrefixOutput);
          if (args[0] === process.execPath && args[1] === "pm")
            return result(args[2] === "bin" ? bunBin : outputs.get(bunList.join(" ")));
          if (args[0] === "go" && args[1] === "version" && !outputs.has(query))
            return result("", 1, "file: not a Go executable");
          return result(outputs.get(query));
        }
        const commandPath = options?.env?.Path ?? options?.env?.PATH;
        commandPaths.push(commandPath);
        const [command] = args;
        const checkverLines: string[] = [];
        const compilesLauncher = command === process.execPath && args[1] === "build";
        if (compilesLauncher) {
          const binary = args.at(-1);
          assert.ok(binary);
          writeFileSync(binary, PI_LAUNCHER_NAME);
          commands.push([...args.slice(0, -1), "<staged pi.exe>"]);
        } else if (args.includes(checkverScript)) {
          const stage = args[args.indexOf("-Dir") + 1];
          assert.ok(stage && dirname(stage) === bucketDir);
          commands.push(args.map((arg) => (arg === stage ? "<stage>" : arg)));
          for (const file of readdirSync(stage)) {
            const path = join(stage, file);
            const manifest = JSON.parse(readFileSync(path, "utf8"));
            assert.equal(manifest.checkver, "github");
            const app = file.slice(0, -5);
            if (!existsSync(scoopTarget(app))) assert.equal(manifest.version, "0");
            const arch = manifest.architecture["64bit"];
            assert.deepEqual(arch, { url: "pending", hash: "pending" });
            if (failingCommands.includes(`unresolved:${app}`)) {
              checkverLines.push(`${app}: couldn't find new version`);
              continue;
            }
            if (manifest.version === fixture.latestVersion) {
              checkverLines.push(`${app}: ${manifest.version}`);
              continue;
            }
            checkverLines.push(
              `${app}: ${fixture.latestVersion} (scoop version is ${manifest.version}) autoupdate available`,
            );
            manifest.version = fixture.latestVersion;
            arch.url = manifest.autoupdate.architecture["64bit"].url.replace(
              "$version",
              manifest.version,
            );
            arch.hash = "a".repeat(64);
            writeFileSync(path, JSON.stringify(manifest));
          }
        } else {
          if (command === "tar.exe" && args[3] === "-C" && args[4] && args[5]) {
            writeFileSync(join(args[4], args[5]), "extracted binary");
          }
          if (command === scoopShim("gh.exe") && args[2] === "download") {
            const directory = args.at(-1);
            assert.ok(directory && args.at(-2) === "--dir");
            writeFileSync(join(directory, "rustdesk-1.0.0-x86_64.msi"), "");
          }
          commands.push(args);
        }
        if (options?.cwd !== undefined) workingDirectoryOverrides.push({ args, cwd: options.cwd });
        if (command === nodeExe) npmPaths.push(commandPath);
        if (options?.env) {
          const env = Object.fromEntries(
            Object.entries(options.env).filter(([name]) =>
              ["PLAYWRIGHT_BROWSERS_PATH", "PLAYWRIGHT_SKIP_BROWSER_GC"].includes(
                name.toUpperCase(),
              ),
            ),
          );
          if (Object.entries(env).some(([name, value]) => value !== process.env[name])) {
            browserEnvOverrides.push({ args, env, path: commandPath });
          }
        }

        const runsPiChild = command === gsudo && args[4] === process.execPath;
        if (runsPiChild) {
          assert.deepEqual(args, piChild);
          if (failingCommands.includes("pi-child"))
            return { exitCode: 1 } as ReturnType<typeof Bun.spawnSync>;
          currentProcessElevated = failingCommands.includes("pi-elevated");
          try {
            installPiAsUser();
          } finally {
            currentProcessElevated = elevated;
          }
        }

        const isElevationProbe =
          command === gsudo && args[1] === "status" && args[2] === "IsElevated";
        const refreshesPath = command === "powershell" && args[3]?.startsWith("[Environment]");
        const queriesRunningApps = command === "powershell" && args[3]?.startsWith("Get-Process ");
        const queriesPrefix = command === nodeExe && args[2] === "prefix";
        const queriesRustDesk = command === "powershell" && args[3]?.includes("'RustDesk'");
        const stdout = refreshesPath
          ? resolvedRefreshedPath
          : queriesRunningApps
            ? fixture.runningProcessPaths.join("\r\n")
            : queriesPrefix
              ? fixture.npmPrefixOutput
              : queriesRustDesk
                ? fixture.rustDeskVersion
                : "1.0.0";

        const scoopArgs = scoopArgsOf(args);
        const isFailingScoopInstall =
          scoopArgs?.[0] === "install" &&
          failingCommands.includes(`scoop-install:${scoopArgs[1]}` as FailingCommand);
        const isFailingScoopBatchUpdate =
          scoopArgs?.[0] === "update" &&
          scoopArgs.length > 2 &&
          failingCommands.includes("scoop-batch-update");
        const isFailingScoopSingleUpdate =
          scoopArgs?.[0] === "update" &&
          scoopArgs.length === 2 &&
          failingCommands.includes(`scoop-update:${scoopArgs[1]}` as FailingCommand);
        const isFailingScoopBucket =
          scoopArgs?.[0] === "bucket" &&
          scoopArgs[1] === "add" &&
          failingCommands.includes(`scoop-bucket:${scoopArgs[2]}` as FailingCommand);

        const runsPowerShell = command === gsudo && args[4] === "pwsh";
        if (runsPowerShell && failingCommands.includes("pwsh-spawn"))
          throw new Error("spawn failed");
        const fails =
          (isElevationProbe && !currentProcessElevated) ||
          (failingCommands.includes("pi-build") && compilesLauncher) ||
          (failingCommands.includes("winget") && command === "winget" && args[1] === "install") ||
          (failingCommands.includes("bun") &&
            command?.endsWith("bun.exe") &&
            args[1] === "upgrade") ||
          (failingCommands.includes("pi") && args.at(-1) === piInstall.at(-1)) ||
          (failingCommands.includes("pinned-bun") && args.at(-1) === pinnedBunInstall.at(-1)) ||
          (failingCommands.includes("uv") && args.includes(scoopShim("uv.exe"))) ||
          (failingCommands.includes("chromium") && args.includes(scoopShim("uvx.exe"))) ||
          (failingCommands.includes("pwsh") && runsPowerShell) ||
          (failingCommands.includes("running-apps") && queriesRunningApps) ||
          (failingCommands.includes("checkver") && args.includes(checkverScript)) ||
          isFailingScoopInstall ||
          isFailingScoopBatchUpdate ||
          isFailingScoopSingleUpdate ||
          isFailingScoopBucket;
        const wingetExitCode =
          command === "winget" && args[1] === "install" ? fixture.wingetExitCode : 0;
        return {
          stdout: Buffer.from(args.includes(checkverScript) ? checkverLines.join("\r\n") : stdout),
          stderr: Buffer.alloc(0),
          exitCode: fails ? 1 : wingetExitCode,
        } as ReturnType<typeof Bun.spawnSync>;
      },
    );
    const relaunch = spyOn(Bun, "spawn").mockImplementation(
      (args, options?: { env?: NodeJS.ProcessEnv }) => {
        if (elevated) assert.fail("unexpected relaunch");
        assert.ok(Array.isArray(args), "expected an argument vector");
        relaunches.push(args);
        relaunchPaths.push(options?.env?.Path ?? options?.env?.PATH);
        return { exited: Promise.resolve(relaunchExitCode) } as ReturnType<typeof Bun.spawn>;
      },
    );
    const exitSpy = elevated
      ? undefined
      : spyOn(process, "exit").mockImplementation((code) => {
          exitedCode = typeof code === "number" ? code : undefined;
          throw stopped;
        });
    const stdoutSpy = spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
    const stderr = spyOn(console, "error").mockImplementation((error) =>
      errors.push(String(error)),
    );
    process.env.LOCALAPPDATA = appData;
    process.env.USERPROFILE = userProfile;
    process.env.CARGO_HOME = join(userProfile, ".cargo");
    delete process.env.CARGO_INSTALL_ROOT;
    try {
      const readConfig = configText === undefined ? undefined : async () => configText;
      if (elevated) {
        await installWindows(profile, desktop, readConfig, bucketDir);
      } else {
        await assert.rejects(
          installWindows(profile, desktop, readConfig, bucketDir),
          expectedError ?? stopped,
        );
      }
      return {
        commands,
        commandPaths,
        npmPaths,
        logs,
        errors,
        relaunches,
        relaunchPaths,
        exitedCode,
        workingDirectoryOverrides,
        browserEnvOverrides,
      };
    } finally {
      stderr.mockRestore();
      stdoutSpy.mockRestore();
      exitSpy?.mockRestore();
      relaunch.mockRestore();
      spawn.mockRestore();
      homedirSpy.mockRestore();
      whichSpy.mockRestore();
      if (previousAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousAppData;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousPath === undefined) delete process.env.Path;
      else process.env.Path = previousPath;
      if (previousCargoHome === undefined) delete process.env.CARGO_HOME;
      else process.env.CARGO_HOME = previousCargoHome;
      if (previousCargoRoot === undefined) delete process.env.CARGO_INSTALL_ROOT;
      else process.env.CARGO_INSTALL_ROOT = previousCargoRoot;
    }
  }

  function run(profile: InstallProfile, ...failingCommands: FailingCommand[]) {
    return execute(profile, true, failingCommands);
  }

  function runUnelevated(
    profile: InstallProfile,
    options: {
      failingCommands?: readonly FailingCommand[];
      exitCode?: number;
      expectedError?: RegExp;
    } = {},
  ) {
    return execute(
      profile,
      false,
      options.failingCommands ?? [],
      options.exitCode ?? 7,
      options.expectedError,
    );
  }

  const fixture = {
    appData,
    desktopShortcut,
    npmPrefix,
    npmPrefixOutput: npmPrefix,
    piChild,
    uv,
    npm,
    npmList,
    bunList,
    bunBin,
    uvRoot,
    uvBin,
    bunRoot,
    outputs,
    syncCalls,
    syncElevated: false,
    runningCommandLine: "",
    failedQueries: new Set<string>(),
    stillInstalled: new Set<string>(),
    piInstall,
    piPrefixQuery,
    piCommands,
    commands,
    links,
    gsudo,
    uvInstall,
    stealthwebInstall,
    chromiumInstall,
    userPowerShell,
    vitePlusInstall,
    scoopCmd,
    scoopAppsWin32Dir,
    bucketDir,
    checkver,
    latestVersion: "2.0.0",
    scoopTarget,
    elevationCheck,
    runningAppsQuery,
    scoopShim,
    scoopAppCurrent,
    seedScoopBucket,
    removeScoopBucket,
    seedScoopApp,
    seedShim,
    seedFailedScoopApp,
    directScoop,
    userScoop,
    packageExe,
    run,
    runUnelevated,
    userProfile,
    runningProcessPaths: [] as string[],
    rustDeskVersion: "1.0.0",
    wingetExitCode: 0,
    dispose: () => {
      rmSync(userProfile, { recursive: true, force: true });
    },
  };
  return fixture;
}

function seedNativeBun(binDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const bunExe = join(binDir, "bun.exe");
  writeFileSync(bunExe, "native bun");
  return bunExe;
}

test("dev runs WinGet, Scoop and the remaining entries in order", async () => {
  const fixture = windowsFixture();
  try {
    const { commands, npmPaths, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      wingetInstall("Docker.DockerDesktop Microsoft.PowerShell", "--no-upgrade"),
      wingetInstall(devWinget),
      refreshPath,
      fixture.runningAppsQuery,
      fixture.checkver,
      ...devScoopApps.map((app) => fixture.userScoop("install", fixture.scoopTarget(app))),
      fixture.userScoop("update", ...devScoopApps.filter((app) => !customManifestApps.has(app))),
      ...fixture.piCommands,
      fixture.stealthwebInstall,
      fixture.chromiumInstall,
      fixture.vitePlusInstall,
      prettierInstall,
      markdownTableInstall,
      fixture.userPowerShell(uvPythonInstallCommand),
    ]);
    assert.deepEqual(npmPaths, Array(2).fill("machine;user"));
    assert.equal(readFileSync(join(fixture.npmPrefix, "pi.exe"), "utf8"), PI_LAUNCHER_NAME);
    assert.deepEqual(errors, []);
    assert.equal(readFileSync(fixture.desktopShortcut, "utf8"), "desktop shortcut");
  } finally {
    fixture.dispose();
  }
});

test("sanitizes PATH, updates necessary bun and Scoop apps directly, and self-elevates via gsudo when unelevated", async () => {
  const fixture = windowsFixture();
  fixture.removeScoopBucket("extras");
  fixture.removeScoopBucket("sysinternals");
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  const localBin = win32.join(fixture.userProfile, ".local", "bin");
  const scoopShims = win32.join(fixture.userProfile, "scoop", "shims");
  const scoopSibling = `${win32.join(fixture.userProfile, "scoop")}-other\\shims`;
  const previousExecPath = process.execPath;
  const previousPath = process.env.Path;
  process.execPath = bunExe;
  process.env.Path = ["system", localBin, scoopShims, scoopSibling].join(";");
  try {
    const { commands, commandPaths, relaunches, relaunchPaths, exitedCode, logs, errors } =
      await fixture.runUnelevated("dev", { exitCode: 9 });
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      [bunExe, "upgrade"],
      fixture.runningAppsQuery,
      fixture.directScoop("update", "gsudo", "just"),
    ]);
    assert.deepEqual(commandPaths, Array(4).fill(`system;${scoopSibling}`));
    assert.deepEqual(relaunches, [
      [fixture.gsudo, "-d", bunExe, join(import.meta.dir, "windows.ts")],
    ]);
    assert.deepEqual(relaunchPaths, [`system;${scoopSibling}`]);
    assert.equal(exitedCode, 9);
    assert.deepEqual(logs, []);
    assert.deepEqual(errors, []);
  } finally {
    process.execPath = previousExecPath;
    if (previousPath === undefined) delete process.env.Path;
    else process.env.Path = previousPath;
    fixture.dispose();
  }
});

test("skips updating a running necessary Scoop app before self-elevating", async () => {
  const fixture = windowsFixture();
  fixture.runningProcessPaths = [`${fixture.scoopAppsWin32Dir}\\gsudo\\2.6.0\\gsudo.exe`];
  try {
    const { commands, relaunches, logs, errors } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      fixture.runningAppsQuery,
      fixture.directScoop("update", "just"),
    ]);
    assert.deepEqual(relaunches, [
      [fixture.gsudo, "-d", process.execPath, join(import.meta.dir, "windows.ts")],
    ]);
    assert.deepEqual(logs, ["gsudo is running. Skipping its update."]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("skips scoop update before self-elevating when all necessary Scoop apps are running", async () => {
  const fixture = windowsFixture();
  fixture.runningProcessPaths = [
    `${fixture.scoopAppsWin32Dir}\\gsudo\\2.6.0\\gsudo.exe`,
    `${fixture.scoopAppsWin32Dir}\\just\\1.40.0\\just.exe`,
  ];
  try {
    const { commands, relaunches, logs, errors } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, fixture.runningAppsQuery]);
    assert.deepEqual(relaunches, [
      [fixture.gsudo, "-d", process.execPath, join(import.meta.dir, "windows.ts")],
    ]);
    assert.deepEqual(logs, [
      "gsudo is running. Skipping its update.",
      "just is running. Skipping its update.",
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("skips querying running apps and scoop update before self-elevating when necessary has no Scoop apps", async () => {
  const fixture = windowsFixture(`necessary: []
dev:
  - scoop: ripgrep
work: []
personal: []
`);
  try {
    const { commands, relaunches, errors } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [fixture.elevationCheck]);
    assert.deepEqual(relaunches, [
      [fixture.gsudo, "-d", process.execPath, join(import.meta.dir, "windows.ts")],
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

const onlyBun = `necessary:
  - custom: bun
dev: []
work: []
personal: []`;

test("upgrades the native Bun before self-elevating, removing its outdated binary and matching the running path case-insensitively", async () => {
  const fixture = windowsFixture(onlyBun);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  writeFileSync(`${bunExe}.outdated`, "previous bun");
  const previousExecPath = process.execPath;
  process.execPath = bunExe.toUpperCase();
  try {
    const { commands, errors } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, [bunExe, "upgrade"]]);
    assert.deepEqual(errors, []);
    assert.deepEqual(readdirSync(dirname(bunExe)), ["bun.exe"]);
  } finally {
    process.execPath = previousExecPath;
    fixture.dispose();
  }
});

test("skips the Bun upgrade when Bun runs from outside the native install", async () => {
  const fixture = windowsFixture(onlyBun);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  writeFileSync(`${bunExe}.outdated`, "previous bun");
  try {
    const { commands, errors } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [fixture.elevationCheck]);
    assert.deepEqual(errors, []);
    assert.deepEqual(readdirSync(dirname(bunExe)).sort(), ["bun.exe", "bun.exe.outdated"]);
  } finally {
    fixture.dispose();
  }
});

test("reports a failed Bun upgrade and continues to necessary Scoop updates and self-elevation", async () => {
  const fixture = windowsFixture(`necessary:
  - custom: bun
  - scoop: gsudo
dev: []
work: []
personal: []`);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  const previousExecPath = process.execPath;
  process.execPath = bunExe;
  try {
    const { commands, relaunches, errors } = await fixture.runUnelevated("dev", {
      failingCommands: ["bun"],
    });
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      [bunExe, "upgrade"],
      fixture.runningAppsQuery,
      fixture.directScoop("update", "gsudo"),
    ]);
    assert.deepEqual(relaunches, [
      [fixture.gsudo, "-d", bunExe, join(import.meta.dir, "windows.ts")],
    ]);
    assert.deepEqual(errors, [
      `bun install failed: command failed with exit code 1: ${bunExe} upgrade`,
    ]);
  } finally {
    process.execPath = previousExecPath;
    fixture.dispose();
  }
});

test("still upgrades the native Bun when its outdated binary cannot be removed", async () => {
  const fixture = windowsFixture(onlyBun);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  const outdatedDir = `${bunExe}.outdated`;
  mkdirSync(outdatedDir);
  writeFileSync(join(outdatedDir, "locked"), "held by the unelevated parent");
  const previousExecPath = process.execPath;
  process.execPath = bunExe;
  try {
    const { commands, errors } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, [bunExe, "upgrade"]]);
    assert.deepEqual(errors, []);
    assert.deepEqual(readdirSync(outdatedDir), ["locked"]);
  } finally {
    process.execPath = previousExecPath;
    fixture.dispose();
  }
});

test("locates the native Bun under BUN_INSTALL when set", async () => {
  const fixture = windowsFixture(onlyBun);
  const previousBunInstall = process.env.BUN_INSTALL;
  const bunInstall = mkdtempSync(join(tmpdir(), "windows-bun-install-"));
  process.env.BUN_INSTALL = bunInstall;
  const bunExe = seedNativeBun(join(bunInstall, "bin"));
  writeFileSync(`${bunExe}.outdated`, "previous bun");
  const previousExecPath = process.execPath;
  process.execPath = bunExe;
  try {
    const { commands } = await fixture.runUnelevated("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, [bunExe, "upgrade"]]);
    assert.deepEqual(readdirSync(dirname(bunExe)), ["bun.exe"]);
  } finally {
    process.execPath = previousExecPath;
    if (previousBunInstall === undefined) delete process.env.BUN_INSTALL;
    else process.env.BUN_INSTALL = previousBunInstall;
    rmSync(bunInstall, { recursive: true, force: true });
    fixture.dispose();
  }
});

test("throws ENOENT during elevation check when gsudo is missing", async () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-missing-gsudo-"));
  const homedirSpy = spyOn(os, "homedir").mockReturnValue(userHome);
  try {
    await assert.rejects(
      installWindows(
        "dev",
        join(userHome, "Desktop"),
        async () => "dev: []\nwork: []\npersonal: []\n",
      ),
      /ENOENT|Executable not found/,
    );
  } finally {
    homedirSpy.mockRestore();
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("adds missing Scoop buckets via gsudo before winget install when elevated", async () => {
  const fixture = windowsFixture(`dev:
  - winget: Example.App
  - scoop: microsoft-coreutils
work: []
personal: []
`);
  fixture.removeScoopBucket("extras");
  fixture.removeScoopBucket("sysinternals");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      fixture.userScoop("bucket", "add", "extras"),
      fixture.userScoop("bucket", "add", "sysinternals"),
      wingetInstall("Example.App"),
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "microsoft-coreutils"),
      fixture.userScoop("update", "microsoft-coreutils"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("skips existing Scoop buckets and adds only missing buckets when elevated", async () => {
  const fixture = windowsFixture(`dev:
  - bun: cli-tool
work: []
personal: []
`);
  fixture.removeScoopBucket("sysinternals");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      fixture.userScoop("bucket", "add", "sysinternals"),
      refreshPath,
      [...bunInstall, "cli-tool"],
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("does not query running apps or run bare scoop update when elevated and no Scoop apps are configured", async () => {
  const fixture = windowsFixture(`dev:
  - bun: cli-tool
work: []
personal: []
`);
  try {
    const { commands } = await fixture.run("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, refreshPath, [...bunInstall, "cli-tool"]]);
  } finally {
    fixture.dispose();
  }
});

test("treats a Scoop app with only a failed version directory as uninstalled and skips a complete install", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: microsoft-coreutils
  - scoop: autologon
work: []
personal: []
`);
  fixture.seedFailedScoopApp("microsoft-coreutils", "0.0.1");
  fixture.seedScoopApp("autologon");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "microsoft-coreutils"),
      fixture.userScoop("update", "microsoft-coreutils", "autologon"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("reinstalls a Scoop app whose current directory lacks install metadata", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: autohotkey
  - scoop: autologon
work: []
personal: []
`);
  mkdirSync(join(fixture.scoopAppCurrent("autohotkey"), "installer"), { recursive: true });
  fixture.seedScoopApp("autologon");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "autohotkey"),
      fixture.userScoop("update", "autohotkey", "autologon"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("reinstalls a Scoop app when either scoop-manifest.json or scoop-install.json is missing", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: manifest-only
  - scoop: install-only
work: []
personal: []
`);
  const manifestOnlyCurrent = fixture.scoopAppCurrent("manifest-only");
  mkdirSync(manifestOnlyCurrent, { recursive: true });
  writeFileSync(join(manifestOnlyCurrent, "scoop-manifest.json"), "{}");

  const installOnlyCurrent = fixture.scoopAppCurrent("install-only");
  mkdirSync(installOnlyCurrent, { recursive: true });
  writeFileSync(join(installOnlyCurrent, "scoop-install.json"), "{}");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "manifest-only"),
      fixture.userScoop("install", "install-only"),
      fixture.userScoop("update", "manifest-only", "install-only"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("warns when adding a Scoop bucket fails and continues installing when elevated", async () => {
  const fixture = windowsFixture(`dev:
  - bun: next-tool
work: []
personal: []
`);
  fixture.removeScoopBucket("extras");
  fixture.removeScoopBucket("sysinternals");
  try {
    const { commands, errors } = await fixture.run("dev", "scoop-bucket:extras");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      fixture.userScoop("bucket", "add", "extras"),
      fixture.userScoop("bucket", "add", "sysinternals"),
      refreshPath,
      [...bunInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${fixture.userScoop("bucket", "add", "extras").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("installs custom Scoop apps from the resolved manifest without a redundant update", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: ripgrep
  - scoop: runx
  - scoop: flock
  - scoop: autohotkey
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.checkver,
      fixture.userScoop("install", "ripgrep"),
      fixture.userScoop("install", fixture.scoopTarget("runx")),
      fixture.userScoop("install", fixture.scoopTarget("flock")),
      fixture.userScoop("install", "autohotkey"),
      fixture.userScoop("update", "ripgrep", "autohotkey"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("keeps current manifests untouched and only installs missing or updates outdated apps", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: runx
  - scoop: flock
work: []
personal: []
`);
  try {
    fixture.seedScoopApp("runx");
    const first = await fixture.run("dev", "scoop-update:runx");
    assert.match(first.errors.join("\n"), /update runx/);
    const manifest = fixture.scoopTarget("flock");
    fs.utimesSync(manifest, 1000, 1000);
    fixture.commands.length = 0;

    const checks = [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.checkver,
    ];
    const missing = await fixture.run("dev");
    assert.deepEqual(missing.commands, [
      ...checks,
      fixture.userScoop("install", manifest),
      fixture.userScoop("update", "runx"),
    ]);
    assert.deepEqual(missing.logs, []);
    assert.deepEqual(missing.errors, []);

    fixture.seedScoopApp("flock", fixture.latestVersion);
    fixture.commands.length = 0;
    const { commands, logs, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [...checks, fixture.userScoop("update", "runx")]);
    assert.equal(fs.statSync(manifest).mtimeMs, 1000000);
    assert.deepEqual(logs, []);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test.each(["cached", "installed"] as const)(
  "isolates an unreadable %s manifest from other apps",
  async (source) => {
    const fixture = windowsFixture(`dev:
  - scoop: runx
  - scoop: flock
work: []
personal: []
`);
    try {
      if (source === "cached") {
        mkdirSync(fixture.scoopTarget("runx"), { recursive: true });
      } else {
        const installed = join(fixture.seedScoopApp("runx"), "scoop-manifest.json");
        rmSync(installed);
        mkdirSync(installed);
      }
      const { commands, errors } = await fixture.run("dev");
      assert.deepEqual(commands, [
        fixture.elevationCheck,
        refreshPath,
        fixture.runningAppsQuery,
        fixture.checkver,
        fixture.userScoop("install", fixture.scoopTarget("flock")),
      ]);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /^Skipping runx: /);
    } finally {
      fixture.dispose();
    }
  },
);

test("resolves a newer release against the last saved version", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: runx
work: []
personal: []
`);
  try {
    await fixture.run("dev");
    fixture.seedScoopApp("runx", fixture.latestVersion);
    fixture.latestVersion = "3.0.0";
    fixture.commands.length = 0;
    const { commands, logs, errors } = await fixture.run("dev");
    assert.deepEqual(logs, ["runx: 3.0.0 (scoop version is 2.0.0) autoupdate available"]);
    assert.deepEqual(commands.at(-1), fixture.userScoop("update", "runx"));
    const manifest = JSON.parse(readFileSync(fixture.scoopTarget("runx"), "utf8"));
    assert.equal(manifest.version, "3.0.0");
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("rebuilds a cached manifest with fields outside the template before installing", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: runx
work: []
personal: []
`);
  try {
    await fixture.run("dev");
    const path = fixture.scoopTarget("runx");
    const original = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...original, pre_install: "unexpected" }));
    const { logs, errors } = await fixture.run("dev");
    assert.deepEqual(logs, ["runx: 2.0.0 (scoop version is 0) autoupdate available"]);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), original);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("does not use a valid cache when checkver cannot confirm the version", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: runx
work: []
personal: []
`);
  try {
    await fixture.run("dev");
    fixture.commands.length = 0;
    const { commands, logs, errors } = await fixture.run("dev", "unresolved:runx");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.checkver,
    ]);
    assert.deepEqual(logs, ["runx: couldn't find new version"]);
    assert.deepEqual(errors, ["Skipping runx: checkver did not resolve the manifest"]);
  } finally {
    fixture.dispose();
  }
});

test("refreshes installed local apps and skips unresolved manifests without using stale files", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: runx
  - scoop: flock
  - scoop: ripgrep
work: []
personal: []
`);
  try {
    fixture.seedScoopApp("runx");
    mkdirSync(fixture.bucketDir);
    for (const app of ["runx", "flock", "ripgrep"]) {
      writeFileSync(join(fixture.bucketDir, `${app}.json`), "stale");
    }
    const { commands, errors } = await fixture.run("dev", "unresolved:flock");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.checkver,
      fixture.userScoop("install", "ripgrep"),
      fixture.userScoop("update", "runx", "ripgrep"),
    ]);
    const manifest = JSON.parse(readFileSync(fixture.scoopTarget("runx"), "utf8"));
    assert.equal(manifest.version, "2.0.0");
    assert.deepEqual(manifest.architecture["64bit"], {
      url: "https://github.com/CatBraaain/runx/releases/download/v2.0.0/runx.exe",
      hash: "a".repeat(64),
    });
    assert.equal(readFileSync(fixture.scoopTarget("flock"), "utf8"), "stale");
    assert.deepEqual(readdirSync(fixture.bucketDir).sort(), [
      "flock.json",
      "ripgrep.json",
      "runx.json",
    ]);
    assert.deepEqual(errors, ["Skipping flock: checkver did not resolve the manifest"]);
  } finally {
    fixture.dispose();
  }
});

test("does not publish or use manifests when checkver exits with an error", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: flock
  - scoop: gh
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev", "checkver");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.checkver,
      fixture.userScoop("install", "gh"),
      fixture.userScoop("update", "gh"),
    ]);
    assert.deepEqual(readdirSync(fixture.bucketDir), []);
    assert.match(errors.join("\n"), /command failed with exit code 1: .*checkver\.ps1/);
  } finally {
    fixture.dispose();
  }
});

test("skips Scoop install for apps whose current install metadata exists", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: gh
  - scoop: uv
work: []
personal: []
`);
  fixture.seedScoopApp("gh");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "uv"),
      fixture.userScoop("update", "gh", "uv"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("warns and continues when a Scoop app install fails", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: uv
  - scoop: ripgrep
  - bun: next-tool
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev", "scoop-install:uv");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "uv"),
      fixture.userScoop("install", "ripgrep"),
      fixture.userScoop("update", "uv", "ripgrep"),
      [...bunInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${fixture.userScoop("install", "uv").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("falls back to per-app Scoop update when a batch update fails and warns for failing apps", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: gh
  - scoop: uv
  - scoop: ripgrep
  - bun: next-tool
work: []
personal: []
`);
  fixture.seedScoopApp("gh");
  fixture.seedScoopApp("uv");
  fixture.seedScoopApp("ripgrep");
  try {
    const { commands, errors } = await fixture.run("dev", "scoop-batch-update", "scoop-update:uv");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("update", "gh", "uv", "ripgrep"),
      fixture.userScoop("update", "gh"),
      fixture.userScoop("update", "uv"),
      fixture.userScoop("update", "ripgrep"),
      [...bunInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${fixture.userScoop("update", "uv").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("warns once without retrying when a single Scoop app fails to update", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: ripgrep
  - bun: next-tool
work: []
personal: []
`);
  fixture.seedScoopApp("ripgrep");
  try {
    const { commands, errors } = await fixture.run("dev", "scoop-update:ripgrep");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("update", "ripgrep"),
      [...bunInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${fixture.userScoop("update", "ripgrep").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("skips updating a running Scoop app in both batch update and per-app retry without excluding sibling names", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: autohotkey
  - scoop: autohotkey2
  - scoop: gh
  - scoop: uv
work: []
personal: []
`);
  fixture.seedScoopApp("autohotkey");
  fixture.seedScoopApp("autohotkey2");
  fixture.seedScoopApp("gh");
  fixture.runningProcessPaths = [
    `${fixture.scoopAppsWin32Dir}\\AutoHotkey\\2.0.34\\v2\\AutoHotkey64.exe`,
    `${fixture.scoopAppsWin32Dir}-other\\autohotkey2\\1.0.0\\AutoHotkey.exe`,
  ];
  try {
    const { commands, logs, errors } = await fixture.run(
      "dev",
      "scoop-batch-update",
      "scoop-update:gh",
    );
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "uv"),
      fixture.userScoop("update", "autohotkey2", "gh", "uv"),
      fixture.userScoop("update", "autohotkey2"),
      fixture.userScoop("update", "gh"),
      fixture.userScoop("update", "uv"),
    ]);
    assert.deepEqual(logs, ["autohotkey is running. Skipping its update."]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${fixture.userScoop("update", "gh").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("still installs an uninstalled Scoop app when its process path is running and skips scoop update if all apps are running", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: autohotkey
work: []
personal: []
`);
  fixture.runningProcessPaths = [
    `${fixture.scoopAppsWin32Dir}\\autohotkey\\2.0.34\\v2\\AutoHotkey64.exe`,
    `${fixture.scoopAppsWin32Dir}\\autohotkey\\2.0.34\\v2\\AutoHotkey64.exe`,
  ];
  try {
    const { commands, logs, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "autohotkey"),
    ]);
    assert.deepEqual(logs, ["autohotkey is running. Skipping its update."]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("updates all Scoop apps without logging skips when no Scoop processes are running", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: autohotkey
  - scoop: autohotkey2
work: []
personal: []
`);
  fixture.seedScoopApp("autohotkey");
  fixture.seedScoopApp("autohotkey2");
  try {
    const { commands, logs, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("update", "autohotkey", "autohotkey2"),
    ]);
    assert.deepEqual(logs, []);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("throws when querying running Scoop processes fails", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: autohotkey
work: []
personal: []
`);
  try {
    await assert.rejects(fixture.run("dev", "running-apps"), /Get-Process/);
  } finally {
    fixture.dispose();
  }
});

test("installs and replaces only the managed pi.exe, leaving both npm shims intact", async () => {
  const fixture = windowsFixture(`dev:
  - custom: pi
work: []
personal: []`);
  try {
    const binary = join(fixture.npmPrefix, "pi.exe");
    const cmd = join(fixture.npmPrefix, "pi.cmd");
    const ps1 = join(fixture.npmPrefix, "pi.ps1");
    writeFileSync(cmd, "npm cmd shim");
    writeFileSync(ps1, "npm PowerShell shim");
    await fixture.run("dev");
    assert.equal(readFileSync(binary, "utf8"), PI_LAUNCHER_NAME);

    writeFileSync(binary, "unrelated executable");
    await assert.rejects(fixture.run("dev"), /Keeping existing .*pi\.exe/);
    assert.equal(readFileSync(binary, "utf8"), "unrelated executable");

    writeFileSync(binary, `old ${PI_LAUNCHER_NAME}`);
    await assert.rejects(
      fixture.run("dev", "pi-build"),
      /command failed with exit code 1: .*build/,
    );
    assert.equal(readFileSync(binary, "utf8"), `old ${PI_LAUNCHER_NAME}`);

    await fixture.run("dev");
    assert.equal(readFileSync(binary, "utf8"), PI_LAUNCHER_NAME);
    assert.equal(readFileSync(cmd, "utf8"), "npm cmd shim");
    assert.equal(readFileSync(ps1, "utf8"), "npm PowerShell shim");
    assert.deepEqual(readdirSync(fixture.npmPrefix).sort(), ["pi.cmd", "pi.exe", "pi.ps1"]);
  } finally {
    fixture.dispose();
  }
});

test.each(["before", "after"] as const)(
  "preserves a conflicting pi.exe placed %s moving the previous launcher",
  async (when) => {
    const fixture = windowsFixture(`dev:
  - custom: pi
work: []
personal: []`);
    const binary = join(fixture.npmPrefix, "pi.exe");
    const previous = `old ${PI_LAUNCHER_NAME}`;
    const conflicting = "unrelated executable";
    writeFileSync(binary, previous);
    const rename = fs.renameSync;
    let backup: fs.PathLike | undefined;
    const move = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (from === binary && when === "before") writeFileSync(binary, conflicting);
      rename(from, to);
      if (from === binary && when === "after") {
        backup = to;
        writeFileSync(binary, conflicting);
      }
    });
    try {
      await assert.rejects(fixture.run("dev"), when === "before" ? /Keeping existing/ : /backup:/);
      assert.equal(readFileSync(binary, "utf8"), conflicting);
      if (when === "after") {
        assert.ok(backup);
        assert.equal(readFileSync(backup, "utf8"), previous);
      }
    } finally {
      move.mockRestore();
      fixture.dispose();
    }
  },
);

test("passes uv package names and extras as single arguments in config order", async () => {
  const fixture = windowsFixture(`dev:
  - uv: harlequin
  - bun: cli-tool
  - uv: "mineru[all]"
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.uvInstall("harlequin"),
      [...bunInstall, "cli-tool"],
      fixture.uvInstall("mineru[all]"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("reports a failed uv install by package name and still installs Chromium", async () => {
  const fixture = windowsFixture(`dev:
  - uv: "stealthweb @ git+https://github.com/CatBraaain/stealthweb"
  - custom: playwright-chromium
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev", "uv");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.stealthwebInstall,
      fixture.chromiumInstall,
    ]);
    assert.deepEqual(errors, [
      `stealthweb install failed: command failed with exit code 1: ${fixture.stealthwebInstall.join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("uses the standard cache and disables browser GC only for the Chromium install process", async () => {
  const fixture = windowsFixture(`dev:
  - custom: playwright-chromium
  - bun: next-tool
work: []
personal: []
`);
  const previousBrowserPath = process.env.PLAYWRIGHT_BROWSERS_PATH;
  const previousSkipBrowserGc = process.env.playwright_skip_browser_gc;
  process.env.PLAYWRIGHT_BROWSERS_PATH = String.raw`D:\custom-cache`;
  process.env.playwright_skip_browser_gc = "0";
  try {
    const { browserEnvOverrides } = await fixture.run("dev");
    assert.deepEqual(browserEnvOverrides, [
      {
        args: fixture.chromiumInstall,
        path: "machine;user",
        env: {
          PLAYWRIGHT_BROWSERS_PATH: join(fixture.appData, "ms-playwright"),
          PLAYWRIGHT_SKIP_BROWSER_GC: "1",
        },
      },
    ]);
    assert.equal(process.env.PLAYWRIGHT_BROWSERS_PATH, String.raw`D:\custom-cache`);
    assert.equal(process.env.playwright_skip_browser_gc, "0");
  } finally {
    if (previousBrowserPath === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previousBrowserPath;
    if (previousSkipBrowserGc === undefined) delete process.env.playwright_skip_browser_gc;
    else process.env.playwright_skip_browser_gc = previousSkipBrowserGc;
    fixture.dispose();
  }
});

test("reports a failed Chromium install and continues to later packages", async () => {
  const fixture = windowsFixture(`dev:
  - custom: playwright-chromium
  - bun: next-tool
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev", "chromium");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.chromiumInstall,
      [...bunInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `playwright-chromium install failed: command failed with exit code 1: ${fixture.chromiumInstall.join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

for (const { installed, shouldInstall } of [
  { installed: "1.0.0.29945558", shouldInstall: false },
  { installed: "0.9.9.29945558", shouldInstall: true },
  { installed: "1.0.0.1.2", shouldInstall: true },
  { installed: "1.0.0.beta", shouldInstall: true },
  { installed: "", shouldInstall: true },
]) {
  const action = shouldInstall ? "installs" : "skips";
  test(`${action} RustDesk 1.0.0 with DisplayVersion '${installed}'`, async () => {
    const fixture = windowsFixture("dev: [{ custom: rustdesk }]\nwork: []\npersonal: []");
    try {
      fixture.rustDeskVersion = installed;
      const { commands, errors } = await fixture.run("dev");
      assert.deepEqual(errors, []);
      assert.ok(commands.some((args) => args[3]?.includes("'RustDesk'")));
      assert.equal(
        commands.some((args) => args[2] === "download"),
        shouldInstall,
      );
      assert.equal(
        commands.some(([command]) => command === "msiexec"),
        shouldInstall,
      );
    } finally {
      fixture.dispose();
    }
  });
}

test("executes each run verbatim in a separate user PowerShell in cumulative profile order", async () => {
  const fixture = windowsFixture(`dev:
  - run: '  $env:DEMO = "a b"; Write-Output $env:DEMO  '
  - uv: harlequin
work:
  - custom: playwright-chromium
  - run: Write-Output $env:DEMO
personal:
  - bun: cli-tool
  - run: Get-Date
`);
  try {
    fixture.packageExe("test", "test.exe");
    const { commands, errors } = await fixture.run("personal");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.userPowerShell('  $env:DEMO = "a b"; Write-Output $env:DEMO  '),
      fixture.uvInstall("harlequin"),
      fixture.chromiumInstall,
      fixture.userPowerShell("Write-Output $env:DEMO"),
      [...bunInstall, "cli-tool"],
      fixture.userPowerShell("Get-Date"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

for (const { failure, cause } of [
  { failure: "pwsh", cause: /exit code 1/ },
  { failure: "pwsh-spawn", cause: /spawn failed/ },
] as const) {
  test(`reports the Vite+ installer name and cause once on ${failure} failure and continues`, async () => {
    const fixture = windowsFixture(`dev:
  - custom: vite-plus
  - bun: next-tool
work: []
personal: []
`);
    try {
      const { commands, errors } = await fixture.run("dev", failure);
      assert.deepEqual(commands, [
        fixture.elevationCheck,
        refreshPath,
        fixture.vitePlusInstall,
        [...bunInstall, "next-tool"],
      ]);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /^vite-plus install failed:/);
      assert.match(errors[0]!, cause);
    } finally {
      fixture.dispose();
    }
  });

  test(`reports the run command and cause once on ${failure} failure and continues`, async () => {
    const fixture = windowsFixture(`dev:
  - run: exit 1
  - bun: next-tool
work: []
personal: []
`);
    try {
      const { commands, errors } = await fixture.run("dev", failure);
      assert.deepEqual(commands, [
        fixture.elevationCheck,
        refreshPath,
        fixture.userPowerShell("exit 1"),
        [...bunInstall, "next-tool"],
      ]);
      assert.equal(errors.length, 1);
      assert.match(errors[0]!, /exit 1/);
      assert.match(errors[0]!, cause);
    } finally {
      fixture.dispose();
    }
  });
}

test.each([
  [String.raw`\\wsl.localhost\Ubuntu\home\user\dotfiles`, true],
  [String.raw`C:\Users\user\dotfiles`, false],
])(
  "sets a local working directory for bun, npm, uv, Playwright, Vite+ and run only on a UNC path: %s",
  async (cwd, expectOverride) => {
    const fixture = windowsFixture(`dev:
  - bun: "@example/cli@1.2.3"
  - custom: pi
  - uv: harlequin
  - custom: playwright-chromium
  - custom: vite-plus
  - run: Get-Date
work: []
personal: []
`);
    const getCwd = spyOn(process, "cwd").mockReturnValue(cwd);
    const previousSystemRoot = process.env.SystemRoot;
    process.env.SystemRoot = String.raw`C:\Windows`;
    try {
      const { workingDirectoryOverrides } = await fixture.run("dev");
      const expected = expectOverride
        ? [
            { args: pinnedBunInstall, cwd: String.raw`C:\Windows` },
            { args: fixture.piInstall, cwd: String.raw`C:\Windows` },
            { args: fixture.piPrefixQuery, cwd: String.raw`C:\Windows` },
            { args: fixture.uvInstall("harlequin"), cwd: String.raw`C:\Windows` },
            { args: fixture.chromiumInstall, cwd: String.raw`C:\Windows` },
            { args: fixture.vitePlusInstall, cwd: String.raw`C:\Windows` },
            { args: fixture.userPowerShell("Get-Date"), cwd: String.raw`C:\Windows` },
          ]
        : [];
      assert.deepEqual(workingDirectoryOverrides, expected);
    } finally {
      if (previousSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previousSystemRoot;
      getCwd.mockRestore();
      fixture.dispose();
    }
  },
);

test.each([
  [String.raw`\\wsl.localhost\Ubuntu\home\user\dotfiles`, true],
  [String.raw`C:\Users\user\dotfiles`, false],
])(
  "sets a local working directory for elevated Scoop bucket add, install, and update only on a UNC path: %s",
  async (cwd, expectOverride) => {
    const fixture = windowsFixture(`dev:
  - scoop: ripgrep
work: []
personal: []
`);
    fixture.removeScoopBucket("sysinternals");
    const getCwd = spyOn(process, "cwd").mockReturnValue(cwd);
    const previousSystemRoot = process.env.SystemRoot;
    process.env.SystemRoot = String.raw`C:\Windows`;
    try {
      const { workingDirectoryOverrides } = await fixture.run("dev");
      const expected = expectOverride
        ? [
            {
              args: fixture.userScoop("bucket", "add", "sysinternals"),
              cwd: String.raw`C:\Windows`,
            },
            { args: fixture.userScoop("install", "ripgrep"), cwd: String.raw`C:\Windows` },
            { args: fixture.userScoop("update", "ripgrep"), cwd: String.raw`C:\Windows` },
          ]
        : [];
      assert.deepEqual(workingDirectoryOverrides, expected);
    } finally {
      if (previousSystemRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = previousSystemRoot;
      getCwd.mockRestore();
      fixture.dispose();
    }
  },
);

test("stops before npm if the pi installer is still elevated", async () => {
  const fixture = windowsFixture();
  try {
    await assert.rejects(
      fixture.run("dev", "pi-elevated"),
      /Cannot install pi with administrator privileges/,
    );
    assert.deepEqual(fixture.commands.slice(-2), [fixture.piChild, fixture.elevationCheck]);
    assert.deepEqual(readdirSync(fixture.npmPrefix), []);
  } finally {
    fixture.dispose();
  }
});

test("stops the elevated install when the pi child exits with an error", async () => {
  const fixture = windowsFixture();
  try {
    await assert.rejects(
      fixture.run("dev", "pi-child"),
      /command failed with exit code 1: .*installPiAsUser/,
    );
    assert.deepEqual(fixture.commands.at(-1), fixture.piChild);
    assert.deepEqual(readdirSync(fixture.npmPrefix), []);
  } finally {
    fixture.dispose();
  }
});

test("rejects a multiline npm prefix before building the launcher", async () => {
  const fixture = windowsFixture();
  fixture.npmPrefixOutput = `${fixture.npmPrefix}\r\nextra`;
  try {
    await assert.rejects(fixture.run("dev"), /Invalid npm global prefix/);
    assert.deepEqual(fixture.commands.at(-1), fixture.piPrefixQuery);
    assert.deepEqual(readdirSync(fixture.npmPrefix), []);
  } finally {
    fixture.dispose();
  }
});

test("pi installation failure is still fatal", async () => {
  const fixture = windowsFixture();
  try {
    await assert.rejects(
      fixture.run("dev", "pi"),
      /command failed with exit code 1: .*pi-coding-agent/,
    );
    assert.deepEqual(fixture.commands.at(-1), fixture.piInstall);
  } finally {
    fixture.dispose();
  }
});

test("treats the Pi package as a normal bun entry when custom pi is not selected", async () => {
  const fixture = windowsFixture(`dev:
  - bun: "@earendil-works/pi-coding-agent"
  - bun: next-tool
work: []
personal: []`);
  try {
    const { commands, errors } = await fixture.run("dev", "pi");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      [...bunInstall, "@earendil-works/pi-coding-agent"],
      [...bunInstall, "next-tool"],
    ]);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /command failed with exit code 1: .*pi-coding-agent/);
    assert.deepEqual(readdirSync(fixture.npmPrefix), []);
  } finally {
    fixture.dispose();
  }
});

test("dev leaves WinGet links unchanged", async () => {
  const fixture = windowsFixture();
  try {
    const bunFolder = `Oven-sh.Bun_${wingetSourceId}`;
    const installedExe = fixture.packageExe(bunFolder, "bun.exe");
    fixture.packageExe(bunFolder, "bunx.exe");
    const existingTarget = join(dirname(installedExe), "old", "bun.exe");
    const existingLink = join(fixture.links, "bun.exe");
    symlinkSync(existingTarget, existingLink, "file");

    await fixture.run("dev");

    assert.deepEqual(readdirSync(fixture.links), ["bun.exe"]);
    assert.equal(readlinkSync(existingLink), existingTarget);
  } finally {
    fixture.dispose();
  }
});

test("excludes .local/bin and Scoop directories from PATH before and after refreshing installer PATH", async () => {
  const fixture = windowsFixture(
    "dev: [{winget: Example.App}, {scoop: ripgrep}, {bun: example-tool}]\nwork: []\npersonal: []\n",
    (userProfile) => {
      const localBin = win32.join(userProfile, ".local", "bin");
      const quotedLocalBin = `"${win32.dirname(localBin).toUpperCase()}\\.\\BIN\\"`;
      const scoopRoot = win32.join(userProfile, "scoop");
      const scoopShimsDir = win32.join(scoopRoot, "shims");
      const scoopNestedForward = `${scoopRoot.toUpperCase()}/apps/tool/current`;
      const scoopSibling = `${scoopRoot}-other\\shims`;
      return [
        "machine",
        quotedLocalBin,
        `${scoopRoot}\\`,
        `"${scoopShimsDir}\\"`,
        scoopNestedForward,
        scoopSibling,
        "user",
      ].join(";");
    },
  );
  const localBin = win32.join(fixture.userProfile, ".local", "bin");
  const scoopRoot = win32.join(fixture.userProfile, "scoop");
  const scoopShimsDir = win32.join(scoopRoot, "shims");
  const scoopSibling = `${scoopRoot}-other\\shims`;
  const previousPath = process.env.Path;
  try {
    process.env.Path = [
      "system",
      localBin,
      `${localBin}-other`,
      scoopRoot,
      scoopShimsDir,
      scoopSibling,
    ].join(";");
    const { commands, commandPaths } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      wingetInstall("Example.App"),
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "ripgrep"),
      fixture.userScoop("update", "ripgrep"),
      [...bunInstall, "example-tool"],
    ]);
    const expectedBeforeRefresh = `system;${localBin}-other;${scoopSibling}`;
    const expectedAfterRefresh = `machine;${scoopSibling};user`;
    assert.deepEqual(commandPaths, [
      expectedBeforeRefresh,
      expectedBeforeRefresh,
      expectedBeforeRefresh,
      expectedAfterRefresh,
      expectedAfterRefresh,
      expectedAfterRefresh,
      expectedAfterRefresh,
    ]);
  } finally {
    if (previousPath === undefined) delete process.env.Path;
    else process.env.Path = previousPath;
    fixture.dispose();
  }
});

test.each(["work", "personal"] as const)(
  "%s keeps the existing package options, installs Scoop apps, and performs cleanup",
  async (profile) => {
    const fixture = windowsFixture();
    try {
      const nonDevExecutable = fixture.packageExe(`ShareX.ShareX_${wingetSourceId}`, "ShareX.exe");
      const replacedLink = join(fixture.links, "ShareX.exe");
      writeFileSync(replacedLink, "previous file");
      const bunAliases = ["bun.exe", "bunx.exe"];
      const wingetBun = join(fixture.appData, "winget-managed-bun.exe");
      writeFileSync(wingetBun, "WinGet's portable executable");
      for (const alias of bunAliases) {
        fixture.packageExe(`Oven-sh.Bun_${wingetSourceId}`, alias);
        symlinkSync(wingetBun, join(fixture.links, alias), "file");
      }

      const { commands, errors } = await fixture.run(profile, "winget");
      const wingetCommands = [
        wingetInstall("Docker.DockerDesktop Microsoft.PowerShell", "--no-upgrade"),
        wingetInstall(devWinget),
        wingetInstall("Google.Chrome Mozilla.Firefox", "--no-upgrade"),
        wingetInstall(workWinget),
      ];
      if (profile === "personal") {
        wingetCommands.push(
          wingetInstall("Discord.Discord", "--no-upgrade"),
          wingetInstall(personalWinget),
        );
      }
      const scoopApps = [
        ...devScoopApps,
        ...workScoopApps,
        ...(profile === "personal" ? personalScoopApps : []),
      ];
      const installerCommands = [
        fixture.elevationCheck,
        ...wingetCommands,
        refreshPath,
        fixture.runningAppsQuery,
        fixture.checkver,
        ...scoopApps.map((app) => fixture.userScoop("install", fixture.scoopTarget(app))),
        fixture.userScoop("update", ...scoopApps.filter((app) => !customManifestApps.has(app))),
        ...fixture.piCommands,
        fixture.stealthwebInstall,
        fixture.chromiumInstall,
        fixture.vitePlusInstall,
        prettierInstall,
        markdownTableInstall,
        fixture.userPowerShell(uvPythonInstallCommand),
      ];
      assert.deepEqual(commands.slice(0, installerCommands.length), installerCommands);
      assert.deepEqual(
        errors,
        wingetCommands.map((args) => `command failed with exit code 1: ${args.join(" ")}`),
      );
      assert.deepEqual(commands[installerCommands.length], [
        fixture.scoopShim("gh.exe"),
        "release",
        "view",
        "--repo",
        "rustdesk/rustdesk",
        "--json",
        "tagName",
        "--jq",
        ".tagName",
      ]);
      assert.deepEqual(commands[installerCommands.length + 1], [
        "powershell",
        "-NoProfile",
        "-Command",
        String.raw`Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', ` +
          String.raw`'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*' ` +
          "-ErrorAction SilentlyContinue | Where-Object DisplayName -eq 'RustDesk' " +
          "| Select-Object -First 1 -ExpandProperty DisplayVersion",
      ]);
      assert.equal(commands.length, installerCommands.length + 2);
      assert.equal(existsSync(fixture.desktopShortcut), false);
      assert.equal(realpathSync(replacedLink), realpathSync(nonDevExecutable));
      for (const alias of bunAliases) {
        assert.equal(readlinkSync(join(fixture.links, alias)), wingetBun);
      }
    } finally {
      fixture.dispose();
    }
  },
);

test.each([
  ["already installed with --no-upgrade", 0x61],
  ["already at the latest version", 0x2b],
  ["already installed, reported as the HRESULT 0x8A150061", -1978335135],
] as const)("does not report a winget failure when a package is %s", async (_, exitCode) => {
  const fixture = windowsFixture("dev:\n  - winget: Example.App\nwork: []\npersonal: []\n");
  try {
    fixture.wingetExitCode = exitCode;
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, wingetInstall("Example.App"), refreshPath]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("installs pinned WinGet entries first, then batches consecutive identical args", async () => {
  const fixture = windowsFixture(`dev:
  - bun: cli-tool
  - winget: Test.First
  - winget: { id: Test.Pinned1, args: [--version, "1.2"] }
  - winget: { id: Test.Second, args: [] }
  - winget: { id: Test.Silent1, args: [--silent] }
  - winget: { id: Test.Silent2, args: [--silent] }
  - winget: { id: Test.Order1, args: [--no-upgrade, --silent] }
  - winget: { id: Test.Order2, args: [--silent, --no-upgrade] }
  - winget: { id: Test.Third }
  - winget: { id: Test.NoUpgrade, args: [--no-upgrade] }
  - winget: { id: Test.Pinned2, args: [--version, "2.3"] }
work: []
personal: []
`);
  try {
    const { commands } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      wingetInstall("Test.Pinned1", "--version", "1.2"),
      wingetInstall("Test.Pinned2", "--version", "2.3"),
      wingetInstall("Test.First Test.Second"),
      wingetInstall("Test.Silent1 Test.Silent2", "--silent"),
      wingetInstall("Test.Order1", "--no-upgrade", "--silent"),
      wingetInstall("Test.Order2", "--silent", "--no-upgrade"),
      wingetInstall("Test.Third"),
      wingetInstall("Test.NoUpgrade", "--no-upgrade"),
      refreshPath,
      [...bunInstall, "cli-tool"],
    ]);
  } finally {
    fixture.dispose();
  }
});

test("runs bun and custom in cumulative config order and continues after nonfatal failures", async () => {
  const fixture = windowsFixture(`work:
  - bun: cli-tool
  - winget: Test.WorkOnly
dev:
  - bun: "@example/cli@1.2.3"
  - winget: Test.DevOnly
personal:
  - bun: not-selected
`);
  try {
    fixture.packageExe("test", "test.exe");
    const { commands, errors } = await fixture.run("work", "pinned-bun");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      wingetInstall("Test.DevOnly Test.WorkOnly"),
      refreshPath,
      pinnedBunInstall,
      [...bunInstall, "cli-tool"],
    ]);
    assert.deepEqual(errors, [`command failed with exit code 1: ${pinnedBunInstall.join(" ")}`]);
    assert.equal(existsSync(fixture.desktopShortcut), false);
  } finally {
    fixture.dispose();
  }
});

test("accepts valid Scoop app names with alphanumeric, hyphen, underscore, and dot characters", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: App0
  - scoop: foo-bar_1.2
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "App0"),
      fixture.userScoop("install", "foo-bar_1.2"),
      fixture.userScoop("update", "App0", "foo-bar_1.2"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("uses the last value for a duplicate YAML key and installs no undeclared packages", async () => {
  const fixture = windowsFixture(`dev:
  - bun: first
    bun: last
work: [{ winget: Test.WorkOnly }]
personal: []
`);
  try {
    const { commands } = await fixture.run("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, refreshPath, [...bunInstall, "last"]]);
  } finally {
    fixture.dispose();
  }
});

test("requires Bun YAML support before starting external operations", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(Bun.YAML, "parse")!;
  Object.defineProperty(Bun.YAML, "parse", { value: undefined });
  try {
    await assert.rejects(
      installWindows("dev", undefined, async () => ""),
      /Bun 1\.2\.21/,
    );
  } finally {
    Object.defineProperty(Bun.YAML, "parse", descriptor);
  }
});

test("does not run necessary custom or Scoop updates after elevation", async () => {
  const fixture = windowsFixture(`necessary:
  - custom: bun
  - scoop: gsudo
  - scoop: just
dev:
  - scoop: ripgrep
work: []
personal: []
`);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  const previousExecPath = process.execPath;
  process.execPath = bunExe;
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "ripgrep"),
      fixture.userScoop("update", "ripgrep"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    process.execPath = previousExecPath;
    fixture.dispose();
  }
});

test.each([
  ["[]", /must be a map/],
  ["dev: []\nwork: []", /personal must be a list/],
  ["dev: []\nwork: {}\npersonal: []", /work must be a list/],
  ["dev: []\nwork: []\npersonal: []\nother: []", /Unknown .* profile: other/],
  ["necessary: {}\ndev: []\nwork: []\npersonal: []", /necessary must be a list/],
  ["dev: []\nwork: []\npersonal: [{ custom: unknown }]", /unknown custom installer/],
  [
    "dev: []\nwork: []\npersonal: [{ run: ' ' }]",
    /personal entry 1 run must be a non-blank string/,
  ],
  [
    "necessary: [{ run: Get-Date }]\ndev: []\nwork: []\npersonal: []",
    /necessary entry 1 cannot use run/,
  ],
])("rejects invalid profiles before external operations: %s", async (configText, error) => {
  const fixture = windowsFixture(configText);
  try {
    await assert.rejects(fixture.run("dev"), error);
    assert.deepEqual(fixture.commands, []);
    assert.equal(readFileSync(fixture.desktopShortcut, "utf8"), "desktop shortcut");
    assert.deepEqual(readdirSync(fixture.links), []);
  } finally {
    fixture.dispose();
  }
});

test.each([
  ["Test.Tool", /must be a map/],
  ["{}", /must have one key/],
  ["{ winget: Test.Tool, bun: cli-tool }", /must have one key/],
  ["{ run: true }", /dev entry 2 run must be a non-blank string/],
  ["{ run: '' }", /dev entry 2 run must be a non-blank string/],
  ["{ run: '   ' }", /dev entry 2 run must be a non-blank string/],
  ["{ github: { repo: example/tool, asset: '^tool\\.exe$' } }", /unknown key: github/],
  ["{ scoop: 123 }", /invalid Scoop app name/],
  ["{ scoop: '' }", /invalid Scoop app name/],
  ["{ scoop: '-leading' }", /invalid Scoop app name/],
  ["{ scoop: '.leading' }", /invalid Scoop app name/],
  ["{ scoop: 'a b' }", /invalid Scoop app name/],
  ["{ scoop: 'a;b' }", /invalid Scoop app name/],
  ["{ scoop: 'a&b' }", /invalid Scoop app name/],
  ["{ scoop: 'a\\\\b' }", /invalid Scoop app name/],
  ["{ scoop: 'a/b' }", /invalid Scoop app name/],
  ["{ scoop: '../escape' }", /invalid Scoop app name/],
  ["{ scoop: { name: gsudo } }", /invalid Scoop app name/],
  ["{ winget: --force }", /invalid WinGet id/],
  ["{ winget: { id: 1.2 } }", /invalid WinGet id/],
  ["{ winget: [] }", /winget must be an id or a map/],
  ["{ winget: { id: Test.Tool, source: msstore } }", /unknown key: source/],
  ["{ winget: { id: Test.Tool, args: '--silent' } }", /args must be an array/],
  ["{ winget: { id: Test.Tool, args: null } }", /args must be an array/],
  ["{ winget: { id: Test.Tool, args: [--source, msstore] } }", /invalid WinGet argument/],
  ["{ winget: { id: Test.Tool, args: [true] } }", /invalid WinGet argument/],
  ["{ winget: { id: Test.Tool, args: [--silent, --silent] } }", /duplicate WinGet argument/],
  [
    "{ winget: { id: Test.Tool, args: [--version, '1.2', --version, '2.3'] } }",
    /duplicate WinGet argument/,
  ],
  ["{ winget: { id: Test.Tool, args: [--version] } }", /invalid WinGet version/],
  ["{ winget: { id: Test.Tool, args: [--version, 1.2] } }", /invalid WinGet version/],
  ["{ winget: { id: Test.Tool, args: [--version, --silent] } }", /invalid WinGet version/],
  ["{ bun: 1 }", /invalid bun package name/],
  ["{ bun: '--force' }", /invalid bun package name/],
  ["{ bun: 'cli & echo' }", /invalid bun package name/],
  ["{ bun: 'cli%PATH%' }", /invalid bun package name/],
  ["{ bun: '@scope/--force' }", /invalid bun package name/],
  ["{ bun: 'cli@next' }", /invalid bun package name/],
  ["{ bun: 'cli@^1.2.3' }", /invalid bun package name/],
  ["{ bun: 'cli@1.2' }", /invalid bun package name/],
  ["{ bun: 'cli@01.2.3' }", /invalid bun package name/],
  ["{ bun: 'scope/cli' }", /invalid bun package name/],
  ["{ bun: 'cli.tgz' }", /invalid bun package name/],
  ["{ bun: 'cli.tgz@1.2.3' }", /invalid bun package name/],
  ["{ bun: 'cli@file:./cli' }", /invalid bun package name/],
  ["{ bun: 'cli@https://example.test/cli.tgz' }", /invalid bun package name/],
  ["{ bun: 'cli@1.2.3&echo' }", /invalid bun package name/],
  [`{ bun: ${JSON.stringify("@scope/cli@1.2.3\n")} }`, /invalid bun package name/],
  ["{ npm: 'tool@next' }", /invalid npm package name/],
  ["{ npm: 'tool.tgz' }", /invalid npm package name/],
  ["{ cargo: '--list' }", /invalid cargo package/],
  ["{ cargo: 'tool@' }", /invalid cargo version/],
  ["{ go: 'example.org/../bin' }", /invalid go package/],
  ["{ go: 'tool' }", /invalid go package/],
  ["{ uv: 1 }", /invalid uv package spec/],
  ["{ uv: '' }", /invalid uv package spec/],
  ["{ uv: '--force' }", /invalid uv package spec/],
  ["{ uv: 'tool --force' }", /invalid uv package spec/],
  ["{ uv: 'tool & echo' }", /invalid uv package spec/],
  ["{ uv: 'tool[]' }", /invalid uv package spec/],
  ["{ uv: 'tool @ git+https://github.com/user/tool;echo' }", /invalid uv package spec/],
  ["{ custom: true }", /custom name must be a string/],
  ["{ custom: stealthweb }", /unknown custom installer/],
  ["{ custom: constructor }", /unknown custom installer/],
])("rejects invalid entries before external operations: %s", async (entry, error) => {
  const fixture = windowsFixture(`dev: [{ bun: valid }, ${entry}]\nwork: []\npersonal: []`);
  try {
    await assert.rejects(fixture.run("work"), error);
    assert.deepEqual(fixture.commands, []);
    assert.equal(readFileSync(fixture.desktopShortcut, "utf8"), "desktop shortcut");
    assert.deepEqual(readdirSync(fixture.links), []);
  } finally {
    fixture.dispose();
  }
});

const emptyWindows = "dev: []\nwork: []\npersonal: []";
const goEnv = "go env -json GOPATH GOBIN";

test("keeps necessary and cumulative packages only under their own managers and installs in order", async () => {
  const fixture = windowsFixture(`necessary:
  - scoop: base
  - npm: necessary
  - cargo: foundation
  - uv: pre
  - bun: beginning
dev:
  - npm: "@scope/cli@1.2.3"
  - cargo: tool@2
  - uv: Foo_bar[all] @ git+https://example.org/user/foo
  - bun: pretty@1.2.3
  - custom: pi
work:
  - npm: work
  - scoop: work-app
personal:
  - npm: later
  - scoop: more
`);
  const { outputs, npm, uv, npmPrefix, gsudo } = fixture;
  fixture.packageExe("demo", "example.exe");
  for (const app of ["base", "work-app", "more"]) fixture.seedScoopApp(app);
  outputs.set(
    fixture.bunList.join(" "),
    `${fixture.bunRoot} node_modules (4 installed)
├── pretty@1
├── beginning@2
├── @earendil-works/pi-coding-agent@1
└── work@1`,
  );
  const names = [
    "necessary",
    "@scope/cli",
    "work",
    "later",
    "npm",
    "corepack",
    "npx",
    "@earendil-works/pi-coding-agent",
  ];
  outputs.set(
    fixture.npmList.join(" "),
    JSON.stringify({
      dependencies: Object.fromEntries(names.map((name) => [name, { version: "1" }])),
    }),
  );
  outputs.set([...uv, "list"].join(" "), "pre v1\nfoo--.bar v1\nunused v1\n- unused.exe");
  outputs.set(
    "cargo install --list",
    "foundation v1:\n    base.exe\ntool v1:\n    tool.exe\nextra v1 (https://example.org/foo):\n    x.exe",
  );
  try {
    const { commands, errors } = await fixture.run("work");
    const medium = [gsudo, "-i", "Medium", "-d"];
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("update", "work-app"),
      [...medium, ...npm, "install", "-g", "@scope/cli@1.2.3"],
      [...medium, "cargo", "install", "tool@2"],
      fixture.uvInstall("Foo_bar[all] @ git+https://example.org/user/foo"),
      [...bunInstall, "pretty@1.2.3"],
      ...fixture.piCommands,
      [...medium, ...npm, "install", "-g", "work"],
    ]);
    assert.deepEqual(errors, []);
    assert.deepEqual(
      fixture.syncCalls
        .filter(({ args }) => args.includes("uninstall") || args.includes("remove"))
        .map(({ args, elevated }) => ({ args, elevated })),
      [
        { args: [...uv, "uninstall", "unused"], elevated: false },
        { args: [...npm, "uninstall", "-g", "--prefix", npmPrefix, "later"], elevated: false },
        { args: ["cargo", "uninstall", "extra"], elevated: false },
        {
          args: [process.execPath, "remove", "-g", "@earendil-works/pi-coding-agent"],
          elevated: true,
        },
        { args: [process.execPath, "remove", "-g", "work"], elevated: true },
        { args: fixture.userScoop("uninstall", "more"), elevated: true },
      ],
    );
    assert.equal(existsSync(fixture.desktopShortcut), false);
  } finally {
    fixture.dispose();
  }
});

test("dev removes undeclared tools even with empty lists, except for running packages and bundled tools", async () => {
  const fixture = windowsFixture(emptyWindows);
  const { outputs, npmPrefix, bunRoot, uv, uvBin, uvRoot } = fixture;
  outputs.set(
    fixture.bunList.join(" "),
    `${bunRoot} node_modules (2 installed)\n├── running@1\n└── run@1`,
  );
  outputs.set(
    fixture.npmList.join(" "),
    JSON.stringify({
      dependencies: {
        "@scope/app": { version: "1" },
        "@earendil-works/pi-coding-agent": { version: "1" },
        npm: { version: "1" },
      },
    }),
  );
  outputs.set(
    [...uv, "list"].join(" "),
    "live v1\n- live.exe\nrunning v1\n- start.exe\nother v1\n- other.exe",
  );
  outputs.set("cargo install --list", "active v1:\n    active.exe\nidling v1:\n    resting.exe");
  fixture.runningProcessPaths.push(
    join(uvRoot, "live", "Scripts", "python.exe"),
    join(uvBin, "START.EXE"),
    join(fixture.userProfile, ".cargo", "bin", "active.exe"),
    join(fixture.userProfile, "other", "resting.exe"),
    join(fixture.userProfile, "unrelated", "other.exe"),
  );
  fixture.runningCommandLine = `node "${join(npmPrefix, "node_modules", "@scope/app", "cli.js")}"`;
  fixture.runningProcessPaths.push(join(bunRoot, "node_modules", "running", "bin.exe"));
  try {
    const { errors } = await fixture.run("dev");
    assert.deepEqual(errors, []);
    const calls = fixture.syncCalls.map(({ args }) => args);
    assert.match(calls[0]![3]!, /Get-CimInstance Win32_Process/);
    assert.deepEqual(
      calls.filter((args) => args.includes("uninstall") || args.includes("remove")),
      [
        [...uv, "uninstall", "other"],
        [
          ...fixture.npm,
          "uninstall",
          "-g",
          "--prefix",
          npmPrefix,
          "@earendil-works/pi-coding-agent",
        ],
        ["cargo", "uninstall", "idling"],
        [process.execPath, "remove", "-g", "run"],
      ],
    );
    assert.equal(existsSync(fixture.desktopShortcut), true);
  } finally {
    fixture.dispose();
  }
});

for (const launcher of [
  "bun run",
  "node --require ./hook.cjs",
  "node -r ./hook.cjs",
  "node --import=./hook.cjs",
]) {
  test(`keeps only the launched package for ${launcher}, not paths passed as arguments`, async () => {
    const fixture = windowsFixture(emptyWindows);
    const root = join(fixture.bunRoot, "node_modules");
    const script = join(root, "foo", launcher === "bun run" ? "cli.ts" : "cli.js");
    const argument = join(root, "other", "input.js");
    fixture.runningCommandLine = `${launcher} "${script}" "${argument}"`;
    fixture.outputs.set(
      fixture.bunList.join(" "),
      `${fixture.bunRoot} node_modules (2 installed)\n├── foo@1\n└── other@1`,
    );
    try {
      const { errors } = await fixture.run("dev");
      assert.deepEqual(errors, []);
      const removed = fixture.syncCalls.filter(({ args }) => args.includes("remove"));
      assert.deepEqual(
        removed.map(({ args }) => args.at(-1)),
        ["other"],
      );
    } finally {
      fixture.dispose();
    }
  });
}

test("does not mistake a preload option or script arguments for the launched package", async () => {
  const fixture = windowsFixture(emptyWindows);
  const unrelated = join(fixture.bunRoot, "node_modules", "other", "file.js");
  fixture.runningCommandLine = `node --require "${unrelated}" ./local.js "${unrelated}"`;
  fixture.outputs.set(
    fixture.bunList.join(" "),
    `${fixture.bunRoot} node_modules (1 installed)\n└── other@1`,
  );
  try {
    const { errors } = await fixture.run("dev");
    assert.deepEqual(errors, []);
    assert.ok(
      fixture.syncCalls.some(({ args }) => args.includes("remove") && args.at(-1) === "other"),
    );
  } finally {
    fixture.dispose();
  }
});

test("keeps the GitHub CLI and its dependencies only when RustDesk is selected", async () => {
  for (const selected of [false, true]) {
    const fixture = windowsFixture(
      selected ? "dev: [{custom: rustdesk}]\nwork: []\npersonal: []" : emptyWindows,
    );
    const gh = fixture.seedScoopApp("gh");
    writeFileSync(join(gh, "scoop-manifest.json"), '{"depends":"library"}');
    fixture.seedScoopApp("library");
    try {
      const { errors } = await fixture.run("dev");
      assert.deepEqual(errors, []);
      const removed = fixture.syncCalls.filter(({ args }) => args.includes("uninstall"));
      assert.deepEqual(
        removed.map(({ args }) => args.at(-1)),
        selected ? [] : ["gh", "library"],
      );
    } finally {
      fixture.dispose();
    }
  }
});

test("protects the actual Scoop shim providers and their dependencies instead of guessed names", async () => {
  const { fixture, root, dispose } = goFixture(emptyWindows);
  try {
    const go = fixture.seedShim("go", "go-nightly");
    fixture.seedShim("cargo", "rust-custom");
    fixture.seedShim("uv", "uv-custom");
    fixture.outputs.set(
      `${go} env -json GOPATH GOBIN`,
      JSON.stringify({ GOPATH: root, GOBIN: "" }),
    );
    for (const app of ["go", "rust", "uv", "rust-custom", "uv-custom", "helper"])
      fixture.seedScoopApp(app);
    const nightly = fixture.seedScoopApp("go-nightly");
    writeFileSync(join(nightly, "scoop-manifest.json"), '{"depends":"helper"}');
    const { errors } = await fixture.run("dev");
    assert.deepEqual(errors, []);
    const removed = fixture.syncCalls.filter(({ args }) => args.includes("uninstall"));
    assert.deepEqual(removed.map(({ args }) => args.at(-1)).sort(), ["go", "rust", "uv"]);
  } finally {
    dispose();
  }
});

for (const shim of ["missing", "malformed"]) {
  test(`aborts before any Scoop removal when a required shim target is ${shim}`, async () => {
    const fixture = windowsFixture(emptyWindows);
    fixture.seedScoopApp("unused");
    const metadata = fixture.scoopShim("uv.shim");
    if (shim === "missing") rmSync(metadata);
    else writeFileSync(metadata, 'path = "relative/path"');
    try {
      await assert.rejects(fixture.run("dev"), /uv\.shim/);
      assert.ok(!fixture.syncCalls.some(({ args }) => args.includes("uninstall")));
    } finally {
      fixture.dispose();
    }
  });
}

test("keeps dependencies of running apps, extraction helpers, and failed Scoop removals", async () => {
  const fixture = windowsFixture("dev: [{scoop: Keep}]\nwork: []\npersonal: []");
  const graph = {
    keep: "main/b",
    b: ["C"],
    c: [],
    running: "running-dep",
    "running-dep": [],
    gsudo: [],
    scoop: [],
    innounp: "helper",
    helper: [],
    "7zip": [],
    dark: [],
    lessmsi: [],
    failed: ["dependent"],
    dependent: "deep",
    deep: [],
    remains: "remains-dep",
    "remains-dep": [],
    unused: "common",
    common: [],
    running2: [],
  };
  for (const [app, depends] of Object.entries(graph)) {
    const dir = fixture.seedScoopApp(app);
    writeFileSync(join(dir, "scoop-manifest.json"), JSON.stringify({ depends }));
  }
  fixture.runningProcessPaths = [join(fixture.scoopAppCurrent("RUNNING"), "app.exe")];
  fixture.stillInstalled.add("remains");
  try {
    const { errors } = await fixture.run("dev", "scoop-uninstall:failed");
    const removals = fixture.syncCalls
      .filter(({ args }) => args.includes("uninstall"))
      .map(({ args }) => args.at(-1));
    assert.ok(removals.indexOf("unused") < removals.indexOf("common"));
    assert.deepEqual(removals.sort(), ["common", "failed", "remains", "running2", "unused"]);
    assert.match(errors.join("\n"), /exit code 1: .*uninstall failed/);
    assert.match(errors.join("\n"), /did not uninstall remains/);
  } finally {
    fixture.dispose();
  }
});

test("aborts before any removal or desktop changes if the process snapshot fails", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.seedScoopApp("unused");
  try {
    await assert.rejects(fixture.run("work", "running-packages"), /cannot list processes/);
    assert.equal(fixture.syncCalls.length, 1);
    assert.ok(existsSync(fixture.desktopShortcut));
  } finally {
    fixture.dispose();
  }
});

test("aborts without uninstalling Scoop apps if any dependencies are invalid", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.seedScoopApp("unused");
  writeFileSync(join(fixture.seedScoopApp("broken"), "scoop-manifest.json"), '{"depends": [5]}');
  try {
    await assert.rejects(fixture.run("dev"), /Invalid Scoop dependency for broken/);
    assert.ok(!fixture.syncCalls.some(({ args }) => args.includes("uninstall")));
  } finally {
    fixture.dispose();
  }
});

test("reports missing managers only when declared, including declarations in necessary", async () => {
  for (const declared of [false, true]) {
    const necessary = declared
      ? "necessary: [{uv: first}, {npm: cli}, {cargo: tool}, {go: example.org/command}]\n"
      : "";
    const fixture = windowsFixture(necessary + emptyWindows);
    for (const file of [...fixture.npm, fixture.uv[0]!]) rmSync(file);
    try {
      const { errors } = await fixture.run("dev");
      assert.deepEqual(
        errors,
        declared
          ? ["uv", "npm", "cargo", "go"].map((key) => `${key} state: ${key} is not installed`)
          : [],
      );
      assert.ok(fixture.syncCalls.some(({ args }) => args.includes("ls") && args.includes("pm")));
    } finally {
      fixture.dispose();
    }
  }
});

test("does not remove packages on a failed or malformed inventory and continues with independent managers", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.outputs.set(
    fixture.bunList.join(" "),
    `${fixture.bunRoot} node_modules (2 installed)\n├── ok@1\nunrecognized`,
  );
  fixture.outputs.set("cargo install --list", "tool v1:\n    tool.exe\ninvalid");
  fixture.outputs.set(
    fixture.npmList.join(" "),
    '{"dependencies":{"pkg":{"version":"1"},"bad":false}}',
  );
  fixture.failedQueries.add([...fixture.uv, "list"].join(" "));
  fixture.seedScoopApp("other");
  try {
    const { errors } = await fixture.run("dev");
    assert.deepEqual(
      errors.map((e) => e.split(":")[0]),
      ["uv state", "npm state", "cargo state", "bun state"],
    );
    assert.deepEqual(
      fixture.syncCalls
        .map(({ args }) => args)
        .filter((args) => args.includes("uninstall") || args.includes("remove")),
      [fixture.userScoop("uninstall", "other")],
    );
  } finally {
    fixture.dispose();
  }
});

test("refuses to inspect or remove user tools if the child remains elevated", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.syncElevated = true;
  try {
    const { errors } = await fixture.run("dev");
    assert.match(errors.join("\n"), /administrator privileges/);
    assert.ok(
      !fixture.syncCalls.some(({ args }) => args.includes("list") || args.includes("prefix")),
    );
  } finally {
    fixture.dispose();
  }
});

test("uses a local working directory for sync commands from UNC paths", async () => {
  const { fixture, dispose } = goFixture(
    `dev: [{npm: tool}, {cargo: crate}, {go: example.org/tool}]\nwork: []\npersonal: []`,
  );
  fixture.seedScoopApp("unused");
  const getCwd = spyOn(process, "cwd").mockReturnValue(String.raw`\\wsl.localhost\ubuntu\repo`);
  const previousRoot = process.env.SystemRoot;
  const systemRoot = String.raw`C:\Windows`;
  process.env.SystemRoot = systemRoot;
  fixture.outputs.set("cargo install --list", "");
  try {
    const { errors, workingDirectoryOverrides } = await fixture.run("dev");
    assert.deepEqual(errors, []);
    assert.equal(workingDirectoryOverrides.length, 4);
    assert.ok(workingDirectoryOverrides.every(({ cwd }) => cwd === systemRoot));
    const elevated = fixture.syncCalls.filter((call) => call.elevated);
    assert.equal(elevated.length, 4);
    assert.ok(elevated.slice(1).every(({ cwd }) => cwd === systemRoot));
    assert.deepEqual(elevated.at(-1)!.args, fixture.userScoop("uninstall", "unused"));
  } finally {
    if (previousRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previousRoot;
    getCwd.mockRestore();
    dispose();
  }
});

function goFixture(config: string) {
  const fixture = windowsFixture(config);
  const previousCwd = process.cwd();
  process.chdir(fixture.userProfile);
  const root = process.platform === "win32" ? fixture.userProfile : "C:\\Go";
  const bin = win32.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  fixture.outputs.set(goEnv, JSON.stringify({ GOPATH: root + ";D:\\other", GOBIN: "" }));
  function seedGo(name: string, path?: string) {
    const file = join(bin, name);
    writeFileSync(file, "test binary");
    if (path) fixture.outputs.set(`go version -m ${file}`, `${file}: go1.25\n\tpath\t${path}\n`);
    return file;
  }
  return {
    fixture,
    root,
    bin,
    seedGo,
    dispose() {
      process.chdir(previousCwd);
      fixture.dispose();
    },
  };
}

test("rejects case-insensitive Go collisions and unmanaged outputs, removing only identifiable unused executables", async () => {
  const { fixture, seedGo, bin, dispose } = goFixture(`necessary: [{go: example.org/name/v2}]
dev:
  - go: example.org/Name
  - go: example.org/foreign
  - go: example.org/link
  - go: example.org/current@v1.2.3
  - go: example.org/latest
work: []
personal: []`);
  const files = [
    seedGo("name.exe", "example.org/previous/name"),
    seedGo("foreign.exe"),
    seedGo("old.exe.bak", "example.org/old"),
    seedGo("renamed.exe", "example.org/original"),
    seedGo("running.exe", "example.org/running"),
    seedGo("current.exe", "example.org/current"),
  ];
  fixture.runningProcessPaths.push(join(bin, "RUNNING.EXE"));
  const link = join(bin, "link.exe");
  symlinkSync("foreign.exe", link, "file");
  const removed = seedGo("Old.exe", "example.org/old/v11");
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(
      commands.filter((args) => args[4] === "go"),
      [
        [fixture.gsudo, "-i", "Medium", "-d", "go", "install", "example.org/current@v1.2.3"],
        [fixture.gsudo, "-i", "Medium", "-d", "go", "install", "example.org/latest@latest"],
      ],
    );
    assert.equal(errors.length, 3);
    assert.ok(errors.every((error) => error.includes("Conflicting Go output or unmanaged file")));
    assert.ok([...files, link].every((file) => existsSync(file)));
    assert.equal(existsSync(removed), false);
  } finally {
    dispose();
  }
});

for (const { kind, reason } of [
  { kind: "non-default", reason: /go state: Non-default GOBIN/ },
  { kind: "junction", reason: /go state: Unsafe Go directory/ },
  { kind: "unreadable", reason: /go state: query failed/ },
  { kind: "invalid-header", reason: /go state: invalid Go build header/ },
  { kind: "invalid-path", reason: /go state: invalid Go build path/ },
]) {
  test(`keeps all Go tools if the install directory or inventory is unsafe: ${kind}`, async () => {
    const { fixture, root, bin, seedGo, dispose } = goFixture(emptyWindows);
    try {
      if (kind === "non-default")
        fixture.outputs.set(goEnv, JSON.stringify({ GOPATH: root + "2", GOBIN: bin }));
      if (kind === "junction") {
        rmSync(bin, { recursive: true });
        mkdirSync("real");
        symlinkSync(realpathSync("real"), bin, "junction");
      }
      const retained = seedGo("first.exe", "example.org/first");
      const second = seedGo("second.exe", "example.org/second");
      const inspection = `go version -m ${second}`;
      if (kind === "unreadable") fixture.failedQueries.add(inspection);
      if (kind === "invalid-header") fixture.outputs.set(inspection, "broken");
      if (kind === "invalid-path")
        fixture.outputs.set(inspection, `${second}: go1.25\n\tpath broken\n`);
      const { errors } = await fixture.run("dev");
      assert.match(errors.join("\n"), reason);
      assert.ok(existsSync(retained) && existsSync(second));
    } finally {
      dispose();
    }
  });
}

test("keeps Bun packages identified by a running global executable alias", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.outputs.set(
    fixture.bunList.join(" "),
    `${fixture.bunRoot} node_modules (2 installed)\n├── this-cli@1\n└── idle@1`,
  );
  fixture.runningProcessPaths.push(join(fixture.bunBin, "Alias.exe"));
  for (const [name, bin] of Object.entries({
    "this-cli": { alias: "entry.js" },
    idle: "other.js",
  })) {
    const directory = join(fixture.bunRoot, "node_modules", name);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name, bin }));
  }
  try {
    const { errors } = await fixture.run("dev");
    assert.deepEqual(errors, []);
    assert.deepEqual(
      fixture.syncCalls
        .filter(({ args }) => args.includes("remove"))
        .map(({ args }) => args.at(-1)),
      ["idle"],
    );
  } finally {
    fixture.dispose();
  }
});

test("isolates missing files in installed managers from an actually absent manager", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.seedScoopApp("uv");
  rmSync(fixture.uv[0]!);
  rmSync(fixture.npm[1]!);
  try {
    const { errors } = await fixture.run("dev");
    assert.deepEqual(errors, [
      "uv state: Incomplete uv installation",
      "npm state: Incomplete npm installation",
    ]);
    assert.ok(!fixture.syncCalls.some(({ args }) => args.includes("uninstall")));
  } finally {
    fixture.dispose();
  }
});

test("reports a failed uv uninstall by name and still removes the next tool", async () => {
  const fixture = windowsFixture(emptyWindows);
  fixture.outputs.set(
    [...fixture.uv, "list"].join(" "),
    "first v1\n- first.exe\nlast v1\n- last.exe",
  );
  fixture.failedQueries.add([...fixture.uv, "uninstall", "first"].join(" "));
  try {
    const { errors } = await fixture.run("dev");
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /uv uninstall first: command failed with exit code 1/);
    assert.deepEqual(
      fixture.syncCalls
        .filter(({ args }) => args.includes("uninstall"))
        .map(({ args }) => args.at(-1)),
      ["first", "last"],
    );
  } finally {
    fixture.dispose();
  }
});

test("resolves running Cargo binaries under the configured install root", async () => {
  const fixture = windowsFixture(emptyWindows);
  const home = join(fixture.userProfile, ".cargo");
  const bin = join(fixture.userProfile, "custom", "bin");
  mkdirSync(home);
  writeFileSync(join(home, "config.toml"), '[install]\nroot = "custom"\n');
  fixture.outputs.set(
    "cargo install --list",
    "live v1:\n    special.exe\nother v1:\n    other.exe",
  );
  fixture.runningProcessPaths.push(join(bin, "special.exe"));
  try {
    const { errors } = await fixture.run("dev");
    assert.deepEqual(errors, []);
    assert.deepEqual(
      fixture.syncCalls.filter(({ args }) => args.includes("uninstall")).map(({ args }) => args),
      [["cargo", "uninstall", "other"]],
    );
  } finally {
    fixture.dispose();
  }
});

test("keeps all Go tools when preflight cannot inspect one destination", async () => {
  const { fixture, seedGo, dispose } = goFixture(
    "dev: [{go: example.org/wanted}]\nwork: []\npersonal: []",
  );
  const extra = seedGo("extra.exe", "example.org/extra");
  const wanted = seedGo("wanted.exe", "example.org/wanted");
  fixture.failedQueries.add(`go version -m ${wanted}`);
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.match(errors.join("\n"), /query failed/);
    assert.ok(!commands.some((args) => args[4] === "go" && args[5] === "install"));
    assert.ok(existsSync(extra) && existsSync(wanted));
  } finally {
    dispose();
  }
});
