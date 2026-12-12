import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createPowerShellTool,
  createReadTool,
  createWriteTool,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installGuardrailsAPI, type GuardrailsAPI } from "../guardrails/api.ts";
import { rewriteBashCommand } from "./rtk.ts";
import { createGuardedDescriptionHook } from "../system-prompt/tool-descriptions.ts";

const WORKER_ENTRYPOINT = fileURLToPath(new URL("./run-tools.ts", import.meta.url));

const CODEMODE_GUIDANCE =
  "結果を加工せずツールを1回呼ぶだけで足りる場合、そのツールを直接呼び出せるなら直接使う。" +
  "条件に合う行・件数・最大値・最小値だけが必要なら、スクリプト内で絞り込みや集計を行い、結果だけを返す。" +
  "形式の確認には見出しを使い、中間の行一覧は出力しない。";

export default function toolsExtension(pi: ExtensionAPI, configPath?: string): void {
  const cwd = process.cwd();
  pi.on("session_start", (event, ctx) => {
    if (ctx.mode === "tui" && event.reason === "startup") renderStartupEditor(ctx.ui);
  });
  pi.on("context_with_system", ({ messages }) => {
    if (
      !pi
        .getAllTools()
        .some((tool) => tool.sourceInfo.path === "builtin:codemode" && tool.name === "codemode")
    )
      return;
    return {
      messages: messages.map((message) =>
        message.role === "system" && message.toolsAdded?.some((tool) => tool.name === "codemode")
          ? {
              ...message,
              toolsAdded: message.toolsAdded.map((tool) =>
                tool.name === "codemode" && !tool.description.endsWith(CODEMODE_GUIDANCE)
                  ? { ...tool, description: tool.description + "\n\n" + CODEMODE_GUIDANCE }
                  : tool,
              ),
            }
          : message,
      ),
    };
  });
  const { requireReady } = installGuardrailsAPI(pi, cwd, configPath);
  const bash = createBashTool(cwd);
  const definitions = [
    createReadToolWithFrontmatterOption(cwd),
    createWriteTool(cwd),
    createEditTool(cwd),
    createGrepTool(cwd),
    createFindTool(cwd),
    createLsTool(cwd),
    bash,
  ];
  const prepareLoadout = createGuardedDescriptionHook(pi);
  for (const definition of definitions) {
    registerGuardedTool(pi, definition, requireReady, prepareLoadout);
  }
  if (process.platform === "win32") {
    pi.registerTool({
      ...createPowerShellTool(cwd),
      exposure: "hidden",
      async execute() {
        throw new Error("The direct PowerShell tool is disabled. Use the guarded Bash tool.");
      },
    });
  }
}

function createReadToolWithFrontmatterOption(cwd: string) {
  const definition = createReadTool(cwd);
  return {
    ...definition,
    parameters: Type.Object({
      ...definition.parameters.properties,
      stripFrontmatter: Type.Optional(Type.Boolean({ description: STRIP_FRONTMATTER_DESCRIPTION })),
    }),
  };
}

function renderStartupEditor(ui: ExtensionContext["ui"]): void {
  const key = "tools.guardrails.startup-frame";
  let render: (() => void) | undefined;
  ui.setWidget(key, (tui) => {
    render = () => tui.renderNow();
    return { render: () => [], invalidate() {} };
  });
  ui.setWidget(key, undefined);
  render?.();
}

function registerGuardedTool(
  pi: ExtensionAPI,
  definition: ToolDefinition,
  requireReady: () => GuardrailsAPI,
  prepareLoadout: ToolDefinition["prepareLoadout"],
): void {
  pi.registerTool({
    ...definition,
    description: TOOL_DESCRIPTIONS[definition.name] ?? definition.description,
    prepareLoadout,
    ...(definition.name === "edit" ? { renderShell: "default" as const } : {}),
    async execute(id, params, signal, onUpdate, context) {
      const guardrails = requireReady();
      const input = params as Record<string, unknown>;
      const guardedParams =
        definition.name === "bash" && typeof input.command === "string"
          ? { ...input, command: await rewriteBashCommand(input.command, context, signal) }
          : input;
      return guardrails.execute({
        id,
        toolName: definition.name,
        params: guardedParams,
        signal,
        onUpdate,
        context,
        executor: { entrypoint: WORKER_ENTRYPOINT },
      });
    },
  });
}

const maxOutputKb = DEFAULT_MAX_BYTES / 1024;
const writePermissionGuidance =
  " 実効書き込みルールが `ask` または未設定のパスでは、ユーザーに許可を求める。明示的な `deny` と認証情報のパスは確認なしで拒否する。" +
  " 承認すると、対象範囲の Guardrails の書き込み権限がセッション終了まで更新され、その権限を使うすべてのツールで共有される。明示的な `deny` と認証情報のパスは保護されたまま。";

const STRIP_FRONTMATTER_DESCRIPTION =
  "スキル利用で `SKILL.md` を読むときに `true` を指定し、先頭の YAML frontmatter を除く（既定は `false`、`name` と `description` は一覧に提示済み）。編集や調査で原文が必要なときは指定しない。`SKILL.md` とスキルの `references/` 配下にのみ適用される。";

const TOOL_DESCRIPTIONS: Partial<Record<string, string>> = {
  read:
    "ファイルの内容を読み取る。テキストと画像（jpg、png、gif、webp、bmp）に対応し、画像は添付で返す。" +
    ` テキストは ${DEFAULT_MAX_LINES} 行と ${maxOutputKb}KB のうち先に達した上限で切り詰める。大きなファイルには \`offset\` と \`limit\` を使う。全文が必要なら \`offset\` を進めて最後まで読む。` +
    " スキル利用で `SKILL.md` を読むときは `stripFrontmatter: true` を指定する（`name` と `description` は一覧に提示済み）。編集や調査で原文が必要なときは指定しない。",
  write:
    "ファイルに内容を書き込む。ファイルがなければ作成し、既存のファイルは上書きする。親ディレクトリは自動で作成する。" +
    writePermissionGuidance,
  edit:
    "完全一致するテキストを置換して、1つのファイルを編集する。" +
    " 各 `edits[].oldText` は元のファイル内で1箇所にだけ一致し、ほかの置換範囲と重複してはならない。同じブロックや近接する行を編集する場合は1件にまとめる。離れた変更をつなぐためだけに、大きな未変更範囲を含めない。" +
    writePermissionGuidance,
  grep:
    "ファイルの内容からパターンを検索し、一致した行をファイルパスと行番号付きで返す。`.gitignore` に従う。" +
    ` 出力は100件と ${maxOutputKb}KB のうち先に達した上限で切り詰める。長い行は500文字で切り詰める。`,
  find:
    "glob パターンでファイルを検索し、一致したパスを検索ディレクトリからの相対パスで返す。`.gitignore` に従う。" +
    ` 出力は1000件と ${maxOutputKb}KB のうち先に達した上限で切り詰める。`,
  ls:
    "ディレクトリの内容を名前順で返す。ドットファイルも含め、ディレクトリ名の末尾には `/` を付ける。" +
    ` 出力は500件と ${maxOutputKb}KB のうち先に達した上限で切り詰める。`,
  bash:
    "現在の作業ディレクトリで Bash コマンドを実行し、標準出力と標準エラーを返す。" +
    ` 出力は末尾から最大 ${DEFAULT_MAX_LINES} 行または ${maxOutputKb}KB（先に達した上限）に収める。切り詰めた場合は全出力を一時ファイルに保存する。タイムアウトは秒単位で指定できる。` +
    ' ファイルシステムはサンドボックスで保護されている。許可範囲外への書き込みは "Read-only file system" で失敗する。この場合、同じ操作を `bash` で再試行しない。' +
    " `ask_permission` で申請できるのは、実効書き込みルールが `ask` または未設定のパスに限る。明示的な `deny` と認証情報のパスは許可できない。" +
    " 承認すると、許可された範囲の Guardrails の書き込み権限が更新され、その権限を使うすべてのツールで共有される。明示的な `deny` と認証情報のパスは保護されたまま。" +
    ' "Command requires a reason" で拒否された場合は、拒否されたコマンドを変更せず、理由を添えて `ask_permission` で申請する。承認を迂回するためにコマンドを書き換えない。',
};
