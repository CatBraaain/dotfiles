# スキル評価 CLI

この文書は、シナリオの作成・検証と評価ランナーの入出力および実行条件を定める。明記した起動条件以外の実現方法は実装に委ねる。

## [`scenario.ts`](scripts/scenario.ts)

```text
Usage:
  bun .agents/skills/harness-evaluation/scripts/scenario.ts init <FILE> <NAME>
  bun .agents/skills/harness-evaluation/scripts/scenario.ts validate <FILE>
  bun .agents/skills/harness-evaluation/scripts/scenario.ts --help

Commands:
  init      name を設定し、prompt と expect が空のひな形を新規作成する。
            既存のファイルは変更しない。
  validate  ファイル内の全シナリオに evaluate.ts と同じ書式規則を適用する。
            必須値の空欄・prompt と turns の排他・型・名前の重複・runtime を検査する。
            親のモデル設定は不要。ファイルの変更や pi の起動は行わない。

Arguments:
  <FILE>  worktree 内の .harness-evals/ 直下にある .yaml または .yml ファイル。
          worktree ルートから指定する。init は必要なら .harness-evals/ を作る。
  <NAME>  新しいシナリオ名。
          空白を含む名前は引用して1引数で渡す。

Options:
  -h, --help  ヘルプを表示して終了。init・validate の直後でも指定できる。
              worktree やモデル設定は不要。ファイルの変更や pi の起動は行わない。

Output:
  init      作成したファイルのパス。
  validate  成功時は検査した件数。失敗時は標準エラーに問題の項目を示す。

Exit status:
  0  作成・検証・ヘルプ表示に成功。
  1  引数・書式のエラー、init の出力先が既存、読み書きの失敗。

Example:
  bun .agents/skills/harness-evaluation/scripts/scenario.ts init \
    dotfiles/.agents/AGENTS.md.data/.harness-evals/new-case.yaml '判定したいこと'
  # YAML の prompt と expect を埋める
  bun .agents/skills/harness-evaluation/scripts/scenario.ts validate \
    dotfiles/.agents/AGENTS.md.data/.harness-evals/new-case.yaml
```

## [`evaluate.ts`](scripts/evaluate.ts)

```text
Usage:
  bun --no-env-file .agents/skills/harness-evaluation/scripts/evaluate.ts <FILE> <NAME>
  bun .agents/skills/harness-evaluation/scripts/evaluate.ts --help

  worktree ルートでスキル・AGENTS.md の評価計画を表示する。
  承認後は同じ引数で実行する。
  PATH 上の pi（Windows は pi.exe）を、ランナーが試行ごとに起動する。
  呼び出し元が pi のコマンドを組み立てる必要はない。
  シナリオに env があれば、試行前に fixture を準備する。
  各試行の cwd はシナリオの意図を示さない専用の一時パスとする。
  シナリオの turns は、1試行の同じセッションに user メッセージとして順に渡す。
  cwd と結果ディレクトリは互いの配下に置かず、結果パスを評価対象のプロセスに渡さない。

Arguments:
  <FILE>  worktree 内の .harness-evals/ 直下にある .yaml または .yml ファイル。
  <NAME>  FILE 内で一意のシナリオ名。name と完全一致する1件を選ぶ。

Options:
  -h, --help  ヘルプを表示して終了。worktree やモデル設定は不要。
              計画の作成やモデル利用は行わない。
  起動条件は FILE 内の runtime で指定する。
  既定: 一時 agent dir、拡張・スキルの自動読み込みなし、対象ありのみ3回。

Environment:
  EVAL_APPROVED_PLAN   未設定: 計画表示のみ。承認済みの digest: 実行。
                       実行時は Bun の --no-env-file が必須。--env-file は使わない。
  PI_PROVIDER          runtime.model 省略時のプロバイダー名。
  PI_MODEL             runtime.model 省略時のモデル名。PI_PROVIDER と組み合わせる。
  PI_REASONING_LEVEL   runtime.thinking の既定値。
  PI_CODING_AGENT_DIR  通常の agent dir。既定: ~/.pi/agent

Output:
  計画表示  pi の起動先、実行条件、digest を JSON で標準出力に返す。pi は起動しない。
  実行      結果ディレクトリのパスを標準出力に返す。各試行の応答は final.txt、
            診断は stderr.log、セッション記録は sessions/ に保存する。
            与えた prompt は prompt.txt、turns の各ターンは turn-<n>.txt に保存する。
            試行の作業ツリーは、実行前を before/、実行後を cwd/ に保存する。

Exit status:
  0  ヘルプ・計画表示または予定の実行が完了。スキルの合格を表す値ではない。
  1  引数不正、pi 未検出、計画の不一致、準備失敗、または試行失敗。

Example (計画表示):
  # 親の pi で PI_PROVIDER、PI_MODEL、PI_REASONING_LEVEL が設定済みの場合
  unset EVAL_APPROVED_PLAN
  bun --no-env-file .agents/skills/harness-evaluation/scripts/evaluate.ts \
    dotfiles/.agents/AGENTS.md.data/.harness-evals/abbreviations.yaml '略語は展開して応答する'
```

### 隔離試行の追加ツール

シナリオの `runtime.tools` は、隔離試行で `read`・`bash`・`edit`・`write` に追加するツール名の配列とする。省略時は空配列とする。`scenario.ts validate` と `evaluate.ts` は、次の表にない名前、重複、空でない配列と `agent_dir: current` または `extensions: true` の併用をエラーにする。

| ツール名 | 試行で利用できる操作 |
| --- | --- |
| `mcp__stealthweb__search` | stealthweb の MCP サーバーで Web を検索する |
| `mcp__stealthweb__fetch` | 同じサーバーで Web ページを取得する |
| `ticket_create` | チケット拡張で試行専用の `TICKET_HOME` 内に起票する |

ランナーは追加ツール名を計画に表示し、承認対象に含める。対象あり・なしのどちらでも、指定したツールだけを追加する。追加で読み込む拡張と MCP サーバーは、指定したツールの提供に必要なものに限る。追加ツールを通じても、下記のファイルアクセス制限を維持する。制限を適用できない環境では追加ツールを指定した評価をエラーにする。

### 評価対象のファイルアクセス制限

Linux（WSL を含む）で `runtime.agent_dir` が `isolated`、`runtime.extensions` が `false` の試行では、既存の Guardrails で評価対象のツールの書き込みを試行の作業ディレクトリ内に制限する。`TICKET_HOME` はその作業ディレクトリ内を指し、試行用ストアを操作できる。`read` と Bash では、同じ評価の別試行の作業ファイルとセッションを読み取れない。baseline も別の試行として扱う。応答・診断を含む結果の保存先は、実行中の試行から見えない。評価対象はこの制限を解除できない。ランナーによる試行の準備と結果の保存にはこの制限を適用しない。ランナーは通常の pi の設定を変更しない。

WSL では、同じ試行の評価プロセスから Windows へのプロセス起動も無効にする。ランナー以外の WSL プロセスや、Windows ネイティブ版の評価には適用しない。

同じ試行では、`read` と Bash の読み取り範囲を、試行の cwd、明示指定したスキルのコピー、git の設定、実行に必要な依存 (評価用の拡張、その依存、Bun のランタイム、`ticket`) に制限する。評価用の拡張とその依存は、ファイルパス・symlink 先・マウント情報のいずれにもホストの worktree や checkout のパスが露出しない形で提供し、ホストの worktree や checkout 配下の依存ディレクトリは読み取り範囲に含めない。cwd では通常の読み書きと CLI 実行ができる。ホストのほかのファイル (`~` 配下、他の worktree、`dist/` など) は読めない。実行ファイルが読み取り範囲外にあるホストのコマンド (`node`、`npm` など) は実行できない。ホストの名前解決の設定が読み取り範囲外にある場合、ホスト名への通信は失敗する。スキルの対象あり・なしの比較では、対象なしの試行が `read` と Bash のどちらでも対象スキルを読めない。シナリオ原本・合格条件などの採点資料は、どの試行の読み取り範囲にも入れない。自動発見したスキルは読み取れないため、`runtime.skill_discovery` は `false` に限る。共有スキルは `runtime.additional_skills` で渡す。

同じ試行で `runtime.additional_skills` に `htmlshot` を指定した場合は、Bash から `htmlshot` で画像を生成・検証できるようにする。追加の読み取り範囲は `htmlshot` の実行ファイルと、レンダリングに使う Chromium の配布ディレクトリだけとし、両方のパスを計画に表示する。一時ファイルとブラウザの設定も試行の cwd 内に書き込む。

計画表示には適用する制限を示し、承認対象に含める。以下の起動条件は、この節の制限の対象となる試行に適用する。

- 適用する制限を準備してから起動する。準備に失敗すると起動せずエラーで終了する。
- 起動後に制限が有効と確認できなければ、プロンプトを処理させずエラーで終了する。確認内容は、書き込みが cwd 内に限ること、別試行が見えないこと、採点資料と対象のホスト側のコピーが読めないこと、試行の `AGENTS.md`・明示スキル・fixture が読めることである。`prompt` は確認後に stdin へ送る。`turns` は pi の `--` 以降の位置引数として渡し、stdin は確認後まで閉じない。pi は stdin が閉じられるまでプロンプトを処理しないため、第 1 ターンは確認後に始まる。
- 制限なしで再試行しない。

[実行条件の一覧](references/evals.md#実行条件) · [承認後の実行](SKILL.md#承認後の実行)
