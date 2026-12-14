import assert from "node:assert/strict";
import { describe, it, spyOn } from "bun:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import providerUsageExtension, {
  buildUsageWidgetLines,
  formatRelativeTime,
  formatUsageLine,
  parseUsageJson,
  type UsageEntry,
} from "./extension";

const NOW = Date.parse("2026-10-26T12:00:00+09:00");

const minutesLater = (minutes: number): string => new Date(NOW + minutes * 60_000).toISOString();

const entryWith = (overrides: Partial<UsageEntry>): UsageEntry => ({
  provider: "zai",
  short: 88,
  shortResetsAt: minutesLater(150),
  long: 98,
  longResetsAt: minutesLater(7 * 24 * 60),
  ...overrides,
});

describe("formatRelativeTime", () => {
  it("formats minutes only for less than an hour", () => {
    assert.equal(formatRelativeTime(minutesLater(30), NOW), "30m");
  });

  it("formats hours and minutes for less than a day", () => {
    assert.equal(formatRelativeTime(minutesLater(90), NOW), "1h30m");
  });

  it("pads minutes below ten when hours are present", () => {
    assert.equal(formatRelativeTime(minutesLater(65), NOW), "1h05m");
  });

  it("keeps zero minutes for an exact hour", () => {
    assert.equal(formatRelativeTime(minutesLater(120), NOW), "2h00m");
  });

  it("formats days, hours, and minutes for a day or more", () => {
    assert.equal(formatRelativeTime(minutesLater(5 * 24 * 60 + 14 * 60 + 10), NOW), "5d14h10m");
  });

  it("pads hours and minutes below ten when days are present", () => {
    assert.equal(formatRelativeTime(minutesLater(25 * 60 + 5), NOW), "1d01h05m");
  });

  it("keeps zero hours and minutes for an exact day", () => {
    assert.equal(formatRelativeTime(minutesLater(5 * 24 * 60), NOW), "5d00h00m");
  });

  it("rounds a partial minute up across a day boundary", () => {
    assert.equal(formatRelativeTime(minutesLater(24 * 60 - 0.5), NOW), "1d00h00m");
  });

  it("omits absent upper units for a single minute", () => {
    assert.equal(formatRelativeTime(minutesLater(1), NOW), "1m");
  });

  it("shows 0m for an already expired reset", () => {
    assert.equal(formatRelativeTime(minutesLater(-1), NOW), "0m");
  });

  it("shows ? for an unparseable reset time", () => {
    assert.equal(formatRelativeTime("not-a-date", NOW), "?");
  });
});

describe("formatUsageLine", () => {
  it("renders both windows with percentages and reset countdowns", () => {
    const line = formatUsageLine(entryWith({}), NOW);
    assert.equal(line, "zai | short  88% ↻ 2h30m | long  98% ↻ 7d00h00m");
  });

  it("renders an em dash for a window without a percentage", () => {
    const line = formatUsageLine(entryWith({ short: null, shortResetsAt: null }), NOW);
    assert.equal(line, "zai | short    — | long  98% ↻ 7d00h00m");
  });

  it("omits the countdown when the reset time is missing", () => {
    const line = formatUsageLine(entryWith({ longResetsAt: null }), NOW);
    assert.equal(line, "zai | short  88% ↻ 2h30m | long  98%");
  });

  it("maps known provider ids to short labels", () => {
    const line = formatUsageLine(entryWith({ provider: "openai-codex" }), NOW);
    assert.equal(line.startsWith("codex "), true);
  });

  it("keeps unknown provider ids as-is", () => {
    const line = formatUsageLine(entryWith({ provider: "openrouter" }), NOW);
    assert.equal(line.startsWith("openrouter "), true);
  });
});

describe("buildUsageWidgetLines", () => {
  it("returns one line per provider", () => {
    const lines = buildUsageWidgetLines(
      [entryWith({}), entryWith({ provider: "openai-codex" })],
      NOW,
    );
    assert.equal(lines?.length, 2);
  });

  it("aligns providers, percentages, resets, and pipe separators across all rows", () => {
    const lines = buildUsageWidgetLines(
      [
        entryWith({
          provider: "openai-codex",
          short: null,
          shortResetsAt: null,
          long: 76,
          longResetsAt: minutesLater(5 * 24 * 60 + 19 * 60),
        }),
        entryWith({
          provider: "commandcode",
          short: 100,
          shortResetsAt: minutesLater(5 * 24 * 60 + 20 * 60),
          long: 100,
          longResetsAt: minutesLater(28 * 24 * 60 + 13 * 60),
        }),
        entryWith({
          short: 0,
          shortResetsAt: minutesLater(4),
          long: 64,
          longResetsAt: minutesLater(5 * 24 * 60 + 14 * 60),
        }),
      ],
      NOW,
    );
    assert.deepEqual(lines, [
      "codex   | short    —            | long  76% ↻  5d19h00m",
      "command | short 100% ↻ 5d20h00m | long 100% ↻ 28d13h00m",
      "zai     | short   0% ↻       4m | long  64% ↻  5d14h00m",
    ]);
  });

  it("reserves reset columns for missing timestamps and percentages", () => {
    const lines = buildUsageWidgetLines(
      [
        entryWith({ shortResetsAt: null, long: null }),
        entryWith({ provider: "openai-codex", longResetsAt: minutesLater(4) }),
      ],
      NOW,
    );
    assert.deepEqual(lines, [
      "zai   | short  88%         | long    —",
      "codex | short  88% ↻ 2h30m | long  98% ↻ 4m",
    ]);
  });

  it("omits reset column spacing when every reset is missing", () => {
    const lines = buildUsageWidgetLines(
      [
        entryWith({ short: null, shortResetsAt: null, longResetsAt: null }),
        entryWith({ provider: "commandcode", shortResetsAt: null, longResetsAt: null }),
      ],
      NOW,
    );
    assert.deepEqual(lines, [
      "zai     | short    — | long  98%",
      "command | short  88% | long  98%",
    ]);
  });

  it("sizes the provider column using unknown labels and visible terminal widths", () => {
    const lines = buildUsageWidgetLines(
      [
        entryWith({ provider: "openrouter", shortResetsAt: null, longResetsAt: null }),
        entryWith({ provider: "ＡＰＩ", shortResetsAt: null, longResetsAt: null }),
      ],
      NOW,
    );
    assert.deepEqual(lines, [
      "openrouter | short  88% | long  98%",
      "ＡＰＩ     | short  88% | long  98%",
    ]);
  });

  it("aligns invalid and expired reset times with valid countdowns", () => {
    const lines = buildUsageWidgetLines(
      [
        entryWith({ shortResetsAt: "not-a-date", longResetsAt: minutesLater(-1) }),
        entryWith({ shortResetsAt: minutesLater(65), longResetsAt: minutesLater(60) }),
      ],
      NOW,
    );
    assert.deepEqual(lines, [
      "zai | short  88% ↻     ? | long  98% ↻    0m",
      "zai | short  88% ↻ 1h05m | long  98% ↻ 1h00m",
    ]);
  });

  it("returns undefined for no providers", () => {
    assert.equal(buildUsageWidgetLines([], NOW), undefined);
  });
});

describe("parseUsageJson", () => {
  it("parses the usage-cli JSON output", () => {
    const stdout = JSON.stringify([
      {
        provider: "openai-codex",
        short: null,
        shortResetsAt: null,
        long: 100,
        longResetsAt: minutesLater(60),
      },
      {
        provider: "zai",
        short: 88,
        shortResetsAt: minutesLater(150),
        long: 98,
        longResetsAt: null,
      },
    ]);
    const entries = parseUsageJson(stdout);
    assert.equal(entries.length, 2);
    assert.equal(entries[1]?.short, 88);
    assert.equal(entries[1]?.longResetsAt, null);
  });

  it("returns no entries for invalid JSON", () => {
    assert.deepEqual(parseUsageJson("not json"), []);
  });

  it("returns no entries when a field has the wrong type", () => {
    const stdout = JSON.stringify([
      { provider: 1, short: null, shortResetsAt: null, long: 100, longResetsAt: null },
    ]);
    assert.deepEqual(parseUsageJson(stdout), []);
  });

  it("returns no entries when the root is not an array", () => {
    assert.deepEqual(parseUsageJson("{}"), []);
  });
});

function createLifecycleHarness() {
  const timers = new Map<ReturnType<typeof setInterval>, () => void>();
  const retries = new Map<ReturnType<typeof setTimeout>, () => void>();
  const timerDelays: (number | undefined)[] = [];
  function scheduleInterval(callback: () => void, delay?: number) {
    timerDelays.push(delay);
    const timer = {} as ReturnType<typeof setInterval>;
    timers.set(timer, callback);
    return timer;
  }
  function scheduleRetry(callback: () => void) {
    const timer = {} as ReturnType<typeof setTimeout>;
    retries.set(timer, () => {
      retries.delete(timer);
      callback();
    });
    return timer;
  }
  const setTimer = spyOn(globalThis, "setInterval").mockImplementation(
    scheduleInterval as typeof setInterval,
  );
  const clearTimer = spyOn(globalThis, "clearInterval").mockImplementation((timer) => {
    timers.delete(timer as ReturnType<typeof setInterval>);
  });
  const setRetry = spyOn(globalThis, "setTimeout").mockImplementation(
    scheduleRetry as typeof setTimeout,
  );
  const clearRetry = spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    retries.delete(timer as ReturnType<typeof setTimeout>);
  });
  const now = spyOn(Date, "now").mockReturnValue(NOW);

  function createRuntime(mode: ExtensionContext["mode"] = "tui") {
    const handlers = new Map<string, (event: { reason: string }, ctx: ExtensionContext) => void>();
    const requests: {
      receive: (entries: UsageEntry[]) => void;
      signal: AbortSignal;
      close: () => void;
      fail: (reason: Error) => void;
    }[] = [];
    const widgets: unknown[][] = [];
    let isStale = false;
    let contextReads = 0;
    const ctx = {
      get hasUI() {
        contextReads++;
        return mode === "tui" || mode === "rpc";
      },
      mode,
      get ui() {
        contextReads++;
        if (isStale) throw new Error("This extension context is stale");
        return {
          setWidget(...args: unknown[]) {
            widgets.push(args);
          },
        };
      },
    } as unknown as ExtensionContext;
    const pi = {
      on(name: string, handler: (event: { reason: string }, ctx: ExtensionContext) => void) {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI;
    providerUsageExtension(pi, (_pi, signal, receive) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      requests.push({ signal, receive, close: resolve, fail: reject });
      return promise;
    });

    return {
      requests,
      widgets,
      get contextReads() {
        return contextReads;
      },
      markStale() {
        isStale = true;
      },
      start(reason = "startup") {
        handlers.get("session_start")?.({ reason }, ctx);
      },
      shutdown(reason = "reload") {
        handlers.get("session_shutdown")?.({ reason }, ctx);
        isStale = true;
      },
    };
  }

  return {
    timers,
    timerDelays,
    retries,
    now,
    createRuntime,
    restore() {
      setTimer.mockRestore();
      clearTimer.mockRestore();
      setRetry.mockRestore();
      clearRetry.mockRestore();
      now.mockRestore();
    },
  };
}

function renderWidget(widget: unknown): string[] {
  const factory = widget as (
    ui: unknown,
    theme: { fg: (color: string, text: string) => string },
  ) => { render: (width: number) => string[] };
  return factory(undefined, { fg: (_color, text) => text }).render(80);
}

describe("provider usage lifecycle", () => {
  for (const reason of ["startup", "reload"]) {
    for (const mode of ["print", "json"] as const) {
      it(`does not subscribe in ${mode} mode after ${reason}`, () => {
        const harness = createLifecycleHarness();
        try {
          const runtime = harness.createRuntime(mode);
          runtime.start(reason);
          assert.equal(runtime.requests.length, 0);
          assert.equal(harness.timers.size, 0);
        } finally {
          harness.restore();
        }
      });
    }

    it(`subscribes once on ${reason} and recalculates the countdown locally every second`, () => {
      const harness = createLifecycleHarness();
      try {
        const runtime = harness.createRuntime();
        runtime.start(reason);
        assert.equal(runtime.requests.length, 1);
        assert.equal(harness.timers.size, 1);
        assert.deepEqual(harness.timerDelays, [1_000]);
        const request = runtime.requests[0]!;
        request.receive([entryWith({ shortResetsAt: minutesLater(1 / 60) })]);
        assert.deepEqual(renderWidget(runtime.widgets[0]![1]), [
          "zai | short  88% ↻ 1m | long  98% ↻ 7d00h00m",
        ]);
        const tick = [...harness.timers.values()][0]!;
        harness.now.mockReturnValue(NOW + 1_000);
        tick();
        assert.deepEqual(renderWidget(runtime.widgets[1]![1]), [
          "zai | short  88% ↻ 0m | long  98% ↻ 7d00h00m",
        ]);
        harness.now.mockReturnValue(NOW + 2_000);
        tick();
        assert.equal(runtime.widgets.length, 2);
        request.receive([entryWith({ short: 2 })]);
        assert.deepEqual(renderWidget(runtime.widgets[2]![1]), [
          "zai | short   2% ↻ 2h30m | long  98% ↻ 7d00h00m",
        ]);
        assert.equal(runtime.requests.length, 1);
        runtime.shutdown();
        assert.equal(request.signal.aborted, true);
      } finally {
        harness.restore();
      }
    });
  }

  it("uses lines in RPC mode and clears the widget on an empty snapshot", () => {
    const harness = createLifecycleHarness();
    try {
      const runtime = harness.createRuntime("rpc");
      runtime.start();
      const request = runtime.requests[0]!;
      request.receive([entryWith({})]);
      request.receive([]);
      assert.deepEqual(runtime.widgets, [
        [
          "provider-usage",
          ["zai | short  88% ↻ 2h30m | long  98% ↻ 7d00h00m"],
          { placement: "belowEditor" },
        ],
        ["provider-usage", undefined, { placement: "belowEditor" }],
      ]);
      runtime.shutdown();
    } finally {
      harness.restore();
    }
  });

  it("clears the widget even when the first snapshot is empty", () => {
    const harness = createLifecycleHarness();
    try {
      const runtime = harness.createRuntime();
      runtime.start();
      runtime.requests[0]!.receive([]);
      assert.equal(runtime.widgets.length, 1);
      assert.equal(runtime.widgets[0]![1], undefined);
      runtime.shutdown();
    } finally {
      harness.restore();
    }
  });

  it("ignores stale UI errors on updates, clears, and failures", async () => {
    const harness = createLifecycleHarness();
    try {
      const runtime = harness.createRuntime();
      runtime.start();
      runtime.markStale();
      const request = runtime.requests[0]!;
      request.receive([entryWith({})]);
      request.receive([]);
      request.fail(new Error("Fixture failure"));
      await Promise.resolve();
      assert.equal(runtime.widgets.length, 0);
      assert.equal(harness.retries.size, 1);
      runtime.shutdown();
    } finally {
      harness.restore();
    }
  });

  for (const outcome of ["failure", "disconnect"]) {
    it(`reconnects after ${outcome} without redisplaying stale data`, async () => {
      const harness = createLifecycleHarness();
      try {
        const runtime = harness.createRuntime();
        runtime.start();
        const request = runtime.requests[0]!;
        if (outcome === "failure") request.fail(new Error("Fixture failure"));
        else {
          request.receive([entryWith({})]);
          request.close();
        }
        await Promise.resolve();
        assert.deepEqual(renderWidget(runtime.widgets.at(-1)![1]), ["usage-cli unavailable"]);
        assert.equal(harness.retries.size, 1);
        for (const tick of harness.timers.values()) tick();
        assert.deepEqual(renderWidget(runtime.widgets.at(-1)![1]), ["usage-cli unavailable"]);
        const retry = [...harness.retries.values()][0]!;
        retry();
        assert.equal(runtime.requests.length, 2);
        runtime.requests[1]!.receive([entryWith({ short: 3 })]);
        assert.deepEqual(renderWidget(runtime.widgets.at(-1)![1]), [
          "zai | short   3% ↻ 2h30m | long  98% ↻ 7d00h00m",
        ]);
        runtime.shutdown();
      } finally {
        harness.restore();
      }
    });
  }

  it("cancels a pending retry and ignores its queued callback after shutdown", async () => {
    const harness = createLifecycleHarness();
    try {
      const runtime = harness.createRuntime();
      runtime.start();
      runtime.requests[0]!.close();
      await Promise.resolve();
      const retry = [...harness.retries.values()][0]!;
      runtime.shutdown();
      retry();
      assert.equal(harness.retries.size, 0);
      assert.equal(runtime.requests.length, 1);
    } finally {
      harness.restore();
    }
  });

  for (const reason of ["new", "resume", "fork"]) {
    it(`keeps usage fetching disabled after ${reason}`, () => {
      const harness = createLifecycleHarness();
      try {
        const runtime = harness.createRuntime();
        runtime.start(reason);
        assert.equal(runtime.requests.length, 0);
        assert.equal(harness.timers.size, 0);
      } finally {
        harness.restore();
      }
    });
  }

  for (const reason of ["quit", "reload", "new", "resume", "fork"]) {
    for (const outcome of ["entries", "empty", "error"]) {
      it(`discards pending ${outcome} without reading the context after ${reason}`, async () => {
        const harness = createLifecycleHarness();
        try {
          const runtime = harness.createRuntime();
          runtime.start();
          runtime.shutdown(reason);
          assert.equal(runtime.requests[0]!.signal.aborted, true);
          assert.equal(harness.retries.size, 0);
          const contextReadsAtShutdown = runtime.contextReads;
          const request = runtime.requests[0]!;
          if (outcome === "error") request.fail(new Error("Fixture fetch failed"));
          else request.receive(outcome === "empty" ? [] : [entryWith({})]);
          await Promise.resolve();
          assert.equal(runtime.contextReads, contextReadsAtShutdown);
          assert.equal(runtime.widgets.length, 0);
          assert.equal(harness.retries.size, 0);
          assert.equal(harness.timers.size, 0);
        } finally {
          harness.restore();
        }
      });
    }
  }

  it("stops timers idempotently and ignores a previously queued timer callback", async () => {
    const harness = createLifecycleHarness();
    try {
      const runtime = harness.createRuntime();
      runtime.start();
      const callback = [...harness.timers.values()][0]!;
      runtime.shutdown();
      const contextReadsAtShutdown = runtime.contextReads;
      runtime.shutdown();
      callback();
      assert.equal(runtime.requests.length, 1);
      assert.equal(harness.timers.size, 0);
      runtime.requests[0]!.receive([entryWith({})]);
      await Promise.resolve();
      assert.equal(runtime.contextReads, contextReadsAtShutdown);
    } finally {
      harness.restore();
    }
  });

  it("preserves the new runtime widget when an old runtime request completes", async () => {
    const harness = createLifecycleHarness();
    try {
      const oldRuntime = harness.createRuntime();
      oldRuntime.start();
      oldRuntime.shutdown();
      const oldContextReadsAtShutdown = oldRuntime.contextReads;
      const newRuntime = harness.createRuntime();
      newRuntime.start("reload");
      newRuntime.requests[0]!.receive([entryWith({})]);
      await Promise.resolve();
      oldRuntime.requests[0]!.receive([]);
      await Promise.resolve();
      assert.equal(oldRuntime.contextReads, oldContextReadsAtShutdown);
      assert.equal(oldRuntime.widgets.length, 0);
      assert.equal(newRuntime.widgets.length, 1);
      assert.equal(harness.timers.size, 1);
      newRuntime.shutdown();
    } finally {
      harness.restore();
    }
  });
});
