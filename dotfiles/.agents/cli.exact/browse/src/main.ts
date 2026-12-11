import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { lockedBrowseArgs } from "./backends";
import { provisionCamoufoxBrowser } from "./camoufox-browser";
import {
  LOCK_CONFLICT_EXIT_CODE,
  LOCKED_SUBCOMMAND,
  RESTART_LOCK_FILE,
  SLOT_COUNT,
  SLOT_WAIT_POLL_SECONDS,
  SERVER_SUBCOMMAND,
  slotLockFile,
  stateDir,
  withLockCli,
} from "./config";
import { hideVnc } from "./display";
import { fetchCamoufoxFallback, fetchOne, type FetchOutcome } from "./fetch";
import { loginTwitter } from "./twitter-auth";
import { fetchJson, formatSearchMarkdown, searchJson } from "./output";
import { searchOne } from "./search";
import {
  CAMOUFOX_FETCH_SUBCOMMAND,
  CAMOUFOX_RESTART_SUBCOMMAND,
  camoufoxServerPort,
  restartCamoufoxServer,
  restartInFlight,
  restartServers,
  runCamoufoxServer,
  showCamoufoxDisplay,
  startServers,
  stopServers,
  waitForRestartToFinish,
} from "./server";
import { emitJson, fail, selfRunArgv, usageFail } from "./util";

const FETCH_RENDER_SUBCOMMAND = "__fetch-render";

interface SlotContinuation {
  readonly args: readonly string[];
  readonly input: string;
}

async function runInSlot<T>(run: () => Promise<T>, continuation?: SlotContinuation): Promise<T> {
  if (process.platform === "win32") return run();
  if (process.argv[2] === LOCKED_SUBCOMMAND) {
    // Spec: 獲得の直後にも restart ロックの保持を探知し、進行していれば让位する。
    // Exiting with the conflict code makes the parent treat the slot as busy;
    // the with-lock process releases it as this process exits.
    if (restartInFlight()) process.exit(LOCK_CONFLICT_EXIT_CODE);
    return run();
  }
  const lock = withLockCli();
  if (lock === undefined) return run();
  const stateDirPath = stateDir();
  while (true) {
    for (let slot = 0; slot < SLOT_COUNT; slot++) {
      const outcome = runUnderSlotLock(lock, stateDirPath, slot, "probe", continuation);
      if (outcome === "lock-unavailable") return run();
    }
    // All slots busy (or their winners just yielded): if a restart is in
    // flight, wait it out before retrying; otherwise wait for a slot briefly
    // (with-lock -w, no busy loop) and re-probe. A freed slot is picked up on
    // the next pass.
    if (restartInFlight()) {
      waitForRestartToFinish();
      continue;
    }
    const outcome = runUnderSlotLock(lock, stateDirPath, 0, "wait", continuation);
    if (outcome === "lock-unavailable") return run();
  }
}

type LockOutcome = "busy" | "lock-unavailable";

function runUnderSlotLock(
  lock: string,
  stateDirPath: string,
  slot: number,
  mode: "probe" | "wait",
  continuation?: SlotContinuation,
): LockOutcome {
  const options =
    mode === "probe"
      ? ["-n", "-E", String(LOCK_CONFLICT_EXIT_CODE)]
      : ["-w", String(SLOT_WAIT_POLL_SECONDS), "-E", String(LOCK_CONFLICT_EXIT_CODE)];
  const result = spawnSync(
    lock,
    [
      ...options,
      join(stateDirPath, slotLockFile(slot)),
      ...selfRunArgv,
      ...lockedBrowseArgs(LOCKED_SUBCOMMAND, continuation?.args ?? process.argv.slice(2)),
    ],
    {
      stdio: continuation ? ["pipe", "inherit", "inherit"] : "inherit",
      input: continuation?.input,
      env: { ...process.env, BROWSE_SLOT: String(slot) },
    },
  );
  if (result.status === LOCK_CONFLICT_EXIT_CODE) return "busy";
  if (result.error) {
    if (continuation && result.pid) throw result.error;
    return "lock-unavailable";
  }
  process.exit(result.status ?? 1);
}

// --- argument parsing ---

const USAGE = `usage: browse search "<query>" [--lang <code>] [--json]
       browse fetch <url> [--json]
       browse login twitter
       browse server start
       browse server stop
       browse server restart
       browse display show
       browse display hide`;

const SEARCH_USAGE = `usage: browse search "<query>" [--lang <code>] [--json]`;
const FETCH_USAGE = `usage: browse fetch <url> [--json]`;
const LOGIN_USAGE = `usage: browse login twitter`;
const DISPLAY_USAGE = `usage: browse display show
       browse display hide`;
const SERVER_USAGE = `usage: browse server start
       browse server stop
       browse server restart`;

interface SearchArgs {
  query: string;
  lang?: string;
  json: boolean;
}

function parseSearchArgs(argv: string[]): SearchArgs {
  const flags: { json: boolean; lang?: string } = { json: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") flags.json = true;
    else if (arg === "--lang") flags.lang = argv[++i] ?? usageFail(SEARCH_USAGE);
    else if (arg.startsWith("--")) usageFail(SEARCH_USAGE);
    else positional.push(arg);
  }
  if (positional.length !== 1) usageFail(SEARCH_USAGE);
  return { ...flags, query: positional[0]! };
}

interface FetchArgs {
  url: string;
  json: boolean;
}

function parseFetchArgs(argv: string[]): FetchArgs {
  const flags = { json: false };
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") flags.json = true;
    else if (arg.startsWith("--")) usageFail(FETCH_USAGE);
    else positional.push(arg);
  }
  if (positional.length !== 1) usageFail(FETCH_USAGE);
  const url = positional[0]!;
  if (!isAbsoluteUrl(url)) fail(`not an absolute URL: ${url}`);
  return { ...flags, url };
}

// Spec: 引数が絶対 URL でない → エラー 1 行を stderr へ出力し、終了コード 1。
function isAbsoluteUrl(raw: string): boolean {
  try {
    new URL(raw);
    return true;
  } catch {
    return false;
  }
}

// --- subcommand dispatch ---

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(USAGE);
    return;
  }

  const [subcommand, ...rest] = args[0] === LOCKED_SUBCOMMAND ? args.slice(1) : args;
  switch (subcommand) {
    case "search":
      await searchCommand(rest);
      break;
    case "fetch":
      await fetchCommand(rest);
      break;
    case FETCH_RENDER_SUBCOMMAND:
      if (args[0] !== LOCKED_SUBCOMMAND) usageFail(USAGE);
      await fetchRenderCommand(rest);
      break;
    case "login":
      await loginCommand(rest);
      break;
    case "server":
      await serverCommand(rest);
      break;
    case CAMOUFOX_RESTART_SUBCOMMAND:
      if (args[0] !== LOCKED_SUBCOMMAND) usageFail(USAGE);
      await restartCamoufoxServer();
      break;
    case CAMOUFOX_FETCH_SUBCOMMAND:
      if (args[0] !== LOCKED_SUBCOMMAND || rest.length !== 0) usageFail(USAGE);
      await provisionCamoufoxBrowser();
      break;
    case "display":
      await displayCommand(rest);
      break;
    case SERVER_SUBCOMMAND:
      if (rest.length !== 1 || rest[0] !== camoufoxServerPort()) {
        fail("The internal Camoufox server requires the configured port");
      }
      await runCamoufoxServer();
      break;
    default:
      usageFail(USAGE);
  }
}

async function loginCommand(argv: string[]): Promise<void> {
  const [target, ...extra] = argv;
  if (extra.length > 0 || target !== "twitter") usageFail(LOGIN_USAGE);
  if (process.platform === "win32") {
    console.error("browse login twitter is not supported on Windows.");
    return;
  }
  await runInSlot(loginTwitter);
}

async function searchCommand(argv: string[]): Promise<void> {
  const args = parseSearchArgs(argv);
  await runInSlot(async () => {
    const outcome = await searchOne(args.query, args.lang);
    if (args.json) emitJson(searchJson(args.query, outcome));
    else console.log(formatSearchMarkdown(args.query, outcome));
  });
}

async function fetchCommand(argv: string[]): Promise<void> {
  const args = parseFetchArgs(argv);
  const outcome = await fetchOne(args.url, (directError) =>
    runInSlot(() => fetchCamoufoxFallback(args.url, directError), {
      args: [FETCH_RENDER_SUBCOMMAND, ...argv],
      input: JSON.stringify(directError),
    }),
  );
  emitFetchOutcome(args, outcome);
}

async function fetchRenderCommand(argv: string[]): Promise<void> {
  const args = parseFetchArgs(argv);
  const outcome = await runInSlot(() => {
    const directError: unknown = JSON.parse(readFileSync(0, "utf8"));
    if (typeof directError !== "string") throw new Error("Invalid fetch fallback error");
    return fetchCamoufoxFallback(args.url, directError);
  });
  emitFetchOutcome(args, outcome);
}

function emitFetchOutcome(args: FetchArgs, outcome: FetchOutcome): void {
  if (args.json) emitJson(fetchJson(args.url, outcome));
  else console.log(outcome.markdown);
}

async function displayCommand(argv: string[]): Promise<void> {
  const action = argv[0];
  if (argv.length !== 1 || (action !== "show" && action !== "hide")) {
    usageFail(DISPLAY_USAGE);
  }
  if (process.platform === "win32") {
    console.error(`browse display ${action} is not supported on Windows.`);
    return;
  }
  try {
    if (action === "show") await showCamoufoxDisplay();
    else hideVnc();
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(`display ${action} failed: ${detail.replace(/\s+/g, " ")}`);
  }
}

// Spec: `server` の action がない・未知の action・余分な引数 → `browse server` の usage。
function serverCommand(argv: string[]): Promise<void> {
  const [action, ...extra] = argv;
  if (extra.length > 0) usageFail(SERVER_USAGE);
  if (action === "start") return startServers();
  if (action === "stop" || action === "restart") return runAfterDrainingRenderSlots(action);
  usageFail(SERVER_USAGE);
}

async function runAfterDrainingRenderSlots(action: "stop" | "restart"): Promise<void> {
  const run = action === "stop" ? stopServers : restartServers;
  if (process.platform === "win32" || process.argv[2] === LOCKED_SUBCOMMAND) return run();
  const lock = withLockCli();
  if (lock === undefined) return run();
  const stateDirPath = stateDir();
  const chain = [join(stateDirPath, RESTART_LOCK_FILE)];
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    chain.push(lock, join(stateDirPath, slotLockFile(slot)));
  }
  const result = spawnSync(
    lock,
    [...chain, ...selfRunArgv, ...lockedBrowseArgs(LOCKED_SUBCOMMAND, process.argv.slice(2))],
    { stdio: "inherit", env: process.env },
  );
  if (result.error) {
    const code = (result.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || action === "restart") return run();
    throw result.error;
  }
  process.exit(result.status ?? 1);
}

if (import.meta.main) {
  await main().catch((error: unknown) => {
    fail(error instanceof Error ? error.message : String(error));
  });
}
