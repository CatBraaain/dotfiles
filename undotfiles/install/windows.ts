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
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { markingPath, readInstallProfile, type InstallProfile } from "./marking.ts";
import { PI_LAUNCHER_NAME, PI_PACKAGE } from "./windows-pi.ts";

type WingetPackage = { key: "winget"; id: string; args: readonly string[] };
type ScoopPackage = { key: "scoop"; name: string };
type CustomInstaller = { install: () => void | Promise<void>; required?: true };
type InstallEntry =
  | WingetPackage
  | ScoopPackage
  | { key: "bun"; name: string }
  | { key: "uv"; name: string; spec: string }
  | { key: "run"; command: string }
  | ({ key: "custom"; name: string } & CustomInstaller);
type ScoopCommandBuilder = (args: readonly string[]) => string[];

const configPath = join(import.meta.dir, "windows.install.yaml");
const scoopTemplateDir = join(import.meta.dir, "scoop", "templates");
const bunExe = "bun.exe";
const gsudoExe = "gsudo.exe";
const scoopCmd = "scoop.cmd";
const scoopManifestFile = "scoop-manifest.json";
const scoopInstallInfoFile = "scoop-install.json";
const scoopBuckets = ["extras", "sysinternals"] as const;
const profiles = ["dev", "work", "personal"] as const;
const scoopAppName = /^[a-z0-9][a-z0-9._-]*$/i;
const wingetPackageId = /^[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_-]*)+$/i;
const wingetVersion = /^[a-z0-9][a-z0-9.+_-]*$/i;
const bunPackageSpec =
  /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})?$/;
const bunArchiveSuffix = /\.(?:tgz|tar\.gz|tar)$/;
const uvName = "[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?";
const uvGitSource = String.raw`git\+https://[a-z0-9.-]+/[a-z0-9_-]+/[a-z0-9_-][a-z0-9._-]*`;
const uvPackageSpec = new RegExp(
  String.raw`^(${uvName})(?:\[${uvName}(?:,${uvName})*\])?(?: @ ${uvGitSource})?$`,
  "i",
);
const wingetVersionFlag = "--version";
const windowsExitCodeMask = 0xff;
const wingetUpToDateExitCodes = [0x2b, 0x61];
const customInstallers = new Map<string, CustomInstaller>([
  ["bun", { install: upgradeBun }],
  ["pi", { install: installPi, required: true }],
  ["playwright-chromium", { install: installPlaywrightChromium }],
  ["vite-plus", { install: installVitePlus }],
  ["rustdesk", { install: installRustDesk }],
]);

async function main(): Promise<void> {
  const profile = await readInstallProfile(() => Bun.file(markingPath).text());
  await installWindows(profile);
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
  bucketDir = join(import.meta.dir, "scoop", "bucket"),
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
  installWingetPackages(entries.filter((entry) => entry.key === "winget"));
  refreshProcessPath();
  installAndUpdateScoopApps(scoopAppNames(entries), bucketDir);
  await installInOrder(entries.filter((entry) => entry.key !== "winget" && entry.key !== "scoop"));

  if (profile === "dev") return;
  removeDesktopShortcuts(desktop);
  linkWingetPackageExes();
}

async function installInOrder(
  entries: readonly Exclude<InstallEntry, WingetPackage | ScoopPackage>[],
): Promise<void> {
  for (const entry of entries) {
    switch (entry.key) {
      case "bun":
        installBunPackage(entry.name);
        break;
      case "run":
        runUserPowerShell(entry.command);
        break;
      case "uv":
      case "custom":
        try {
          if (entry.key === "uv") runUserScoopShim("uv.exe", ["tool", "install", "-q", entry.spec]);
          else await entry.install();
        } catch (error) {
          if (entry.key === "custom" && entry.required) throw error;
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

function installAndUpdateScoopApps(apps: readonly string[], bucketDir: string): void {
  if (!apps.length) return;
  const runningApps = runningScoopApps();
  const targets = resolveScoopTargets(apps, bucketDir);
  const updates: string[] = [];
  for (const app of apps) {
    const target = targets.get(app);
    if (!target) continue;
    if (!isScoopAppInstalled(app)) {
      runScoopAllowingFailure(userScoopCommand(["install", target.source]));
      if (target.version) continue;
    } else if (target.version) {
      try {
        const installed = readScoopManifest(join(scoopAppCurrentDir(app), scoopManifestFile));
        if (installed?.version === target.version) continue;
      } catch (error) {
        console.error(`Skipping ${app}: ${message(error)}`);
        continue;
      }
    }
    updates.push(app);
  }
  updateScoopAppsSkippingRunning(updates, runningApps, userScoopCommand);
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

type ScoopTarget = { source: string; version?: string };
type ScoopManifest = {
  version?: unknown;
  architecture?: { "64bit"?: { url?: unknown; hash?: unknown } };
};

function resolveScoopTargets(apps: readonly string[], bucketDir: string): Map<string, ScoopTarget> {
  const targets = new Map<string, ScoopTarget>();
  const templates = new Map<string, string>();
  for (const app of apps) {
    const template = join(scoopTemplateDir, `${app}.json`);
    if (existsSync(template)) templates.set(app, template);
    else targets.set(app, { source: app });
  }
  if (!templates.size) return targets;

  mkdirSync(bucketDir, { recursive: true });
  const stage = mkdtempSync(join(bucketDir, "checkver-"));
  try {
    const cachedVersions = new Map<string, string>();
    for (const [app, templatePath] of templates) {
      try {
        const template = JSON.parse(readFileSync(templatePath, "utf8"));
        const version = cachedScoopVersion(join(bucketDir, `${app}.json`), template);
        if (version) cachedVersions.set(app, version);
        const manifest = {
          ...template,
          version: version ?? "0",
          architecture: { "64bit": { url: "pending", hash: "pending" } },
        };
        writeFileSync(join(stage, `${app}.json`), JSON.stringify(manifest));
      } catch (error) {
        console.error(`Skipping ${app}: ${message(error)}`);
        templates.delete(app);
      }
    }
    if (!templates.size) return targets;
    const unchanged = runCheckver(stage, cachedVersions);
    for (const app of templates.keys()) {
      const staged = join(stage, `${app}.json`);
      const target = join(bucketDir, `${app}.json`);
      try {
        const cachedVersion = unchanged.get(app);
        if (cachedVersion) {
          targets.set(app, { source: target, version: cachedVersion });
          continue;
        }
        const version = resolvedScoopRelease(readScoopManifest(staged))?.version;
        if (!version) throw new Error("checkver did not resolve the manifest");
        renameSync(staged, target);
        targets.set(app, { source: target, version });
      } catch (error) {
        console.error(`Skipping ${app}: ${message(error)}`);
      }
    }
  } catch (error) {
    console.error(`Failed to prepare local Scoop manifests: ${message(error)}`);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return targets;
}

function cachedScoopVersion(
  path: string,
  template: { autoupdate: { architecture: { "64bit": { url: string } } } },
): string | undefined {
  const cached = readScoopManifest(path);
  const release = resolvedScoopRelease(cached);
  if (!release) return undefined;
  const { version, hash } = release;
  const url = template.autoupdate.architecture["64bit"].url.replace("$version", version);
  const expected = { ...template, version, architecture: { "64bit": { url, hash } } };
  return isDeepStrictEqual(cached, expected) ? version : undefined;
}

function readScoopManifest(path: string): ScoopManifest | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw error;
  }
}

function resolvedScoopRelease(manifest: ScoopManifest | undefined) {
  const arch = manifest?.architecture?.["64bit"];
  if (
    typeof manifest?.version !== "string" ||
    !manifest.version ||
    manifest.version === "0" ||
    typeof arch?.url !== "string" ||
    !arch.url.startsWith("https://") ||
    typeof arch.hash !== "string" ||
    !/^[a-f0-9]{64}$/i.test(arch.hash)
  )
    return undefined;
  return { version: manifest.version, hash: arch.hash };
}

function runCheckver(stage: string, cachedVersions: ReadonlyMap<string, string>) {
  const command = userCommand(
    "powershell",
    "-NoProfile",
    "-File",
    join(scoopAppCurrentDir("scoop"), "bin", "checkver.ps1"),
    "-Dir",
    stage,
    "-Update",
  );
  const result = Bun.spawnSync(command, {
    cwd: cmdWorkingDirectory(),
    stdout: "pipe",
    stderr: "inherit",
  });
  const unchanged = new Map<string, string>();
  for (const line of result.stdout.toString().split(/\r?\n/)) {
    const app = line.split(":", 1)[0]!;
    const version = cachedVersions.get(app);
    if (version && line === `${app}: ${version}`) unchanged.set(app, version);
    else if (line) console.log(line);
  }
  if (result.exitCode !== 0)
    throw new Error(`command failed with exit code ${result.exitCode}: ${command.join(" ")}`);
  return unchanged;
}

function directScoopCommand(args: readonly string[]): string[] {
  return ["cmd", "/c", scoopShimExecutable(scoopCmd), ...args];
}

function userScoopCommand(args: readonly string[]): string[] {
  return userCommand(...directScoopCommand(args));
}

function userCommand(...args: string[]): string[] {
  return [gsudoExecutable(), "-i", "Medium", "-d", ...args];
}

function gsudoExecutable(): string {
  return join(scoopAppCurrentDir("gsudo"), gsudoExe);
}

function scoopShimExecutable(name: string): string {
  return join(homedir(), "scoop", "shims", name);
}

function isScoopAppInstalled(app: string): boolean {
  const currentDir = scoopAppCurrentDir(app);
  return (
    existsSync(join(currentDir, scoopManifestFile)) &&
    existsSync(join(currentDir, scoopInstallInfoFile))
  );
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
  return rawEntries.map((entry: unknown, position) => parseInstallEntry(entry, list, position));
}

function parseInstallEntry(rawEntry: unknown, list: string, position: number): InstallEntry {
  const label = `windows.install.yaml ${list} entry ${position + 1}`;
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
    case "bun":
      if (!isBunPackageSpec(value))
        throw new Error(`${label} has an invalid bun package name or version`);
      return { key, name: value };
    case "uv": {
      const match = typeof value === "string" ? uvPackageSpec.exec(value) : null;
      if (!match) throw new Error(`${label} has an invalid uv package spec`);
      return { key, name: match[1]!, spec: match[0] };
    }
    case "run":
      if (list === "necessary") throw new Error(`${label} cannot use run`);
      if (typeof value !== "string" || !value.trim())
        throw new Error(`${label} run must be a non-blank string`);
      return { key, command: value };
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

function isBunPackageSpec(spec: unknown): spec is string {
  if (typeof spec !== "string") return false;
  const name = bunPackageSpec.exec(spec)?.[1];
  return name !== undefined && (name.startsWith("@") || !bunArchiveSuffix.test(name));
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

function installBunPackage(name: string): void {
  try {
    run([process.execPath, "add", "-g", "--silent", name], { cwd: cmdWorkingDirectory() });
  } catch (error) {
    console.error(message(error));
  }
}

function installPi(): void {
  run(
    userCommand(
      process.execPath,
      "-e",
      "(await import(process.argv[1])).installPiAsUser()",
      import.meta.path,
    ),
  );
}

export function installPiAsUser(): void {
  if (isElevated()) throw new Error("Cannot install pi with administrator privileges");
  const nodeDir = scoopAppCurrentDir("nodejs-lts");
  const npm = [
    join(nodeDir, "node.exe"),
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const cwd = cmdWorkingDirectory();
  run([...npm, "install", "-g", "--ignore-scripts", PI_PACKAGE], { cwd });
  const prefix = output([...npm, "prefix", "--global"], { cwd });
  if (
    !isAbsolute(prefix) ||
    /[\r\n]/.test(prefix) ||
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

function installPlaywrightChromium(): void {
  const browserEnv = {
    PLAYWRIGHT_BROWSERS_PATH: join(localAppData(), "ms-playwright"),
    PLAYWRIGHT_SKIP_BROWSER_GC: "1",
  };
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !Object.hasOwn(browserEnv, name.toUpperCase())),
  );
  runUserScoopShim("uvx.exe", ["playwright", "install", "chrome-for-testing", "--no-shell"], {
    ...inheritedEnv,
    ...browserEnv,
  });
}

function installVitePlus(): void {
  const command = userPowerShellCommand("$env:CI = 'true'; irm https://vite.plus/ps1 | iex");
  run(command, { cwd: cmdWorkingDirectory() });
}

function userPowerShellCommand(command: string): string[] {
  return userCommand("pwsh", "-NoProfile", "-Command", command);
}

function runUserPowerShell(command: string): void {
  try {
    const exitCode = runInheritingIO(userPowerShellCommand(command), {
      cwd: cmdWorkingDirectory(),
    });
    if (exitCode !== 0) console.error(`command failed with exit code ${exitCode}: ${command}`);
  } catch (error) {
    console.error(`failed to run ${command}: ${message(error)}`);
  }
}

function runUserScoopShim(name: string, args: readonly string[], env?: NodeJS.ProcessEnv): void {
  run(userCommand(scoopShimExecutable(name), ...args), {
    cwd: cmdWorkingDirectory(),
    env,
  });
}

function cmdWorkingDirectory(): string | undefined {
  return process.cwd().startsWith("\\\\") ? process.env.SystemRoot : undefined;
}

function refreshProcessPath(): void {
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
  const installedVersion = rustDeskRegistryVersion();
  const releaseWithoutBuild = installedVersion.match(/^(\d+\.\d+\.\d+)\.\d+$/)?.[1];
  if (installedVersion === tag || releaseWithoutBuild === tag) return;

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
      "'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*',",
      "'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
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
