import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { showAgentApproval, type ApprovalField } from "../agents/agent-approval.ts";
import { showCommandApproval } from "../guardrails/command-approval-dialog.ts";

export type { ApprovalField } from "../agents/agent-approval.ts";

export type ApprovalPlacement = "inline" | "overlay";

export type ApprovalRequest = {
  question: string;
  details: string;
  fields?: ApprovalField[];
  options: string[];
  placement: ApprovalPlacement;
  signal?: AbortSignal;
};

type ApprovalContext = {
  ui?: Partial<
    Pick<
      ExtensionUIContext,
      "custom" | "select" | "confirm" | "getToolsExpanded" | "setToolsExpanded"
    >
  >;
  mode?: ExtensionContext["mode"];
};

export async function showApproval(
  context: ApprovalContext,
  request: ApprovalRequest,
): Promise<string | undefined> {
  const { question, details, fields = [], options, placement, signal } = request;
  signal?.throwIfAborted();
  const { custom, select, confirm, getToolsExpanded, setToolsExpanded } = context.ui ?? {};
  if (context.mode === "tui" && custom) {
    return placement === "overlay"
      ? showAgentApproval({ custom }, question, fields, options, signal)
      : showCommandApproval(
          { custom, getToolsExpanded, setToolsExpanded },
          question,
          details,
          options,
        );
  }
  if (select) return select(details ? `${question}\n${details}` : question, options, { signal });
  if (confirm) return (await confirm(question, details, { signal })) ? options[0] : undefined;
  throw new Error("Approval requires a selection or confirmation dialog");
}
