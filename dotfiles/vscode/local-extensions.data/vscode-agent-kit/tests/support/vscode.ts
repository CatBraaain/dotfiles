import { _electron as electron, expect, test as baseTest } from "playwright/test";
import type {
  ElectronApplication,
  Frame,
  Page,
  PlaywrightWorkerArgs,
  TestInfo,
} from "playwright/test";
import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type { PiMuxCurrentSession, PiMuxLastRun, PiMuxWorkspace } from "../../src/pi-mux";
import {
  FIXTURE_MODEL,
  FIXTURE_PROVIDER,
  startFixedResponseProvider,
  type FixedResponseProvider,
} from "./fixed-response-provider";

const root = resolve(__dirname, "../..");
const dotfiles = process.env.PI_REVIEW_DOTFILES ?? resolve(root, "../../..");
const realPi = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
let compiledPiMux: string | undefined;
const executablePath =
  process.env.PI_REVIEW_VSCODE ??
  join(homedir(), ".cache/agent-kit-screenshots/vscode-1.138.0/VSCode-linux-x64/code");

/** Project root handed to --extensionDevelopmentPath when launching VS Code. */
export const extensionRoot = root;
/** The fixed-version VS Code executable the e2e fixture launches. */
export const vscodeExecutablePath = executablePath;

interface SessionFixture {
  id: string;
  cwd: string;
  session: string;
  original: string;
}

export interface Snapshot {
  hostPid: number;
  maxOwnedDisplays: number;
  maxTerminalTabs: number;
  folders: string[];
  workspaceFileScheme?: string;
  /** `window.title` configuration inspection recorded by the probe. */
  windowTitle?: {
    key: string;
    defaultValue?: string;
    globalValue?: string;
    workspaceValue?: string;
    workspaceFolderValue?: string;
  };
  activeEditor?: string;
  terminals: {
    name: string;
    pid: number;
    exit?: unknown;
    owned: boolean;
    options?: { name?: string };
  }[];
  tabs: {
    label: string;
    active: boolean;
    terminal: boolean;
    uri?: string;
    original?: string;
    modified?: string;
  }[];
}

export class VSCodeFixture {
  readonly directory = fixtureDirectory();
  readonly muxSocket = join(this.directory, "runtime/mux/server.sock");
  private readonly startupLock = join(this.directory, "runtime/startup.lock");
  private readonly closedFile = join(this.directory, "runtime/closed");
  readonly env: Record<string, string> = {
    PATH: `${join(this.directory, "bin")}:${process.env.PATH ?? ""}`,
    NODE_PATH: join(this.directory, "agent/node_modules"),
    HOME: join(this.directory, "home"),
    USER: "fixture",
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    DISPLAY: process.env.DISPLAY ?? "",
    XAUTHORITY: process.env.XAUTHORITY ?? "",
    XDG_RUNTIME_DIR: join(this.directory, "runtime"),
    XDG_CONFIG_HOME: join(this.directory, "home/.config"),
    XDG_CACHE_HOME: join(this.directory, "cache"),
    XDG_DATA_HOME: join(this.directory, "data"),
    PI_CODING_AGENT_DIR: join(this.directory, "agent"),
    PI_CODING_AGENT_SESSION_DIR: join(this.directory, "agent/sessions"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_REVIEW_BASE: this.directory,
    PI_TMUX_SOCKET: this.muxSocket,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  readonly sessions: Record<string, SessionFixture> = {};
  readonly gitBefore: Record<string, string> = {};
  folderMode = false;
  readonly browsingFile = join(this.directory, "other", "browse.txt");
  responseProvider?: FixedResponseProvider;
  app!: ElectronApplication;
  page!: Page;
  private readonly shells = new Set<ReturnType<typeof spawn>>();
  private traceStarted = false;
  private readonly projectDirectories = { A: "project-a", B: "worktree/project-b" };

  prepare(): void {
    this.prepareRepositories();
    this.prepareSessions();
    this.prepareHost();
    this.preparePiMux();
    const registeredCwds = [this.sessions.A.cwd, this.sessions.B.cwd, this.sessions.External.cwd];
    for (const cwd of new Set(registeredCwds)) {
      this.piMux(["workspace", "register", cwd]);
    }
  }

  piMux(args: string[]): string {
    return execFileSync(join(this.directory, "bin/pi-mux"), args, {
      env: this.env,
      encoding: "utf8",
    });
  }

  listWorkspaces(): PiMuxWorkspace[] {
    return JSON.parse(this.piMux(["list", "--active", "--json"])) as PiMuxWorkspace[];
  }

  async launch(): Promise<void> {
    if (!existsSync(executablePath))
      throw new Error(
        `VS Code 1.138.0 is required at ${executablePath}; run bun run setup once or set PI_REVIEW_VSCODE.`,
      );
    this.app = await electron.launch({
      executablePath,
      env: this.env,
      args: [
        "--no-sandbox",
        `--extensionDevelopmentPath=${root}`,
        `--user-data-dir=${join(this.directory, "userdata")}`,
        `--extensions-dir=${join(this.directory, "extensions")}`,
        "--disable-workspace-trust",
        "--skip-welcome",
        "--skip-release-notes",
        "--new-window",
        "--window-size=1600,1000",
        ...(this.folderMode
          ? [dirname(this.browsingFile), this.browsingFile]
          : [join(this.directory, "fixture.code-workspace")]),
      ],
      timeout: 30_000,
    });
    await this.app.context().tracing.start({ screenshots: true, snapshots: true, sources: true });
    this.traceStarted = true;
    this.page = await this.app.firstWindow();
    await this.page.locator(".monaco-workbench").waitFor();
    await expect.poll(() => this.snapshot().hostPid).toBeGreaterThan(0);
  }

  async close(tracePath?: string): Promise<void> {
    write(this.closedFile, "closed\n");
    try {
      if (this.app && this.traceStarted) {
        this.traceStarted = false;
        await this.app.context().tracing.stop({ path: tracePath });
      }
    } finally {
      try {
        if (this.app) await this.app.close();
      } finally {
        for (const shell of this.shells) shell.kill();
        if (existsSync(join(this.directory, "bin/pi-mux"))) {
          execFileSync(
            "flock",
            ["-w", "30", "-o", this.startupLock, compiledPiMux!, "stop", "--force"],
            {
              env: this.env,
              encoding: "utf8",
            },
          );
        }
      }
    }
  }

  snapshot(): Snapshot {
    const file = join(this.directory, "snapshot.json");
    if (!existsSync(file))
      return {
        hostPid: 0,
        maxOwnedDisplays: 0,
        maxTerminalTabs: 0,
        folders: [],
        terminals: [],
        tabs: [],
      };
    return JSON.parse(readFileSync(file, "utf8")) as Snapshot;
  }

  async sessionFrame(): Promise<Frame> {
    const tab = this.page
      .getByRole("tab", { name: "Agent Kit", exact: true })
      .describe("Sessions sidebar");
    if ((await tab.getAttribute("aria-selected")) !== "true") await tab.click();
    let readyFrame: Frame | undefined;
    await expect
      .poll(async () => {
        for (const frame of this.page.frames()) {
          try {
            if (await frame.locator(".group-header").count()) {
              readyFrame = frame;
              return true;
            }
          } catch (error) {
            if (!frame.isDetached()) throw error;
          }
        }
        return false;
      })
      .toBe(true);
    return readyFrame!;
  }

  async selectSession(key: string): Promise<void> {
    const frame = await this.sessionFrame();
    const session = this.sessions[key];
    const row = frame.locator(`[data-session="${session.id}"]`).describe(`${key} saved session`);
    const modeToggle = frame
      .locator(`[data-mode-toggle="${session.cwd}"]`)
      .describe(`${key} workspace All toggle`);
    if ((await modeToggle.getAttribute("data-mode")) === "active")
      await modeToggle.click({ steps: 15 });
    await row.locator(".session-name").describe(`${key} session name`).click({ steps: 15 });
  }

  setSessionPhase(
    key: string,
    phase: string | null,
    lastRun?: PiMuxLastRun,
    title: string | null = null,
  ): void {
    const { id, session } = this.sessions[key];
    if (lastRun !== undefined) {
      const entry = {
        type: "custom",
        id: randomUUID().slice(0, 8),
        parentId: null,
        timestamp: new Date().toISOString(),
        customType: "pi-mux-last-run",
        data: { sessionId: id, ...lastRun },
      };
      appendFileSync(session, JSON.stringify(entry) + "\n");
    }
    this.publishState(
      key,
      phase === null ? ["--clear"] : [phase, "--title", JSON.stringify(title)],
    );
  }

  publishState(key: string, args: string[]): void {
    const runtime = this.sessionRuntime(key);
    if (runtime === undefined) throw new Error(`Pi-mux runtime not found for session ${key}`);
    const { id, pid, serverPid } = runtime;
    const token = readFileSync(join(this.directory, "runtime/pi", String(pid)), "utf8").split(
      "\0",
    )[2];
    const source = JSON.stringify({ socket: this.muxSocket, serverPid, pid, token });
    this.piMux(["state", id, ...args, "--source", source]);
  }

  async activateSession(key: string): Promise<void> {
    const frame = await this.sessionFrame();
    const session = this.sessions[key];
    const mode = frame
      .locator(`[data-mode-toggle="${session.cwd}"]`)
      .describe(`${key} workspace All toggle`);
    if ((await mode.getAttribute("data-mode")) === "active") await mode.click();
    const row = frame
      .locator(".session-row")
      .filter({ has: frame.locator(`[data-session="${session.id}"]`) })
      .describe(`${key} conversation`);
    await expect(row).toBeVisible();
    const activate = row
      .locator(`[data-activate="${session.id}"]`)
      .describe(`${key} explicit normal open`);
    if (await activate.count()) await activate.click({ steps: 15 });
    await expect(row).not.toHaveClass(/inactive/);
  }

  async expectPiVisible(cwd?: string): Promise<void> {
    if (cwd !== undefined) {
      await expect.poll(() => this.displayClient()?.cwd).toBe(cwd);
    }
    await expect
      .poll(() => this.snapshot().tabs.some((tab) => tab.terminal && tab.active))
      .toBe(true);
    const input = this.page
      .getByRole("textbox", { name: /^Terminal [0-9]+/ })
      .describe("Shared Pi TUI input");
    await expect(input).toBeVisible();
    await expect
      .poll(() => this.snapshot().terminals.filter((terminal) => terminal.owned))
      .toHaveLength(1);
    await expect.poll(() => this.snapshot().tabs.filter((tab) => tab.terminal)).toHaveLength(1);
    expect(this.snapshot().maxOwnedDisplays).toBe(1);
    expect(this.snapshot().maxTerminalTabs).toBe(1);
  }

  async expectNativeDisplay(key: string): Promise<string> {
    const { cwd } = this.sessions[key];
    await expect
      .poll(() => this.sessionRuntime(key), { message: `Live Pi runtime for ${key}` })
      .toBeDefined();
    const runtime = this.sessionRuntime(key)!;
    await this.expectPiVisible(cwd);
    await expect
      .poll(() => this.displayClient())
      .toMatchObject({
        id: runtime.id,
        cwd,
        file: this.sessions[key].session,
      });
    const nativeTitle = `π - Fixture ${key} - ${basename(cwd)}`;
    await expect
      .poll(() =>
        this.snapshot()
          .terminals.filter((terminal) => terminal.owned)
          .map(({ name }) => name),
      )
      .toEqual([nativeTitle]);
    await expect
      .poll(() =>
        this.snapshot()
          .tabs.filter((tab) => tab.terminal)
          .map(({ label, active }) => ({ label, active })),
      )
      .toEqual([{ label: nativeTitle, active: true }]);
    const tab = this.page.locator(".tabs-container [role=tab]").describe("Native Pi display tab");
    await expect(tab.locator(".label-name")).toHaveText(nativeTitle);
    await expect(tab.locator(".label-description")).toHaveText("~");
    const display = this.snapshot().terminals.find((terminal) => terminal.owned)!;
    expect(readlinkSync(`/proc/${display.pid}/cwd`)).toBe(join(this.directory, "home"));
    if (existsSync(this.sessions[key].session)) {
      const frame = await this.sessionFrame();
      await expect(
        frame
          .locator(`.session-row.selected [data-session="${this.sessions[key].id}"]`)
          .describe("Selected connected conversation"),
      ).toBeVisible();
      await expect(
        frame
          .getByText("Refreshing sessions…", { exact: true })
          .describe("Pending session refresh"),
      ).toHaveCount(0);
    }
    return nativeTitle;
  }

  sessionRuntime(key: string) {
    const { id, cwd } = this.sessions[key];
    return this.piProcesses().find((entry) => entry.cwd === cwd && entry.id === id);
  }

  displayClient(): (PiMuxCurrentSession & { clientPid: number }) | undefined {
    const pid = this.snapshot().terminals.find((terminal) => terminal.owned)?.pid;
    if (!pid) return undefined;
    const clients = JSON.parse(
      this.piMux(["list", "--displayed", "--json", "--client-pid", String(pid)]),
    ) as (PiMuxCurrentSession & { clientPid: number })[];
    if (clients.length > 1) throw new Error(`Ambiguous display for Terminal PID ${pid}`);
    return clients[0];
  }

  async reloadWindow(): Promise<void> {
    const previousPid = this.snapshot().hostPid;
    const navigated = this.page.waitForEvent("framenavigated", {
      predicate: (frame) => frame === this.page.mainFrame(),
    });
    await this.runFixtureCommand("Developer: Reload Window");
    await navigated;
    this.page = await this.app.firstWindow();
    await this.page.locator(".monaco-workbench").waitFor();
    await expect.poll(() => this.snapshot().hostPid).not.toBe(previousPid);
  }

  async restartExtensionHost(): Promise<void> {
    const previousPid = this.snapshot().hostPid;
    await this.page.keyboard.press("F1");
    const command = this.page.locator(".quick-input-widget input").describe("Command palette");
    await command.fill(">Developer: Restart Extension Host");
    await command.press("Enter");
    await expect.poll(() => this.snapshot().hostPid).not.toBe(previousPid);
  }

  /** Runs a fixture probe command through the command palette. */
  private async runFixtureCommand(title: string): Promise<void> {
    await this.page.keyboard.press("F1");
    const command = this.page
      .locator(".quick-input-widget input")
      .describe("Fixture command palette");
    await command.fill(`>${title}`);
    await command.press("Enter");
  }

  /** Opens a text file in an editor tab via the fixture probe. */
  async openTextFile(relativePath: string): Promise<void> {
    write(
      join(this.directory, "fixture-file.json"),
      JSON.stringify({ file: join(this.directory, relativePath) }),
    );
    await this.runFixtureCommand("Fixture: Open File");
    await expect
      .poll(() => this.snapshot().tabs.some((tab) => tab.uri?.endsWith(relativePath)))
      .toBe(true);
  }

  /** Swaps the last two workspace folders via the fixture probe. */
  async swapLastTwoFolders(): Promise<void> {
    await this.runFixtureCommand("Fixture: Swap Last Two Folders");
  }

  async openLegacyDisplay(key: string): Promise<void> {
    const runtime = this.sessionRuntime(key)!;
    await this.closePiDisplay();
    write(
      join(this.directory, "legacy-display.json"),
      JSON.stringify({ id: runtime.id, cwd: runtime.cwd }),
    );
    await this.page.keyboard.press("F1");
    const command = this.page
      .locator(".quick-input-widget input")
      .describe("Legacy display fixture command");
    await command.fill(">Fixture: Open Legacy Pi Display");
    await command.press("Enter");
    await this.expectPiVisible(runtime.cwd);
    await expect
      .poll(() =>
        this.snapshot()
          .terminals.filter((terminal) => terminal.owned)
          .map((terminal) => terminal.options?.name),
      )
      .toEqual(["Pi"]);
    await expect(this.page.locator(".tabs-container [role=tab] .label-name")).toHaveText("Pi");
  }

  async closePiDisplay(): Promise<void> {
    const label = this.snapshot().tabs.find((tab) => tab.terminal && tab.active)!.label;
    await this.page
      .getByRole("tab", { name: label, exact: true })
      .getByRole("button", { name: "Close (Ctrl+W)", exact: true })
      .describe("Close only the shared Pi display")
      .click();
    await expect
      .poll(() => this.snapshot().terminals.filter((terminal) => terminal.owned))
      .toHaveLength(0);
    await expect.poll(() => this.snapshot().tabs.filter((tab) => tab.terminal)).toHaveLength(0);
  }

  piProcesses() {
    const records = join(this.directory, "runtime/pi");
    if (!existsSync(records)) return [];
    return readdirSync(records).flatMap((name) => {
      const pid = Number(name);
      const [id, parent, token, ...args] = readFileSync(join(records, name), "utf8").split("\0");
      if (!token) return [];
      try {
        const cwd = readlinkSync(`/proc/${pid}/cwd`);
        const env = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
        if (!env.includes(`PI_TMUX_LAUNCH_TOKEN=${token}`)) return [];
        return [{ id, pid, serverPid: Number(parent), cwd, args: args.slice(0, -1) }];
      } catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
        throw error;
      }
    });
  }

  startShell(cwd: string) {
    const shell = spawn("/bin/bash", ["--noprofile", "--norc"], { env: this.env, cwd });
    this.shells.add(shell);
    shell.on("exit", () => this.shells.delete(shell));
    return shell;
  }

  gitState(cwd: string): string {
    return (
      this.git(cwd, ["status", "--porcelain=v1"]) +
      "\n" +
      this.git(cwd, ["diff", "--binary"]) +
      "\n" +
      this.git(cwd, ["ls-files", "--stage"])
    );
  }

  private prepareRepositories(): void {
    mkdirSync(join(this.directory, "home"), { recursive: true });
    const main = join(this.directory, this.projectDirectories.A);
    mkdirSync(main);
    this.git(main, ["init", "-b", "fixture-a"]);
    write(join(main, "same.txt"), "BASE\n");
    write(join(main, "z-preferred.txt"), "BASE preferred\n");
    const files = ["same.txt", "z-preferred.txt"]
      .map((name) => {
        const blob = this.git(main, ["hash-object", "-w", name]);
        return `100644 blob ${blob}\t${name}\n`;
      })
      .sort()
      .join("");
    const tree = this.git(main, ["mktree"], files);
    const commit = this.git(main, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit-tree",
      tree,
      "-m",
      "Fixture",
    ]);
    this.git(main, ["update-ref", "refs/heads/fixture-a", commit]);
    this.git(main, ["read-tree", commit]);
    const worktree = join(this.directory, this.projectDirectories.B);
    this.git(main, ["worktree", "add", "-b", "fixture-b", worktree]);
    const external = join(this.directory, "external");
    this.git(main, ["worktree", "add", "-b", "fixture-external", external]);
    for (const [key, cwd] of [
      ["A", main],
      ["B", worktree],
      ["External", external],
    ]) {
      write(join(cwd, "same.txt"), `${key} changed\n`);
      write(join(cwd, "z-preferred.txt"), `${key} preferred\n`);
      this.gitBefore[cwd] = this.gitState(cwd);
    }
    mkdirSync(join(this.directory, "other"));
  }

  private prepareSessions(): void {
    const cwds = {
      A: this.projectDirectories.A,
      External: "external",
      Missing: "missing",
      Deleted: this.projectDirectories.A,
      B: this.projectDirectories.B,
    };
    for (const [key, relativeCwd] of Object.entries(cwds)) {
      const id = randomUUID();
      const cwd = join(this.directory, relativeCwd);
      const timestamp = "2026-10-22T00:00:00.000Z";
      const original =
        [
          { type: "session", version: 3, id, timestamp, cwd },
          {
            type: "session_info",
            id: randomUUID().slice(0, 8),
            parentId: null,
            timestamp,
            name: `Fixture ${key}`,
          },
        ]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n";
      const session = join(
        this.directory,
        "agent/sessions",
        `${timestamp.replace(/[:.]/g, "-")}_${id}.jsonl`,
      );
      write(session, original);
      this.sessions[key] = { id, cwd, session, original };
    }
    const newestBTime = new Date(statSync(this.sessions.B.session).mtimeMs + 1000);
    utimesSync(this.sessions.B.session, newestBTime, newestBTime);
    write(join(this.directory, "fixtures.json"), JSON.stringify(this.sessions, null, 2));
  }

  private preparePiMux(): void {
    const source = join(dotfiles, ".local/cli.exact/pi-mux/src/main.ts");
    if (compiledPiMux === undefined) {
      const buildDirectory = fixtureDirectory();
      compiledPiMux = join(buildDirectory, "pi-mux");
      execFileSync("bun", ["build", "--compile", source, "--outfile", compiledPiMux]);
    }
    for (const directory of [
      "bin",
      "runtime",
      "runtime/pi",
      "agent/extensions/pi-extensions/pi-mux-bridge",
      "agent/extensions/pi-extensions/agents",
      "agent/extensions/pi-extensions/send-delay",
      "agent/extensions/pi-extensions/tools",
    ]) {
      mkdirSync(join(this.directory, directory), { recursive: true, mode: 0o700 });
    }
    const bin = join(this.directory, "bin");
    symlinkSync(realPi, join(bin, "real-pi"));
    writeFileSync(
      join(bin, "pi"),
      `#!/bin/sh
set -eu
printf '%s\\0' "$PI_TMUX_SESSION_ID" "$PPID" "$PI_TMUX_LAUNCH_TOKEN" "$@" > "${this.directory}/runtime/pi/$$"
exec "${bin}/real-pi" "$@"
`,
      { mode: 0o700 },
    );
    writeFileSync(join(bin, "uvx"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    writeFileSync(
      join(bin, "pi-mux"),
      `#!/bin/sh
if [ "$PI_TMUX_SOCKET" != "${this.muxSocket}" ]; then
  echo "Fixture rejected non-isolated pi-mux command" >&2
  exit 64
fi
case "$1:$2" in
  new:*|open:*|restore:*|restart:*|inspect:--create-dispatch-worker|inspect:--dispatch-*ticket)
    exec flock -s -o "${this.startupLock}" /bin/sh -c '
      if [ -e "${this.closedFile}" ]; then
        echo "Fixture pi-mux environment is closed" >&2
        exit 64
      fi
      exec "$@"
    ' sh "${compiledPiMux}" "$@"
    ;;
esac
exec "${compiledPiMux}" "$@"
`,
      { mode: 0o700 },
    );
    const agentSource = join(dotfiles, ".pi/agent");
    // Copy every bridge source file, not a fixed list: the extension imports
    // sibling modules (e.g. messages.ts), and a missing copy makes Pi crash
    // before startup inside the fixture (ticket 20261121-134009).
    const bridgeSource = join(agentSource, "extensions.exact/pi-extensions/pi-mux-bridge");
    for (const name of readdirSync(bridgeSource).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    ))
      copyFileSync(
        join(bridgeSource, name),
        join(this.directory, "agent/extensions/pi-extensions/pi-mux-bridge", name),
      );
    for (const dependency of ["agents/session-path.ts", "send-delay/status.ts"]) {
      copyFileSync(
        join(agentSource, "extensions.exact/pi-extensions", dependency),
        join(this.directory, "agent/extensions/pi-extensions", dependency),
      );
    }
    write(
      join(this.directory, "agent/extensions/pi-extensions/index.ts"),
      `export { default } from "./pi-mux-bridge/extension.ts";\n`,
    );
    const sourceModules = join(agentSource, "node_modules");
    const installedModules = join(homedir(), ".pi/agent/node_modules");
    symlinkSync(
      existsSync(sourceModules) ? sourceModules : installedModules,
      join(this.directory, "agent/node_modules"),
    );
    const guardrails = join(this.directory, "guardrails.yaml");
    write(
      guardrails,
      `read:\n  - allow: "*"\nwrite:\n  - allow: ${JSON.stringify(this.directory)}\ncommands:\n  - ".*":\n      - allow: []\n`,
    );
    write(
      join(this.directory, "agent/extensions/fixture-tools.ts"),
      `import tools from ${JSON.stringify(join(agentSource, "extensions.exact/pi-extensions/tools/extension.ts"))};\nexport default function (pi) { tools(pi, ${JSON.stringify(guardrails)}); }\n`,
    );
    write(
      join(this.directory, "agent/settings.json"),
      JSON.stringify({
        quietStartup: true,
        defaultProjectTrust: "never",
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );
    write(
      join(this.directory, "pi-mux-fixture.json"),
      JSON.stringify(
        { source, binary: compiledPiMux, realPi, socket: this.muxSocket, env: this.env },
        null,
        2,
      ),
    );
  }

  private prepareHost(): void {
    const settings = {
      "workbench.startupEditor": "none",
      "update.mode": "none",
      "telemetry.telemetryLevel": "off",
      "extensions.ignoreRecommendations": true,
      "security.workspace.trust.enabled": false,
      "workbench.secondarySideBar.defaultVisibility": "hidden",
      "git.openRepositoryInParentFolders": "never",
      "git.detectSubmodules": false,
      "files.simpleDialog.enable": true,
      ...(this.folderMode ? { "window.dialogStyle": "custom" } : {}),
      "terminal.integrated.profiles.linux": {
        fixture: { path: "/bin/bash", args: ["--noprofile", "--norc"] },
      },
      "terminal.integrated.defaultProfile.linux": "fixture",
      "terminal.integrated.shellIntegration.enabled": false,
      "terminal.integrated.tabs.title": "${sequence}",
      "terminal.integrated.confirmOnKill": "never",
    };
    write(join(this.directory, "userdata/User/settings.json"), JSON.stringify(settings));
    if (this.folderMode) {
      write(this.browsingFile, "Browsing fixture\n");
    } else {
      const agentsWorkspace = join(this.directory, "home", ".agents", "workspace");
      mkdirSync(agentsWorkspace, { recursive: true });
      write(
        join(this.directory, "fixture.code-workspace"),
        JSON.stringify({
          folders: [agentsWorkspace, this.sessions.A.cwd, this.sessions.B.cwd].map((path) => ({
            path,
          })),
        }),
      );
    }
    const probe = join(this.directory, "extensions/fixture.probe-0.0.1");
    write(
      join(probe, "package.json"),
      JSON.stringify({
        name: "probe",
        publisher: "fixture",
        version: "0.0.1",
        engines: { vscode: "^1.85.0" },
        main: "index.cjs",
        activationEvents: ["onStartupFinished"],
        contributes: {
          commands: [
            { command: "fixture.openLegacyDisplay", title: "Fixture: Open Legacy Pi Display" },
            { command: "fixture.openFile", title: "Fixture: Open File" },
            { command: "fixture.swapLastFolders", title: "Fixture: Swap Last Two Folders" },
          ],
        },
      }),
    );
    copyFileSync(join(root, "tests/support/probe.cjs"), join(probe, "index.cjs"));
  }

  private git(cwd: string, args: string[], input?: string): string {
    return execFileSync("git", ["-C", cwd, ...args], {
      input,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: join(this.directory, "home"),
        GIT_CONFIG_NOSYSTEM: "1",
      },
    }).trim();
  }
}

function fixtureDirectory(): string {
  const parent = "/tmp/work/vscode-agent-kit/pi-mux-runtime";
  mkdirSync(parent, { recursive: true });
  return mkdtempSync(join(parent, "fixture-"));
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export const test = baseTest.extend<{
  host: VSCodeFixture;
  fixedResponse: boolean;
  folderMode: boolean;
  withTicketCli: boolean;
}>({
  fixedResponse: [false, { option: true }],
  folderMode: [false, { option: true }],
  withTicketCli: [false, { option: true }],
  host: provideVSCodeFixture,
});

export async function provideVSCodeFixture(
  {
    playwright,
    fixedResponse,
    folderMode,
    withTicketCli,
  }: Pick<PlaywrightWorkerArgs, "playwright"> & {
    fixedResponse: boolean;
    folderMode?: boolean;
    withTicketCli?: boolean;
  },
  use: (host: VSCodeFixture) => Promise<void>,
  testInfo: TestInfo,
): Promise<void> {
  void playwright;
  const host = new VSCodeFixture();
  host.folderMode = folderMode ?? false;
  let tracePath: string | undefined;
  let failed = false;
  try {
    host.prepare();
    if (withTicketCli) {
      const ticketSource = join(dotfiles, ".agents/cli.exact/ticket/src/main.ts");
      execFileSync("bun", [
        "build",
        "--compile",
        ticketSource,
        "--outfile",
        join(host.directory, "bin/ticket"),
      ]);
    }
    tracePath = testInfo.outputPath("electron-trace.zip");
    if (fixedResponse) {
      host.responseProvider = await startFixedResponseProvider();
      const settingsPath = join(host.directory, "agent/settings.json");
      write(
        settingsPath,
        JSON.stringify({
          ...JSON.parse(readFileSync(settingsPath, "utf8")),
          defaultProvider: FIXTURE_PROVIDER,
          defaultModel: FIXTURE_MODEL,
        }),
      );
      write(
        join(host.directory, "agent/models.json"),
        JSON.stringify({
          providers: {
            [FIXTURE_PROVIDER]: {
              baseUrl: host.responseProvider.baseUrl,
              api: "openai-completions",
              apiKey: "fixture-not-a-secret",
              models: [{ id: FIXTURE_MODEL, contextWindow: 128000, maxTokens: 1024 }],
            },
          },
        }),
      );
    }
    await host.launch();
    if (!folderMode) {
      await test.step("Check the A/B work folder paths and names", async () => {
        const frame = await host.sessionFrame();
        for (const key of ["A", "B"]) {
          const expectedName = key === "A" ? "project-a" : "project-b";
          const relativeDirectory = key === "A" ? expectedName : join("worktree", expectedName);
          expect(host.sessions[key].cwd).toBe(join(host.directory, relativeDirectory));
          await expect(
            frame
              .getByTitle(host.sessions[key].cwd, { exact: true })
              .locator(".group-title")
              .describe(`${key} work folder name`),
          ).toHaveText(expectedName);
        }
      });
    }
    expect(JSON.parse(host.piMux(["inspect", "--paths"]))).toEqual({ socket: host.muxSocket });
    await use(host);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      try {
        await testInfo.attach("fixture and public API observation", {
          body: JSON.stringify(
            {
              directory: host.directory,
              piMux: JSON.parse(readFileSync(join(host.directory, "pi-mux-fixture.json"), "utf8")),
              sessions: host.sessions,
              snapshot: host.snapshot(),
            },
            null,
            2,
          ),
          contentType: "application/json",
        });
      } finally {
        try {
          await host.close(tracePath);
        } finally {
          await host.responseProvider?.close();
        }
      }
      if (tracePath !== undefined && existsSync(tracePath))
        await testInfo.attach("trace", {
          path: tracePath,
          contentType: "application/zip",
        });
    } catch (error) {
      if (!failed) throw error;
      console.error("Fixture teardown also failed:", error);
    }
  }
}

export { expect };
