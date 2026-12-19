import type {
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { isRunInputBlocked } from "../run/restart.ts";
import { registerManualCompaction } from "./manual-compaction.ts";
import {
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
const INVALID_INPUT = "Provide only context, a non-empty string.";
const LIMIT_REACHED = "Recontext is unavailable until the next user input.";
const PREPARATION_WIDGET = "recontext-preparation";
const RECONTEXT_LOADED_KEY = Symbol.for("dotfiles.recontext.loaded.v1");
const SESSION_CHANGED_NOTICE =
  "recontext: session changed before replacement; keeping the current context";

const parameters = Type.Object(
  {
    context: Type.String({
      description: "次の作業フェーズに渡す自己完結した引継ぎ文（空でない文字列）",
    }),
  },
  { additionalProperties: false },
);

export type RecontextPayload = Static<typeof parameters>;

export function isRecontextPayload(value: unknown): value is RecontextPayload {
  return Value.Check(parameters, value) && value.context.trim().length > 0;
}

export default function recontextExtension(pi: ExtensionAPI): void {
  const shared = globalThis as typeof globalThis & { [RECONTEXT_LOADED_KEY]?: boolean };
  shared[RECONTEXT_LOADED_KEY] = true;
  const pendingRequests = new Map<string, { details: RecontextPayload; sessionId: string }>();
  let currentContext: ExtensionContext;
  let gates: ProviderGates | undefined;
  let widgetGates: ProviderGates | undefined;
  pi.on("session_start", (_event, ctx) => {
    currentContext = ctx;
    gates?.close();
    gates = installProviderGates(pi, () => currentContext);
  });
  registerManualCompaction(pi, () => gates);
  pi.on("session_shutdown", (event, ctx) => {
    delete shared[RECONTEXT_LOADED_KEY];
    const closingGates = gates;
    gates = undefined;
    if (closingGates) clearPreparationWidget(closingGates, ctx);
    closingGates?.close(event.reason);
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
    if (
      (event.source === "interactive" || event.source === "rpc") &&
      !isRunInputBlocked(pi.events)
    ) {
      pi.appendEntry(STATE_TYPE, counterState(0));
    }
  });

  pi.registerTool({
    name: "recontext",
    label: "Recontext",
    description:
      "まとまった次の作業フェーズを始める前に、コンテキストのリセットが必要な場合にだけ使う。" +
      " 通常の完了報告、ユーザーの判断、worktree の finish・discard の承認には使わない。承認のみが残る場合は Ready または Waiting と報告し、通常の質問で確認する。" +
      " 元の履歴はこのセッションに保持し、LLM による要約を挟まず、モデルのコンテキストを `context` で置き換える。" +
      " 現在の agent・class・mode・モデルを維持し、ユーザーの入力から次の入力までに1回だけ切り替えられる。",
    promptGuidelines: [
      "`recontext` を使うのは main agent だけ。まとまった次の作業フェーズに入るときは、最初の作業ツールの呼び出しや委譲の前に切替の要否を判断する。" +
        " 判断する節目は、調査・設計から実装へ移るとき、実装から検証・収束へ移るとき、方針転換や論点切替で旧案が不要になったとき、対応するタスクが変わったときの4つ。" +
        " その節目で、旧履歴の相当部分を外せて、決定事項・制約・根拠・再開地点を短い `context` に残せるなら、次が委譲か自前作業かに関わらず `recontext` を使う。" +
        " 同じフェーズ内の重い作業は `subagent` に分離し、増えた履歴を減らすときだけ `recontext` を使う。" +
        " 短い確認だけが残る場合、置き換える古い履歴がほとんどない場合、セッションの最初のユーザー入力への最終応答を返すまでは `recontext` を使わない。finish・discard の承認、ユーザーの判断、完了報告には使わず、`Ready` または `Waiting` として報告し、必要な確認は通常の質問で行う。" +
        " `context` には目的、確定した方針、spec と作業ファイルのパス、決定事項、完了した作業と検証、未決事項、完了条件を含める。" +
        " 切替後も同じ main agent として次のフェーズを続行する。",
    ],
    parameters,
    prepareArguments(raw) {
      if (!isRecontextPayload(raw)) throw new Error(INVALID_INPUT);
      return raw;
    },
    async execute(toolCallId, params, _signal, _onUpdate, ctx) {
      if (!isRecontextPayload(params)) {
        return {
          content: [{ type: "text", text: INVALID_INPUT }],
          isError: true,
          details: undefined,
        };
      }
      if (isRecontextBlocked(ctx.sessionManager.getBranch())) {
        return {
          content: [{ type: "text", text: LIMIT_REACHED }],
          isError: true,
          details: undefined,
        };
      }
      const details = { context: params.context.trim() };
      pendingRequests.set(toolCallId, { details, sessionId: ctx.sessionManager.getSessionId() });
      return {
        content: [
          { type: "text", text: "Context replacement requested for the end of this turn." },
        ],
        details,
      };
    },
  });

  pi.on("turn_end", (event, ctx) => {
    const pending = pendingProjection(
      ctx.sessionManager,
      event.context.contextEntries.length ? event.context.contextEntries : undefined,
    );
    const result = applyRecontext(event, ctx, pending);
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

  function applyRecontext(
    event: TurnEndEvent,
    ctx: ExtensionContext,
    pending: ReplacementProjection,
  ): BoundaryResult | undefined {
    const requests = event.toolResults.flatMap((result) => [
      ...(result.toolName === "recontext" ? [result.toolCallId] : []),
      ...(result.nestedCalls?.calls ?? [])
        .filter((call) => call.name === "recontext")
        .map((call) => call.id),
    ]);
    const toolCallId = requests[0];
    const request = toolCallId && pendingRequests.get(toolCallId);
    pendingRequests.clear();
    if (!request || requests.length !== 1) return;
    const unsafeTurn =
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

    const direct = event.toolResults.find((result) => result.toolName === "recontext");
    if (
      direct &&
      (!isRecontextPayload(direct.details) || direct.details.context !== request.details.context)
    )
      return;
    if (!ctx.hasUI) {
      ctx.ui.notify(
        "recontext: interactive UI is unavailable; keeping the current context",
        "error",
      );
      return;
    }

    const branch = ctx.sessionManager.getBranch();
    const leafId = event.toolResultEntryIds.at(-1);
    if (
      !leafId ||
      event.toolResultEntryIds.length !== event.toolResults.length ||
      !branch.some((entry) => entry.id === event.messageEntryId) ||
      !isCurrentContextBranch(ctx.sessionManager, {
        sessionId: request.sessionId,
        leafId,
        entryCount:
          ctx.sessionManager.getEntries().findLastIndex((entry) => entry.id === leafId) + 1,
      })
    ) {
      ctx.ui.notify(SESSION_CHANGED_NOTICE, "warning");
      return;
    }
    if (isRecontextBlocked(branch)) return;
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
        request.details.context,
      );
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
        replacementCommitDraft(replacement),
        {
          type: "custom",
          customType: STATE_TYPE,
          data: counterState(1),
        },
      ];
      return { entries, continue: true };
    } catch (error) {
      ctx.ui.notify(`recontext: replacement failed (${errorMessage(error)})`, "error");
      return;
    }
  }
}

function counterState(count: 0 | 1) {
  return { type: STATE_TYPE, version: STATE_VERSION, count };
}

function isRecontextBlocked(branch: SessionEntry[]): boolean {
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index]!;
    const isCounterEntry = entry.type === "custom" && entry.customType === STATE_TYPE;
    const state = isCounterEntry
      ? entry.data
      : entry.type === "compaction"
        ? entry.details
        : undefined;
    if (!isCounterEntry && (!isRecord(state) || state.type !== STATE_TYPE)) continue;
    return (
      !isRecord(state) ||
      state.type !== STATE_TYPE ||
      state.version !== STATE_VERSION ||
      state.count !== 0
    );
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
