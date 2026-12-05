import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  backupDirFor,
  defaultAsarPath,
  installInPlace,
  requireManagedDefaultAsar,
  runPatchHook,
  type HookPlatform,
  type HookOutcome,
  type PathEnv,
} from "./hook";
import {
  DEFAULT_MOCK_PORT,
  expectedMultipartPromptHash,
  startMockSttServer,
} from "./mock-stt";
import {
  backupKeyOf,
  inspectArchive,
  promptHashOf,
  unpatchArchive,
  verifyArchive,
  type Inspection,
} from "./patch";
import { STT_PROMPT } from "./stt-prompt";

const TOOL_NAME = "open-whispr patch";
const COMMANDS = ["status", "apply", "revert", "mock"] as const;
const MAX_PORT = 65535;
const USAGE = `usage: bun run dotfiles/open-whispr/patch.data.src/main.ts <status|apply|revert> [--asar <path>]
       bun run dotfiles/open-whispr/patch.data.src/main.ts mock [--port <n>]`;

type Command = (typeof COMMANDS)[number];
type Arguments = { command: Command; asarPath: string; port: number };
type Context = { platform: HookPlatform; env: PathEnv };

export function currentPlatform(): HookPlatform {
  if (process.platform === "win32") return "win32";
  if (process.platform === "linux") return "linux";
  throw new Error(`unsupported platform: ${process.platform}`);
}

export function parseArguments(argv: string[], context: Context): Arguments {
  const [command, ...rest] = argv;
  if (!isCommand(command)) throw new Error(USAGE);
  const portText = optionValue(rest, "--port") ?? String(DEFAULT_MOCK_PORT);
  const port = Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) {
    throw new Error(`invalid --port: ${portText}`);
  }
  const asarPath =
    optionValue(rest, "--asar") ??
    defaultAsarPath(context.platform, context.env);
  return { command, asarPath, port };
}

export async function run(args: Arguments, context: Context): Promise<number> {
  if (args.command === "mock") {
    await startMockSttServer(args.port);
    console.log(`mock STT server listening on http://127.0.0.1:${args.port}`);
    return 0;
  }
  const asarPath = args.asarPath;
  requireManagedDefaultAsar(
    { platform: context.platform, asarPath },
    context.env,
  );
  const asar = readAsar(asarPath);
  if (args.command === "status") printStatus(asarPath, asar, context);
  if (args.command === "apply") applyPatch(asarPath, context);
  if (args.command === "revert") revertPatch(asarPath, asar, context);
  return 0;
}

function readAsar(asarPath: string): Buffer {
  if (!existsSync(asarPath)) {
    throw new Error(`asar not found: ${asarPath} (pass --asar <path>)`);
  }
  return readFileSync(asarPath);
}

function optionValue(rest: string[], option: string): string | undefined {
  const index = rest.indexOf(option);
  if (index === -1) return undefined;
  const value = rest[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(USAGE);
  return value;
}

function isCommand(value: string | undefined): value is Command {
  return COMMANDS.some((candidate) => candidate === value);
}

export function describePatchState(inspection: Inspection): string {
  if (inspection.isPartial)
    return `partially patched (${inspection.audioChunkPath}, ${inspection.keywordsChunkPath})`;
  if (!inspection.audioClassName || !inspection.keywordsFunctionName) {
    return "not applicable (patch anchors not found)";
  }
  const marker = inspection.marker;
  if (!marker) {
    return `not applied (anchors found in ${inspection.audioChunkPath} and ${inspection.keywordsChunkPath})`;
  }
  const declared = promptHashOf(STT_PROMPT.trim());
  return marker.promptHash === declared
    ? `applied (prompt ${marker.promptHash})`
    : `outdated (asar has prompt ${marker.promptHash}, declared ${declared})`;
}

function printStatus(asarPath: string, asar: Buffer, context: Context): void {
  const inspection = inspectArchive(asar);
  const mismatches = verifyArchive(asar);
  const backupPath = join(
    backupDirFor(
      context.platform,
      context.env,
      inspection.version,
      inspection.marker?.backupKey ?? backupKeyOf(asar),
    ),
    "app.asar",
  );
  console.log(`asar:      ${asarPath}`);
  console.log(`version:   ${inspection.version}`);
  console.log(`patch:     ${describePatchState(inspection)}`);
  console.log(
    `multipart prompt: ${expectedMultipartPromptHash(STT_PROMPT) ?? "none"}`,
  );
  console.log(`backup:    ${existsSync(backupPath) ? backupPath : "none"}`);
  console.log(
    `integrity: ${mismatches.length === 0 ? "ok" : `${mismatches.length} file(s) mismatch`}`,
  );
}

function applyPatch(asarPath: string, context: Context): void {
  const outcome = runPatchHook({
    platform: context.platform,
    env: context.env,
    prompt: STT_PROMPT,
    targets: [{ platform: context.platform, asarPath }],
  })[0];
  if (!outcome) throw new Error("no target");
  if (outcome.status === "error") throw new Error(outcome.detail);
  printOutcome(outcome);
}

function revertPatch(asarPath: string, asar: Buffer, context: Context): void {
  const { restored, marker } = unpatchArchive(asar);
  const mismatches = verifyArchive(restored);
  if (mismatches.length > 0) {
    throw new Error(
      `restored archive failed verification: ${mismatches.slice(0, 5).join(", ")}`,
    );
  }
  const restoredPath = join(
    backupDirFor(
      context.platform,
      context.env,
      inspectArchive(asar).version,
      marker.backupKey,
    ),
    "app.asar.restored",
  );
  mkdirSync(dirname(restoredPath), { recursive: true });
  writeFileSync(restoredPath, restored);
  installInPlace(restoredPath, asarPath, context.platform);
  console.log(`restored ${asarPath} (original ${marker.backupKey})`);
}

function printOutcome(outcome: HookOutcome): void {
  if (outcome.status === "prepared") {
    console.warn(outcome.detail);
    return;
  }
  console.log(outcome.detail);
}

async function main(): Promise<number> {
  try {
    const context = { platform: currentPlatform(), env: process.env };
    return await run(parseArguments(Bun.argv.slice(2), context), context);
  } catch (error) {
    console.error(
      `${TOOL_NAME}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main();
