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
import { homedir, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import * as githubReleaseInstaller from "./github-release-installer";
import type { InstallProfile } from "./marking";
import { installCamoufox, installWindows, prepareWindowsBootstrap } from "./windows";
import { PI_LAUNCHER_NAME } from "./windows-pi";

const wingetSourceId = "Microsoft.Winget.Source_8wekyb3d8bbwe";
const gsudo = userBinExe("gsudo.exe");
const elevationCheck = [gsudo, "status", "IsElevated"];
function githubInstaller(
  pkg: ReturnType<typeof githubReleaseInstaller.parseGitHubPackage>,
): string[] {
  return [
    gsudo,
    "-i",
    "Medium",
    "-d",
    process.execPath,
    join(import.meta.dir, "github-release-installer.ts"),
    Buffer.from(JSON.stringify(pkg)).toString("base64url"),
  ];
}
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
function userBinExe(name: string): string {
  return join(homedir(), ".local", "bin", name);
}
const trafilaturaInstall = [userBinExe("uv.exe"), "tool", "install", "trafilatura"];
const uvUpdateShell = [userBinExe("uv.exe"), "tool", "update-shell"];
const camoufoxDownload = [
  userBinExe("gh.exe"),
  "release",
  "download",
  "v158.0.1-beta.41",
  "--repo",
  "daijro/camoufox",
  "--pattern",
  "camoufox-158.0.1-beta.41-win.x86_64.zip",
];

function wingetInstall(packageIds: string, ...options: string[]): string[] {
  return ["winget", "install", ...packageIds.trim().split(/\s+/), ...options, "--source", "winget"];
}

const devBeforeDocker = "Microsoft.coreutils";
const devAfterDocker = `Git.Git OpenJS.NodeJS.LTS Microsoft.PowerShell Canonical.Ubuntu
  Microsoft.VisualStudioCode`;
const workAfterFirefox = `DuongDieuPhap.ImageGlass LocalSend.LocalSend MPC-BE.MPC-BE
  M2Team.NanaZip OpenWhispr.OpenWhispr ShareX.ShareX Rime.Weasel Microsoft.WindowsTerminal
  ZedIndustries.Zed`;
const personalAfterDiscord = `Rem0o.FanControl GIMP.GIMP.3 HaraldBoegeholz.h2testw ch.LosslessCut
  Mojang.MinecraftLauncher OBSProject.OBSStudio Guru3D.RTSS Meltytech.Shotcut Valve.Steam
  Devolutions.UniGetUI Anki.Anki`;
const devGitHubInstalls = [
  githubInstaller({
    repo: "psmux/psmux",
    asset: String.raw`^psmux-v{{VERSION}}-windows-x64\.zip$`,
    hardlinks: {
      "~/.local/bin/psmux.exe": "psmux.exe",
      "~/.local/bin/pmux.exe": "pmux.exe",
      "~/.local/bin/tmux.exe": "tmux.exe",
    },
  }),
  githubInstaller({
    repo: "cli/cli",
    asset: String.raw`^gh_{{VERSION}}_windows_amd64\.zip$`,
    hardlinks: { "~/.local/bin/gh.exe": "bin/gh.exe" },
  }),
  githubInstaller({
    repo: "astral-sh/uv",
    asset: String.raw`^uv-x86_64-pc-windows-msvc\.zip$`,
    hardlinks: {
      "~/.local/bin/uv.exe": "uv.exe",
      "~/.local/bin/uvx.exe": "uvx.exe",
      "~/.local/bin/uvw.exe": "uvw.exe",
    },
  }),
  githubInstaller({
    repo: "BurntSushi/ripgrep",
    asset: String.raw`^ripgrep-{{VERSION}}-x86_64-pc-windows-msvc\.zip$`,
    hardlinks: { "~/.local/bin/rg.exe": "ripgrep-{{VERSION}}-x86_64-pc-windows-msvc/rg.exe" },
  }),
];
const komacInstall = githubInstaller({
  repo: "RussellBanks/Komac",
  asset: String.raw`^komac-{{VERSION}}-x86_64-pc-windows-msvc\.exe$`,
  hardlinks: { "~/.local/bin/komac.exe": "komac-{{VERSION}}-x86_64-pc-windows-msvc.exe" },
});
const necessaryInstall = [
  ["installGitHubPackage", "casey/just"],
  ["installGitHubPackage", "gerardog/gsudo"],
];

function windowsFixture(configText?: string, refreshedPath = "machine;user") {
  const userProfile = mkdtempSync(join(tmpdir(), "windows-installer-test-"));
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

  function packageExe(folder: string, file: string) {
    const executable = join(packages, folder, file);
    mkdirSync(dirname(executable), { recursive: true });
    writeFileSync(executable, "installed app");
    return executable;
  }

  function seedCamoufox() {
    const app = join(appData, "Programs", "Camoufox");
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "camoufox.exe"), "installed browser");
    writeFileSync(join(app, "application.ini"), "[App]\nVersion=158.0.1-beta.41\n");
    return join(app, "version.json");
  }

  const commands: string[][] = [];

  async function run(
    profile: InstallProfile,
    ...failingCommands: (
      | "winget"
      | "bun"
      | "pi"
      | "pi-build"
      | "playwright"
      | "chromium"
      | "camoufox"
      | "trafilatura"
      | "update-shell"
    )[]
  ) {
    const previousPath = process.env.Path;
    const previousAppData = process.env.LOCALAPPDATA;
    const previousUserProfile = process.env.USERPROFILE;
    const commandPaths: (string | undefined)[] = [];
    const npmPaths: (string | undefined)[] = [];
    const errors: string[] = [];
    const lookups: { executable: string; after: string[] | undefined; path: string | undefined }[] =
      [];
    const workingDirectoryOverrides: { args: string[]; cwd: string }[] = [];
    const browserEnvOverrides: {
      args: string[];
      env: NodeJS.ProcessEnv;
      path: string | undefined;
    }[] = [];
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
          commands.push(args);
        }
        if (options?.cwd !== undefined) workingDirectoryOverrides.push({ args, cwd: options.cwd });
        if (command === "cmd" && args[2] === "npm") npmPaths.push(commandPath);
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
        const refreshesPath = command === "powershell" && args[3]?.startsWith("[Environment]");
        const queriesPrefix = command === "cmd" && args[2] === "npm" && args[3] === "prefix";
        const stdout = refreshesPath ? refreshedPath : queriesPrefix ? npmPrefix : "1.0.0";
        const fails =
          (failingCommands.includes("pi-build") && compilesLauncher) ||
          (failingCommands.includes("winget") && command === "winget") ||
          (failingCommands.includes("bun") &&
            command?.endsWith("bun.exe") &&
            args[1] === "upgrade") ||
          (failingCommands.includes("pi") && args.at(-1) === piInstall.at(-1)) ||
          (failingCommands.includes("playwright") && args.at(-1) === playwrightInstall.at(-1)) ||
          (failingCommands.includes("chromium") && args[2] === "playwright-cli") ||
          (failingCommands.includes("camoufox") && args.includes("daijro/camoufox")) ||
          (failingCommands.includes("trafilatura") && args.at(-1) === "trafilatura") ||
          (failingCommands.includes("update-shell") && args.at(-1) === "update-shell");
        return {
          stdout: Buffer.from(stdout),
          stderr: Buffer.alloc(0),
          exitCode: fails ? 1 : 0,
        } as ReturnType<typeof Bun.spawnSync>;
      },
    );
    const install = spyOn(githubReleaseInstaller, "installGitHubPackage").mockImplementation(
      async (packageConfig) => {
        commands.push(["installGitHubPackage", packageConfig.repo]);
      },
    );
    const relaunch = spyOn(Bun, "spawn").mockImplementation(() =>
      assert.fail("unexpected relaunch"),
    );
    const which = spyOn(Bun, "which").mockImplementation((executable, options) => {
      lookups.push({ executable, after: commands.at(-1), path: options?.PATH });
      return join(links, "openserp.exe");
    });
    const stderr = spyOn(console, "error").mockImplementation((error) =>
      errors.push(String(error)),
    );
    process.env.LOCALAPPDATA = appData;
    process.env.USERPROFILE = userProfile;
    try {
      const readConfig = configText === undefined ? undefined : async () => configText;
      await installWindows(profile, desktop, readConfig);
      return {
        commands,
        commandPaths,
        npmPaths,
        errors,
        lookups,
        workingDirectoryOverrides,
        browserEnvOverrides,
      };
    } finally {
      stderr.mockRestore();
      which.mockRestore();
      relaunch.mockRestore();
      install.mockRestore();
      spawn.mockRestore();
      if (previousAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previousAppData;
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      if (previousPath === undefined) delete process.env.Path;
      else process.env.Path = previousPath;
    }
  }

  return {
    appData,
    desktopShortcut,
    npmPrefix,
    commands,
    links,
    packageExe,
    seedCamoufox,
    run,
    userProfile,
    dispose: () => rmSync(userProfile, { recursive: true }),
  };
}

test("dev installs necessary entries before the elevation check, then only its selected packages, and refreshes PATH for npm", async () => {
  const fixture = windowsFixture();
  try {
    const camoufoxVersionFile = fixture.seedCamoufox();
    const { commands, npmPaths, errors, lookups } = await fixture.run("dev");
    assert.deepEqual(commands, [
      ...necessaryInstall,
      elevationCheck,
      wingetInstall(devBeforeDocker),
      wingetInstall("Docker.DockerDesktop", "--no-upgrade"),
      wingetInstall(devAfterDocker),
      refreshPath,
      ...devGitHubInstalls,
      piInstall,
      piPrefixQuery,
      piBuild,
      playwrightInstall,
      chromiumInstall,
      vitePlusInstall,
      prettierInstall,
      markdownTableInstall,
      trafilaturaInstall,
      uvUpdateShell,
    ]);
    assert.deepEqual(npmPaths, Array(6).fill("machine;user"));
    assert.equal(readFileSync(join(fixture.npmPrefix, "pi.exe"), "utf8"), PI_LAUNCHER_NAME);
    assert.deepEqual(lookups, [
      { executable: "openserp", after: markdownTableInstall, path: "machine;user" },
    ]);
    assert.deepEqual(errors, []);
    assert.ok(existsSync(camoufoxVersionFile));
    assert.equal(readFileSync(fixture.desktopShortcut, "utf8"), "desktop shortcut");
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
      elevationCheck,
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
      elevationCheck,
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
    fixture.seedCamoufox();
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

test("runs a GitHub package with standard user privileges after WinGet", async () => {
  const fixture = windowsFixture(String.raw`dev:
  - github: { repo: example/tool, asset: '^tool-amd64\.exe$' }
  - winget: Example.App
work: []
personal: []
`);
  try {
    const { commands, errors } = await fixture.run("dev");
    const packageConfig = { repo: "example/tool", asset: String.raw`^tool-amd64\.exe$` };
    assert.deepEqual(commands, [
      elevationCheck,
      wingetInstall("Example.App"),
      refreshPath,
      githubInstaller(packageConfig),
    ]);
    assert.deepEqual(errors, []);
  } finally {
    fixture.dispose();
  }
});

test("excludes the user's GitHub binary directory before and after refreshing installer PATH", async () => {
  const userBin = win32.join(homedir(), ".local", "bin");
  const alternateUserBin = `${win32.dirname(userBin).toUpperCase()}\\.\\BIN`;
  const githubPackage = { repo: "example/tool", asset: String.raw`^tool\.exe$` };
  const fixture = windowsFixture(
    `dev: [{winget: Example.App}, {npm: example-tool}, {github: ${JSON.stringify(githubPackage)}}]\nwork: []\npersonal: []\n`,
    `machine;"${alternateUserBin}\\";user`,
  );
  const previousPath = process.env.Path;
  try {
    process.env.Path = `system;${userBin};${userBin}-other`;
    const { commands, commandPaths } = await fixture.run("dev");
    assert.deepEqual(commands, [
      elevationCheck,
      wingetInstall("Example.App"),
      refreshPath,
      [...npmInstall, "example-tool"],
      githubInstaller(githubPackage),
    ]);
    assert.deepEqual(commandPaths, [
      `system;${userBin}-other`,
      `system;${userBin}-other`,
      `system;${userBin}-other`,
      "machine;user",
      "machine;user",
    ]);
  } finally {
    if (previousPath === undefined) delete process.env.Path;
    else process.env.Path = previousPath;
    fixture.dispose();
  }
});

test("rejects GitHub definitions without an asset pattern before running any command", async () => {
  const fixture = windowsFixture("dev: [{github: {repo: example/tool}}]\nwork: []\npersonal: []\n");
  try {
    await assert.rejects(() => fixture.run("dev"), /asset is required/);
    assert.deepEqual(fixture.commands, []);
  } finally {
    fixture.dispose();
  }
});

test.each(["work", "personal"] as const)(
  "%s keeps the existing package options and performs cleanup",
  async (profile) => {
    const fixture = windowsFixture();
    try {
      const camoufoxVersionFile = fixture.seedCamoufox();
      const nonDevExecutable = fixture.packageExe(
        `LocalSend.LocalSend_${wingetSourceId}`,
        "LocalSend.exe",
      );
      const replacedLink = join(fixture.links, "LocalSend.exe");
      writeFileSync(replacedLink, "previous file");
      const bunAliases = ["bun.exe", "bunx.exe"];
      const wingetBun = join(fixture.appData, "winget-managed-bun.exe");
      writeFileSync(wingetBun, "WinGet's portable executable");
      for (const alias of bunAliases) {
        fixture.packageExe(`Oven-sh.Bun_${wingetSourceId}`, alias);
        symlinkSync(wingetBun, join(fixture.links, alias), "file");
      }

      const { commands, lookups, errors } = await fixture.run(profile, "winget");
      const wingetCommands = [
        wingetInstall(devBeforeDocker),
        wingetInstall("Docker.DockerDesktop", "--no-upgrade"),
        wingetInstall(`${devAfterDocker} Microsoft.Sysinternals.Autologon`),
        wingetInstall("Google.Chrome", "--no-upgrade"),
        wingetInstall("sordum.EasyContextMenu w4po.ExplorerTabUtility AdrienAllard.FileConverter"),
        wingetInstall("Mozilla.Firefox", "--no-upgrade"),
        wingetInstall(
          profile === "personal"
            ? `${workAfterFirefox} Guru3D.Afterburner CPUID.CPU-Z`
            : workAfterFirefox,
        ),
      ];
      if (profile === "personal") {
        wingetCommands.push(
          wingetInstall("Discord.Discord", "--no-upgrade"),
          wingetInstall(personalAfterDiscord),
        );
      }
      const installerCommands = [
        ...necessaryInstall,
        elevationCheck,
        ...wingetCommands,
        refreshPath,
        ...devGitHubInstalls,
        piInstall,
        piPrefixQuery,
        piBuild,
        playwrightInstall,
        chromiumInstall,
        vitePlusInstall,
        prettierInstall,
        markdownTableInstall,
        trafilaturaInstall,
        uvUpdateShell,
        githubInstaller({
          repo: "windirstat/windirstat",
          asset: String.raw`^WinDirStat\.zip$`,
          hardlinks: { "~/.local/bin/WinDirStat.exe": "x64/WinDirStat.exe" },
        }),
        githubInstaller({
          repo: "BluePointLilac/ContextMenuManager",
          asset: String.raw`^ContextMenuManager\.NET\.4\.0\.exe$`,
          hardlinks: {
            "~/.local/bin/ContextMenuManager.NET.4.0.exe": "ContextMenuManager.NET.4.0.exe",
            "~/.local/bin/ContextMenuManager.exe": "ContextMenuManager.NET.4.0.exe",
          },
        }),
        githubInstaller({ repo: "CatBraaain/runx", asset: String.raw`^runx\.exe$` }),
        githubInstaller({ repo: "CatBraaain/wintasks", asset: String.raw`^wintasks\.exe$` }),
        komacInstall,
        githubInstaller({
          repo: "AutoHotkey/AutoHotkey",
          tag: "v1.1.37.02",
          asset: String.raw`^AutoHotkey_{{VERSION}}\.zip$`,
          hardlinks: { "~/.local/bin/AutoHotkey1.exe": "AutoHotkeyU64.exe" },
        }),
        githubInstaller({
          repo: "AutoHotkey/AutoHotkey",
          tag_regex: "^{{LATEST_MAJOR2_STABLE}}$",
          asset: String.raw`^AutoHotkey_{{VERSION}}\.zip$`,
          hardlinks: {
            "~/.local/bin/AutoHotkey2.exe": "AutoHotkey64.exe",
            "~/.local/bin/AutoHotkey.exe": "AutoHotkey64.exe",
          },
        }),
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
        userBinExe("gh.exe"),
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
      assert.ok(existsSync(camoufoxVersionFile));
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
  ["trafilatura", [trafilaturaInstall]],
  ["update-shell", [trafilaturaInstall, uvUpdateShell]],
] as const)(
  "reports a failed uv %s command and continues installing",
  async (failure, uvCommands) => {
    const fixture = windowsFixture(`dev: []
work:
  - winget: astral-sh.uv
  - custom: trafilatura
  - npm: next-tool
personal: []
`);
    try {
      fixture.packageExe("test", "test.exe");
      const { commands, errors } = await fixture.run("work", failure);
      assert.deepEqual(commands, [
        elevationCheck,
        wingetInstall("astral-sh.uv"),
        refreshPath,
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

test("installs necessary entries first, in order, before the elevation check and the profile's WinGet batch", async () => {
  const fixture = windowsFixture(`necessary:
  - npm: first-tool
  - winget: Test.Prerequisite
  - npm: second-tool
dev:
  - winget: Test.App
  - npm: next-tool
work: []
personal: []
`);
  try {
    const { commands } = await fixture.run("dev");
    assert.deepEqual(commands, [
      [...npmInstall, "first-tool"],
      wingetInstall("Test.Prerequisite"),
      [...npmInstall, "second-tool"],
      elevationCheck,
      wingetInstall("Test.App"),
      refreshPath,
      [...npmInstall, "next-tool"],
    ]);
  } finally {
    fixture.dispose();
  }
});

test("prune CLI lists an empty cache and refuses an untracked deletion without installing", () => {
  const userProfile = mkdtempSync(join(tmpdir(), "windows-prune-cli-"));
  try {
    const command = [process.execPath, join(import.meta.dir, "windows.ts"), "--prune-github"];
    const env = {
      ...process.env,
      USERPROFILE: userProfile,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
    };
    const listing = Bun.spawnSync(command, {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.equal(listing.exitCode, 0, listing.stderr.toString());
    assert.match(listing.stdout.toString(), /No old GitHub cache entries/);

    const deletion = Bun.spawnSync([...command, "--delete", "../untracked"], {
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    assert.notEqual(deletion.exitCode, 0);
    assert.match(deletion.stderr.toString(), /not eligible for pruning/);
    assert.deepEqual(readdirSync(userProfile), []);
  } finally {
    rmSync(userProfile, { recursive: true, force: true });
  }
});

const bootstrapGsudo = {
  repo: "gerardog/gsudo",
  asset: String.raw`^gsudo\.portable\.zip$`,
  hardlinks: { "~/.local/bin/gsudo.exe": "x64/gsudo.exe" },
};
const bootstrapConfig = `necessary:
  - github: ${JSON.stringify(bootstrapGsudo)}
  - npm: next-tool
`;

function userProfileFixture() {
  const previousUserProfile = process.env.USERPROFILE;
  const userProfile = mkdtempSync(join(tmpdir(), "windows-bootstrap-"));
  process.env.USERPROFILE = userProfile;
  return {
    userProfile,
    restore: () => {
      if (previousUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousUserProfile;
      rmSync(userProfile, { recursive: true, force: true });
    },
  };
}

function seedNativeBun(binDir: string): string {
  mkdirSync(binDir, { recursive: true });
  const bunExe = join(binDir, "bun.exe");
  writeFileSync(bunExe, "native bun");
  return bunExe;
}

test("prepares gsudo only, requiring the native Bun under the user profile", async () => {
  const install = spyOn(githubReleaseInstaller, "installGitHubPackage").mockResolvedValue(
    undefined,
  );
  const fixture = userProfileFixture();
  try {
    seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
    await prepareWindowsBootstrap(async () => bootstrapConfig);
    assert.deepEqual(install.mock.calls, [[bootstrapGsudo, fixture.userProfile]]);
  } finally {
    install.mockRestore();
    fixture.restore();
  }
});

test("rejects a missing native Bun before installing gsudo", async () => {
  const install = spyOn(githubReleaseInstaller, "installGitHubPackage").mockResolvedValue(
    undefined,
  );
  const fixture = userProfileFixture();
  try {
    await assert.rejects(
      prepareWindowsBootstrap(async () => bootstrapConfig),
      /Bun is not installed at .*\.bun[\\/]bin[\\/]bun\.exe/,
    );
    assert.equal(install.mock.calls.length, 0);
  } finally {
    install.mockRestore();
    fixture.restore();
  }
});

const onlyBun = `necessary:
  - custom: bun
dev: []
work: []
personal: []`;

test("upgrades the native Bun before the elevation check, removing its outdated binary and matching the running path case-insensitively", async () => {
  const fixture = windowsFixture(onlyBun);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  writeFileSync(`${bunExe}.outdated`, "previous bun");
  const previousExecPath = process.execPath;
  process.execPath = bunExe.toUpperCase();
  try {
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [[bunExe, "upgrade"], elevationCheck, refreshPath]);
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
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [elevationCheck, refreshPath]);
    assert.deepEqual(errors, []);
    assert.deepEqual(readdirSync(dirname(bunExe)).sort(), ["bun.exe", "bun.exe.outdated"]);
  } finally {
    fixture.dispose();
  }
});

test("reports a failed Bun upgrade and continues installing", async () => {
  const fixture = windowsFixture(`necessary:
  - custom: bun
  - npm: next-tool
dev: []
work: []
personal: []`);
  const bunExe = seedNativeBun(join(fixture.userProfile, ".bun", "bin"));
  const previousExecPath = process.execPath;
  process.execPath = bunExe;
  try {
    const { commands, errors } = await fixture.run("dev", "bun");
    assert.deepEqual(commands, [
      [bunExe, "upgrade"],
      [...npmInstall, "next-tool"],
      elevationCheck,
      refreshPath,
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
    const { commands, errors } = await fixture.run("dev");
    assert.deepEqual(commands, [[bunExe, "upgrade"], elevationCheck, refreshPath]);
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
    const { commands } = await fixture.run("dev");
    assert.deepEqual(commands, [[bunExe, "upgrade"], elevationCheck, refreshPath]);
    assert.deepEqual(readdirSync(dirname(bunExe)), ["bun.exe"]);
  } finally {
    process.execPath = previousExecPath;
    if (previousBunInstall === undefined) delete process.env.BUN_INSTALL;
    else process.env.BUN_INSTALL = previousBunInstall;
    rmSync(bunInstall, { recursive: true, force: true });
    fixture.dispose();
  }
});

test.each([
  [[], /necessary must contain exactly one gerardog\/gsudo entry/],
  [[bootstrapGsudo, bootstrapGsudo], /necessary must contain exactly one gerardog\/gsudo entry/],
  [
    [{ ...bootstrapGsudo, hardlinks: { "~/.local/bin/other.exe": "fixture.exe" } }],
    /gerardog\/gsudo\.hardlinks must include ~\/\.local\/bin\/gsudo\.exe/,
  ],
] as const)(
  "rejects an unusable bootstrap definition before installing: %j",
  async (packages, error) => {
    const install = spyOn(githubReleaseInstaller, "installGitHubPackage").mockResolvedValue(
      undefined,
    );
    try {
      const necessary = JSON.stringify(packages.map((entry) => ({ github: entry })));
      await assert.rejects(
        prepareWindowsBootstrap(async () => `necessary: ${necessary}\n`),
        error,
      );
      assert.equal(install.mock.calls.length, 0);
    } finally {
      install.mockRestore();
    }
  },
);

test("relaunches the same installer with gsudo after the necessary entries and before any profile install", async () => {
  const stopped = new Error("parent process exited");
  const fixture = userProfileFixture();
  const install = spyOn(githubReleaseInstaller, "installGitHubPackage").mockResolvedValue(
    undefined,
  );
  const check = spyOn(Bun, "spawnSync").mockImplementation((args) => {
    assert.deepEqual(args, elevationCheck);
    return { exitCode: 1 } as ReturnType<typeof Bun.spawnSync>;
  });
  const relaunch = spyOn(Bun, "spawn").mockImplementation((args) => {
    assert.deepEqual(args, [gsudo, "-d", process.execPath, join(import.meta.dir, "windows.ts")]);
    return { exited: Promise.resolve(7) } as ReturnType<typeof Bun.spawn>;
  });
  const exit = spyOn(process, "exit").mockImplementation((code) => {
    assert.equal(code, 7);
    throw stopped;
  });
  try {
    await assert.rejects(installWindows("dev"), stopped);
    assert.deepEqual(
      install.mock.calls.map(([packageConfig]) => packageConfig.repo),
      ["casey/just", "gerardog/gsudo"],
    );
    assert.equal(check.mock.calls.length, 1);
    assert.equal(relaunch.mock.calls.length, 1);
  } finally {
    exit.mockRestore();
    relaunch.mockRestore();
    install.mockRestore();
    check.mockRestore();
    fixture.restore();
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
      elevationCheck,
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
  - custom: camoufox
  - npm: "@playwright/cli@0.1.22"
  - winget: Test.DevOnly
personal:
  - npm: not-selected
`);
  try {
    fixture.packageExe("test", "test.exe");
    const { commands, lookups, errors } = await fixture.run("work", "camoufox", "playwright");
    const camoufoxCommand = commands[3]!;
    assert.deepEqual(camoufoxCommand.slice(0, camoufoxDownload.length), camoufoxDownload);
    assert.deepEqual(commands, [
      elevationCheck,
      wingetInstall("Test.DevOnly Test.WorkOnly"),
      refreshPath,
      camoufoxCommand,
      playwrightInstall,
      [...npmInstall, "cli-tool"],
    ]);
    assert.deepEqual(lookups, [
      { executable: "openserp", after: playwrightInstall, path: "machine;user" },
    ]);
    assert.deepEqual(errors, [
      `camoufox install failed: command failed with exit code 1: ${camoufoxCommand.join(" ")}`,
      `command failed with exit code 1: ${playwrightInstall.join(" ")}`,
    ]);
    assert.equal(existsSync(fixture.desktopShortcut), false);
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
    assert.deepEqual(commands, [elevationCheck, refreshPath, [...npmInstall, "last"]]);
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

function browserFixture(application: string) {
  const appData = mkdtempSync(join(tmpdir(), "camoufox-installer-test-"));
  const browser = join(appData, "Programs", "Camoufox");
  mkdirSync(browser, { recursive: true });
  const executable = join(browser, "camoufox.exe");
  const versionFile = join(browser, "version.json");
  writeFileSync(executable, "installed browser");
  writeFileSync(join(browser, "application.ini"), application);
  return {
    appData,
    browser,
    executable,
    versionFile,
    dispose: () => rmSync(appData, { recursive: true }),
  };
}

test("repairs the metadata without replacing the installed Camoufox", async () => {
  const fixture = browserFixture("[App]\r\nName=Camoufox\r\nVersion=158.0.1-beta.41\r\n");
  try {
    await installCamoufox(fixture.appData);
    assert.deepEqual(JSON.parse(readFileSync(fixture.versionFile, "utf8")), {
      version: "158.0.1",
      release: "beta.41",
    });
    assert.equal(readFileSync(fixture.executable, "utf8"), "installed browser");
  } finally {
    fixture.dispose();
  }
});

test("leaves an existing version file intact", async () => {
  const fixture = browserFixture("[App]\nVersion=158.0.1-beta.41\n");
  const existing = '{"version":"158.0.1","release":"beta.41"}';
  try {
    writeFileSync(fixture.versionFile, existing);
    await installCamoufox(fixture.appData);
    assert.equal(readFileSync(fixture.versionFile, "utf8"), existing);
  } finally {
    fixture.dispose();
  }
});

test("can retry after failing to publish the version file", async () => {
  const fixture = browserFixture("[App]\nVersion=158.0.1-beta.41\n");
  try {
    const publish = spyOn(fs, "linkSync").mockImplementation(() => {
      throw new Error("Could not publish version file");
    });
    try {
      await assert.rejects(installCamoufox(fixture.appData), /Could not publish version file/);
      assert.deepEqual(readdirSync(fixture.browser).sort(), ["application.ini", "camoufox.exe"]);
    } finally {
      publish.mockRestore();
    }
    await installCamoufox(fixture.appData);
    assert.ok(existsSync(fixture.versionFile));
  } finally {
    fixture.dispose();
  }
});

test("rejects a version outside the App section instead of inventing one", async () => {
  const fixture = browserFixture("[App]\n[Other]\nVersion=158.0.1-beta.41\n");
  try {
    await assert.rejects(installCamoufox(fixture.appData), /Invalid Camoufox version/);
    assert.equal(existsSync(fixture.versionFile), false);
  } finally {
    fixture.dispose();
  }
});

test("keeps a different installed Camoufox without writing metadata", async () => {
  const fixture = browserFixture("[App]\nVersion=159.0-beta.42\n");
  try {
    await assert.rejects(
      installCamoufox(fixture.appData),
      /Expected Camoufox 158\.0\.1-beta\.41, found 159\.0-beta\.42/,
    );
    assert.equal(existsSync(fixture.versionFile), false);
    assert.equal(readFileSync(fixture.executable, "utf8"), "installed browser");
  } finally {
    fixture.dispose();
  }
});

test("rejects metadata that conflicts with the installed version without overwriting it", async () => {
  const fixture = browserFixture("[App]\nVersion=158.0.1-beta.41\n");
  const installed = '{"version":"159.0","release":"beta.42"}';
  try {
    writeFileSync(fixture.versionFile, installed);
    await assert.rejects(
      installCamoufox(fixture.appData),
      /Expected Camoufox .* in .*version\.json/,
    );
    assert.equal(readFileSync(fixture.versionFile, "utf8"), installed);
  } finally {
    fixture.dispose();
  }
});

test("requests and installs the exact Windows Camoufox release", async () => {
  const appData = mkdtempSync(join(tmpdir(), "camoufox-new-install-test-"));
  const commands: string[][] = [];
  const spawn = spyOn(Bun, "spawnSync").mockImplementation((args) => {
    assert.ok(Array.isArray(args));
    commands.push(args);
    if (args[0] === "tar.exe") {
      const browser = args[4]!;
      writeFileSync(join(browser, "camoufox.exe"), "fixture browser");
      writeFileSync(join(browser, "application.ini"), "[App]\nVersion=158.0.1-beta.41\n");
    }
    return { exitCode: 0 } as ReturnType<typeof Bun.spawnSync>;
  });
  try {
    await installCamoufox(appData);
    assert.equal(commands.length, 2);
    const archive = commands[0]?.at(-1);
    assert.ok(archive?.endsWith("camoufox.zip"));
    assert.deepEqual(commands[0], [...camoufoxDownload, "--output", archive]);
    assert.deepEqual(commands[1], [
      "tar.exe",
      "-xf",
      archive,
      "-C",
      join(dirname(archive!), "browser"),
    ]);
    const browser = join(appData, "Programs", "Camoufox");
    assert.equal(readFileSync(join(browser, "camoufox.exe"), "utf8"), "fixture browser");
    assert.deepEqual(JSON.parse(readFileSync(join(browser, "version.json"), "utf8")), {
      version: "158.0.1",
      release: "beta.41",
    });
  } finally {
    spawn.mockRestore();
    rmSync(appData, { recursive: true });
  }
});
