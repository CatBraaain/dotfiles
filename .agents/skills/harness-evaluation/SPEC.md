# スキル評価 CLI

## [`scenario.ts`](references/scenario.ts)

```text
Usage:
  bun .agents/skills/harness-evaluation/references/scenario.ts init <FILE> <NAME>
  bun .agents/skills/harness-evaluation/references/scenario.ts validate <FILE>
  bun .agents/skills/harness-evaluation/references/scenario.ts --help

Commands:
  init      name を設定し、prompt と expect が空のひな形を新規作成する。
            既存のファイルは変更しない。
  validate  ファイル内の全シナリオに evaluate.ts と同じ書式規則を適用する。
            必須値の空欄・型・名前の重複・runtime を検査する。
            親のモデル設定は不要。ファイルの変更や pi の起動は行わない。

Arguments:
  <FILE>  worktree 内の evals.ignore/ 直下にある .yaml または .yml ファイル。
          worktree ルートから指定する。init は必要なら evals.ignore/ を作る。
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
  bun .agents/skills/harness-evaluation/references/scenario.ts init \
    dotfiles/.agents/evals.ignore/new-case.yaml '判定したいこと'
  # YAML の prompt と expect を埋める
  bun .agents/skills/harness-evaluation/references/scenario.ts validate \
    dotfiles/.agents/evals.ignore/new-case.yaml
```

## [`evaluate.ts`](references/evaluate.ts)

```text
Usage:
  bun --no-env-file .agents/skills/harness-evaluation/references/evaluate.ts <FILE> <NAME>
  bun .agents/skills/harness-evaluation/references/evaluate.ts --help

  worktree ルートでスキル・AGENTS.md の評価計画を表示する。
  承認後は同じ引数で実行する。
  PATH 上の pi（Windows は pi.exe）を、ランナーが試行ごとに直接起動する。
  呼び出し元が pi のコマンドを組み立てる必要はない。
  シナリオに env があれば、試行前に fixture を準備する。

Arguments:
  <FILE>  worktree 内の evals.ignore/ 直下にある .yaml または .yml ファイル。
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

Exit status:
  0  ヘルプ・計画表示または予定の実行が完了。スキルの合格を表す値ではない。
  1  引数不正、pi 未検出、計画の不一致、準備失敗、または試行失敗。

Example (計画表示):
  # 親の pi で PI_PROVIDER、PI_MODEL、PI_REASONING_LEVEL が設定済みの場合
  unset EVAL_APPROVED_PLAN
  bun --no-env-file .agents/skills/harness-evaluation/references/evaluate.ts \
    dotfiles/.agents/evals.ignore/abbreviations.yaml '略語は展開して応答する'
```

[実行条件の一覧](references/evals.md#実行条件) · [承認後の実行](SKILL.md#承認後の実行)
