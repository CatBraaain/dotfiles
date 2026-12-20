import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  createEventBus,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { SEND_DELAY_STATUS_EVENT } from "../send-delay/status.ts";
import { Inbox } from "./messages.ts";
import { registerSessionState, SessionPublication } from "./session-state.ts";
import { SESSION_STATE_EVENT } from "./session-state-tmux.ts";

const sessionId = "owned";
const idle = { kind: "state", state: "waiting-user", title: null, settledMessageId: undefined };

function harness(failures = 0) {
  const events = createEventBus();
  const statuses: unknown[] = [];
  const entries: unknown[] = [];
  const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => void>();
  const ctx = { sessionManager: { getSessionId: () => sessionId } } as ExtensionContext;
  let attempts = 0;
  const pi = {
    events,
    on(name: string, handler: (event: unknown, ctx: ExtensionContext) => void) {
      handlers.set(name, handler);
    },
    appendEntry(customType: string, data: unknown) {
      attempts++;
      if (attempts <= failures) throw new Error("storage error");
      entries.push({ customType, data });
    },
  } as unknown as ExtensionAPI;
  const publication = new SessionPublication(pi, sessionId, null, new Inbox(), () => {});
  registerSessionState(pi, () => publication);
  events.on(SESSION_STATE_EVENT, (event) => statuses.push(event));
  function emit(type: string, fields = {}) {
    handlers.get(type)?.({ type, ...fields }, ctx);
  }
  function sendDelay(fields: object) {
    events.emit(SEND_DELAY_STATUS_EVENT, { sessionId, ...fields });
  }
  function publish() {
    const next = publication.next();
    next?.commit();
    return next?.notification;
  }
  return {
    publication,
    emit,
    publish,
    sendDelay,
    entries,
    statuses,
    get attempts() {
      return attempts;
    },
  };
}

describe("session phases", () => {
  it("announces managed status only after verification and ignores progress and agent_end", () => {
    const { publication, emit, statuses, publish } = harness();
    emit("agent_start");
    publication.bind();
    assert.deepEqual(statuses, [
      { sessionId, state: "running", managed: false },
      { sessionId, state: "running", managed: true },
    ]);
    assert.deepEqual(publish(), { ...idle, state: "running" });
    for (const event of [
      "input",
      "agent_start",
      "turn_start",
      "tool_result",
      "agent_end",
      "turn_end",
      "message_update",
    ]) {
      emit(event);
      assert.equal(publish(), undefined, event);
    }
  });

  for (const end of ["session_compact", "session_compact_failed"]) {
    it(`keeps the outer approval interval ahead of compaction and the run through ${end}`, () => {
      const { publication, emit, publish } = harness();
      publication.bind();
      assert.deepEqual(publish(), idle);
      emit("session_before_compact", { reason: "manual" });
      assert.deepEqual(publish(), { ...idle, state: "compacting" });
      emit("ui_prompt_start");
      assert.deepEqual(publish(), { ...idle, state: "waiting-approval" });
      emit("agent_start");
      emit("session_compact_failed", { reason: "threshold" });
      assert.equal(publish(), undefined);
      emit("ui_prompt_end");
      assert.deepEqual(publish(), { ...idle, state: "compacting" });
      emit(end, { reason: "manual" });
      assert.deepEqual(publish(), { ...idle, state: "running" });
      emit(end, { reason: "manual" });
      assert.equal(publish(), undefined);
      emit("agent_settled", { aborted: true });
      assert.deepEqual(publish(), idle);
    });
  }

  it("ignores automatic compaction and publishes a settlement when approval closes", () => {
    const { publication, emit, publish } = harness();
    publication.bind();
    publish();
    for (const reason of ["threshold", "overflow"]) {
      for (const type of ["session_before_compact", "session_compact", "session_compact_failed"]) {
        emit(type, { reason });
        assert.equal(publish(), undefined, type);
      }
    }
    emit("ui_prompt_start");
    publish();
    emit("agent_settled", { aborted: false });
    assert.equal(publish(), undefined);
    emit("ui_prompt_end");
    assert.deepEqual(publish(), idle);
  });

  it("coalesces pending changes and commits only the title and revision in flight", () => {
    const { publication, emit, publish } = harness();
    publication.bind();
    const initial = publication.next()!;
    emit("agent_start");
    emit("session_info_changed", { name: "superseded" });
    emit("agent_settled", { aborted: false });
    initial.commit();
    const title = "$(echo 'title')\n\"; exit 1";
    emit("session_info_changed", { name: title });
    const latest = publication.next()!;
    assert.deepEqual(latest.notification, { ...idle, title });
    emit("agent_settled", { aborted: true });
    latest.commit();
    assert.deepEqual(publish(), { ...idle, title });
    emit("session_info_changed", { name: title });
    assert.equal(publish(), undefined);
    emit("ui_prompt_start");
    assert.deepEqual(publish(), { ...idle, title, state: "waiting-approval" });
    emit("session_info_changed", { name: undefined });
    assert.deepEqual(publish(), { ...idle, state: "waiting-approval" });
  });

  it("retries the newest state even when it matches the last success", () => {
    const { publication, emit, publish } = harness();
    publication.bind();
    publish();
    emit("agent_start");
    assert.equal(publication.next()?.notification.kind, "state");
    emit("ui_prompt_start");
    emit("session_before_compact", { reason: "manual" });
    emit("session_compact", { reason: "manual" });
    emit("ui_prompt_end");
    assert.deepEqual(publish(), { ...idle, state: "running" });
    emit("session_info_changed", { name: "temporary" });
    publication.next();
    emit("session_info_changed");
    assert.deepEqual(publish(), { ...idle, state: "running" });
    assert.equal(publish(), undefined);
  });

  it("stores all pre-bind settlements in order with the receive time and retries once", () => {
    const h = harness(1);
    const start = Date.now();
    h.emit("agent_settled", { aborted: true });
    h.emit("agent_settled", { aborted: false });
    const end = Date.now();
    assert.deepEqual(h.entries, []);
    h.publication.bind();
    h.publication.bind();
    assert.equal(h.attempts, 3);
    const entries = h.entries as { customType: string; data: { atMs: number } }[];
    assert.deepEqual(
      entries,
      [true, false].map((aborted, index) => ({
        customType: "pi-mux-last-run",
        data: { sessionId, atMs: entries[index]!.data.atMs, aborted },
      })),
    );
    for (const { data } of entries) assert.ok(data.atMs >= start && data.atMs <= end);
  });

  it("continues to idle after two failed writes", () => {
    const h = harness(2);
    h.publication.bind();
    h.emit("agent_start");
    h.publish();
    h.emit("agent_settled", { aborted: false });
    assert.equal(h.attempts, 2);
    assert.deepEqual(h.entries, []);
    assert.deepEqual(h.publish(), idle);
  });

  for (const boundary of ["before_agent_start", "message_end"]) {
    it(`marks queued input processed only when the run including it settles (${boundary})`, () => {
      const h = harness();
      const id = randomUUID();
      const message = { role: "custom", customType: "agent-message", details: { messageId: id } };
      const inbox = h.publication.inbox;
      inbox.deliver(
        { sendMessage() {} },
        { isIdle: () => true, signal: undefined },
        { v: 1, id, text: "hello", from: "external", at: new Date().toISOString() },
      );
      inbox.confirm(id);
      h.publication.bind();
      h.emit("agent_settled", { aborted: true });
      assert.deepEqual(h.publish(), idle);
      h.emit(boundary, { messageType: "custom", message });
      h.emit("agent_start");
      assert.deepEqual(h.publish(), { ...idle, state: "running" });
      h.emit("agent_settled", { aborted: true });
      assert.deepEqual(h.publish(), { ...idle, settledMessageId: id });
    });
  }
});

describe("send delay", () => {
  it("clears a failed preview even when the last confirmed deadline was already null", () => {
    const { publication, publish, sendDelay } = harness();
    publication.bind();
    publish();
    sendDelay({ deadlineMs: null });
    publish();
    sendDelay({ deadlineMs: Date.now() + 1000 });
    assert.equal(publication.next()?.notification.kind, "send-delay");
    sendDelay({ deadlineMs: null });
    assert.equal(publication.needsDelayClear, true);
    assert.deepEqual(publish(), { kind: "send-delay", deadlineMs: null });
    assert.equal(publication.needsDelayClear, false);
  });

  for (const outcome of ["discard", "other", undefined]) {
    it(`validates deadlines, adds the hold and clears on ${outcome}`, () => {
      const { publication, publish, sendDelay } = harness();
      const deadlineMs = Date.now() + 10_000;
      publication.bind();
      publish();
      for (const invalid of [Date.now(), "123", Number.MAX_SAFE_INTEGER, NaN])
        sendDelay({ deadlineMs: invalid });
      sendDelay({ sessionId: "foreign", deadlineMs });
      assert.equal(publish(), undefined);
      sendDelay({ deadlineMs });
      assert.deepEqual(publish(), { kind: "send-delay", deadlineMs: deadlineMs + 5000 });
      sendDelay({ deadlineMs: null, outcome });
      assert.deepEqual(publish(), { kind: "send-delay", deadlineMs: null });
      assert.equal(publish(), undefined);
    });
  }
  for (const event of ["agent_start", "ui_prompt_start"]) {
    it(`keeps auto-send through compaction until ${event} is acknowledged`, () => {
      const { publication, publish, sendDelay, emit } = harness();
      publication.bind();
      publish();
      sendDelay({ deadlineMs: Date.now() + 10_000 });
      publish();
      sendDelay({ deadlineMs: null, outcome: "send" });
      assert.equal(publish(), undefined);
      emit("session_before_compact", { reason: "manual" });
      assert.deepEqual(publish(), { ...idle, state: "compacting" });
      assert.equal(publish(), undefined);
      emit("session_compact", { reason: "manual" });
      emit(event);
      const phase = publication.next()!;
      assert.equal(phase.notification.kind, "state");
      assert.equal(publication.needsDelayClear, true);
      phase.commit();
      assert.deepEqual(publish(), { kind: "send-delay", deadlineMs: null });
      sendDelay({ deadlineMs: Date.now() + 10_000 });
      publish();
      sendDelay({ deadlineMs: null, outcome: "send" });
      assert.deepEqual(publish(), { kind: "send-delay", deadlineMs: null });
    });
  }
});
