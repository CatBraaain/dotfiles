import type { Terminal } from "@earendil-works/pi-tui";

export class MemoryTerminal implements Terminal {
  columns = 100;
  rows = 30;
  kittyProtocolActive = true;
  input?: (data: string) => void;
  resize?: () => void;
  writes: string[] = [];
  start(input: (data: string) => void, resize: () => void) {
    this.input = input;
    this.resize = resize;
  }
  stop() {
    this.input = undefined;
  }
  async drainInput() {}
  write(text: string) {
    this.writes.push(text);
  }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
}

export function terminalClick(terminal: MemoryTerminal, row: number): void {
  terminal.input!(`\x1b[<0;1;${row + 1}M`);
  terminal.input!(`\x1b[<0;1;${row + 1}m`);
}
