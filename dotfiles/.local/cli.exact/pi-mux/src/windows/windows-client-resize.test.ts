import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { type ConsoleSize, syncClientResize } from "./windows-client-resize";

type ResizeSync = Parameters<typeof syncClientResize>[0];

const attached: ConsoleSize = { columns: 80, rows: 30 };
const resized: ConsoleSize = { columns: 120, rows: 45 };
const intermediate: ConsoleSize = { columns: 100, rows: 40 };
const settleMs = 100;
const pollMs = 50;

describe("syncClientResize", () => {
  it("sends the attached size once after the settle period", async () => {
    const { sync, sent } = createResizeSync([attached, attached, attached, attached]);

    await syncClientResize(sync);

    assert.deepEqual(sent, [attached]);
  });

  it("sends the new size instead of the attached one when the console resizes within the settle period", async () => {
    const { sync, sent } = createResizeSync([attached, attached, resized, resized, resized]);

    await syncClientResize(sync);

    assert.deepEqual(sent, [resized]);
  });

  it("sends only the last size when the console size changes repeatedly within the settle period", async () => {
    const { sync, sent } = createResizeSync([
      attached,
      intermediate,
      resized,
      resized,
      resized,
      resized,
    ]);

    await syncClientResize(sync);

    assert.deepEqual(sent, [resized]);
  });

  it("sends nothing when the client exits before the settle period passes", async () => {
    const { sync, sent } = createResizeSync([attached, resized], { exitedAfterReads: 1 });

    await syncClientResize(sync);

    assert.deepEqual(sent, []);
  });

  it("does nothing when the console size cannot be read at attach", async () => {
    const { sync, sent, readCount } = createResizeSync([undefined, attached]);

    await syncClientResize(sync);

    assert.deepEqual(sent, []);
    assert.equal(readCount(), 1);
  });

  it("stops watching when sending the size fails", async () => {
    const { sync, sent, readCount } = createResizeSync(
      [attached, attached, attached, attached, attached],
      { sendFails: true, exitedAfterReads: 100 },
    );

    await syncClientResize(sync);

    assert.deepEqual(sent, [attached]);
    assert.equal(readCount(), 4);
  });

  it("keeps the pending size across a failed console size read", async () => {
    const { sync, sent } = createResizeSync([attached, resized, undefined, resized, resized]);

    await syncClientResize(sync);

    assert.deepEqual(sent, [resized]);
  });

  it("resends when the console returns to a previously sent size", async () => {
    const { sync, sent } = createResizeSync([
      attached,
      attached,
      attached,
      attached,
      resized,
      resized,
      resized,
      resized,
      attached,
      attached,
      attached,
    ]);

    await syncClientResize(sync);

    assert.deepEqual(sent, [attached, resized, attached]);
  });
});

function createResizeSync(
  sizes: Array<ConsoleSize | undefined>,
  {
    exitedAfterReads = sizes.length,
    sendFails = false,
  }: { exitedAfterReads?: number; sendFails?: boolean } = {},
) {
  let clockMs = 0;
  let reads = 0;
  const sent: ConsoleSize[] = [];
  const sync: ResizeSync = {
    readSize: () => sizes[Math.min(reads++, sizes.length - 1)],
    hasClientExited: () => reads > exitedAfterReads,
    sendSize: async (size) => {
      sent.push(size);
      return !sendFails;
    },
    now: () => clockMs,
    sleep: async (ms) => {
      clockMs += ms;
    },
    settleMs,
    pollMs,
  };
  return { sync, sent, readCount: () => reads };
}
