import { afterEach, beforeEach, describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionReference, referenceArchivedResult } from "./subagent-reference.ts";

const sessionId = "child";
const invocationId = "call";
const fileName = "child.jsonl";
const identity = {
  source: "subagent",
  sessionId,
  invocationId,
  sessionFile: `C:\\old\\subagents\\${fileName}`,
};
const iso = (ms: number) => new Date(ms).toISOString();
const start = {
  index: 1,
  timestamp: iso(11),
  data: { ...identity, phase: "start", startedAtMs: 10 },
};
const end = { index: 2, timestamp: iso(21), data: { ...identity, phase: "end", endedAtMs: 20 } };
const markers = [start, end];
const args = { command: "pwd" };
const call = { type: "toolCall", id: "tool", name: "bash", arguments: args };
const output = { content: [{ type: "text", text: "output" }], details: { count: 1 } };
const action = {
  toolCallId: call.id,
  name: call.name,
  args,
  startedAt: 13,
  endedAt: 17,
  result: output,
  isError: false,
};
const messages = [
  { role: "assistant", content: [call] },
  { role: "toolResult", toolCallId: call.id, toolName: call.name, isError: false, ...output },
  { role: "assistant", content: [{ type: "text", text: "done" }] },
];
const result = { pending: false, sessionId, messages, actions: [action] };
const header = { type: "session", id: sessionId, timestamp: iso(0) };

function entry(message: unknown, time: number) {
  return { type: "message", id: String(time), parentId: null, timestamp: iso(time), message };
}

let root: string;
let parent: string;
let child: string;

function writeChild(records: unknown[]) {
  writeFileSync(child, records.map((record) => JSON.stringify(record)).join("\r\n"));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "subagent-reference-"));
  parent = join(root, "archive", "parent.jsonl");
  child = join(root, "subagents", fileName);
  mkdirSync(join(root, "subagents"));
  writeChild([
    header,
    entry({ role: "user" }, 9),
    ...messages.map((message, index) => entry(message, 12 + index)),
    entry({ role: "user" }, 22),
  ]);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("referenceArchivedResult", () => {
  it("matches the live reference without mutating the result and skips earlier and later history", () => {
    const reference = referenceArchivedResult(parent, result, markers, invocationId, 3);
    assert.deepEqual(reference, {
      version: 1,
      sessionId,
      invocationId,
      fileName,
      startedAtMs: 10,
      endedAtMs: 20,
      toolCallTimings: [{ toolCallId: call.id, startedAtMs: 13, endedAtMs: 17 }],
    });
    assert.deepEqual(
      createSessionReference(
        { result, sessionFile: child, startedAtMs: 10, endedAtMs: 20 },
        invocationId,
        [],
      ),
      reference,
    );
    assert.equal(result.messages, messages);
    assert.equal(result.actions[0], action);
  });

  it("keeps live behavior when an action contains extra output metadata", () => {
    const live = {
      ...result,
      actions: [{ ...action, result: { ...output, structuredContent: { value: 1 } } }],
    };
    assert.ok(
      createSessionReference(
        { result: live, sessionFile: child, startedAtMs: 10, endedAtMs: 20 },
        invocationId,
        [],
      ),
    );
  });

  it("accepts runs without tools and includes messages on both boundaries", () => {
    const textOnly = [
      { role: "user", content: "go" },
      { role: "assistant", content: [{ type: "text", text: "ok" }] },
    ];
    writeChild([header, entry(textOnly[0], 10), entry(textOnly[1], 20)]);
    const reference = referenceArchivedResult(
      join(root, "parent.jsonl"),
      { ...result, messages: textOnly, actions: [] },
      markers,
      invocationId,
      3,
    );
    assert.deepEqual(reference.toolCallTimings, []);
  });

  it("uses both legacy timestamps and permits disjoint runs for a nested parent", () => {
    const legacy = [
      { ...start, data: { ...identity, phase: "start" } },
      { ...end, data: { ...identity, phase: "end" } },
      { index: 4, data: { ...start.data, invocationId: "next", startedAtMs: 22 } },
      { index: 5, data: { ...end.data, invocationId: "next", endedAtMs: 30 } },
    ];
    const reference = referenceArchivedResult(
      join(root, "subagents", "parent.jsonl"),
      result,
      legacy,
      invocationId,
      3,
    );
    assert.equal(reference.startedAtMs, 11);
    assert.equal(reference.endedAtMs, 21);
  });

  it.each([
    { name: "missing end", entries: [start] },
    { name: "duplicate end", entries: [...markers, end] },
    { name: "late end", entries: [start, { ...end, index: 3 }] },
    { name: "mixed timestamps", entries: [start, { ...end, data: { ...identity, phase: "end" } }] },
    {
      name: "mismatched session",
      entries: [start, { ...end, data: { ...end.data, sessionId: "different" } }],
    },
    {
      name: "mismatched path",
      entries: [start, { ...end, data: { ...end.data, sessionFile: fileName } }],
    },
    {
      name: "overlap at the boundary",
      entries: [
        ...markers,
        { index: 4, data: { ...start.data, invocationId: "next", startedAtMs: 20 } },
        { index: 5, data: { ...end.data, invocationId: "next", endedAtMs: 30 } },
      ],
    },
  ])("rejects $name", ({ entries }) => {
    assert.throws(
      () => referenceArchivedResult(parent, result, entries, invocationId, 3),
      /marker|identity|overlapping/,
    );
  });

  it.each([
    { name: "omitted messages", fields: { messages: messages.slice(1) } },
    { name: "omitted actions", fields: { actions: [] } },
    { name: "unexpected action metadata", fields: { actions: [{ ...action, extra: true }] } },
    {
      name: "structured content",
      fields: { actions: [{ ...action, result: { ...output, structuredContent: { value: 1 } } }] },
    },
    {
      name: "changed output",
      fields: { actions: [{ ...action, result: { ...output, details: {} } }] },
    },
    { name: "changed arguments", fields: { actions: [{ ...action, args: {} }] } },
    {
      name: "explicit false in a successful result",
      fields: { actions: [{ ...action, result: { ...output, isError: false } }] },
    },
    {
      name: "conflicting errors",
      fields: { actions: [{ ...action, result: { ...output, isError: true } }] },
    },
    { name: "out-of-range time", fields: { actions: [{ ...action, startedAt: 9 }] } },
    { name: "noninteger time", fields: { actions: [{ ...action, endedAt: 17.5 }] } },
  ])("does not discard $name", ({ fields }) => {
    assert.throws(
      () => referenceArchivedResult(parent, { ...result, ...fields }, markers, invocationId, 3),
      /differ|recoverable|outside run/,
    );
  });

  it("requires an explicit result error flag only for archived failures", () => {
    const failedMessages = messages.map((message) =>
      message.role === "toolResult" ? { ...message, isError: true } : message,
    );
    writeChild([header, ...failedMessages.map((message, index) => entry(message, 12 + index))]);
    const failedAction = { ...action, isError: true };
    const failed = { ...result, messages: failedMessages, actions: [failedAction] };
    assert.throws(
      () => referenceArchivedResult(parent, failed, markers, invocationId, 3),
      /not recoverable/,
    );
    assert.ok(
      createSessionReference(
        { result: failed, sessionFile: child, startedAtMs: 10, endedAtMs: 20 },
        invocationId,
        [],
      ),
    );
    const complete = {
      ...failed,
      actions: [{ ...failedAction, result: { ...output, isError: true } }],
    };
    assert.ok(referenceArchivedResult(parent, complete, markers, invocationId, 3));
  });

  it("rejects duplicate tool IDs even when all messages are present", () => {
    const duplicate = [...messages, ...messages];
    writeChild([header, ...duplicate.map((message, index) => entry(message, 12 + index))]);
    assert.throws(
      () =>
        referenceArchivedResult(
          parent,
          { ...result, messages: duplicate, actions: [action, action] },
          markers,
          invocationId,
          3,
        ),
      /invalid tool call/,
    );
  });

  it("rejects an invalid header, malformed records outside the run and malformed JSON", () => {
    writeChild([{ ...header, id: "different" }]);
    assert.throws(
      () => referenceArchivedResult(parent, result, markers, invocationId, 3),
      /header/,
    );
    writeChild([header, { type: "message", timestamp: iso(50) }]);
    assert.throws(
      () => referenceArchivedResult(parent, result, markers, invocationId, 3),
      /session entry/,
    );
    writeFileSync(child, "{not-json");
    assert.throws(() => referenceArchivedResult(parent, result, markers, invocationId, 3), {
      message: "invalid child JSONL",
    });
  });

  it.each(["file", "directory"] as const)(
    "rejects a symlinked child %s without exposing paths",
    (kind) => {
      const path = kind === "file" ? child : join(root, "subagents");
      const target = join(root, "outside");
      renameSync(path, target);
      symlinkSync(target, path, kind === "file" ? "file" : "junction");
      assert.throws(() => referenceArchivedResult(parent, result, markers, invocationId, 3), {
        message: "missing or unsafe child file",
      });
    },
  );
});
