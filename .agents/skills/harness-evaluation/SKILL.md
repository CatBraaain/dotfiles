---
name: harness-evaluation
description: スキル・AGENTS.md・ツール説明がエージェントの行動に与える影響を、実際の依頼に近いシナリオで評価する。発火・指示の遵守・ツール選択のテスト、変更前後の比較、不合格の原因を特定して修正・再評価するときに使う。
---

# エージェントの行動評価

## ワークフロー

評価は、シナリオに合格するまで評価対象を直すループで使う。1周を「評価、不合格の原因の特定、評価対象の編集、再評価」とする。新規にスキルを作るときも、先にシナリオを書き、それに合格するように本体を書く。

1. シナリオを選び、「評価の実行と判定」に従って実行する。
2. 不合格のシナリオごとに、判定の根拠になった `toolCall` と `text` から、評価対象のどの指示が足りないか、または誤読されやすいかを特定する。
3. 評価対象の正本を worktree で編集する。スキルなら `SKILL.md`、`AGENTS.md` なら該当する節の正本、ツール説明なら対象ツールの `description` だけを変える。
4. 編集後の版を新しい `iteration-N` で不合格だったシナリオに回し、前回と並べて比較する。編集の影響を見るために、合格しているシナリオも1回回す。
5. すべてのシナリオが合格するまで 2〜4 を繰り返す。3周して残る不合格があるときは、原因が評価対象にあるかを切り分ける (シナリオの `prompt` や `expect` の不備、モデルの揺れ)。評価対象に原因がないときは、切り分けの結果を示して user に判断を仰ぐ。

- 合格は1回の結果で確定しない。揺れがあるので、収束の判定には同じシナリオを既定で3回回して全回合格することを使う。
- 測定だけが目的のとき (現行版の遵守率を知りたい、変更前後を比べたいなど) は編集せず、結果を報告して止まる。

## 評価の実行と判定

評価対象を渡した別プロセスの `pi` でシナリオを実行する。テスト実行には、指示ファイルやスキルを差し替えられない subagent ツールを使わない。

### 準備

- 評価対象と、どの版を試すかを確認する。
- [評価シナリオの書き方と置き場所](references/evals.md) に従って、評価対象に合うシナリオを選ぶ。該当するシナリオがなければ、同じ書式で用意する。新しいシナリオは、実行前にユーザーへ提示して確認を得る。
- 評価の実行データは `/tmp/work/<project>/` に置き、導入済みskill の隣には置かない。反復するときは `<workspace>/iteration-N/<シナリオファイル名>/<シナリオ名>/run-<n>/` に分ける。
- cwd は `/tmp/work/<project>/` に、対象リポジトリのルートと同じパス構成で、シナリオの `env` が指す fixture を展開し、対象が AGENTS.md ならそのコピーを置く。pi は cwd から上へ遡って `AGENTS.md` も読むので、評価対象のコピーの置き場所は cwd とその親階層の外 (`<workspace>/target/` など) にする。編集を伴うシナリオでは、実行前に cwd をコピーしておき、実行後に `diff -ru` で変更を確認する。
- 本物の home へ漏れる書き込みは env で隔離する。git を使うシナリオでは `GIT_CONFIG_GLOBAL=<workspace>/gitconfig`、`GIT_CONFIG_NOSYSTEM=1`、`GIT_TERMINAL_PROMPT=0` を付け、push は fixture 内の bare remote に閉じる。ticket tool を使うシナリオでは `TICKET_HOME=<workspace>/home` を付け、store を `<TICKET_HOME>/.agents/tickets/` に作らせる。`setup.sh` にも同じ env を渡す。
- 何を固定して何を変えるかは、`-ns`（既存の skill を止める）、`-ne`（拡張を止める）、`--agent-dir <一時dir>`（既存の agent dir の代わりに一時 dir を使う）の3つで決める。3つはそれぞれ独立に選ぶ。対象が単独で機能するかと原因の切り分けには3つとも付け、既存の環境に足したときの発火・遵守・他への干渉を見るときは3つとも外す。既存の skill は残して拡張だけ止める、のような途中の選択もできる。多く残すほど system prompt が大きくなり、何が効いたかの切り分けは難しくなる。

### 実行

pi セッション内から起動するときは、環境にある `PI_*` をすべて unset してから、cwd で起動する。unset しないと子が親のセッション環境を引き継ぐ。

```bash
pi --print --no-mcp --offline --session-dir <session-dir> [-ns] [-ne] [--agent-dir <一時dir>] [--skill <skill-dir>] --model <provider/model> --thinking <level> "<prompt>" > final.txt 2> stderr.log
```

- `-t` は渡さず、pi の既定の tool で起動する。
- `--offline` は起動時の最新版確認と model カタログの更新を止める。並行して複数起動したときに、子どうしが `--agent-dir` の `models-store.json` を更新し合わないために付ける。
- skill の評価: 対象を `--skill <skill-dir>` で渡す。baseline は `--skill` を省略する。`-ns` を外すと発見される既存の skill に追加される。ただし既存と同名の skill は発見された方が使われるので、既存の skill を差し替えるときは `-ns` を付け、残す既存の skill と対象を `--skill` で列挙する。
- AGENTS.md の評価: 対象の `AGENTS.md` を cwd に置く。`--agent-dir` を外すと既存の agent dir の `AGENTS.md` も読まれる。対象だけにするときは `--agent-dir <一時dir>` に、`auth.json` と model 定義ファイル (`models-store.json` など) の symlink と、`enabledModels` だけを書いた `settings.json` を置く。
- ツール説明の評価: 対象のツールを登録する版の拡張を `-e <entrypoint>` で読み込む。導入済みの同名ツールと二重登録しない。比較する両方の実行で、モデル・利用可能なツール・他の指示を揃え、対象の説明だけを差し替える。
- baseline と比べるときは、対象ありと baseline を同じシナリオで同じ回数だけ回す。発火は1回の結果で断定せず、同じシナリオを複数回回して trigger rate を見る。

### 判定

1. ツール説明の評価では、モデルに提示されたツール定義に対象版の説明があることを確認する。スキル・`AGENTS.md` の評価では、セッションファイルの `role: system` のメッセージの `sections` で、対象が載っていることを先に確認する。`sections.skills` は `-ns` と `--skill <skill-dir>` では渡した対象だけになり、`-ns` 単独では現れない。これで差し替えが効いていることを確認する。`--agent-dir <一時dir>` を付けたときは `sections.project_context` 内の `<project_instructions>` が cwd の `AGENTS.md` だけであることを確認する。
2. スキルの発火は対象の `SKILL.md` を read したか、ツール選択は実際にどのツールを呼んだかで判定する。委譲後の行動が条件なら、親の依頼文だけでなく対応する子セッションの `toolCall` も確認する。
3. 遵守は `toolCall` の並び・差分・最後の `role: assistant` のメッセージの `text` を、シナリオの `expect` の各文と照らして、文ごとに判定する。機械的に確かめられる条件は目視ではなく script で確認し、判定の根拠になった `toolCall` と `text` の位置を残す。

### 記録と報告

- `--session-dir` に `<timestamp>_<id>.jsonl` として保存され、`pi --session <file>` で開ける。各 entry に `timestamp` が、assistant と toolResult のメッセージに `durationMs` が、assistant メッセージに usage が載る。cost は provider が返す場合だけ値がある。ファイルは system prompt 全体を含んで大きいため、`read` で直接読まず、`sections` の鍵・`toolCall`・最終 `text`・usage だけを取り出して確認する。
- 結果はチャットで、シナリオ × 実行の表に合格・不合格と根拠を並べて報告する。発火は trigger rate、遵守は合格数を示す。計測値は実測だけを報告し、欠けた値の推定やゼロ埋めをしない。
- ループを終えた報告には、iteration ごとの合格数の推移と、評価対象に加えた変更を含める。
