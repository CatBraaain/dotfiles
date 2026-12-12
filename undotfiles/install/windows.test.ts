import assert from "node:assert/strict";
import { spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  linkSync,
  lstatSync,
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
import { cleanupLegacyGitHub, installWindows } from "./windows";
import { PI_LAUNCHER_NAME } from "./windows-pi";

const wingetSourceId = "Microsoft.Winget.Source_8wekyb3d8bbwe";
const uvToolEnvVars = new Set(["UV_TOOL_DIR", "UV_TOOL_BIN_DIR"]);
const customBucketDir = join(import.meta.dir, "scoop", "bucket");
const customManifestApps = new Set(["runx", "wintasks"]);
const refreshPath = [
  "powershell",
  "-NoProfile",
  "-Command",
  "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')",
];
const npmInstall = ["cmd", "/c", "npm", "install", "-g", "--ignore-scripts"];
const piInstall = [...npmInstall, "@earendil-works/pi-coding-agent"];
const piPrefixQuery = ["cmd", "/c", "npm", "prefix", "--global"];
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
const playwrightInstall = [...npmInstall, "@playwright/cli@0.1.22"];
const chromiumInstall = [
  "cmd",
  "/c",
  "playwright-cli",
  "install-browser",
  "chrome-for-testing",
  "--no-shell",
];
const vitePlusInstall = [...npmInstall, "vite-plus"];
const prettierInstall = [...npmInstall, "prettier"];
const markdownTableInstall = [...npmInstall, "prettier-markdown-table"];

const devWinget = `Git.Git OpenJS.NodeJS.LTS Canonical.Ubuntu Microsoft.VisualStudioCode`;
const workWinget = `w4po.ExplorerTabUtility AdrienAllard.FileConverter LocalSend.LocalSend
  M2Team.NanaZip OpenWhispr.OpenWhispr ShareX.ShareX Rime.Weasel Microsoft.WindowsTerminal`;
const personalWinget = `Guru3D.Afterburner CPUID.CPU-Z Rem0o.FanControl HaraldBoegeholz.h2testw
  Mojang.MinecraftLauncher OBSProject.OBSStudio Guru3D.RTSS Valve.Steam Anki.Anki`;

const devScoopApps = ["microsoft-coreutils", "psmux", "gh", "uv", "ripgrep"];
const workScoopApps = [
  "autologon",
  "easy-context-menu",
  "imageglass",
  "mpc-be",
  "windirstat",
  "context-menu-manager",
  "runx",
  "wintasks",
  "komac",
  "autohotkey",
];
const personalScoopApps = ["losslesscut", "gimp", "shotcut", "unigetui"];

const devMigratedWingetIds = ["Microsoft.coreutils"];
const workMigratedWingetIds = [
  "Microsoft.Sysinternals.Autologon",
  "sordum.EasyContextMenu",
  "DuongDieuPhap.ImageGlass.MSI",
  "MPC-BE.MPC-BE",
];
const personalMigratedWingetIds = [
  "ch.LosslessCut",
  "GIMP.GIMP.3",
  "Meltytech.Shotcut",
  "Devolutions.UniGetUI",
];

type FailingCommand =
  | "winget"
  | "winget-uninstall"
  | "bun"
  | "pi"
  | "pi-build"
  | "playwright"
  | "chromium"
  | "trafilatura"
  | "update-shell"
  | "running-apps"
  | "scoop-batch-update"
  | `scoop-install:${string}`
  | `scoop-update:${string}`
  | `scoop-bucket:${string}`;

function wingetInstall(packageIds: string, ...options: string[]): string[] {
  return ["winget", "install", ...packageIds.trim().split(/\s+/), ...options, "--source", "winget"];
}

function wingetUninstall(id: string): string[] {
  return ["winget", "uninstall", "--id", id, "--exact"];
}

function customManifestPath(app: string): string {
  return join(customBucketDir, `${app}.json`);
}

function scoopTarget(app: string): string {
  return customManifestApps.has(app) ? customManifestPath(app) : app;
}

function clearUvToolEnv(): [string, string | undefined][] {
  const saved = Object.entries(process.env).filter(([name]) =>
    uvToolEnvVars.has(name.toUpperCase()),
  );
  for (const [name] of saved) delete process.env[name];
  return saved;
}

function restoreUvToolEnv(saved: readonly [string, string | undefined][]): void {
  for (const name of Object.keys(process.env)) {
    if (uvToolEnvVars.has(name.toUpperCase())) delete process.env[name];
  }
  for (const [name, value] of saved) {
    if (value !== undefined) process.env[name] = value;
  }
}

function windowsFixture(
  configText?: string,
  refreshedPath: string | ((userProfile: string) => string) = "machine;user",
) {
  const savedUvEnv = clearUvToolEnv();
  const userProfile = mkdtempSync(join(tmpdir(), "windows-installer-test-"));
  const resolvedRefreshedPath =
    typeof refreshedPath === "function" ? refreshedPath(userProfile) : refreshedPath;
  const appData = join(userProfile, "AppData", "Local");
  const desktop = join(userProfile, "Desktop");
  const winget = join(appData, "Microsoft", "WinGet");
  const packages = join(winget, "Packages");
  const links = join(winget, "Links");
  const uvDefaultToolDir = join(appData, "uv", "tools");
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
  const scoopCmd = scoopShim("scoop.cmd");
  const uvExe = scoopShim("uv.exe");

  function seedScoopBucket(name: string): string {
    const bucketPath = join(userProfile, "scoop", "buckets", name);
    mkdirSync(bucketPath, { recursive: true });
    return bucketPath;
  }

  function removeScoopBucket(name: string): void {
    rmSync(join(userProfile, "scoop", "buckets", name), { recursive: true, force: true });
  }

  function seedScoopApp(app: string): string {
    const currentPath = scoopAppCurrent(app);
    mkdirSync(currentPath, { recursive: true });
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
  const runningAppsQuery = [
    "powershell",
    "-NoProfile",
    "-Command",
    `Get-Process | Where-Object { $_.Path -like '${scoopAppsWin32Dir.replaceAll("'", "''")}\\*' } | Select-Object -ExpandProperty Path`,
  ];
  const uvToolDirQuery = [uvExe, "tool", "dir"];
  const trafilaturaUninstall = [uvExe, "tool", "uninstall", "trafilatura"];
  const trafilaturaInstall = [uvExe, "tool", "install", "trafilatura"];
  const uvUpdateShell = [uvExe, "tool", "update-shell"];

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
    const commandPaths: (string | undefined)[] = [];
    const npmPaths: (string | undefined)[] = [];
    const uvCommandEnvs: { args: string[]; env: NodeJS.ProcessEnv | undefined }[] = [];
    const logs: string[] = [];
    const errors: string[] = [];
    const relaunches: string[][] = [];
    const relaunchPaths: (string | undefined)[] = [];
    const lookups: { executable: string; after: string[] | undefined; path: string | undefined }[] =
      [];
    const workingDirectoryOverrides: { args: string[]; cwd: string }[] = [];
    const browserEnvOverrides: {
      args: string[];
      env: NodeJS.ProcessEnv;
      path: string | undefined;
    }[] = [];
    const stopped = new Error("parent process exited");
    let exitedCode: number | undefined;

    const homedirSpy = spyOn(os, "homedir").mockReturnValue(userProfile);
    const spawn = spyOn(Bun, "spawnSync").mockImplementation(
      (args, options?: { cwd?: string; env?: NodeJS.ProcessEnv }) => {
        assert.ok(Array.isArray(args), "expected an argument vector");
        const commandPath = options?.env?.Path ?? options?.env?.PATH;
        commandPaths.push(commandPath);
        const [command] = args;
        const compilesLauncher = command === process.execPath && args[1] === "build";
        if (compilesLauncher) {
          const binary = args.at(-1);
          assert.ok(binary);
          writeFileSync(binary, PI_LAUNCHER_NAME);
          commands.push([...args.slice(0, -1), "<staged pi.exe>"]);
        } else {
          if (command === "tar.exe" && args[3] === "-C" && args[4] && args[5]) {
            writeFileSync(join(args[4], args[5]), "extracted binary");
          }
          commands.push(args);
        }
        if (options?.cwd !== undefined) workingDirectoryOverrides.push({ args, cwd: options.cwd });
        if (command === "cmd" && args[2] === "npm") npmPaths.push(commandPath);
        if (command === uvExe) uvCommandEnvs.push({ args, env: options?.env });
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

        const isElevationProbe =
          command === gsudo && args[1] === "status" && args[2] === "IsElevated";
        const refreshesPath = command === "powershell" && args[3]?.startsWith("[Environment]");
        const queriesRunningApps = command === "powershell" && args[3]?.startsWith("Get-Process ");
        const queriesPrefix = command === "cmd" && args[2] === "npm" && args[3] === "prefix";
        const queriesUvToolDir = command === uvExe && args[1] === "tool" && args[2] === "dir";
        const stdout = refreshesPath
          ? resolvedRefreshedPath
          : queriesRunningApps
            ? fixture.runningProcessPaths.join("\r\n")
            : queriesPrefix
              ? npmPrefix
              : queriesUvToolDir
                ? uvDefaultToolDir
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

        const fails =
          (isElevationProbe && !elevated) ||
          (failingCommands.includes("pi-build") && compilesLauncher) ||
          (failingCommands.includes("winget") && command === "winget" && args[1] === "install") ||
          (failingCommands.includes("winget-uninstall") &&
            command === "winget" &&
            args[1] === "uninstall") ||
          (failingCommands.includes("bun") &&
            command?.endsWith("bun.exe") &&
            args[1] === "upgrade") ||
          (failingCommands.includes("pi") && args.at(-1) === piInstall.at(-1)) ||
          (failingCommands.includes("playwright") && args.at(-1) === playwrightInstall.at(-1)) ||
          (failingCommands.includes("chromium") && args[2] === "playwright-cli") ||
          (failingCommands.includes("trafilatura") &&
            command === uvExe &&
            args[2] === "install" &&
            args[3] === "trafilatura") ||
          (failingCommands.includes("update-shell") &&
            command === uvExe &&
            args[2] === "update-shell") ||
          (failingCommands.includes("running-apps") && queriesRunningApps) ||
          isFailingScoopInstall ||
          isFailingScoopBatchUpdate ||
          isFailingScoopSingleUpdate ||
          isFailingScoopBucket;
        const wingetExitCode =
          command === "winget" && args[1] === "install" ? fixture.wingetExitCode : 0;
        return {
          stdout: Buffer.from(stdout),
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
    const which = spyOn(Bun, "which").mockImplementation((executable, options) => {
      lookups.push({ executable, after: commands.at(-1), path: options?.PATH });
      return fixture.hasOpenSerp ? join(links, "openserp.exe") : null;
    });
    const stdoutSpy = spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
    const stderr = spyOn(console, "error").mockImplementation((error) =>
      errors.push(String(error)),
    );
    process.env.LOCALAPPDATA = appData;
    process.env.USERPROFILE = userProfile;
    try {
      const readConfig = configText === undefined ? undefined : async () => configText;
      if (elevated) {
        await installWindows(profile, desktop, readConfig);
      } else {
        await assert.rejects(
          installWindows(profile, desktop, readConfig),
          expectedError ?? stopped,
        );
      }
      return {
        commands,
        commandPaths,
        npmPaths,
        uvCommandEnvs,
        logs,
        errors,
        lookups,
        relaunches,
        relaunchPaths,
        exitedCode,
        workingDirectoryOverrides,
        browserEnvOverrides,
      };
    } finally {
      stderr.mockRestore();
      stdoutSpy.mockRestore();
      which.mockRestore();
      exitSpy?.mockRestore();
      relaunch.mockRestore();
      spawn.mockRestore();
      homedirSpy.mockRestore();
      if (previousAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousAppData;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousPath === undefined) delete process.env.Path;
      else process.env.Path = previousPath;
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
    uvDefaultToolDir,
    commands,
    links,
    gsudo,
    scoopCmd,
    scoopAppsWin32Dir,
    elevationCheck,
    runningAppsQuery,
    uvToolDirQuery,
    trafilaturaUninstall,
    trafilaturaInstall,
    uvUpdateShell,
    scoopShim,
    seedScoopBucket,
    removeScoopBucket,
    seedScoopApp,
    seedFailedScoopApp,
    directScoop,
    userScoop,
    packageExe,
    run,
    runUnelevated,
    userProfile,
    runningProcessPaths: [] as string[],
    hasOpenSerp: true,
    wingetExitCode: 0,
    dispose: () => {
      restoreUvToolEnv(savedUvEnv);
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

test("dev runs winget migration uninstalls, winget installs, Scoop installs/updates, and npm/custom in order", async () => {
  const fixture = windowsFixture();
  try {
    const { commands, npmPaths, errors, lookups } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      ...devMigratedWingetIds.map(wingetUninstall),
      wingetInstall("Docker.DockerDesktop Microsoft.PowerShell", "--no-upgrade"),
      wingetInstall(devWinget),
      refreshPath,
      fixture.runningAppsQuery,
      ...devScoopApps.map((app) => fixture.userScoop("install", app)),
      fixture.userScoop("update", ...devScoopApps),
      piInstall,
      piPrefixQuery,
      piBuild,
      playwrightInstall,
      chromiumInstall,
      vitePlusInstall,
      prettierInstall,
      markdownTableInstall,
      fixture.trafilaturaInstall,
      fixture.uvUpdateShell,
    ]);
    assert.deepEqual(npmPaths, Array(6).fill("machine;user"));
    assert.equal(readFileSync(join(fixture.npmPrefix, "pi.exe"), "utf8"), PI_LAUNCHER_NAME);
    assert.deepEqual(lookups, [
      { executable: "openserp", after: markdownTableInstall, path: "machine;user" },
    ]);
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
      installWindows("dev", join(userHome, "Desktop"), async () => "dev: []\nwork: []\npersonal: []\n"),
      /ENOENT|Executable not found/,
    );
  } finally {
    homedirSpy.mockRestore();
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("adds missing Scoop buckets via gsudo before winget uninstall and install when elevated", async () => {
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
      wingetUninstall("Microsoft.coreutils"),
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
  - npm: cli-tool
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
      [...npmInstall, "cli-tool"],
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("does not query running apps or run bare scoop update when elevated and no Scoop apps are configured", async () => {
  const fixture = windowsFixture(`dev:
  - npm: cli-tool
work: []
personal: []
`);
  try {
    const { commands } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      [...npmInstall, "cli-tool"],
    ]);
  } finally {
    fixture.dispose();
  }
});

test("uninstalls only the 9 migrated winget packages and does not uninstall openwhispr or localsend", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: microsoft-coreutils
  - scoop: gh
work:
  - scoop: autologon
  - scoop: easy-context-menu
  - scoop: imageglass
  - scoop: mpc-be
  - scoop: openwhispr
  - scoop: localsend
personal:
  - scoop: losslesscut
  - scoop: gimp
  - scoop: shotcut
  - scoop: unigetui
`);
  fixture.packageExe("test", "test.exe");
  try {
    const { commands, errors } = await fixture.run("personal");
    const uninstallCommands = commands.filter((args) => args[0] === "winget" && args[1] === "uninstall");
    assert.deepEqual(uninstallCommands, [
      wingetUninstall("Microsoft.coreutils"),
      wingetUninstall("Microsoft.Sysinternals.Autologon"),
      wingetUninstall("sordum.EasyContextMenu"),
      wingetUninstall("DuongDieuPhap.ImageGlass.MSI"),
      wingetUninstall("MPC-BE.MPC-BE"),
      wingetUninstall("ch.LosslessCut"),
      wingetUninstall("GIMP.GIMP.3"),
      wingetUninstall("Meltytech.Shotcut"),
      wingetUninstall("Devolutions.UniGetUI"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("treats a Scoop app with only a failed version directory as uninstalled and skips when current exists", async () => {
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
      wingetUninstall("Microsoft.coreutils"),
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

test("warns and continues when a migrated winget uninstall fails", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: microsoft-coreutils
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev", "winget-uninstall");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      wingetUninstall("Microsoft.coreutils"),
      refreshPath,
      fixture.runningAppsQuery,
      fixture.userScoop("install", "microsoft-coreutils"),
      fixture.userScoop("update", "microsoft-coreutils"),
    ]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${wingetUninstall("Microsoft.coreutils").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("warns when adding a Scoop bucket fails and continues installing when elevated", async () => {
  const fixture = windowsFixture(`dev:
  - npm: next-tool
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
      [...npmInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `command failed with exit code 1: ${fixture.userScoop("bucket", "add", "extras").join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test("uses Scoop gh.exe shim when downloading openserp", async () => {
  const fixture = windowsFixture(`dev:
  - custom: openserp
work: []
personal: []
`);
  fixture.hasOpenSerp = false;
  try {
    const { commands, errors } = await fixture.run("dev");
    const ghCommand = commands.find((args) => args[0] === fixture.scoopShim("gh.exe"));
    assert.ok(ghCommand);
    assert.deepEqual(ghCommand.slice(0, 5), [
      fixture.scoopShim("gh.exe"),
      "release",
      "download",
      "--repo",
      "karust/openserp",
    ]);
    assert.equal(readFileSync(join(fixture.links, "openserp.exe"), "utf8"), "extracted binary");
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("installs custom-manifest Scoop apps by manifest path and updates them by app name", async () => {
  const fixture = windowsFixture(`dev:
  - scoop: ripgrep
  - scoop: runx
  - scoop: wintasks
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
      fixture.userScoop("install", "ripgrep"),
      fixture.userScoop("install", customManifestPath("runx")),
      fixture.userScoop("install", customManifestPath("wintasks")),
      fixture.userScoop("install", "autohotkey"),
      fixture.userScoop("update", "ripgrep", "runx", "wintasks", "autohotkey"),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("skips Scoop install for apps whose current directory already exists", async () => {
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
  - npm: next-tool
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
      [...npmInstall, "next-tool"],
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
  - npm: next-tool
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
      [...npmInstall, "next-tool"],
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
  - npm: next-tool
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
      [...npmInstall, "next-tool"],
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

test("installs trafilatura without querying or uninstalling default uv tools when UV_TOOL_DIR and UV_TOOL_BIN_DIR are unset", async () => {
  const fixture = windowsFixture(`dev:
  - custom: trafilatura
work: []
personal: []
`);
  try {
    mkdirSync(join(fixture.uvDefaultToolDir, "trafilatura"), { recursive: true });
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.trafilaturaInstall,
      fixture.uvUpdateShell,
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("uninstalls a pre-Scoop trafilatura after installing when UV_TOOL_DIR or UV_TOOL_BIN_DIR is set", async () => {
  const fixture = windowsFixture(`dev:
  - custom: trafilatura
work: []
personal: []
`);
  const scoopToolDir = String.raw`C:\Users\user\scoop\persist\uv\tools\versions`;
  const scoopToolBinDir = String.raw`C:\Users\user\scoop\persist\uv\tools\shims`;
  try {
    mkdirSync(join(fixture.uvDefaultToolDir, "trafilatura"), { recursive: true });
    process.env.UV_TOOL_DIR = scoopToolDir;
    process.env.uv_tool_bin_dir = scoopToolBinDir;
    const { commands, uvCommandEnvs, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.trafilaturaInstall,
      fixture.uvUpdateShell,
      fixture.uvToolDirQuery,
      fixture.trafilaturaUninstall,
    ]);
    assert.deepEqual(errors, []);
    assert.equal(uvCommandEnvs.length, 4);

    for (const call of uvCommandEnvs.slice(0, 2)) {
      assert.equal(call.env?.UV_TOOL_DIR, scoopToolDir, `args: ${call.args.join(" ")}`);
      assert.equal(call.env?.uv_tool_bin_dir, scoopToolBinDir, `args: ${call.args.join(" ")}`);
    }
    for (const call of uvCommandEnvs.slice(2)) {
      const envKeys = Object.keys(call.env ?? {}).map((name) => name.toUpperCase());
      assert.equal(envKeys.includes("UV_TOOL_DIR"), false, `args: ${call.args.join(" ")}`);
      assert.equal(envKeys.includes("UV_TOOL_BIN_DIR"), false, `args: ${call.args.join(" ")}`);
    }
    assert.equal(process.env.UV_TOOL_DIR, scoopToolDir);
    assert.equal(process.env.uv_tool_bin_dir, scoopToolBinDir);
  } finally {
    fixture.dispose();
  }
});

test("skips pre-Scoop trafilatura uninstall when UV_TOOL_DIR is set and trafilatura is absent from the default uv tool directory", async () => {
  const fixture = windowsFixture(`dev:
  - custom: trafilatura
work: []
personal: []
`);
  try {
    process.env.UV_TOOL_DIR = String.raw`C:\Users\user\scoop\persist\uv\tools\versions`;
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      fixture.trafilaturaInstall,
      fixture.uvUpdateShell,
      fixture.uvToolDirQuery,
    ]);
    assert.deepEqual(errors, []);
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

test("uses the standard cache and disables browser GC only for the Chromium install process", async () => {
  const fixture = windowsFixture(`dev:
  - custom: playwright-chromium
  - npm: next-tool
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
        args: chromiumInstall,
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
  - npm: "@playwright/cli@0.1.22"
  - custom: playwright-chromium
  - npm: next-tool
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev", "chromium");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      playwrightInstall,
      chromiumInstall,
      [...npmInstall, "next-tool"],
    ]);
    assert.deepEqual(errors, [
      `playwright-chromium install failed: command failed with exit code 1: ${chromiumInstall.join(" ")}`,
    ]);
  } finally {
    fixture.dispose();
  }
});

test.each([
  [
    String.raw`\\wsl.localhost\Ubuntu\home\user\dotfiles`,
    [
      { args: playwrightInstall, cwd: String.raw`C:\Windows` },
      { args: chromiumInstall, cwd: String.raw`C:\Windows` },
    ],
  ],
  [String.raw`C:\Users\user\dotfiles`, []],
])(
  "sets a local working directory for npm and Playwright only when launched from a UNC path: %s",
  async (cwd, expected) => {
    const fixture = windowsFixture(`dev:
  - npm: "@playwright/cli@0.1.22"
  - custom: playwright-chromium
work: []
personal: []
`);
    const getCwd = spyOn(process, "cwd").mockReturnValue(cwd);
    const previousSystemRoot = process.env.SystemRoot;
    process.env.SystemRoot = String.raw`C:\Windows`;
    try {
      const { workingDirectoryOverrides } = await fixture.run("dev");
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

test("pi installation failure is still fatal", async () => {
  const fixture = windowsFixture();
  try {
    await assert.rejects(
      fixture.run("dev", "pi"),
      /command failed with exit code 1: .*pi-coding-agent/,
    );
    assert.deepEqual(fixture.commands.at(-1), piInstall);
  } finally {
    fixture.dispose();
  }
});

test("treats the Pi package as a normal npm entry when custom pi is not selected", async () => {
  const fixture = windowsFixture(`dev:
  - npm: "@earendil-works/pi-coding-agent"
  - npm: next-tool
work: []
personal: []`);
  try {
    const { commands, errors } = await fixture.run("dev", "pi");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      refreshPath,
      piInstall,
      [...npmInstall, "next-tool"],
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
    "dev: [{winget: Example.App}, {scoop: ripgrep}, {npm: example-tool}]\nwork: []\npersonal: []\n",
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
      [...npmInstall, "example-tool"],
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
      const nonDevExecutable = fixture.packageExe(
        `ShareX.ShareX_${wingetSourceId}`,
        "ShareX.exe",
      );
      const replacedLink = join(fixture.links, "ShareX.exe");
      writeFileSync(replacedLink, "previous file");
      const bunAliases = ["bun.exe", "bunx.exe"];
      const wingetBun = join(fixture.appData, "winget-managed-bun.exe");
      writeFileSync(wingetBun, "WinGet's portable executable");
      for (const alias of bunAliases) {
        fixture.packageExe(`Oven-sh.Bun_${wingetSourceId}`, alias);
        symlinkSync(wingetBun, join(fixture.links, alias), "file");
      }

      const { commands, lookups, errors } = await fixture.run(profile, "winget");
      const migratedWingetIds = [
        ...devMigratedWingetIds,
        ...workMigratedWingetIds,
        ...(profile === "personal" ? personalMigratedWingetIds : []),
      ];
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
        ...migratedWingetIds.map(wingetUninstall),
        ...wingetCommands,
        refreshPath,
        fixture.runningAppsQuery,
        ...scoopApps.map((app) => fixture.userScoop("install", scoopTarget(app))),
        fixture.userScoop("update", ...scoopApps),
        piInstall,
        piPrefixQuery,
        piBuild,
        playwrightInstall,
        chromiumInstall,
        vitePlusInstall,
        prettierInstall,
        markdownTableInstall,
        fixture.trafilaturaInstall,
        fixture.uvUpdateShell,
      ];
      assert.deepEqual(commands.slice(0, installerCommands.length), installerCommands);
      assert.deepEqual(
        errors,
        wingetCommands.map((args) => `command failed with exit code 1: ${args.join(" ")}`),
      );
      assert.deepEqual(lookups, [
        { executable: "openserp", after: markdownTableInstall, path: "machine;user" },
      ]);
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
      assert.equal(commands[installerCommands.length + 1]?.[0], "powershell");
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

test.each([
  ["trafilatura", "install"],
  ["update-shell", "update-shell"],
] as const)(
  "reports a failed uv %s command and continues installing",
  async (failure, stage) => {
    const fixture = windowsFixture(`dev: []
work:
  - scoop: uv
  - custom: trafilatura
  - npm: next-tool
personal: []
`);
    fixture.seedScoopApp("uv");
    try {
      fixture.packageExe("test", "test.exe");
      const uvCommands =
        stage === "install"
          ? [fixture.trafilaturaInstall]
          : [fixture.trafilaturaInstall, fixture.uvUpdateShell];
      const { commands, errors } = await fixture.run("work", failure);
      assert.deepEqual(commands, [
        fixture.elevationCheck,
        refreshPath,
        fixture.runningAppsQuery,
        fixture.userScoop("update", "uv"),
        ...uvCommands,
        [...npmInstall, "next-tool"],
      ]);
      assert.deepEqual(errors, [
        `trafilatura install failed: command failed with exit code 1: ${uvCommands.at(-1)!.join(" ")}`,
      ]);
    } finally {
      fixture.dispose();
    }
  },
);

test("cleanupLegacyGitHub removes store hardlinks, store, and cache while preserving unrelated files and external hardlinks", () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-cleanup-legacy-"));
  const storeDir = join(userHome, ".local", "opt", "github");
  const cacheDir = join(userHome, ".cache", "dotfiles", "github-releases");
  const userBinDir = join(userHome, ".local", "bin");
  const externalDir = join(userHome, ".local", "share", "other");
  mkdirSync(join(storeDir, "cli", "cli", "v2.0.0", "gh.zip", "bin"), { recursive: true });
  mkdirSync(join(storeDir, "AutoHotkey", "AutoHotkey", "v2.0.0", "ahk.zip"), { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  mkdirSync(join(userBinDir, "nested"), { recursive: true });
  mkdirSync(externalDir, { recursive: true });

  const storedGh = join(storeDir, "cli", "cli", "v2.0.0", "gh.zip", "bin", "gh.exe");
  const storedAhk = join(
    storeDir,
    "AutoHotkey",
    "AutoHotkey",
    "v2.0.0",
    "ahk.zip",
    "AutoHotkey64.exe",
  );
  const externalTool = join(externalDir, "external.exe");
  writeFileSync(storedGh, "gh binary");
  writeFileSync(storedAhk, "ahk binary");
  writeFileSync(externalTool, "external binary");
  writeFileSync(join(cacheDir, "cli+cli.latest.json"), "[]");

  const linkedGh = join(userBinDir, "gh.exe");
  const linkedAhk = join(userBinDir, "AutoHotkey.exe");
  const linkedAhk2 = join(userBinDir, "AutoHotkey2.exe");
  const nestedHardlink = join(userBinDir, "nested", "gh-copy.exe");
  const unrelatedPython = join(userBinDir, "python.exe");
  const unrelatedTrafilatura = join(userBinDir, "trafilatura.exe");
  const externalHardlink = join(userBinDir, "external.exe");
  const symlinkToStore = join(userBinDir, "gh-symlink.exe");
  const storeSymlinkToExternal = join(storeDir, "external-symlink.exe");

  linkSync(storedGh, linkedGh);
  linkSync(storedAhk, linkedAhk);
  linkSync(storedAhk, linkedAhk2);
  linkSync(storedGh, nestedHardlink);
  writeFileSync(unrelatedPython, "python");
  writeFileSync(unrelatedTrafilatura, "trafilatura");
  linkSync(externalTool, externalHardlink);
  symlinkSync(storedGh, symlinkToStore, "file");
  symlinkSync(unrelatedPython, storeSymlinkToExternal, "file");

  const logs: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  try {
    cleanupLegacyGitHub(userHome);

    assert.equal(existsSync(storeDir), false);
    assert.equal(existsSync(cacheDir), false);
    assert.equal(existsSync(linkedGh), false);
    assert.equal(existsSync(linkedAhk), false);
    assert.equal(existsSync(linkedAhk2), false);

    assert.equal(readFileSync(unrelatedPython, "utf8"), "python");
    assert.equal(readFileSync(unrelatedTrafilatura, "utf8"), "trafilatura");
    assert.equal(readFileSync(externalHardlink, "utf8"), "external binary");
    assert.equal(readFileSync(nestedHardlink, "utf8"), "gh binary");
    assert.equal(readlinkSync(symlinkToStore), storedGh);

    assert.deepEqual(logs, [
      `Removed hardlink: ${linkedAhk}`,
      `Removed hardlink: ${linkedAhk2}`,
      `Removed hardlink: ${linkedGh}`,
      `Removed directory: ${storeDir}`,
      `Removed directory: ${cacheDir}`,
    ]);
  } finally {
    logSpy.mockRestore();
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("cleanupLegacyGitHub leaves .local/bin untouched and reports when nothing exists", () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-cleanup-empty-"));
  const userBinDir = join(userHome, ".local", "bin");
  mkdirSync(userBinDir, { recursive: true });
  writeFileSync(join(userBinDir, "trafilatura.exe"), "trafilatura");

  const logs: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  try {
    cleanupLegacyGitHub(userHome);
    assert.deepEqual(readdirSync(userBinDir), ["trafilatura.exe"]);
    assert.deepEqual(logs, ["No legacy GitHub installer files found."]);
  } finally {
    logSpy.mockRestore();
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("cleanupLegacyGitHub does not remove store or cache when they are symlinks", () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-cleanup-symlinks-"));
  const externalStore = join(userHome, "real-store");
  const externalCache = join(userHome, "real-cache");
  const storeLink = join(userHome, ".local", "opt", "github");
  const cacheLink = join(userHome, ".cache", "dotfiles", "github-releases");
  const userBinDir = join(userHome, ".local", "bin");
  mkdirSync(externalStore, { recursive: true });
  mkdirSync(externalCache, { recursive: true });
  mkdirSync(dirname(storeLink), { recursive: true });
  mkdirSync(dirname(cacheLink), { recursive: true });
  mkdirSync(userBinDir, { recursive: true });

  const realFile = join(externalStore, "tool.exe");
  const binLink = join(userBinDir, "tool.exe");
  writeFileSync(realFile, "binary");
  linkSync(realFile, binLink);
  writeFileSync(join(externalCache, "cache.json"), "[]");
  symlinkSync(externalStore, storeLink, "dir");
  symlinkSync(externalCache, cacheLink, "dir");

  const logs: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  try {
    cleanupLegacyGitHub(userHome);

    assert.equal(lstatSync(storeLink).isSymbolicLink(), true);
    assert.equal(lstatSync(cacheLink).isSymbolicLink(), true);
    assert.equal(readFileSync(realFile, "utf8"), "binary");
    assert.equal(readFileSync(binLink, "utf8"), "binary");
    assert.equal(readFileSync(join(externalCache, "cache.json"), "utf8"), "[]");
    assert.deepEqual(logs, ["No legacy GitHub installer files found."]);
  } finally {
    logSpy.mockRestore();
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("cleanupLegacyGitHub removes store and cache when .local/bin does not exist", () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-cleanup-no-bin-"));
  const storeDir = join(userHome, ".local", "opt", "github");
  const cacheDir = join(userHome, ".cache", "dotfiles", "github-releases");
  mkdirSync(storeDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(storeDir, "tool.exe"), "binary");
  writeFileSync(join(cacheDir, "cache.json"), "[]");

  const logs: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((line) => logs.push(String(line)));
  try {
    cleanupLegacyGitHub(userHome);

    assert.equal(existsSync(storeDir), false);
    assert.equal(existsSync(cacheDir), false);
    assert.deepEqual(logs, [`Removed directory: ${storeDir}`, `Removed directory: ${cacheDir}`]);
  } finally {
    logSpy.mockRestore();
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("cleanup CLI removes legacy GitHub directories without installing", () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-cleanup-cli-"));
  const cacheDir = join(userHome, ".cache", "dotfiles", "github-releases");
  mkdirSync(cacheDir, { recursive: true });
  try {
    const command = [
      process.execPath,
      join(import.meta.dir, "windows.ts"),
      "--cleanup-legacy-github",
    ];
    const cleanup = Bun.spawnSync(command, {
      env: {
        ...process.env,
        HOME: userHome,
        USERPROFILE: userHome,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(cleanup.exitCode, 0, cleanup.stderr.toString());
    assert.match(cleanup.stdout.toString(), /Removed directory:/);
    assert.equal(existsSync(cacheDir), false);
  } finally {
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("cleanup CLI rejects extra arguments with a usage error", () => {
  const userHome = mkdtempSync(join(tmpdir(), "windows-cleanup-cli-args-"));
  try {
    const command = [
      process.execPath,
      join(import.meta.dir, "windows.ts"),
      "--cleanup-legacy-github",
      "--extra",
    ];
    const invalid = Bun.spawnSync(command, {
      env: {
        ...process.env,
        HOME: userHome,
        USERPROFILE: userHome,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.notEqual(invalid.exitCode, 0);
    assert.match(invalid.stderr.toString(), /Usage:.*--cleanup-legacy-github/);
  } finally {
    rmSync(userHome, { recursive: true, force: true });
  }
});

test("installs pinned WinGet entries first, then batches consecutive identical args", async () => {
  const fixture = windowsFixture(`dev:
  - npm: cli-tool
  - winget: Test.First
  - winget: { id: Test.Pinned1, args: [--version, "1.2"] }
  - custom: openserp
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
      [...npmInstall, "cli-tool"],
    ]);
  } finally {
    fixture.dispose();
  }
});

test("runs npm and custom in cumulative config order and continues after nonfatal failures", async () => {
  const fixture = windowsFixture(`work:
  - custom: openserp
  - npm: cli-tool
  - winget: Test.WorkOnly
dev:
  - npm: "@playwright/cli@0.1.22"
  - winget: Test.DevOnly
personal:
  - npm: not-selected
`);
  try {
    fixture.packageExe("test", "test.exe");
    const { commands, lookups, errors } = await fixture.run("work", "playwright");
    assert.deepEqual(commands, [
      fixture.elevationCheck,
      wingetInstall("Test.DevOnly Test.WorkOnly"),
      refreshPath,
      playwrightInstall,
      [...npmInstall, "cli-tool"],
    ]);
    assert.deepEqual(lookups, [
      { executable: "openserp", after: playwrightInstall, path: "machine;user" },
    ]);
    assert.deepEqual(errors, [`command failed with exit code 1: ${playwrightInstall.join(" ")}`]);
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
  - npm: first
    npm: last
work: [{ winget: Test.WorkOnly }]
personal: []
`);
  try {
    const { commands, lookups } = await fixture.run("dev");
    assert.deepEqual(commands, [fixture.elevationCheck, refreshPath, [...npmInstall, "last"]]);
    assert.deepEqual(lookups, []);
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
  ["{ winget: Test.Tool, npm: cli-tool }", /must have one key/],
  ["{ run: anything }", /unknown key: run/],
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
  ["{ npm: 1 }", /invalid npm package name/],
  ["{ npm: '--force' }", /invalid npm package name/],
  ["{ npm: 'cli & echo' }", /invalid npm package name/],
  ["{ npm: 'cli%PATH%' }", /invalid npm package name/],
  ["{ npm: '@scope/--force' }", /invalid npm package name/],
  ["{ npm: 'cli@next' }", /invalid npm package name/],
  ["{ npm: 'cli@^1.2.3' }", /invalid npm package name/],
  ["{ npm: 'cli@1.2' }", /invalid npm package name/],
  ["{ npm: 'cli@01.2.3' }", /invalid npm package name/],
  ["{ npm: 'scope/cli' }", /invalid npm package name/],
  ["{ npm: 'cli.tgz' }", /invalid npm package name/],
  ["{ npm: 'cli.tgz@1.2.3' }", /invalid npm package name/],
  ["{ npm: 'cli@file:./cli' }", /invalid npm package name/],
  ["{ npm: 'cli@https://example.test/cli.tgz' }", /invalid npm package name/],
  ["{ npm: 'cli@1.2.3&echo' }", /invalid npm package name/],
  [`{ npm: ${JSON.stringify("@scope/cli@1.2.3\n")} }`, /invalid npm package name/],
  ["{ custom: true }", /custom name must be a string/],
  ["{ custom: constructor }", /unknown custom installer/],
])("rejects invalid entries before external operations: %s", async (entry, error) => {
  const fixture = windowsFixture(`dev: [{ npm: valid }, ${entry}]\nwork: []\npersonal: []`);
  try {
    await assert.rejects(fixture.run("work"), error);
    assert.deepEqual(fixture.commands, []);
    assert.equal(readFileSync(fixture.desktopShortcut, "utf8"), "desktop shortcut");
    assert.deepEqual(readdirSync(fixture.links), []);
  } finally {
    fixture.dispose();
  }
});
