import { resolve } from "node:path";
import type {
  AgentToolResult,
  ExtensionAPI,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { quote } from "shell-quote";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { PARENT_PI_ENV_KEYS } from "../pi-mux-bridge/shared.ts";
import { resultText } from "../shared/tool-text.ts";
import { buildWindowsCliInvocation } from "../tools/cli.ts";
import { showAgentApproval, type ApprovalField } from "./agent-approval.ts";

type BashResponse = Awaited<ReturnType<ExtensionToolContext["executeTool"]>>;

const MAIN_AGENT_NAME = "main";

const CREATE_QUESTION = "Allow creating a new main-agent session?";
const SEND_QUESTION = "Allow sending a message to another session?";
const ALLOW_ONCE = "Allow once";
const DENY_OPTION_LABEL = "No, deny (reason next)";
const GROUP_ENTRY = "agents.group";
const SESSION_ID = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]*[a-zA-Z0-9])?$/;
const membership = Type.Object({
  sessionId: Type.String(),
  groupId: Type.String({ pattern: SESSION_ID.source }),
});
const parameters = Type.Object(
  {
    message: Type.String({
      description:
        "Text delivered to the target session. Without session-id it becomes the initial prompt of a new session.",
    }),
    "session-id": Type.Optional(
      Type.String({
        description: "Session ID to send the message to. Omit to create a new main-agent session.",
      }),
    ),
    "same-group": Type.Optional(
      Type.Boolean({
        description:
          "Create a peer in the current session's group. False or omitted creates an independent session. Only valid without session-id.",
      }),
    ),
    wait: Type.Optional(
      Type.Number({
        description:
          "Seconds to wait until the recipient consumes the message. Only valid with session-id.",
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        description:
          "Working directory of the new session. Only valid without session-id. Relative paths resolve from the current working directory, which is also the default.",
      }),
    ),
    mode: Type.Optional(
      Type.Literal("max", {
        description:
          "Initial mode of the new session. Only valid without session-id, and only when the current session is in max mode.",
      }),
    ),
  },
  { additionalProperties: false },
);

export type AgentInput = Static<typeof parameters>;

const outputSchema = Type.Object({
  status: Type.Union([
    Type.Literal("created"),
    Type.Literal("delivered"),
    Type.Literal("denied"),
    Type.Literal("error"),
  ]),
  error: Type.Optional(Type.String()),
});

type CreateAction = {
  kind: "create";
  message: string;
  cwd: string;
  cwdSpecified: boolean;
  sameGroup?: boolean;
  mode?: "max";
};
type SendAction = { kind: "send"; sessionId: string; message: string; wait?: number };
type AgentAction = CreateAction | SendAction;

export function validateInput(input: AgentInput): string | undefined {
  if (input.message.trim() === "") return "agent message must not be empty";
  if (input.message.includes("\0")) return "agent message cannot contain NUL";
  const sessionId = input["session-id"];
  const mode: unknown = input.mode;
  if (mode !== undefined && mode !== "max") return 'agent mode must be "max"';
  if (sessionId !== undefined) {
    if (sessionId.trim() === "") return "agent session-id must not be empty";
    if (sessionId.includes("\0")) return "agent session-id cannot contain NUL";
    if (input["same-group"] !== undefined)
      return "agent same-group is only valid when creating a session";
    if (input.cwd !== undefined) return "agent cwd is only valid when creating a session";
    if (mode !== undefined) return "agent mode is only valid when creating a session";
  } else if (input.wait !== undefined) {
    return "agent wait is only valid with session-id";
  }
  if (input.cwd?.includes("\0")) return "agent cwd cannot contain NUL";
  if (input.wait !== undefined && (!Number.isInteger(input.wait) || input.wait <= 0))
    return "agent wait must be a positive integer number of seconds";
  if (!Value.Check(parameters, input)) return "Invalid agent parameters";
  return undefined;
}

function toAction(input: AgentInput, sessionCwd: string): AgentAction {
  const sessionId = input["session-id"];
  if (sessionId !== undefined)
    return { kind: "send", sessionId, message: input.message, wait: input.wait };
  return {
    kind: "create",
    message: input.message,
    cwd: resolve(sessionCwd, input.cwd ?? "."),
    cwdSpecified: input.cwd !== undefined,
    sameGroup: input["same-group"],
    ...(input.mode === undefined ? {} : { mode: input.mode }),
  };
}

export function buildCreateCommand(
  input: { message: string; cwd: string; mode?: "max"; groupId?: string },
  platform = process.platform,
): string {
  const clearParent = `unset ${PARENT_PI_ENV_KEYS.join(" ")}`;
  const args = [
    "new",
    "--detached",
    "--cwd",
    input.cwd,
    ...(input.groupId === undefined ? [] : ["--group-id", input.groupId]),
    ...(input.mode === "max" ? ["--max"] : []),
    input.message,
  ];
  if (platform === "win32")
    return `${clearParent} && ${buildWindowsCliInvocation("pi-mux.exe", args)}`;
  const piScript = [clearParent, `exec ${quote(["pi-mux", ...args])}`].join("\n");
  return quote(["bash", "-lc", piScript]);
}

export function buildSendCommand(
  input: { sessionId: string; message: string; wait?: number },
  platform = process.platform,
): string {
  const cliArguments = [
    "send",
    ...(input.wait === undefined ? [] : ["--wait", String(input.wait)]),
    input.sessionId,
    input.message,
  ];
  if (platform === "win32") return buildWindowsCliInvocation("pi-mux.exe", cliArguments);
  return quote(["bash", "-lc", `exec ${quote(["pi-mux", ...cliArguments])}`]);
}

function deniedResult(message: string) {
  return {
    content: [{ type: "text" as const, text: message }],
    details: {},
    isError: true,
    structuredContent: { status: "denied" as const, error: message },
  };
}

function actionResult(
  action: AgentAction,
  outcome: BashResponse,
): AgentToolResult<{ bash: BashResponse["result"]; status: "created" | "delivered" | "error" }> {
  const bash = outcome.result;
  const envelope = bash.structuredContent as { exit_code?: number } | undefined;
  const text = resultText(bash);
  if (
    outcome.isError ||
    bash.isError ||
    (envelope?.exit_code !== undefined && envelope.exit_code !== 0) ||
    (action.kind === "create" &&
      !SESSION_ID.test(/^Pi session ([^\r\n]+)\r?$/m.exec(text)?.[1] ?? ""))
  ) {
    const error = `agent ${action.kind} failed:\n${text}`;
    return {
      content: [{ type: "text", text: error }],
      details: { bash, status: "error" },
      isError: true,
      structuredContent: { status: "error", error },
    };
  }
  const status = action.kind === "create" ? "created" : "delivered";
  const message =
    action.kind === "create"
      ? `${action.sameGroup ? "Created a main-agent session in the same group." : "Created an independent main-agent session."}\n${text}`
      : action.wait === undefined
        ? `Sent the message to session ${action.sessionId} without waiting for consumption.`
        : `Session ${action.sessionId} consumed the message.`;
  return {
    content: [{ type: "text", text: message }],
    details: { bash, status },
    structuredContent: { status },
  };
}

function storedGroupId(ctx: ExtensionContext, sessionId: string): string | undefined {
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "custom" || entry.customType !== GROUP_ENTRY) continue;
    if (Value.Check(membership, entry.data) && entry.data.sessionId === sessionId)
      return entry.data.groupId;
  }
  return undefined;
}

function groupForPeer(ctx: ExtensionContext) {
  const sessionId = ctx.sessionManager.getSessionId();
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId))
    throw new Error("Invalid current session ID");
  return { sessionId, groupId: storedGroupId(ctx, sessionId) ?? sessionId };
}

async function requestApproval(
  context: ExtensionToolContext,
  action: AgentAction,
  signal: AbortSignal | undefined,
) {
  if (!context.hasUI || !context.ui) throw new Error("agent requires interactive approval");
  const isCreate = action.kind === "create";
  const question = isCreate ? CREATE_QUESTION : SEND_QUESTION;
  const fields: ApprovalField[] = isCreate
    ? [
        { label: "message", text: action.message },
        ...(action.cwdSpecified ? [{ label: "cwd", text: action.cwd }] : []),
        ...(action.mode === undefined ? [] : [{ label: "mode", text: action.mode }]),
        ...(action.sameGroup === undefined
          ? []
          : [{ label: "same-group", text: String(action.sameGroup) }]),
      ]
    : [
        { label: "message", text: action.message },
        { label: "session-id", text: action.sessionId },
        ...(action.wait === undefined ? [] : [{ label: "wait", text: `${action.wait} seconds` }]),
      ];
  const details = fields.map((field) => `${field.label}: ${field.text}`).join("\n");

  const options = [ALLOW_ONCE, DENY_OPTION_LABEL];
  let allowed: boolean;
  if (context.mode === "tui" && typeof context.ui.custom === "function") {
    allowed =
      (await showAgentApproval(context.ui, question, fields, options, signal)) === ALLOW_ONCE;
  } else if (typeof context.ui.select === "function") {
    allowed =
      (await context.ui.select(`${question}\n${details}`, options, { signal })) === ALLOW_ONCE;
  } else if (typeof context.ui.confirm === "function") {
    allowed = await context.ui.confirm(question, details, { signal });
  } else {
    throw new Error("agent requires interactive approval");
  }
  signal?.throwIfAborted();
  if (allowed) return;
  const reason = (
    await context.ui.input?.("Denied. Optional reason for the agent:", undefined, { signal })
  )?.trim();
  signal?.throwIfAborted();
  return deniedResult(reason ? `agent denied by user: ${reason}` : "agent denied by user");
}

export function registerAgentTool(pi: ExtensionAPI, currentMode: () => string): void {
  function recordGroup(ctx: ExtensionContext, sessionId: string, groupId: string): void {
    if (ctx.sessionManager.getSessionId() === sessionId && !storedGroupId(ctx, sessionId)) {
      pi.appendEntry(GROUP_ENTRY, { sessionId, groupId });
    }
  }

  pi.on("session_start", (event, ctx) => {
    const groupId = process.env.PI_AGENT_GROUP_ID;
    if (event.reason !== "startup" || !groupId || !SESSION_ID.test(groupId)) return;
    const sessionId = ctx.sessionManager.getSessionId();
    if (sessionId === process.env.PI_TMUX_SESSION_ID) recordGroup(ctx, sessionId, groupId);
  });

  const tool: ToolDefinition<typeof parameters> & { reachesTools(): string[] } = {
    name: "agent",
    label: "Agent",
    description:
      "エージェントのセッションにメッセージを送るか、新しいセッションを作成する。" +
      " `newagent` の依頼では `session-id` を省略し、独立した main エージェントの pi セッションを別の tmux ウィンドウで起動する。起動先には自動接続しない。" +
      " 初回の `message` には、新しいセッションで担当作業を実行するよう書く。ユーザーの承認を引用する場合も、`newagent` の使用やセッション起動の指示は転送しない。" +
      " 新規作成時に返すのはセッション情報のみ。完了を待ったり、新しいセッションと対話したり、結果を回収したりしない。" +
      " `session-id` を指定すると、稼働中のセッションにメッセージを送る。`wait` を指定すると、相手の pi がメッセージを取り込むまで待てる。" +
      " `mode` に `max` を指定すると、呼び出し元が max mode のときだけ、新しいセッションを max mode で起動できる。" +
      " `same-group: true` で呼び出し元と同じグループに作成する。作成・送信のどちらも毎回、対話形式の承認が必要。",
    parameters,
    prepareArguments(raw) {
      if (
        raw !== null &&
        typeof raw === "object" &&
        "same-group" in raw &&
        typeof raw["same-group"] !== "boolean"
      )
        throw new Error("agent same-group must be a boolean");
      return raw as AgentInput;
    },
    outputSchema,
    reachesTools() {
      return ["bash"];
    },
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      const validationError = validateInput(input);
      if (validationError !== undefined) throw new Error(validationError);
      if (process.env.PI_AGENT_NAME !== MAIN_AGENT_NAME)
        throw new Error(
          `agent is restricted to the main agent (current agent: ${process.env.PI_AGENT_NAME ?? "unknown"})`,
        );
      signal?.throwIfAborted();
      const action = toAction(input, ctx.cwd);
      if (action.kind === "create" && action.mode !== undefined && currentMode() !== "max")
        throw new Error('agent mode "max" requires the current session to be in max mode');

      const group = action.kind === "create" && action.sameGroup ? groupForPeer(ctx) : undefined;
      const denial = await requestApproval(ctx, action, signal);
      if (denial) return denial;

      signal?.throwIfAborted();
      const command =
        action.kind === "create"
          ? buildCreateCommand({ ...action, groupId: group?.groupId })
          : buildSendCommand(action);
      const bash = await ctx.executeTool("bash", { command }, { signal });
      const result = actionResult(action, signal?.aborted ? { ...bash, isError: true } : bash);
      if (result.details.status === "created" && group) {
        recordGroup(ctx, group.sessionId, group.groupId);
      }
      return result;
    },
  };
  pi.registerTool(tool);
}
