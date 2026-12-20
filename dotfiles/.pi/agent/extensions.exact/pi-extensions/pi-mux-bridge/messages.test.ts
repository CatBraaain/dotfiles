import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { decodeAgentMessage, Inbox } from "./messages.ts";

const message = {
  v: 1,
  id: randomUUID(),
  from: "sender-session-id",
  at: "2026-11-21T00:00:00.000Z",
  text: "duplicate work detected",
};

describe("agent messages", () => {
  it("accepts an external sender and counts Unicode code points", () => {
    assert.deepEqual(decodeAgentMessage(message), message);
    assert.equal(decodeAgentMessage({ ...message, from: "external" })?.from, "external");
    assert.ok(decodeAgentMessage({ ...message, text: "🪐".repeat(2800) }));
    assert.equal(decodeAgentMessage({ ...message, text: "🪐".repeat(2801) }), undefined);
  });

  for (const invalid of [
    null,
    "text",
    [],
    { v: 2 },
    { id: "broken" },
    { id: undefined },
    { from: "  " },
    { from: 42 },
    { at: undefined },
    { at: "" },
    { at: "invalid" },
    { text: "  " },
    { text: "a\0b" },
    { text: {} },
  ]) {
    it(`rejects invalid envelopes: ${JSON.stringify(invalid)}`, () => {
      const envelope =
        invalid && typeof invalid === "object" && !Array.isArray(invalid)
          ? { ...message, ...invalid }
          : invalid;
      assert.equal(decodeAgentMessage(envelope), undefined);
    });
  }
});

function fixture() {
  const injected: Parameters<ExtensionAPI["sendMessage"]>[0][] = [];
  const pi: Pick<ExtensionAPI, "sendMessage"> = {
    sendMessage(input, options) {
      injected.push(input);
      assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
    },
  };
  const idle = { isIdle: () => true, signal: undefined };
  const streaming = { isIdle: () => false, signal: new AbortController().signal };
  return { inbox: new Inbox(), pi, injected, idle, streaming };
}

describe("delivery and settlement", () => {
  it("attributes a message once, even when receipt must be retried after settlement", () => {
    const { inbox, pi, injected, idle } = fixture();
    const receipt = { op: "consume", messageId: message.id };
    assert.deepEqual(inbox.deliver(pi, idle, message), receipt);
    assert.deepEqual(injected, [
      {
        customType: "agent-message",
        display: true,
        content: `Message from pi session ${message.from} at ${message.at}:\n${message.text}`,
        details: { from: message.from, at: message.at, messageId: message.id },
      },
    ]);
    inbox.include(injected[0]!);
    inbox.settle();
    assert.equal(inbox.settledMessageId, undefined);
    assert.deepEqual(inbox.deliver(pi, idle, message), receipt);
    inbox.confirm(message.id);
    assert.equal(injected.length, 1);
    assert.equal(inbox.settledMessageId, message.id);
  });

  it("leaves a queued follow-up for its own run when an earlier run settles", () => {
    const { inbox, pi, injected, idle, streaming } = fixture();
    const later = { ...message, id: randomUUID(), text: "later" };
    inbox.deliver(pi, streaming, message);
    inbox.confirm(message.id);
    inbox.deliver(pi, idle, later);
    inbox.confirm(later.id);
    inbox.settle();
    assert.equal(inbox.settledMessageId, undefined);
    inbox.include(injected[1]!);
    inbox.settle();
    assert.equal(inbox.settledMessageId, later.id);
  });

  it("keeps undelivered messages after an abort and settles canceled steering without message_end", () => {
    const { inbox, pi, injected, streaming } = fixture();
    for (const signal of [undefined, AbortSignal.abort()]) {
      assert.equal(inbox.deliver(pi, { ...streaming, signal }, message), undefined);
    }
    assert.deepEqual(injected, []);
    inbox.deliver(pi, streaming, message);
    inbox.confirm(message.id);
    assert.equal(inbox.settledMessageId, undefined);
    inbox.settle();
    assert.equal(inbox.settledMessageId, message.id);
  });

  it("does not consume or remember a failed injection", () => {
    const { inbox, pi, injected, idle } = fixture();
    assert.throws(
      () =>
        inbox.deliver(
          {
            sendMessage() {
              throw new Error("not ready");
            },
          },
          idle,
          message,
        ),
      /not ready/,
    );
    assert.deepEqual(inbox.deliver(pi, idle, message), { op: "consume", messageId: message.id });
    assert.equal(injected.length, 1);
  });
});
