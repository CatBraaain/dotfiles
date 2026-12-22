import { afterAll, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { listSessionFiles, type SessionFile } from "./sessions";
import { parseRgOutputLine, RgUnavailableError, runSearch } from "./search";
import { spawnFixtureCli } from "./test-fixtures";

const FAKE_RG_IDLE_MS = 30_000;
const tempRoots: string[] = [];

function createSessionTree(): string {
  const root = mkdtempSync(join(tmpdir(), "session-search-search-"));
  tempRoots.push(root);
  return root;
}

function writeSession(root: string, sessionId: string, lines: string[]): void {
  const projectDir = join(root, "--proj--");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(
    join(projectDir, `2026-10-21T00-00-00-000Z_${sessionId}.jsonl`),
    `${lines.join("\n")}\n`,
  );
}

function compileFakeRg(root: string, source: string): string {
  const entry = join(root, "fake-rg.ts");
  const dist = join(root, "dist");
  const executable = join(dist, process.platform === "win32" ? "rg.exe" : "rg");
  mkdirSync(dist);
  writeFileSync(entry, source);
  const build = Bun.spawnSync(
    [process.execPath, "build", "--compile", entry, "--outfile", executable],
    { cwd: root },
  );
  assert.equal(build.exitCode, 0, build.stderr.toString());
  return executable;
}

afterAll(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

describe("runSearch", () => {
  it("finds hits with extracted text and entry metadata", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      '{"type":"session","id":"00000000-0000-0000-0000-000000000001","timestamp":"2026-10-21T00:00:00.000Z","cwd":"/tmp"}',
      '{"type":"message","timestamp":"2026-10-21T00:01:00.000Z","message":{"role":"user","content":[{"type":"text","text":"fix the worktree please"}]}}',
    ]);
    const files = listSessionFiles(root);

    const hits = await runSearch(files, "worktree");

    assert.equal(hits.length, 1);
    assert.equal(hits[0].sessionId, "00000000-0000-0000-0000-000000000001");
    assert.equal(hits[0].project, "--proj--");
    assert.equal(hits[0].line, 2);
    assert.equal(hits[0].entryType, "message");
    assert.equal(hits[0].timestamp, "2026-10-21T00:01:00.000Z");
    assert.equal(hits[0].text, "fix the worktree please");
  });

  it("returns an empty list when nothing matches", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      '{"type":"session","id":"00000000-0000-0000-0000-000000000001"}',
    ]);
    const files = listSessionFiles(root);

    assert.deepEqual(await runSearch(files, "no-such-token-anywhere"), []);
  });

  it("returns an empty list without spawning rg when there are no files", async () => {
    assert.deepEqual(await runSearch([], "query", { rgCommand: "session-search-missing-rg" }), []);
  });

  it("discards hits from files outside the filtered set", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      userLineWithText("needle in range"),
    ]);
    const projectDir = join(root, "--proj--");
    writeFileSync(
      join(projectDir, "2026-10-20T00-00-00-000Z_00000000-0000-0000-0000-000000000002.jsonl"),
      `${userLineWithText("needle before since")}\n`,
    );
    writeFileSync(join(projectDir, "notes.txt"), "needle non-session\n");
    mkdirSync(join(projectDir, "subagents"));
    writeFileSync(
      join(
        projectDir,
        "subagents",
        "2026-10-21T00-00-00-000Z_00000000-0000-0000-0000-000000000003.jsonl",
      ),
      `${userLineWithText("needle subagent")}\n`,
    );
    const files = listSessionFiles(root, { since: "2026-10-21" });

    const hits = await runSearch(files, "needle");

    assert.deepEqual(
      hits.map((hit) => hit.text),
      ["needle in range"],
    );
  });

  it("finds hits in archived session files under archive/", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      userLineWithText("needle live"),
    ]);
    const archiveDir = join(root, "--proj--", "archive");
    mkdirSync(archiveDir);
    writeFileSync(
      join(archiveDir, "2026-10-01T00-00-00-000Z_00000000-0000-0000-0000-000000000002.jsonl"),
      `${userLineWithText("needle archived")}\n`,
    );

    const hits = await runSearch(listSessionFiles(root), "needle");

    assert.deepEqual(hits.map((hit) => hit.text).sort(), ["needle archived", "needle live"]);
    assert.equal(hits.find((hit) => hit.text === "needle archived")?.project, "--proj--");
  });

  it("applies the same-day date filter to archived files", async () => {
    const root = createSessionTree();
    const archiveDir = join(root, "--proj--", "archive");
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(
      join(archiveDir, "2026-10-21T00-00-00-000Z_00000000-0000-0000-0000-000000000001.jsonl"),
      `${userLineWithText("needle on the day")}\n`,
    );
    writeFileSync(
      join(archiveDir, "2026-10-20T00-00-00-000Z_00000000-0000-0000-0000-000000000002.jsonl"),
      `${userLineWithText("needle another day")}\n`,
    );
    const files = listSessionFiles(root, { since: "2026-10-21", until: "2026-10-21" });

    const hits = await runSearch(files, "needle", { scanDay: "2026-10-21" });

    assert.deepEqual(hits.map((hit) => hit.text), ["needle on the day"]);
  });

  it.skipIf(process.platform === "win32")(
    "gives rg the project directories instead of every session file",
    async () => {
      const root = createSessionTree();
      const projectDir = join(root, "--proj--");
      mkdirSync(projectDir, { recursive: true });
      for (let i = 0; i < 300; i++) {
        const hex = i.toString(16).padStart(32, "0");
        const sessionId = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
        writeFileSync(
          join(projectDir, `2026-10-21T00-00-00-000Z_${sessionId}.jsonl`),
          `${userLineWithText("needle")}\n`,
        );
      }
      const files = listSessionFiles(root);
      const argvPath = join(root, "rg-argv.json");
      const fakeRg = join(root, "fake-rg");
      writeFileSync(
        fakeRg,
        `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(argvPath)}, JSON.stringify(process.argv.slice(2)));\n`,
        { mode: 0o755 },
      );

      assert.deepEqual(await runSearch(files, "needle", { rgCommand: fakeRg }), []);

      const argv: string[] = JSON.parse(readFileSync(argvPath, "utf8"));
      assert.deepEqual(argv.slice(0, -3), [
        "--line-number",
        "--no-heading",
        "--with-filename",
        "--null",
        "--max-columns",
        "100000",
        "--max-columns-preview",
        "--max-depth",
        "1",
        "--no-ignore",
      ]);
      assert.deepEqual(argv.slice(-3), ["--", "needle", projectDir]);
    },
  );

  it("stops rg early once the limit is reached", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      '{"type":"session","id":"00000000-0000-0000-0000-000000000001"}',
      userLineWithText("alpha worktree"),
      userLineWithText("beta worktree"),
    ]);
    const files = listSessionFiles(root);

    const hits = await runSearch(files, "worktree", { limit: 1 });

    assert.equal(hits.length, 1);
    assert.equal(hits[0].line, 2);
  });

  it("throws RgUnavailableError when rg is not installed", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      '{"type":"session","id":"00000000-0000-0000-0000-000000000001"}',
    ]);
    const files = listSessionFiles(root);

    await assert.rejects(
      () => runSearch(files, "query", { rgCommand: "session-search-missing-rg" }),
      RgUnavailableError,
    );
  });
});

describe("date-scoped search", () => {
  it("scans only the requested day without changing the filtered results", () => {
    const root = createSessionTree();
    const homeDir = join(root, "home");
    const sessionsRoot = join(homeDir, ".pi", "agent", "sessions");
    const projectDir = join(sessionsRoot, "--proj--");
    const otherProjectDir = join(sessionsRoot, "--other--");
    const day = "2026-10-21";
    const previousDay = "2026-10-20";
    const sessionId = "00000000-0000-0000-0000-000000000001";
    writeSession(sessionsRoot, sessionId, [
      JSON.stringify({
        type: "message",
        message: { role: "assistant", content: "needle skipped" },
      }),
      userLineWithText("needle first"),
      userLineWithText("needle second"),
    ]);
    writeFileSync(
      join(projectDir, `${previousDay}T00-00-00-000Z_${sessionId}.jsonl`),
      `${userLineWithText("needle outside the day")}\n`,
    );
    mkdirSync(otherProjectDir);
    writeFileSync(
      join(otherProjectDir, `${day}T00-00-00-000Z_${sessionId}.jsonl`),
      `${userLineWithText("needle outside the project")}\n`,
    );

    const realRg = Bun.which("rg");
    assert.ok(realRg, "the search fixture needs ripgrep in PATH");
    const statsPath = join(root, "rg-stats.txt");
    const configPath = join(root, "rg-config");
    writeFileSync(configPath, "--threads=1\n");
    compileFakeRg(
      root,
      `const result = Bun.spawnSync([${JSON.stringify(realRg)}, "--stats", ...process.argv.slice(2)]);
const stats = result.stdout.toString().match(/^(\\d+) files searched\\r?$/m);
await Bun.write(${JSON.stringify(statsPath)}, stats?.[1] ?? "missing");
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.exitCode);`,
    );

    const env = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PATH"),
    );
    env.PATH = [join(root, "dist"), process.env.PATH].join(delimiter);
    const searchArgs = ["search", "needle", "--project", "--proj--", "--role", "user", "--json"];
    const singleDay = ["--since", day, "--until", day];
    const singleDayHits = ["needle first", "needle second"];
    const bothDaysHits = ["needle first", "needle outside the day", "needle second"];
    for (const [label, dates, config, expectedScans, expectedTexts] of [
      ["single day", singleDay, undefined, 1, singleDayHits],
      ["empty config path", singleDay, "", 1, singleDayHits],
      ["custom config", singleDay, configPath, 2, singleDayHits],
      ["only since", ["--since", day], undefined, 2, singleDayHits],
      ["multiple days", ["--since", previousDay, "--until", day], undefined, 2, bothDaysHits],
      ["no dates", [], undefined, 2, bothDaysHits],
    ] as const) {
      rmSync(statsPath, { force: true });
      const result = spawnFixtureCli([...searchArgs, ...dates], homeDir, {
        ...env,
        RIPGREP_CONFIG_PATH: config,
      });
      assert.equal(result.exitCode, 0, `${label}: ${result.stderr.toString()}`);
      assert.equal(readFileSync(statsPath, "utf8"), String(expectedScans), label);
      const texts = result.stdout
        .toString()
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line).text);
      assert.deepEqual(texts.sort(), expectedTexts, label);
    }

    const limited = spawnFixtureCli([...searchArgs, "--limit", "1", ...singleDay], homeDir, {
      ...process.env,
      RIPGREP_CONFIG_PATH: undefined,
    });
    assert.equal(limited.exitCode, 0, limited.stderr.toString());
    assert.equal(JSON.parse(limited.stdout.toString()).text, "needle first");
  });
});

function userLineWithText(text: string): string {
  return JSON.stringify({
    type: "message",
    message: { role: "user", content: [{ type: "text", text }] },
  });
}

describe("parseRgOutputLine", () => {
  const file: SessionFile = {
    project: "--proj--",
    sessionId: "00000000-0000-0000-0000-000000000001",
    startedAt: "2026-10-21T00:00:00.000Z",
    path: "/sessions/--proj--/a.jsonl",
    archived: false,
  };
  const filesByPath = new Map([[file.path, file]]);

  it("parses a path, line number, and entry from an rg output line", () => {
    const hit = parseRgOutputLine(
      `${file.path}\u000012:${userLineWithText("hello worktree")}`,
      filesByPath,
    );
    assert.equal(hit?.line, 12);
    assert.equal(hit?.entryType, "message");
    assert.equal(hit?.text, "hello worktree");
  });

  it("extracts entry metadata from a truncated long line without JSON parsing", () => {
    const truncated = `{"type":"custom","customType":"agents.subagent-log","id":"x","timestamp":"2026-10-21T00:00:00.000Z","data":{"task":"read the image [... omitted end of long line`;
    const hit = parseRgOutputLine(`${file.path}\u00003:${truncated}`, filesByPath);
    assert.equal(hit?.entryType, "custom:agents.subagent-log");
    assert.equal(hit?.timestamp, "2026-10-21T00:00:00.000Z");
    assert.equal(hit?.text.includes("agents.subagent-log"), true);
  });

  it("returns null for an output line without a path separator", () => {
    assert.equal(parseRgOutputLine("not-an-rg-line", filesByPath), null);
  });
});

function inlineLog(invocationId: string, events: unknown[], task = "unrelated task"): string {
  return JSON.stringify({
    type: "custom",
    customType: "agents.subagent-log",
    timestamp: "2026-10-21T00:00:00.000Z",
    data: { agent: "junior", invocationId, task, events },
  });
}

describe("searching inline child events", () => {
  it.skipIf(process.platform === "win32" || Boolean(process.env.RIPGREP_CONFIG_PATH))(
    "reuses one event search process across child logs",
    async () => {
      const root = createSessionTree();
      const logs = Array.from({ length: 6 }, (_, index) =>
        inlineLog(`call-${index}`, [
          { type: "assistant.message", data: { content: "unrelated" } },
          { type: "assistant.message", data: { content: `NEEDLE ${index}` } },
        ]),
      );
      writeSession(root, "00000000-0000-0000-0000-000000000001", logs);
      const rgCommand = join(root, "count-rg");
      writeFileSync(rgCommand, '#!/bin/sh\nprintf x >> "$0.count"\nexec rg "$@"\n', {
        mode: 0o755,
      });

      const hits = await runSearch(listSessionFiles(root), "(?i)needle [0-9]+", {
        role: "assistant",
        limit: 4,
        rgCommand,
      });

      assert.deepEqual(
        hits.map(({ line, invocationId, eventIndex }) => [line, invocationId, eventIndex]),
        [
          [1, "call-0", 2],
          [2, "call-1", 2],
          [3, "call-2", 2],
          [4, "call-3", 2],
        ],
      );
      assert.equal(readFileSync(`${rgCommand}.count`, "utf8"), "xx");
    },
  );

  it("keeps a configured match limit scoped to each child log", () => {
    const root = createSessionTree();
    const events = [
      { type: "assistant.message", data: { content: "needle first" } },
      { type: "assistant.message", data: { content: "needle second" } },
    ];
    writeSession(root, "00000000-0000-0000-0000-000000000001", [inlineLog("call-first", events)]);
    writeSession(root, "00000000-0000-0000-0000-000000000002", [inlineLog("call-second", events)]);
    const configPath = join(root, "rg-config");
    writeFileSync(configPath, "--max-count=1\n");

    const result = Bun.spawnSync(
      [
        process.execPath,
        "--eval",
        `import { listSessionFiles } from "./sessions";
import { runSearch } from "./search";
const hits = await runSearch(listSessionFiles(process.env.FIXTURE_ROOT), "needle");
console.log(JSON.stringify(hits.map(({ invocationId, eventIndex }) => [invocationId, eventIndex]).sort()));`,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, FIXTURE_ROOT: root, RIPGREP_CONFIG_PATH: configPath },
      },
    );

    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.deepEqual(JSON.parse(result.stdout.toString()), [
      ["call-first", 1],
      ["call-second", 1],
    ]);
  });

  it("reports child rg signal termination as a CLI search failure", () => {
    const root = createSessionTree();
    const homeDir = join(root, "home");
    const sessionDir = join(homeDir, ".pi", "agent", "sessions", "--home-username-projects-demo--");
    const sessionId = "00000000-0000-0000-0000-000000000001";
    const sessionFile = join(sessionDir, `2026-10-21T00-00-00-000Z_${sessionId}.jsonl`);
    const entry = inlineLog("call-signal", [
      { type: "assistant.message", data: { content: "needle answer" } },
    ]);
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, `${entry}\n`);
    const parentHit = `${sessionFile}\u00001:${entry}`;
    compileFakeRg(
      root,
      `if (process.argv.includes("--with-filename")) {
  console.log(${JSON.stringify(parentHit)});
} else {
  await Bun.stdin.stream().getReader().read();
  process.kill(process.pid, "SIGTERM");
  await Bun.sleep(${FAKE_RG_IDLE_MS});
  console.error("SIGTERM did not stop fake rg");
  process.exit(2);
}`,
    );

    const result = spawnFixtureCli(["search", "needle", "--role", "assistant", "--json"], homeDir, {
      ...process.env,
      PATH: [join(root, "dist"), process.env.PATH].join(delimiter),
      RIPGREP_CONFIG_PATH: undefined,
    });

    assert.equal(result.exitCode, 1, result.stderr.toString());
    assert.equal(result.stdout.toString(), "");
    const expectedError =
      process.platform === "win32"
        ? /rg event search ended before all replies arrived/
        : /rg event search failed \(signal SIGTERM\)/;
    assert.match(result.stderr.toString(), expectedError);
  });

  it("returns each matching child event body instead of the task", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      userLineWithText("shared needle parent"),
      inlineLog(
        "call-first",
        [
          { type: "user.message", data: { content: "shared needle user" } },
          {
            type: "assistant.message",
            timestamp: "2026-10-21T01:00:00Z",
            data: { content: "shared needle answer" },
          },
          { type: "assistant.message", data: { content: "unrelated" } },
        ],
        "shared needle task",
      ),
      inlineLog("call-second", [
        { type: "assistant.reasoning", data: { content: "shared needle plan" } },
      ]),
    ]);
    const hits = await runSearch(listSessionFiles(root), "shared needle");
    assert.deepEqual(
      hits.map((hit) => [hit.line, hit.invocationId, hit.eventIndex, hit.text]),
      [
        [1, null, null, "shared needle parent"],
        [2, "call-first", 1, "shared needle user"],
        [2, "call-first", 2, "shared needle answer"],
        [3, "call-second", 1, "shared needle plan"],
      ],
    );
    assert.equal(hits[2]?.timestamp, "2026-10-21T01:00:00Z");
    assert.equal(hits[3]?.timestamp, "");
  });

  it("keeps task-only custom hits when no role is requested", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      inlineLog(
        "call-first",
        [{ type: "assistant.message", data: { content: "unrelated" } }],
        "needle task",
      ),
    ]);
    const hits = await runSearch(listSessionFiles(root), "needle");
    assert.equal(hits.length, 1);
    assert.equal(hits[0]?.text, "subagent junior: needle task");
    assert.equal(hits[0]?.eventIndex, null);
  });

  it("does not treat a custom task as a user message under a role filter", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      inlineLog(
        "call-first",
        [{ type: "assistant.message", data: { content: "unrelated" } }],
        "needle task",
      ),
    ]);
    assert.deepEqual(await runSearch(listSessionFiles(root), "needle", { role: "user" }), []);
  });

  it("filters mixed parent and child roles before counting the limit", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      userLineWithText("needle excluded user"),
      JSON.stringify({
        type: "message",
        message: { role: "toolResult", content: "needle excluded tool" },
      }),
      inlineLog("call-a", [
        { type: "user.message", data: { content: "needle excluded child user" } },
        {
          type: "tool.execution_complete",
          data: { toolName: "bash", output: "needle excluded child tool" },
        },
        { type: "assistant.reasoning", data: { content: "needle plan" } },
        { type: "tool.execution_start", data: { toolName: "bash", input: { command: "needle" } } },
        { type: "assistant.message", data: { content: "needle answer" } },
      ]),
    ]);
    const hits = await runSearch(listSessionFiles(root), "needle", { role: "assistant", limit: 2 });
    assert.deepEqual(
      hits.map((hit) => [hit.eventIndex, hit.text]),
      [
        [3, "needle plan"],
        [4, 'bash\n{"command":"needle"}'],
      ],
    );
  });

  it("selects child user events and excludes assistant and tool events", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      inlineLog("call-a", [
        { type: "user.message", data: { content: "needle user" } },
        { type: "assistant.message", data: { content: "needle answer" } },
        { type: "tool.execution_complete", data: { output: "needle tool" } },
      ]),
    ]);
    const hits = await runSearch(listSessionFiles(root), "needle", { role: "user" });
    assert.deepEqual(
      hits.map((hit) => [hit.eventIndex, hit.text]),
      [[1, "needle user"]],
    );
  });

  it("uses rg-only regex syntax for child event matching", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      inlineLog("call-a", [
        { type: "assistant.message", data: { content: "NEEDLE 123" } },
        { type: "assistant.message", data: { content: "no match" } },
      ]),
    ]);
    const hits = await runSearch(listSessionFiles(root), "(?i)needle [0-9]+", {
      role: "assistant",
    });
    assert.equal(hits[0]?.text, "NEEDLE 123");
    assert.equal(hits.length, 1);
  });

  it("recovers child hits after column 100000 from the original entry", async () => {
    const root = createSessionTree();
    const log = inlineLog("call-long", [
      { type: "assistant.reasoning", data: { content: "x".repeat(130000) } },
      { type: "user.message", data: { content: "needle child user tail" } },
      { type: "assistant.message", data: { content: "needle child answer tail" } },
    ]);
    assert.ok(log.indexOf("needle") > 100000);
    writeSession(root, "00000000-0000-0000-0000-000000000001", [userLineWithText("parent"), log]);
    const files = listSessionFiles(root);
    const unfiltered = await runSearch(files, "needle");
    assert.deepEqual(
      unfiltered.map((hit) => [hit.line, hit.invocationId, hit.eventIndex, hit.text]),
      [
        [2, "call-long", 2, "needle child user tail"],
        [2, "call-long", 3, "needle child answer tail"],
      ],
    );
    const filtered = await runSearch(files, "needle", { role: "assistant", limit: 1 });
    assert.deepEqual(
      filtered.map((hit) => [hit.eventIndex, hit.text]),
      [[3, "needle child answer tail"]],
    );
  });

  it("recovers the role from a long parent line instead of its truncated fragment", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      JSON.stringify({
        type: "message",
        padding: "x".repeat(130000),
        message: { role: "assistant", content: "needle answer" },
      }),
      JSON.stringify({
        type: "message",
        padding: "y".repeat(130000),
        message: { role: "user", content: "needle user" },
      }),
    ]);
    const hits = await runSearch(listSessionFiles(root), "needle", { role: "user", limit: 1 });
    assert.equal(hits[0]?.text, "needle user");
    assert.equal(hits[0]?.line, 2);
  });

  it("retains the capped fallback for long non-custom entries without a role filter", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [
      JSON.stringify({
        type: "message",
        message: { role: "user", content: "head" + "x".repeat(130000) + "needle" },
      }),
    ]);
    const hits = await runSearch(listSessionFiles(root), "needle");
    assert.equal(hits[0]?.entryType, "message");
    assert.ok(hits[0]!.text.length <= 201);
    assert.ok(hits[0]!.text.startsWith('{"type":"message"'));
  });

  it("reports invalid regular expressions as errors", async () => {
    const root = createSessionTree();
    writeSession(root, "00000000-0000-0000-0000-000000000001", [userLineWithText("text")]);
    await assert.rejects(() => runSearch(listSessionFiles(root), "["), /rg failed/);
  });
});

describe("search process lifetime", () => {
  it("kills rg after the filtered hit limit instead of waiting for later output", async () => {
    const root = createSessionTree();
    const sessionId = "00000000-0000-0000-0000-000000000001";
    writeSession(root, sessionId, [userLineWithText("needle")]);
    const files = listSessionFiles(root);
    const output = `${files[0]!.path}\u00001:${userLineWithText("needle")}`;
    const pidFile = join(root, "rg.pid");
    const executable = compileFakeRg(
      root,
      `await Bun.write(${JSON.stringify(pidFile)}, String(process.pid));
console.log(${JSON.stringify(output)});
await Bun.sleep(${FAKE_RG_IDLE_MS});`,
    );

    const hits = await runSearch(files, "needle", {
      limit: 1,
      role: "user",
      rgCommand: executable,
    });
    assert.equal(hits.length, 1);
    const pid = Number(readFileSync(pidFile, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
});
