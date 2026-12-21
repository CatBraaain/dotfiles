import { lstatSync, readdirSync, realpathSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { markingPath, readInstallProfile, type InstallProfile } from "./marking.ts";
import { installOpenWhispr } from "./openwhispr-linux.ts";

import {
  bundledNodePackages,
  bunPackages,
  goConflicts,
  goDirectory,
  goExecutable,
  goInstallArg,
  goToolPath,
  isRecord,
  npmPackages,
  packageName,
  toolPackages,
} from "./packages.ts";

export type Key =
  | "apt"
  | "flatpak"
  | "uv"
  | "bun"
  | "npm"
  | "cargo"
  | "go"
  | "brew"
  | "brew-cask"
  | "custom"
  | "run";
type DeclarativeKey = Exclude<Key, "apt" | "custom" | "run">;
type BatchableKey = "apt" | DeclarativeKey;
export type Entry = { key: Key; value: string };
export type InstallBatch = { key: BatchableKey; values: readonly string[] } | Entry;
type Removals = Map<DeclarativeKey, string[]>;
type CustomHandler = (profile: InstallProfile) => void | Promise<void>;
type PersonalOnlyHandler = { isInstalled: () => boolean; remove: () => void };
export type ProfileEntries = { readonly [Profile in InstallProfile]: readonly Entry[] };

export interface Runtime {
  execute(command: readonly string[], options?: { stdin: "inherit" }): void;
  hasStore(manager: "bun" | "flatpak" | "cargo"): boolean;
  which(command: string): string | null;
  query(command: readonly string[]): { status: number; stdout: string; stderr: string };
  output(command: readonly string[]): string;
  outputAllowFailure(command: readonly string[]): string;
  succeeds(command: readonly string[]): boolean;
  log(message: string): void;
  error(message: string): void;
}

const declarativeKeys: readonly DeclarativeKey[] = [
  "brew-cask",
  "brew",
  "bun",
  "cargo",
  "flatpak",
  "go",
  "npm",
  "uv",
];
const batchableKeys = new Set<BatchableKey>(["apt", ...declarativeKeys]);
const validKeys = new Set<Key>([...batchableKeys, "custom", "run"]);
const configPath = join(import.meta.dir, "linux.install.yaml");
const androidSdkDir = join(homedir(), ".android-sdk");
const flathubRepoUrl = "https://dl.flathub.org/repo/flathub.flatpakrepo";
export const openDesignDir = join(homedir(), "mirrors", "github.com", "nexu-io", "open-design");
export const openDesignRepoUrl = "https://github.com/nexu-io/open-design.git";
const rustDeskRepo = "rustdesk/rustdesk";
const rustDeskPackageName = "rustdesk";
const surgeXtRepo = "surge-synthesizer/releases-xt";
const surgeXtPackageName = "surge-xt";
const museScoreRepo = "musescore/MuseScore";
const museScoreTag = "v4.7.6";
const museScoreAppImage = "MuseScore-Studio-4.7.6.261022093-x86_64.AppImage";
const museScoreChecksums = "checksums.sha256.txt";
const museScoreInstallDir = "/opt/musescore-4.7.6-x86_64";
const museScoreAppRun = join(museScoreInstallDir, "AppRun");
const museScoreBinPath = "/usr/local/bin/musescore";
const museScoreWrapper = ["#!/usr/bin/env bash", `exec "${museScoreAppRun}" "$@"`, ""].join("\n");
const museScoreWrapperHash = new Bun.CryptoHasher("sha256").update(museScoreWrapper).digest("hex");
export const openDesignDaemonEntry = join(openDesignDir, "apps", "daemon", "dist", "cli.js");
export const openDesignWebEntry = join(openDesignDir, "apps", "web", "out", "index.html");
const openDesignBinDir = join(homedir(), ".local", "bin");
export const openDesignBinPath = join(openDesignBinDir, "opendesign");
const openDesignPnpm = "vp env exec --node 24 -- corepack pnpm";
export const openDesignOdWrapper = [
  "#!/usr/bin/env bash",
  `repo="${openDesignDir}"`,
  `cd "$repo" || exit 127`,
  `exec ${openDesignPnpm} exec od "$@"`,
].join("\n");
export const openDesignOdWriteCommand = [
  `mkdir -p ${openDesignBinDir}`,
  `cat > ${openDesignBinPath} <<'EOF'`,
  openDesignOdWrapper,
  "EOF",
  `chmod +x ${openDesignBinPath}`,
].join("\n");

const tmpMountOverridePath = "/etc/systemd/system/tmp.mount";
const tmpfilesConfigPath = "/etc/tmpfiles.d/tmp.conf";
const tmpfilesConfig = "q /tmp 1777 root root 2d";

const blenderReleaseUrl = "https://download.blender.org/release/";
const blenderInstallRoot = "/opt";
const blenderBinPath = "/usr/local/bin/blender";
const blenderManagedLinkPattern = /^\/opt\/blender-\d+\.\d+\.\d+-linux-x64\/blender$/;
const blenderManagedDirCommand = `find ${blenderInstallRoot} -maxdepth 1 -type d -regex '.*/blender-[0-9]+\\.[0-9]+\\.[0-9]+-linux-x64'`;
const blenderLatestArchiveCommand =
  `family=$(curl -fsSL ${blenderReleaseUrl} | grep -oE 'Blender[0-9]+\\.[0-9]+/' | sort -uV | tail -1); ` +
  `curl -fsSL ${blenderReleaseUrl}$family | grep -oE 'blender-[0-9.]+-linux-x64\\.tar\\.xz' | sort -uV | tail -1`;

export class Bootstrap {
  private readonly failures: string[] = [];
  private readonly customHandlers: ReadonlyMap<string, CustomHandler>;
  private readonly personalOnlyHandlers: ReadonlyMap<string, PersonalOnlyHandler>;
  private flatpakRemotePrepared = false;
  private readonly blockedGo = new Set<string>();
  private readonly failedReads = new Set<DeclarativeKey>();
  private goFiles = new Map<string, string>();
  private npmPrefix = "";
  private afterCaskFailure: string[] = [];
  private brewDependencies = new Map<string, string[]>();

  constructor(
    private readonly entries: readonly Entry[],
    private readonly runtime: Runtime = systemRuntime,
    customHandlers?: ReadonlyMap<string, CustomHandler>,
  ) {
    this.customHandlers = customHandlers ?? this.defaultCustomHandlers();
    this.personalOnlyHandlers = this.defaultPersonalOnlyHandlers();
  }

  async sync(profile: InstallProfile): Promise<number> {
    const aptValues = this.entries
      .filter((entry) => entry.key === "apt")
      .map((entry) => entry.value);
    if (aptValues.length > 0) await this.install({ key: "apt", values: aptValues }, profile);

    const entriesWithoutApt = this.entries.filter((entry) => entry.key !== "apt");
    for (const batch of coalesceEntries(entriesWithoutApt)) await this.install(batch, profile);

    const removals = this.readRemovals();
    for (const [key, names] of removals) {
      const before = this.failures.length;
      if (names.length > 0) this.removeUnused(key, names);
      if (key === "brew-cask" && this.failures.length > before)
        removals.set("brew", this.afterCaskFailure);
    }
    if (profile === "work") this.removePersonalOnlyPackages();
    return this.finish();
  }

  async diff(profile: InstallProfile): Promise<number> {
    const removals = this.readRemovals();
    const installed = new Set<Entry>();
    const unavailable = new Set<Key>();
    for (const entry of this.entries) {
      if (entry.key === "flatpak" && !removals.has("flatpak")) continue;
      if (unavailable.has(entry.key)) continue;
      try {
        if (entry.key === "apt" && isAptInstalled(this.runtime, entry.value)) installed.add(entry);
        if (entry.key === "flatpak" && isFlatpakInstalled(this.runtime, entry.value))
          installed.add(entry);
      } catch (error) {
        this.fail(`${entry.key} state: ${message(error)}`);
        unavailable.add(entry.key);
        if (entry.key === "flatpak") removals.delete("flatpak");
      }
    }
    for (const [key, names] of removals) {
      for (const name of names) this.runtime.log(`remove ${key}: ${name}`);
    }

    for (const entry of this.entries) {
      if (installed.has(entry) || unavailable.has(entry.key)) continue;
      if (isDeclarative(entry.key) && !removals.has(entry.key)) continue;
      if (entry.key === "go" && this.blockedGo.has(goExecutable(entry.value, "linux"))) continue;
      if (entry.key === "custom") {
        if (!this.customHandlers.has(entry.value))
          this.fail(`unknown custom handler: ${entry.value}`);
        else if (profile !== "personal" && this.personalOnlyHandlers.has(entry.value))
          this.fail(`personal-only custom handler in ${profile} config: ${entry.value}`);
        else this.runtime.log(`custom: ${entry.value}`);
        continue;
      }
      this.runtime.log(
        entry.key === "run"
          ? `run: ${profileRunCommand(entry.value, profile)}`
          : `install / update ${entry.key}: ${entry.value}`,
      );
    }
    if (profile === "work")
      for (const [name, handler] of this.personalOnlyHandlers)
        if (handler.isInstalled()) this.runtime.log(`remove custom: ${name}`);
    return this.finish();
  }

  private specs(key: DeclarativeKey): string[] {
    return this.entries.filter((entry) => entry.key === key).map((entry) => entry.value);
  }

  private readRemovals(): Removals {
    const removals: Removals = new Map();
    for (const key of declarativeKeys) {
      if (key === "brew" || this.failedReads.has(key)) continue;
      try {
        const specs = this.specs(key);
        const command = key === "brew-cask" ? "brew" : key;
        if (!this.runtime.which(command)) {
          if (specs.length || (key === "brew-cask" && this.specs("brew").length))
            throw new Error(`${command} is not installed`);
          continue;
        }
        if (key === "brew-cask") {
          const plan = brewRemovals(this.runtime, this.specs("brew"), specs);
          for (const name of plan.blocked) this.fail(`remove brew: ${name} is pinned`);
          this.afterCaskFailure = plan.afterCaskFailure;
          this.brewDependencies = plan.dependencies;
          removals.set("brew-cask", plan.casks);
          removals.set("brew", plan.formulae);
          continue;
        }
        const desired = new Set(specs.map((spec) => identifier(key, spec)));
        const installed = this.installedNames(key);
        removals.set(
          key,
          installed.filter((name) => !desired.has(name)),
        );
      } catch (error) {
        this.fail(`${key === "brew-cask" ? "brew" : key} state: ${message(error)}`);
      }
    }
    return removals;
  }

  private installedNames(key: Exclude<DeclarativeKey, "brew" | "brew-cask">): string[] {
    if ((key === "bun" || key === "flatpak" || key === "cargo") && !this.runtime.hasStore(key))
      return [];
    switch (key) {
      case "uv":
        return [...toolPackages(key, this.runtime.output(["uv", "tool", "list"])).keys()];
      case "bun":
        return bunPackages(this.runtime.output(["bun", "pm", "ls", "-g"]));
      case "cargo":
        return [...toolPackages(key, this.runtime.output(["cargo", "install", "--list"])).keys()];
      case "flatpak": {
        const output = this.runtime.output([
          "flatpak",
          "list",
          "--user",
          "--app",
          "--columns=application",
        ]);
        const apps = output ? output.split("\n") : [];
        if (apps.some((app) => !/^[a-zA-Z_][\w-]*(?:\.[\w-]+){2,}$/.test(app)))
          throw new Error("invalid Flatpak application list");
        return [...new Set(apps)];
      }
      case "npm": {
        const prefix = this.runtime.output(["npm", "prefix", "--global"]);
        if (!isAbsolute(prefix) || /[\r\n\0]/.test(prefix))
          throw new Error(`invalid npm prefix: ${prefix}`);
        this.npmPrefix = prefix;
        const output = this.runtime.output([
          "npm",
          "ls",
          "-g",
          "--prefix",
          prefix,
          "--depth=0",
          "--json",
        ]);
        return npmPackages(output).filter((name) => !bundledNodePackages.has(name));
      }
      case "go": {
        this.goFiles = this.readGo("state");
        return [...this.goFiles.keys()].filter(
          (path) => !this.blockedGo.has(goExecutable(path, "linux")),
        );
      }
    }
  }

  private readGo(phase: "install" | "state") {
    const env = this.runtime.output(["go", "env", "-json", "GOPATH", "GOBIN"]);
    const { directory, isDefault } = goDirectory(env, "linux");
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (phase === "state") {
      if (!isDefault) throw new Error(`non-default GOBIN: ${directory}`);
      if (stat?.isSymbolicLink()) throw new Error(`Go directory is a symbolic link: ${directory}`);
    }
    const specs = this.specs("go");
    const destinations = new Set(specs.map((spec) => goExecutable(spec, "linux")));
    const files = new Map<string, string>();
    const unmanaged: string[] = [];
    if (stat) {
      for (const name of readdirSync(directory)) {
        if (phase === "install" && !destinations.has(name)) continue;
        const file = join(directory, name);
        const entry = lstatSync(file);
        const path =
          entry.isFile() && (entry.mode & 0o111) !== 0
            ? readGoTool(this.runtime, file, name)
            : undefined;
        if (path) files.set(path, file);
        else unmanaged.push(name);
      }
    }
    for (const name of goConflicts(specs, unmanaged, "linux")) {
      if (!this.blockedGo.has(name))
        this.fail(`go: conflicting output or unmanaged file: ${join(directory, name)}`);
      this.blockedGo.add(name);
    }
    return files;
  }

  private removeUnused(key: DeclarativeKey, names: string[]): void {
    if (key === "go") {
      this.attempt("remove go", () => {
        const current = this.readGo("state");
        if (names.some((name) => current.get(name) !== this.goFiles.get(name)))
          throw new Error("Go tools changed since state read");
        for (const name of names)
          this.attempt(`remove go: ${name}`, () =>
            this.runtime.execute(["rm", "--", current.get(name)!]),
          );
      });
      return;
    }
    if (key === "flatpak") {
      for (const name of names) {
        const command = ["flatpak", "uninstall", "--user", "--app", "--no-related", "-y", name];
        this.attempt(`remove ${key}: ${name}`, () => this.runtime.execute(command));
      }
      return;
    }
    const commands = {
      brew: ["env", "HOMEBREW_NO_AUTOREMOVE=1", "brew", "uninstall", "--formula"],
      "brew-cask": ["env", "HOMEBREW_NO_AUTOREMOVE=1", "brew", "uninstall", "--cask"],
      bun: ["bun", "remove", "-g"],
      cargo: ["cargo", "uninstall"],
      npm: ["npm", "uninstall", "-g", "--prefix", this.npmPrefix],
      uv: ["uv", "tool", "uninstall"],
    };
    if (key === "brew" || key === "brew-cask") {
      const retained = new Set<string>();
      for (const name of names) {
        if (!retained.has(name)) {
          try {
            this.runtime.execute([...commands[key], name]);
            continue;
          } catch (error) {
            this.fail(`remove ${key}: ${name}: ${message(error)}`);
          }
        }
        for (const dep of this.brewDependencies.get(`${key}:${name}`) ?? []) retained.add(dep);
      }
      return;
    }
    this.attempt(`remove ${key}`, () => this.runtime.execute([...commands[key], ...names]));
  }

  private async install(batch: InstallBatch, profile: InstallProfile): Promise<void> {
    if (!isBatch(batch)) {
      const entry = batch;
      if (entry.key === "custom") {
        if (profile !== "personal" && this.personalOnlyHandlers.has(entry.value)) {
          this.fail(`personal-only custom handler in ${profile} config: ${entry.value}`);
          return;
        }
        const handler = this.customHandlers.get(entry.value);
        if (!handler) {
          this.fail(`unknown custom handler: ${entry.value}`);
          return;
        }
        await this.attemptAsync(`custom ${entry.value}`, () => handler(profile));
        return;
      }

      this.attempt(`install ${entry.key}: ${entry.value}`, () => {
        if (entry.key === "run")
          this.runtime.execute(["bash", "-c", profileRunCommand(entry.value, profile)]);
      });
      return;
    }

    const label = `install ${batch.key}: ${batch.values.join(" ")}`;
    this.attempt(label, () => {
      if (batch.key !== "apt") {
        for (const value of batch.values) identifier(batch.key, value);
      }
      switch (batch.key) {
        case "apt": {
          const missing = batch.values.filter((value) => !isAptInstalled(this.runtime, value));
          if (missing.length === 0) return;
          this.runtime.execute(["sudo", "apt", "update"]);
          this.installApt(missing, profile);
          return;
        }
        case "flatpak": {
          let missing: string[];
          try {
            missing = batch.values.filter((value) => !isFlatpakInstalled(this.runtime, value));
          } catch (error) {
            this.failedReads.add("flatpak");
            throw error;
          }
          if (missing.length === 0) return;
          this.ensureFlatpakRemote();
          this.runtime.execute([
            "flatpak",
            "install",
            "-y",
            "--user",
            "--app",
            "flathub",
            ...missing,
          ]);
          return;
        }
        case "uv":
          for (const value of batch.values)
            this.attempt(`install uv: ${value}`, () =>
              this.runtime.execute(["uv", "tool", "install", "-q", value]),
            );
          return;
        case "bun":
          this.runtime.execute(["bun", "add", "-g", "--silent", ...batch.values]);
          return;
        case "npm":
          this.runtime.execute(["npm", "install", "-g", ...batch.values]);
          return;
        case "cargo":
          this.runtime.execute(["cargo", "install", "--quiet", ...batch.values]);
          return;
        case "go": {
          try {
            this.readGo("install");
          } catch (error) {
            this.failedReads.add("go");
            throw error;
          }
          const tools = batch.values.filter(
            (spec) => !this.blockedGo.has(goExecutable(spec, "linux")),
          );
          if (tools.length) this.runtime.execute(["go", "install", ...tools.map(goInstallArg)]);
          return;
        }
        case "brew":
        case "brew-cask":
          this.runtime.execute([
            "env",
            "HOMEBREW_NO_ENV_HINTS=1",
            ...(profile === "dev" ? ["HOMEBREW_NO_INSTALL_CLEANUP=1"] : []),
            "brew",
            "install",
            "--quiet",
            ...(batch.key === "brew-cask" ? ["--cask"] : []),
            ...batch.values,
          ]);
      }
    });
  }

  private installApt(values: readonly string[], profile: InstallProfile): void {
    this.runtime.execute([
      "sudo",
      "apt",
      "install",
      "-y",
      ...(profile === "dev" ? ["--no-remove", "--"] : []),
      ...values,
    ]);
  }

  private defaultCustomHandlers(): ReadonlyMap<string, CustomHandler> {
    return new Map<string, CustomHandler>([
      ["android-sdk", () => this.installAndroidSdk()],
      ["blender", () => this.installBlender()],
      ["drawio", (profile) => this.installDrawio(profile)],
      ["musescore", () => this.installMuseScore()],
      ["openwhispr", () => installOpenWhispr(this.runtime)],
      ["rustdesk", (profile) => this.installRustDesk(profile)],
      ["surge-xt", (profile) => this.installSurgeXt(profile)],
      ["vite-plus", (profile) => this.installVitePlus(profile)],
      ["opendesign", () => this.installOpenDesign()],
      ["tmp-disk", () => this.ensureTmpDisk()],
    ]);
  }

  private async installBlender(): Promise<void> {
    if (this.runtime.output(["uname", "-m"]) !== "x86_64")
      throw new Error("Blender linux-x64 tarball supports x86_64 only");

    const archive = this.runtime.output(["bash", "-c", blenderLatestArchiveCommand]);
    const version = archive.match(/^blender-(\d+\.\d+\.\d+)-linux-x64\.tar\.xz$/)?.[1];
    if (!version) throw new Error(`unexpected Blender release name: ${archive}`);

    const installDir = join(blenderInstallRoot, `blender-${version}-linux-x64`);
    const binTarget = join(installDir, "blender");
    if (this.runtime.succeeds(["test", "-d", installDir])) {
      if (this.runtime.outputAllowFailure(["readlink", blenderBinPath]) !== binTarget)
        this.runtime.execute(["sudo", "ln", "-sfn", binTarget, blenderBinPath]);
      return;
    }

    const family = version.split(".").slice(0, 2).join(".");
    const directory = await mkdtemp(join(tmpdir(), "bootstrap-blender-"));
    try {
      this.runtime.execute([
        "curl",
        "-fL",
        "--retry",
        "3",
        "-o",
        join(directory, archive),
        `${blenderReleaseUrl}Blender${family}/${archive}`,
      ]);
      this.runtime.execute([
        "sudo",
        "tar",
        "-xJf",
        join(directory, archive),
        "-C",
        blenderInstallRoot,
      ]);
      this.runtime.execute(["sudo", "ln", "-sfn", binTarget, blenderBinPath]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private defaultPersonalOnlyHandlers(): ReadonlyMap<string, PersonalOnlyHandler> {
    return new Map([
      [
        "blender",
        { isInstalled: () => this.isBlenderInstalled(), remove: () => this.removeBlender() },
      ],
    ]);
  }

  private removePersonalOnlyPackages(): void {
    for (const [name, handler] of this.personalOnlyHandlers)
      this.attempt(`remove custom ${name}`, () => handler.remove());
  }

  private isBlenderInstalled(): boolean {
    if (
      blenderManagedLinkPattern.test(this.runtime.outputAllowFailure(["readlink", blenderBinPath]))
    )
      return true;
    return this.runtime.outputAllowFailure(["bash", "-c", blenderManagedDirCommand]) !== "";
  }

  private removeBlender(): void {
    const linkTarget = this.runtime.outputAllowFailure(["readlink", blenderBinPath]);
    if (blenderManagedLinkPattern.test(linkTarget))
      this.runtime.execute(["sudo", "rm", blenderBinPath]);

    const directories = this.runtime.outputAllowFailure(["bash", "-c", blenderManagedDirCommand]);
    for (const directory of directories.split("\n").filter(Boolean))
      this.runtime.execute(["sudo", "rm", "-rf", directory]);
  }

  private installAndroidSdk(): void {
    this.runtime.execute([
      "android",
      `--sdk=${androidSdkDir}`,
      "sdk",
      "install",
      "cmdline-tools/latest",
      "platform-tools",
    ]);
  }

  private ensureFlatpakRemote(): void {
    if (this.flatpakRemotePrepared) return;
    this.runtime.execute([
      "flatpak",
      "remote-add",
      "--if-not-exists",
      "--user",
      "flathub",
      flathubRepoUrl,
    ]);
    this.flatpakRemotePrepared = true;
  }

  private async installDrawio(profile: InstallProfile): Promise<void> {
    const tag = this.runtime.output([
      "gh",
      "release",
      "view",
      "--repo",
      "jgraph/drawio-desktop",
      "--json",
      "tagName",
      "--jq",
      ".tagName",
    ]);
    if (
      this.runtime.outputAllowFailure(["dpkg-query", "-W", "-f=${Version}", "draw.io"]) ===
      tag.replace(/^v/, "")
    )
      return;

    const directory = await mkdtemp(join(tmpdir(), "bootstrap-drawio-"));
    try {
      this.runtime.execute([
        "gh",
        "release",
        "download",
        tag,
        "--repo",
        "jgraph/drawio-desktop",
        "--pattern",
        "drawio-amd64-*.deb",
        "--dir",
        directory,
      ]);
      const file = readdirSync(directory).find((name) => name.endsWith(".deb"));
      if (!file) throw new Error("draw.io release archive is missing a deb package");
      this.installApt([join(directory, file)], profile);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async installRustDesk(profile: InstallProfile): Promise<void> {
    if (this.runtime.output(["uname", "-m"]) !== "x86_64")
      throw new Error("RustDesk Linux release supports x86_64 only");

    const tag = this.runtime.output([
      "gh",
      "release",
      "view",
      "--repo",
      rustDeskRepo,
      "--json",
      "tagName",
      "--jq",
      ".tagName",
    ]);
    const version = tag.replace(/^v/, "");
    if (
      this.runtime.outputAllowFailure([
        "dpkg-query",
        "-W",
        "-f=${Version}",
        rustDeskPackageName,
      ]) === version
    )
      return;

    const directory = await mkdtemp(join(tmpdir(), "bootstrap-rustdesk-"));
    try {
      this.runtime.execute([
        "gh",
        "release",
        "download",
        tag,
        "--repo",
        rustDeskRepo,
        "--pattern",
        `rustdesk-${version}-x86_64.deb`,
        "--dir",
        directory,
      ]);
      const file = readdirSync(directory).find((name) => name.endsWith(".deb"));
      if (!file) throw new Error("RustDesk release archive is missing a deb package");
      this.installApt([join(directory, file)], profile);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async installSurgeXt(profile: InstallProfile): Promise<void> {
    if (this.runtime.output(["uname", "-m"]) !== "x86_64")
      throw new Error("Surge XT Linux release supports x86_64 only");

    const tag = this.runtime.output([
      "gh",
      "release",
      "view",
      "--repo",
      surgeXtRepo,
      "--json",
      "tagName",
      "--jq",
      ".tagName",
    ]);
    const version = tag.replace(/^v/, "");
    if (
      this.runtime.outputAllowFailure(["dpkg-query", "-W", "-f=${Version}", surgeXtPackageName]) ===
      version
    )
      return;

    const directory = await mkdtemp(join(tmpdir(), "bootstrap-surge-xt-"));
    try {
      this.runtime.execute([
        "gh",
        "release",
        "download",
        tag,
        "--repo",
        surgeXtRepo,
        "--pattern",
        `surge-xt-linux-x64-${version}.deb`,
        "--dir",
        directory,
      ]);
      const file = readdirSync(directory).find((name) => name.endsWith(".deb"));
      if (!file) throw new Error("Surge XT release archive is missing a deb package");
      this.installApt([join(directory, file)], profile);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async installMuseScore(): Promise<void> {
    if (this.runtime.output(["uname", "-m"]) !== "x86_64")
      throw new Error("MuseScore AppImage supports x86_64 only");

    if (this.runtime.succeeds(["test", "-L", museScoreBinPath]))
      throw new Error(`refusing to replace unmanaged MuseScore path: ${museScoreBinPath}`);
    const wrapperExists = this.runtime.succeeds(["test", "-e", museScoreBinPath]);
    if (
      wrapperExists &&
      (!this.runtime.succeeds(["test", "-f", museScoreBinPath]) ||
        this.runtime.output(["sha256sum", museScoreBinPath]).split(/\s+/, 1)[0] !==
          museScoreWrapperHash)
    )
      throw new Error(`refusing to replace unmanaged MuseScore path: ${museScoreBinPath}`);

    if (this.runtime.succeeds(["test", "-L", museScoreInstallDir]))
      throw new Error(`refusing to replace MuseScore symlink: ${museScoreInstallDir}`);
    const installExists = this.runtime.succeeds(["test", "-e", museScoreInstallDir]);
    if (installExists && wrapperExists) {
      const trustedInstallation = this.runtime.succeeds([
        "sudo",
        "bash",
        "-euc",
        'test -d "$1" && test ! -L "$1" && test ! -L "$1/AppRun" && ' +
          'test -f "$1/AppRun" && test -x "$1/AppRun" && ' +
          'private=$(find -P "$1" -maxdepth 0 ! -perm /011 -print) && ' +
          'unsafe=$(find -P "$1" \\( ! -user root -o ! -group root -o ' +
          "\\( -type d -a -perm /022 \\) -o " +
          "\\( ! -type d -a ! -type f -a ! -type l \\) \\) -print -quit) && " +
          'test -z "$unsafe" && { test -n "$private" || ' +
          '{ writable=$(find -P "$1" -type f -perm /022 -print -quit) && test -z "$writable"; }; }',
        "musescore-validate",
        museScoreInstallDir,
      ]);
      if (!trustedInstallation)
        throw new Error(`refusing to repair untrusted MuseScore directory: ${museScoreInstallDir}`);
      this.ensureMuseScorePermissions(museScoreInstallDir);
    }
    const installed =
      this.runtime.succeeds(["test", "-d", museScoreInstallDir]) &&
      this.runtime.succeeds(["test", "-f", museScoreAppRun]) &&
      this.runtime.succeeds(["test", "-x", museScoreAppRun]);
    if (!installed && installExists)
      throw new Error(`refusing to replace incomplete MuseScore directory: ${museScoreInstallDir}`);

    if (installed && wrapperExists) {
      if (!this.runtime.succeeds(["test", "-x", museScoreBinPath]))
        this.runtime.execute(["sudo", "chmod", "+x", museScoreBinPath]);
      return;
    }

    const directory = await mkdtemp(join(tmpdir(), "bootstrap-musescore-"));
    try {
      if (!installed) this.downloadMuseScore(directory);
      if (!wrapperExists) {
        const wrapperPath = join(directory, "musescore");
        await Bun.write(wrapperPath, museScoreWrapper);
        this.runtime.execute(["sudo", "mkdir", "-p", "/usr/local/bin"]);
        this.runtime.execute(["sudo", "install", "-m", "755", wrapperPath, museScoreBinPath]);
      } else if (!this.runtime.succeeds(["test", "-x", museScoreBinPath])) {
        this.runtime.execute(["sudo", "chmod", "+x", museScoreBinPath]);
      }
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private downloadMuseScore(directory: string): void {
    this.runtime.execute([
      "gh",
      "release",
      "download",
      museScoreTag,
      "--repo",
      museScoreRepo,
      "--pattern",
      museScoreAppImage,
      "--pattern",
      museScoreChecksums,
      "--dir",
      directory,
    ]);
    const checksums = this.runtime.output(["cat", join(directory, museScoreChecksums)]);
    const matchingLines = checksums
      .split(/\r?\n/)
      .map((line) => line.match(/^(\S+) [ *](.*)$/))
      .filter((match) => match?.[2] === museScoreAppImage);
    const checksum = matchingLines[0]?.[1];
    if (matchingLines.length !== 1 || !checksum || !/^[a-fA-F0-9]{64}$/.test(checksum))
      throw new Error(`MuseScore checksum entry is missing or invalid: ${museScoreAppImage}`);
    const appImagePath = join(directory, museScoreAppImage);
    const actualChecksum = this.runtime.output(["sha256sum", appImagePath]).split(/\s+/, 1)[0];
    if (actualChecksum !== checksum.toLowerCase())
      throw new Error(`MuseScore checksum mismatch: ${museScoreAppImage}`);

    this.runtime.execute(["chmod", "+x", appImagePath]);
    this.runtime.execute([
      "bash",
      "-c",
      'cd "$1" && "$2" --appimage-extract',
      "musescore-extract",
      directory,
      appImagePath,
    ]);
    const extractedDir = join(directory, "squashfs-root");
    if (
      !this.runtime.succeeds(["test", "-f", join(extractedDir, "AppRun")]) ||
      !this.runtime.succeeds(["test", "-x", join(extractedDir, "AppRun")])
    )
      throw new Error("MuseScore AppImage is missing an executable AppRun");

    const stagingDir = join("/opt", `.${basename(directory)}`);
    const payloadDir = join(stagingDir, "payload");
    this.runtime.execute(["sudo", "mkdir", "-m", "700", stagingDir]);
    try {
      this.runtime.execute(["sudo", "cp", "-a", extractedDir, payloadDir]);
      this.runtime.execute(["sudo", "chown", "-hR", "root:root", payloadDir]);
      this.ensureMuseScorePermissions(payloadDir);
      this.runtime.execute(["sudo", "mv", "-T", "-n", payloadDir, museScoreInstallDir]);
      if (this.runtime.succeeds(["sudo", "test", "-e", payloadDir]))
        throw new Error(
          `MuseScore install path appeared during installation: ${museScoreInstallDir}`,
        );
    } finally {
      this.runtime.execute(["sudo", "rm", "-rf", stagingDir]);
    }
  }

  private ensureMuseScorePermissions(directory: string): void {
    this.runtime.execute(["sudo", "chmod", "go-rwx", directory]);
    this.runtime.execute([
      "sudo",
      "find",
      "-P",
      directory,
      "-mindepth",
      "1",
      "(",
      "-type",
      "d",
      "-o",
      "-type",
      "f",
      ")",
      "-exec",
      "chmod",
      "a+rX,go-w",
      "{}",
      "+",
    ]);
    this.runtime.execute(["sudo", "chmod", "a+rX,go-w", directory]);
  }

  private installVitePlus(profile: InstallProfile): void {
    const home = process.env.VP_HOME || join(homedir(), ".vite-plus");
    this.runtime.execute([
      "env",
      `VP_HOME=${home}`,
      "bash",
      "-o",
      "pipefail",
      "-c",
      profileRunCommand("curl -fsSL https://vite.plus | bash", profile),
    ]);
    process.env.PATH = `${join(home, "bin")}:${process.env.PATH}`;
  }

  private installOpenDesign(): void {
    if (!this.runtime.succeeds(["test", "-d", join(openDesignDir, ".git")])) {
      this.runtime.execute(["git", "clone", "--depth", "1", openDesignRepoUrl, openDesignDir]);
    }

    // pnpm install's postinstall also builds the daemon CLI.
    if (!this.runtime.succeeds(["test", "-f", openDesignDaemonEntry])) {
      this.runtime.execute(["bash", "-c", `cd ${openDesignDir} && ${openDesignPnpm} install`]);
    }

    if (!this.runtime.succeeds(["test", "-f", openDesignWebEntry])) {
      this.runtime.execute([
        "bash",
        "-c",
        // The web build's TypeScript phase exceeds Node's default ~2GB heap.
        `cd ${openDesignDir} && NODE_OPTIONS=--max-old-space-size=4096 ${openDesignPnpm} --filter @open-design/web build`,
      ]);
    }

    if (this.runtime.outputAllowFailure(["cat", openDesignBinPath]) === openDesignOdWrapper) return;
    this.runtime.execute(["bash", "-c", openDesignOdWriteCommand]);
  }

  private ensureTmpDisk(): void {
    // Masked tmp.mount resolves to /dev/null; anything else means /tmp is still tmpfs-backed.
    if (this.runtime.outputAllowFailure(["readlink", "-f", tmpMountOverridePath]) !== "/dev/null")
      this.runtime.execute(["sudo", "systemctl", "mask", "tmp.mount"]);

    if (this.runtime.outputAllowFailure(["cat", tmpfilesConfigPath]) !== tmpfilesConfig)
      this.runtime.execute([
        "bash",
        "-c",
        `printf '${tmpfilesConfig}\n' | sudo tee ${tmpfilesConfigPath} > /dev/null`,
      ]);
  }

  private attempt(label: string, action: () => void): void {
    try {
      action();
    } catch (error) {
      this.fail(`${label}: ${message(error)}`);
    }
  }

  private async attemptAsync(label: string, action: () => void | Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      this.fail(`${label}: ${message(error)}`);
    }
  }

  private fail(problem: string): void {
    this.failures.push(problem);
    this.runtime.error(problem);
  }

  private finish(): number {
    return this.failures.length === 0 ? 0 : 1;
  }
}

export function coalesceEntries(entries: readonly Entry[]): InstallBatch[] {
  const batches: InstallBatch[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index]!;
    if (!batchableKeys.has(entry.key as BatchableKey)) {
      batches.push(entry);
      index += 1;
      continue;
    }

    const values = [entry.value];
    let next = index + 1;
    while (next < entries.length && entries[next]!.key === entry.key) {
      values.push(entries[next]!.value);
      next += 1;
    }
    batches.push({ key: entry.key as BatchableKey, values });
    index = next;
  }
  return batches;
}

function isBatch(batch: InstallBatch): batch is { key: BatchableKey; values: readonly string[] } {
  return "values" in batch;
}

export function parseConfig(source: string): ProfileEntries {
  const parsed = Bun.YAML.parse(source);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("config top-level value must be a map with dev, work or personal keys");
  const profileEntries: Record<InstallProfile, Entry[]> = { dev: [], work: [], personal: [] };
  for (const [profile, items] of Object.entries(parsed)) {
    if (profile !== "dev" && profile !== "work" && profile !== "personal")
      throw new Error(`invalid config top-level key: ${profile}`);
    if (!Array.isArray(items)) throw new Error(`config ${profile} value must be an array`);
    for (const [index, item] of items.entries()) {
      const label = `config ${profile} entry ${index + 1}`;
      const [key, value] = readConfigPair(item, label);
      if (!validKeys.has(key as Key) || typeof value !== "string")
        throw new Error(`invalid ${label}`);
      profileEntries[profile].push({ key: key as Key, value });
    }
  }
  if (Object.values(profileEntries).every((entries) => entries.length === 0))
    throw new Error("config must define entries under dev, work or personal");
  return profileEntries;
}

function readConfigPair(item: unknown, label: string): [string, unknown] {
  if (!item || typeof item !== "object" || Array.isArray(item))
    throw new Error(`${label} must be a map`);
  const entries = Object.entries(item);
  if (entries.length !== 1) throw new Error(`${label} must have one key`);
  return entries[0]!;
}

function profileRunCommand(command: string, profile: InstallProfile): string {
  if (profile === "dev") return `export PLAYWRIGHT_SKIP_BROWSER_GC=1; ${command}`;
  return command;
}

function brewName(name: unknown): string {
  if (
    typeof name !== "string" ||
    !/^(?:[\w][\w.-]*\/[\w][\w.-]*\/)?[a-zA-Z0-9_][\w.@+-]*$/.test(name)
  )
    throw new Error(`invalid Homebrew name: ${name}`);
  return name;
}

function brewNames(names: unknown): string[] {
  if (!Array.isArray(names)) throw new Error("invalid Homebrew dependencies");
  return names.map(brewName);
}

function brewRemovals(runtime: Runtime, desiredFormulae: string[], desiredCasks: string[]) {
  const inventory = JSON.parse(runtime.output(["brew", "info", "--json=v2", "--installed"]));
  if (!isRecord(inventory) || !Array.isArray(inventory.formulae) || !Array.isArray(inventory.casks))
    throw new Error("invalid Homebrew inventory");

  const formulae = new Map<string, string[]>();
  const pinned = new Set<string>();
  const casks = new Map<string, string[]>();
  const caskFormulae = new Map<string, string[]>();
  const aliases = new Map<string, string>();
  const tokens = new Map<string, string>();
  for (const formula of inventory.formulae) {
    if (!isRecord(formula) || !Array.isArray(formula.installed) || !formula.installed.length)
      throw new Error("invalid installed formula");
    const name = brewName(formula.name);
    if ("pinned" in formula && typeof formula.pinned !== "boolean")
      throw new Error(`invalid Homebrew pin: ${name}`);
    if (formula.pinned) pinned.add(name);
    if (formulae.has(name)) throw new Error(`ambiguous formula: ${name}`);
    for (const alias of [...brewNames(formula.aliases ?? []), ...brewNames(formula.oldnames ?? [])])
      aliases.set(alias, name);
    const deps: string[] = [];
    for (const keg of formula.installed) {
      if (!isRecord(keg) || !Array.isArray(keg.runtime_dependencies))
        throw new Error(`missing dependencies: ${name}`);
      for (const dep of keg.runtime_dependencies) {
        if (!isRecord(dep)) throw new Error(`invalid dependency: ${name}`);
        deps.push(brewName(dep.full_name));
      }
    }
    formulae.set(name, deps);
  }
  for (const cask of inventory.casks) {
    if (!isRecord(cask) || !isRecord(cask.depends_on)) throw new Error("invalid installed cask");
    const name = brewName(cask.token);
    if (casks.has(name)) throw new Error(`ambiguous cask: ${name}`);
    for (const token of brewNames(cask.old_tokens ?? [])) tokens.set(token, name);
    const dependencies = cask.depends_on;
    casks.set(name, "cask" in dependencies ? brewNames(dependencies.cask) : []);
    caskFormulae.set(name, "formula" in dependencies ? brewNames(dependencies.formula) : []);
  }

  const protectedFormulae = [...desiredFormulae];
  for (const command of [
    "brew",
    "bun",
    "node",
    "npm",
    "cargo",
    "rustup",
    "go",
    "uv",
    "flatpak",
    "just",
  ]) {
    const executable = runtime.which(command);
    const provider = executable?.match(/\/Cellar\/([^/]+)\//)?.[1];
    if (provider) protectedFormulae.push(provider);
  }
  const unusedCasks = brewUnused(casks, tokens, desiredCasks);
  for (const [name, dependencies] of caskFormulae) {
    if (!unusedCasks.includes(name)) protectedFormulae.push(...dependencies);
  }
  const candidates = brewUnused(formulae, aliases, protectedFormulae);
  const blocked = candidates.filter((name) => pinned.has(name));
  protectedFormulae.push(...blocked);
  const unusedFormulae = blocked.length
    ? brewUnused(formulae, aliases, protectedFormulae)
    : candidates;
  const afterCaskFailure = brewUnused(formulae, aliases, [
    ...protectedFormulae,
    ...[...caskFormulae.values()].flat(),
  ]);
  const dependencies = new Map<string, string[]>();
  for (const [key, packages, redirects] of [
    ["brew", formulae, aliases],
    ["brew-cask", casks, tokens],
  ] as const) {
    for (const [name, deps] of packages)
      dependencies.set(
        `${key}:${name}`,
        deps.map((dep) => brewCanonicalName(packages, redirects, dep)),
      );
  }
  return { casks: unusedCasks, formulae: unusedFormulae, blocked, afterCaskFailure, dependencies };
}

function brewCanonicalName(
  packages: Map<string, string[]>,
  aliases: Map<string, string>,
  fullName: string,
) {
  const short = basename(brewName(fullName));
  return packages.has(short) ? short : (aliases.get(short) ?? short);
}

function brewUnused(
  dependencies: Map<string, string[]>,
  aliases: Map<string, string>,
  desired: string[],
) {
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const order: string[] = [];
  function visit(fullName: string) {
    const name = brewCanonicalName(dependencies, aliases, fullName);
    if (visited.has(name)) return;
    if (visiting.has(name)) throw new Error(`Homebrew dependency cycle: ${name}`);
    const deps = dependencies.get(name);
    if (!deps) return;
    visiting.add(name);
    deps.forEach(visit);
    visiting.delete(name);
    visited.add(name);
    order.push(name);
  }
  desired.forEach(visit);
  order.length = 0;
  for (const name of dependencies.keys()) visit(name);
  return order.reverse();
}

function identifier(key: DeclarativeKey, spec: string): string {
  if (key === "brew" || key === "brew-cask") return brewName(spec);
  if (key !== "flatpak") return packageName(key, spec);
  if (!/^[a-zA-Z_][\w.-]*$/.test(spec)) throw new Error(`invalid Flatpak ID: ${spec}`);
  return spec;
}

function isAptInstalled(runtime: Runtime, value: string): boolean {
  const name = value.split(/[=/]/, 1)[0]!;
  if (!/^[a-z0-9][a-z0-9+.-]*(?::[a-z0-9-]+)?$/.test(name))
    throw new Error(`invalid apt package: ${value}`);
  const { status, stdout, stderr } = runtime.query([
    "dpkg-query",
    "-W",
    "-f=${db:Status-Status}",
    name,
  ]);
  if (status === 1 && stderr === `dpkg-query: no packages found matching ${name}`) return false;
  if (
    status !== 0 ||
    !/^(?:not-installed|config-files|half-installed|unpacked|half-configured|triggers-awaited|triggers-pending|installed)$/.test(
      stdout,
    )
  )
    throw new Error(stderr || `invalid dpkg status for ${name}: ${stdout}`);
  return stdout === "installed";
}

function isFlatpakInstalled(runtime: Runtime, value: string): boolean {
  if (!runtime.hasStore("flatpak")) return false;
  const { status, stdout, stderr } = runtime.query([
    "flatpak",
    "info",
    "--user",
    "--show-ref",
    value,
  ]);
  if (status === 0) {
    const [kind, id, arch, branch, ...extra] = stdout.split("/");
    if (id !== value || !arch || !branch || extra.length || (kind !== "app" && kind !== "runtime"))
      throw new Error(`invalid Flatpak ref: ${stdout}`);
    return kind === "app";
  }
  if (status === 1 && stderr.includes(value) && /\b(?:is )?not installed\b/.test(stderr))
    return false;
  throw new Error(stderr || `flatpak info failed: ${value}`);
}

function readGoTool(runtime: Runtime, file: string, name: string): string | undefined {
  const { status, stdout, stderr } = runtime.query(["go", "version", "-m", file]);
  if (status === 0) return goToolPath(stdout, name, "linux");
  if (status === 1 && /: (?:not a Go executable|unrecognized file format)$/.test(stderr)) return;
  throw new Error(stderr || `go version failed: ${file}`);
}

function isDeclarative(key: Key): key is DeclarativeKey {
  return declarativeKeys.includes(key as DeclarativeKey);
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function installSettings(path: string) {
  if (!statSync(path, { throwIfNoEntry: false })) return;
  const settings = Bun.TOML.parse(readFileSync(path, "utf8"));
  if (!isRecord(settings) || settings.install === undefined) return;
  if (!isRecord(settings.install)) throw new Error(`invalid install settings in ${path}`);
  return settings.install;
}

function bunGlobalDirectory() {
  const env = process.env;
  if (env.BUN_INSTALL_GLOBAL_DIR) return resolve(env.BUN_INSTALL_GLOBAL_DIR);
  const config = env.XDG_CONFIG_HOME || homedir();
  const globalDir = installSettings(join(config, ".bunfig.toml"))?.globalDir;
  if (globalDir !== undefined && typeof globalDir !== "string")
    throw new Error("invalid Bun globalDir");
  if (globalDir)
    return globalDir.startsWith("~/")
      ? resolve(homedir(), globalDir.slice(2))
      : resolve(config, globalDir);
  return join(
    env.BUN_INSTALL || join(env.XDG_CACHE_HOME || homedir(), ".bun"),
    "install",
    "global",
  );
}

function cargoRoot() {
  if (process.env.CARGO_INSTALL_ROOT) return resolve(process.env.CARGO_INSTALL_ROOT);
  const home = process.env.CARGO_HOME || join(homedir(), ".cargo");
  const legacy = join(home, "config");
  const config = statSync(legacy, { throwIfNoEntry: false }) ? legacy : join(home, "config.toml");
  const root = installSettings(config)?.root;
  if (root === undefined) return home;
  if (typeof root !== "string" || !root) throw new Error(`invalid Cargo install.root: ${config}`);
  return root.includes("/") ? resolve(home, "..", root) : resolve(root);
}

function queryEnv(manager: string | undefined) {
  const env = { ...process.env, LC_ALL: "C" };
  if (manager === "bun") return { ...env, BUN_INSTALL_BIN: process.cwd() };
  if (manager === "cargo") return { ...env, RUSTUP_AUTO_INSTALL: "0" };
  if (manager === "uv") return { ...env, UV_NO_CACHE: "1" };
  if (manager === "go")
    return {
      ...env,
      GOTOOLCHAIN: "local",
      GOENV:
        process.env.GOENV ||
        join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "go", "env"),
      XDG_CONFIG_HOME: "/dev/null",
    };
  if (manager === "npm")
    return {
      ...env,
      npm_config_cache: "/dev/null",
      npm_config_logs_max: "0",
      npm_config_update_notifier: "false",
    };
  return env;
}

const systemRuntime: Runtime = {
  hasStore(manager) {
    if (manager === "cargo") {
      const root = cargoRoot();
      return [".crates.toml", ".crates2.json"].some((name) =>
        statSync(join(root, name), { throwIfNoEntry: false }),
      );
    }
    const root =
      manager === "bun"
        ? bunGlobalDirectory()
        : process.env.FLATPAK_USER_DIR ||
          join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "flatpak");
    const stat = statSync(root, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error(`invalid ${manager} directory: ${root}`);
    return manager === "bun" || !!statSync(join(root, "repo"), { throwIfNoEntry: false });
  },
  which(command) {
    const executable = Bun.which(command);
    if (executable) return realpathSync(executable);
    if (!process.env.PATH) throw new Error("cannot inspect PATH");
    for (const directory of process.env.PATH.split(":")) {
      const candidate = join(directory, command);
      if (lstatSync(candidate, { throwIfNoEntry: false }))
        throw new Error(`not executable: ${candidate}`);
    }
    return null;
  },
  query(command) {
    const result = Bun.spawnSync([...command], {
      env: queryEnv(command[0]),
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      status: result.exitCode,
      stdout: result.stdout.toString().trim(),
      stderr: result.stderr.toString().trim(),
    };
  },
  execute(command, options) {
    const result = Bun.spawnSync([...command], {
      env: process.env,
      stdout: "inherit",
      stderr: "inherit",
      ...options,
    });
    if (result.exitCode !== 0) throw new Error(command.join(" "));
  },
  output(command) {
    const result = Bun.spawnSync([...command], {
      env: queryEnv(command[0]),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (result.exitCode !== 0)
      throw new Error(result.stderr.toString().trim() || command.join(" "));
    return result.stdout.toString().trim();
  },
  outputAllowFailure(command) {
    const result = Bun.spawnSync([...command], { stdout: "pipe", stderr: "ignore" });
    return result.exitCode === 0 ? result.stdout.toString().trim() : "";
  },
  succeeds(command) {
    try {
      return Bun.spawnSync([...command], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    } catch {
      return false;
    }
  },
  log(message) {
    console.log(message);
  },
  error(message) {
    console.error(message);
  },
};

export async function run(
  arguments_: readonly string[],
  readConfig = () => Bun.file(configPath).text(),
  runtime: Runtime = systemRuntime,
  readMarking = () => Bun.file(markingPath).text(),
): Promise<number> {
  const [command] = arguments_;
  if (arguments_.length !== 1 || (command !== "sync" && command !== "diff")) {
    runtime.error("usage: bun undotfiles/install/linux.ts <sync|diff>");
    return 1;
  }

  try {
    const profile = await readInstallProfile(readMarking);
    runtime.log(`install profile: ${profile}`);
    if (command === "sync" && profile !== "dev")
      runtime.execute(["sudo", "-v"], { stdin: "inherit" });

    let config: ProfileEntries;
    try {
      config = parseConfig(await readConfig());
      if (profile === "dev" && config.dev.length === 0)
        throw new Error("dev profile requires at least one entry under dev");
    } catch (error) {
      throw new Error(`config error: ${message(error)}`);
    }

    if (command === "sync" && profile === "dev")
      runtime.execute(["sudo", "-v"], { stdin: "inherit" });
    const entries = [...config.dev];
    if (profile !== "dev") entries.push(...config.work);
    if (profile === "personal") entries.push(...config.personal);
    const bootstrap = new Bootstrap(entries, runtime);
    return command === "sync" ? await bootstrap.sync(profile) : await bootstrap.diff(profile);
  } catch (error) {
    runtime.error(message(error));
    return 1;
  }
}

if (import.meta.main) process.exitCode = await run(Bun.argv.slice(2));
