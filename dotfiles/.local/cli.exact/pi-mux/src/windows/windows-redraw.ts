const BEGIN_SYNC = "\x1b[?2026h";
const END_SYNC = "\x1b[?2026l";
const SYNC_CLEAR = BEGIN_SYNC + "\x1b[2J";
const CLEAR_FRAME = SYNC_CLEAR + END_SYNC;
const DRAW_STARTS = ["\x1b[H", "\x1b[?25l\x1b[H"];
const SHOW_CURSOR = "\x1b[?25h";
const MAX_DRAW_BYTES = 64 * 1024;
const DRAW_WAIT_MS = 50;
const CONPTY_COMMIT_MS = 20;

function isRedraw(draw: string): boolean {
  return (
    draw.length <= MAX_DRAW_BYTES &&
    !draw.includes(BEGIN_SYNC) &&
    !draw.includes(END_SYNC) &&
    DRAW_STARTS.some((start) => start.startsWith(draw) || draw.startsWith(start))
  );
}

export class WindowsRedraw {
  private pending = "";
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly write: (data: Buffer) => void) {}

  push(chunk: Buffer): void {
    if (this.pending === END_SYNC) this.flush();
    if (!this.pending && !chunk.includes("\x1b")) return this.write(chunk);
    const data = this.pending + chunk.toString("latin1");
    const clear = data.lastIndexOf(CLEAR_FRAME);
    if (clear >= 0) {
      const draw = data.slice(clear + CLEAR_FRAME.length);
      if (isRedraw(draw)) {
        if (!draw.includes(SHOW_CURSOR)) return this.hold(data, clear);
        if (draw.endsWith(SHOW_CURSOR)) {
          clearTimeout(this.timer);
          this.pending = END_SYNC;
          this.timer = setTimeout(() => this.flush(), CONPTY_COMMIT_MS);
          this.write(Buffer.from(data.slice(0, clear) + SYNC_CLEAR + draw, "latin1"));
          return;
        }
      }
    }
    for (let length = Math.min(CLEAR_FRAME.length - 1, data.length); length > 0; length--) {
      if (CLEAR_FRAME.startsWith(data.slice(-length))) return this.hold(data, data.length - length);
    }
    if (!this.pending) return this.write(chunk);
    this.pending = data;
    this.flush();
  }

  private hold(data: string, offset: number): void {
    this.pending = data.slice(offset);
    this.timer ??= setTimeout(() => this.flush(), DRAW_WAIT_MS);
    if (offset) this.write(Buffer.from(data.slice(0, offset), "latin1"));
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const data = this.pending;
    this.pending = "";
    if (data) this.write(Buffer.from(data, "latin1"));
  }
}
