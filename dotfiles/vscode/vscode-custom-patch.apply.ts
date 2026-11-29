import { $ } from "bun";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep, win32 } from "node:path";

const extensionId = "catbraaain.vscode-custom-patch";
const vsixPattern = /^vscode-custom-patch-(\d+\.\d+\.\d+)\.data\.vsix$/;
const windowsCodeNotFound = "VS Code CLI not found; skipping";
const windowsPowerShellPath = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
const shellIntegrationPathSuffix =
  "\\vs\\workbench\\contrib\\terminal\\common\\scripts\\shellIntegration.ps1";
type WindowsTarget = { platform: "windows"; powershell: string; fromWsl?: true };
type Target = { platform: "linux"; codeCommand: string[] } | WindowsTarget;
type Run = (argv: string[]) => Promise<string>;

async function main(): Promise<void> {
  if (process.platform !== "linux" && process.platform !== "win32") return;
  const { DOTFILES_HOME_ROOT: homeRoot, DOTFILES_DIST_DIR: distRoot } = process.env;
  const scriptPath = process.argv[1];
  if (!homeRoot || !distRoot || !scriptPath) throw new Error("apply hook paths are not set");
  const homeRelativeDir = relative(homeRoot, dirname(scriptPath));
  if (
    isAbsolute(homeRelativeDir) ||
    homeRelativeDir === ".." ||
    homeRelativeDir.startsWith(`..${sep}`)
  ) {
    throw new Error("apply hook must run from inside the home root");
  }
  const kernel =
    process.platform === "linux" ? await readFile("/proc/version", "utf8").catch(() => "") : "";
  const isWsl =
    process.platform === "linux" &&
    Boolean(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP || /microsoft/i.test(kernel));
  const targets = await selectPatchTargets(process.platform, isWsl);
  if (isWsl && !targets.some(({ platform }) => platform === "windows")) {
    console.warn("[windows] Windows PowerShell not found; skipping");
  }
  const vscodeDir = join(distRoot, homeRelativeDir);
  const results = await Promise.allSettled(
    targets.map((target) => applyCustomPatch(vscodeDir, homeRoot, target)),
  );
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length === 1) throw failures[0];
  if (failures.length > 0)
    throw new AggregateError(failures, "Could not apply VS Code custom patch");
}

export async function selectPatchTargets(
  platform: NodeJS.Platform,
  isWsl: boolean,
  path = process.env.PATH ?? "",
): Promise<Target[]> {
  if (platform === "win32") return [{ platform: "windows", powershell: "powershell.exe" }];
  if (platform !== "linux") return [];
  const targets: Target[] = [];
  const code = isWsl ? await findWslLinuxDesktopCli(path) : Bun.which("code", { PATH: path });
  if (code) {
    const codeCommand = isWsl ? ["env", "-u", "VSCODE_IPC_HOOK_CLI", code] : [code];
    targets.push({ platform: "linux", codeCommand });
  }
  if (isWsl) {
    const powershell =
      Bun.which("powershell.exe", { PATH: path }) ?? Bun.which(windowsPowerShellPath);
    if (powershell) targets.push({ platform: "windows", powershell, fromWsl: true });
  }
  return targets;
}

async function findWslLinuxDesktopCli(path: string): Promise<string | undefined> {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = Bun.which("code", { PATH: dir });
    if (!candidate) continue;
    const launcher =
      candidate === "/snap/bin/code" ? "/snap/code/current/usr/share/code/bin/code" : candidate;
    const code = await realpath(launcher).catch(() => "");
    const binDir = dirname(code);
    if (basename(code) !== "code" || basename(binDir) !== "bin") continue;
    const appHeader = await Bun.file(join(binDir, "..", "code"))
      .slice(0, 4)
      .text()
      .catch(() => "");
    if (appHeader === "\x7fELF") return candidate;
  }
}

export async function applyCustomPatch(
  vscodeDir: string,
  homeRoot: string,
  target: Target,
  run: Run = runCommand,
): Promise<void> {
  const packages = (await readdir(vscodeDir)).filter((name) => vsixPattern.test(name));
  const [fileName] = packages;
  if (!fileName || packages.length !== 1) {
    throw new Error(
      `expected one vscode-custom-patch VSIX in ${vscodeDir}, found ${packages.length}`,
    );
  }
  const version = vsixPattern.exec(fileName)?.[1];
  const vsixPath = join(vscodeDir, fileName);
  const contentHash = (await readFile(`${vsixPath}.sha256`, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(contentHash))
    throw new Error(`invalid VSIX content hash: ${vsixPath}`);

  const extensions = await listExtensions(target, run);
  if (extensions.trim() === windowsCodeNotFound) {
    console.warn(`[windows] ${windowsCodeNotFound}`);
    return;
  }
  const receiptRoot =
    target.platform === "windows" && target.fromWsl
      ? await toWslPath((await runWindows(target, "$env:USERPROFILE", run)).trimEnd(), run)
      : homeRoot;
  const receipt = join(
    receiptRoot,
    ".cache/dotfiles/vscode-extensions",
    target.platform,
    `${extensionId}.sha256`,
  );
  const installed = extensions
    .split(/\r?\n/)
    .some((entry) => entry.trim().toLowerCase() === `${extensionId}@${version}`);
  if (!installed || (await readReceipt(receipt)) !== contentHash) {
    await installExtension(target, vsixPath, run);
    await writeReceipt(receipt, contentHash);
  }
  await inject(target, vscodeDir, run);
}

function listExtensions(target: Target, run: Run): Promise<string> {
  if (target.platform === "linux")
    return run([...target.codeCommand, "--list-extensions", "--show-versions"]);
  return runWindows(
    target,
    `if (!(Get-Command code -ErrorAction SilentlyContinue)) { '${windowsCodeNotFound}'; exit 0 }; code --list-extensions --show-versions`,
    run,
  );
}

async function installExtension(target: Target, vsixPath: string, run: Run): Promise<void> {
  console.log(`[${target.platform}] install ${extensionId}`);
  if (target.platform === "linux") {
    await run([...target.codeCommand, "--install-extension", vsixPath, "--force"]);
    return;
  }
  if (!target.fromWsl && !isWindowsUncPath(vsixPath)) {
    await runWindows(target, windowsInstallCommand(powerShellLiteral(vsixPath)), run);
    return;
  }

  const windowsTempRoot = target.fromWsl
    ? (await runWindows(target, "[IO.Path]::GetTempPath()", run)).trimEnd()
    : await realpath(tmpdir());
  if (!isWindowsDrivePath(windowsTempRoot)) {
    throw new Error(`VSIX staging requires a local Windows temp directory: ${windowsTempRoot}`);
  }
  const tempRoot = target.fromWsl ? await toWslPath(windowsTempRoot, run) : windowsTempRoot;
  const stage = await mkdtemp(join(tempRoot, "dotfiles-vsix-"));
  try {
    const stagedVsix = join(stage, basename(vsixPath));
    await copyFile(vsixPath, stagedVsix);
    const windowsVsix = target.fromWsl
      ? (await run(["wslpath", "-w", stagedVsix])).trimEnd()
      : stagedVsix;
    if (!isWindowsDrivePath(windowsVsix)) {
      throw new Error(`Could not locate the staged VSIX on a Windows drive: ${windowsVsix}`);
    }
    await runWindows(target, windowsInstallCommand(powerShellLiteral(windowsVsix)), run);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function isWindowsDrivePath(path: string): boolean {
  return /^[a-z]:\\/i.test(path);
}

async function toWslPath(windowsPath: string, run: Run): Promise<string> {
  if (
    !win32.isAbsolute(windowsPath) ||
    win32.parse(windowsPath).root.length < 3 ||
    /[\r\n\0]/.test(windowsPath)
  ) {
    throw new Error(`Not an absolute Windows path: ${windowsPath}`);
  }
  const path = (await run(["wslpath", "-u", windowsPath])).trimEnd();
  if (!isAbsolute(path) || /[\r\n\0]/.test(path)) {
    throw new Error(`Could not translate Windows path into WSL: ${windowsPath}`);
  }
  return path;
}

function isWindowsUncPath(path: string): boolean {
  const normalized = win32.normalize(path);
  if (/^\\\\[?.]\\/.test(normalized)) return /^\\\\[?.]\\UNC\\/i.test(normalized);
  return normalized.startsWith("\\\\");
}

async function inject(target: Target, vscodeDir: string, run: Run): Promise<void> {
  if (target.platform === "linux") {
    const output = await run([
      process.execPath,
      join(vscodeDir, "vscode-custom-patch", "inject.data.js"),
    ]);
    if (output.length > 0) process.stdout.write(output);
    return;
  }

  const cliPath = join(vscodeDir, "vscode-custom-patch", "cli.js");
  try {
    const windowsAppOut = await locateWindowsAppOut(target, run);
    const appOut = target.fromWsl ? await toWslPath(windowsAppOut, run) : windowsAppOut;
    const output = await run([process.execPath, cliPath, "ensure", "--app-out", appOut]);
    if (output.length > 0) process.stdout.write(output);
  } catch (error) {
    console.warn(
      `[windows] Could not patch the workbench; VS Code will retry at startup: ${error}`,
    );
  }
}

async function locateWindowsAppOut(target: WindowsTarget, run: Run): Promise<string> {
  const output = await runWindows(target, "code --locate-shell-integration-path pwsh", run);
  const shellPath = output.trimEnd();
  const appOut = shellPath.slice(0, -shellIntegrationPathSuffix.length);
  if (
    !win32.isAbsolute(shellPath) ||
    win32.parse(shellPath).root.length < 2 ||
    /[\r\n\0]/.test(shellPath) ||
    !shellPath.toLowerCase().endsWith(shellIntegrationPathSuffix.toLowerCase()) ||
    win32.basename(appOut).toLowerCase() !== "out"
  ) {
    throw new Error("could not locate the VS Code app output directory");
  }
  return appOut;
}

function powerShellLiteral(path: string): string {
  if (/["\0\r\n]/.test(path)) throw new Error("invalid Windows path");
  return `'${path.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

function windowsInstallCommand(vsixPathLiteral: string): string {
  return [
    "$code = Get-Command code",
    "$env:DOTFILES_VSCODE_CODE = $code.Source",
    `$env:DOTFILES_VSCODE_VSIX = ${vsixPathLiteral}`,
    "if ($code.Source -match '\\.(cmd|bat)$') {",
    `& $env:ComSpec /d /v:off /s /c '""%DOTFILES_VSCODE_CODE%" --install-extension "%DOTFILES_VSCODE_VSIX%" --force"'`,
    "} else { & $code --install-extension $env:DOTFILES_VSCODE_VSIX --force }",
  ].join("\n");
}

function runWindows(target: WindowsTarget, command: string, run: Run): Promise<string> {
  const clearRemoteCli = target.fromWsl
    ? " Remove-Item Env:VSCODE_IPC_HOOK_CLI -ErrorAction SilentlyContinue;"
    : "";
  const script = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new();${clearRemoteCli} Set-Location -LiteralPath $env:SystemRoot; ${command}; exit $LASTEXITCODE`;
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return run([target.powershell, "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]);
}

async function readReceipt(path: string): Promise<string | undefined> {
  try {
    return (await readFile(path, "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function writeReceipt(path: string, contentHash: string): Promise<void> {
  const parent = dirname(path);
  await mkdir(parent, { recursive: true });
  const tempDir = await mkdtemp(join(parent, ".stage-"));
  try {
    const tempPath = join(tempDir, "content.sha256");
    await writeFile(tempPath, `${contentHash}\n`);
    await rename(tempPath, path);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function runCommand(argv: string[]): Promise<string> {
  const { stdout, stderr, exitCode } = await $`${argv}`.quiet().nothrow();
  if (stderr.length > 0) process.stderr.write(stderr);
  if (exitCode !== 0) {
    if (stdout.length > 0) process.stdout.write(stdout);
    throw new Error(`${argv[0]} exited with code ${exitCode}`);
  }
  return stdout.toString();
}

if (import.meta.main) await main();
