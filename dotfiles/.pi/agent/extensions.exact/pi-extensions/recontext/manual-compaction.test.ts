import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "bun:test";
import {
  CustomEditor,
  initTheme,
  type KeybindingsManager,
  SessionManager,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  type Component,
  type EditorComponent,
  type EditorTheme,
  type TUI,
} from "@earendil-works/pi-tui";
import { preparationFixture } from "./preparation-fixture.ts";
import { projectPendingMessages, REPLACEMENT_STATE } from "./projection.ts";
import { appendToolRound, assistant } from "./test-fixture.ts";

const RECENT = "r".repeat(200_000);

async function fixture() {
  initTheme("dark", false);
  const tui = { requestRender() {}, terminal: { rows: 24 } } as unknown as TUI;
  const theme = { borderColor: (text: string) => text } as EditorTheme;
  const keys = getKeybindings() as KeybindingsManager;
  const submitted: string[] = [];
  let editor!: EditorComponent;
  let previousEditor: EditorComponent | undefined;
  let progress: (Component & { dispose?(): void }) | undefined;
  const ui: Partial<ExtensionContext["ui"]> = {
    getEditorComponent() {
      return (...args) => {
        previousEditor = new CustomEditor(...args);
        return previousEditor;
      };
    },
    setEditorComponent(factory) {
      assert.ok(factory);
      editor = factory(tui, theme, keys);
      editor.onSubmit = (text) => submitted.push(text);
    },
    custom(factory) {
      return new Promise((resolve, reject) => {
        const component = factory(tui, this.theme!, keys, (result) => {
          progress?.dispose?.();
          progress = undefined;
          resolve(result);
        });
        Promise.resolve(component).then((loader) => {
          progress = loader;
        }, reject);
      });
    },
  };
  const h = await preparationFixture({ mode: "tui", contextWindow: 500_000, ui });
  assert.deepEqual(h.errors, []);
  assert.ok(editor);
  assert.equal(editor, previousEditor);
  async function submit(text: string) {
    await editor.onSubmit!(text);
  }
  return { ...h, state: h.fake.state, editor, submitted, submit, progress: () => progress };
}

function modelInput(manager: SessionManager) {
  return JSON.stringify(projectPendingMessages(manager.buildSessionProjection().messages, manager));
}

describe("TUI /compact", () => {
  it("uses the current projection across consecutive submissions, resume, and the next real turn", async () => {
    const h = await fixture();
    try {
      const { manager, state } = h;
      const sessionId = manager.getSessionId();
      manager.appendMessage(
        assistant(undefined, `FIRST_TAIL${RECENT.slice(0, 100_000)}`, "stop", 7),
      );
      manager.appendMessage({ role: "user", content: RECENT.slice(100_000), timestamp: 8 });
      const original = structuredClone(manager.getBranch());
      state.summaryText = "FIRST_SUMMARY";
      await h.submit("/compact");
      assert.deepEqual(h.notices, ["Context compacted"]);
      assert.deepEqual(h.submitted, []);
      assert.equal(state.requests.length, 1);
      const first = JSON.stringify(state.requests[0]!.context.messages);
      assert.match(first, /OLD /);
      assert.match(first, /PENDING/);
      assert.doesNotMatch(first, /FIRST_TAIL/);
      assert.match(modelInput(manager), /FIRST_SUMMARY/);
      assert.match(modelInput(manager), /FIRST_TAIL/);
      assert.doesNotMatch(modelInput(manager), /OLD |old answer/);

      manager.appendMessage({ role: "user", content: `SECOND_TAIL${RECENT}`, timestamp: 9 });
      state.summaryText = "SECOND_SUMMARY";
      await h.submit("/compact");
      assert.equal(state.requests.length, 2);
      const second = JSON.stringify(state.requests[1]!.context.messages);
      assert.match(second, /FIRST_SUMMARY/);
      assert.match(second, /FIRST_TAIL/);
      assert.doesNotMatch(second, /OLD |old answer|SECOND_TAIL/);
      assert.deepEqual(manager.getBranch().slice(0, original.length), original);
      const file = join(manager.getCwd(), "resume.jsonl");
      writeFileSync(
        file,
        [manager.getHeader(), ...manager.getBranch()].map((e) => JSON.stringify(e)).join("\n") +
          "\n",
      );
      const resumed = SessionManager.open(file);
      assert.equal(resumed.getSessionId(), sessionId);
      assert.match(JSON.stringify(resumed.getBranch()), /OLD /);
      assert.match(modelInput(resumed), /SECOND_SUMMARY/);
      assert.match(modelInput(resumed), /SECOND_TAIL/);
      assert.doesNotMatch(modelInput(resumed), /OLD |FIRST_SUMMARY|FIRST_TAIL/);

      await h.session.prompt("Continue");
      assert.deepEqual(h.errors, []);
      const normal = JSON.stringify(state.requests.at(-1)!.context.messages);
      assert.match(normal, /SECOND_SUMMARY/);
      assert.match(normal, /SECOND_TAIL/);
      assert.match(normal, /Continue/);
      assert.doesNotMatch(normal, /OLD |FIRST_SUMMARY|FIRST_TAIL/);
      const committed = JSON.stringify(manager.buildSessionProjection().messages);
      assert.match(committed, /SECOND_SUMMARY/);
      assert.doesNotMatch(committed, /OLD |FIRST_SUMMARY|FIRST_TAIL/);
      assert.equal(
        manager.getBranch().some((e) => e.type === "compaction"),
        false,
      );
      assert.equal(manager.getSessionId(), sessionId);
      assert.deepEqual(manager.getBranch().slice(0, original.length), original);
    } finally {
      await h.dispose();
    }
  });

  it("keeps a parallel tool round intact at the cut and sends extra instructions only to the summarizer", async () => {
    const h = await fixture();
    try {
      h.manager.appendCompaction("PREVIOUS_STANDARD", h.seed.old, 1);
      appendToolRound(h.manager, {
        callIds: ["a", "b"],
        label: "PARALLEL",
        timestamp: 7,
        resultChars: 105_000,
      });
      h.manager.appendMessage(assistant(undefined, "FINISHED", "stop", 10));
      const before = h.manager.getLeafId();
      h.state.beforeReply = () => {
        h.manager.appendCustomEntry("display-metadata", {});
      };
      await h.submit(" /compact focus on decisions ");
      assert.deepEqual(h.notices, ["Context compacted"]);
      assert.equal(h.state.requests.length, 1);
      const summary = JSON.stringify(h.state.requests[0]!.context.messages);
      assert.match(summary, /focus on decisions/);
      assert.match(summary, /PREVIOUS_STANDARD/);
      assert.doesNotMatch(summary, /PARALLEL|FINISHED/);
      const input = modelInput(h.manager);
      assert.match(input, /PARALLEL:a:/);
      assert.match(input, /PARALLEL:b:/);
      assert.match(input, /toolCall/);
      assert.doesNotMatch(input, /focus on decisions|OLD |PREVIOUS_STANDARD/);
      h.manager.branch(before!);
      assert.match(modelInput(h.manager), /OLD /);
    } finally {
      await h.dispose();
    }
  });

  it("passes ordinary input through the existing editor and skips an undersized session", async () => {
    const h = await fixture();
    try {
      h.editor.setText("/compact-more");
      h.editor.handleInput("\r");
      await h.submit("hello");
      assert.deepEqual(h.submitted, ["/compact-more", "hello"]);
      const original = modelInput(h.manager);
      await h.submit("/compact");
      assert.match(h.notices.at(-1)!, /Nothing to compact/);
      assert.deepEqual(h.state.requests, []);
      assert.equal(modelInput(h.manager), original);
    } finally {
      await h.dispose();
    }
  });

  it("stops a running turn before summarizing from the editor", async () => {
    const h = await fixture();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      h.manager.appendMessage(assistant(undefined, RECENT));
      h.state.beforeReply = ({ kind }) => {
        if (kind !== "normal") return;
        started.resolve();
        return release.promise;
      };
      const turn = h.session.prompt("In progress");
      await started.promise;
      h.editor.setText("/compact");
      h.editor.handleInput("\r");
      assert.equal(h.editor.getText(), "");
      release.resolve();
      await turn;
      await h.submit("after");
      assert.deepEqual(h.submitted, ["after"]);
      assert.deepEqual(h.state.timeline, [
        "normal:start",
        "normal:end",
        "summary:start",
        "summary:end",
      ]);
      assert.deepEqual(h.notices, ["Context compacted"]);
      assert.doesNotMatch(modelInput(h.manager), /OLD /);
      assert.match(modelInput(h.manager), /In progress/);
    } finally {
      release.resolve();
      await h.dispose();
    }
  });

  it("shows progress, waits without queueing input, and cancels without accepting a late response", async () => {
    const h = await fixture();
    const started = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    try {
      h.manager.appendMessage(assistant(undefined, RECENT));
      const original = modelInput(h.manager);
      h.state.beforeReply = () => {
        started.resolve();
        return reply.promise;
      };
      const running = h.submit("/compact");
      await started.promise;
      const progress = h.progress();
      assert.ok(progress);
      assert.match(progress.render(80).join("\n"), /Compacting context/);
      const next = h.submit("next");
      assert.deepEqual(h.submitted, []);
      assert.equal(h.session.pendingMessageCount, 0);
      progress.handleInput!("\x1b");
      await running;
      await next;
      assert.ok(h.state.requests[0]!.options.signal?.aborted);
      assert.match(h.notices.at(-1)!, /Cancelled/);
      assert.equal(h.progress(), undefined);
      assert.deepEqual(h.submitted, ["next"]);
      reply.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(h.state.active, 0);
      assert.equal(modelInput(h.manager), original);
    } finally {
      reply.resolve();
      await h.dispose();
    }
  });

  it("leaves the projection untouched on provider failure or incomplete output", async () => {
    const h = await fixture();
    try {
      h.manager.appendMessage(assistant(undefined, RECENT));
      const original = modelInput(h.manager);
      h.state.summaryReason = "error";
      await h.submit("/compact");
      assert.match(h.notices.at(-1)!, /Synthetic summary error/);
      h.state.summaryReason = "length";
      await h.submit("/compact");
      assert.match(h.notices.at(-1)!, /length/);
      h.state.summaryReason = "toolUse";
      await h.submit("/compact");
      assert.match(h.notices.at(-1)!, /toolUse/);
      h.state.summaryReason = "stop";
      h.state.summaryText = "  ";
      await h.submit("/compact");
      assert.match(h.notices.at(-1)!, /Empty summary/);
      assert.equal(modelInput(h.manager), original);
    } finally {
      await h.dispose();
    }
  });

  it("rejects stale summaries if the conversation changes before application", async () => {
    const h = await fixture();
    try {
      h.manager.appendMessage(assistant(undefined, RECENT));
      h.state.summaryText = "stale";
      h.state.beforeReply = () => {
        h.manager.appendMessage({ role: "user", content: "CHANGED", timestamp: 99 });
      };
      await h.submit("/compact");
      assert.match(h.notices.at(-1)!, /context changed/);
      assert.match(modelInput(h.manager), /CHANGED/);
      assert.equal(
        h.manager
          .getBranch()
          .some((e) => e.type === "custom" && e.customType === REPLACEMENT_STATE),
        false,
      );
    } finally {
      await h.dispose();
    }
  });
});
