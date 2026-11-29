import { endianness } from "node:os";

export const VNC_PID = "41003";
const PROC = `/proc/${VNC_PID}`;
const LOCAL4 = endianness() === "LE" ? "0100007F" : "7F000001";
const LOCAL6 =
  endianness() === "LE" ? "00000000000000000000000001000000" : "00000000000000000000000000000001";

export function vncProcFixture(scenario: string) {
  const addr4 = scenario === "handoff-nonlocal" ? "00000000" : LOCAL4;
  const addr6 = scenario === "handoff-nonlocal-ipv6" ? "00000000000000000000000000000000" : LOCAL6;
  const port = scenario === "handoff-other-port" ? "170D" : "170C";
  const unrelatedListener =
    scenario === "handoff-other-port"
      ? ` 1: ${LOCAL4}:170C 00000000:0000 0A 0:0 0:0 0 1000 0 103\n`
      : "";
  return {
    fdDir: `${PROC}/fd`,
    fds: new Map([
      [`${PROC}/fd/3`, "socket:[101]"],
      [`${PROC}/fd/4`, "socket:[102]"],
    ]),
    files: new Map([
      [`${PROC}/comm`, "x11vnc\n"],
      [
        `${PROC}/net/tcp`,
        `header\n 0: ${addr4}:${port} 00000000:0000 0A 0:0 0:0 0 1000 0 101\n${unrelatedListener}`,
      ],
      [
        `${PROC}/net/tcp6`,
        `header\n 0: ${addr6}:${port} 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 102\n`,
      ],
    ]),
  };
}
