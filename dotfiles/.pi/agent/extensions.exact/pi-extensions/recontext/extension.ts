import type {
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { Type } from "typebox";
import { showAgentApproval, type ApprovalField } from "../agents/agent-approval.ts";
import { requestClassChange } from "../agents/class-change.ts";
import { requestMaxHandoff } from "../agents/max-handoff.ts";
import { isRunInputBlocked, requestRunRestart } from "../run/restart.ts";
import { registerManualCompaction } from "./manual-compaction.ts";
import {
  captureContextBranch,
  createReplacement,
  HANDOFF_COUNTER_STATE as STATE_TYPE,
  isCurrentContextBranch,
  REPLACEMENT_STATE,
  replacementCommitDraft,
  pendingProjection,
  projectPendingMessages,
  replacementEdits,
  type ReplacementProjection,
} from "./projection.ts";
import { installProviderGates, type ProviderGates } from "./provider-gate.ts";

const STATE_VERSION = 1;
const AUTO_HANDOFF_LIMIT = 2;
const HANDOFF_OPTION = "Yes, recontext";
const STAY_OPTION = "No, stay (reason next)";
const REASON_LABEL = "Reason";
const PROMPT_LABEL = "Prompt for the next agent";
const PREPARATION_WIDGET = "recontext-preparation";
const RECONTEXT_LOADED_KEY = Symbol.for("dotfiles.recontext.loaded.v1");
const SESSION_CHANGED_NOTICE =
  "recontext: session changed while waiting; keeping the current context";

export interface HandoffPayload {
  reason: string;
  handoff: string;
  class: string | undefined;
  mode?: "max";
}

export default function recontextExtension(pi: ExtensionAPI): void {
  const shared = globalThis as typeof globalThis & { [RECONTEXT_LOADED_KEY]?: boolean };
  shared[RECONTEXT_LOADED_KEY] = true;
  const pendingRequests = new Map<string, HandoffPayload>();
  let currentContext: ExtensionContext;
  let gates: ProviderGates | undefined;
  let widgetGates: ProviderGates | undefined;
  pi.on("session_start", (_event, ctx) => {
    currentContext = ctx;
    gates?.close();
    gates = installProviderGates(pi, () => currentContext);
  });
  registerManualCompaction(pi, () => gates);
  pi.on("session_shutdown", (_event, ctx) => {
    delete shared[RECONTEXT_LOADED_KEY];
    const closingGates = gates;
    gates = undefined;
    if (closingGates) clearPreparationWidget(closingGates, ctx);
    closingGates?.close();
  });
  pi.on("resources_discover", (_event, ctx) => {
    if (ctx.mode === "print" || ctx.mode === "json") return;
    const preparingGates = gates;
    if (!preparingGates) return;
    let started = false;
    function prepareInBackground(): void {
      if (!preparingGates || started || gates !== preparingGates) return;
      started = true;
      void preparingGates.ensure().then(
        () => clearPreparationWidget(preparingGates, ctx),
        (error) => {
          if (gates !== preparingGates) return;
          clearPreparationWidget(preparingGates, ctx);
          ctx.ui.notify(`recontext extension: ${errorMessage(error)}`, "error");
        },
      );
    }
    if (ctx.mode === "tui") {
      widgetGates = preparingGates;
      ctx.ui.setWidget(PREPARATION_WIDGET, () => ({
        render() {
          prepareInBackground();
          return [];
        },
        invalidate() {},
      }));
    } else prepareInBackground();
  });
  pi.on("before_agent_start", async (_event, ctx) => {
    await ensureGates(ctx);
  });
  pi.on("session_before_compact", async (_event, ctx) => {
    if (!(await ensureGates(ctx))) return { cancel: true };
  });
  pi.on("session_before_tree", async (_event, ctx) => {
    if (!(await ensureGates(ctx))) return { cancel: true };
  });
  pi.on("turn_start", async (_event, ctx) => {
    await ensureGates(ctx);
    pendingRequests.clear();
  });
  pi.on("context", async (event, ctx) => {
    if (!(await ensureGates(ctx))) return;
    return { messages: projectPendingMessages(event.messages, ctx.sessionManager) };
  });
  pi.on("cache_warming_decision", async (_event, ctx) => {
    if (!(await ensureGates(ctx)) || gates?.isBusy()) return { action: "stop" };
  });
  pi.on("agent_before_settle", (event, ctx) => {
    const pending = pendingProjection(ctx.sessionManager, event.context.contextEntries);
    if (pending.drafts.length) return { entries: [...event.entries, ...pending.drafts] };
  });
  pi.on("input", (event) => {
    if (event.source !== "extension" && !isRunInputBlocked(pi.events)) {
      pi.appendEntry(STATE_TYPE, counterState(0));
    }
  });

  pi.registerTool({
    name: "recontext",
    label: "Recontext",
    description:
      "まとまった次の作業フェーズを始める前に、コンテキストのリセットが必要な場合にだけ使う。" +
      " 通常の完了報告、ユーザーの判断、worktree の finish・discard の承認には使わない。承認のみが残る場合は Ready または Waiting と報告し、通常の質問で確認する。" +
      " 元の履歴はこのセッションに保持し、LLM による要約を挟まず、モデルのコンテキストを `handoff` で置き換える。" +
      " 3回目の置き換え、または Max モードへの切り替えには承認が必要。ツールがターンの境目で承認を求めるため、事前にユーザーへ承認を求めない。",
    promptGuidelines: [
      "`recontext` を使うのは main agent だけ。まとまった次の作業フェーズに入るときは、最初の作業ツールの呼び出しや委譲の前に切替の要否を判断する。" +
        " 判断する節目は、調査・設計から実装へ移るとき、実装から検証・収束へ移るとき、方針転換や論点切替で旧案が不要になったとき、対応するタスクが変わったときの4つ。" +
        " その節目で、旧履歴の相当部分を外せて、決定事項・制約・根拠・再開地点を短い `handoff` に残せるなら、次が委譲か自前作業かに関わらず `recontext` を使う。" +
        " 同じフェーズ内の重い作業は `subagent` に分離し、増えた履歴を減らすときだけ `recontext` を使う。" +
        " 短い確認だけが残る場合、置き換える古い履歴がほとんどない場合、セッションの最初のユーザー入力への最終応答を返すまでは `recontext` を使わない。finish・discard の承認、ユーザーの判断、完了報告には使わず、`Ready` または `Waiting` として報告し、必要な確認は通常の質問で行う。" +
        " `handoff` には目的、確定した方針、spec と作業ファイルのパス、決定事項、完了した作業と検証、未決事項、完了条件を含める。" +
        " 切替後も main agent として続行する。承認が拒否された場合、現在の agent に `no(<reason>)` が届く。" +
        " Max モードへの切替時または3回目の置き換え時は、ツールがターンの終わりに承認を求める。この承認を事前にユーザーへ求めない。",
    ],
    parameters: Type.Object({
      reason: Type.String({ description: "コンテキストのリセットが必要な理由（空でない文字列）" }),
      handoff: Type.String({
        description: "次の作業フェーズに渡す自己完結したプロンプト（空でない文字列）",
      }),
      class: Type.Optional(
        Type.String({
          description:
            '次のフェーズで使う実効モデルクラス。例: "high"、"middle"、"low"。' +
            '設計・統合・複雑なデバッグなど難度の高い作業には "high"、通常の作業には "middle"、軽い定型作業には "low" を使う。' +
            "省略時は現在のクラスを維持する。",
        }),
      ),
      mode: Type.Optional(
        Type.Literal("max", {
          description:
            "Max モードで引き継ぎ、セッション中は維持する。省略時は現在のモードを維持する。",
        }),
      ),
    }),
    async execute(toolCallId, params) {
      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      const handoff = typeof params.handoff === "string" ? params.handoff.trim() : "";
      const requestedClass =
        params.class === undefined
          ? undefined
          : typeof params.class === "string"
            ? params.class.trim()
            : "";
      if (!reason || !handoff) {
        return {
          content: [{ type: "text", text: "Both reason and handoff must be non-empty strings." }],
          isError: true,
          details: undefined,
        };
      }
      if (params.class !== undefined && !requestedClass) {
        return {
          content: [{ type: "text", text: "class must be a non-empty string when provided." }],
          isError: true,
          details: undefined,
        };
      }
      if (params.mode !== undefined && params.mode !== "max") {
        return {
          content: [{ type: "text", text: 'mode must be "max" when provided.' }],
          isError: true,
          details: undefined,
        };
      }
      const details = {
        reason,
        handoff,
        ...(requestedClass === undefined ? {} : { class: requestedClass }),
        ...(params.mode === undefined ? {} : { mode: params.mode }),
      };
      pendingRequests.set(toolCallId, { ...details, class: requestedClass });
      return {
        content: [
          { type: "text", text: "Context replacement requested for the end of this turn." },
        ],
        details,
      };
    },
  });

  pi.on("turn_end", async (event, ctx) => {
    const pending = pendingProjection(
      ctx.sessionManager,
      event.context.contextEntries.length ? event.context.contextEntries : undefined,
    );
    const result = await applyManualHandoff(event, ctx, pending);
    return (
      result ??
      (pending.drafts.length ? { entries: [...event.entries, ...pending.drafts] } : undefined)
    );
  });

  function clearPreparationWidget(preparingGates: ProviderGates, ctx: ExtensionContext): void {
    if (widgetGates !== preparingGates) return;
    widgetGates = undefined;
    ctx.ui.setWidget(PREPARATION_WIDGET, undefined);
  }

  async function ensureGates(ctx: ExtensionContext): Promise<boolean> {
    currentContext = ctx;
    const currentGates = gates;
    try {
      if (!currentGates) throw new Error("recontext extension has stopped");
      await currentGates.ensure();
      return true;
    } catch (error) {
      ctx.abort();
      ctx.ui.notify(`recontext extension: ${errorMessage(error)}`, "error");
      return false;
    } finally {
      if (currentGates) clearPreparationWidget(currentGates, ctx);
    }
  }

  async function applyManualHandoff(
    event: TurnEndEvent,
    ctx: ExtensionContext,
    pending: ReplacementProjection,
  ): Promise<BoundaryResult | undefined> {
    const directRequests = event.toolResults.filter((result) => result.toolName === "recontext");
    const nestedRequests = event.toolResults.flatMap((result) =>
      (result.nestedCalls?.calls ?? []).flatMap((call) => {
        const payload = pendingRequests.get(call.id);
        return call.name === "recontext" && call.status === "ok" && payload
          ? [{ toolCallId: call.id, details: payload }]
          : [];
      }),
    );
    pendingRequests.clear();
    const requests = [...directRequests, ...nestedRequests];
    if (requests.length === 0) return;
    const unsafeTurn =
      requests.length !== 1 ||
      event.outcome !== "completed" ||
      ctx.signal?.aborted ||
      event.toolResults.some(
        (result) =>
          result.isError ||
          result.nestedCalls?.complete === false ||
          result.nestedCalls?.calls.some((call) => call.status !== "ok"),
      ) ||
      (event.message.role === "assistant" && event.message.stopReason !== "toolUse");
    if (unsafeTurn) return;

    const payload = requests[0]?.details;
    if (!isHandoffPayload(payload)) return;
    if (!ctx.hasUI) {
      ctx.ui.notify(
        "recontext: interactive UI is unavailable; keeping the current context",
        "error",
      );
      return;
    }

    const branch = ctx.sessionManager.getBranch();
    const requestId = `${event.messageEntryId}:${requests[0]?.toolCallId}`;
    const alreadyApplied = branch.some((entry) => {
      const state =
        entry.type === "custom" && entry.customType === STATE_TYPE
          ? entry.data
          : entry.type === "compaction"
            ? entry.details
            : undefined;
      return isRecord(state) && state.type === STATE_TYPE && state.requestId === requestId;
    });
    if (alreadyApplied) return;
    let baseline = captureContextBranch(ctx.sessionManager);
    function isCurrentRequest(): boolean {
      if (ctx.signal?.aborted) return false;
      const contextChanged = !isCurrentContextBranch(ctx.sessionManager, baseline);
      if (contextChanged) {
        ctx.ui.notify(SESSION_CHANGED_NOTICE, "warning");
      }
      return !contextChanged;
    }
    const { reason, handoff } = payload;
    const count = readCounter(branch);
    const needsCycleApproval = count >= AUTO_HANDOFF_LIMIT;
    let approvedByUser = false;
    async function approveHandoff(changesMode: boolean): Promise<boolean> {
      if (!isCurrentRequest()) return false;
      if (!needsCycleApproval && !changesMode) return true;
      const title = "Recontext";
      const question = changesMode
        ? "Switch this session to Max mode and replace the model context? Max mode stays active after the handoff."
        : "Replace the model context in this session?";
      const cycleNotice =
        changesMode && needsCycleApproval ? "\n\nThe handoff limit also requires approval." : "";
      const fields: ApprovalField[] = [
        { label: REASON_LABEL, text: reason },
        { label: PROMPT_LABEL, text: handoff },
      ];
      const details = fields.map((field) => `${field.label}:\n${field.text}`).join("\n\n");
      const message = `${question}${cycleNotice}\n\n${details}`;
      const options = [HANDOFF_OPTION, STAY_OPTION];
      try {
        let approved: boolean;
        if (ctx.mode === "tui" && typeof ctx.ui.custom === "function") {
          approved =
            (await showAgentApproval(
              ctx.ui,
              `${title}\n${question}${cycleNotice}`,
              fields,
              options,
              ctx.signal,
            )) === HANDOFF_OPTION;
        } else if (ctx.ui.select) {
          approved = (await ctx.ui.select(`${title}\n\n${message}`, options)) === HANDOFF_OPTION;
        } else {
          approved = await ctx.ui.confirm(title, message);
        }
        if (!isCurrentRequest()) return false;
        if (!approved) {
          const denialReason = (
            await ctx.ui.input("Denied. Optional reason for the agent:")
          )?.trim();
          if (!isCurrentRequest()) return false;
          pi.sendUserMessage(`no(${denialReason ?? ""})`, { deliverAs: "followUp" });
          return false;
        }
        approvedByUser = true;
        return true;
      } catch (error) {
        ctx.ui.notify(`recontext: confirmation failed (${errorMessage(error)})`, "error");
        return false;
      }
    }
    function isOnRequestBranch(): boolean {
      return (
        ctx.sessionManager.getSessionId() === baseline.sessionId &&
        ctx.sessionManager.getBranch().some((entry) => entry.id === baseline.leafId)
      );
    }

    const previousModel = ctx.model;
    if (payload.mode === "max") {
      try {
        const result = await requestMaxHandoff(pi.events, {
          class: payload.class,
          context: ctx,
          approve: approveHandoff,
          isCurrent: isCurrentRequest,
          isOnRequestBranch,
        });
        if (result === "stopped" || ctx.signal?.aborted) return;
        if (result === "unavailable") {
          ctx.ui.notify(
            "recontext: Max mode or its model is unavailable; keeping the current context",
            "error",
          );
          return;
        }
      } catch (error) {
        ctx.ui.notify(`recontext: Max handoff failed (${errorMessage(error)})`, "error");
        return;
      }
    } else {
      if (!(await approveHandoff(false)) || !isCurrentRequest()) return;
      if (payload.class) {
        try {
          await requestClassChange(pi.events, {
            class: payload.class,
            context: ctx,
            source: "agent",
            preserveManualSelection: true,
            requiredAgent: "main",
          });
        } catch (error) {
          ctx.ui.notify(`recontext: class change failed (${errorMessage(error)})`, "error");
          return;
        }
      }
    }
    if (payload.mode || payload.class) {
      if (!isOnRequestBranch()) {
        ctx.ui.notify(SESSION_CHANGED_NOTICE, "warning");
        return;
      }
      baseline = captureContextBranch(ctx.sessionManager);
      if (!isCurrentRequest()) return;
    }
    const selectedModel = ctx.model;
    const modelChanged =
      (payload.mode !== undefined || payload.class !== undefined) &&
      (selectedModel?.provider !== previousModel?.provider ||
        selectedModel?.id !== previousModel?.id);
    try {
      const targets = new Set(
        pending.entries
          .filter((entry) => ctx.sessionManager.getEntry(entry.sourceEntry.id))
          .map((entry) => entry.sourceEntry.id),
      );
      const replacement = createReplacement(
        ctx.sessionManager,
        pending.entries,
        targets,
        payload.handoff,
      );
      const commit = replacementCommitDraft(replacement);
      const entries: NonNullable<BoundaryResult["entries"]> = [
        ...event.entries,
        ...pending.drafts,
        { type: "custom", customType: REPLACEMENT_STATE, data: replacement },
        ...replacementEdits(replacement),
        ...(replacement.anchorId === null
          ? [
              {
                type: "custom_message" as const,
                customType: "recontext-handoff",
                content: replacement.content,
                display: false,
              },
            ]
          : []),
        commit,
        {
          type: "custom",
          customType: STATE_TYPE,
          data: { ...counterState(approvedByUser ? 0 : count + 1), requestId },
        },
      ];
      if (modelChanged) {
        const accepted = requestRunRestart(pi.events, ctx, ({ sessionManager }) => {
          if (sessionManager.getSessionId() !== baseline.sessionId) return false;
          const activeBranch = sessionManager.getBranch();
          const baselineIndex = activeBranch.findIndex((entry) => entry.id === baseline.leafId);
          if (baselineIndex < 0) return false;
          const committedEntries = activeBranch.slice(baselineIndex + 1);
          const commitIndex = committedEntries.findIndex(
            (entry) =>
              entry.type === "custom" &&
              commit.type === "custom" &&
              entry.customType === commit.customType &&
              entry.data === commit.data,
          );
          if (commitIndex < 0) return false;
          const counter = committedEntries
            .slice(commitIndex + 1)
            .find(
              (entry) =>
                entry.type === "custom" &&
                entry.customType === STATE_TYPE &&
                isRecord(entry.data) &&
                entry.data.requestId === requestId,
            );
          return (
            !!counter && areEntriesSaved(sessionManager, committedEntries[commitIndex]!, counter)
          );
        });
        if (!accepted) {
          ctx.abort();
          ctx.ui.notify(
            "recontext: run restart is unavailable; handoff will not continue automatically",
            "error",
          );
        }
      }
      return { entries, continue: !modelChanged };
    } catch (error) {
      if (modelChanged && !ctx.signal?.aborted) ctx.abort();
      ctx.ui.notify(`recontext: replacement failed (${errorMessage(error)})`, "error");
      return;
    }
  }
}

function areEntriesSaved(
  manager: ExtensionContext["sessionManager"],
  ...entries: SessionEntry[]
): boolean {
  const file = manager.getSessionFile();
  if (!file) return true;
  try {
    const saved = readFileSync(file, "utf8");
    return entries.every((entry) => saved.includes(`\n${JSON.stringify(entry)}\n`));
  } catch {
    return false;
  }
}

function counterState(count: number) {
  return { type: STATE_TYPE, version: STATE_VERSION, count };
}

function readCounter(branch: SessionEntry[]): number {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    const state =
      entry.type === "custom" && entry.customType === STATE_TYPE
        ? entry.data
        : entry.type === "compaction"
          ? entry.details
          : undefined;
    const isCounterEntry = entry.type === "custom" && entry.customType === STATE_TYPE;
    if (!isCounterEntry && (!isRecord(state) || state.type !== STATE_TYPE)) continue;
    if (!isRecord(state)) return AUTO_HANDOFF_LIMIT;
    if (
      state.type !== STATE_TYPE ||
      state.version !== STATE_VERSION ||
      !Number.isInteger(state.count) ||
      typeof state.count !== "number" ||
      state.count < 0 ||
      state.count > AUTO_HANDOFF_LIMIT
    ) {
      return AUTO_HANDOFF_LIMIT;
    }
    return state.count;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function isHandoffPayload(value: unknown): value is HandoffPayload {
  return (
    isRecord(value) &&
    typeof value.reason === "string" &&
    value.reason.trim().length > 0 &&
    typeof value.handoff === "string" &&
    value.handoff.trim().length > 0 &&
    (value.class === undefined ||
      (typeof value.class === "string" && value.class.trim().length > 0)) &&
    (value.mode === undefined || value.mode === "max")
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
