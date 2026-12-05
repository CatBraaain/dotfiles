import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const source = join(import.meta.dir, "main.ts");
const bunExecutable = process.execPath;
const temporaryRoot = "/tmp/work/dotfiles/speed-up-pi-mux-history-tests";
const cacheDirectoryName = "history-titles";
const cacheFileMode = 0o600;
const cacheDirectoryMode = 0o700;

function groupEntry(sessionId: string, groupId: unknown) {
  return { type: "custom", customType: "agents.group", data: { sessionId, groupId } };
}

type Header = {
  type: "session";
  version: number;
  id: string;
  cwd: string;
  timestamp: string;
};

class HistoryCacheFixture {
  readonly directory: string;
  readonly agentDir: string;
  readonly cwd: string;
  readonly otherCwd: string;
  readonly sessionsDirectory: string;
  readonly cacheDirectory: string;
  readonly restoreState: string;
  readonly env: Record<string, string>;
  readonly preloads: string[] = [];

  constructor() {
    mkdirSync(temporaryRoot, { recursive: true });
    this.directory = join(temporaryRoot, randomUUID());
    this.agentDir = join(this.directory, "agent");
    this.cwd = join(this.directory, "workspace");
    this.otherCwd = join(this.directory, "other-workspace");
    this.sessionsDirectory = join(this.agentDir, "sessions");
    this.cacheDirectory = join(this.directory, "cache", "pi-mux", cacheDirectoryName);
    this.restoreState = join(this.agentDir, "pi-tmux", "pi-mux-restore.json");
    this.env = {
      PATH: process.env.PATH ?? "",
      HOME: join(this.directory, "home"),
      XDG_RUNTIME_DIR: join(this.directory, "runtime"),
      PI_CODING_AGENT_DIR: this.agentDir,
      XDG_CACHE_HOME: join(this.directory, "cache"),
      TERM: "xterm-256color",
      LANG: "C.UTF-8",
    };
    mkdirSync(join(this.agentDir, "pi-tmux", "session-dirs"), { recursive: true, mode: 0o700 });
    mkdirSync(this.cwd, { recursive: true });
    mkdirSync(this.otherCwd, { recursive: true });
    writeFileSync(
      this.restoreState,
      JSON.stringify({
        version: 1,
        generation: "",
        workspaces: [
          { cwd: this.cwd, sessions: [] },
          { cwd: this.otherCwd, sessions: [] },
        ],
      }),
    );
  }

  sessionFile(cwd: string, id: string): string {
    return join(
      this.sessionsDirectory,
      `--${cwd.replace(/^\//, "").replace(/[/\\:]/g, "-")}--`,
      `2026-01-01T00-00-00-000Z_${id}.jsonl`,
    );
  }

  writeSession(
    cwd: string,
    id: string,
    entries: unknown[],
    options: { trailingNewline?: boolean; file?: string } = {},
  ): string {
    const file = options.file ?? this.sessionFile(cwd, id);
    mkdirSync(dirname(file), { recursive: true });
    const lines = entries.map((entry) => JSON.stringify(entry)).join("\n");
    writeFileSync(file, lines + (options.trailingNewline === false ? "" : "\n"));
    return file;
  }

  header(id: string, cwd = this.cwd): Header {
    return {
      type: "session",
      version: 1,
      id,
      cwd,
      timestamp: "2026-01-01T00:00:00.000Z",
    };
  }

  userMessage(timestamp: unknown = "2026-01-01T00:00:00.000Z", content: unknown = []) {
    return { type: "message", timestamp, message: { role: "user", content } };
  }

  sessionInfo(name?: unknown, options: { type?: unknown; includeName?: boolean } = {}) {
    return {
      type: options.type ?? "session_info",
      id: randomUUID(),
      parentId: null,
      timestamp: "2026-01-01T00:00:01.000Z",
      ...(options.includeName === false ? {} : { name }),
    };
  }

  run(args: string[]) {
    return spawnSync(bunExecutable, ["run", ...this.preloads, source, ...args], {
      cwd: this.cwd,
      env: this.env,
      encoding: "utf8",
      timeout: 20_000,
      maxBuffer: 10 * 1024 * 1024,
    });
  }

  history(cwd = this.cwd) {
    return this.run(["list", "--all", "--cwd", cwd, "--json"]);
  }

  mockTmux(id: string, file: string, running = false): void {
    const bin = join(this.directory, "bin");
    mkdirSync(bin);
    this.env.PATH = `${bin}:${this.env.PATH}`;
    mkdirSync(join(this.agentDir, "extensions", "pi-extensions"), { recursive: true });
    writeFileSync(join(this.agentDir, "extensions", "pi-extensions", "index.ts"), "");
    mkdirSync(join(this.env.HOME!, ".config", "tmux"), { recursive: true });
    writeFileSync(join(this.env.HOME!, ".config", "tmux", "pi.conf"), "");
    writeFileSync(join(bin, "pi"), "#!/bin/sh\nexit 99\n", { mode: 0o700 });
    const pane = { id, cwd: this.cwd, file, pid: process.pid, startup: "ready" };
    const runningFile = join(this.directory, "mock-running.json");
    if (running) writeFileSync(runningFile, JSON.stringify(pane));
    writeFileSync(
      join(bin, "tmux"),
      `#!${bunExecutable}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const hasConfigFile = ["-f", "-uf"].includes(process.argv[4]);
const args = process.argv.slice(hasConfigFile ? 6 : 4);
const directory = ${JSON.stringify(this.directory)};
const runningFile = ${JSON.stringify(runningFile)};
let pane = ${JSON.stringify(pane)};
if (existsSync(runningFile)) pane = JSON.parse(readFileSync(runningFile, "utf8"));
function showOption(option) {
  if (option === "@pi-mux-generation" || option === "@pi-mux-restored") console.log("test-generation");
  if (option === "@pi_session_state" && existsSync(directory + "/published.json")) console.log(readFileSync(directory + "/published.json", "utf8"));
}
switch (args[0]) {
  case "-C":
    for (let index = 1, sequence = 1; index < args.length; index += 5) {
      console.log("%begin 1 " + sequence + " 0\\n%end 1 " + sequence++ + " 0");
      const command = args[index + 3];
      const tokens = (command.match(/"(?:\\\\.|[^"\\\\])*"/g) ?? []).map((token) => JSON.parse(token.replaceAll("\\\\$", "$")));
      console.log("%begin 1 " + sequence + " 0");
      const missing = tokens.at(-1) === "PI_TMUX_TEMPORARY";
      if (tokens[0] === "display-message") console.log(pane.cwd);
      else if (missing) console.log("unknown variable: PI_TMUX_TEMPORARY");
      else if (tokens.at(-1) === "PI_TMUX_SESSION_ID") console.log("PI_TMUX_SESSION_ID=" + pane.id);
      else if (tokens[0] === "show-options") showOption(tokens.at(-1));
      else throw new Error("Unexpected mock batch command: " + command);
      console.log((missing ? "%error" : "%end") + " 1 " + sequence++ + " 0");
      if (missing) process.exitCode = 1;
    }
    console.log("%exit");
    break;
  case "list-panes":
    if (existsSync(runningFile)) console.log(["%1", "$1", "pi-test", Buffer.from(JSON.stringify(pane)).toString("base64"), pane.pid, "0"].join("\\t"));
    break;
  case "list-sessions":
    if (existsSync(runningFile)) console.log("$1");
    break;
  case "show-environment":
    if (args.at(-1) === "PI_TMUX_TEMPORARY") {
      console.error("unknown variable: PI_TMUX_TEMPORARY");
      process.exitCode = 1;
    } else if (args.at(-1) === "PI_TMUX_SESSION_ID") console.log("PI_TMUX_SESSION_ID=" + pane.id);
    break;
  case "display-message":
    console.log(pane.cwd);
    break;
  case "show-options":
    showOption(args.at(-1));
    break;
  case "new-session": {
    const environment = new Map();
    for (let index = 0; index < args.length - 1; index++)
      if (args[index] === "-e") {
        const assignment = args[index + 1];
        environment.set(assignment.slice(0, assignment.indexOf("=")), assignment.slice(assignment.indexOf("=") + 1));
      }
    pane.id = environment.get("PI_TMUX_SESSION_ID");
    pane.cwd = args[args.indexOf("-c") + 1];
    const paneCommand = args.at(-1);
    const paneTokens = [];
    let current = null;
    for (let index = 0; index < paneCommand.length; index++) {
      if (paneCommand[index] !== "'") {
        if (current !== null) current += paneCommand[index];
        continue;
      }
      if (current === null) current = "";
      else if (paneCommand.slice(index, index + 4) === "'\\''") {
        current += "'";
        index += 3;
      } else {
        paneTokens.push(current);
        current = null;
      }
    }
    const selected = paneTokens.indexOf("--session");
    if (selected >= 0) pane.file = paneTokens[selected + 1];
    writeFileSync(runningFile, JSON.stringify(pane));
    appendFileSync(directory + "/launch.log", [...args.slice(0, -1), ...paneTokens].map((token) => JSON.stringify(token)).join(" ") + "\\n");
    console.log(["$1", "%1", pane.pid].join("\\t"));
    break;
  }
  case "source-file":
    break;
  case "has-session":
    process.exitCode = existsSync(runningFile) ? 0 : 1;
    break;
  case "start-server":
  case "set-option":
  case "set-environment":
  case "attach-session":
    break;
  default:
    console.error("Unexpected mock tmux command: " + args.join(" "));
    process.exitCode = 99;
}
`,
      { mode: 0o700 },
    );
  }

  traceReads({
    forbidArchive = false,
    forbidHistory = false,
  }: { forbidArchive?: boolean; forbidHistory?: boolean } = {}): void {
    const preload = join(this.directory, "trace-reads.ts");
    const trace = join(this.directory, "reads.jsonl");
    const cacheTrace = join(this.directory, "cache-reads.jsonl");
    writeFileSync(trace, "");
    writeFileSync(cacheTrace, "");
    writeFileSync(
      preload,
      `import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as promises from "node:fs/promises";
const trace = ${JSON.stringify(trace)};
const originalRead = fs.readSync;
spyOn(fs, "readSync").mockImplementation((...args) => {
  const file = fs.readlinkSync("/proc/self/fd/" + args[0]);
  if (file.endsWith(".jsonl")) fs.appendFileSync(trace, JSON.stringify({ file, length: args[3], offset: args[4] }) + "\\n");
  return Reflect.apply(originalRead, fs, args);
});
const readCache = fs.readFileSync;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  if (typeof args[0] === "number") {
    const file = fs.readlinkSync("/proc/self/fd/" + args[0]);
    if (file.startsWith(${JSON.stringify(this.cacheDirectory + "/")}))
      fs.appendFileSync(${JSON.stringify(cacheTrace)}, JSON.stringify(file) + "\\n");
  }
  return Reflect.apply(readCache, fs, args);
});
const originalReaddir = promises.readdir;
spyOn(promises, "readdir").mockImplementation((...args) => {
  const directory = String(args[0]);
  if (${forbidHistory} && directory.startsWith(${JSON.stringify(this.sessionsDirectory)})) throw new Error("History inspection forbidden");
  if (${forbidArchive} && directory.endsWith("/archive")) throw new Error("Archive inspection forbidden");
  return Reflect.apply(originalReaddir, promises, args);
});
`,
    );
    this.preloads.push("--preload", preload);
  }

  reads(): { file: string; length: number; offset: number }[] {
    const trace = join(this.directory, "reads.jsonl");
    const lines = readFileSync(trace, "utf8").trim();
    writeFileSync(trace, "");
    return lines ? lines.split("\n").map((line) => JSON.parse(line)) : [];
  }

  cacheReads(): string[] {
    const trace = join(this.directory, "cache-reads.jsonl");
    const lines = readFileSync(trace, "utf8").trim();
    writeFileSync(trace, "");
    return lines ? lines.split("\n").map((line) => JSON.parse(line)) : [];
  }

  async historyAsync(cwd = this.cwd) {
    const child = Bun.spawn(
      [bunExecutable, "run", source, "list", "--all", "--cwd", cwd, "--json"],
      {
        cwd: this.cwd,
        env: this.env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, status] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { error: undefined, status, stdout, stderr };
  }

  expected(
    file: string,
    id: string,
    cwd: string,
    title: string | null,
    times: { btime?: number | null; mtime?: number | null } = {},
  ) {
    const stat = statSync(file);
    return {
      id,
      cwd,
      file,
      title,
      btime: times.btime === undefined ? Date.parse("2026-01-01T00:00:00.000Z") : times.btime,
      mtime: times.mtime === undefined ? Date.parse("2026-01-01T00:00:00.000Z") : times.mtime,
      size: stat.size,
    };
  }

  cacheFiles(): string[] {
    if (!existsSync(this.cacheDirectory)) return [];
    return readdirSync(this.cacheDirectory).map((name) => join(this.cacheDirectory, name));
  }

  cacheFileFor(file: string): string | undefined {
    const key = createHash("sha256").update(dirname(file)).digest("hex");
    const path = join(this.cacheDirectory, `group-${key}.json`);
    return existsSync(path) ? path : undefined;
  }

  cleanup(): void {
    rmSync(this.directory, { recursive: true, force: true });
  }
}

describe("history birth time", () => {
  it("uses first submission order instead of preparation order and keeps it across appends and cache reads", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const preparedFirstId = randomUUID();
      const preparedSecondId = randomUUID();
      const preparedFirst = fixture.writeSession(fixture.cwd, preparedFirstId, [
        fixture.header(preparedFirstId),
      ]);
      const preparedSecond = fixture.writeSession(fixture.cwd, preparedSecondId, [
        { ...fixture.header(preparedSecondId), timestamp: "2026-01-01T00:00:01.000Z" },
      ]);
      const emptyExpected = [
        fixture.expected(preparedFirst, preparedFirstId, fixture.cwd, null, {
          btime: null,
          mtime: null,
        }),
        fixture.expected(preparedSecond, preparedSecondId, fixture.cwd, null, {
          btime: null,
          mtime: null,
        }),
      ].sort((a, b) => a.file.localeCompare(b.file));
      for (let iteration = 0; iteration < 2; iteration++) {
        const empty = fixture.history();
        assert.equal(empty.status, 0, empty.stderr);
        assert.deepEqual(JSON.parse(empty.stdout), emptyExpected);
      }
      const submittedFirstMs = Date.parse("2026-01-01T00:00:02.000Z");
      const submittedSecondMs = Date.parse("2026-01-01T00:00:03.000Z");
      appendFileSync(
        preparedSecond,
        JSON.stringify(fixture.userMessage(submittedFirstMs, "Second prepared")) + "\n",
      );
      appendFileSync(
        preparedFirst,
        JSON.stringify(fixture.userMessage(submittedSecondMs, "First prepared")) + "\n",
      );
      const expected = [
        fixture.expected(preparedFirst, preparedFirstId, fixture.cwd, "First prepared", {
          btime: submittedSecondMs,
          mtime: submittedSecondMs,
        }),
        fixture.expected(preparedSecond, preparedSecondId, fixture.cwd, "Second prepared", {
          btime: submittedFirstMs,
          mtime: submittedFirstMs,
        }),
      ];
      for (let iteration = 0; iteration < 2; iteration++) {
        const result = fixture.history();
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), expected);
      }
      const laterMs = submittedSecondMs + 1000;
      appendFileSync(
        preparedFirst,
        JSON.stringify(fixture.userMessage(laterMs, "Later request")) + "\n",
      );
      const afterAppend = [
        fixture.expected(preparedFirst, preparedFirstId, fixture.cwd, "First prepared", {
          btime: submittedSecondMs,
          mtime: laterMs,
        }),
        expected[1],
      ];
      for (let iteration = 0; iteration < 3; iteration++) {
        if (iteration === 2) rmSync(fixture.cacheDirectory, { recursive: true });
        const result = fixture.history();
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), afterAppend);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("uses an image-only first user entry timestamp while taking the title from later text", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const firstTimestamp = "2026-01-02T00:00:00.000Z";
      const laterTimestamp = "2026-01-03T00:00:00.000Z";
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        {
          type: "message",
          timestamp: firstTimestamp,
          message: {
            role: "user",
            timestamp: 42,
            content: [{ type: "image", data: "image", mimeType: "image/png" }],
          },
        },
        fixture.userMessage(laterTimestamp, "Later text title"),
      ]);
      for (let iteration = 0; iteration < 2; iteration++) {
        const result = fixture.history();
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), [
          fixture.expected(file, id, fixture.cwd, "Later text title", {
            btime: Date.parse(firstTimestamp),
            mtime: Date.parse(laterTimestamp),
          }),
        ]);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("round-trips null birth time through the cache even with a name or assistant activity", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.sessionInfo("Named before input"),
        {
          type: "message",
          timestamp: "2026-01-02T00:00:00.000Z",
          message: { role: "assistant", content: "Background activity" },
        },
      ]);
      fixture.traceReads();
      for (let iteration = 0; iteration < 2; iteration++) {
        const result = fixture.history();
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), [
          fixture.expected(file, id, fixture.cwd, "Named before input", {
            btime: null,
            mtime: Date.parse("2026-01-02T00:00:00.000Z"),
          }),
        ]);
        if (iteration === 0) assert.ok(fixture.reads().length > 0);
        else assert.deepEqual(fixture.reads(), []);
      }
      const cacheFile = fixture.cacheFileFor(file);
      assert.ok(cacheFile);
      assert.equal(JSON.parse(readFileSync(cacheFile, "utf8")).entries[file].btime, null);
    } finally {
      fixture.cleanup();
    }
  });

  it("ignores legacy per-file cache entries and leaves their bytes intact", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const firstTimestamp = "2026-01-02T00:00:00.000Z";
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(firstTimestamp, "Actual request"),
        fixture.sessionInfo("Named"),
      ]);
      const stat = statSync(file, { bigint: true });
      mkdirSync(fixture.cacheDirectory, { recursive: true, mode: cacheDirectoryMode });
      const cacheFile = join(
        fixture.cacheDirectory,
        `${createHash("sha256").update(file).digest("hex")}.json`,
      );
      writeFileSync(
        cacheFile,
        JSON.stringify({
          version: 4,
          file,
          fingerprint: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"),
          title: "Named",
          mtime: Date.parse(firstTimestamp),
          header: { id, cwd: fixture.cwd, btime: Date.parse(fixture.header(id).timestamp) },
        }),
        { mode: cacheFileMode },
      );
      const legacy = readFileSync(cacheFile, "utf8");
      for (let iteration = 0; iteration < 2; iteration++) {
        const result = fixture.history();
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), [
          fixture.expected(file, id, fixture.cwd, "Named", {
            btime: Date.parse(firstTimestamp),
            mtime: Date.parse(firstTimestamp),
          }),
        ]);
      }
      const group = fixture.cacheFileFor(file);
      assert.ok(group);
      assert.equal(JSON.parse(readFileSync(group, "utf8")).version, 6);
      assert.equal(readFileSync(cacheFile, "utf8"), legacy);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("history cache", () => {
  it("does not read session bytes on repeated history calls", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Cached"),
      ]);
      fixture.traceReads();
      const cold = fixture.history();
      assert.equal(cold.status, 0, cold.stderr);
      assert.ok(fixture.reads().length > 0);
      const warm = fixture.history();
      assert.equal(warm.status, 0, warm.stderr);
      assert.equal(warm.stdout, cold.stdout);
      assert.deepEqual(fixture.reads(), []);
    } finally {
      fixture.cleanup();
    }
  });

  it("does not return cached headers when the original becomes unreadable", () => {
    const fixture = new HistoryCacheFixture();
    let file: string | undefined;
    try {
      assert.notEqual(process.getuid!(), 0);
      const id = randomUUID();
      file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Private"),
      ]);
      assert.equal(fixture.history().status, 0);
      chmodSync(file, 0);
      const unreadable = fixture.history();
      assert.equal(unreadable.status, 0, unreadable.stderr);
      assert.deepEqual(JSON.parse(unreadable.stdout), []);
      chmodSync(file, 0o600);
      const restored = fixture.history();
      assert.equal(restored.status, 0, restored.stderr);
      assert.deepEqual(JSON.parse(restored.stdout), [
        fixture.expected(file, id, fixture.cwd, "Private"),
      ]);
    } finally {
      if (file) chmodSync(file, 0o600);
      fixture.cleanup();
    }
  });

  it("rejects invalid source headers after caching a valid header", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
      ]);
      assert.equal(fixture.history().status, 0);
      const invalidHeaders = [
        { ...fixture.header(id), type: "message" },
        { ...fixture.header(id), id: "invalid id" },
        { ...fixture.header(id), cwd: "relative" },
        { ...fixture.header(id), timestamp: "invalid" },
        [],
        null,
      ];
      for (const header of invalidHeaders) {
        writeFileSync(file, JSON.stringify(header) + "\n");
        for (let iteration = 0; iteration < 2; iteration++) {
          const result = fixture.history();
          assert.equal(result.status, 0, result.stderr);
          assert.deepEqual(JSON.parse(result.stdout), [], JSON.stringify(header));
        }
      }
    } finally {
      fixture.cleanup();
    }
  });

  for (const mutation of ["overwrite", "replace", "delete"] as const) {
    it(`rechecks the original after a ${mutation} during cache loading`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        const file = fixture.writeSession(fixture.cwd, id, [
          fixture.header(id),
          fixture.userMessage(),
          fixture.sessionInfo("Before"),
        ]);
        assert.equal(fixture.history().status, 0);
        const cacheFile = fixture.cacheFileFor(file);
        assert.ok(cacheFile);
        const nextId = randomUUID();
        const nextHeader = {
          ...fixture.header(nextId, fixture.otherCwd),
          timestamp: "2026-02-01T00:00:00.000Z",
        };
        const contents =
          [
            nextHeader,
            fixture.userMessage(nextHeader.timestamp),
            fixture.sessionInfo("After"),
            { type: "message", timestamp: 1000 },
          ]
            .map((entry) => JSON.stringify(entry))
            .join("\n") + "\n";
        const preload = join(fixture.directory, "mutate-cache-read.ts");
        writeFileSync(
          preload,
          `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const original = fs.readFileSync;
let changed = false;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  const result = Reflect.apply(original, fs, args);
  if (!changed && typeof args[0] === "number" && fs.readlinkSync("/proc/self/fd/" + args[0]) === ${JSON.stringify(cacheFile)}) {
    changed = true;
    const file = ${JSON.stringify(file)};
    const mutation = ${JSON.stringify(mutation)};
    if (mutation === "delete") fs.unlinkSync(file);
    else if (mutation === "replace") {
      fs.writeFileSync(file + ".replacement", ${JSON.stringify(contents)});
      fs.renameSync(file + ".replacement", file);
    } else fs.writeFileSync(file, ${JSON.stringify(contents)});
  }
  return result;
});
`,
        );
        fixture.preloads.push("--preload", preload);
        const raced = fixture.history();
        assert.equal(raced.status, 0, raced.stderr);
        const expected =
          mutation === "delete"
            ? []
            : [
                fixture.expected(file, nextId, fixture.otherCwd, "After", {
                  btime: Date.parse(nextHeader.timestamp),
                  mtime: 1000,
                }),
              ];
        assert.deepEqual(JSON.parse(raced.stdout), expected);
        fixture.preloads.length = 0;
        const next = fixture.history();
        assert.equal(next.status, 0, next.stderr);
        assert.deepEqual(JSON.parse(next.stdout), expected);
      } finally {
        fixture.cleanup();
      }
    });
  }

  it("re-resolves the original once when it changes during the header read", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Before"),
      ]);
      const preload = join(fixture.directory, "mutate-header-read.ts");
      writeFileSync(
        preload,
        `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const original = fs.readSync;
let changed = false;
spyOn(fs, "readSync").mockImplementation((...args) => {
  const count = Reflect.apply(original, fs, args);
  if (!changed && fs.readlinkSync("/proc/self/fd/" + args[0]) === ${JSON.stringify(file)}) {
    changed = true;
    fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(fixture.sessionInfo("After")) + "\n")});
  }
  return count;
});
`,
      );
      fixture.preloads.push("--preload", preload);
      const raced = fixture.history();
      assert.equal(raced.status, 0, raced.stderr);
      assert.deepEqual(JSON.parse(raced.stdout), [
        fixture.expected(file, id, fixture.cwd, "After"),
      ]);
      fixture.preloads.length = 0;
      const next = fixture.history();
      assert.equal(next.status, 0, next.stderr);
      assert.equal(next.stdout, raced.stdout);
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps listing a session that keeps changing during every read", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
      ]);
      const preload = join(fixture.directory, "keep-changing.ts");
      writeFileSync(
        preload,
        `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const original = fs.readSync;
spyOn(fs, "readSync").mockImplementation((...args) => {
  const count = Reflect.apply(original, fs, args);
  if (fs.readlinkSync("/proc/self/fd/" + args[0]) === ${JSON.stringify(file)})
    fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(JSON.stringify(fixture.sessionInfo("Later")) + "\n")});
  return count;
});
`,
      );
      fixture.preloads.push("--preload", preload);
      const raced = fixture.history();
      assert.equal(raced.status, 0, raced.stderr);
      const rows = JSON.parse(raced.stdout);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].id, id);
      assert.equal(rows[0].title, "Later");
    } finally {
      fixture.cleanup();
    }
  });

  it("lists the archive copy when a cached normal header id is replaced mid-read", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const oldId = randomUUID();
      const newId = randomUUID();
      const file = fixture.writeSession(fixture.cwd, oldId, [
        fixture.header(oldId),
        fixture.userMessage(),
        fixture.sessionInfo("Normal"),
      ]);
      const archived = fixture.writeSession(
        fixture.cwd,
        oldId,
        [fixture.header(oldId), fixture.userMessage(), fixture.sessionInfo("Archive")],
        { file: join(dirname(file), "archive", "old.jsonl") },
      );
      assert.equal(fixture.history().status, 0);
      const cacheFile = fixture.cacheFileFor(file);
      assert.ok(cacheFile);
      const replacement =
        [fixture.header(newId), fixture.userMessage(), fixture.sessionInfo("Replacement")]
          .map((entry) => JSON.stringify(entry))
          .join("\n") + "\n";
      const preload = join(fixture.directory, "replace-normal.ts");
      writeFileSync(
        preload,
        `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const original = fs.readFileSync;
let changed = false;
spyOn(fs, "readFileSync").mockImplementation((...args) => {
  const result = Reflect.apply(original, fs, args);
  if (!changed && typeof args[0] === "number" && fs.readlinkSync("/proc/self/fd/" + args[0]) === ${JSON.stringify(cacheFile)}) {
    changed = true;
    fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(replacement)});
  }
  return result;
});
`,
      );
      fixture.preloads.push("--preload", preload);
      const raced = fixture.history();
      assert.equal(raced.status, 0, raced.stderr);
      fixture.preloads.length = 0;
      const next = fixture.history();
      assert.equal(next.status, 0, next.stderr);
      assert.equal(raced.stdout, next.stdout);
      const expected = [
        fixture.expected(file, newId, fixture.cwd, "Replacement"),
        fixture.expected(archived, oldId, fixture.cwd, "Archive"),
      ].sort(
        (a, b) =>
          (b.mtime ?? Number.NEGATIVE_INFINITY) - (a.mtime ?? Number.NEGATIVE_INFINITY) ||
          a.file.localeCompare(b.file),
      );
      assert.deepEqual(JSON.parse(raced.stdout), expected);
    } finally {
      fixture.cleanup();
    }
  });

  it("ignores non-private cache files without trusting their headers or titles", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Original"),
      ]);
      const cold = fixture.history();
      assert.equal(cold.status, 0, cold.stderr);
      const cacheFile = fixture.cacheFileFor(file);
      assert.ok(cacheFile);
      const group = JSON.parse(readFileSync(cacheFile, "utf8"));
      group.entries[file].title = "Untrusted";
      group.entries[file].header.id = "untrusted";
      writeFileSync(cacheFile, JSON.stringify(group));
      chmodSync(cacheFile, 0o644);
      const result = fixture.history();
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, cold.stdout);
      assert.equal(statSync(cacheFile).mode & 0o777, cacheFileMode);
    } finally {
      fixture.cleanup();
    }
  });

  it("creates a private group cache and preserves identical warm output without rewriting it", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Cached title"),
      ]);
      const sourceBefore = readFileSync(file, "utf8");
      const restoreStateBefore = readFileSync(fixture.restoreState, "utf8");
      const first = fixture.history();
      assert.equal(first.error, undefined);
      assert.equal(first.status, 0, first.stderr);
      const cacheFiles = fixture.cacheFiles();
      assert.equal(cacheFiles.length, 1);
      const cacheFile = cacheFiles[0]!;
      const group = JSON.parse(readFileSync(cacheFile, "utf8"));
      assert.equal(group.version, 6);
      assert.equal(group.directory, dirname(file));
      assert.deepEqual(Object.keys(group.entries), [file]);
      const cache = group.entries[file];
      assert.deepEqual(cache.header, {
        id,
        cwd: fixture.cwd,
        btime: Date.parse(fixture.header(id).timestamp),
      });
      assert.equal(cache.title, "Cached title");
      assert.equal(cache.mtime, Date.parse("2026-01-01T00:00:00.000Z"));
      assert.equal(typeof cache.fingerprint, "string");
      assert.equal(statSync(fixture.cacheDirectory).mode & 0o777, cacheDirectoryMode);
      assert.equal(statSync(cacheFile).mode & 0o777, cacheFileMode);
      const cacheMtime = statSync(cacheFile).mtimeMs;
      const warm = fixture.history();
      assert.equal(warm.error, undefined);
      assert.equal(warm.status, 0, warm.stderr);
      assert.equal(warm.stdout, first.stdout);
      assert.equal(statSync(cacheFile).mtimeMs, cacheMtime);
      assert.deepEqual(JSON.parse(first.stdout), [
        fixture.expected(file, id, fixture.cwd, "Cached title"),
      ]);
      assert.equal(readFileSync(file, "utf8"), sourceBefore);
      assert.equal(readFileSync(fixture.restoreState, "utf8"), restoreStateBefore);
    } finally {
      fixture.cleanup();
    }
  });

  it("reads the latest session title and resolves blank, missing, null, and absent titles", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const cases = [
        {
          entries: [fixture.sessionInfo("older"), fixture.sessionInfo(" latest ")],
          title: "latest",
        },
        { entries: [fixture.sessionInfo("older"), fixture.sessionInfo("  ")], title: null },
        { entries: [fixture.sessionInfo("older"), fixture.sessionInfo("")], title: null },
        {
          entries: [
            fixture.sessionInfo("older"),
            fixture.sessionInfo(undefined, { includeName: false }),
          ],
          title: null,
        },
        { entries: [fixture.sessionInfo("older"), fixture.sessionInfo(null)], title: null },
        { entries: [], title: null },
        {
          entries: [fixture.sessionInfo("older"), { type: "message", name: "not a title" }],
          title: "older",
        },
      ];
      const expected = cases.map(({ entries, title }) => {
        const id = randomUUID();
        const file = fixture.writeSession(fixture.cwd, id, [
          fixture.header(id),
          fixture.userMessage(),
          ...entries,
        ]);
        return fixture.expected(file, id, fixture.cwd, title);
      });
      const result = fixture.history();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(
        JSON.parse(result.stdout),
        expected.sort(
          (a, b) =>
            (b.mtime ?? Number.NEGATIVE_INFINITY) - (a.mtime ?? Number.NEGATIVE_INFINITY) ||
            a.file.localeCompare(b.file),
        ),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("finds an early title across a multi-megabyte UTF-8 message line with and without a trailing newline", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const longUnicodeValue = "境界🙂".repeat(600_000);
      for (const trailingNewline of [true, false]) {
        const id = randomUUID();
        const file = fixture.writeSession(
          fixture.cwd,
          id,
          [
            fixture.header(id),
            fixture.userMessage(),
            fixture.sessionInfo("Title before giant message"),
            { type: "message", text: longUnicodeValue },
          ],
          { trailingNewline },
        );
        const result = fixture.history();
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(
          JSON.parse(result.stdout).find((entry: { id: string }) => entry.id === id),
          fixture.expected(file, id, fixture.cwd, "Title before giant message"),
        );
      }
    } finally {
      fixture.cleanup();
    }
  });

  it("uses the latest Unicode-escaped session_info before an incomplete JSON tail on cold and warm reads", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.sessionFile(fixture.cwd, id);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(
        file,
        [
          JSON.stringify(fixture.header(id)),
          JSON.stringify(fixture.userMessage()),
          JSON.stringify(fixture.sessionInfo("Older title")),
          '{"ty\\u0070e":"session_\\u0069nfo","na\\u006de":"\\u6700\\u7d42"}',
          '{"type":"session_info","name":',
        ].join("\n") + "\n",
      );
      const expectedStdout =
        JSON.stringify([fixture.expected(file, id, fixture.cwd, "最終")]) + "\n";
      const cold = fixture.history();
      assert.equal(cold.error, undefined);
      assert.equal(cold.status, 0, cold.stderr);
      assert.equal(cold.stdout, expectedStdout);
      const warm = fixture.history();
      assert.equal(warm.error, undefined);
      assert.equal(warm.status, 0, warm.stderr);
      assert.equal(warm.stdout, expectedStdout);
    } finally {
      fixture.cleanup();
    }
  });

  it("uses a complete final session_info entry without a trailing newline", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(
        fixture.cwd,
        id,
        [fixture.header(id), fixture.userMessage(), fixture.sessionInfo("Complete final title")],
        { trailingNewline: false },
      );
      const result = fixture.history();
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        fixture.expected(file, id, fixture.cwd, "Complete final title"),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("refreshes appended titles and replaces a previously cached null title", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
      ]);
      const initial = fixture.history();
      assert.equal(initial.status, 0, initial.stderr);
      assert.deepEqual(JSON.parse(initial.stdout), [fixture.expected(file, id, fixture.cwd, null)]);
      writeFileSync(
        file,
        `${readFileSync(file, "utf8")}${JSON.stringify(fixture.sessionInfo("appended title"))}\n`,
      );
      const updated = fixture.history();
      assert.equal(updated.status, 0, updated.stderr);
      assert.deepEqual(JSON.parse(updated.stdout), [
        fixture.expected(file, id, fixture.cwd, "appended title"),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("refreshes only changed or added summaries and omits deleted originals in a warm group", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        { type: "message", timestamp: "2026-01-02T00:00:00.000Z" },
      ]);
      const siblingId = randomUUID();
      const sibling = fixture.writeSession(fixture.cwd, siblingId, [
        fixture.header(siblingId),
        fixture.userMessage(),
      ]);
      const first = fixture.history();
      assert.equal(first.status, 0, first.stderr);
      fixture.traceReads();
      const nextMtime = "2026-01-03T00:00:00.000Z";
      appendFileSync(file, JSON.stringify({ type: "compaction", timestamp: nextMtime }) + "\n");
      const refreshed = fixture.history();
      assert.equal(refreshed.status, 0, refreshed.stderr);
      const updated = fixture.expected(file, id, fixture.cwd, null, {
        mtime: Date.parse(nextMtime),
      });
      const unchanged = fixture.expected(sibling, siblingId, fixture.cwd, null);
      assert.deepEqual(JSON.parse(refreshed.stdout), [updated, unchanged]);
      assert.deepEqual(new Set(fixture.reads().map(({ file }) => file)), new Set([file]));

      const addedId = randomUUID();
      const added = fixture.writeSession(fixture.cwd, addedId, [
        fixture.header(addedId),
        fixture.userMessage("2026-01-04T00:00:00.000Z", "Added"),
      ]);
      const afterAdd = fixture.history();
      assert.equal(afterAdd.status, 0, afterAdd.stderr);
      const addedTime = Date.parse("2026-01-04T00:00:00.000Z");
      const addition = fixture.expected(added, addedId, fixture.cwd, "Added", {
        btime: addedTime,
        mtime: addedTime,
      });
      assert.deepEqual(JSON.parse(afterAdd.stdout), [addition, updated, unchanged]);
      assert.deepEqual(new Set(fixture.reads().map(({ file }) => file)), new Set([added]));

      unlinkSync(file);
      const afterDelete = fixture.history();
      assert.equal(afterDelete.status, 0, afterDelete.stderr);
      assert.deepEqual(JSON.parse(afterDelete.stdout), [addition, unchanged]);
      assert.deepEqual(fixture.reads(), []);
      const cacheFile = fixture.cacheFileFor(sibling);
      assert.ok(cacheFile);
      const group = JSON.parse(readFileSync(cacheFile, "utf8"));
      assert.deepEqual(Object.keys(group.entries).sort(), [added, sibling].sort());
    } finally {
      fixture.cleanup();
    }
  });

  it("prunes a deleted original when the warm custom file URL ends with a slash", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const customRoot = join(fixture.directory, "shared-sessions");
      fixture.env.PI_CODING_AGENT_SESSION_DIR = pathToFileURL(customRoot + sep).href;
      const deletedId = randomUUID();
      const deleted = fixture.writeSession(fixture.cwd, deletedId, [fixture.header(deletedId)], {
        file: join(customRoot, "deleted.jsonl"),
      });
      const keptId = randomUUID();
      const kept = fixture.writeSession(
        fixture.cwd,
        keptId,
        [fixture.header(keptId), fixture.userMessage(undefined, "Still listed")],
        { file: join(customRoot, "kept.jsonl") },
      );
      const cold = fixture.history();
      assert.equal(cold.status, 0, cold.stderr);
      const cacheFile = fixture.cacheFileFor(kept);
      assert.ok(cacheFile);
      const before = JSON.parse(readFileSync(cacheFile, "utf8"));
      assert.deepEqual(Object.keys(before.entries).sort(), [deleted, kept].sort());

      fixture.traceReads();
      unlinkSync(deleted);
      const warm = fixture.history();
      assert.equal(warm.status, 0, warm.stderr);
      assert.deepEqual(JSON.parse(warm.stdout), [
        fixture.expected(kept, keptId, fixture.cwd, "Still listed"),
      ]);
      assert.deepEqual(fixture.reads(), []);
      const after = JSON.parse(readFileSync(cacheFile, "utf8"));
      assert.deepEqual(after.entries, { [kept]: before.entries[kept] });
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps history available when saving an updated title fails because the cache path is a directory", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Initial title"),
      ]);
      const restoreStateBefore = readFileSync(fixture.restoreState, "utf8");
      const initial = fixture.history();
      assert.equal(initial.error, undefined);
      assert.equal(initial.status, 0, initial.stderr);
      const cacheFile = fixture.cacheFileFor(file);
      assert.ok(cacheFile);
      unlinkSync(cacheFile);
      mkdirSync(cacheFile);
      const sourceBefore = readFileSync(file, "utf8");
      writeFileSync(
        file,
        `${sourceBefore}${JSON.stringify(fixture.sessionInfo("Updated title"))}\n`,
      );
      const sourceAfter = readFileSync(file, "utf8");
      const updated = fixture.history();
      assert.equal(updated.error, undefined);
      assert.equal(updated.status, 0, updated.stderr);
      assert.deepEqual(JSON.parse(updated.stdout), [
        fixture.expected(file, id, fixture.cwd, "Updated title"),
      ]);
      assert.equal(readFileSync(file, "utf8"), sourceAfter);
      assert.equal(readFileSync(fixture.restoreState, "utf8"), restoreStateBefore);
      assert.deepEqual(
        fixture.cacheFiles().filter((cachePath) => cachePath.endsWith(".tmp")),
        [],
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("detects a same-size overwrite even when the original modification time is restored", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("First title"),
      ]);
      const fixedTime = new Date("2026-01-01T00:00:00.000Z");
      utimesSync(file, fixedTime, fixedTime);
      const originalStat = statSync(file);
      const originalIdentity = statSync(file, { bigint: true });
      const first = fixture.history();
      assert.equal(first.status, 0, first.stderr);
      const replacement = `${JSON.stringify(fixture.header(id))}\n${JSON.stringify(fixture.userMessage())}\n${JSON.stringify(fixture.sessionInfo("Other title"))}\n`;
      assert.equal(Buffer.byteLength(replacement), originalStat.size);
      writeFileSync(file, replacement);
      utimesSync(file, originalStat.atime, originalStat.mtime);
      const updatedIdentity = statSync(file, { bigint: true });
      assert.equal(updatedIdentity.mtimeNs, originalIdentity.mtimeNs);
      assert.equal(updatedIdentity.size, originalIdentity.size);
      assert.equal(updatedIdentity.ino, originalIdentity.ino);
      assert.notEqual(updatedIdentity.ctimeNs, originalIdentity.ctimeNs);
      const updated = fixture.history();
      assert.equal(updated.status, 0, updated.stderr);
      assert.deepEqual(JSON.parse(updated.stdout), [
        fixture.expected(file, id, fixture.cwd, "Other title"),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("refreshes truncated files and removes deleted entries while discovering renamed and replaced files", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const truncatedId = randomUUID();
      const truncated = fixture.writeSession(fixture.cwd, truncatedId, [
        fixture.header(truncatedId),
        fixture.userMessage(),
        fixture.sessionInfo("Before truncate"),
      ]);
      const removedId = randomUUID();
      const removed = fixture.writeSession(fixture.cwd, removedId, [
        fixture.header(removedId),
        fixture.userMessage(),
        fixture.sessionInfo("Remove me"),
      ]);
      const renamedId = randomUUID();
      const renamedOriginal = fixture.writeSession(fixture.cwd, renamedId, [
        fixture.header(renamedId),
        fixture.userMessage(),
        fixture.sessionInfo("Rename me"),
      ]);
      const replacedId = randomUUID();
      const replaced = fixture.writeSession(fixture.cwd, replacedId, [
        fixture.header(replacedId),
        fixture.userMessage(),
        fixture.sessionInfo("Replace me"),
      ]);
      const initial = fixture.history();
      assert.equal(initial.status, 0, initial.stderr);
      writeFileSync(truncated, JSON.stringify(fixture.header(truncatedId)) + "\n");
      rmSync(removed);
      const renamed = fixture
        .sessionFile(fixture.cwd, renamedId)
        .replace(`${renamedId}.jsonl`, `renamed_${renamedId}.jsonl`);
      renameSync(renamedOriginal, renamed);
      const replacementId = randomUUID();
      const replacementCwd = fixture.otherCwd;
      const temporaryReplacement = `${replaced}.temporary`;
      writeFileSync(
        temporaryReplacement,
        `${JSON.stringify(fixture.header(replacementId, replacementCwd))}\n${JSON.stringify(fixture.userMessage())}\n${JSON.stringify(fixture.sessionInfo("New identity"))}\n`,
      );
      renameSync(temporaryReplacement, replaced);
      const updated = fixture.history();
      assert.equal(updated.status, 0, updated.stderr);
      const history = JSON.parse(updated.stdout);
      assert.equal(
        history.some((entry: { id: string }) => entry.id === removedId),
        false,
      );
      assert.equal(
        history.some((entry: { file: string }) => entry.file === renamedOriginal),
        false,
      );
      assert.ok(
        history.some(
          (entry: { id: string; file: string; title: string | null }) =>
            entry.id === renamedId && entry.file === renamed && entry.title === "Rename me",
        ),
      );
      assert.deepEqual(
        history.find((entry: { id: string }) => entry.id === replacementId),
        fixture.expected(replaced, replacementId, replacementCwd, "New identity"),
      );
      assert.deepEqual(
        history.find((entry: { id: string }) => entry.id === truncatedId),
        fixture.expected(truncated, truncatedId, fixture.cwd, null, { btime: null, mtime: null }),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("rebuilds groups or entries containing invalid cached summaries", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const invalidEntries = [
        { header: null },
        { header: { id: "bad id", cwd: "/", btime: 1 } },
        { header: { id: "valid", cwd: "relative", btime: 1 } },
        { header: { id: "valid", cwd: "/", btime: "old" } },
        { title: 42 },
        { mtime: "yesterday" },
        { btime: "yesterday" },
        { fingerprint: "incorrect-fingerprint" },
      ];
      const invalidGroups = [
        "{broken",
        { version: 999 },
        { version: 3 },
        {
          directory: "/different-directory",
        },
        { entries: [] },
      ];

      const sessions = [...invalidEntries, undefined].map((corruption, index) => {
        const id = randomUUID();
        const title = `Source ${index}`;
        const file = fixture.writeSession(fixture.cwd, id, [
          fixture.header(id),
          fixture.userMessage(),
          fixture.sessionInfo(title),
        ]);
        return { id, title, file, corruption };
      });

      const seeded = fixture.history();
      assert.equal(seeded.status, 0, seeded.stderr);
      const cacheFile = fixture.cacheFileFor(sessions[0]!.file);
      assert.ok(cacheFile);
      fixture.traceReads();
      const expected = JSON.parse(seeded.stdout);

      for (const corruption of invalidGroups) {
        const group: Record<string, unknown> = JSON.parse(readFileSync(cacheFile, "utf8"));
        const corrupted: string =
          typeof corruption === "string" ? corruption : JSON.stringify({ ...group, ...corruption });
        writeFileSync(cacheFile, corrupted);
        const result = fixture.history();
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), expected, corrupted);
        const rebuilt: { version: unknown } = JSON.parse(readFileSync(cacheFile, "utf8"));
        assert.equal(rebuilt.version, 6);
        assert.deepEqual(
          new Set(fixture.reads().map(({ file }) => file)),
          new Set(sessions.map(({ file }) => file)),
        );
      }

      const group = JSON.parse(readFileSync(cacheFile, "utf8"));
      const corrupted = sessions.filter(({ corruption }) => corruption !== undefined);
      for (const { file, corruption } of corrupted) {
        Object.assign(group.entries[file], corruption);
      }
      writeFileSync(cacheFile, JSON.stringify(group));
      const result = fixture.history();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), expected);
      const rebuilt = JSON.parse(readFileSync(cacheFile, "utf8"));
      for (const { file, title } of sessions) assert.equal(rebuilt.entries[file].title, title);
      assert.deepEqual(
        new Set(fixture.reads().map(({ file }) => file)),
        new Set(corrupted.map(({ file }) => file)),
      );
    } finally {
      fixture.cleanup();
    }
  }, 20_000);

  it("returns correct history when the cache path is blocked, unsafe, or a symlink", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Still available"),
      ]);
      const sourceBefore = readFileSync(file, "utf8");
      const restoreStateBefore = readFileSync(fixture.restoreState, "utf8");
      mkdirSync(join(fixture.directory, "cache", "pi-mux"), { recursive: true });
      writeFileSync(
        join(fixture.directory, "cache", "pi-mux", cacheDirectoryName),
        "not a directory",
      );
      const blocked = fixture.history();
      assert.equal(blocked.status, 0, blocked.stderr);
      assert.deepEqual(JSON.parse(blocked.stdout), [
        fixture.expected(file, id, fixture.cwd, "Still available"),
      ]);
      assert.equal(readFileSync(file, "utf8"), sourceBefore);
      assert.equal(readFileSync(fixture.restoreState, "utf8"), restoreStateBefore);
      rmSync(join(fixture.directory, "cache", "pi-mux", cacheDirectoryName));
      mkdirSync(fixture.cacheDirectory, { recursive: true, mode: 0o700 });
      chmodSync(fixture.cacheDirectory, 0o777);
      const unsafe = fixture.history();
      assert.equal(unsafe.status, 0, unsafe.stderr);
      assert.deepEqual(JSON.parse(unsafe.stdout), [
        fixture.expected(file, id, fixture.cwd, "Still available"),
      ]);
      chmodSync(fixture.cacheDirectory, 0o700);
      const baseline = fixture.history();
      assert.equal(baseline.status, 0, baseline.stderr);
      const target = join(fixture.directory, "cache-target.json");
      writeFileSync(target, "{}\n");
      const cacheFile = fixture.cacheFileFor(file);
      assert.ok(cacheFile);
      unlinkSync(cacheFile);
      symlinkSync(target, cacheFile);
      const linked = fixture.history();
      assert.equal(linked.status, 0, linked.stderr);
      assert.deepEqual(JSON.parse(linked.stdout), [
        fixture.expected(file, id, fixture.cwd, "Still available"),
      ]);
      assert.equal(readFileSync(target, "utf8"), "{}\n");
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps headers and metadata current and returns consistent output across concurrent CLI processes", async () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Initial"),
      ]);
      const initial = fixture.history();
      assert.equal(initial.status, 0, initial.stderr);
      const replacementId = randomUUID();
      const replacementCwd = fixture.otherCwd;
      const movedFile = fixture.sessionFile(replacementCwd, replacementId);
      const movedContents = `${JSON.stringify(fixture.header(replacementId, replacementCwd))}\n${JSON.stringify(fixture.userMessage())}\n${JSON.stringify(fixture.sessionInfo("Moved header"))}\n`;
      mkdirSync(dirname(movedFile), { recursive: true });
      rmSync(file);
      writeFileSync(movedFile, movedContents);
      const results = await Promise.all(
        Array.from({ length: 4 }, () => fixture.historyAsync(replacementCwd)),
      );
      for (const result of results) {
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), [
          fixture.expected(movedFile, replacementId, replacementCwd, "Moved header"),
        ]);
      }
      const cache = fixture
        .cacheFiles()
        .map((cacheFile) => JSON.parse(readFileSync(cacheFile, "utf8")));
      assert.ok(cache.every((group) => group.version === 6));
      assert.ok(cache.some((group) => typeof group.entries[movedFile]?.fingerprint === "string"));
      assert.equal(readFileSync(movedFile, "utf8"), movedContents);
    } finally {
      fixture.cleanup();
    }
  });
});

describe("standard session lookup", () => {
  for (const operation of ["open", "restore"] as const) {
    it(`${operation} resolves the normal header ID without inspecting archive`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        const original = fixture.writeSession(fixture.cwd, id, [
          fixture.header(id),
          fixture.userMessage(undefined, "x".repeat(64 * 1024)),
        ]);
        const file = join(dirname(original), "unrelated-filename.jsonl");
        renameSync(original, file);
        fixture.writeSession(fixture.cwd, id, [fixture.header(id), fixture.userMessage()], {
          file: join(dirname(file), "archive", `${id}.jsonl`),
        });
        fixture.mockTmux(id, file);
        fixture.traceReads({ forbidArchive: true });
        if (operation === "restore")
          writeFileSync(
            join(fixture.agentDir, "pi-tmux", "pi-mux-restore.json"),
            JSON.stringify({
              version: 1,
              generation: "test-generation",
              workspaces: [{ cwd: fixture.cwd, sessions: [id] }],
            }),
          );
        const result = fixture.run(operation === "open" ? ["open", id] : ["restore"]);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        const launch = readFileSync(join(fixture.directory, "launch.log"), "utf8");
        assert.ok(launch.includes(`"--session" ${JSON.stringify(file)}`));
        const reads = fixture.reads();
        assert.ok(reads.length > 0);
        for (const read of reads) assert.deepEqual(read, { file, length: 1024, offset: 0 });
      } finally {
        fixture.cleanup();
      }
    });

    it(`${operation} resolves an archive-only header ID across cwd groups`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        fixture.writeSession(fixture.cwd, randomUUID(), [
          fixture.header(randomUUID()),
          fixture.userMessage(),
        ]);
        const file = join(
          dirname(fixture.sessionFile(fixture.otherCwd, id)),
          "archive",
          "saved.jsonl",
        );
        fixture.writeSession(
          fixture.otherCwd,
          id,
          [fixture.header(id, fixture.otherCwd), fixture.userMessage()],
          {
            file,
          },
        );
        fixture.mockTmux(id, file);
        if (operation === "restore")
          writeFileSync(
            join(fixture.agentDir, "pi-tmux", "pi-mux-restore.json"),
            JSON.stringify({
              version: 1,
              generation: "test-generation",
              workspaces: [{ cwd: fixture.otherCwd, sessions: [id] }],
            }),
          );
        const result = fixture.run(operation === "open" ? ["open", id] : ["restore"]);
        assert.equal(result.error, undefined);
        assert.equal(result.status, 0, result.stderr);
        const launch = readFileSync(join(fixture.directory, "launch.log"), "utf8");
        assert.ok(launch.includes(`"--session" ${JSON.stringify(file)}`));
        assert.ok(launch.includes(`"-c" ${JSON.stringify(fixture.otherCwd)}`));
      } finally {
        fixture.cleanup();
      }
    });
  }

  it("opens a header longer than the initial read without requiring a timestamp", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const header = { type: "session", padding: "é".repeat(1024), id, cwd: fixture.cwd };
      const file = fixture.writeSession(fixture.cwd, id, [header, fixture.userMessage()]);
      fixture.mockTmux(id, file);
      const result = fixture.run(["open", id]);
      assert.equal(result.status, 0, result.stderr);
      const launch = readFileSync(join(fixture.directory, "launch.log"), "utf8");
      assert.ok(launch.includes(`"--session" ${JSON.stringify(file)}`));
    } finally {
      fixture.cleanup();
    }
  });

  it("inspects archive after normal storage has no header ID match", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header("different-id"),
        fixture.userMessage(),
      ]);
      fixture.mockTmux(id, file);
      fixture.traceReads({ forbidArchive: true });
      const result = fixture.run(["open", "--temporary", id]);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes("Archive inspection forbidden"));
      assert.equal(existsSync(join(fixture.directory, "launch.log")), false);
    } finally {
      fixture.cleanup();
    }
  });

  it("reports normal ambiguity without inspecting archive or launching pi", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
      ]);
      fixture.writeSession(fixture.otherCwd, id, [
        fixture.header(id, fixture.otherCwd),
        fixture.userMessage(),
      ]);
      fixture.mockTmux(id, file);
      fixture.traceReads({ forbidArchive: true });
      const result = fixture.run(["open", "--temporary", id]);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`Ambiguous session ID: ${id} (2 files)`));
      assert.equal(existsSync(join(fixture.directory, "launch.log")), false);
    } finally {
      fixture.cleanup();
    }
  });

  it("reports archive ambiguity when normal storage has no matching ID", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      for (const cwd of [fixture.cwd, fixture.otherCwd])
        fixture.writeSession(cwd, id, [fixture.header(id, cwd), fixture.userMessage()], {
          file: join(dirname(fixture.sessionFile(cwd, id)), "archive", `${id}.jsonl`),
        });
      fixture.mockTmux(id, fixture.sessionFile(fixture.cwd, id));
      const result = fixture.run(["open", "--temporary", id]);
      assert.equal(result.status, 1);
      assert.ok(result.stderr.includes(`Ambiguous session ID: ${id} (2 files)`));
      assert.equal(existsSync(join(fixture.directory, "launch.log")), false);
    } finally {
      fixture.cleanup();
    }
  });

  it("includes archive-only history and prefers a normal duplicate", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Normal"),
      ]);
      fixture.writeSession(
        fixture.cwd,
        id,
        [fixture.header(id), fixture.userMessage(), fixture.sessionInfo("Archived duplicate")],
        {
          file: join(dirname(file), "archive", `${id}.jsonl`),
        },
      );
      const archivedId = randomUUID();
      const archived = fixture.writeSession(
        fixture.cwd,
        archivedId,
        [fixture.header(archivedId), fixture.userMessage(), fixture.sessionInfo("Archive only")],
        {
          file: join(dirname(file), "archive", `${archivedId}.jsonl`),
        },
      );
      const result = fixture.history();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        fixture.expected(file, id, fixture.cwd, "Normal"),
        fixture.expected(archived, archivedId, fixture.cwd, "Archive only"),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("excludes unreadable, deleted, and malformed headers while listing remaining history", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const healthyId = randomUUID();
      const healthy = fixture.writeSession(fixture.cwd, healthyId, [
        fixture.header(healthyId),
        fixture.userMessage(),
      ]);
      const unreadableId = randomUUID();
      const unreadable = fixture.writeSession(fixture.cwd, unreadableId, [
        fixture.header(unreadableId),
        fixture.userMessage(),
      ]);
      chmodSync(unreadable, 0o000);
      const deletedId = randomUUID();
      const deleted = fixture.writeSession(fixture.cwd, deletedId, [
        fixture.header(deletedId),
        fixture.userMessage(),
      ]);
      const failOpen = join(fixture.directory, "fail-open.ts");
      writeFileSync(
        failOpen,
        `import { spyOn } from "bun:test";
import * as fs from "node:fs";
const deleted = ${JSON.stringify(deleted)};
const original = fs.openSync;
spyOn(fs, "openSync").mockImplementation((...args) => {
  if (args[0] === deleted) throw Object.assign(new Error("deleted after listing"), { code: "ENOENT" });
  return Reflect.apply(original, fs, args);
});
`,
      );
      fixture.preloads.push("--preload", failOpen);
      const malformedId = randomUUID();
      const malformed = fixture.sessionFile(fixture.cwd, malformedId);
      mkdirSync(dirname(malformed), { recursive: true });
      writeFileSync(malformed, "{broken\n");
      const result = fixture.history();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        fixture.expected(healthy, healthyId, fixture.cwd, null),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("excludes recorded, loose, and nested files from saved lookup", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const group = dirname(fixture.sessionFile(fixture.cwd, "unused"));
      const recorded = join(fixture.directory, "recorded");
      writeFileSync(
        join(fixture.agentDir, "pi-tmux", "session-dirs", "recorded.json"),
        JSON.stringify(recorded),
      );
      const excludedDirectories = [
        recorded,
        fixture.sessionsDirectory,
        join(fixture.sessionsDirectory, "not-a-cwd-group"),
        join(group, "subagents"),
        join(group, "nested"),
        join(group, "archive", "subagents"),
      ];
      const excludedIds = excludedDirectories.map((directory) => {
        const id = randomUUID();
        fixture.writeSession(fixture.cwd, id, [fixture.header(id), fixture.userMessage()], {
          file: join(directory, `${id}.jsonl`),
        });
        return id;
      });
      fixture.mockTmux(excludedIds[0]!, join(recorded, `${excludedIds[0]}.jsonl`));
      const history = fixture.history();
      assert.equal(history.status, 0, history.stderr);
      assert.deepEqual(JSON.parse(history.stdout), []);
      for (const id of excludedIds) {
        const result = fixture.run(["open", "--temporary", id]);
        assert.equal(result.status, 1, id);
        assert.ok(result.stderr.includes(`Session not found (use the complete ID): ${id}`));
      }
      assert.equal(existsSync(join(fixture.directory, "launch.log")), false);
    } finally {
      fixture.cleanup();
    }
  });

  it("lists flat custom-root sessions filtered by header cwd", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const custom = join(fixture.directory, "custom-sessions");
      fixture.env.PI_CODING_AGENT_SESSION_DIR = custom;
      const mineId = randomUUID();
      const mine = fixture.writeSession(
        fixture.cwd,
        mineId,
        [fixture.header(mineId), fixture.userMessage()],
        {
          file: join(custom, `${mineId}.jsonl`),
        },
      );
      const otherId = randomUUID();
      const other = fixture.writeSession(
        fixture.otherCwd,
        otherId,
        [fixture.header(otherId, fixture.otherCwd), fixture.userMessage()],
        {
          file: join(custom, `${otherId}.jsonl`),
        },
      );
      const defaultId = randomUUID();
      fixture.writeSession(fixture.cwd, defaultId, [
        fixture.header(defaultId),
        fixture.userMessage(),
      ]);
      fixture.traceReads();
      const mineListed = fixture.history(fixture.cwd);
      assert.equal(mineListed.status, 0, mineListed.stderr);
      assert.deepEqual(
        fixture.reads().filter((read) => read.file === other),
        [{ file: other, length: 1024, offset: 0 }],
      );
      assert.deepEqual(JSON.parse(mineListed.stdout), [
        fixture.expected(mine, mineId, fixture.cwd, null),
      ]);
      const otherListed = fixture.history(fixture.otherCwd);
      assert.equal(otherListed.status, 0, otherListed.stderr);
      assert.deepEqual(JSON.parse(otherListed.stdout), [
        fixture.expected(other, otherId, fixture.otherCwd, null),
      ]);

      fixture.mockTmux(mineId, mine);
      const unified = fixture.run(["list", "--json"]);
      assert.equal(unified.status, 0, unified.stderr);
      assert.deepEqual(
        JSON.parse(unified.stdout),
        [
          fixture.expected(mine, mineId, fixture.cwd, null),
          fixture.expected(other, otherId, fixture.otherCwd, null),
        ].map(({ cwd, ...metadata }) => ({
          cwd,
          sessions: [
            {
              ...metadata,
              active: false,
              saved: true,
              state: null,
              publishPending: null,
              history: { cwd, title: metadata.title, source: "normal" },
            },
          ],
        })),
      );
    } finally {
      fixture.cleanup();
    }
  });

  it("opens a flat custom-root session file", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const custom = join(fixture.directory, "custom-sessions");
      fixture.env.PI_CODING_AGENT_SESSION_DIR = custom;
      const id = randomUUID();
      const file = fixture.writeSession(
        fixture.cwd,
        id,
        [fixture.header(id), fixture.userMessage()],
        {
          file: join(custom, `${id}.jsonl`),
        },
      );
      const defaultId = randomUUID();
      fixture.writeSession(fixture.cwd, defaultId, [
        fixture.header(defaultId),
        fixture.userMessage(),
      ]);
      fixture.mockTmux(id, file);
      const result = fixture.run(["open", "--temporary", id]);
      assert.equal(result.status, 0, result.stderr);
      const launch = readFileSync(join(fixture.directory, "launch.log"), "utf8");
      assert.ok(launch.includes(`"--session" ${JSON.stringify(file)}`));
    } finally {
      fixture.cleanup();
    }
  });

  it("searches the project settings sessionDir over the global settings", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const projectRoot = join(fixture.directory, "project-sessions");
      const globalRoot = join(fixture.directory, "global-sessions");
      mkdirSync(join(fixture.cwd, ".pi"));
      writeFileSync(
        join(fixture.cwd, ".pi", "settings.json"),
        JSON.stringify({ sessionDir: projectRoot }),
      );
      writeFileSync(
        join(fixture.agentDir, "settings.json"),
        JSON.stringify({ sessionDir: globalRoot }),
      );
      const projectId = randomUUID();
      const projectFile = fixture.writeSession(
        fixture.cwd,
        projectId,
        [fixture.header(projectId), fixture.userMessage()],
        {
          file: join(projectRoot, `${projectId}.jsonl`),
        },
      );
      const globalId = randomUUID();
      fixture.writeSession(
        fixture.cwd,
        globalId,
        [fixture.header(globalId), fixture.userMessage()],
        {
          file: join(globalRoot, `${globalId}.jsonl`),
        },
      );
      const result = fixture.history(fixture.cwd);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        fixture.expected(projectFile, projectId, fixture.cwd, null),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("searches the global settings sessionDir when the project has none", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const globalRoot = join(fixture.directory, "global-sessions");
      writeFileSync(
        join(fixture.agentDir, "settings.json"),
        JSON.stringify({ sessionDir: globalRoot }),
      );
      const id = randomUUID();
      const file = fixture.writeSession(
        fixture.cwd,
        id,
        [fixture.header(id), fixture.userMessage()],
        {
          file: join(globalRoot, `${id}.jsonl`),
        },
      );
      const result = fixture.history(fixture.cwd);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [fixture.expected(file, id, fixture.cwd, null)]);
    } finally {
      fixture.cleanup();
    }
  });

  it("treats an empty session-dir environment variable as unset", () => {
    const fixture = new HistoryCacheFixture();
    try {
      fixture.env.PI_CODING_AGENT_SESSION_DIR = "";
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
      ]);
      const result = fixture.history(fixture.cwd);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [fixture.expected(file, id, fixture.cwd, null)]);
    } finally {
      fixture.cleanup();
    }
  });

  for (const [label, settings] of [
    ["broken JSON", "{broken"],
    ["a non-string sessionDir", JSON.stringify({ sessionDir: 42 })],
  ] as const) {
    it(`fails the command when settings contain ${label}`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        writeFileSync(join(fixture.agentDir, "settings.json"), settings);
        fixture.mockTmux(randomUUID(), join(fixture.directory, "inactive.jsonl"));
        for (const args of [
          ["list", "--all", "--cwd", fixture.cwd, "--json"],
          ["list", "--json"],
        ]) {
          const result = fixture.run(args);
          assert.equal(result.status, 1);
          assert.equal(result.stdout, "");
          assert.ok(result.stderr.length > 0);
        }
      } finally {
        fixture.cleanup();
      }
    });
  }

  it("keeps custom new-session environment and directory recording", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const custom = join(fixture.directory, "custom-new-sessions");
      fixture.env.PI_CODING_AGENT_SESSION_DIR = custom;
      fixture.mockTmux(randomUUID(), join(custom, "new.jsonl"));
      const result = fixture.run(["new", "--detached"]);
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      const launch = readFileSync(join(fixture.directory, "launch.log"), "utf8");
      assert.ok(launch.includes(JSON.stringify(`PI_CODING_AGENT_SESSION_DIR=${custom}`)));
      assert.ok(launch.includes('"--session-id"'));
      const recorded = readdirSync(join(fixture.agentDir, "pi-tmux", "session-dirs")).map((name) =>
        JSON.parse(readFileSync(join(fixture.agentDir, "pi-tmux", "session-dirs", name), "utf8")),
      );
      assert.ok(recorded.includes(custom));
    } finally {
      fixture.cleanup();
    }
  });
});

describe("default list archive scope", () => {
  it("keeps stored cwd and title separate from the active workspace and published title", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const archive = join(dirname(fixture.sessionFile(fixture.cwd, id)), "archive");
      const file = fixture.writeSession(
        fixture.cwd,
        id,
        [fixture.header(id, fixture.otherCwd), fixture.sessionInfo("Archived title")],
        { file: join(archive, "active.jsonl") },
      );
      fixture.mockTmux(id, file, true);
      writeFileSync(
        join(fixture.directory, "published.json"),
        JSON.stringify({ version: 1, sessionId: id, title: "Published title" }),
      );
      fixture.traceReads({ forbidArchive: true });

      const result = fixture.run(["list", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        {
          cwd: fixture.cwd,
          sessions: [
            {
              id,
              file,
              active: true,
              saved: true,
              state: null,
              title: "Published title",
              publishPending: null,
              btime: null,
              mtime: null,
              size: statSync(file).size,
              history: { cwd: fixture.otherCwd, title: "Archived title", source: "live-archive" },
            },
          ],
        },
        { cwd: fixture.otherCwd, sessions: [] },
      ]);
      assert.deepEqual([...new Set(fixture.reads().map(({ file }) => file))], [file]);
    } finally {
      fixture.cleanup();
    }
  });

  it("uses normal history without reading a same-ID live archive file", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const archive = join(dirname(fixture.sessionFile(fixture.cwd, id)), "archive");
      const live = fixture.writeSession(
        fixture.cwd,
        id,
        [fixture.header(id), fixture.sessionInfo("Archived title")],
        { file: join(archive, "active.jsonl") },
      );
      const normal = fixture.writeSession(fixture.otherCwd, id, [
        fixture.header(id, fixture.otherCwd),
        fixture.userMessage(),
      ]);
      fixture.mockTmux(id, live, true);
      writeFileSync(
        join(fixture.directory, "published.json"),
        JSON.stringify({ version: 1, sessionId: id, title: "Published title" }),
      );
      fixture.traceReads({ forbidArchive: true });

      const result = fixture.run(["list", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      const { cwd, ...metadata } = fixture.expected(normal, id, fixture.otherCwd, null);
      assert.deepEqual(JSON.parse(result.stdout), [
        {
          cwd: fixture.cwd,
          sessions: [
            {
              ...metadata,
              active: true,
              saved: true,
              state: null,
              title: "Published title",
              publishPending: null,
              history: { cwd, title: null, source: "normal" },
            },
          ],
        },
        { cwd: fixture.otherCwd, sessions: [] },
      ]);
      assert.deepEqual([...new Set(fixture.reads().map(({ file }) => file))], [normal]);
    } finally {
      fixture.cleanup();
    }
  });

  it("resolves the active archive file without enumerating or reading its neighbors", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const archive = join(dirname(fixture.sessionFile(fixture.cwd, id)), "archive");
      const active = fixture.writeSession(
        fixture.cwd,
        id,
        [
          fixture.header(id),
          fixture.userMessage(),
          fixture.sessionInfo("Active archive"),
          groupEntry(id, "archive-group"),
        ],
        { file: join(archive, "active.jsonl") },
      );
      const inactiveId = randomUUID();
      const inactive = fixture.writeSession(
        fixture.cwd,
        inactiveId,
        [fixture.header(inactiveId), fixture.userMessage()],
        { file: join(archive, "inactive.jsonl") },
      );
      fixture.mockTmux(id, active, true);
      for (const args of [
        ["list", "--all", "--json"],
        ["list", "--all", "--json"],
      ]) {
        const listed = fixture.run(args);
        assert.equal(listed.status, 0, listed.stderr);
        assert.deepEqual(JSON.parse(listed.stdout), [
          fixture.expected(active, id, fixture.cwd, "Active archive"),
          fixture.expected(inactive, inactiveId, fixture.cwd, null),
        ]);
      }

      const activity = "2026-01-02T00:00:00.000Z";
      appendFileSync(active, JSON.stringify(fixture.userMessage(activity)) + "\n");
      fixture.traceReads({ forbidArchive: true });
      const args = ["list", "--json"];
      const listed = fixture.run(args);
      assert.equal(listed.status, 0, listed.stderr);
      const { cwd, ...metadata } = fixture.expected(active, id, fixture.cwd, "Active archive", {
        mtime: Date.parse(activity),
      });
      assert.deepEqual(JSON.parse(listed.stdout), [
        {
          cwd,
          sessions: [
            {
              ...metadata,
              active: true,
              saved: true,
              state: null,
              publishPending: null,
              groupId: "archive-group",
              history: { cwd, title: metadata.title, source: "live-archive" },
            },
          ],
        },
        { cwd: fixture.otherCwd, sessions: [] },
      ]);
      assert.deepEqual([...new Set(fixture.reads().map(({ file }) => file))], [active]);

      const archiveGroup = fixture.cacheFileFor(active);
      assert.ok(archiveGroup);
      fixture.cacheReads();

      unlinkSync(inactive);
      const warm = fixture.run(args);
      assert.equal(warm.status, 0, warm.stderr);
      assert.equal(warm.stdout, listed.stdout);
      assert.deepEqual(fixture.cacheReads(), [archiveGroup]);
      assert.deepEqual(fixture.reads(), []);
      const cacheGroup = JSON.parse(readFileSync(archiveGroup, "utf8"));
      assert.ok(Object.hasOwn(cacheGroup.entries, inactive));
    } finally {
      fixture.cleanup();
    }
  });

  for (const alias of ["agent directory", "published parent"] as const) {
    it.skipIf(process.platform === "win32")(
      `resolves archive metadata across a symlinked ${alias}`,
      () => {
        const fixture = new HistoryCacheFixture();
        try {
          const id = randomUUID();
          const archive = join(dirname(fixture.sessionFile(fixture.cwd, id)), "archive");
          const original = fixture.writeSession(
            fixture.cwd,
            id,
            [fixture.header(id), fixture.userMessage(), fixture.sessionInfo("Archived")],
            { file: join(archive, "active.jsonl") },
          );
          const aliasPath = join(fixture.directory, "linked");
          symlinkSync(alias === "agent directory" ? fixture.agentDir : archive, aliasPath);
          if (alias === "agent directory") fixture.env.PI_CODING_AGENT_DIR = aliasPath;
          const published =
            alias === "agent directory" ? realpathSync(original) : join(aliasPath, "active.jsonl");
          fixture.mockTmux(id, published, true);
          fixture.traceReads({ forbidArchive: true });

          const listed = fixture.run(["list", "--json"]);
          assert.equal(listed.status, 0, listed.stderr);
          const { cwd, ...metadata } = fixture.expected(published, id, fixture.cwd, "Archived");
          assert.deepEqual(JSON.parse(listed.stdout), [
            {
              cwd,
              sessions: [
                {
                  ...metadata,
                  active: true,
                  saved: true,
                  state: null,
                  publishPending: null,
                  history: { cwd, title: metadata.title, source: "live-archive" },
                },
              ],
            },
            { cwd: fixture.otherCwd, sessions: [] },
          ]);
        } finally {
          fixture.cleanup();
        }
      },
    );
  }

  for (const phase of ["opened descriptor", "final descriptor", "final parent"] as const) {
    it(`does not accept archive metadata when verification disagrees about the ${phase}`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        const archive = join(dirname(fixture.sessionFile(fixture.cwd, id)), "archive");
        const file = fixture.writeSession(
          fixture.cwd,
          id,
          [fixture.header(id), fixture.userMessage()],
          { file: join(archive, "active.jsonl") },
        );
        fixture.mockTmux(id, file, true);
        writeFileSync(
          join(fixture.directory, "published.json"),
          JSON.stringify({ version: 1, sessionId: id, title: "Published" }),
        );
        fixture.traceReads({ forbidArchive: true });
        const marker = join(fixture.directory, "verification-mismatch");
        const preload = join(fixture.directory, "verify-archive.ts");
        writeFileSync(
          preload,
          `import assert from "node:assert/strict";
import { spyOn } from "bun:test";
import * as fs from "node:fs";
const file = ${JSON.stringify(file)};
const archive = ${JSON.stringify(archive)};
const phase = ${JSON.stringify(phase)};
let descriptor;
let observations = 0;
const open = fs.openSync;
spyOn(fs, "openSync").mockImplementation((...args) => {
  const fd = Reflect.apply(open, fs, args);
  if (args[0] === file) {
    assert.equal(args[1] & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW | 0);
    descriptor = fd;
    observations = 0;
  }
  return fd;
});
const fstat = fs.fstatSync;
spyOn(fs, "fstatSync").mockImplementation((...args) => {
  const stat = Reflect.apply(fstat, fs, args);
  if (args[0] === descriptor) {
    observations++;
    if ((phase === "opened descriptor" && observations === 1) ||
        (phase === "final descriptor" && observations > 1)) return mismatch(stat);
  }
  return stat;
});
const statPath = fs.statSync;
spyOn(fs, "statSync").mockImplementation((...args) => {
  const stat = Reflect.apply(statPath, fs, args);
  return phase === "final parent" && args[0] === archive && observations > 1
    ? mismatch(stat)
    : stat;
});
function mismatch(stat) {
  fs.appendFileSync(${JSON.stringify(marker)}, "mismatch\\n");
  return Object.assign(stat, { ino: stat.ino + 1n });
}
`,
        );
        fixture.preloads.push("--preload", preload);

        const listed = fixture.run(["list", "--json"]);
        assert.equal(listed.status, 0, listed.stderr);
        assert.deepEqual(JSON.parse(listed.stdout)[0].sessions, [
          {
            id,
            file,
            active: true,
            saved: true,
            state: null,
            title: "Published",
            publishPending: null,
            btime: null,
            mtime: null,
            size: null,
          },
        ]);
        assert.ok(existsSync(marker));
        if (phase === "opened descriptor") assert.deepEqual(fixture.reads(), []);
        assert.deepEqual(fixture.cacheFiles(), []);
      } finally {
        fixture.cleanup();
      }
    });
  }

  for (const kind of [
    "out-of-scope",
    "invalid-header",
    "mismatched",
    "symlinked",
    "relocated",
  ] as const) {
    it(`retains the active row without history metadata when its archive path is ${kind}`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        const archive = join(dirname(fixture.sessionFile(fixture.cwd, id)), "archive");
        const outside = join(fixture.directory, "archive", "pane.jsonl");
        const file = kind === "out-of-scope" ? outside : join(archive, "pane.jsonl");
        const original =
          kind === "symlinked"
            ? outside
            : kind === "relocated"
              ? join(archive, "moved.jsonl")
              : file;
        const headerId = kind === "mismatched" ? randomUUID() : id;
        const header = fixture.header(
          headerId,
          kind === "invalid-header" ? "relative" : fixture.cwd,
        );
        fixture.writeSession(
          fixture.cwd,
          headerId,
          [header, fixture.userMessage(), groupEntry(headerId, "active-only")],
          {
            file: original,
          },
        );
        if (kind === "symlinked") {
          mkdirSync(archive, { recursive: true });
          symlinkSync(original, file);
          writeFileSync(
            join(fixture.directory, "published.json"),
            JSON.stringify({ version: 1, sessionId: id, title: "Published title" }),
          );
        }
        fixture.mockTmux(id, file, true);
        fixture.traceReads({ forbidArchive: true });

        const listed = fixture.run(["list", "--json"]);
        assert.equal(listed.status, 0, listed.stderr);
        assert.deepEqual(JSON.parse(listed.stdout), [
          {
            cwd: fixture.cwd,
            sessions: [
              {
                id,
                file,
                active: true,
                saved: kind !== "relocated",
                ...(kind === "out-of-scope" || kind === "invalid-header"
                  ? { groupId: "active-only" }
                  : {}),
                state: null,
                title: kind === "symlinked" ? "Published title" : null,
                publishPending: null,
                btime: null,
                mtime: null,
                size: null,
              },
            ],
          },
          { cwd: fixture.otherCwd, sessions: [] },
        ]);
        if (kind === "symlinked") assert.deepEqual(fixture.reads(), []);
      } finally {
        fixture.cleanup();
      }
    });
  }
});

describe("shared active list and history cache", () => {
  for (const initial of ["list --all", "list --active"] as const) {
    const isHistoryFirst = initial === "list --all";
    const historyArgs = ["list", "--all", "--json"];
    const activeArgs = ["list", "--active", "--json"];
    it(`reuses a title cached by ${initial} in the other command without reading the title again`, () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        const file = fixture.writeSession(fixture.cwd, id, [
          fixture.header(id),
          fixture.userMessage(),
          fixture.sessionInfo("Shared title"),
        ]);
        fixture.mockTmux(id, file, true);
        fixture.traceReads();
        const first = fixture.run(isHistoryFirst ? historyArgs : activeArgs);
        assert.equal(first.status, 0, first.stderr);
        const cacheFile = fixture.cacheFileFor(file);
        assert.ok(cacheFile);
        const cacheBefore = statSync(cacheFile, { bigint: true });
        assert.ok(fixture.reads().length > 0);
        const result = fixture.run(isHistoryFirst ? ["list", "--active"] : historyArgs);
        assert.equal(result.status, 0, result.stderr);
        if (isHistoryFirst) assert.match(result.stdout, /Shared title/);
        else assert.equal(JSON.parse(result.stdout)[0].title, "Shared title");
        assert.deepEqual(fixture.reads(), []);
        assert.equal(statSync(cacheFile, { bigint: true }).mtimeNs, cacheBefore.mtimeNs);
      } finally {
        fixture.cleanup();
      }
    });
  }

  it("reads each warm group once across active title fallback and saved history", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const activeId = randomUUID();
      const active = fixture.writeSession(fixture.cwd, activeId, [
        fixture.header(activeId),
        fixture.sessionInfo("Active"),
      ]);
      const siblingId = randomUUID();
      const sibling = fixture.writeSession(fixture.cwd, siblingId, [
        fixture.header(siblingId),
        fixture.sessionInfo("Sibling"),
      ]);
      const otherId = randomUUID();
      const other = fixture.writeSession(fixture.otherCwd, otherId, [
        fixture.header(otherId, fixture.otherCwd),
        fixture.sessionInfo("Other workspace"),
      ]);
      const archiveId = randomUUID();
      const archive = fixture.writeSession(
        fixture.cwd,
        archiveId,
        [fixture.header(archiveId), fixture.sessionInfo("Archive")],
        { file: join(dirname(active), "archive", "archived.jsonl") },
      );
      fixture.mockTmux(activeId, active, true);
      const cold = fixture.run(["list", "--json"]);
      assert.equal(cold.status, 0, cold.stderr);
      const activeGroup = fixture.cacheFileFor(active);
      const otherGroup = fixture.cacheFileFor(other);
      assert.ok(activeGroup && otherGroup);
      assert.equal(fixture.cacheFileFor(sibling), activeGroup);
      assert.deepEqual(fixture.cacheFiles().sort(), [activeGroup, otherGroup].sort());

      const history = fixture.history();
      assert.equal(history.status, 0, history.stderr);
      const archiveGroup = fixture.cacheFileFor(archive);
      assert.ok(archiveGroup);

      fixture.traceReads();
      const warm = fixture.run(["list", "--json"]);
      assert.equal(warm.status, 0, warm.stderr);
      assert.equal(warm.stdout, cold.stdout);
      assert.deepEqual(fixture.cacheReads().sort(), [activeGroup, otherGroup].sort());
      assert.deepEqual(fixture.reads(), []);

      const activeOnly = fixture.run(["list", "--active", "--json"]);
      assert.equal(activeOnly.status, 0, activeOnly.stderr);
      assert.equal(JSON.parse(activeOnly.stdout)[0].sessions[0].title, "Active");
      assert.deepEqual(fixture.cacheReads(), [activeGroup]);
      assert.deepEqual(fixture.reads(), []);

      unlinkSync(archive);
      assert.equal(fixture.history().status, 0);
      assert.equal(existsSync(archiveGroup), false);
      fixture.cacheReads();
      assert.equal(fixture.history().status, 0);
      assert.deepEqual(fixture.cacheReads(), [activeGroup]);
      assert.deepEqual(fixture.reads(), []);
    } finally {
      fixture.cleanup();
    }
  });

  it("reads only the active file for membership and reuses its checkpoint after appends", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        groupEntry("another-session", "foreign"),
        groupEntry(id, "-bad"),
        fixture.userMessage(undefined, "x".repeat(1024 * 1024)),
        fixture.sessionInfo("Saved title"),
      ]);
      const otherId = randomUUID();
      fixture.writeSession(fixture.otherCwd, otherId, [
        fixture.header(otherId, fixture.otherCwd),
        fixture.userMessage(),
      ]);
      fixture.mockTmux(id, file, true);
      fixture.traceReads({ forbidHistory: true });
      writeFileSync(
        join(fixture.directory, "published.json"),
        JSON.stringify({
          version: 1,
          sessionId: id,
          state: "waiting-user",
          title: "Published title",
        }),
      );
      const result = fixture.run(["list", "--json", "--active"]);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), [
        {
          cwd: fixture.cwd,
          sessions: [
            { id, file, state: "waiting-user", title: "Published title", publishPending: null },
          ],
          empty: [],
        },
        { cwd: fixture.otherCwd, sessions: [], empty: [] },
      ]);
      assert.deepEqual([...new Set(fixture.reads().map((read) => read.file))], [file]);
      function listedGroup(): unknown {
        const listed = fixture.run(["list", "--active", "--json"]);
        assert.equal(listed.status, 0, listed.stderr);
        return JSON.parse(listed.stdout)[0].sessions[0].groupId;
      }
      assert.equal(listedGroup(), undefined);
      assert.deepEqual(fixture.reads(), []);
      const originalSize = statSync(file).size;
      const membership = JSON.stringify(groupEntry(id, "A.b_2-c"));
      appendFileSync(file, membership.slice(0, -2));
      assert.equal(listedGroup(), undefined);
      appendFileSync(file, membership.slice(-2));
      assert.equal(listedGroup(), "A.b_2-c");
      appendFileSync(file, "\n" + JSON.stringify(groupEntry(id, "later")) + "\n");
      assert.equal(listedGroup(), "A.b_2-c");
      const discoveryReads = fixture.reads();
      assert.ok(discoveryReads.some((read) => read.offset === originalSize));
      assert.ok(
        discoveryReads.every((read) => read.file === file && read.offset >= originalSize - 1024),
      );

      const padding = "y".repeat(1024 * 1024);
      appendFileSync(file, JSON.stringify(fixture.userMessage(undefined, padding)) + "\n");
      assert.equal(listedGroup(), "A.b_2-c");
      assert.ok(fixture.reads().reduce((sum, read) => sum + read.length, 0) <= 2048);

      fixture.writeSession(fixture.cwd, id, [fixture.header(id), groupEntry(id, "after-truncate")]);
      assert.equal(listedGroup(), "after-truncate");
      const replacement = fixture.writeSession(
        fixture.cwd,
        id,
        [
          fixture.header(id),
          groupEntry(id, "after-replace"),
          fixture.userMessage(undefined, padding),
        ],
        { file: file + ".new" },
      );
      renameSync(replacement, file);
      assert.equal(listedGroup(), "after-replace");
      fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        groupEntry(id, "after-rewrite"),
        fixture.userMessage(undefined, padding + padding),
      ]);
      assert.equal(listedGroup(), "after-rewrite");

      const history = fixture.run(["list", "--all", "--json"]);
      assert.equal(history.status, 1);
      assert.match(history.stderr, /History inspection forbidden/);
    } finally {
      fixture.cleanup();
    }
  });

  const titleRefreshTimeoutMs = 10_000;
  it(
    "refreshes appended, cleared, and truncated titles for list fallback and history",
    () => {
      const fixture = new HistoryCacheFixture();
      try {
        const id = randomUUID();
        const file = fixture.writeSession(fixture.cwd, id, [
          fixture.header(id),
          fixture.userMessage(),
          fixture.sessionInfo("Initial"),
        ]);
        fixture.mockTmux(id, file, true);
        assert.equal(fixture.history().status, 0);
        for (const title of ["Updated", "  ", "After clear", null]) {
          if (title === null) writeFileSync(file, JSON.stringify(fixture.header(id)) + "\n");
          else
            writeFileSync(
              file,
              readFileSync(file, "utf8") + JSON.stringify(fixture.sessionInfo(title)) + "\n",
            );
          const expected = title?.trim() || null;
          const listed = fixture.run(["list", "--active", "--json"]);
          assert.equal(listed.status, 0, listed.stderr);
          assert.equal(JSON.parse(listed.stdout)[0].sessions[0].title, expected);
          const history = fixture.history();
          assert.equal(history.status, 0, history.stderr);
          assert.deepEqual(JSON.parse(history.stdout), [
            fixture.expected(
              file,
              id,
              fixture.cwd,
              expected,
              title === null ? { btime: null, mtime: null } : {},
            ),
          ]);
        }
      } finally {
        fixture.cleanup();
      }
    },
    titleRefreshTimeoutMs,
  );

  it("invalidates list fallback after a same-size overwrite with restored mtime", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("First title"),
      ]);
      const fixedTime = new Date("2026-01-01T00:00:00.000Z");
      utimesSync(file, fixedTime, fixedTime);
      fixture.mockTmux(id, file, true);
      assert.equal(fixture.history().status, 0);
      const before = statSync(file, { bigint: true });
      fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Other title"),
      ]);
      utimesSync(file, fixedTime, fixedTime);
      const after = statSync(file, { bigint: true });
      assert.equal(after.size, before.size);
      assert.equal(after.mtimeNs, before.mtimeNs);
      assert.notEqual(after.ctimeNs, before.ctimeNs);
      const listed = fixture.run(["list", "--active", "--json"]);
      assert.equal(listed.status, 0, listed.stderr);
      assert.equal(JSON.parse(listed.stdout)[0].sessions[0].title, "Other title");
      const history = fixture.history();
      assert.equal(history.status, 0, history.stderr);
      assert.deepEqual(JSON.parse(history.stdout), [
        fixture.expected(file, id, fixture.cwd, "Other title"),
      ]);
    } finally {
      fixture.cleanup();
    }
  });

  it("drops invalid siblings and unknown fields when rewriting an active title", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const active = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.sessionInfo("Original title"),
      ]);
      const siblingId = randomUUID();
      const sibling = fixture.writeSession(fixture.cwd, siblingId, [
        fixture.header(siblingId),
        fixture.sessionInfo("Sibling"),
      ]);
      const invalidId = randomUUID();
      const invalid = fixture.writeSession(fixture.cwd, invalidId, [
        fixture.header(invalidId),
        fixture.sessionInfo("Invalid cache entry"),
      ]);
      fixture.mockTmux(id, active, true);
      const cold = fixture.history();
      assert.equal(cold.status, 0, cold.stderr);
      const cacheFile = fixture.cacheFileFor(active);
      assert.ok(cacheFile);
      const group = JSON.parse(readFileSync(cacheFile, "utf8"));
      const validSibling = group.entries[sibling];
      const placeholder = "nested-cache-value";
      group.entries[sibling] = {
        ...validSibling,
        ignored: placeholder,
        header: { ...validSibling.header, ignored: placeholder },
      };
      group.entries[invalid].title = placeholder;
      const depth = 20_000;
      const nestedJson = "[".repeat(depth) + "null" + "]".repeat(depth);
      writeFileSync(
        cacheFile,
        JSON.stringify(group).replaceAll(JSON.stringify(placeholder), nestedJson),
      );

      appendFileSync(active, JSON.stringify(fixture.sessionInfo("Updated title")) + "\n");
      fixture.traceReads();
      const result = fixture.run(["list", "--active", "--json"]);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout)[0].sessions[0].title, "Updated title");
      assert.deepEqual(new Set(fixture.reads().map(({ file }) => file)), new Set([active]));
      const saved = JSON.parse(readFileSync(cacheFile, "utf8"));
      assert.equal(saved.entries[active].title, "Updated title");
      assert.deepEqual(saved.entries[sibling], validSibling);
      assert.equal(Object.hasOwn(saved.entries, invalid), false);
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps list fallback available with corrupt or unwritable title caches", () => {
    const fixture = new HistoryCacheFixture();
    try {
      const id = randomUUID();
      const file = fixture.writeSession(fixture.cwd, id, [
        fixture.header(id),
        fixture.userMessage(),
        fixture.sessionInfo("Available title"),
      ]);
      fixture.mockTmux(id, file, true);
      assert.equal(fixture.history().status, 0);
      const cacheFile = fixture.cacheFileFor(file);
      assert.ok(cacheFile);
      for (const corrupted of [true, false]) {
        if (corrupted) writeFileSync(cacheFile, "{broken");
        else {
          rmSync(cacheFile);
          mkdirSync(cacheFile);
        }
        const listed = fixture.run(["list", "--active", "--json"]);
        assert.equal(listed.status, 0, listed.stderr);
        assert.equal(JSON.parse(listed.stdout)[0].sessions[0].title, "Available title");
      }
    } finally {
      fixture.cleanup();
    }
  });
});
