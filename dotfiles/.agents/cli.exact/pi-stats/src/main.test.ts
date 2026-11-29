import assert from "node:assert/strict";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { it } from "bun:test";
import { PromptCache } from "./prompt-cache";

it("prints only help with no subcommand, even when the session and cache directories are inaccessible", () => {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    rmSync(sessionsRoot, { recursive: true });
    writeFileSync(sessionsRoot, "not a directory");
    writeFileSync(join(home, "cache"), "not a directory");
    const result = runCli();

    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.equal(result.stderr.toString(), "");
    assert.match(result.stdout.toString(), /^usage:/);
    assert.match(result.stdout.toString(), /pi-stats prompt-cache /);
    assert.match(result.stdout.toString(), /pi-stats stats /);
  });
});

it("rejects prompt-cache options without the subcommand", () => {
  withStatsHome(({ runCli }) => {
    const result = runCli("-n", "1");
    assert.equal(result.exitCode, 2);
    assert.equal(result.stdout.toString(), "");
    assert.match(result.stderr.toString(), /^pi-stats: .*\nusage:/);
  });
});

it("runs prompt-cache with its existing options and writes per-pair CSV", () => {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    const csvPath = join(home, "pairs.csv");
    const project = join(sessionsRoot, "--matching--");
    mkdirSync(project);
    writeSession(join(project, "session.jsonl"));

    const result = runCli(
      "prompt-cache",
      "-m",
      "PROVIDER/MODEL",
      "-p",
      "matching",
      "-n",
      "1",
      "--bins",
      "1,2",
      "--top",
      "1",
      "--csv",
      csvPath,
    );

    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.match(result.stdout.toString(), /^sessions analyzed: 1,/);
    assert.match(
      result.stdout.toString(),
      /pair samples: 2 .*\(skipped by compaction: 1, skipped by project context change: 0\)/,
    );
    assert.match(result.stdout.toString(), /0m-1m +1m-2m +>2m/);
    assert.equal(
      readFileSync(csvPath, "utf8"),
      "provider,model,session,timestamp,gap_minutes,input,cache_read,total_tokens,hit_rate\n" +
        "provider,model,--matching--,2026-01-01T00:03:00.000Z,1,5,15,21,0.75\n" +
        "provider,model,--matching--,2026-01-01T00:05:00.000Z,1,5,15,21,0.75\n",
    );
  });
});

it("excludes project context changes from the CLI report and CSV, but not stats usage", () => {
  withStatsHome(({ home, sessionsRoot, runCli, runStats }) => {
    const project = join(sessionsRoot, "project");
    const csv = join(home, "pairs.csv");
    mkdirSync(project);
    writeSession(join(project, "session.jsonl"), "model", { afterCompaction: true });

    const result = runCli("prompt-cache", "-m", "PROVIDER/MODEL", "--csv", csv);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.match(
      result.stdout.toString(),
      /pair samples: 1 .*\(skipped by compaction: 1, skipped by project context change: 1\)/,
    );
    assert.equal(
      readFileSync(csv, "utf8"),
      "provider,model,session,timestamp,gap_minutes,input,cache_read,total_tokens,hit_rate\n" +
        "provider,model,project,2026-01-01T00:05:00.000Z,1,5,15,21,0.75\n",
    );

    const stats = runStats();
    assert.equal(stats.exitCode, 0, stats.stderr.toString());
    assert.match(stats.stdout.toString(), /^events: 5,/);
    assert.match(stats.stdout.toString(), /^provider\/model +1 +4 +20 +0 +60 +0 +75%/m);
  });
});

it("reports project context exclusions when no pairs remain", () => {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "project");
    const csv = join(home, "pairs.csv");
    mkdirSync(project);
    writeSession(join(project, "session.jsonl"), "model", {
      afterCompaction: true,
      afterMissingUsage: true,
    });

    const result = runCli("prompt-cache", "--csv", csv);
    assert.equal(result.exitCode, 1);
    assert.equal(result.stdout.toString(), "");
    assert.match(
      result.stderr.toString(),
      /^pi-stats: no consecutive same-model response pairs.*skipped by project context change: 2/,
    );
    assert.throws(() => readFileSync(csv), { code: "ENOENT" });
  });
});

it("persists only selected timelines and reuses them with a different model filter", () => {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "--project--");
    mkdirSync(project);
    const older = join(project, "older.jsonl");
    const newer = join(project, "newer.jsonl");
    writeSession(older);
    writeSession(newer, "model", { afterCompaction: true });
    setFileTime(older, "2026-01-01T00:00:00Z");
    setFileTime(newer, "2026-01-02T00:00:00Z");

    const indexed = runCli("prompt-cache", "-n", "1");
    assert.equal(indexed.exitCode, 0, indexed.stderr.toString());
    assert.match(indexed.stdout.toString(), /skipped by compaction: 0/);
    const cachePath = join(home, "cache", "pi-stats", "prompt-cache.db");
    const cache = new Database(cachePath);
    try {
      const rows = cache
        .query<{ path: string; timeline: string }, []>(
          "SELECT path, timeline FROM prompt_timelines",
        )
        .all();
      assert.deepEqual(
        rows.map(({ path }) => path),
        [newer],
      );
      assert.doesNotMatch(rows[0]!.timeline, /private (message|compaction|project context)/);
      cache.exec(`
        CREATE TRIGGER reject_cache_rewrite BEFORE INSERT ON prompt_timelines
        BEGIN
          SELECT RAISE(ABORT, 'unchanged timeline was written');
        END
      `);
    } finally {
      cache.close();
    }

    if (process.platform === "linux") chmodSync(cachePath, 0o644);
    const reused = runCli("prompt-cache", "-n", "1", "-m", "PROVIDER/MODEL");
    assert.equal(reused.exitCode, 0, reused.stderr.toString());
    assert.match(
      reused.stdout.toString(),
      /skipped by compaction: 1, skipped by project context change: 1/,
    );
  });
});

it("reparses a valid legacy prompt timeline even when the source metadata is unchanged", () => {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "project");
    mkdirSync(project);
    writeSession(join(project, "session.jsonl"), "model", { afterCompaction: true });
    const first = runCli("prompt-cache");
    assert.equal(first.exitCode, 0, first.stderr.toString());

    const cache = new Database(join(home, "cache", "pi-stats", "prompt-cache.db"));
    try {
      const readTimeline = cache.query<{ timeline: string }, []>(
        "SELECT timeline FROM prompt_timelines",
      );
      const indexedPayload = readTimeline.get()!.timeline;
      const { entries }: { entries: unknown[] } = JSON.parse(indexedPayload);
      const legacyPayload = JSON.stringify({
        entries: entries.filter((entry) => entry === null || typeof entry === "object"),
      });
      cache.query("UPDATE prompt_timelines SET timeline = ?").run(legacyPayload);
      const restored = runCli("prompt-cache");
      assert.equal(restored.exitCode, 0, restored.stderr.toString());
      assert.deepEqual(restored.stdout, first.stdout);
      assert.equal(readTimeline.get()?.timeline, indexedPayload);
    } finally {
      cache.close();
    }
  });
});

it.skipIf(process.platform !== "linux")("creates private SQLite files under umask 022", () => {
  withStatsHome(({ home, sessionsRoot }) => {
    const project = join(sessionsRoot, "project");
    const log = join(project, "session.jsonl");
    mkdirSync(project);
    writeSession(log);
    const { mtimeMs, ctimeMs, size } = statSync(log);
    const cachePath = join(home, "cache", "pi-stats", "prompt-cache.db");
    const previousUmask = process.umask(0o022);
    try {
      const cache = new PromptCache(cachePath);
      try {
        assert.notEqual(
          cache.loadOrIndex({ path: log, project: "project", mtimeMs, ctimeMs, size }),
          null,
        );
        const cacheFiles = [cachePath, `${cachePath}-wal`, `${cachePath}-shm`];
        assert.deepEqual(
          cacheFiles.map((path) => statSync(path).mode & 0o777),
          [0o600, 0o600, 0o600],
        );
      } finally {
        cache.close();
      }
    } finally {
      process.umask(previousUmask);
    }
  });
});

it.skipIf(process.platform !== "linux")(
  "makes a pre-existing public database private before indexing",
  () => {
    withPublicCacheFixture((cachePath, runCli) => {
      writePublicFile(cachePath, "");

      const result = runCli("prompt-cache");

      assert.equal(result.exitCode, 0, result.stderr.toString());
      assert.match(result.stdout.toString(), /pair samples: 2 /);
      assert.equal(statSync(cachePath).mode & 0o777, 0o600);
    });
  },
);

it.skipIf(process.platform !== "linux")(
  "refuses public SQLite sidecars without writing to them",
  () => {
    for (const suffix of ["-wal", "-shm"]) {
      withPublicCacheFixture((cachePath, runCli) => {
        const sidecar = `${cachePath}${suffix}`;
        writePublicFile(sidecar, "existing file");

        const result = runCli("prompt-cache");

        assert.equal(result.exitCode, 1, suffix);
        assert.match(result.stderr.toString(), /unsafe prompt cache sidecar/);
        assert.equal(readFileSync(sidecar, "utf8"), "existing file");
      });
    }
  },
);

it.skipIf(process.platform !== "linux")("does not chmod a linked database target", () => {
  for (const link of [symlinkSync, linkSync]) {
    withPublicCacheFixture((cachePath, runCli) => {
      const target = `${cachePath}.unrelated`;
      writePublicFile(target, "");
      link(target, cachePath);

      const result = runCli("prompt-cache");

      assert.equal(result.exitCode, 1);
      assert.equal(statSync(target).mode & 0o777, 0o644);
      assert.equal(readFileSync(target, "utf8"), "");
    });
  }
});

it("preserves both reports when valid scalar and array JSON precede the session entries", () => {
  withStatsHome(({ home, sessionsRoot, runCli, runStats }) => {
    const project = join(sessionsRoot, "project");
    const log = join(project, "session.jsonl");
    const csv = join(home, "pairs.csv");
    mkdirSync(project);
    writeSession(log);
    const clean = readFileSync(log, "utf8");
    setFileTime(log, "2026-01-02T00:00:00Z");
    const promptBefore = runCli("prompt-cache", "--csv", csv);
    const statsBefore = runStats();
    assert.equal(promptBefore.exitCode, 0, promptBefore.stderr.toString());
    assert.equal(statsBefore.exitCode, 0, statsBefore.stderr.toString());
    assert.match(statsBefore.stdout.toString(), /^events: 5,/);
    const csvBefore = readFileSync(csv, "utf8");

    writeFileSync(log, `42\n[]\n${clean}`);
    setFileTime(log, "2026-01-02T00:00:00Z");
    const promptAfter = runCli("prompt-cache", "--csv", csv);
    const statsAfter = runStats();
    assert.equal(promptAfter.exitCode, 0, promptAfter.stderr.toString());
    assert.equal(statsAfter.exitCode, 0, statsAfter.stderr.toString());
    assert.deepEqual(promptAfter.stdout, promptBefore.stdout);
    assert.deepEqual(statsAfter.stdout, statsBefore.stdout);
    assert.equal(readFileSync(csv, "utf8"), csvBefore);
  });
});

it("refreshes local prompt timestamps after a timezone change", () => {
  withStatsHome(({ home, sessionsRoot }) => {
    const project = join(sessionsRoot, "project");
    const log = join(project, "session.jsonl");
    const csv = join(home, "pairs.csv");
    mkdirSync(project);
    writeSession(log);
    writeFileSync(log, readFileSync(log, "utf8").replace("00:03:00Z", "00:03:00"));
    const args = ["prompt-cache", "--csv", csv];
    const cases = [
      { timeZone: "UTC", pair: "2026-01-01T00:03:00.000Z,1," },
      { timeZone: "America/New_York", pair: "2026-01-01T05:03:00.000Z,301," },
    ];
    for (const { timeZone, pair } of cases) {
      const first = spawnCli(home, args, timeZone);
      assert.equal(first.exitCode, 0, first.stderr.toString());
      assert.match(first.stdout.toString(), /pair samples: 2 /);
      const firstCsv = readFileSync(csv, "utf8");
      assert.ok(firstCsv.includes(pair), `${timeZone}: ${firstCsv}`);
      const reused = spawnCli(home, args, timeZone);
      assert.equal(reused.exitCode, 0, reused.stderr.toString());
      assert.deepEqual(reused.stdout, first.stdout);
      assert.equal(readFileSync(csv, "utf8"), firstCsv);
    }
  });
});

it("reparses original logs instead of using invalid prompt-cache payloads", () => {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "project");
    const csv = join(home, "pairs.csv");
    mkdirSync(project);
    writeSession(join(project, "session.jsonl"));
    const indexed = runCli("prompt-cache", "--csv", csv);
    assert.equal(indexed.exitCode, 0, indexed.stderr.toString());
    const expectedCsv = readFileSync(csv, "utf8");
    const cache = new Database(join(home, "cache", "pi-stats", "prompt-cache.db"));
    try {
      const readTimeline = cache.query<{ timeline: string }, []>(
        "SELECT timeline FROM prompt_timelines",
      );
      const { version }: { version: number } = JSON.parse(readTimeline.get()!.timeline);
      const invalidEntry = JSON.stringify({ version, entries: [{ provider: "provider" }] });
      for (const payload of ["", "null", "[]", invalidEntry]) {
        cache.query("UPDATE prompt_timelines SET timeline = ?").run(payload);
        const restored = runCli("prompt-cache", "--csv", csv);
        assert.equal(restored.exitCode, 0, `payload=${payload}: ${restored.stderr}`);
        assert.deepEqual(restored.stdout, indexed.stdout);
        assert.equal(readFileSync(csv, "utf8"), expectedCsv);
        assert.notEqual(readTimeline.get()?.timeline, payload);
      }
    } finally {
      cache.close();
    }
  });
});

it("refreshes changed prompt-cache sessions and never reports corrupt or deleted pairs", () => {
  withStatsHome(({ sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "--project--");
    mkdirSync(project);
    const first = join(project, "first.jsonl");
    const second = join(project, "second.jsonl");
    writeSession(first);
    assert.match(runCli("prompt-cache").stdout.toString(), /pair samples: 2 /);

    writeSession(second, "replacement");
    writeSession(first, "replacement");
    const updated = runCli("prompt-cache");
    assert.equal(updated.exitCode, 0, updated.stderr.toString());
    assert.match(updated.stdout.toString(), /pair samples: 4 /);
    assert.match(updated.stdout.toString(), /provider\/replacement/);
    assert.doesNotMatch(updated.stdout.toString(), /^provider\/model\s+\d/m);

    writeFileSync(first, "{broken json");
    const partial = runCli("prompt-cache");
    assert.equal(partial.exitCode, 0, partial.stderr.toString());
    assert.match(partial.stdout.toString(), /^sessions analyzed: 1,/);
    assert.match(partial.stdout.toString(), /pair samples: 2 /);

    unlinkSync(second);
    const empty = runCli("prompt-cache");
    assert.equal(empty.exitCode, 1);
    assert.equal(empty.stdout.toString(), "");
    assert.match(empty.stderr.toString(), /^pi-stats: no consecutive same-model response pairs/);
  });
});

it("keeps prompt-cache mtime filters in UTC and ignores nested logs", () => {
  withStatsHome(({ sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "--project--");
    const archive = join(project, "archive");
    mkdirSync(archive, { recursive: true });
    const included = join(project, "included.jsonl");
    const excluded = join(project, "excluded.jsonl");
    const nested = join(archive, "nested.jsonl");
    writeSession(included);
    writeSession(excluded);
    writeSession(nested);
    setFileTime(included, "2026-01-01T00:00:00Z");
    setFileTime(excluded, "2026-01-02T00:00:00Z");
    setFileTime(nested, "2026-01-01T12:00:00Z");

    const result = runCli("prompt-cache", "--since", "2026-01-01", "--until", "2026-01-02");
    assert.equal(result.exitCode, 0, result.stderr.toString());
    assert.match(
      result.stdout.toString(),
      /^sessions analyzed: 1, period \(file mtime\): 2026-01-01 \.\. 2026-01-01/m,
    );
  });
});

it("reports no session files and exits with 1 for an empty sessions directory", () => {
  withStatsHome(({ runStats }) => {
    const result = runStats();
    const stderr = result.stderr.toString();

    assert.equal(result.exitCode, 1, stderr);
    assert.equal(result.stdout.toString(), "");
    assert.match(stderr, /^pi-stats: indexed 0 new\/changed, removed 0, total 0 files$/m);
    assert.match(stderr, /^pi-stats: no session files.*$/m);
  });
});

it("prints separate mainagent and subagent start counts from the stats cache", () => {
  withStatsHome(({ sessionsRoot, runStats }) => {
    const project = join(sessionsRoot, "--project--");
    const subagents = join(project, "subagents");
    mkdirSync(subagents, { recursive: true });
    writeSession(join(project, "first.jsonl"));
    writeSession(join(project, "second.jsonl"));
    writeSession(join(subagents, "worker.jsonl"));

    const indexed = runStats();
    assert.equal(indexed.exitCode, 0, indexed.stderr.toString());
    assert.match(indexed.stdout.toString(), /^all +2 +1 +\d+ +/m);
    const cached = runStats();
    assert.equal(cached.exitCode, 0, cached.stderr.toString());
    assert.match(
      cached.stderr.toString(),
      /^pi-stats: indexed 0 new\/changed, removed 0, total 3 files$/m,
    );

    const stdout = cached.stdout.toString();
    assert.match(stdout, /^period +mainagents +subagents +requests +input/m);
    assert.match(stdout, /^all +2 +1 +\d+ +/m);
    assert.match(stdout, /^date +sessions +requests +input/m);
    assert.match(stdout, /^provider\/model +sessions +requests +input/m);
    assert.match(stdout, /^project +sessions +requests +tokens/m);
  });
});

it("filters cached stats by project and model without filtering session starts by model", () => {
  withStatsHome(({ sessionsRoot, dbPath, runCli }) => {
    const project = join(sessionsRoot, "--Team-project--");
    const subagents = join(project, "subagents");
    const otherProject = join(sessionsRoot, "--team-decoy--");
    mkdirSync(subagents, { recursive: true });
    mkdirSync(otherProject);
    writeSession(join(project, "main.jsonl"));
    writeSession(join(project, "different-model.jsonl"), "different");
    writeSession(join(subagents, "worker.jsonl"));
    writeSession(join(otherProject, "main.jsonl"));

    const args = ["stats", "--db", dbPath, "-p", "Team", "-m", "PROVIDER/MODEL"];
    const indexed = runCli(...args);
    assert.equal(indexed.exitCode, 0, indexed.stderr.toString());
    assert.match(
      indexed.stderr.toString(),
      /^pi-stats: indexed 4 new\/changed, removed 0, total 4 files$/m,
    );

    const cached = runCli(...args);
    assert.equal(cached.exitCode, 0, cached.stderr.toString());
    assert.match(
      cached.stderr.toString(),
      /^pi-stats: indexed 0 new\/changed, removed 0, total 4 files$/m,
    );
    assert.deepEqual(cached.stdout, indexed.stdout);

    const stdout = cached.stdout.toString();
    assert.match(stdout, /^events: 8,/);
    assert.match(stdout, /^all +2 +1 +8 +/m);
    assert.match(stdout, /^Team-project +2 +8 +/m);
  });
});

it.each([
  ["2026-03-08T08:00:00Z", "2026-03-08T05:00:00Z", "2026-03-07", "2026-03-08"],
  ["2026-11-01T08:00:00Z", "2026-11-01T04:00:00Z", "2026-10-31", "2026-11-01"],
])("reports the correct local daily and today totals at %s", (now, midnight, yesterday, today) => {
  withStatsHome(({ home, sessionsRoot, dbPath }) => {
    const clockPreload = join(home, "clock.ts");
    writeFileSync(clockPreload, `Date.now = () => ${Date.parse(now)};\n`);
    const project = join(sessionsRoot, "project");
    mkdirSync(project);
    const midnightMs = Date.parse(midnight);
    for (const [offsetMs, input] of [
      [-1, 1],
      [0, 10],
      [1, 100],
    ] as const) {
      const timestamp = new Date(midnightMs + offsetMs).toISOString();
      const entries = [
        { type: "session", version: 3, id: `${offsetMs}`, timestamp },
        {
          type: "message",
          id: "reply",
          parentId: null,
          timestamp,
          message: {
            role: "assistant",
            provider: "provider",
            model: "model",
            usage: { input, totalTokens: input },
          },
        },
      ];
      writeFileSync(
        join(project, `${offsetMs}.jsonl`),
        entries.map((entry) => JSON.stringify(entry)).join("\n"),
      );
    }

    const args = ["stats", "--days", "2", "--db", dbPath];
    const result = spawnCli(home, args, "America/New_York", clockPreload);
    assert.equal(result.exitCode, 0, result.stderr.toString());
    const stdout = result.stdout.toString();
    assert.match(stdout, /^today +2 +0 +2 +110 +/m);
    const dailyRows = [...stdout.matchAll(/^(\d{4}-\d{2}-\d{2}) +(\d+) +(\d+) +(\d+) +/gm)];
    assert.deepEqual(
      dailyRows.map((row) => row.slice(1)),
      [
        [yesterday, "1", "1", "1"],
        [today, "2", "2", "110"],
      ],
    );
  });
});

it("removes and reports stale cache rows when the last session file is deleted", () => {
  withStatsHome(({ sessionsRoot, dbPath, runStats }) => {
    const projectDir = join(sessionsRoot, "--project--");
    const sessionPath = join(projectDir, "session.jsonl");
    mkdirSync(projectDir);
    const session = {
      type: "session",
      version: 3,
      id: "session",
      timestamp: "2026-01-01T00:00:00Z",
    };
    writeFileSync(sessionPath, `${JSON.stringify(session)}\n`);

    const indexed = runStats();
    assert.equal(indexed.exitCode, 0, indexed.stderr.toString());
    assert.match(indexed.stdout.toString(), /^events: 0,/);
    assert.match(
      indexed.stderr.toString(),
      /^pi-stats: indexed 1 new\/changed, removed 0, total 1 files$/m,
    );
    unlinkSync(sessionPath);

    const refreshed = runStats();
    assert.equal(refreshed.exitCode, 1, refreshed.stderr.toString());
    assert.match(
      refreshed.stderr.toString(),
      /^pi-stats: indexed 0 new\/changed, removed 1, total 0 files$/m,
    );
    const cache = new Database(dbPath, { readonly: true });
    try {
      assert.deepEqual(cache.query("SELECT path FROM sessions").all(), []);
    } finally {
      cache.close();
    }
  });
});

function writeSession(
  path: string,
  model = "model",
  contextChanges: { afterCompaction?: boolean; afterMissingUsage?: boolean } = {},
): void {
  const usage = { input: 5, cacheRead: 15, totalTokens: 21 };
  function assistant(
    id: string,
    parentId: string | null,
    minute: number,
    model: string,
    tokens?: typeof usage,
  ) {
    return {
      type: "message",
      id,
      parentId,
      timestamp: `2026-01-01T00:0${minute}:00Z`,
      message: {
        role: "assistant",
        provider: "provider",
        model,
        usage: tokens,
        content: "private message content",
      },
    };
  }
  const entries = [
    assistant("root", null, 0, model, usage),
    assistant("off-branch", "root", 1, model, usage),
    assistant("other-model", "root", 1, "other", usage),
    {
      type: "compaction",
      id: "compaction",
      parentId: "other-model",
      summary: "private compaction summary",
    },
    assistant("post-compaction", "compaction", 2, model, usage),
    ...(contextChanges.afterCompaction
      ? [projectContextEntry("context-set", "post-compaction", "private project context")]
      : []),
    assistant(
      "pair",
      contextChanges.afterCompaction ? "context-set" : "post-compaction",
      3,
      model,
      usage,
    ),
    assistant("without-usage", "pair", 4, model),
    ...(contextChanges.afterMissingUsage
      ? [projectContextEntry("context-cleared", "without-usage", null)]
      : []),
    assistant(
      "after-missing-usage",
      contextChanges.afterMissingUsage ? "context-cleared" : "without-usage",
      5,
      model,
      usage,
    ),
  ];
  writeFileSync(path, entries.map((entry) => JSON.stringify(entry)).join("\n"));
}

function projectContextEntry(id: string, parentId: string, projectContext: string | null) {
  return {
    type: "message",
    id,
    parentId,
    message: { role: "system", content: "", sections: { project_context: projectContext } },
  };
}

function setFileTime(path: string, iso: string): void {
  const date = new Date(iso);
  utimesSync(path, date, date);
}

interface StatsHome {
  home: string;
  sessionsRoot: string;
  dbPath: string;
  runCli: (...args: string[]) => ReturnType<typeof spawnCli>;
  runStats: () => ReturnType<typeof spawnCli>;
}

function withStatsHome(check: (fixture: StatsHome) => void): void {
  const home = mkdtempSync(join(tmpdir(), "pi-stats-cli-"));
  try {
    const sessionsRoot = join(home, ".pi", "agent", "sessions");
    const dbPath = join(home, "stats.db");
    mkdirSync(sessionsRoot, { recursive: true });
    const runCli = (...args: string[]) => spawnCli(home, args);
    check({ home, sessionsRoot, dbPath, runCli, runStats: () => runCli("stats", "--db", dbPath) });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function withPublicCacheFixture(
  check: (cachePath: string, runCli: StatsHome["runCli"]) => void,
): void {
  withStatsHome(({ home, sessionsRoot, runCli }) => {
    const project = join(sessionsRoot, "project");
    const cacheDir = join(home, "cache", "pi-stats");
    mkdirSync(project);
    mkdirSync(cacheDir, { recursive: true });
    writeSession(join(project, "session.jsonl"));
    check(join(cacheDir, "prompt-cache.db"), runCli);
  });
}

function writePublicFile(path: string, contents: string): void {
  writeFileSync(path, contents);
  chmodSync(path, 0o644);
}

function spawnCli(home: string, args: string[], timeZone = "America/New_York", preload?: string) {
  const bunArgs = preload === undefined ? [] : ["--preload", preload];
  return Bun.spawnSync([process.execPath, ...bunArgs, join(import.meta.dir, "main.ts"), ...args], {
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      XDG_CACHE_HOME: join(home, "cache"),
      TZ: timeZone,
    },
  });
}
