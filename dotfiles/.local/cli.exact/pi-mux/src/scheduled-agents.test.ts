import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { runScheduledAgents, type ScheduledAgentRun } from "./scheduled-agents";

const START = new Date(2026, 11, 1, 12, 43, 30);
const MINUTE_MS = 60_000;
const EVERY_MINUTE = "* * * * *";
const SMALL_WAKE_DELAY_MS = 2_000;
const MISSED_BOUNDARY_DELAY_MS = 44_000;

type HeldRun = {
  job: ScheduledAgentRun;
  signal: AbortSignal;
  resolve: () => void;
  reject: (error: unknown) => void;
};

type Fixture = {
  directory: string;
  signal: AbortSignal;
  clock: FakeClock;
  runs: HeldRun[];
  reports: string[];
  abort: () => void;
  isSettled: () => boolean;
};

describe("runScheduledAgents", () => {
  it("accepts a matching minute once with the expanded cwd and the verbatim prompt", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      const prompt = "Say \"hi\"\nand 'bye'\n";
      writeAgent(directory, "daily", "44 12 * * *", "~/project", prompt);

      await clock.wakeOnTime();
      const acceptedAt = runs.map(({ job }) => job.scheduledAtMs);
      await clock.wakeOnTime();

      assert.deepEqual(
        runs.map(({ job }) => job),
        [
          {
            id: "daily",
            cwd: join(homedir(), "project"),
            prompt,
            scheduledAtMs: minuteStartMs(START) + MINUTE_MS,
          },
        ],
      );
      assert.deepEqual(acceptedAt, [minuteStartMs(START) + MINUTE_MS]);
    });
  });

  it("does not accept the minute that is already running at startup", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "startup", "43 12 * * *", "/workspace", "body");

      await clock.wakeOnTime();

      assert.deepEqual(runs, []);
    });
  });

  it("does not accept the minute reached after an observation gap and accepts the following minute", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.advance(5 * MINUTE_MS);
      const acceptedAfterGap = runs.map(({ job }) => job.scheduledAtMs);
      await clock.wakeOnTime();

      assert.deepEqual(acceptedAfterGap, []);
      assert.deepEqual(
        runs.map(({ job }) => job.scheduledAtMs),
        [minuteStartMs(START) + 6 * MINUTE_MS],
      );
    });
  });

  it("does not accept a minute again after a clock reversal", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.wakeOnTime();
      await clock.advance(minuteStartMs(START) - clock.now());
      await clock.wakeOnTime();
      const acceptedAfterReversal = runs.map(({ job }) => job.scheduledAtMs);
      await clock.wakeOnTime();

      assert.deepEqual(acceptedAfterReversal, [minuteStartMs(START) + MINUTE_MS]);
      assert.deepEqual(
        runs.map(({ job }) => job.scheduledAtMs),
        [minuteStartMs(START) + MINUTE_MS, minuteStartMs(START) + 2 * MINUTE_MS],
      );
    });
  });

  it("does not accept the minute when the timer fires well after the boundary", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.wakeLateBy(MISSED_BOUNDARY_DELAY_MS);
      const acceptedAfterLateWake = runs.map(({ job }) => job.scheduledAtMs);
      await clock.wakeOnTime();

      assert.deepEqual(acceptedAfterLateWake, []);
      assert.deepEqual(
        runs.map(({ job }) => job.scheduledAtMs),
        [minuteStartMs(START) + 2 * MINUTE_MS],
      );
    });
  });

  it("accepts the minute when the timer fires slightly after the scheduled wake-up", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.wakeLateBy(SMALL_WAKE_DELAY_MS);

      assert.deepEqual(
        runs.map(({ job }) => job.scheduledAtMs),
        [minuteStartMs(START) + MINUTE_MS],
      );
    });
  });

  it("keeps a second schedule of the same task queued while the only slot is busy", async () => {
    await withHeldRuns(async ({ directory, clock, runs, signal }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.wakeOnTime();
      await clock.wakeOnTime();
      const startedWhileBusy = runs.map(({ job }) => job.scheduledAtMs);
      runs[0]!.resolve();
      await flush();

      assert.deepEqual(startedWhileBusy, [minuteStartMs(START) + MINUTE_MS]);
      assert.deepEqual(
        runs.map(({ job }) => job.scheduledAtMs),
        [minuteStartMs(START) + MINUTE_MS, minuteStartMs(START) + 2 * MINUTE_MS],
      );
      assert.ok(runs.every((run) => run.signal === signal));
    });
  });

  it("starts only the first of two tasks accepted in the same minute until the slot frees", async () => {
    await withHeldRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "beta", EVERY_MINUTE, "/workspace", "beta body");
      writeAgent(directory, "alpha", EVERY_MINUTE, "/workspace", "alpha body");

      await clock.wakeOnTime();
      const startedIds = runs.map(({ job }) => job.id);
      runs[0]!.resolve();
      await flush();

      assert.deepEqual(startedIds, ["alpha"]);
      assert.deepEqual(
        runs.map(({ job }) => job.id),
        ["alpha", "beta"],
      );
    });
  });

  it("discards queued runs and starts nothing new after stop while waiting for the in-flight run", async () => {
    await withHeldRuns(async ({ directory, clock, runs, abort, isSettled }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.wakeOnTime();
      await clock.wakeOnTime();
      abort();
      await flush();
      const settledWhileRunning = isSettled();
      runs[0]!.resolve();
      await flush();

      assert.equal(settledWhileRunning, false);
      assert.equal(runs[0]!.signal.aborted, true);
      assert.equal(isSettled(), true);
      assert.equal(runs.length, 1);
    });
  });

  it("settles without starting anything when stopped while waiting for the next minute", async () => {
    await withFreeRuns(async ({ directory, abort, isSettled, runs }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      abort();
      await flush();

      assert.equal(isSettled(), true);
      assert.deepEqual(runs, []);
    });
  });

  it("reports each invalid definition once and runs only the valid tasks", async () => {
    await withFreeRuns(async ({ directory, clock, runs, reports }) => {
      writeAgent(directory, "valid", EVERY_MINUTE, "/workspace", "body");
      writeAgent(directory, "extra", EVERY_MINUTE, "/workspace", "body");
      writeFileSync(
        join(directory, "extra.md"),
        '---\ncron: "* * * * *"\ncwd: /workspace\nname: extra\n---\nbody\n',
      );
      writeFileSync(
        join(directory, "blank.md"),
        '---\ncron: "* * * * *"\ncwd: /workspace\n---\n \n',
      );
      writeFileSync(
        join(directory, "broken.md"),
        "---\ncron: [unclosed\ncwd: {{{{ top-secret-value\n---\nbody\n",
      );
      writeAgent(directory, "hourly", "@hourly", "/workspace", "body");
      writeAgent(directory, "relative", EVERY_MINUTE, "project", "body");
      writeFileSync(join(directory, "sample-agent.md.sample"), "---\ncron: '* * * * *'\n---\nbody");
      writeFileSync(join(directory, "notes.txt"), "not a task");
      mkdirSync(join(directory, "folder.md"));

      await clock.wakeOnTime();
      const firstReports = [...reports];
      await clock.wakeOnTime();

      assert.deepEqual(
        runs.map(({ job }) => job.id),
        ["valid", "valid"],
      );
      assert.deepEqual(firstReports, [
        "scheduled agent blank is ignored: body is empty",
        "scheduled agent broken is ignored: YAML frontmatter cannot be parsed as a mapping",
        "scheduled agent extra is ignored: unsupported frontmatter key: name",
        "scheduled agent hourly is ignored: cron is missing or not a valid 5-field expression",
        "scheduled agent relative is ignored: cwd is missing or not an absolute path",
      ]);
      assert.deepEqual(reports, firstReports);
    });
  });

  it("starts an accepted run with the prompt captured at acceptance even if the definition changes first", async () => {
    await withHeldRuns(async ({ directory, clock, runs }) => {
      writeAgent(directory, "evolving", EVERY_MINUTE, "/workspace", "version 1");

      await clock.wakeOnTime();
      writeAgent(directory, "evolving", EVERY_MINUTE, "/workspace", "version 2");
      await clock.wakeOnTime();
      writeAgent(directory, "evolving", EVERY_MINUTE, "/workspace", "version 3");
      runs[0]!.resolve();
      await flush();

      assert.deepEqual(
        runs.map(({ job }) => job.prompt),
        ["version 1", "version 2"],
      );
    });
  });

  it("picks up added and deleted definitions at later minutes", async () => {
    await withFreeRuns(async ({ directory, clock, runs }) => {
      await clock.wakeOnTime();
      writeAgent(directory, "late", EVERY_MINUTE, "/workspace", "body");
      await clock.wakeOnTime();
      const acceptedAfterAddition = runs.map(({ job }) => job.id);
      unlinkSync(join(directory, "late.md"));
      await clock.wakeOnTime();

      assert.deepEqual(acceptedAfterAddition, ["late"]);
      assert.deepEqual(
        runs.map(({ job }) => job.id),
        ["late"],
      );
    });
  });

  it("reports a failed run and does not retry it", async () => {
    await withHeldRuns(async ({ directory, clock, runs, reports }) => {
      writeAgent(directory, "every", EVERY_MINUTE, "/workspace", "body");

      await clock.wakeOnTime();
      runs[0]!.reject(new Error("launch failed"));
      await flush();
      await clock.wakeOnTime();

      assert.deepEqual(reports, ["scheduled agent every run failed: launch failed"]);
      assert.deepEqual(
        runs.map(({ job }) => job.scheduledAtMs),
        [minuteStartMs(START) + MINUTE_MS, minuteStartMs(START) + 2 * MINUTE_MS],
      );
    });
  });
});

async function withFreeRuns(check: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withScheduler({ holdRuns: false }, check);
}

async function withHeldRuns(check: (fixture: Fixture) => Promise<void>): Promise<void> {
  await withScheduler({ holdRuns: true }, check);
}

async function withScheduler(
  options: { holdRuns: boolean },
  check: (fixture: Fixture) => Promise<void>,
): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), "pi-mux-scheduled-agents-"));
  const controller = new AbortController();
  const clock = new FakeClock(START.getTime());
  const runs: HeldRun[] = [];
  const reports: string[] = [];
  let isSettled = false;
  const engine = runScheduledAgents({
    directory,
    signal: controller.signal,
    clock,
    run: (job, signal) =>
      new Promise<void>((resolve, reject) => {
        runs.push({ job, signal, resolve, reject });
        if (!options.holdRuns) resolve();
      }),
    report: (message) => {
      reports.push(message);
    },
  }).then(() => {
    isSettled = true;
  });
  try {
    await check({
      directory,
      signal: controller.signal,
      clock,
      runs,
      reports,
      abort: () => controller.abort(),
      isSettled: () => isSettled,
    });
  } finally {
    controller.abort();
    for (const run of runs) run.resolve();
    await engine;
    rmSync(directory, { recursive: true, force: true });
  }
}

class FakeClock {
  private nowMs: number;
  private requestedSleepMs = 0;
  private readonly sleepers = new Set<() => void>();
  private readonly idleResolvers = new Set<() => void>();

  constructor(startMs: number) {
    this.nowMs = startMs;
  }

  readonly now = (): number => this.nowMs;

  readonly sleep = (ms: number, signal: AbortSignal): Promise<void> =>
    new Promise((resolve) => {
      this.requestedSleepMs = ms;
      const wake = () => {
        this.sleepers.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      this.sleepers.add(wake);
      signal.addEventListener("abort", wake, { once: true });
      for (const resolveIdle of this.idleResolvers) resolveIdle();
      this.idleResolvers.clear();
    });

  wakeOnTime(): Promise<void> {
    return this.wakeLateBy(0);
  }

  wakeLateBy(lateMs: number): Promise<void> {
    return this.advance(this.requestedSleepMs + lateMs);
  }

  async advance(ms: number): Promise<void> {
    const idle = new Promise<void>((resolve) => this.idleResolvers.add(resolve));
    this.nowMs += ms;
    for (const wake of this.sleepers) wake();
    await idle;
  }
}

function writeAgent(directory: string, id: string, cron: string, cwd: string, body: string): void {
  writeFileSync(
    join(directory, `${id}.md`),
    `---\ncron: ${JSON.stringify(cron)}\ncwd: ${JSON.stringify(cwd)}\n---\n${body}`,
  );
}

function minuteStartMs(date: Date): number {
  return Math.floor(date.getTime() / MINUTE_MS) * MINUTE_MS;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
