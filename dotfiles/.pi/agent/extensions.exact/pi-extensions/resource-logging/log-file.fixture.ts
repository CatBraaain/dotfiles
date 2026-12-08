import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { RESOURCE_LOG_LOCK_FILE, ResourceLogFile } from "./log-file.ts";

const USAGE =
  "usage: log-file.fixture <hold|write> <logsDir> [write: <maxBytes> <label> <lineCount>]";

const [mode, logsDir, ...writeArgs] = process.argv.slice(2);
if (logsDir === undefined) throw new Error(USAGE);
await mkdir(logsDir, { recursive: true });

if (mode === "hold") {
  const { DatabaseSync } = await import("node:sqlite");
  const database = new DatabaseSync(join(logsDir, RESOURCE_LOG_LOCK_FILE), { timeout: 0 });
  database.exec("PRAGMA journal_mode = MEMORY");
  database.exec("BEGIN IMMEDIATE");
  process.stdout.write("holding\n");
  process.stdin.resume();
  await once(process.stdin, "end");
  database.exec("ROLLBACK");
  database.close();
} else if (mode === "write") {
  const [maxBytesText, label, lineCountText] = writeArgs;
  if (maxBytesText === undefined || label === undefined || lineCountText === undefined) {
    throw new Error(USAGE);
  }
  const logFile = new ResourceLogFile(logsDir, Number(maxBytesText));
  const input = createInterface({ input: process.stdin });
  process.stdout.write("ready\n");
  const [command] = await once(input, "line");
  input.close();
  if (command !== "start") throw new Error(`expected the start signal, got ${command}`);
  const lineCount = Number(lineCountText);
  for (let index = 0; index < lineCount; index++) {
    const line = `${label}${index}`.padEnd(10, ".");
    await logFile.append([line]);
    process.stdout.write(`wrote ${line}\n`);
  }
  process.stdout.write("done\n");
} else {
  throw new Error(USAGE);
}
