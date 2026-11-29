import { dlopen, ptr } from "bun:ffi";
import { writeSync } from "node:fs";
import type { TmuxConfig } from "../configuration";
import { tmux } from "../mux";
import { POLL_INTERVAL_MS } from "../session-model";

const STD_INPUT_HANDLE = -10;
const STD_OUTPUT_HANDLE = -11;
const ENABLE_PROCESSED_OUTPUT = 0x0001;
const ENABLE_VIRTUAL_TERMINAL_PROCESSING = 0x0004;
const CLIENT_DETACH_TIMEOUT_MS = 1_500;
const RESET_CLIENT_SCREEN =
  "\x1b[0m\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1049l\x1b[?25h";

export function attachWindowsEarlyClient(
  config: TmuxConfig,
  name: string,
  spawnClient: () => Bun.Subprocess,
) {
  const consoleModes = captureConsoleModes();
  if (!consoleModes) return;
  const client = spawnClient();
  const { restore, resetScreen } = consoleModes;
  async function wait() {
    try {
      const exitCode = await client.exited;
      if (exitCode !== 0) resetScreen();
      return exitCode;
    } finally {
      restore();
    }
  }
  return {
    wait,
    async disconnect() {
      try {
        await requestDetach(config, name, client);
      } finally {
        try {
          if (client.exitCode === null) client.kill();
        } finally {
          await wait();
        }
      }
    },
  };
}

async function requestDetach(config: TmuxConfig, name: string, client: Bun.Subprocess) {
  const deadline = performance.now() + CLIENT_DETACH_TIMEOUT_MS;
  let detachSent = false;
  while (client.exitCode === null && performance.now() < deadline) {
    if (!detachSent) {
      const timeout = Math.max(1, Math.ceil(deadline - performance.now()));
      const control = { ...config, timeout };
      const result = await tmux(
        control,
        ["list-clients", "-t", `=${name}`, "-F", "#{client_pid}\t#{client_tty}\t#{client_session}"],
        true,
      );
      const tty = `/dev/pts/${client.pid}`;
      const rowsForTty = result.stdout.split("\n").filter((row) => row.split("\t")[1] === tty);
      if (
        client.exitCode === null &&
        result.exitCode === 0 &&
        !result.stderr &&
        rowsForTty.length === 1 &&
        rowsForTty[0] === `${client.pid}\t${tty}\t${name}` &&
        performance.now() < deadline
      ) {
        // Omitting /dev/ prevents psmux from falling back to a connection ID: https://github.com/marlocarlo/psmux/blob/20aa1d7/src/server/mod.rs#L6756-L6766
        const detach = await tmux(
          { ...control, timeout: Math.max(1, Math.ceil(deadline - performance.now())) },
          ["detach-client", "-s", name, "-t", `pts/${client.pid}`],
          true,
        );
        detachSent = detach.exitCode === 0;
      }
    }
    await Promise.race([client.exited, Bun.sleep(POLL_INTERVAL_MS)]);
  }
}

function captureConsoleModes() {
  const api = dlopen("kernel32.dll", {
    GetStdHandle: { args: ["i32"], returns: "ptr" },
    GetConsoleMode: { args: ["ptr", "ptr"], returns: "i32" },
    SetConsoleMode: { args: ["ptr", "u32"], returns: "i32" },
  }).symbols;
  const inputHandle = api.GetStdHandle(STD_INPUT_HANDLE);
  const outputHandle = api.GetStdHandle(STD_OUTPUT_HANDLE);
  const inputMode = new Uint32Array(1);
  const outputMode = new Uint32Array(1);
  if (
    !api.GetConsoleMode(inputHandle, ptr(inputMode)) ||
    !api.GetConsoleMode(outputHandle, ptr(outputMode))
  )
    return;
  return {
    restore(this: void) {
      const inputRestored = api.SetConsoleMode(inputHandle, inputMode[0]!);
      const outputRestored = api.SetConsoleMode(outputHandle, outputMode[0]!);
      if (!inputRestored || !outputRestored)
        throw new Error("Cannot restore Windows console modes");
    },
    resetScreen(this: void) {
      if (
        !api.SetConsoleMode(
          outputHandle,
          outputMode[0]! | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING,
        )
      )
        throw new Error("Cannot reset the Windows terminal screen");
      writeSync(1, RESET_CLIENT_SCREEN);
    },
  };
}
