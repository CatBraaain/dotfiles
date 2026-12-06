# pi-extensions の読み込み仕様

`pi-extensions/` 配下のメンバーを 1 つの pi 拡張として読み込む。この仕様は読み込みの単位・順序・失敗時の扱いを定め、各拡張の振る舞いは各拡張の SPEC に委ねる。

## メンバー

`pi-extensions` は次の 28 機能を読み込む。各拡張の entry は `extensions/pi-extensions/<name>/extension.ts` で、pi の拡張 discovery の対象外である。

agents, chat-renderer, custom-editor, downloads-guard, footer, model-sync, new-session, pi-docs, pi-mux-bridge, provider-usage, recontext, run, send-delay, session-gc, session-search, skill-shortcut, skill-status, startup, stream-idle-timeout, stream-repetition-guard, system-prompt, tickets, titlebar, tools, walk-history, web-search, working-elapsed-time, worktree

## 読み込み

- pi は `extensions/pi-extensions/index.ts` を 1 つの拡張として読み込む。メンバーは同じモジュールグラフで評価され、module の状態を共有する。
- `send-delay` を先頭に置き、残りのメンバーを名前の昇順に並べる。この順で entry を読み込み、その factory を呼ぶ。factory が Promise を返すときは完了を待ってから次のメンバーへ進む。
- entry の読み込みまたは factory の実行が失敗したメンバーは、失敗の時点までに登録した handler・tool・command を残したまま、残りのメンバーを読み込む。配置されないメンバーも同じ扱いである。失敗したメンバー名とエラーメッセージは標準エラー出力へ `[core] failed to load extension "<name>": <message>` の形式で出す。

## メンバーの条件

- まとめて読み込む機能は `pi-extensions/<name>/extension.ts` を entry にし、上記の順序に従って `CORE_MEMBERS` に加える。
- 無効化中の自作拡張は、名前が `.ignore` で終わるディレクトリに置く。展開されないため、メンバーには含めない。
