import type { Dirent } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export type ScheduledAgentRun = {
  id: string;
  cwd: string;
  prompt: string;
  scheduledAtMs: number;
};

export type ScheduledAgentClock = {
  now: () => number;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

type CronExpression = Parameters<typeof Bun.cron.parse>[0];

type ScheduledAgentDefinition = Omit<ScheduledAgentRun, "scheduledAtMs"> & {
  cron: CronExpression;
};

type ParsedScheduledAgent = { definition: ScheduledAgentDefinition } | { issue: string };

type DefinitionFile = { id: string; path: string };

type LoadState = { issues: Map<string, string>; directoryIssue: string | undefined };

const MINUTE_MS = 60_000;
const WAKE_MARGIN_MS = 1_000;
const MAX_WAKE_DELAY_MS = 5_000;
const CRON_FIELD_COUNT = 5;
const FRONTMATTER_DELIMITER = "---";
const DEFINITION_EXTENSION = ".md";
const HOME_PREFIX = "~/";

export async function runScheduledAgents(options: {
  directory: string;
  signal: AbortSignal;
  run: (job: ScheduledAgentRun, signal: AbortSignal) => Promise<void>;
  report: (message: string) => void;
  clock?: ScheduledAgentClock;
}): Promise<void> {
  const { directory, signal, run, report } = options;
  const clock = options.clock ?? systemClock;
  const loadState: LoadState = { issues: new Map(), directoryIssue: undefined };
  const pending: ScheduledAgentRun[] = [];
  let inFlight: Promise<void> | undefined;

  function startNextRun(): void {
    if (inFlight !== undefined || signal.aborted) return;
    const job = pending.shift();
    if (job === undefined) return;
    inFlight = executeRun(job).finally(() => {
      inFlight = undefined;
      startNextRun();
    });
  }

  async function executeRun(job: ScheduledAgentRun): Promise<void> {
    try {
      await run(job, signal);
    } catch (error) {
      report(`scheduled agent ${job.id} run failed: ${describeError(error)}`);
    }
  }

  let observedMinuteStartMs = minuteStartMs(clock.now());
  while (!signal.aborted) {
    const sleepAtMs = clock.now();
    const plannedWakeMs = nextWakeMs(sleepAtMs);
    await clock.sleep(plannedWakeMs - sleepAtMs, signal);
    if (signal.aborted) break;
    const wokeAtMs = clock.now();
    const isTimelyWake = wokeAtMs - plannedWakeMs <= MAX_WAKE_DELAY_MS;
    const minuteStart = minuteStartMs(wokeAtMs);
    const isObservedTransition = isTimelyWake && minuteStart - observedMinuteStartMs === MINUTE_MS;
    observedMinuteStartMs = Math.max(observedMinuteStartMs, minuteStart);
    if (!isObservedTransition) continue;

    const definitions = await loadScheduledAgents(directory, report, loadState);
    const accepted = definitions
      .filter(({ cron }) => isScheduledAt(cron, minuteStart))
      .map(({ id, cwd, prompt }) => ({ id, cwd, prompt, scheduledAtMs: minuteStart }));
    pending.push(...accepted);
    startNextRun();
  }

  pending.length = 0;
  await inFlight;
}

async function loadScheduledAgents(
  directory: string,
  report: (message: string) => void,
  state: LoadState,
): Promise<ScheduledAgentDefinition[]> {
  const files = await listDefinitionFiles(directory, report, state);
  const parsedFiles = await Promise.all(
    files.map(async (file) => ({ file, parsed: await readScheduledAgent(file) })),
  );
  const issues = new Map<string, string>();
  const definitions: ScheduledAgentDefinition[] = [];
  for (const { file, parsed } of parsedFiles) {
    if (parsed === undefined) continue;
    if ("issue" in parsed) issues.set(file.id, parsed.issue);
    else definitions.push(parsed.definition);
  }
  for (const [id, issue] of issues) {
    if (state.issues.get(id) !== issue) report(`scheduled agent ${id} is ignored: ${issue}`);
  }
  state.issues = issues;
  return definitions;
}

async function listDefinitionFiles(
  directory: string,
  report: (message: string) => void,
  state: LoadState,
): Promise<DefinitionFile[]> {
  let entries: Dirent[] = [];
  let directoryIssue: string | undefined;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") directoryIssue = describeError(error);
  }
  if (directoryIssue !== state.directoryIssue) {
    if (directoryIssue !== undefined) {
      report(`scheduled agents directory cannot be listed: ${directoryIssue}`);
    }
    state.directoryIssue = directoryIssue;
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(DEFINITION_EXTENSION) &&
        entry.name !== DEFINITION_EXTENSION,
    )
    .map((entry) => ({
      id: entry.name.slice(0, -DEFINITION_EXTENSION.length),
      path: join(directory, entry.name),
    }))
    .sort((first, second) => (first.id < second.id ? -1 : first.id > second.id ? 1 : 0));
}

async function readScheduledAgent(file: DefinitionFile): Promise<ParsedScheduledAgent | undefined> {
  let source: string;
  try {
    source = await readFile(file.path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { issue: `cannot be read: ${describeError(error)}` };
  }
  return parseScheduledAgent(file.id, source);
}

function parseScheduledAgent(id: string, source: string): ParsedScheduledAgent {
  const split = splitFrontmatter(source);
  if (split === undefined) return { issue: "frontmatter block is missing or unclosed" };
  const settings = parseFrontmatter(split.frontmatter);
  if (settings === undefined) return { issue: "YAML frontmatter cannot be parsed as a mapping" };
  const unsupportedKey = Object.keys(settings).find((key) => key !== "cron" && key !== "cwd");
  if (unsupportedKey !== undefined)
    return { issue: `unsupported frontmatter key: ${unsupportedKey}` };
  const cron = normalizeCron(settings.cron);
  if (cron === undefined) return { issue: "cron is missing or not a valid 5-field expression" };
  const cwd = expandHomeDirectory(settings.cwd);
  if (cwd === undefined || !isAbsolute(cwd))
    return { issue: "cwd is missing or not an absolute path" };
  if (split.body.trim() === "") return { issue: "body is empty" };
  return { definition: { id, cron, cwd, prompt: split.body } };
}

function splitFrontmatter(source: string): { frontmatter: string; body: string } | undefined {
  const lines = source.split("\n");
  if (!isFrontmatterDelimiter(lines[0])) return undefined;
  const closingLine = lines.findIndex((line, index) => index > 0 && isFrontmatterDelimiter(line));
  if (closingLine === -1) return undefined;
  return {
    frontmatter: lines.slice(1, closingLine).join("\n"),
    body: lines.slice(closingLine + 1).join("\n"),
  };
}

function isFrontmatterDelimiter(line: string | undefined): boolean {
  return line === FRONTMATTER_DELIMITER || line === `${FRONTMATTER_DELIMITER}\r`;
}

function parseFrontmatter(frontmatter: string): Record<string, unknown> | undefined {
  let settings: unknown;
  try {
    settings = Bun.YAML.parse(frontmatter);
  } catch {
    return undefined;
  }
  if (typeof settings !== "object" || settings === null || Array.isArray(settings))
    return undefined;
  return settings as Record<string, unknown>;
}

function normalizeCron(cron: unknown): CronExpression | undefined {
  if (typeof cron !== "string") return undefined;
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== CRON_FIELD_COUNT) return undefined;
  const expression = fields.join(" ") as CronExpression;
  try {
    Bun.cron.parse(expression, 0);
    return expression;
  } catch {
    return undefined;
  }
}

function expandHomeDirectory(cwd: unknown): string | undefined {
  if (typeof cwd !== "string") return undefined;
  if (!cwd.startsWith(HOME_PREFIX)) return cwd;
  return join(homedir(), cwd.slice(HOME_PREFIX.length));
}

function isScheduledAt(cron: CronExpression, minuteStart: number): boolean {
  const beforeMinuteStartMs = minuteStart - 1;
  return Bun.cron.parse(cron, beforeMinuteStartMs)?.getTime() === minuteStart;
}

function minuteStartMs(nowMs: number): number {
  return Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
}

function nextWakeMs(nowMs: number): number {
  return minuteStartMs(nowMs) + MINUTE_MS + WAKE_MARGIN_MS;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const systemClock: ScheduledAgentClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    new Promise((resolve) => {
      const timer = setTimeout(finish, ms);
      signal.addEventListener("abort", finish, { once: true });
      if (signal.aborted) finish();

      function finish(): void {
        clearTimeout(timer);
        signal.removeEventListener("abort", finish);
        resolve();
      }
    }),
};
