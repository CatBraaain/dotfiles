import { test } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const tmux = process.platform === "win32" ? Bun.which("tmux.exe") : null;
const waitTimeoutMs = 7_000;
const testTimeoutMs = 30_000;
const commandTimeoutMs = 2_500;
const pollIntervalMs = 30;
const sessionName = "watched";

test.skipIf(!tmux)(
  "Windows resize-window follows the console resize of an attached watcher and keeps window-size latest",
  async () => {
    const fixture = new ResizeFixture();
    try {
      fixture.createSession();
      const watcher = fixture.startWatcher(sessionName);
      await waitFor("the watcher to start", () => watcher.output.includes("watching"));
      assert.equal(watcher.process.exitCode, null, watcher.output);
      assert.equal(fixture.paneSize(sessionName), "80x30");

      watcher.resize(120, 45);
      await waitFor(
        "the pane to follow the console resize",
        () => fixture.paneSize(sessionName) === "120x45",
      );
      assert.equal(fixture.windowSize(sessionName), "latest");
      assert.equal(watcher.process.exitCode, null, watcher.output);
    } finally {
      await fixture.close();
    }
  },
  testTimeoutMs,
);

type Watcher = {
  process: Bun.Subprocess;
  readonly output: string;
  resize(columns: number, rows: number): void;
};

class ResizeFixture {
  private readonly root = mkdtempSync(join(tmpdir(), "pi-mux-resize-"));
  private readonly agent = join(this.root, "agent");
  private readonly conf = join(this.root, ".config", "psmux", "pi.conf");
  private readonly socket = join(this.root, "server.sock");
  private readonly driver = join(this.root, "resize-driver.ts");
  private readonly watchers: Watcher[] = [];
  private readonly env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) =>
          !/^(TMUX(?:_PANE)?|PSMUX_.*|PI_.*|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TMP|TEMP|PATH|BUN_OPTIONS)$/i.test(
            key,
          ),
      ),
    ),
    HOME: this.root,
    USERPROFILE: this.root,
    APPDATA: this.root,
    LOCALAPPDATA: this.root,
    TMP: this.root,
    TEMP: this.root,
    PI_CODING_AGENT_DIR: this.agent,
    PI_TMUX_SOCKET: this.socket,
    PSMUX_DATA_DIR: join(this.root, "registry"),
    PSMUX_NO_WARM: "1",
    PSMUX_CONFIG_FILE: this.conf,
    PATH: `${dirname(tmux ?? "")};${process.env.PATH ?? ""}`,
  };

  constructor() {
    for (const directory of [dirname(this.conf), this.agent, this.env.PSMUX_DATA_DIR])
      mkdirSync(directory, { recursive: true });
    writeFileSync(this.conf, "set -g exit-empty off\nset -g remain-on-exit on\n");
    writeFileSync(this.driver, resizeDriver);
  }

  createSession() {
    const sleeper = [
      "--",
      join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      "-NoProfile",
      "-EncodedCommand",
      Buffer.from("Start-Sleep -Seconds 60", "utf16le").toString("base64"),
    ];
    assert.equal(
      this.control(["new-session", "-d", "-s", sessionName, "-x", "80", "-y", "30", ...sleeper])
        .exitCode,
      0,
    );
  }

  startWatcher(name: string): Watcher {
    let output = "";
    const decoder = new TextDecoder();
    const subprocess = Bun.spawn([process.execPath, this.driver, name], {
      cwd: this.root,
      env: this.env,
      terminal: {
        cols: 80,
        rows: 30,
        data(_terminal, bytes) {
          output += decoder.decode(bytes, { stream: true });
        },
      },
      windowsHide: true,
    });
    const watcher: Watcher = {
      process: subprocess,
      get output() {
        return output;
      },
      resize(columns, rows) {
        subprocess.terminal?.resize(columns, rows);
      },
    };
    this.watchers.push(watcher);
    return watcher;
  }

  paneSize(name: string): string {
    return this.query("display-message", "-p", "-t", `=${name}`, "#{pane_width}x#{pane_height}");
  }

  windowSize(name: string): string {
    return this.query("show-options", "-w", "-v", "-t", `=${name}`, "window-size");
  }

  query(...args: string[]): string {
    const result = this.control(args);
    assert.equal(result.exitCode, 0, `${args.join(" ")}: ${result.stderr.toString()}`);
    return result.stdout.toString().trim();
  }

  private control(args: string[]) {
    return Bun.spawnSync([tmux!, "-S", this.socket, "-f", this.conf, ...args], {
      cwd: this.root,
      env: this.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: commandTimeoutMs,
      windowsHide: true,
    });
  }

  async close() {
    this.control(["kill-server"]);
    for (const watcher of this.watchers) {
      if (watcher.process.exitCode === null) watcher.process.kill();
      await watcher.process.exited;
      watcher.process.terminal?.close();
    }
    await waitFor("the fixture directory to be removable", () => {
      try {
        rmSync(this.root, { recursive: true, force: true });
        return true;
      } catch (error) {
        if (!["EBUSY", "ENOTEMPTY", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? ""))
          throw error;
        return false;
      }
    });
  }
}

async function waitFor(description: string, condition: () => boolean) {
  const deadline = performance.now() + waitTimeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await Bun.sleep(pollIntervalMs);
  }
}

const resizeDriver = `
import { tmuxConfiguration } from ${JSON.stringify(join(import.meta.dir, "..", "configuration.ts"))};
import { watchWindowsClientResize } from ${JSON.stringify(join(import.meta.dir, "windows-client-resize.ts"))};
const name = process.argv[2];
const watching = watchWindowsClientResize(tmuxConfiguration(), name, { exitCode: null });
console.log("watching");
await watching;
console.log("stopped");
`;
