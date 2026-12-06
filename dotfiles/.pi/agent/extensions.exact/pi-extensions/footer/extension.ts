import type {
  ContextUsage,
  ExtensionAPI,
  ExtensionContext,
  ReadonlyFooterDataProvider,
  SessionEntry,
  Theme,
} from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { basename, relative, resolve, sep, isAbsolute, join } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { STARTUP_MODEL_EVENT, type StartupModelUpdate } from "../agents/startup-model";
import { AGENT_STATUS_EVENT, type AgentStatusUpdate } from "../agents/agent-status.ts";
import { cliExecutableName } from "../tools/cli.ts";

const MIN_LINE_PADDING = 2;
const MODEL_LABEL = "🧬 model: ";
const ASSIGNMENT_POLL_INTERVAL_MS = 5000;
const ASSIGNMENT_QUERY_TIMEOUT_MS = 5000;
const SESSION_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/i;
const TICKET_ID_PATTERN = /^[0-9]{8}-[0-9]{6}(?:[-._][A-Za-z0-9][A-Za-z0-9._-]*)?$/;
const TicketReferenceSchema = Type.Object({
  project: Type.String({ minLength: 1 }),
  id: Type.String({ minLength: 1 }),
});
const AssignmentSchema = Type.Object({
  worktrees: Type.Array(Type.String({ minLength: 1 })),
  ticket: Type.Union([TicketReferenceSchema, Type.Null()]),
});
const TicketStatusResponseSchema = Type.Object({
  id: Type.String(),
  status: Type.Union([
    Type.Literal("draft"),
    Type.Literal("open"),
    Type.Literal("blocked"),
    Type.Literal("locked"),
    Type.Literal("closed"),
    Type.Literal("cancelled"),
  ]),
});

const ModelIdentityText = Type.Refine(
  Type.String({ minLength: 1 }),
  (value) => !/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(value),
);
const StartupModelUpdateSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  model: Type.Optional(Type.Object({ provider: ModelIdentityText, id: ModelIdentityText })),
});
const AgentStatusUpdateSchema = Type.Object({
  sessionId: Type.String({ minLength: 1 }),
  text: Type.String({ minLength: 1 }),
});

type TicketReference = Static<typeof TicketReferenceSchema>;
type TicketStatus = Static<typeof TicketStatusResponseSchema>["status"];
type Assignments = {
  worktrees: string[];
  ticket: (TicketReference & { status?: TicketStatus }) | null;
};
type ModelIdentity = NonNullable<StartupModelUpdate["model"]>;

export interface FooterModel {
  provider: string;
  id: string;
  reasoning: boolean;
  contextWindow: number;
}

export interface FooterRenderData {
  cwd: string;
  home: string | undefined;
  branch: string | null;
  sessionId: string;
  contextUsage: ContextUsage | undefined;
  sessionCostUsd: number;
  model: FooterModel | undefined;
  startupModel?: ModelIdentity;
  agentStatus?: string;
  thinkingLevel: string | undefined;
  availableProviderCount: number;
  extensionStatuses: ReadonlyMap<string, string>;
  assignments?: Assignments;
}

export type FooterTheme = Pick<Theme, "fg">;

export function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
  if (!home) return cwd;

  const resolvedCwd = resolve(cwd);
  const resolvedHome = resolve(home);
  const relativeToHome = relative(resolvedHome, resolvedCwd);
  const isInsideHome =
    relativeToHome === "" ||
    (relativeToHome !== ".." &&
      !relativeToHome.startsWith(`..${sep}`) &&
      !isAbsolute(relativeToHome));

  if (!isInsideHome) return cwd;
  return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

export function sumSessionCostUsd(entries: readonly SessionEntry[]): number {
  let costUsd = 0;
  for (const entry of entries) {
    if (entry.type === "message") {
      const { message } = entry;
      if (message.role === "assistant" || message.role === "toolResult") {
        costUsd += message.usage?.cost.total ?? 0;
      }
    } else if (entry.type === "branch_summary" || entry.type === "compaction") {
      costUsd += entry.usage?.cost.total ?? 0;
    }
  }
  return costUsd;
}

function sanitizeStatusText(text: string): string {
  return text
    .replace(/[\r\n\t]/g, " ")
    .replace(/ +/g, " ")
    .trim();
}

function rightAlignedLine(left: string, right: string, width: number): string {
  const leftWidth = visibleWidth(left);
  const availableForRight = width - leftWidth - MIN_LINE_PADDING;
  if (availableForRight <= 0) return left;

  const availableRight = truncateToWidth(right, availableForRight, "");
  const padding = " ".repeat(
    Math.max(MIN_LINE_PADDING, width - leftWidth - visibleWidth(availableRight)),
  );
  return left + padding + availableRight;
}

function contextDisplay(
  contextUsage: FooterRenderData["contextUsage"],
  model: FooterModel | undefined,
): string {
  const contextWindow = formatTokens(contextUsage?.contextWindow ?? model?.contextWindow ?? 0);
  const percent = contextUsage?.percent ?? null;
  const usedTokens = contextUsage?.tokens ?? null;
  if (percent === null || usedTokens === null) return `Context ? / ${contextWindow}`;

  return `Context ${percent.toFixed(1)}% (${formatTokens(usedTokens)} / ${contextWindow})`;
}

function modelDisplay(
  model: ModelIdentity | undefined,
  thinkingLevel: string | undefined,
  availableProviderCount: number,
  availableWidth: number,
): string {
  if (!model) return `${MODEL_LABEL}no-model`;

  const modelName = thinkingLevel
    ? `${model.id}(${thinkingLevel === "off" ? "thinking off" : thinkingLevel})`
    : model.id;
  const withProvider = `${MODEL_LABEL}${model.provider}/${modelName}`;
  return availableProviderCount > 1 && visibleWidth(withProvider) <= availableWidth
    ? withProvider
    : MODEL_LABEL + modelName;
}

function buildModelLines(width: number, data: FooterRenderData, theme: FooterTheme): string[] {
  const context = contextDisplay(data.contextUsage, data.model);
  const contextAndCost = `${context} | Session $${data.sessionCostUsd.toFixed(3)}`;
  const contextLine = visibleWidth(contextAndCost) <= width ? contextAndCost : context;
  const left = truncateToWidth(theme.fg("dim", contextLine), width, theme.fg("dim", "..."));
  const model = data.startupModel ?? data.model;
  const isCurrentModel = model?.provider === data.model?.provider && model?.id === data.model?.id;
  const thinkingLevel =
    isCurrentModel && data.model?.reasoning ? data.thinkingLevel || "off" : undefined;
  const availableWidth = width - visibleWidth(left) - MIN_LINE_PADDING;
  const modelText = modelDisplay(model, thinkingLevel, data.availableProviderCount, availableWidth);
  const agentText = data.agentStatus ? escapeFooterText(data.agentStatus) : "";
  const combined = agentText ? `${agentText} │ ${modelText}` : modelText;
  if (visibleWidth(combined) <= availableWidth) {
    return [rightAlignedLine(left, theme.fg("dim", combined), width)];
  }

  const modelLine = rightAlignedLine(left, theme.fg("dim", modelText), width);
  if (!agentText) return [modelLine];
  const agentLine = truncateToWidth(agentText, width, "...");
  const padding = " ".repeat(width - visibleWidth(agentLine));
  return [modelLine, padding + theme.fg("dim", agentLine)];
}

export function buildFooterLines(
  width: number,
  data: FooterRenderData,
  theme: FooterTheme,
): string[] {
  const lines = buildSessionLines(width, data, theme);
  lines.push(...buildModelLines(width, data, theme));
  const statuses = [...data.extensionStatuses.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([, text]) => sanitizeStatusText(text))
    .join(" ");
  if (data.extensionStatuses.size > 0) {
    lines.push(theme.fg("dim", truncateToWidth(statuses, width, "...")));
  }
  return lines;
}

function buildSessionLines(width: number, data: FooterRenderData, theme: FooterTheme): string[] {
  const cwd = formatCwdForFooter(data.cwd, data.home);
  const location = data.branch ? `${cwd} (${data.branch})` : cwd;
  const session = `session: ${data.sessionId}`;
  const sessionFits = visibleWidth(location) + MIN_LINE_PADDING + visibleWidth(session) <= width;
  const ellipsis = theme.fg("dim", "...");
  function renderLine(line: string): string {
    return truncateToWidth(theme.fg("dim", line), width, ellipsis);
  }

  const sessionLine = renderLine(
    sessionFits ? rightAlignedLine(location, session, width) : session,
  );
  const padding = " ".repeat(width - visibleWidth(sessionLine));
  const lines = sessionFits ? [sessionLine] : [renderLine(location), padding + sessionLine];

  const fieldGap = " ".repeat(MIN_LINE_PADDING);
  let assignmentLine = "";
  for (const field of formatAssignmentFields(data.assignments)) {
    const combined = assignmentLine ? assignmentLine + fieldGap + field : field;
    if (assignmentLine && visibleWidth(combined) > width) {
      lines.push(renderLine(assignmentLine));
      assignmentLine = field;
    } else {
      assignmentLine = combined;
    }
  }
  if (assignmentLine) lines.push(renderLine(assignmentLine));
  return lines;
}

function escapeFooterText(text: string): string {
  return text.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (char) => {
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

function formatAssignmentFields(assignments: Assignments | undefined): string[] {
  if (!assignments) return [];

  const { worktrees, ticket } = assignments;
  const groups: string[] = [];
  if (worktrees.length > 0) {
    const names = worktrees.map((path) => escapeFooterText(basename(path) || path));
    groups.push(`worktree: ${names.join(", ")}`);
  }
  if (ticket) {
    const reference = escapeFooterText(`${ticket.project}/${ticket.id}`);
    const status = ticket.status ? ` (${ticket.status})` : "";
    groups.push(`ticket: ${reference}${status}`);
  }
  return groups;
}

async function loadAssignments(
  pi: ExtensionAPI,
  sessionId: string,
  cwd: string,
  signal: AbortSignal,
): Promise<Assignments | undefined> {
  const response = await queryAssignmentJson(pi, "pi-mux", ["metadata", sessionId], cwd, signal);
  if (signal.aborted || !Value.Check(AssignmentSchema, response)) return undefined;
  const { worktrees, ticket } = response;
  if (!worktrees.every((path) => isAbsolute(path) && !path.includes("\0"))) return undefined;
  return { worktrees, ticket: ticket ? { project: ticket.project, id: ticket.id } : null };
}

async function loadTicketStatus(
  pi: ExtensionAPI,
  { project, id }: TicketReference,
  cwd: string,
  signal: AbortSignal,
): Promise<TicketStatus | undefined> {
  const isProjectName =
    project !== "." && project !== ".." && !project.startsWith("-") && !/[/\\\0]/.test(project);
  const isTicketId = id.length <= 252 && TICKET_ID_PATTERN.test(id);
  if (!isProjectName || !isTicketId) return undefined;

  const executable = join(homedir(), ".agents", "cli", cliExecutableName("ticket"));
  const args = ["show", id, "--project", project, "--json"];
  const response = await queryAssignmentJson(pi, executable, args, cwd, signal);
  if (Value.Check(TicketStatusResponseSchema, response) && response.id === id)
    return response.status;
  return undefined;
}

async function queryAssignmentJson(
  pi: ExtensionAPI,
  command: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<unknown> {
  try {
    const result = await pi.exec(command, args, {
      cwd,
      signal,
      timeout: ASSIGNMENT_QUERY_TIMEOUT_MS,
    });
    if (result.code !== 0 || result.killed || ("truncated" in result && result.truncated === true))
      return undefined;
    return JSON.parse(result.stdout);
  } catch {
    return undefined;
  }
}

function getSessionEntryCount(
  sessionManager: ExtensionContext["sessionManager"],
): number | undefined {
  if (!("getEntryCount" in sessionManager) || typeof sessionManager.getEntryCount !== "function")
    return undefined;
  const count: unknown = sessionManager.getEntryCount();
  return typeof count === "number" ? count : undefined;
}

function getFooterRenderData(
  ctx: ExtensionContext,
  footerData: ReadonlyFooterDataProvider,
  sessionCostUsd: number,
): FooterRenderData {
  const model = ctx.model;
  return {
    cwd: ctx.sessionManager.getCwd(),
    home: process.env.HOME || process.env.USERPROFILE,
    branch: footerData.getGitBranch(),
    sessionId: ctx.sessionManager.getSessionId(),
    contextUsage: ctx.getContextUsage(),
    sessionCostUsd,
    model: model
      ? {
          provider: model.provider,
          id: model.id,
          reasoning: model.reasoning,
          contextWindow: model.contextWindow,
        }
      : undefined,
    thinkingLevel: ctx.thinkingLevel,
    availableProviderCount: footerData.getAvailableProviderCount(),
    extensionStatuses: footerData.getExtensionStatuses(),
  };
}

export default function footerExtension(pi: ExtensionAPI): void {
  let beforeFirstStart: { update?: StartupModelUpdate } | undefined = {};
  let pendingAgentStatus: AgentStatusUpdate | undefined;
  let footer: ReturnType<typeof installFooter> | undefined;

  pi.events.on(AGENT_STATUS_EVENT, (status) => {
    if (!Value.Check(AgentStatusUpdateSchema, status)) return;
    if (!footer?.updateAgentStatus(status)) pendingAgentStatus = status;
  });

  pi.events.on(STARTUP_MODEL_EVENT, (update) => {
    if (!Value.Check(StartupModelUpdateSchema, update)) return;
    if (beforeFirstStart) beforeFirstStart.update = update;
    else footer?.updateStartupModel(update);
  });

  pi.on("session_start", (_event, ctx) => {
    footer?.stop();
    const pending = beforeFirstStart?.update;
    beforeFirstStart = undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const model = pending?.sessionId === sessionId ? pending?.model : undefined;
    const agentStatus =
      pendingAgentStatus?.sessionId === sessionId ? pendingAgentStatus.text : undefined;
    pendingAgentStatus = undefined;
    footer = ctx.mode === "tui" ? installFooter(pi, ctx, model, agentStatus) : undefined;
  });

  pi.on("session_shutdown", () => {
    footer?.stop();
    footer = undefined;
    beforeFirstStart = undefined;
    pendingAgentStatus = undefined;
  });
}

function installFooter(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  initialStartupModel: ModelIdentity | undefined,
  initialAgentStatus: string | undefined,
) {
  const sessionId = ctx.sessionManager.getSessionId();
  const controller = new AbortController();
  let assignments: Assignments | undefined;
  let startupModel = initialStartupModel;
  let agentStatus = initialAgentStatus;
  let requestRender: (() => void) | undefined;
  let assignmentsInFlight = false;
  let ticketStatusInFlight = false;
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  ctx.ui.setFooter((tui, theme, footerData) => {
    let cachedCost: { sessionId: string; entryCount: number | undefined; usd: number } | undefined;
    requestRender = () => tui.requestRender();
    const unsubscribe = footerData.onBranchChange(requestRender);
    return {
      dispose() {
        stop();
        unsubscribe();
      },
      invalidate() {},
      render(width) {
        const { sessionManager } = ctx;
        const currentSessionId = sessionManager.getSessionId();
        const entryCount = getSessionEntryCount(sessionManager);
        if (
          entryCount === undefined ||
          cachedCost?.sessionId !== currentSessionId ||
          cachedCost.entryCount !== entryCount
        ) {
          cachedCost = {
            sessionId: currentSessionId,
            entryCount,
            usd: sumSessionCostUsd(sessionManager.getEntries()),
          };
        }
        const footer = getFooterRenderData(ctx, footerData, cachedCost.usd);
        if (footer.sessionId === sessionId) {
          footer.assignments = assignments;
          footer.startupModel = startupModel;
          footer.agentStatus = agentStatus;
        }
        return buildFooterLines(width, footer, theme);
      },
    };
  });

  if (ctx.sessionManager.getSessionFile() && SESSION_ID_PATTERN.test(sessionId)) {
    void refresh();
    pollTimer = setInterval(() => void refresh(), ASSIGNMENT_POLL_INTERVAL_MS);
  }
  return { stop, updateStartupModel, updateAgentStatus };

  function updateAgentStatus(status: AgentStatusUpdate): boolean {
    if (status.sessionId !== sessionId || !isCurrentSession()) return false;
    agentStatus = status.text;
    requestRender?.();
    return true;
  }

  function stop(): void {
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollTimer = undefined;
    controller.abort();
    startupModel = undefined;
    requestRender = undefined;
  }

  function updateStartupModel(update: StartupModelUpdate): void {
    if (controller.signal.aborted || update.sessionId !== sessionId) return;
    if (ctx.sessionManager.getSessionId() !== sessionId) return;
    const next = update.model;
    if (startupModel?.provider === next?.provider && startupModel?.id === next?.id) return;
    startupModel = next;
    requestRender?.();
  }

  async function refresh(): Promise<void> {
    if (assignmentsInFlight || controller.signal.aborted) return;
    assignmentsInFlight = true;
    try {
      const next = await loadAssignments(pi, sessionId, ctx.cwd, controller.signal);
      if (!next || !isCurrentSession()) return;

      const previousTicket = assignments?.ticket;
      const sameTicket =
        previousTicket &&
        next.ticket?.id === previousTicket.id &&
        next.ticket.project === previousTicket.project;
      const ticket = sameTicket ? previousTicket : next.ticket;
      updateAssignments({ worktrees: next.worktrees, ticket });
      if (ticket && !ticketStatusInFlight) void refreshTicketStatus(ticket);
    } finally {
      assignmentsInFlight = false;
    }
  }

  async function refreshTicketStatus(ticket: TicketReference): Promise<void> {
    ticketStatusInFlight = true;
    try {
      const status = await loadTicketStatus(pi, ticket, ctx.cwd, controller.signal);
      if (!isCurrentSession() || assignments?.ticket !== ticket) return;
      updateAssignments({ worktrees: assignments.worktrees, ticket: { ...ticket, status } });
    } finally {
      ticketStatusInFlight = false;
    }
  }

  function isCurrentSession(): boolean {
    return !controller.signal.aborted && ctx.sessionManager.getSessionId() === sessionId;
  }

  function updateAssignments(next: Assignments): void {
    const previousFields = formatAssignmentFields(assignments).join("\n");
    assignments = next;
    if (formatAssignmentFields(next).join("\n") !== previousFields) requestRender?.();
  }
}
