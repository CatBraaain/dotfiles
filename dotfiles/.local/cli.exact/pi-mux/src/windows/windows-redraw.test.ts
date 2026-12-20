import { describe, it } from "bun:test";
import assert from "node:assert/strict";
import { WindowsRedraw } from "./windows-redraw";

const begin = "\x1b[?2026h";
const end = "\x1b[?2026l";
const clear = "\x1b[2J";
const home = "\x1b[H";

describe("ConPTY synchronized clear", () => {
  it("commits the clear after the next draw across every packet boundary", () => {
    for (const cursor of ["", "\x1b[?25l"]) {
      const draw = cursor + home + "日本語\x1b[?25h";
      const input = Buffer.from(begin + clear + end + draw);
      for (let split = 1; split < input.length; split++) {
        const writes: Buffer[] = [];
        const redraw = new WindowsRedraw((data) => writes.push(data));
        redraw.push(input.subarray(0, split));
        redraw.push(input.subarray(split));
        assert.deepEqual(writes, [Buffer.from(begin + clear + draw)], `split at ${split}`);
        redraw.flush();
        assert.deepEqual(writes, [Buffer.from(begin + clear + draw), Buffer.from(end)]);
      }
    }
  });
  it("commits a complete redraw even if no more data arrives", async () => {
    const writes: Buffer[] = [];
    const redraw = new WindowsRedraw((data) => writes.push(data));
    const draw = home + "content\x1b[?25h";
    redraw.push(Buffer.from(begin + clear + end));
    redraw.push(Buffer.from(draw));
    await Bun.sleep(100);
    assert.deepEqual(writes, [Buffer.from(begin + clear + draw), Buffer.from(end)]);
  });
  it("keeps unrelated output and flushes a pending clear before a display reset", () => {
    const writes: Buffer[] = [];
    const redraw = new WindowsRedraw((data) => writes.push(data));
    const input = Buffer.from(begin + clear + end + "text" + clear + end + begin + clear + end);
    redraw.push(input);
    redraw.flush();
    assert.deepEqual(Buffer.concat(writes), input);
  });
  it("forwards oversized and nested redraws unchanged without waiting", () => {
    for (const body of ["x".repeat(100_000), begin + "next" + end]) {
      const writes: Buffer[] = [];
      const redraw = new WindowsRedraw((data) => writes.push(data));
      const input = Buffer.from(begin + clear + end + home + body);
      redraw.push(input);
      assert.deepEqual(Buffer.concat(writes), input);
    }
  });
  it("forwards a standalone clear if no redraw follows", async () => {
    const writes: Buffer[] = [];
    const redraw = new WindowsRedraw((data) => writes.push(data));
    const input = Buffer.from(begin + clear + end);
    redraw.push(input);
    assert.ok(!Buffer.concat(writes).includes(clear));
    await Bun.sleep(100);
    assert.deepEqual(Buffer.concat(writes), input);
  });
});
