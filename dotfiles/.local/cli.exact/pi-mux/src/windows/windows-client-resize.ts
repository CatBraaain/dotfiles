import { dlopen, ptr } from "bun:ffi";
import type { TmuxConfig } from "../configuration";
import { tmux } from "../mux";
import { POLL_INTERVAL_MS } from "../session-model";

const STD_OUTPUT_HANDLE = -11;
const CONSOLE_SCREEN_BUFFER_INFO_WORDS = 11;
const SR_WINDOW_LEFT = 5;
const SR_WINDOW_TOP = 6;
const SR_WINDOW_RIGHT = 7;
const SR_WINDOW_BOTTOM = 8;
const RESIZE_SETTLE_MS = 100;
const RESIZE_COMMAND_TIMEOUT_MS = 2_000;

export type ConsoleSize = { columns: number; rows: number };

type ResizeSync = {
  readSize: () => ConsoleSize | undefined;
  hasClientExited: () => boolean;
  sendSize: (size: ConsoleSize) => Promise<boolean>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  settleMs?: number;
  pollMs?: number;
};

export async function syncClientResize(sync: ResizeSync): Promise<void> {
  const {
    readSize,
    hasClientExited,
    sendSize,
    now = Date.now,
    sleep = Bun.sleep,
    settleMs = RESIZE_SETTLE_MS,
    pollMs = POLL_INTERVAL_MS,
  } = sync;
  const attachedSize = readSize();
  if (!attachedSize) return;
  let lastSeenSize = attachedSize;
  let lastChangedAtMs = now();
  let lastSentSize: ConsoleSize | undefined;
  while (!hasClientExited()) {
    const size = readSize();
    if (size && !isSameSize(size, lastSeenSize)) {
      lastSeenSize = size;
      lastChangedAtMs = now();
    }
    const isSettled = now() - lastChangedAtMs >= settleMs;
    const isUnsent = lastSentSize === undefined || !isSameSize(lastSeenSize, lastSentSize);
    if (isSettled && isUnsent) {
      lastSentSize = lastSeenSize;
      const isSent = await sendSize(lastSeenSize);
      if (!isSent) return;
    }
    await sleep(pollMs);
  }
}

export async function watchWindowsClientResize(
  config: TmuxConfig,
  name: string,
  client: Pick<Bun.Subprocess, "exitCode">,
): Promise<void> {
  const readSize = readWindowsConsoleSize();
  if (!readSize) return;
  await syncClientResize({
    readSize,
    hasClientExited: () => client.exitCode !== null,
    sendSize: (size) => forceWindowSize(config, name, size),
  });
}

function isSameSize(a: ConsoleSize, b: ConsoleSize): boolean {
  return a.columns === b.columns && a.rows === b.rows;
}

async function forceWindowSize(
  config: TmuxConfig,
  name: string,
  size: ConsoleSize,
): Promise<boolean> {
  const control = { ...config, timeout: RESIZE_COMMAND_TIMEOUT_MS };
  const target = `=${name}`;
  const isResized = await runControl(control, [
    "resize-window",
    "-t",
    target,
    "-x",
    String(size.columns),
    "-y",
    String(size.rows),
  ]);
  if (!isResized) return false;
  // resize-window pins the window to manual sizing, so restore latest to keep following client terminal resizes: https://github.com/psmux/psmux/blob/v3.4.0/docs/tmux_args_reference.md#L270-L275
  return runControl(control, ["set", "-t", target, "window-size", "latest"]);
}

async function runControl(config: TmuxConfig, args: string[]): Promise<boolean> {
  try {
    return (await tmux(config, args, true)).exitCode === 0;
  } catch {
    return false;
  }
}

function readWindowsConsoleSize(): (() => ConsoleSize | undefined) | undefined {
  const kernel32 = dlopen("kernel32.dll", {
    GetStdHandle: { args: ["i32"], returns: "ptr" },
    GetConsoleScreenBufferInfo: { args: ["ptr", "ptr"], returns: "i32" },
  }).symbols;
  const outputHandle = kernel32.GetStdHandle(STD_OUTPUT_HANDLE);
  const bufferInfo = new Int16Array(CONSOLE_SCREEN_BUFFER_INFO_WORDS);
  return function readConsoleSize() {
    if (!kernel32.GetConsoleScreenBufferInfo(outputHandle, ptr(bufferInfo))) return;
    const left = bufferInfo[SR_WINDOW_LEFT]!;
    const top = bufferInfo[SR_WINDOW_TOP]!;
    const right = bufferInfo[SR_WINDOW_RIGHT]!;
    const bottom = bufferInfo[SR_WINDOW_BOTTOM]!;
    return { columns: right - left + 1, rows: bottom - top + 1 };
  };
}
