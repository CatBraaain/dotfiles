import assert from "node:assert/strict";
import { describe, it, spyOn } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import coreExtension, { CORE_MEMBERS, loadCoreMembers, type CoreMember } from "./index.ts";

const MEMBER_NAMES = [
  "send-delay",
  "agents",
  "chat-renderer",
  "custom-editor",
  "downloads-guard",
  "footer",
  "model-sync",
  "model-scope",
  "new-session",
  "pi-docs",
  "pi-mux-bridge",
  "provider-usage",
  "recontext",
  "resource-logging",
  "run",
  "session-gc",
  "session-search",
  "skill-shortcut",
  "skill-status",
  "startup",
  "stream-idle-timeout",
  "stream-repetition-guard",
  "system-prompt",
  "tickets",
  "titlebar",
  "tools",
  "walk-history",
  "web-search",
  "working-elapsed-time",
  "worktree",
];

type FailurePhase = "load" | "factory";

function recordingMembers(
  calls: string[],
  failure: { name: string; phase: FailurePhase } | undefined,
) {
  const error = new Error(`${failure?.name} ${failure?.phase}`);
  const members = ["first", "second", "third"].map((name): CoreMember => {
    const record = (): void => void calls.push(name);
    if (failure?.name !== name) return { name, load: async () => ({ default: record }) };
    return failure.phase === "load"
      ? { name, load: () => Promise.reject(error) }
      : {
          name,
          load: async () => ({
            default: () => {
              throw error;
            },
          }),
        };
  });
  return { members, error };
}

async function withSilencedConsoleError(run: () => Promise<void>): Promise<void> {
  const spy = spyOn(console, "error").mockImplementation(() => {});
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
}

describe("core extension", () => {
  it("lists send-delay first and the remaining members in name order", () => {
    const names = CORE_MEMBERS.map((member) => member.name);

    assert.deepEqual(names, MEMBER_NAMES);
  });

  it("every member resolves to a module with a default factory", async () => {
    for (const member of CORE_MEMBERS) {
      const module = await member.load();

      assert.equal(typeof module.default, "function", member.name);
    }
  });

  it("calls each member factory in list order", async () => {
    const calls: string[] = [];
    const { members } = recordingMembers(calls, undefined);
    const noPi = {} as ExtensionAPI;

    const errors = await loadCoreMembers(noPi, members);

    assert.deepEqual(errors, []);
    assert.deepEqual(calls, ["first", "second", "third"]);
  });

  for (const phase of ["load", "factory"] as const) {
    it(`keeps loading the remaining members when a member ${phase} fails`, async () => {
      const calls: string[] = [];
      const { members, error } = recordingMembers(calls, { name: "second", phase });
      const noPi = {} as ExtensionAPI;

      await withSilencedConsoleError(async () => {
        const errors = await loadCoreMembers(noPi, members);

        assert.deepEqual(calls, ["first", "third"]);
        assert.deepEqual(errors, [{ member: "second", error }]);
      });
    });
  }

  it("exports an async factory", () => {
    assert.equal(typeof coreExtension, "function");
    assert.equal(coreExtension.constructor.name, "AsyncFunction");
  });
});
