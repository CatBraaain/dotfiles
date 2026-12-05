import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { AddressInfo } from "node:net";
import { describe, it } from "bun:test";
import {
  describeMultipart,
  expectedMultipartPromptHash,
  startMockSttServer,
} from "./mock-stt";

const boundary = "ow-boundary";
const prompt = " 技術の話題。pi、tmux。 ";
const body = new Blob([
  [
    `--${boundary}`,
    'Content-Disposition: form-data; name="model"',
    "",
    "whisper-large-v3-turbo",
    `--${boundary}`,
    'Content-Disposition: form-data; name="file"; filename="audio.webm"',
    "Content-Type: audio/webm",
    "",
    "audio-bytes",
    `--${boundary}`,
    'Content-Disposition: form-data; name="prompt"',
    "",
    prompt,
    `--${boundary}--`,
    "",
  ].join("\r\n"),
]);

describe("mock STT server", () => {
  it("logs the names and the exact UTF-8 prompt hash for multipart with a quoted boundary", async () => {
    const contentType = `multipart/form-data; boundary="${boundary}"; charset=utf-8`;
    assert.deepEqual(await describeMultipart(contentType, body), {
      fields: ["model", "file (file: audio.webm)", "prompt"],
      promptHash: createHash("sha256").update(prompt).digest("hex").slice(0, 8),
    });
  });

  it("expects multipart to encode all line endings as CRLF", async () => {
    const declared = " First\nSecond\rThird\r\nFourth ";
    const received = "First\r\nSecond\r\nThird\r\nFourth";
    const form = new Blob([
      `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\n${received}\r\n--${boundary}--\r\n`,
    ]);
    const actual = await describeMultipart(
      `multipart/form-data; boundary=${boundary}`,
      form,
    );
    assert.equal(actual.promptHash, expectedMultipartPromptHash(declared));
    assert.equal(expectedMultipartPromptHash(" "), null);
  });

  it("does not describe fields in a non-multipart body", async () => {
    const empty = { fields: [], promptHash: null };
    assert.deepEqual(await describeMultipart("application/json", body), empty);
    assert.deepEqual(await describeMultipart(undefined, body), empty);
    assert.deepEqual(
      await describeMultipart(`text/plain; boundary=${boundary}`, body),
      empty,
    );
  });

  it("answers a transcription request with a mock transcript", async () => {
    const server = await startMockSttServer(0);
    try {
      const { port } = server.address() as AddressInfo;
      const form = new FormData();
      form.append("model", "whisper-large-v3-turbo");
      form.append("file", new Blob(["audio-bytes"]), "audio.webm");
      const response = await fetch(
        `http://127.0.0.1:${port}/v1/audio/transcriptions`,
        {
          method: "POST",
          body: form,
        },
      );
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { text: "mock transcript" });
    } finally {
      server.close();
    }
  });
});
