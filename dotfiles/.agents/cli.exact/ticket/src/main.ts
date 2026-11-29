// ticket CLI — human/agent interface for the markdown ticket store.
// Spec: dotfiles/.agents/cli.exact/ticket/SPEC.md
// Deployed as a single compiled executable at `~/.agents/cli/ticket`
// (cli.build.ts), so no runtime dependencies are required.

import { $ } from "bun";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, relative } from "node:path";
import {
  dispatchOne,
  DISPATCH_USAGE,
  dispatchSocket,
  dispatchWorker,
  includesProject,
  readDispatcherSettings,
  parseDispatchArgs,
  parseWindowsWorkerSettings,
  projectCwd,
  startDispatcher,
  stopDispatcher,
  type TicketSnapshot,
  workerCommand,
} from "./dispatch";

const MAX_PROJECT_LOOKUP_BYTES = 1_048_576;
const MAX_CONCURRENT_TICKET_READS = 16;
const INITIAL_TICKET_PREFIX_BYTES = 1024;
const MAX_NEXT_READ_ATTEMPTS = 2;
const FRONTMATTER_CLOSING = "\n---\n";
const TICKET_TITLE = /^# (.+)$/m;
const STATUSES = ["draft", "open", "blocked", "locked", "closed", "cancelled"] as const;
type Status = (typeof STATUSES)[number];

const USAGE = `usage: ticket list [-s|--status <s>[,<s>...]] [-p|--project <project>] [-a|--all] [--json]
       ticket stats [--json]
       ticket show [<selector>] [-p|--project <project>] [--json]
       ticket create <json> [-p|--project <project>] [--json]
       ticket set [<selector>] <json> [-p|--project <project>] [--json]
       ticket edit [<selector>] <old> <new> [-p|--project <project>] [--json]
       ticket check [-p|--project <project>] [-a|--all] [--json]
       ${DISPATCH_USAGE}`;

interface Flags {
  project?: string;
  all: boolean;
  json: boolean;
  statuses: string[];
}

interface TicketLocation {
  id: string;
  path: string;
  project: string;
}

interface TicketState extends TicketLocation {
  status: Status;
  after: string | null;
}

interface TicketSummary extends TicketState {
  title: string;
}

interface Ticket extends TicketSummary {
  body: string;
  content: string;
}

type SelectableTicket = TicketState & { content?: string };
type TicketPrefix = "frontmatter" | "summary";
type TicketReader<T> = (location: TicketLocation, isRegularFile: boolean) => Promise<T>;

interface Issue {
  file: string;
  kind: "invalid-frontmatter" | "invalid-status" | "missing-after" | "after-cycle";
  detail: string;
}

interface FrontmatterPatch {
  status?: Status;
  after?: string | null;
}

interface TransactionChange {
  path: string;
  oldContent: string;
  newContent: string;
}

interface TransactionJournal {
  state: "prepared" | "committed";
  changes: Array<Pick<TransactionChange, "path" | "oldContent">>;
}

class TicketError extends Error {
  constructor(
    readonly code: 1 | 2,
    message: string,
  ) {
    super(message);
  }
}

const ALLOWED_FLAGS: Record<string, { all?: boolean; statuses?: boolean; json?: boolean }> = {
  list: { all: true, statuses: true, json: true },
  stats: { json: true },
  show: { json: true },
  create: { json: true },
  set: { json: true },
  edit: { json: true },
  check: { all: true, json: true },
};

const storeRoot = () => join(homedir(), ".agents", "tickets");

function fail(message: string): never {
  throw new TicketError(1, message);
}

function usageFail(): never {
  throw new TicketError(2, USAGE);
}

function output(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function parseArgs(argv: string[], command: string): { flags: Flags; positional: string[] } {
  const allowed = ALLOWED_FLAGS[command];
  if (!allowed) usageFail();
  const flags: Flags = { all: false, json: false, statuses: [] };
  const positional: string[] = [];
  let optionsEnded = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith("-")) usageFail();
      return next;
    };
    if (optionsEnded) positional.push(arg);
    else if (arg === "--") optionsEnded = true;
    else if (arg === "-p" || arg === "--project") {
      if (command === "stats") usageFail();
      flags.project = value();
    } else if (arg === "-a" || arg === "--all") {
      if (!allowed.all) usageFail();
      flags.all = true;
    } else if (arg === "-s" || arg === "--status") {
      if (!allowed.statuses) usageFail();
      flags.statuses = value().split(",");
    } else if (arg === "--json") {
      if (!allowed.json) usageFail();
      flags.json = true;
    } else if (arg.startsWith("-")) usageFail();
    else positional.push(arg);
  }
  return { flags, positional };
}

function validateStatus(status: string): Status {
  if (!(STATUSES as readonly string[]).includes(status)) {
    fail(`invalid status "${status}" (one of: ${STATUSES.join(", ")})`);
  }
  return status as Status;
}

function validateProject(project: string): string {
  if (
    !project ||
    project === "." ||
    project === ".." ||
    project.includes("/") ||
    project.includes("\\") ||
    project.includes("\0")
  ) {
    fail(`invalid project: ${project}`);
  }
  return project;
}

function projectDir(project: string): string {
  return join(storeRoot(), validateProject(project));
}

function frontmatterIssue(content: string): string | null {
  if (!content.startsWith("---\n")) return "no frontmatter";
  const closing = content.indexOf(FRONTMATTER_CLOSING, 4);
  if (closing < 0) return "unclosed frontmatter";
  const seen = new Set<string>();
  for (const line of content.slice(4, closing).split("\n")) {
    const pair = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (!pair) continue;
    const key = pair[1]!;
    if (["status", "after"].includes(key) && seen.has(key)) return `duplicate ${key} field`;
    seen.add(key);
  }
  if (!seen.has("status")) return "no status field";
  return null;
}

function splitFrontmatter(content: string): {
  frontmatter: string;
  fields: Map<string, string>;
  rest: string;
} {
  const closing = content.indexOf(FRONTMATTER_CLOSING, 4);
  const frontmatter = content.slice(0, closing);
  const fields = new Map<string, string>();
  for (const line of frontmatter.slice(4).split("\n")) {
    const pair = line.match(/^([A-Za-z_-]+):\s*(.*)$/);
    if (pair) fields.set(pair[1]!, pair[2]!.trim());
  }
  return { frontmatter, fields, rest: content.slice(closing) };
}

function parseTicketFrontmatter(location: TicketLocation, content: string) {
  const broken = frontmatterIssue(content);
  if (broken) fail(`${relative(storeRoot(), location.path)}: ${broken}`);
  const { fields, rest } = splitFrontmatter(content);
  const status = validateStatus(fields.get("status") ?? "");
  const state: TicketState = { ...location, status, after: fields.get("after") || null };
  return { state, body: rest.slice(FRONTMATTER_CLOSING.length) };
}

function ticketTitle(body: string, id: string): string {
  return TICKET_TITLE.exec(body)?.[1]?.trim() ?? id;
}

function parseTicket(location: TicketLocation, content: string): Ticket {
  const { state, body } = parseTicketFrontmatter(location, content);
  return { ...state, title: ticketTitle(body, state.id), body, content };
}

function hasCompleteTicketPrefix(content: string, prefix: TicketPrefix): boolean {
  if (!content.startsWith("---\n")) return true;
  const closing = content.indexOf(FRONTMATTER_CLOSING, 4);
  if (closing < 0) return false;
  if (prefix === "frontmatter") return true;
  const body = content.slice(closing + FRONTMATTER_CLOSING.length);
  const title = TICKET_TITLE.exec(body);
  return title !== null && title.index + title[0].length < body.length;
}

async function readTicketPrefix(path: string, prefix: TicketPrefix): Promise<string> {
  const file = Bun.file(path);
  for (let prefixBytes = INITIAL_TICKET_PREFIX_BYTES; ; prefixBytes *= 2) {
    const bytes = await file.slice(0, prefixBytes).arrayBuffer();
    const content = Buffer.from(bytes).toString("utf8");
    if (bytes.byteLength < prefixBytes || hasCompleteTicketPrefix(content, prefix)) return content;
  }
}

async function readFullTicket(location: TicketLocation): Promise<Ticket> {
  return parseTicket(location, await readFile(location.path, "utf8"));
}

async function readTicketSummary(
  location: TicketLocation,
  isRegularFile: boolean,
): Promise<TicketSummary> {
  const content = isRegularFile
    ? await readTicketPrefix(location.path, "summary")
    : await readFile(location.path, "utf8");
  const { state, body } = parseTicketFrontmatter(location, content);
  return { ...state, title: ticketTitle(body, state.id) };
}

async function readSelectableTicket(
  location: TicketLocation,
  isRegularFile: boolean,
): Promise<SelectableTicket> {
  if (!isRegularFile) {
    const content = await readFile(location.path, "utf8");
    const { state } = parseTicketFrontmatter(location, content);
    return { ...state, content };
  }
  const content = await readTicketPrefix(location.path, "frontmatter");
  return parseTicketFrontmatter(location, content).state;
}

const ticketReadLanes = Array.from({ length: MAX_CONCURRENT_TICKET_READS }, () =>
  Promise.resolve(),
);
let nextTicketReadLane = 0;

function queueTicketRead<T>(read: () => Promise<T>): Promise<T> {
  const lane = nextTicketReadLane;
  nextTicketReadLane = (lane + 1) % ticketReadLanes.length;
  const result = ticketReadLanes[lane]!.then(read);
  ticketReadLanes[lane] = result.then(
    () => {},
    () => {},
  );
  return result;
}

function loadTickets(project: string, collect?: Issue[]): Promise<Ticket[]> {
  return scanTickets(project, readFullTicket, collect);
}

async function scanTickets<T>(
  project: string,
  readTicket: TicketReader<T>,
  collect?: Issue[],
): Promise<T[]> {
  const dir = projectDir(project);
  const directory = await readdir(dir, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") fail(`project not found: ${dir}`);
      throw error;
    },
  );
  const entries = directory
    .filter(({ name }) => name.endsWith(".md"))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const tickets: T[] = [];
  for (let first = 0; first < entries.length;) {
    let nextBatchStart = first + 1;
    if (entries[first]!.isFile()) {
      const limit = first + MAX_CONCURRENT_TICKET_READS;
      while (nextBatchStart < limit && entries[nextBatchStart]?.isFile()) nextBatchStart++;
    }
    const batch = entries.slice(first, nextBatchStart);
    const locations = batch.map(({ name }) => ({
      id: name.slice(0, -3),
      path: join(dir, name),
      project,
    }));
    const reads = await Promise.allSettled(
      locations.map((location, index) =>
        queueTicketRead(() => readTicket(location, batch[index]!.isFile())),
      ),
    );
    for (const [index, read] of reads.entries()) {
      if (read.status === "fulfilled") {
        tickets.push(read.value);
        continue;
      }
      const error: unknown = read.reason;
      if (!collect || !(error instanceof TicketError)) throw error;
      collect.push({
        file: relative(storeRoot(), locations[index]!.path),
        kind: error.message.includes("invalid status") ? "invalid-status" : "invalid-frontmatter",
        detail: error.message.split(": ").at(-1)!,
      });
    }
    first = nextBatchStart;
  }
  return tickets;
}

async function allProjects({ allowMissing = false } = {}): Promise<string[]> {
  try {
    const entries = await readdir(storeRoot(), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (allowMissing) return [];
      fail(`ticket store not found: ${storeRoot()}`);
    }
    throw error;
  }
}

function isActionable(ticket: TicketState, byId: Map<string, TicketState>): boolean {
  return (
    ticket.status === "open" &&
    (ticket.after === null || byId.get(ticket.after)?.status === "closed")
  );
}

function resolveSelector<T extends TicketState>(tickets: T[], selector: string | undefined): T {
  if (selector === "") usageFail();
  if (selector === undefined || selector === "next") {
    const byId = new Map(tickets.map((ticket) => [ticket.id, ticket] as const));
    const first = tickets.find((ticket) => isActionable(ticket, byId));
    if (!first) fail("no actionable ticket");
    return first;
  }
  const exact = tickets.find((ticket) => ticket.id === selector);
  if (exact) return exact;
  const matches = tickets.filter((ticket) => ticket.id.startsWith(selector));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1)
    fail(`ambiguous id "${selector}": ${matches.map((ticket) => ticket.id).join(", ")}`);
  fail(`ticket not found: ${selector}`);
}

function resolveAfter(tickets: Ticket[], after: string): Ticket {
  if (after === "next") fail("after cannot be next");
  return resolveSelector(tickets, after);
}

function ticketJson(ticket: TicketSummary, withProject: boolean): Record<string, unknown> {
  const json: Record<string, unknown> = {
    id: ticket.id,
    status: ticket.status,
    after: ticket.after,
    title: ticket.title,
    path: ticket.path,
  };
  if (withProject) json.project = ticket.project;
  return json;
}

async function defaultProject(): Promise<string> {
  const cwd = process.cwd();
  const stdout = Buffer.alloc(MAX_PROJECT_LOOKUP_BYTES + 1);
  let mainProject: string | undefined;
  try {
    const { exitCode } = await $`git worktree list --porcelain > ${stdout}`
      .cwd(cwd)
      .quiet()
      .nothrow();
    const bytesWritten = stdout.indexOf(0);
    if (exitCode === 0 && bytesWritten !== -1) {
      const mainPath = stdout.toString("utf8", 0, bytesWritten).match(/^worktree (.+)$/m)?.[1];
      if (mainPath !== undefined) mainProject = validateProject(basename(mainPath.trim()));
    }
  } catch {
    mainProject = undefined;
  }
  return mainProject ?? validateProject(basename(cwd));
}

async function resolveProject(flags: Pick<Flags, "project">): Promise<string> {
  return flags.project === undefined ? defaultProject() : validateProject(flags.project);
}

function timestamp(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    usageFail();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) usageFail();
  return parsed as Record<string, unknown>;
}

function mergeFrontmatter(frontmatter: string, patch: FrontmatterPatch): string {
  const lines = frontmatter.split("\n");
  const replace = (key: "status" | "after", value: string | null | undefined) => {
    if (value === undefined) return;
    const index = lines.findIndex((line) => line.startsWith(`${key}:`));
    if (value === null) {
      if (index >= 0) lines.splice(index, 1);
    } else if (index >= 0) {
      lines[index] = `${key}: ${value}`;
    } else {
      const statusIndex = lines.findIndex((line) => line.startsWith("status:"));
      lines.splice(statusIndex + 1, 0, `${key}: ${value}`);
    }
  };
  replace("status", patch.status);
  replace("after", patch.after);
  return lines.join("\n");
}

function createsCycle(targetId: string, after: string, byId: Map<string, Ticket>): boolean {
  let current: string | null = after;
  for (let steps = 0; current !== null && steps <= byId.size; steps++) {
    if (current === targetId) return true;
    current = byId.get(current)?.after ?? null;
  }
  return false;
}

function linkedStatus(target: Ticket, patch: FrontmatterPatch): Status {
  if (patch.status !== undefined) return patch.status;
  if (patch.after === undefined) return target.status;
  if (patch.after !== null) return "blocked";
  return target.status === "blocked" ? "open" : target.status;
}

async function acquireProjectLock(dir: string): Promise<() => Promise<void>> {
  const path = join(dir, ".ticket.lock");
  const deadline = Date.now() + 5_000;
  while (true) {
    try {
      await mkdir(path);
      return async () => rm(path, { recursive: true, force: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (Date.now() >= deadline) fail(`timed out waiting for ticket store lock: ${dir}`);
      await Bun.sleep(10);
    }
  }
}

async function recoverTransaction(dir: string): Promise<void> {
  const path = join(dir, ".ticket-transaction.json");
  let journal: TransactionJournal;
  try {
    journal = JSON.parse(await readFile(path, "utf8")) as TransactionJournal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (journal.state === "prepared") {
    for (const change of journal.changes) await writeFile(change.path, change.oldContent);
  }
  await rm(path, { force: true });
}

function injectTestFailure(step: string): void {
  if (process.env.TICKET_TEST_FAIL_STEP?.split(",").includes(step)) {
    throw new Error(`injected I/O failure at ${step}`);
  }
}

async function applyChanges(dir: string, changes: TransactionChange[]): Promise<void> {
  const changed = changes.filter((change) => change.oldContent !== change.newContent);
  if (changed.length === 0) return;
  const journalPath = join(dir, ".ticket-transaction.json");
  const journal: TransactionJournal = {
    state: "prepared",
    changes: changed.map(({ path, oldContent }) => ({ path, oldContent })),
  };
  const tempPaths: string[] = [];
  const renamed: TransactionChange[] = [];
  try {
    await writeFile(journalPath, JSON.stringify(journal), { flag: "wx" });
    for (const change of changed) {
      const tempPath = `${change.path}.ticket-${process.pid}-${randomUUID()}`;
      tempPaths.push(tempPath);
      await writeFile(tempPath, change.newContent, { flag: "wx" });
    }
    for (const [index, change] of changed.entries()) {
      injectTestFailure(`rename:${index}`);
      await rename(tempPaths[index]!, change.path);
      renamed.push(change);
    }
    await writeFile(
      journalPath,
      JSON.stringify({ ...journal, state: "committed" } satisfies TransactionJournal),
    );
    await rm(journalPath);
  } catch (error) {
    for (const [index, change] of renamed.reverse().entries()) {
      injectTestFailure(`rollback:${index}`);
      await writeFile(change.path, change.oldContent);
    }
    throw error;
  } finally {
    await Promise.all(tempPaths.map((path) => rm(path, { force: true })));
  }
}

async function withProjectWrite<T>(
  project: string,
  operation: (dir: string) => Promise<T>,
  createProject = false,
): Promise<T> {
  const dir = projectDir(project);
  if (createProject) await mkdir(dir, { recursive: true });
  else {
    try {
      await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") fail(`project not found: ${dir}`);
      throw error;
    }
  }
  const release = await acquireProjectLock(dir);
  try {
    await recoverTransaction(dir);
    return await operation(dir);
  } finally {
    await release();
  }
}

async function listCommand(positional: string[], flags: Flags): Promise<void> {
  if (positional.length > 0) usageFail();
  for (const status of flags.statuses) validateStatus(status);
  const projects = flags.all ? await allProjects() : [await resolveProject(flags)];
  const tickets = (
    await Promise.all(projects.map((project) => scanTickets(project, readTicketSummary)))
  ).flat();
  const filtered =
    flags.statuses.length > 0
      ? tickets.filter((ticket) => flags.statuses.includes(ticket.status))
      : tickets.filter((ticket) => ticket.status === "open");
  if (flags.json) return output(filtered.map((ticket) => ticketJson(ticket, flags.all)));
  if (filtered.length === 0) return console.log("no tickets");
  for (const ticket of filtered)
    console.log(
      `${flags.all ? `${ticket.project}\t` : ""}${ticket.id}\t${ticket.status}\t${ticket.title}`,
    );
}

async function statsCommand(positional: string[], flags: Flags): Promise<void> {
  if (positional.length > 0) usageFail();
  const projects = await allProjects();
  const rows = await Promise.all(
    projects.map(async (project) => {
      const counts: Record<Status, number> = {
        draft: 0,
        open: 0,
        blocked: 0,
        locked: 0,
        closed: 0,
        cancelled: 0,
      };
      for (const ticket of await loadTickets(project)) counts[ticket.status]++;
      return { project, ...counts };
    }),
  );
  if (flags.json) return output(rows);
  if (rows.length === 0) return console.log("no tickets");
  const headers = ["project", ...STATUSES];
  const totals = STATUSES.map((status) => rows.reduce((sum, row) => sum + row[status], 0));
  const table = [
    headers,
    ...rows.map((row) => [row.project, ...STATUSES.map((status) => String(row[status]))]),
    ["total", ...totals.map(String)],
  ];
  const widths = headers.map((_, column) =>
    table.reduce((width, cells) => Math.max(width, Bun.stringWidth(cells[column]!)), 0),
  );
  for (const [index, cells] of table.entries()) {
    if (index === table.length - 1) {
      console.log(widths.map((width) => "─".repeat(width)).join("  "));
    }
    const line = cells
      .map((cell, column) => {
        const padding = " ".repeat(widths[column]! - Bun.stringWidth(cell));
        return column === 0 ? cell + padding : padding + cell;
      })
      .join("  ");
    console.log(line);
  }
}

async function readShownTicket(project: string, selector: string | undefined): Promise<Ticket> {
  const selectsNext = selector === undefined || selector === "next";
  for (let attempt = 0; attempt < MAX_NEXT_READ_ATTEMPTS; attempt++) {
    const tickets = await scanTickets(project, readSelectableTicket);
    const selected = resolveSelector(tickets, selector);
    const content = selected.content ?? (await readFile(selected.path, "utf8"));
    const ticket = parseTicket(selected, content);
    const selectionChanged = selected.status !== ticket.status || selected.after !== ticket.after;
    if (!selectsNext || !selectionChanged) return ticket;
  }
  fail("ticket changed while selecting next");
}

async function showCommand(positional: string[], flags: Flags): Promise<void> {
  if (positional.length > 1) usageFail();
  const project = await resolveProject(flags);
  const ticket = await readShownTicket(project, positional[0]);
  if (flags.json) return output({ ...ticketJson(ticket, false), body: ticket.body });
  // write (not console.log) so the body keeps its exact trailing whitespace,
  // which ticket_edit's literal matching depends on.
  process.stdout.write(
    `id: ${ticket.id}\nstatus: ${ticket.status}\nafter: ${ticket.after ?? "-"}\ntitle: ${ticket.title}\n\nbody:\n${ticket.body}`,
  );
}

interface CreateInput {
  title: string;
  status?: Status;
  after?: string;
  body?: string;
}

function parseCreateInput(raw: string | undefined): CreateInput {
  if (raw === undefined) usageFail();
  const parsed = parseJsonObject(raw);
  if (Object.keys(parsed).some((key) => !["title", "status", "after", "body"].includes(key)))
    usageFail();
  if (typeof parsed.title !== "string") usageFail();
  const input: CreateInput = { title: parsed.title };
  if (parsed.status !== undefined) {
    if (typeof parsed.status !== "string") usageFail();
    input.status = validateStatus(parsed.status);
  }
  if (parsed.after !== undefined) {
    if (typeof parsed.after !== "string") usageFail();
    input.after = parsed.after;
  }
  if (parsed.body !== undefined) {
    if (typeof parsed.body !== "string") usageFail();
    input.body = parsed.body;
  }
  return input;
}

async function createCommand(positional: string[], flags: Flags): Promise<void> {
  if (positional.length !== 1) usageFail();
  const input = parseCreateInput(positional[0]);
  const project = await resolveProject(flags);
  const cwd = projectCwd(project);
  const projectEntry = await stat(cwd).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") fail(`project directory not found: ${cwd}`);
    throw error;
  });
  if (!projectEntry.isDirectory()) fail(`not a project directory: ${cwd}`);
  const ticket = await withProjectWrite(
    project,
    async (dir) => {
      const tickets = await loadTickets(project);
      let after: string | null = null;
      if (input.after !== undefined && input.after !== null) {
        const dependency = resolveAfter(tickets, input.after);
        if (dependency.status === "closed" || dependency.status === "cancelled") {
          fail(`after references unavailable ticket: ${dependency.id}`);
        }
        after = dependency.id;
      }
      const status = input.status ?? (after === null ? "open" : "blocked");
      const frontmatter = [
        "---",
        `status: ${status}`,
        ...(after ? [`after: ${after}`] : []),
        "---",
      ].join("\n");
      const body =
        input.body === undefined ? `# ${input.title}\n` : `# ${input.title}\n\n${input.body}\n`;
      let date = new Date();
      while (true) {
        const id = timestamp(date);
        const path = join(dir, `${id}.md`);
        const temporaryPath = join(dir, `.ticket-new-${process.pid}-${randomUUID()}`);
        try {
          const content = `${frontmatter}\n\n${body}`;
          await writeFile(temporaryPath, content, { flag: "wx" });
          await link(temporaryPath, path);
          return {
            id,
            status,
            after,
            title: input.title,
            path,
            project,
            body,
            content,
          } satisfies Ticket;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          date = new Date(date.getTime() + 1_000);
        } finally {
          await rm(temporaryPath, { force: true });
        }
      }
    },
    true,
  );
  if (flags.json) return output(ticketJson(ticket, false));
  console.log(
    `created ${ticket.id}\nstatus: ${ticket.status}\nafter: ${ticket.after ?? "-"}\npath: ${ticket.path}`,
  );
}

function parseSetInput(raw: string | undefined): FrontmatterPatch {
  if (raw === undefined) usageFail();
  const parsed = parseJsonObject(raw);
  const keys = Object.keys(parsed);
  if (keys.length === 0) usageFail();
  const patch: FrontmatterPatch = {};
  for (const key of keys) {
    if (key === "status") {
      if (typeof parsed.status !== "string") usageFail();
      patch.status = validateStatus(parsed.status);
    } else if (key === "after") {
      if (parsed.after !== null && typeof parsed.after !== "string") usageFail();
      patch.after = parsed.after;
    } else {
      usageFail();
    }
  }
  return patch;
}

async function setCommand(positional: string[], flags: Flags): Promise<void> {
  if (positional.length < 1 || positional.length > 2) usageFail();
  const [selector, jsonArg] =
    positional.length === 1 ? [undefined, positional[0]!] : [positional[0]!, positional[1]!];
  const patch = parseSetInput(jsonArg);
  const project = await resolveProject(flags);
  const updated = await withProjectWrite(project, async (dir) => {
    const tickets = await loadTickets(project);
    const target = resolveSelector(tickets, selector);
    const byId = new Map(tickets.map((ticket) => [ticket.id, ticket] as const));
    let after = patch.after;
    if (after !== undefined && after !== null) {
      const dependency = resolveAfter(tickets, after);
      if (dependency.status === "closed" || dependency.status === "cancelled")
        fail(`after references unavailable ticket: ${dependency.id}`);
      if (createsCycle(target.id, dependency.id, byId))
        fail(`setting after would create a cycle: ${target.id} -> ${dependency.id}`);
      after = dependency.id;
    }
    const nextStatus = linkedStatus(target, { ...patch, after });
    const targetParts = splitFrontmatter(target.content);
    const targetContent = `${mergeFrontmatter(targetParts.frontmatter, { status: nextStatus, after })}${targetParts.rest}`;
    const changes: TransactionChange[] = [
      { path: target.path, oldContent: target.content, newContent: targetContent },
    ];
    if (patch.status === "closed") {
      for (const dependent of tickets) {
        if (dependent.status !== "blocked" || dependent.after !== target.id) continue;
        const parts = splitFrontmatter(dependent.content);
        changes.push({
          path: dependent.path,
          oldContent: dependent.content,
          newContent: `${mergeFrontmatter(parts.frontmatter, { status: "open" })}${parts.rest}`,
        });
      }
    }
    await applyChanges(dir, changes);
    return {
      ...target,
      status: nextStatus,
      after: after === undefined ? target.after : after,
      content: targetContent,
    };
  });
  if (flags.json) return output(ticketJson(updated, false));
  console.log(
    `updated ${updated.id}\nstatus: ${updated.status}\nafter: ${updated.after ?? "-"}\npath: ${updated.path}`,
  );
}

async function editCommand(positional: string[], flags: Flags): Promise<void> {
  if (positional.length < 2 || positional.length > 3) usageFail();
  const [selector, old, replacement] =
    positional.length === 2
      ? [undefined, positional[0]!, positional[1]!]
      : [positional[0]!, positional[1]!, positional[2]!];
  if (!old || replacement === undefined) usageFail();
  const project = await resolveProject(flags);
  const updated = await withProjectWrite(project, async (dir) => {
    const target = resolveSelector(await loadTickets(project), selector);
    let matches = 0;
    let cursor = target.body.indexOf(old);
    while (cursor >= 0) {
      matches++;
      cursor = target.body.indexOf(old, cursor + old.length);
    }
    if (matches !== 1)
      fail(
        `${target.id}: "${old}" appears ${matches} times in the body\nCurrent body:\n${target.body}`,
      );
    const body = target.body.replace(old, () => replacement);
    const { frontmatter } = splitFrontmatter(target.content);
    const content = `${frontmatter}\n---\n${body}`;
    await applyChanges(dir, [
      { path: target.path, oldContent: target.content, newContent: content },
    ]);
    return { ...target, body, content, title: body.match(/^# (.+)$/m)?.[1]?.trim() ?? target.id };
  });
  if (flags.json) output(ticketJson(updated, false));
  else
    console.log(
      `updated ${updated.id}\nstatus: ${updated.status}\nafter: ${updated.after ?? "-"}\npath: ${updated.path}`,
    );
}

function findCycles(tickets: Ticket[]): string[][] {
  const byId = new Map(tickets.map((ticket) => [ticket.id, ticket] as const));
  const state = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const seen = new Set<string>();
  const visit = (id: string): void => {
    const visited = state.get(id) ?? 0;
    if (visited === 2) return;
    if (visited === 1) {
      const cycle = stack.slice(stack.indexOf(id));
      const key = [...cycle].sort().join("|");
      if (!seen.has(key)) {
        seen.add(key);
        cycles.push(cycle);
      }
      return;
    }
    state.set(id, 1);
    stack.push(id);
    const after = byId.get(id)?.after;
    if (after !== null && after !== undefined && byId.has(after)) visit(after);
    stack.pop();
    state.set(id, 2);
  };
  for (const ticket of tickets) visit(ticket.id);
  return cycles;
}

async function checkCommand(flags: Flags): Promise<void> {
  const projects = flags.all ? await allProjects() : [await resolveProject(flags)];
  const issues: Issue[] = [];
  for (const project of projects) {
    const tickets = await loadTickets(project, issues);
    const byId = new Map(tickets.map((ticket) => [ticket.id, ticket] as const));
    for (const ticket of tickets) {
      if (ticket.after !== null && !byId.has(ticket.after)) {
        issues.push({
          file: relative(storeRoot(), ticket.path),
          kind: "missing-after",
          detail: `after references missing ticket: ${ticket.after}`,
        });
      }
    }
    for (const cycle of findCycles(tickets)) {
      const head = byId.get(cycle[0]!)!;
      issues.push({
        file: relative(storeRoot(), head.path),
        kind: "after-cycle",
        detail: `after cycle: ${cycle.join(" -> ")}`,
      });
    }
  }
  if (flags.json) output(issues);
  else if (issues.length === 0) console.log("ok");
  else for (const issue of issues) console.log(`${issue.file}: ${issue.kind}: ${issue.detail}`);
  if (issues.length > 0) process.exitCode = 1;
}

function hasJsonFlag(argv: string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") return false;
    if (arg === "--json") return true;
  }
  return false;
}

async function main(): Promise<void> {
  const [command = "", ...argv] = process.argv.slice(2);
  if (command === "dispatch" && argv.length === 1 && argv[0] === "--help") {
    console.log(`usage: ${DISPATCH_USAGE}

start targets all projects by default.
status --json shows whether the dispatcher is running, its settings, and which projects are included.`);
    return;
  }
  if (command === "dispatch" || command === "__ticket_dispatch_worker") {
    const isWorker = command === "__ticket_dispatch_worker";
    const isWindowsWorker = isWorker && process.platform === "win32";
    const dispatchArgs = isWorker ? argv.slice(1) : argv;
    const parsed = isWindowsWorker
      ? { action: "start" as const, options: parseWindowsWorkerSettings(argv), error: undefined }
      : parseDispatchArgs(dispatchArgs);
    const dispatchError =
      parsed.error ??
      (isWorker && parsed.action !== "start" ? "not a dispatcher worker action" : undefined);
    if (dispatchError || !parsed.action)
      throw new TicketError(2, `${dispatchError}\nusage: ${DISPATCH_USAGE}`);

    switch (parsed.action) {
      case "status": {
        const [settings, projects] = await Promise.all([
          readDispatcherSettings(dispatchSocket()),
          allProjects({ allowMissing: true }),
        ]);
        output({
          running: settings !== undefined,
          ...settings,
          projects: projects.map((name) => ({
            name,
            included: settings === undefined ? null : includesProject(settings, name),
          })),
        });
        return;
      }
      case "stop":
        return stopDispatcher();
      case "one": {
        const project = validateProject(parsed.project!);
        const id = parsed.ticketId!;
        process.chdir(projectCwd(project));
        return dispatchOne({
          project,
          id,
          async validate() {
            const tickets = await loadTickets(project);
            const byId = new Map(tickets.map((entry) => [entry.id, entry]));
            const ticket = byId.get(id);
            if (!ticket) fail(`ticket not found: ${id}`);
            if (!isActionable(ticket, byId)) fail(`ticket is not actionable: ${id}`);
          },
        });
      }
    }

    const options = parsed.options!;
    for (const name of [...(options.include ?? []), ...(options.exclude ?? [])])
      validateProject(name);

    async function loadSnapshot() {
      const projects = (await allProjects()).filter((name) => includesProject(options, name));
      const snapshots = await Promise.all(
        projects.map(async (name) => {
          const tickets = await loadTickets(name);
          const byId = new Map(tickets.map((ticket) => [ticket.id, ticket] as const));
          return tickets.map((ticket) => ({
            id: `${name}/${ticket.id}`,
            status: ticket.status,
            actionable: isActionable(ticket, byId),
          }));
        }),
      );
      return snapshots.flat().sort((left, right) => {
        const leftId = left.id.slice(left.id.indexOf("/") + 1);
        const rightId = right.id.slice(right.id.indexOf("/") + 1);
        if (leftId !== rightId) return leftId < rightId ? -1 : 1;
        return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
      });
    }

    async function loadExcludedRunning(keys: Iterable<string>, snapshot: TicketSnapshot[]) {
      if (!options.include?.length && !options.exclude?.length) return [];
      const known = new Set(snapshot.map(({ id }) => id));
      const excludedTickets = await Promise.all(
        [...new Set(keys)].map(async (key) => {
          if (known.has(key)) return;
          const slash = key.indexOf("/");
          if (slash < 1) return;
          const project = key.slice(0, slash);
          const id = key.slice(slash + 1);
          if (!id || /[\\/\0]/.test(id)) return;
          const path = join(projectDir(project), `${id}.md`);
          let content: string;
          try {
            const flags =
              process.platform === "win32"
                ? constants.O_RDONLY
                : constants.O_RDONLY | constants.O_NONBLOCK;
            const file = await open(path, flags);
            try {
              if (!(await file.stat()).isFile()) return;
              content = await file.readFile("utf8");
            } finally {
              await file.close();
            }
          } catch {
            return;
          }
          if (!content.startsWith("---\n")) return;
          const end = content.indexOf("\n---\n", 4);
          if (end === -1) return;
          const statuses = [...content.slice(4, end).matchAll(/^status:[^\S\n]*(.*)$/gm)];
          if (statuses.length !== 1) return;
          return { id: key, status: statuses[0]![1]!.trim(), actionable: false };
        }),
      );
      return excludedTickets.filter((ticket) => ticket !== undefined);
    }

    if (isWorker) {
      if (!isWindowsWorker && argv[0] !== "")
        throw new TicketError(2, "Invalid dispatcher worker scope");
      return dispatchWorker(options, loadSnapshot, loadExcludedRunning);
    }
    return startDispatcher({
      loadSnapshot,
      options,
      command: workerCommand(import.meta.path, dispatchArgs, options),
    });
  }
  const { flags, positional } = parseArgs(argv, command);
  switch (command) {
    case "list":
      return listCommand(positional, flags);
    case "stats":
      return statsCommand(positional, flags);
    case "show":
      return showCommand(positional, flags);
    case "create":
      return createCommand(positional, flags);
    case "set":
      return setCommand(positional, flags);
    case "edit":
      return editCommand(positional, flags);
    case "check":
      return checkCommand(flags);
    default:
      return usageFail();
  }
}

try {
  await main();
} catch (error) {
  const failure =
    error instanceof TicketError
      ? error
      : new TicketError(1, `I/O error: ${(error as Error).message}`);
  const jsonMode =
    (process.argv[2] !== "dispatch" || process.argv[3] === "status") &&
    hasJsonFlag(process.argv.slice(2));
  const errorMessage = jsonMode ? failure.message.replace(/\r?\n/g, "\\n") : failure.message;
  if (jsonMode) output({ error: errorMessage });
  console.error(errorMessage);
  process.exitCode = failure.code;
}
