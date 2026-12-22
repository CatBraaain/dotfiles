import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planArchive } from "./archive-content";

const timestamp = new Date(100).toISOString();
const header = { type: "session", id: "parent", timestamp };
const image = { type: "image", data: "AQID", mimeType: "image/png" };
const text = { type: "text", text: "unchanged" };
const args = { path: "C:\\images\\old.png" };
const call = { type: "toolCall", id: "one", name: "read", arguments: args };
const assistant = { role: "assistant", content: [call] };
const read = {
  role: "toolResult",
  toolName: "read",
  toolCallId: "one",
  isError: false,
  content: [image],
};
const action = {
  name: "read",
  toolCallId: "one",
  args,
  startedAt: 99,
  endedAt: 100,
  isError: false,
  result: { content: [image] },
};
const inline = {
  sessionId: "child",
  pending: false,
  messages: [assistant, read],
  actions: [action],
};
const subagent = {
  role: "toolResult",
  toolName: "subagent",
  toolCallId: "child-call",
  content: [text],
  isError: false,
};
const omittedImage = { type: "text", text: "[Image omitted: archived session.]" };

function entry(message: unknown, index: number) {
  return { type: "message", id: `message-${index}`, parentId: null, timestamp, message };
}

function jsonl(...records: unknown[]) {
  return Buffer.from(records.map((record) => JSON.stringify(record)).join("\r\n"));
}

function plan(...messages: unknown[]) {
  return planArchive("parent.jsonl", jsonl(header, ...messages.map(entry)), new Set())!;
}

describe("archive content", () => {
  it("keeps other blocks, exact line endings, and unchanged lines even if the text costs more", () => {
    const prefix = Buffer.from(
      `  ${JSON.stringify(header)}  \r\n\r\n${JSON.stringify(entry(assistant, 0))}\r\n`,
    );
    const source = Buffer.concat([prefix, jsonl(entry({ ...read, content: [text, image] }, 1))]);
    const result = planArchive("parent.jsonl", source, new Set())!;
    assert.equal(result.images, 1);
    assert.ok(result.output!.length > source.length);
    assert.equal(
      result.output!.toString(),
      source.toString().replace(JSON.stringify(image), JSON.stringify(omittedImage)),
    );
    assert.equal(planArchive("parent.jsonl", result.output!, new Set())!.output, undefined);
  });

  it("keeps and explains untraceable images", () => {
    for (const messages of [
      [{ role: "user", content: [image] }],
      [read],
      [read, assistant],
      [assistant, assistant, read],
      [assistant, read, read],
      [assistant, { ...read, isError: true }],
      [
        assistant,
        {
          ...read,
          content: [{ type: "text", text: "Read image file /different.png [image/png]" }, image],
        },
      ],
      [assistant, { ...read, content: [{ ...image, metadata: "keep" }] }],
      [assistant, { ...read, toolName: "other" }],
      [{ ...assistant, content: [{ ...call, arguments: { path: "relative.png" } }] }, read],
    ]) {
      const result = plan(...messages);
      assert.equal(result.output, undefined);
      assert.equal(result.skipped.size, 1);
    }
  });

  it("matches nested reads in their own scope and keeps unrecoverable details", () => {
    const details = { results: [inline] };
    const nested = {
      ...inline,
      messages: [{ ...subagent, details }],
      actions: [{ name: "subagent", result: { details } }],
    };
    const result = plan({ ...subagent, details: { results: [nested] } });
    assert.equal(result.images, 4);
    assert.equal(result.references, 0);
    assert.equal(result.skipped.get("missing or ambiguous session markers"), 1);
    const output = JSON.parse(result.output!.toString().split("\r\n")[1]!).message;
    const expected = JSON.parse(
      JSON.stringify(nested).replaceAll(JSON.stringify(image), JSON.stringify(omittedImage)),
    );
    assert.deepEqual(output, { ...subagent, details: { results: [expected] } });
  });

  it("references a matching child before rewriting its inline images and never writes the child", () => {
    const root = mkdtempSync(join(tmpdir(), "archive-"));
    try {
      const parent = join(root, "archive", "parent.jsonl");
      const child = join(root, "subagents", "child.jsonl");
      mkdirSync(join(root, "subagents"));
      const childBytes = jsonl({ ...header, id: "child" }, ...inline.messages.map(entry));
      writeFileSync(child, childBytes);
      const marker = (phase: string, ms: number) => ({
        type: "custom",
        customType: "agents.subagent-session",
        id: phase,
        parentId: null,
        timestamp: new Date(ms).toISOString(),
        data: {
          phase,
          source: "subagent",
          invocationId: "child-call",
          sessionId: "child",
          sessionFile: child,
        },
      });
      const source = jsonl(
        header,
        marker("start", 98),
        marker("end", 102),
        entry({ ...subagent, details: { results: [inline] } }, 3),
      );
      const result = planArchive(parent, source, new Set())!;
      assert.equal(result.references, 1);
      assert.equal(result.images, 0);
      assert.equal(result.skipped.size, 0);
      const reference = {
        version: 1,
        invocationId: "child-call",
        sessionId: "child",
        fileName: "child.jsonl",
        startedAtMs: 98,
        endedAtMs: 102,
        toolCallTimings: [{ toolCallId: "one", startedAtMs: 99, endedAtMs: 100 }],
      };
      assert.deepEqual(JSON.parse(result.output!.toString().split("\r\n")[3]!).message, {
        ...subagent,
        details: { results: [{ sessionId: "child", pending: false, sessionReference: reference }] },
      });
      assert.deepEqual(readFileSync(child), childBytes);
      assert.equal(planArchive(parent, result.output!, new Set())!.output, undefined);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
