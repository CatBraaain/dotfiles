// Windows bootstrap installer: installs apps with Scoop and winget and cleans
// up desktop shortcuts and WinGet package links.
//
// Usage: bun windows.ts. The profile comes from the INSTALL_PROFILE marking
// in the repository root .env.
//
// Assumes bun, Scoop, gsudo, and just are already installed by setup.ps1.
// Requires Administrator. When not elevated, the script updates necessary
// entries (bun, gsudo, just), then relaunches itself via gsudo (one UAC
// prompt); `gsudo status IsElevated` exits with 0 once elevated, so the
// relaunch happens at most once.

import { mkdtemp } from "node:fs/promises";
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, win32 } from "node:path";
import { markingPath, readInstallProfile, type InstallProfile } from "./marking.ts";
import { PI_LAUNCHER_NAME, PI_PACKAGE } from "./windows-pi.ts";

type WingetPackage = { key: "winget"; id: string; args: readonly string[] };
type ScoopPackage = { key: "scoop"; name: string };
type CustomInstaller = { install: () => void | Promise<void>; required?: true };
type InstallEntry =
  | WingetPackage
  | ScoopPackage
  | { key: "npm"; name: string }
  | ({ key: "custom"; name: string } & CustomInstaller);
type ScoopCommandBuilder = (args: readonly string[]) => string[];

const configPath = join(import.meta.dir, "windows.install.yaml");
const customScoopBucketDir = join(import.meta.dir, "scoop", "bucket");
const bunExe = "bun.exe";
const gsudoExe = "gsudo.exe";
const scoopCmd = "scoop.cmd";
const scoopBuckets = ["extras", "sysinternals"] as const;
const profiles = ["dev", "work", "personal"] as const;
const scoopAppName = /^[a-z0-9][a-z0-9._-]*$/i;
const wingetPackageId = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/i;
const wingetVersion = /^[a-z0-9][a-z0-9.+_-]*$/i;
const npmPackageSpec =
  /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})?$/;
const npmArchiveSuffix = /\.(?:tgz|tar\.gz|tar)$/;
const wingetVersionFlag = "--version";
const windowsExitCodeMask = 0xff;
const wingetUpToDateExitCodes = [0x2b, 0x61];
const uvToolEnvVars = new Set(["UV_TOOL_DIR", "UV_TOOL_BIN_DIR"]);
const wingetMigrationIds = new Map<string, string>([
  ["microsoft-coreutils", "Microsoft.coreutils"],
  ["autologon", "Microsoft.Sysinternals.Autologon"],
  ["easy-context-menu", "sordum.EasyContextMenu"],
  ["imageglass", "DuongDieuPhap.ImageGlass.MSI"],
  ["mpc-be", "MPC-BE.MPC-BE"],
  ["losslesscut", "ch.LosslessCut"],
  ["gimp", "GIMP.GIMP.3"],
  ["shotcut", "Meltytech.Shotcut"],
  ["unigetui", "Devolutions.UniGetUI"],
]);
const customInstallers = new Map<string, CustomInstaller>([
  ["bun", { install: upgradeBun }],
  ["openserp", { install: installOpenSerp }],
  ["pi", { install: installPi, required: true }],
  ["playwright-chromium", { install: installPlaywrightChromium }],
  ["rustdesk", { install: installRustDesk }],
  ["trafilatura", { install: installTrafilatura }],
]);

async function main(): Promise<void> {
  if (process.argv[2] === "--cleanup-legacy-github") {
    if (process.argv.length > 3) {
      throw new Error("Usage: bun undotfiles/install/windows.ts --cleanup-legacy-github");
    }
    cleanupLegacyGitHub();
    return;
  }
  const profile = await readInstallProfile(() => Bun.file(markingPath).text());
  await installWindows(profile);
}

export function cleanupLegacyGitHub(userHome = homedir()): void {
  const storeDir = join(userHome, ".local", "opt", "github");
  const cacheDir = join(userHome, ".cache", "dotfiles", "github-releases");
  const userBinDir = join(userHome, ".local", "bin");

  const hasStore = lstatSync(storeDir, { throwIfNoEntry: false })?.isDirectory() ?? false;
  const hasCache = lstatSync(cacheDir, { throwIfNoEntry: false })?.isDirectory() ?? false;

  if (hasStore) {
    removeLegacyGitHubLinks(userBinDir, storeDir);
    rmSync(storeDir, { recursive: true, force: true });
    console.log(`Removed directory: ${storeDir}`);
  }
  if (hasCache) {
    rmSync(cacheDir, { recursive: true, force: true });
    console.log(`Removed directory: ${cacheDir}`);
  }
  if (!hasStore && !hasCache) {
    console.log("No legacy GitHub installer files found.");
  }
}

function removeLegacyGitHubLinks(userBinDir: string, storeDir: string): void {
  if (!lstatSync(userBinDir, { throwIfNoEntry: false })?.isDirectory()) return;
  const storeIdentities = collectStoreFileIdentities(storeDir);
  if (!storeIdentities.size) return;

  for (const name of readdirSync(userBinDir).sort()) {
    const entryPath = join(userBinDir, name);
    const stat = lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
    const identity = stat ? fileIdentityFromStat(stat) : undefined;
    if (!identity || !storeIdentities.has(identity)) continue;
    unlinkSync(entryPath);
    console.log(`Removed hardlink: ${entryPath}`);
  }
}

function collectStoreFileIdentities(directory: string): Set<string> {
  const identities = new Set<string>();
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    for (const name of readdirSync(current)) {
      const entryPath = join(current, name);
      const stat = lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
      if (!stat) continue;
      if (stat.isDirectory()) {
        pending.push(entryPath);
      } else {
        const identity = fileIdentityFromStat(stat);
        if (identity) identities.add(identity);
      }
    }
  }
  return identities;
}

function fileIdentityFromStat(stat: {
  isFile: () => boolean;
  dev: bigint;
  ino: bigint;
}): string | undefined {
  if (!stat.isFile() || stat.ino === 0n) return undefined;
  return `${stat.dev}:${stat.ino}`;
}

function upgradeBun(): void {
  const nativeBun = nativeBunExe();
  if (normalizePathEntry(process.execPath) !== normalizePathEntry(nativeBun)) return;
  // bun upgrade renames the running bun.exe to bun.exe.outdated, which stays locked until exit
  // https://github.com/oven-sh/bun/blob/main/src/runtime/cli/upgrade_command.rs
  try {
    rmSync(`${nativeBun}.outdated`, { force: true });
  } catch {}
  run([nativeBun, "upgrade"]);
}

function nativeBunExe(): string {
  const bunInstallDir = process.env.BUN_INSTALL ?? join(windowsUserHome(), ".bun");
  return join(bunInstallDir, "bin", bunExe);
}

function windowsUserHome(): string {
  const userHome = process.env.USERPROFILE;
  if (!userHome || !isAbsolute(userHome)) {
    throw new Error("environment variable USERPROFILE must be an absolute path");
  }
  return userHome;
}

export async function installWindows(
  profile: InstallProfile,
  desktop = join(homedir(), "Desktop"),
  readConfig = () => Bun.file(configPath).text(),
): Promise<void> {
  const { necessary, entries } = parseInstallEntries(await readConfig(), profile);
  if (process.env.Path !== undefined) {
    process.env.Path = withoutUserWritableDirs(process.env.Path);
  }
  if (!isElevated()) {
    await installInOrder(necessary.filter((entry) => entry.key === "custom"));
    updateNonRunningScoopApps(scoopAppNames(necessary), directScoopCommand);
    await selfElevate();
  }

  ensureScoopBuckets();
  uninstallMigratedWingetPackages(scoopAppNames(entries));
  installWingetPackages(entries.filter((entry) => entry.key === "winget"));
  refreshProcessPath();
  installAndUpdateScoopApps(scoopAppNames(entries));
  await installInOrder(
    entries.filter((entry) => entry.key !== "winget" && entry.key !== "scoop"),
  );

  if (profile === "dev") return;
  removeDesktopShortcuts(desktop);
  linkWingetPackageExes();
}

async function installInOrder(
  entries: readonly Exclude<InstallEntry, WingetPackage | ScoopPackage>[],
): Promise<void> {
  for (const entry of entries) {
    switch (entry.key) {
      case "npm":
        installNpmPackage(entry.name);
        break;
      case "custom":
        try {
          await entry.install();
        } catch (error) {
          if (entry.required) throw error;
          console.error(`${entry.name} install failed: ${message(error)}`);
        }
        break;
      default: {
        const unexpected: never = entry;
        throw new Error(`Unexpected install entry: ${String(unexpected)}`);
      }
    }
  }
}

function selfElevate(): Promise<never> {
  const proc = Bun.spawn([gsudoExecutable(), "-d", process.execPath, import.meta.path], {
    env: process.env,
    stdio: ["inherit", "inherit", "inherit"],
  });
  return proc.exited.then((code) => process.exit(code ?? 1));
}

function ensureScoopBuckets(): void {
  for (const bucket of scoopBuckets) {
    if (existsSync(scoopBucketDir(bucket))) continue;
    runScoopAllowingFailure(userScoopCommand(["bucket", "add", bucket]));
  }
}

function uninstallMigratedWingetPackages(scoopApps: readonly string[]): void {
  for (const app of scoopApps) {
    const wingetId = wingetMigrationIds.get(app.toLowerCase());
    if (!wingetId || isScoopAppInstalled(app)) continue;
    runAllowingFailure(["winget", "uninstall", "--id", wingetId, "--exact"]);
  }
}

function installAndUpdateScoopApps(apps: readonly string[]): void {
  if (!apps.length) return;
  const runningApps = runningScoopApps();
  const uninstalledApps = apps.filter((app) => !isScoopAppInstalled(app));
  for (const app of uninstalledApps) {
    runScoopAllowingFailure(userScoopCommand(["install", scoopInstallTarget(app)]));
  }
  updateScoopAppsSkippingRunning(apps, runningApps, userScoopCommand);
}

function updateNonRunningScoopApps(
  apps: readonly string[],
  buildCommand: ScoopCommandBuilder,
): void {
  if (!apps.length) return;
  updateScoopAppsSkippingRunning(apps, runningScoopApps(), buildCommand);
}

function updateScoopAppsSkippingRunning(
  apps: readonly string[],
  runningApps: ReadonlySet<string>,
  buildCommand: ScoopCommandBuilder,
): void {
  const skippedApps = apps.filter((app) => runningApps.has(app.toLowerCase()));
  for (const app of skippedApps) {
    console.log(`${app} is running. Skipping its update.`);
  }
  const updatableApps = apps.filter((app) => !runningApps.has(app.toLowerCase()));
  updateScoopApps(updatableApps, buildCommand);
}

function runningScoopApps(): Set<string> {
  const appsDir = win32.join(homedir(), "scoop", "apps");
  const escapedAppsDir = appsDir.replaceAll("'", "''");
  const script = `Get-Process | Where-Object { $_.Path -like '${escapedAppsDir}\\*' } | Select-Object -ExpandProperty Path`;
  const processPaths = output(["powershell", "-NoProfile", "-Command", script]);
  const runningApps = new Set<string>();
  for (const line of processPaths.split(/\r?\n/)) {
    const processPath = line.trim();
    if (!processPath) continue;
    const relativePath = win32.relative(appsDir, processPath);
    const isOutsideAppsDir =
      !relativePath ||
      relativePath === ".." ||
      relativePath.startsWith(`..${win32.sep}`) ||
      win32.isAbsolute(relativePath);
    if (isOutsideAppsDir) continue;
    const segments = relativePath.split(win32.sep);
    if (segments.length < 2) continue;
    const app = segments[0];
    if (app) runningApps.add(app.toLowerCase());
  }
  return runningApps;
}

function updateScoopApps(apps: readonly string[], buildCommand: ScoopCommandBuilder): void {
  if (!apps.length) return;
  if (apps.length === 1) {
    runScoopAllowingFailure(buildCommand(["update", apps[0]!]));
    return;
  }
  const exitCode = runScoop(buildCommand(["update", ...apps]));
  if (exitCode === 0) return;
  for (const app of apps) {
    runScoopAllowingFailure(buildCommand(["update", app]));
  }
}

function runScoop(command: readonly string[]): number | null {
  return runInheritingIO(command, { cwd: cmdWorkingDirectory() });
}

function runScoopAllowingFailure(command: readonly string[]): void {
  const exitCode = runScoop(command);
  if (exitCode !== 0) {
    console.error(`command failed with exit code ${exitCode}: ${command.join(" ")}`);
  }
}

function scoopAppNames(entries: readonly InstallEntry[]): string[] {
  return entries.filter((entry) => entry.key === "scoop").map((entry) => entry.name);
}

function scoopInstallTarget(app: string): string {
  const manifestPath = join(customScoopBucketDir, `${app}.json`);
  return existsSync(manifestPath) ? manifestPath : app;
}

function directScoopCommand(args: readonly string[]): string[] {
  return ["cmd", "/c", scoopShimExecutable(scoopCmd), ...args];
}

function userScoopCommand(args: readonly string[]): string[] {
  return [gsudoExecutable(), "-i", "Medium", "-d", ...directScoopCommand(args)];
}

function gsudoExecutable(): string {
  return join(scoopAppCurrentDir("gsudo"), gsudoExe);
}

function scoopShimExecutable(name: string): string {
  return join(homedir(), "scoop", "shims", name);
}

function isScoopAppInstalled(app: string): boolean {
  return existsSync(scoopAppCurrentDir(app));
}

function scoopAppCurrentDir(app: string): string {
  return join(homedir(), "scoop", "apps", app, "current");
}

function scoopBucketDir(bucket: string): string {
  return join(homedir(), "scoop", "buckets", bucket);
}

function parseInstallEntries(
  source: string,
  profile: InstallProfile,
): { necessary: InstallEntry[]; entries: InstallEntry[] } {
  const config = parseInstallConfig(source);
  const necessary = parseNecessary(config);
  const lastProfile = profiles.indexOf(profile);
  const entries = profiles
    .map((name) => parseEntryList(config[name], name))
    .slice(0, lastProfile + 1)
    .flat();
  return { necessary, entries };
}

function parseInstallConfig(source: string): Record<string, unknown> {
  if (typeof Bun.YAML?.parse !== "function") {
    throw new Error("Bun 1.2.21 or later is required to read windows.install.yaml.");
  }
  const config: unknown = Bun.YAML.parse(source);
  if (!isConfigMap(config)) throw new Error("windows.install.yaml must be a map");
  for (const key of Object.keys(config)) {
    if (key !== "necessary" && !profiles.some((name) => name === key))
      throw new Error(`Unknown windows.install.yaml profile: ${key}`);
  }
  return config;
}

function parseNecessary(config: Record<string, unknown>): InstallEntry[] {
  return config.necessary === undefined ? [] : parseEntryList(config.necessary, "necessary");
}

function parseEntryList(rawEntries: unknown, list: string): InstallEntry[] {
  if (!Array.isArray(rawEntries)) throw new Error(`windows.install.yaml ${list} must be a list`);
  return rawEntries.map((entry: unknown, position) =>
    parseInstallEntry(entry, `windows.install.yaml ${list} entry ${position + 1}`),
  );
}

function parseInstallEntry(rawEntry: unknown, label: string): InstallEntry {
  if (!isConfigMap(rawEntry)) throw new Error(`${label} must be a map`);
  const pairs = Object.entries(rawEntry);
  const pair = pairs[0];
  if (pairs.length !== 1 || !pair) throw new Error(`${label} must have one key`);

  const [key, value] = pair;
  switch (key) {
    case "winget":
      return parseWingetPackage(value, label);
    case "scoop":
      if (typeof value !== "string" || !scoopAppName.test(value))
        throw new Error(`${label} has an invalid Scoop app name`);
      return { key, name: value };
    case "npm":
      if (!isNpmPackageSpec(value))
        throw new Error(`${label} has an invalid npm package name or version`);
      return { key, name: value };
    case "custom": {
      if (typeof value !== "string") throw new Error(`${label} custom name must be a string`);
      const installer = customInstallers.get(value);
      if (!installer) throw new Error(`${label} has an unknown custom installer: ${value}`);
      return { key, name: value, ...installer };
    }
    default:
      throw new Error(`${label} has an unknown key: ${key}`);
  }
}

function isNpmPackageSpec(spec: unknown): spec is string {
  if (typeof spec !== "string") return false;
  const name = npmPackageSpec.exec(spec)?.[1];
  return name !== undefined && (name.startsWith("@") || !npmArchiveSuffix.test(name));
}

function parseWingetPackage(rawPackage: unknown, label: string): WingetPackage {
  if (typeof rawPackage === "string") {
    return { key: "winget", id: validateWingetId(rawPackage, label), args: [] };
  }

  if (!isConfigMap(rawPackage)) throw new Error(`${label} winget must be an id or a map`);
  for (const key of Object.keys(rawPackage)) {
    if (key !== "id" && key !== "args")
      throw new Error(`${label} winget has an unknown key: ${key}`);
  }

  const id = validateWingetId(rawPackage.id, label);
  const args = "args" in rawPackage ? parseWingetArgs(rawPackage.args, label) : [];
  return { key: "winget", id, args };
}

function validateWingetId(id: unknown, label: string): string {
  if (typeof id !== "string" || !wingetPackageId.test(id))
    throw new Error(`${label} has an invalid WinGet id`);
  return id;
}

function parseWingetArgs(rawArgs: unknown, label: string): string[] {
  if (!Array.isArray(rawArgs)) throw new Error(`${label} winget args must be an array`);

  const args: string[] = [];
  const flags = new Set<string>();
  for (let index = 0; index < rawArgs.length; index++) {
    const flag: unknown = rawArgs[index];
    if (flag !== "--silent" && flag !== "--no-upgrade" && flag !== wingetVersionFlag)
      throw new Error(`${label} has an invalid WinGet argument at position ${index + 1}`);
    if (flags.has(flag)) throw new Error(`${label} has a duplicate WinGet argument: ${flag}`);
    flags.add(flag);
    args.push(flag);
    if (flag === wingetVersionFlag) {
      const version: unknown = rawArgs[++index];
      if (typeof version !== "string" || !wingetVersion.test(version))
        throw new Error(`${label} has an invalid WinGet version`);
      args.push(version);
    }
  }
  return args;
}

function isConfigMap(input: unknown): input is Record<string, unknown> {
  return (
    input !== null && typeof input === "object" && Object.getPrototypeOf(input) === Object.prototype
  );
}

function installWingetPackages(packages: readonly WingetPackage[]): void {
  const pinnedPackages = packages.filter((entry) => entry.args.includes(wingetVersionFlag));
  for (const { id, args } of pinnedPackages) installWingetBatch([id], args);

  const batches: { ids: string[]; args: readonly string[] }[] = [];
  const unpinnedPackages = packages.filter((entry) => !entry.args.includes(wingetVersionFlag));
  for (const { id, args } of unpinnedPackages) {
    const previous = batches.at(-1);
    if (previous?.args.length === args.length && previous.args.every((arg, i) => arg === args[i])) {
      previous.ids.push(id);
    } else {
      batches.push({ ids: [id], args });
    }
  }
  for (const { ids, args } of batches) installWingetBatch(ids, args);
}

function installWingetBatch(ids: readonly string[], args: readonly string[]): void {
  runAllowingFailure(
    ["winget", "install", ...ids, ...args, "--source", "winget"],
    wingetUpToDateExitCodes,
  );
}

function installNpmPackage(name: string): void {
  try {
    runCmd(["npm", "install", "-g", "--ignore-scripts", name]);
  } catch (error) {
    console.error(message(error));
  }
}

function installPi(): void {
  runCmd(["npm", "install", "-g", "--ignore-scripts", PI_PACKAGE]);
  const prefix = output(["cmd", "/c", "npm", "prefix", "--global"], {
    cwd: cmdWorkingDirectory(),
  });
  if (
    !isAbsolute(prefix) ||
    prefix.includes("\n") ||
    (process.platform === "win32" && parse(prefix).root.length <= 1)
  ) {
    throw new Error(`Invalid npm global prefix: ${prefix}`);
  }
  const destination = join(prefix, "pi.exe");
  const dist = join(import.meta.dir, "../../dist");
  mkdirSync(dist, { recursive: true });
  const buildDir = mkdtempSync(join(dist, "windows-pi-"));
  try {
    const binary = join(buildDir, "pi.exe");
    run([
      process.execPath,
      "build",
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      join(import.meta.dir, "windows-pi.ts"),
      "--outfile",
      binary,
    ]);
    if (!readFileSync(binary).includes(PI_LAUNCHER_NAME)) {
      throw new Error(`Build did not produce the ${PI_LAUNCHER_NAME}`);
    }
    publishPiLauncher(binary, destination);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

function publishPiLauncher(binary: string, destination: string): void {
  if (!hasManagedPiLauncher(destination)) {
    copyFileSync(binary, destination, constants.COPYFILE_EXCL);
    return;
  }
  const backupDir = mkdtempSync(join(dirname(destination), ".pi-launcher-"));
  const backup = join(backupDir, "pi.exe");
  let keepBackup = false;
  try {
    renameSync(destination, backup);
    try {
      if (!hasManagedPiLauncher(backup)) throw new Error(`Cannot find ${backup}`);
      copyFileSync(binary, destination, constants.COPYFILE_EXCL);
    } catch (error) {
      try {
        if (!lstatSync(backup).isFile()) throw new Error(`Not a regular file: ${backup}`);
        copyFileSync(backup, destination, constants.COPYFILE_EXCL);
      } catch (restoreError) {
        keepBackup = true;
        throw new Error(
          `Cannot install ${destination}: ${message(error)}; cannot restore the previous file (${message(restoreError)}); backup: ${backup}`,
        );
      }
      throw error;
    }
  } finally {
    if (!keepBackup) rmSync(backupDir, { recursive: true, force: true });
  }
}

function hasManagedPiLauncher(path: string): boolean {
  const existing = lstatSync(path, { throwIfNoEntry: false });
  if (!existing) return false;
  if (!existing.isFile() || !readFileSync(path).includes(PI_LAUNCHER_NAME)) {
    throw new Error(`Keeping existing ${path}: not the ${PI_LAUNCHER_NAME}`);
  }
  return true;
}

async function installPlaywrightChromium(): Promise<void> {
  const browserEnv = {
    PLAYWRIGHT_BROWSERS_PATH: join(localAppData(), "ms-playwright"),
    PLAYWRIGHT_SKIP_BROWSER_GC: "1",
  };
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !Object.hasOwn(browserEnv, name.toUpperCase())),
  );
  runCmd(["playwright-cli", "install-browser", "chrome-for-testing", "--no-shell"], {
    ...inheritedEnv,
    ...browserEnv,
  });
}

function cmdWorkingDirectory(): string | undefined {
  return process.cwd().startsWith("\\\\") ? process.env.SystemRoot : undefined;
}

function runCmd(command: readonly string[], env?: NodeJS.ProcessEnv): void {
  run(["cmd", "/c", ...command], { cwd: cmdWorkingDirectory(), env });
}

function refreshProcessPath(): void {
  // winget updates the registry PATH, but a running process keeps the PATH
  // snapshot from its start, so npm installed above are unresolved
  // until the registry values are re-read.
  const script =
    "[Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User')";
  const combined = output(["powershell", "-NoProfile", "-Command", script]);
  if (combined) process.env.Path = withoutUserWritableDirs(combined);
}

function withoutUserWritableDirs(path: string): string {
  const userBin = normalizePathEntry(win32.join(homedir(), ".local", "bin"));
  const scoopDir = normalizePathEntry(win32.join(homedir(), "scoop"));
  const scoopPrefix = `${scoopDir}\\`;
  return path
    .split(";")
    .filter((entry) => {
      const normalized = normalizePathEntry(entry);
      const isUserWritable =
        normalized === userBin || normalized === scoopDir || normalized.startsWith(scoopPrefix);
      return !isUserWritable;
    })
    .join(";");
}

function normalizePathEntry(entry: string): string {
  return win32
    .normalize(entry.trim().replace(/^"(.*)"$/, "$1"))
    .replace(/\\+$/, "")
    .toLowerCase();
}

async function installTrafilatura(): Promise<void> {
  const uv = scoopShimExecutable("uv.exe");
  run([uv, "tool", "install", "trafilatura"]);
  run([uv, "tool", "update-shell"]);
  // Scoop's uv sets UV_TOOL_DIR/UV_TOOL_BIN_DIR to persist, leaving pre-Scoop installs shadowing PATH: https://github.com/ScoopInstaller/Main/blob/master/bucket/uv.json
  const defaultUvEnv = envWithoutUvToolOverrides();
  if (!defaultUvEnv) return;
  const defaultToolDir = output([uv, "tool", "dir"], { env: defaultUvEnv });
  if (defaultToolDir && existsSync(join(defaultToolDir, "trafilatura"))) {
    run([uv, "tool", "uninstall", "trafilatura"], { env: defaultUvEnv });
  }
}

function envWithoutUvToolOverrides(): NodeJS.ProcessEnv | undefined {
  const entries = Object.entries(process.env);
  const hasOverride = entries.some(
    ([name, value]) => uvToolEnvVars.has(name.toUpperCase()) && Boolean(value),
  );
  if (!hasOverride) return undefined;
  return Object.fromEntries(entries.filter(([name]) => !uvToolEnvVars.has(name.toUpperCase())));
}

async function installOpenSerp(): Promise<void> {
  if (Bun.which("openserp", { PATH: process.env.Path ?? "" })) return;
  const releaseArch = process.arch === "x64" ? "amd64" : process.arch;
  const directory = await mkdtemp(join(tmpdir(), "bootstrap-openserp-"));
  const archive = join(directory, "openserp.tgz");
  try {
    run([
      scoopShimExecutable("gh.exe"),
      "release",
      "download",
      "--repo",
      "karust/openserp",
      "--pattern",
      `openserp-windows-${releaseArch}-*.tgz`,
      "--output",
      archive,
    ]);
    run(["tar.exe", "-xzf", archive, "-C", directory, "openserp.exe"]);
    const linksDir = wingetLinksDir();
    mkdirSync(linksDir, { recursive: true });
    copyFileSync(
      join(directory, "openserp.exe"),
      join(linksDir, "openserp.exe"),
      constants.COPYFILE_EXCL,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const rustDeskRepo = "rustdesk/rustdesk";

// RustDesk is not on winget (removed from the community repository), so it is
// installed from the GitHub release msi instead. The installed version is
// looked up from the registry so upgrades replace the previous msi install.
async function installRustDesk(): Promise<void> {
  if (process.arch !== "x64") throw new Error("the RustDesk Windows installer supports x64 only");
  const tag = output([
    scoopShimExecutable("gh.exe"),
    "release",
    "view",
    "--repo",
    rustDeskRepo,
    "--json",
    "tagName",
    "--jq",
    ".tagName",
  ]);
  if (rustDeskRegistryVersion() === tag) return;

  const directory = await mkdtemp(join(tmpdir(), "bootstrap-rustdesk-"));
  try {
    run([
      scoopShimExecutable("gh.exe"),
      "release",
      "download",
      tag,
      "--repo",
      rustDeskRepo,
      "--pattern",
      `rustdesk-${tag}-x86_64.msi`,
      "--dir",
      directory,
    ]);
    const file = readdirSync(directory).find((name) => name.endsWith(".msi"));
    if (!file) throw new Error("RustDesk release archive is missing an msi package");
    run(["msiexec", "/i", join(directory, file), "/qn"]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function rustDeskRegistryVersion(): string {
  return output([
    "powershell",
    "-NoProfile",
    "-Command",
    [
      "Get-ItemProperty",
      "'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\*',",
      "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\*'",
      "-ErrorAction SilentlyContinue",
      "| Where-Object DisplayName -eq 'RustDesk'",
      "| Select-Object -First 1 -ExpandProperty DisplayVersion",
    ].join(" "),
  ]);
}

function removeDesktopShortcuts(desktop: string): void {
  for (const name of readdirSync(desktop)) {
    if (name.endsWith(".lnk")) rmSync(join(desktop, name), { force: true });
  }
}

function wingetLinksDir(): string {
  return join(localAppData(), "Microsoft", "WinGet", "Links");
}

function linkWingetPackageExes(): void {
  const linksDir = wingetLinksDir();
  const packagesDir = join(localAppData(), "Microsoft", "WinGet", "Packages");
  for (const relative of readdirSync(packagesDir, { recursive: true, encoding: "utf8" })) {
    if (!relative.endsWith(".exe")) continue;
    const name = basename(relative);
    if (/^bunx?\.exe$/i.test(name)) continue;
    const exePath = join(packagesDir, relative);
    const linkPath = join(linksDir, name);
    rmSync(linkPath, { force: true }); // Replace existing links (New-Item -Force).
    symlinkSync(exePath, linkPath, "file");
  }
}

function isElevated(): boolean {
  const status = Bun.spawnSync([gsudoExecutable(), "status", "IsElevated"], {
    env: process.env,
    stdout: "ignore",
    stderr: "ignore",
  });
  return status.exitCode === 0;
}

type CommandOptions = { cwd?: string; env?: NodeJS.ProcessEnv };

function run(command: readonly string[], options?: CommandOptions): void {
  const exitCode = runInheritingIO(command, options);
  if (exitCode !== 0)
    throw new Error(`command failed with exit code ${exitCode}: ${command.join(" ")}`);
}

function runAllowingFailure(
  command: readonly string[],
  toleratedExitCodes: readonly number[] = [],
): void {
  const exitCode = runInheritingIO(command);
  if (exitCode === 0) return;
  // Bun on Windows reports only the low byte of the child exit code (winget exits with HRESULTs): https://github.com/oven-sh/bun/issues/50032
  const isTolerated =
    exitCode !== null && toleratedExitCodes.includes(exitCode & windowsExitCodeMask);
  if (!isTolerated)
    console.error(`command failed with exit code ${exitCode}: ${command.join(" ")}`);
}

function runInheritingIO(command: readonly string[], options?: CommandOptions): number | null {
  return Bun.spawnSync([...command], {
    ...options,
    env: options?.env ?? process.env,
    stdout: "inherit",
    stderr: "inherit",
  }).exitCode;
}

function localAppData(): string {
  const value = process.env["LOCALAPPDATA"];
  if (!value) throw new Error("environment variable LOCALAPPDATA is not set");
  return value;
}

function output(command: readonly string[], options?: CommandOptions): string {
  const result = Bun.spawnSync([...command], {
    ...options,
    env: options?.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim() || command.join(" "));
  return result.stdout.toString().trim();
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.main) await main();
