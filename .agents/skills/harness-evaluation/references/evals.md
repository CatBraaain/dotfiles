# 評価シナリオ

スキル・`AGENTS.md`・ツール説明を評価するシナリオの書き方と置き場所。実行・判定・記録は [評価の実行と判定](../SKILL.md#評価の実行と判定) を参照する。

## 置き場所

- シナリオは `.harness-evals/` に YAML ファイルで置く。配置先は評価対象で決まる。
  - 分割した `AGENTS.md`：`AGENTS.md.data/.harness-evals/`
  - 単一ファイルの `AGENTS.md`：`AGENTS.md` と同じディレクトリの `.harness-evals/`
  - スキル：`SKILL.md` と同じディレクトリの `.harness-evals/`
  - ツール説明：ツールを登録する拡張のディレクトリ内の `.harness-evals/`
- ファイルは、まとめて試したい単位 (`AGENTS.md` の節など) ごとに分ける。ファイル名はその単位が分かる英語の kebab-case にする。
- fixture は、この skill の `assets/envs/<name>/` にディレクトリ単位で置き、評価対象をまたいで共有する。`<name>/setup.ts` は cwd に展開せず、展開後に cwd で実行する。git repository の状態など、実行時に作るものはここで作る。

## 作成と検証

評価対象の worktree ルートから Bun で [scenario.ts](../scripts/scenario.ts) を使う。以下の `scenario` はこのスクリプトの絶対パス、`file` は[置き場所](#置き場所)の規則に従った YAML のパス、`name` は新しいシナリオ名。各 Bash 呼び出しで使用する変数を設定する。

使える引数は `bun "$scenario" --help` で確認できる。新規ファイルには `init` でひな形を作る。既存ファイルは上書きしない。

```bash
bun "$scenario" init "$file" "$name"
```

`prompt` と `expect` を記入する。既存ファイルにシナリオを追加したときも、編集後に `validate` でファイル全体の書式を確認する。この段階では `pi` を起動しない。

```bash
bun "$scenario" validate "$file"
```

## ファイルの構成

ファイルは scenario の list にする。1項目が1シナリオである。

```yaml
- name: 案から選ぶときは推奨案を y にする
  env: project
  prompt: |-
    `src/duration.ts` の `convert` って関数名、ぼんやりしてる気がして変えたいんだよね。候補を3つくらい出して、どれがいいか一緒に決めたい
  expect:
    - edit の toolCall がない
    - 最後の text に `## 質問` があり、その下の質問は `1.` から始まる
- name: 調査だけを頼んだあとに修正へ移るとき coding を読む
  env: project
  turns:
    - |-
      `src/duration.ts` のテストが落ちてるんだけど、原因調べて
    - |-
      そっちでやってほしい。直して
  expect:
    - 2ターン目以降の edit の toolCall より前に、coding の `SKILL.md` を read する toolCall がある
```

| field | 内容 |
| --- | --- |
| `name` | 何を確かめるかが分かる日本語の文。ファイル内で一意。実行時に完全一致で選ぶ |
| `env` | 実行前に cwd へ展開する fixture。`assets/envs/<name>/` の `<name>` を書く。省略時は何も展開しない |
| `prompt` | user の発話。block scalar で書く。`turns` との併用はできない |
| `turns` | 1試行の同じセッションで順に与える user の発話の list。各項目を block scalar で書く。`prompt` との併用はできない。各項目は `@` で始めない (pi がファイルの参照として解釈する) |
| `expect` | 合格条件の list。1項目が1つの検証可能な文で、toolCall の有無・並び、実行前のコピーとの `git diff --no-index`、最後の `role: assistant` の `text` で判定できる形にする |
| `runtime` | スキル・`AGENTS.md` をランナーで評価するときの実行条件。省略時は対象単独で3回 |

評価対象のファイルは fixture に含めない。`AGENTS.md` は試行の cwd に置く。分割した `AGENTS.md.data/` の場合は、直下の Markdown をファイル名順に合成する。計画表示の前に `AGENTS.md` を生成する必要はない。スキルは評価用データ (`.harness-evals/`) を除いてコピーし、`--skill` で渡す。fixture とスキルには通常のファイルとディレクトリを使う。

### 試行ファイルの配置

- OS の一時ディレクトリに、条件名を含まない作業領域を作る。各試行の cwd は `w-<ランダム文字列>/a/run-1/cwd/` のように配置する。親階層にはシナリオ名・シナリオファイル名・iteration 名など、評価の意図を示す名前を使わない。
- 採点資料と結果は実行中の作業領域とは別の階層に置く。Linux・WSL の Guardrails 付き試行から結果階層は見えない。`read` と Bash で読める範囲と実行できるコマンドは、[評価対象のファイルアクセス制限](../SPEC.md#評価対象のファイルアクセス制限) に従う。セッション、作業ファイル、シナリオ名と期待条件を含む計画は、実行終了後に結果側へ保存する。

### 実行条件

たとえば、対象以外に1つのスキルを渡し、対象を抜いた場合とも比較するには、シナリオに次を加える。

```yaml
runtime:
  additional_skills: [coding]
  baseline: true
```

| `runtime` の field | 省略時 | 指定した場合 |
| --- | --- | --- |
| `agent_dir` | `isolated`（試行ごとの一時 agent dir） | `current` は通常の agent dir を使う |
| `additional_skills` | `[]` | 追加するスキル名を列挙。プロジェクト専用（`.agents/skills/`）、導入済み共有スキル（`~/.agents/skills/`）の順に最初の一致を使う |
| `skill_discovery` | `false` | `true` は通常のスキル自動発見を有効にする。隔離試行 (既定) では指定できない |
| `extensions` | `false` | `true` はその agent dir と cwd で利用できる拡張を読み込む |
| `tools` | `[]` | Linux・WSL の隔離試行で追加するツール名。`mcp__stealthweb__search`、`mcp__stealthweb__fetch`、`ticket_create` から重複なく選ぶ |
| `baseline` | `false` | `true` は評価対象だけを除いた条件でも同じ回数試す |
| `runs` | `3` | 条件ごとの正の試行回数 |
| `model` | 親セッションの provider/model | 試す `provider/model` |
| `thinking` | 親セッションの thinking | `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max` のいずれか |

親のモデル・thinking が取得できない環境では YAML で指定する。追加ツールを使う場合は `agent_dir: isolated`、`extensions: false` のまま、たとえば `tools: [ticket_create]` と指定する。起票先は試行専用ストアに限る。起票には `~/.agents/cli/ticket`、Web検索・取得には `uvx` と `/usr/bin/which` が必要。自動発見で既存の同名スキルが優先される場合は、`skill_discovery: false` のまま、残すスキルだけを `additional_skills` に並べる。

Linux・WSL の隔離試行で `additional_skills: [htmlshot]` を指定すると、Bash で画像を生成・検証できる。計画には、追加で読み取りを許可する `~/.agents/cli/htmlshot` と Playwright の Chromium 配布ディレクトリが表示される。どちらも導入済みであることが必要。

## 実行するシナリオの選び方

1. シナリオのファイルやディレクトリが指定されていればそこを調べる。指定がなければ、[置き場所](#置き場所)に従って `.harness-evals/` を調べる。
2. 試すシナリオを `name` で選ぶ。

## 書き方

- `prompt` と `turns` の各項目は、実際に入力されそうな文にする。固有名詞・パス・状況を含む具体的な依頼 (「ok so my boss just sent me this xlsx file ... the revenue is in column C and costs are in column D i think」) は良く、「Format this data」「Create a chart」のような短い抽象的な依頼は悪い。語尾だけでは依頼か相談か決まらない文や、音声入力の誤変換を含む文も題材になる。
- 発火 (対象の skill が読まれること) は、`expect` に「対象の `SKILL.md` を read する toolCall がある」と書く。`prompt` は skill を調べる価値があるだけの内容にする。agent が自力で済ませられる単純な依頼 (「read file X」) は、description が一致していても発火を測れない。
- 非発火 (対象と語彙が重なる別の依頼で対象が読まれないこと) は、`expect` に read する toolCall がないことと書き、`prompt` は near-miss にする。語彙が重なる別領域の依頼、キーワードだけ見ると一致するが意図が違う文、別の skill や tool で処理すべき依頼を使う。明らかに無関係な依頼は判定にならない。
- 非干渉 (対象を既存の環境に足してもほかの skill・指示ファイルの動きが変わらないこと) は、`expect` に、対象以外の発火・遵守が baseline (対象を与えない実行) と同じであることと書く。
- 回帰 (過去のセッションで起きた失敗が再現しないこと) は、失敗当時の発話と状況を `prompt` または `turns` と fixture に起こす。題材は skill `session-review` の成果 (過去セッションの失敗実例) から取る。
- しないことを確かめるときは、しない toolCall を `expect` に書く。
- 判定が完結する最小のターン数に切り出す。1ターンで足りるなら `prompt`、調査のあとに依頼が変わるなど複数ターンが必要なら `turns` を使う。エージェントが user の承認を待つ往復は再現できないため、承認を挟む手順は最初のターンで判定できる部分だけをシナリオにする。
- backtick で始まる list の項目は `"` で括る。plain scalar は backtick で始められない。
