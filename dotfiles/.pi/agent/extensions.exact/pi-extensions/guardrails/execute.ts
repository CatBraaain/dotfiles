import type {
  AgentToolResult,
  ExtensionContext,
  ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import {
  Guardrail,
  writeApprovalNote,
  type GuardrailsApproval,
  type PathApproval,
  type ToolContext,
} from "./guardrail.ts";
import type { WorkerPool } from "./worker-pool.ts";
import type { ExecutorDescriptor, ToolName, ToolSession } from "./config.ts";

export async function executeGuardedTool(
  guardrail: Guardrail,
  pool: Pick<WorkerPool, "runTool">,
  cwd: string,
  request: GuardedToolRequest,
  approvalMode: GuardrailsApproval = "interactive",
): Promise<AgentToolResult<unknown>> {
  request.signal?.throwIfAborted();
  const { toolName, signal, onUpdate } = request;
  const context =
    approvalMode === "disabled"
      ? { ...request.context, hasUI: false, ui: undefined }
      : request.context;
  if (!SUPPORTED_TOOLS.has(toolName)) throw new Error(`Unsupported guarded tool: ${toolName}`);
  const params =
    toolName === "bash"
      ? request.params
      : {
          ...request.params,
          path: guardrail.resolveToolPath((request.params.path as string | undefined) ?? ".", cwd),
        };
  let approval: PathApproval | undefined;
  let commandApproved = false;
  if (toolName === "bash") {
    commandApproved = await guardrail.authorizeCommand(
      params.command as string,
      context,
      approvalMode,
    );
  } else {
    const path = params.path as string;
    if (toolName !== "write") await guardrail.authorizePath("read", path, context, signal);
    if (toolName === "write" || toolName === "edit") {
      approval = await guardrail.authorizePath("write", path, context, signal);
    }
  }
  signal?.throwIfAborted();
  const isBash = toolName === "bash";
  const result = await pool.runTool(toolName as ToolName, params, {
    mode: isBash ? "bash" : "fs",
    executor: request.executor,
    signal,
    session: isBash ? sessionFromContext(context) : undefined,
    onStderrLine:
      isBash && onUpdate
        ? (line) => onUpdate({ content: [{ type: "text", text: line }], details: {} })
        : undefined,
  });
  const notes: string[] = [];
  if (isBash) {
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    if (text.includes("Read-only file system")) {
      notes.push(approvalMode === "disabled" ? EROFS_HINT : `${EROFS_HINT} ${EROFS_APPROVAL_HINT}`);
    }
    if (commandApproved) notes.push(COMMAND_APPROVAL_NOTE);
  }
  if (approval) notes.push(writeApprovalNote(approval));
  if (notes.length === 0) return result;
  return {
    ...result,
    content: [...result.content, ...notes.map((text) => ({ type: "text" as const, text }))],
  };
}

export type GuardedToolContext = Pick<ExtensionContext, "hasUI" | "model" | "thinkingLevel"> & {
  mode?: ExtensionContext["mode"];
  ui?: ToolContext["ui"];
  executeTool?: ExtensionToolContext["executeTool"];
  sessionManager?: Pick<ExtensionContext["sessionManager"], "getSessionId" | "getSessionFile">;
};

export type GuardedToolRequest = {
  id: string;
  toolName: string;
  params: Record<string, unknown>;
  executor: ExecutorDescriptor;
  signal?: AbortSignal;
  onUpdate?: (result: AgentToolResult<unknown>) => void;
  context: GuardedToolContext;
};

const SUPPORTED_TOOLS = new Set(["read", "write", "edit", "grep", "find", "ls", "bash"]);
const COMMAND_APPROVAL_NOTE = "User approved this command via confirmation.";
const EROFS_HINT = "Sandbox blocked this write. Do not rewrite the command and retry with bash.";
const EROFS_APPROVAL_HINT =
  "Request access with ask_permission only when the target's effective write action is ask or unset and it is not a credentials path; explicit deny cannot be granted. Approval updates Guardrails write permissions for the approved scope for all tools using those permissions; explicit deny and credentials remain protected.";

function sessionFromContext(context: GuardedToolContext): ToolSession {
  return {
    sessionId: context?.sessionManager?.getSessionId?.(),
    sessionFile: context?.sessionManager?.getSessionFile?.(),
    provider: context?.model?.provider,
    modelId: context?.model?.id,
    reasoningLevel: context?.thinkingLevel,
  };
}
