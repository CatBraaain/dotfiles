import assert from "node:assert/strict";
import type { ExtensionAPI, InputEvent } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, it, jest, spyOn } from "bun:test";
import workingElapsedTime from "./extension.ts";

type Input = Pick<InputEvent, "source" | "streamingBehavior">;
type TestContext = {
  mode: "tui" | "rpc";
  ui: { setWorkingMessage(message?: string): void };
};
type Handler = (event: Input | undefined, ctx: TestContext) => void;

function createHarness(mode: TestContext["mode"] = "tui") {
  const handlers = new Map<string, Handler>();
  const messages: (string | undefined)[] = [];
  const ctx: TestContext = {
    mode,
    ui: {
      setWorkingMessage(message) {
        messages.push(message);
      },
    },
  };

  workingElapsedTime({
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
  } as ExtensionAPI);

  return {
    messages,
    emit(event: string, input?: Input) {
      handlers.get(event)?.(input, ctx);
    },
  };
}

describe("working elapsed time", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    const clockStartMs = Date.now();
    spyOn(performance, "now").mockImplementation(() => Date.now() - clockStartMs);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  it("counts from the interactive input and updates the label every second", () => {
    const { emit, messages } = createHarness();
    emit("input", { source: "interactive" });
    assert.deepEqual(messages, []);

    jest.advanceTimersByTime(2_000);
    emit("agent_start");
    jest.advanceTimersByTime(1_000);
    assert.deepEqual(messages, ["Working · 2s", "Working · 3s"]);
  });

  it("keeps counting through turns, tools, and low-level run boundaries", () => {
    const { emit, messages } = createHarness();
    emit("input", { source: "interactive" });
    emit("agent_start");
    jest.advanceTimersByTime(59_000);
    emit("tool_execution_end");
    emit("agent_end");
    emit("agent_start");
    emit("turn_start");
    jest.advanceTimersByTime(2_000);
    assert.deepEqual(messages.slice(-3), ["Working · 59s", "Working · 1m 00s", "Working · 1m 01s"]);
    assert.equal(messages.length, 62);
  });

  it.each(["steer", "followUp"] as const)(
    "restarts the elapsed seconds when interactive input is sent as %s",
    (streamingBehavior) => {
      const { emit, messages } = createHarness();
      emit("input", { source: "interactive" });
      emit("agent_start");
      jest.advanceTimersByTime(2_500);
      emit("input", { source: "interactive", streamingBehavior });
      jest.advanceTimersByTime(1_000);
      assert.deepEqual(messages.slice(-3), ["Working · 2s", "Working · 0s", "Working · 1s"]);
    },
  );

  it("does not start the clock for an extension-originated message", () => {
    const { emit, messages } = createHarness();
    emit("input", { source: "extension" });
    emit("agent_start");
    jest.advanceTimersByTime(2_000);
    assert.deepEqual(messages, []);
  });

  it("does not reset the clock for an extension-originated message", () => {
    const { emit, messages } = createHarness();
    emit("input", { source: "interactive" });
    emit("agent_start");
    jest.advanceTimersByTime(1_000);
    emit("input", { source: "extension" });
    jest.advanceTimersByTime(1_000);
    assert.deepEqual(messages, ["Working · 0s", "Working · 1s", "Working · 2s"]);
  });

  it.each(["agent_settled", "session_shutdown"])(
    "stops updating and restores the default working label on %s",
    (ending) => {
      const { emit, messages } = createHarness();
      emit("input", { source: "interactive" });
      emit("agent_start");
      emit(ending);
      jest.advanceTimersByTime(2_000);
      assert.deepEqual(messages, ["Working · 0s", undefined]);
      assert.equal(jest.getTimerCount(), 0);
    },
  );

  it("leaves the UI alone outside TUI mode", () => {
    const { emit, messages } = createHarness("rpc");
    emit("input", { source: "interactive" });
    emit("agent_start");
    jest.advanceTimersByTime(2_000);
    assert.deepEqual(messages, []);
    assert.equal(jest.getTimerCount(), 0);
  });
});
