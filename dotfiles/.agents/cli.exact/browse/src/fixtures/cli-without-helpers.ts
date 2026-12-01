// Preload for real-CLI tests that run `server stop` / `server restart` against
// a real Camoufox server process: the Linux helper scan (x11vnc, Xvfb :99,
// openserp) must never match the host's own processes, so it sees none.
import { mock } from "bun:test";
import * as linuxProcess from "../linux-process";

mock.module("../linux-process", () => ({ ...linuxProcess, linuxSameUserPids: () => [] }));
