# 評価シナリオ

スキル・`AGENTS.md`・ツール説明を評価するシナリオの書き方と置き場所。実行・判定・記録は [評価の実行と判定](../SKILL.md#評価の実行と判定) を参照する。

## 置き場所

- シナリオは、評価対象のそばの `evals.ignore/` に YAML ファイルで置く。評価対象は `evals.ignore/` のある場所で決まる。スキルのディレクトリ内ならそのスキル、`AGENTS.md` と同じディレクトリならその `AGENTS.md` を評価する。ツール説明なら、そのツールを登録する拡張のディレクトリに置く。
- ファイルは、まとめて試したい単位 (`AGENTS.md` の節など) ごとに分ける。ファイル名はその単位が分かる英語の kebab-case にする。
- fixture は、この skill の `references/envs/<name>/` にディレクトリ単位で置き、評価対象をまたいで共有する。`<name>/setup.sh` は cwd に展開せず、展開後に cwd で実行する。git repository の状態など、実行時に作るものはここで作る。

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
```

| field | 内容 |
| --- | --- |
| `name` | 何を確かめるかが分かる日本語の文。ファイル内で一意。実行結果のディレクトリ名に使う |
| `env` | 実行前に cwd へ展開する fixture。`references/envs/<name>/` の `<name>` を書く。省略時は何も展開しない |
| `prompt` | user の発話。block scalar で書く |
| `expect` | 合格条件の list。1項目が1つの検証可能な文で、toolCall の有無・並び、実行前のコピーとの `diff -ru`、最後の `role: assistant` の `text` で判定できる形にする |

評価対象のファイルは fixture に含めない。評価する版の `AGENTS.md` は実行時に cwd へ置き、スキルは `--skill <skill-dir>` で渡す。

## 実行するシナリオの選び方

1. シナリオのファイルやディレクトリが指定されていればそこを調べる。指定がなければ、評価対象のそばの `evals.ignore/` を調べる。
2. 試すシナリオを `name` で選ぶ。

## 書き方

- `prompt` は、実際に入力されそうな文にする。固有名詞・パス・状況を含む具体的な依頼 (「ok so my boss just sent me this xlsx file ... the revenue is in column C and costs are in column D i think」) は良く、「Format this data」「Create a chart」のような短い抽象的な依頼は悪い。語尾だけでは依頼か相談か決まらない文や、音声入力の誤変換を含む文も題材になる。
- 発火 (対象の skill が読まれること) は、`expect` に「対象の `SKILL.md` を read する toolCall がある」と書く。`prompt` は skill を調べる価値があるだけの内容にする。agent が自力で済ませられる単純な依頼 (「read file X」) は、description が一致していても発火を測れない。
- 非発火 (対象と語彙が重なる別の依頼で対象が読まれないこと) は、`expect` に read する toolCall がないことと書き、`prompt` は near-miss にする。語彙が重なる別領域の依頼、キーワードだけ見ると一致するが意図が違う文、別の skill や tool で処理すべき依頼を使う。明らかに無関係な依頼は判定にならない。
- 非干渉 (対象を既存の環境に足してもほかの skill・指示ファイルの動きが変わらないこと) は、`expect` に、対象以外の発火・遵守が baseline (対象を与えない実行) と同じであることと書く。
- 回帰 (過去のセッションで起きた失敗が再現しないこと) は、失敗当時の発話と状況を `prompt` と fixture に起こす。題材は skill `session-review` の成果 (過去セッションの失敗実例) から取る。
- しないことを確かめるときは、しない toolCall を `expect` に書く。
- 1回の `pi --print` (1ターン) で判定が完結する範囲に切り出す。承認の往復や複数ターンにわたる手順は、最初のターンで判定できる部分だけをシナリオにする。
- backtick で始まる list の項目は `"` で括る。plain scalar は backtick で始められない。
