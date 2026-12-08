# pi-extensions の仕様

`pi-extensions/` 配下のメンバーを 1 つの pi 拡張として読み込む。この仕様は、利用者と実装・保守担当者に向け、読み込みの単位・順序・失敗時の扱いと、複数のメンバーが協調するリソースログの振る舞いを定める。それ以外の各拡張の振る舞いは各拡張の SPEC に委ねる。本文で指定しない実現方法は実装に委ねる。

## メンバー

`pi-extensions` は次の 29 機能を読み込む。各拡張の entry は `extensions/pi-extensions/<name>/extension.ts` で、pi の拡張 discovery の対象外である。

agents, chat-renderer, custom-editor, downloads-guard, footer, model-sync, new-session, pi-docs, pi-mux-bridge, provider-usage, recontext, resource-logging, run, send-delay, session-gc, session-search, skill-shortcut, skill-status, startup, stream-idle-timeout, stream-repetition-guard, system-prompt, tickets, titlebar, tools, walk-history, web-search, working-elapsed-time, worktree

## 読み込み

- pi は `extensions/pi-extensions/index.ts` を 1 つの拡張として読み込む。メンバーは同じモジュールグラフで評価され、module の状態を共有する。
- `send-delay` を先頭に置き、残りのメンバーを名前の昇順に並べる。この順で entry を読み込み、その factory を呼ぶ。factory が Promise を返すときは完了を待ってから次のメンバーへ進む。
- entry の読み込みまたは factory の実行が失敗したメンバーは、失敗の時点までに登録した handler・tool・command を残したまま、残りのメンバーを読み込む。配置されないメンバーも同じ扱いである。失敗したメンバー名とエラーメッセージは標準エラー出力へ `[core] failed to load extension "<name>": <message>` の形式で出す。

## メンバーの条件

- まとめて読み込む機能は `pi-extensions/<name>/extension.ts` を entry にし、上記の順序に従って `CORE_MEMBERS` に加える。
- 無効化中の自作拡張は、名前が `.ignore` で終わるディレクトリに置く。展開されないため、メンバーには含めない。

## リソースログ

Windows と Linux で [`pi-mux` の専用管理下と確認できた](pi-mux-bridge/session-state.spec.md#管理paneの初期照合) 対話モード（`tui`）の pi のセッション開始を契機に、拡張が pi とその子孫のリソース使用量を自動で保存する。`subagent` の子 pi は子孫として採取し、別の採取を始めない。対象の実体がなくなったら採取を止める。表示用クライアントを切断しても pi が稼働していれば採取を継続する。会話ファイルの有無を開始条件にせず、拡張の再読み込みで同じ実体の採取を重複させない。`pi-mux` の変更や新しいインターフェースを必要としない。

### 採取と対応付け

採取は pi の対話処理とは独立したワーカーで、5秒を目安に行う。対象は、採取の起点となる pi と、OS の親子関係でその配下と確認できたプロセスとする。PID と起動時刻で実体を識別し、再利用された PID に以前の負荷やツール呼び出しを引き継がない。

[subagent が通知した起動情報](agents/subagent.spec.md#subagentツール)から、起動元が対象の会話に属し、子 pi を直接起動したことを照合できた場合、その子 pi と子孫に呼び出しIDを付ける。入れ子の呼び出しを照合できた場合は、最も近い呼び出しを付ける。対応がない、または一意に照合できない場合も、会話に属するプロセスとしてツール不明で記録する。呼び出しの時刻の近さで対応を推測しない。

### 保存内容

プロセス1件につき JSON Lines の1行を保存する。

| 項目 | 内容 |
| --- | --- |
| 採取時刻 | UTC の ISO 8601 日時 |
| 会話 | 起点となる pi の会話ID、最後に観測した[実行フェーズ](pi-mux-bridge/session-state.spec.md#実行の区間とイベント) |
| プロセス | PID、起動時刻、実行ファイル名、親 PID |
| CPU | 起動からの累積 CPU 時間（ユーザー時間とカーネル時間の合計、ミリ秒） |
| メモリ | 採取時の常駐メモリ（Windows のワーキングセット、Linux の RSS、バイト） |
| I/O | 起動から読み書き操作で扱った累積バイト数（Windows の `ReadTransferCount`・`WriteTransferCount`、Linux の `rchar`・`wchar`）。物理ストレージへの転送量に限らない |
| ツール | 対応を照合できた場合のツール名と呼び出しID。ツール不明の場合は `null` |

取得できない値は `null` とする。CPU・I/O の採取間の増分は、同じ実体の累積値の差で求められる。会話本文・ツールの引数と結果・プロセスのコマンドラインと環境変数は保存しない。

同じ pi の設定ディレクトリ（`getAgentDir()`）を使う対象は、`logs/resources.jsonl` に記録をまとめる。1ファイルを最大8 MiBとし、超える前に直前の1ファイルだけを `logs/resources.previous.jsonl` として残す。並列に pi が稼働していても、この上限を適用する。上限内に保存できない回の記録は見送る。採取や保存に失敗しても、会話の起動・終了やツール実行には影響させない。

採取の合間に起動・終了したプロセスや、最後の採取後から終了までに使ったリソースは記録されないことがある。短命なプロセスの負荷の積み重ねを調べる必要が生じた場合は、起動・終了イベントを採取する方式へ移行する。
