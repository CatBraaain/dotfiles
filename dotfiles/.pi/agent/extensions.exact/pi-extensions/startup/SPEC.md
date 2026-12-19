# startup拡張機能Spec

この仕様は、pi本体とパッケージの自動更新について、起動条件、更新コマンド、`with-lock` による排他、セッションへの影響を定める。それ以外の実現方法は実装に委ねる。

## 起動条件

`session_start.reason` が `startup` で `ctx.hasUI` が真のとき（TUI・RPC）に限り、起動ごとに1回、`pi update --all` をバックグラウンドで試みる。

## 更新と排他

`~/.agents/cli/` の `with-lock` を使い、次の引数で PATH 上の更新コマンドを実行する。

| 環境 | コマンド |
| --- | --- |
| Windows | `with-lock.exe -n pi-update pi.exe update --all` |
| Windows 以外 | `with-lock -n <ロック名> pi update --all` |

Windows では `pi.exe` だけを使い、`pi.cmd` と `pi.ps1` は起動しない。Windows 以外のロック名は `${TMPDIR:-/tmp}/pi-update.lock` とする。

Windows・Linux・macOS では、更新プロセスが終了するまでロックを保持する。同じロックを取得できなければ、待機せずその回の更新を見送る。`with-lock` または更新コマンドがない場合も更新を見送る。

## セッションへの影響

`with-lock` は標準入出力と標準エラーを切り離して detached で起動する。セッション開始は更新を待たず、pi と更新は互いの終了を妨げない。起動時の同期例外、非同期の起動エラー、更新失敗のいずれもセッションに影響しない。
