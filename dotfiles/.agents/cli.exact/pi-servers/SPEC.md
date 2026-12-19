# pi-servers Spec

`~/.agents/cli/pi-servers`（windows は `pi-servers.exe`）は、pi の update を担う。`start`（引数なしも同じ）は pi 起動時に1回実行される priming で、detached で実行され、二重実行がありうるため、**個々のタスクは二重実行に耐えること**を契約とする。`stop` は `pi-mux` の `stop` / `restart` から呼ばれるが、停止対象のタスクは現在無いため、何も起動せず終了コード0 で終わる。この spec はスクリプトが現在担当するタスクの契約であり、タスクの追加・削除はこの spec とスクリプトの同時更新を要求する。実行の前提と、タスクごとの health check・起動コマンド・ロック・二重実行への耐性をこの spec が固定し、それ以外の実現方法は実装に委ねる。

```
usage: pi-servers [start | stop]
```

上記以外の引数は usage を stderr へ出力し、終了コード1 で終了する。`update` 引数（usage には出ない）は「pi update」の表の windows の場合に限る。

## 実行の前提

| 項目 | 契約 |
| --- | --- |
| 呼び出し元 | `start` は pi拡張 `startup`（detached で呼ぶ。OS を問わず直接実行する）。Windows の pi update では、スクリプト自身も `update` 引数付きで自身を detached に再実行する。`stop` は `pi-mux` の `stop` / `restart`（完了を待つ） |
| 複数回実行 | 許容する。各タスクが自身で冪等性を持つ |
| 完了待ち | `start` ではしない。全タスクを fire-and-forget で起動して即座に終了する。`stop` では完了を待つ。`update` 引数付きの実行は「pi update」の表の windows の場合に限り、pi update だけを行い、更新プロセスの終了を待つ |
| 失敗 | `start` の失敗は呼び出し元（harness の起動）に影響しない。`stop` の失敗は終了コードで伝える |
| 終了コード | `start` は常に 0。`stop` は常に 0 |

## タスク

| タスク | health check | 起動コマンド | 二重実行への耐性 |
| --- | --- | --- | --- |
| pi update | なし | 環境ごとに異なる（「pi update」の表） | ロック取得失敗時はスキップ。取得したロックは更新プロセスの終了まで保持する |

- pi update はスクリプトの起動ごとに実行対象となる。環境に応じた起動先を解決できない場合はスキップする。`--all` により pi本体とパッケージの両方を更新対象にする

### pi update

| 環境 | 起動コマンド（detached） | ロック |
| --- | --- | --- |
| Windows | `~/.agents/cli/pi-servers.exe update` | 再実行されたプロセスが名前付きパイプ `\\.\pipe\pi-update` をロックとして取得できたときだけ、PATH 上の `pi.exe` に `update --all` を渡して終了を待つ。ロックはそのプロセスの終了とともに OS が解放する |
| Windows 以外で `~/.agents/cli/with-lock` があり、`pi` が PATH にある | `~/.agents/cli/with-lock -n <ロック名> pi update --all` | Linux では `with-lock` が更新プロセスの終了までロックを保持し、保持プロセスの終了時に OS が解放する。その他の環境ではロックせずに実行する |
| Windows 以外で `~/.agents/cli/with-lock` が無い、または `pi` が PATH に無い | 起動しない | なし |

Windows で PATH 上に `pi.exe` がなければ更新をスキップする。`pi.cmd` と `pi.ps1` は起動しない。

ロック名は `${TMPDIR:-/tmp}/pi-update.lock` とする。

## スコープ外

- タスクの成功・失敗の通知、ログの集約
