# session-gc拡張機能Spec

この仕様は、利用者と保守担当者に向け、pi 起動時に古いセッションファイルの退避を依頼する条件・呼び出し方法・通知を定める。それ以外の実現方法は実装に委ねる。退避の対象・規則は [pi-mux の `gc`](../../../../../.local/cli.exact/pi-mux/SPEC.md#gc) が定める。

## 背景

セッション一覧は、一覧対象の各JSONL を先頭から最後までパースして全文検索用テキストを組み立てる。そのため一覧対象のファイル数と合計サイズがロード時間にほぼ比例して効く。古いセッションを一覧の走査対象から外すことで起動時のロードを速くする。

稼働中の会話を退避しないよう、稼働一覧を持つ pi-mux が退避の判定と実行を担う。

## 実行条件

pi-mux の管理下かどうかにかかわらず、`session_start.reason` が `startup` で、TUI / RPC モードのときだけ `pi-mux gc` を呼ぶ。print / JSON モードでは呼ばない。

## 呼び出し

| 項目 | 内容 |
| --- | --- |
| コマンド | `pi-mux gc --exclude <会話ID> --json` |
| 除外する会話ID | 起動したこのセッションの会話ID (`ctx.sessionManager.getSessionId()`)。pi-mux の管理外では稼働一覧に載らない自セッションも退避対象から除く |
| タイミング | `session_start` ハンドラは即座に返り、`setTimeout` で切り離して実行する |
| 失敗 | `pi-mux` が無い・非0で終了した・出力を解析できないときは、何も通知せず終了する |

## 通知

`pi-mux gc` の結果の `failed` 配列に退避失敗があるときだけ、warning で 1 回通知する。1 件なら `session-gc: could not archive 1 old session: <error>`、複数なら `session-gc: could not archive N old sessions: <errors>` とする。N は `failed` の件数。各要素の `error` を配列順に `; ` で連結する。`failed` がない場合や配列でない場合は通知しない。

成功時は通知しない。pi の `notify` は transcript へ追記する一時的な行で、fullscreen モードでは最初のメッセージで画面外へ流れ、次の通知で上書きされることもある。成功時の退避結果は、消えない記録として `archive/` のファイルが兼ねる。
