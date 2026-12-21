# tickets仕様

## 対象と目的

tickets は、pi の LLM に ticket CLI（`dotfiles/.agents/cli.exact/ticket/` の展開先は `~/.agents/cli/ticket`、Windows では `~/.agents/cli/ticket.exe`）の操作手段を tool として提供するpi extension である。5つのチケット操作ツールを `pi.registerTool` で登録する。

ストアとCLIの契約は [ticket CLI仕様](../../../../../.agents/cli.exact/ticket/SPEC.md) に従う。本書は、このCLIを呼び出すpi拡張の構成、tool引数の変換、実行、結果とエラー、依存を定める。ストア操作はCLIに委ねる。

## 構成

```text
extensions.exact/pi-extensions/tickets/
├── extension.ts      # extension 本体
├── extension.test.ts # bun:test によるテスト
└── SPEC.md           # 本ファイル
```

- `extension.ts` は、tool登録、tool引数から CLI引数へのマッピング（`buildListArgs` / `buildShowArgs` / `buildCreateArgs` / `buildSetArgs` / `buildEditArgs`）、CLI実行、JSON引数追加（`appendJsonFlag`）、runner型 `TicketCliRunner`、description と promptSnippet の組み立て（`ticketToolDescriptions` / `ticketToolPromptSnippets`）を exportする
- `extension.test.ts` は上記export と登録tool の実行経路を検証する。CLI呼び出しの引数と結果を、登録Bashのないcontext と専用のテスト実行ファイルで検証する

## 登録tool

各toolのdescriptionは、対応CLIサブコマンド、引数、selectorの完全ID・一意prefix・`next` と省略時の既定、project選択とcwd既定を説明する。

| tool | 対応CLIサブコマンド | 引数 |
| --- | --- | --- |
| `ticket_list` | `list` | `status`（string[]、任意）/ `project`（string、任意）/ `all`（boolean、任意） |
| `ticket_show` | `show` | `selector`（string、任意。省略時は `next`）/ `project`（string、任意） |
| `ticket_create` | `create` | `title`（string、必須）/ `body`（string、任意）/ `status`（string、任意）/ `after`（string、任意）/ `project`（string、任意） |
| `ticket_set` | `set` | `selector`（string、任意。省略時は `next`）/ `status`（string、任意）/ `after`（string または null、任意）/ `project`（string、任意） |
| `ticket_edit` | `edit` | `selector`（string、任意。省略時は `next`）/ `old`（string、必須・空でない）/ `new`（string、必須）/ `project`（string、任意） |

## CLIへの引数変換

| tool・入力 | CLIへの変換・起動前の検証 |
| --- | --- |
| 共通 | セッションcwdはproject の既定値を解決するデータとしてCLIに渡す。`project` 指定時は `--project` に渡す |
| `ticket_list` | `status` をCLIのstatus指定に、`all` を全project指定に変換する。空のstatus配列は未指定として渡す。`--json` を付ける |
| `ticket_show` | `selector` を位置引数に渡し、省略時はCLIの既定に従う |
| `ticket_create` | `title`・`body`・`status`・`after` のうち渡されたkeyだけをCLIのJSON引数に含める |
| `ticket_set` | `status`・`after` のうち渡されたkeyだけをCLIのJSON引数に含める。両方未指定ならCLIを起動せず失敗する |
| `ticket_edit` | schemaで空の `old` を起動前に拒否する。`old` と `new` は `--` の後にliteralな位置引数として渡す |

`ticket_show`・`ticket_set`・`ticket_edit` のselectorは、指定時に `--` の後ろの位置引数として渡す。省略時はCLIの既定に従う。オプションの値は一つの引数として渡し、モデル入力からオプションやサブコマンドは追加しない。

## 実行と中断

5つのtoolは、配置済みの絶対パスの `ticket`（Windows は `ticket.exe`）を、対応する固定サブコマンドでシェルなしで起動する。登録Bashの有無に依存しない。子プロセスの作業ディレクトリは実行ファイルの配置先とし、セッションcwdから環境や実行ファイルを読み込まない。子プロセスの環境変数は固定のメンバー（`HOME` と `USERPROFILE` はホームディレクトリ、`TICKET_ABORT_PIPE` は `1`、`SYSTEMROOT` と `ProgramW6432`・`ProgramFiles`・`ProgramFiles(x86)` は pi のプロセス環境の値）だけを渡す。`TICKET_HOME` は、pi のプロセス環境に設定され空でないときだけ同じ値を渡す。`ticket dispatch status --json` には `--session-cwd` を付けず、照会に必要な `pi-mux` の配置先（ホームディレクトリ直下の `.local/cli`）だけを `PATH` に設定する。

stdout・stderrを別々に回収し、CLIの終了と両方の出力の回収が終わってから結果を返す。回収上限は両方を合わせ、pi SDK の `exec` 既定と同じく、256 MiB とランタイムの文字列長上限の小さい方とする。超過したらCLIに中断を伝え、部分出力を返さない。

中断済みなら起動しない。子プロセスの起動が確認でき、中断されていない場合だけ、stdin でCLIに開始許可を送る。中断時は stdin を閉じ、CLIの終了を待ってtool failureとする。開始許可を送る前の中断ではストアは変更されない。許可を送った後の中断では、すでに開始した書込みが確定する場合がある。ツール固有の実行時間制限は設けない。

## 結果とエラー

`ticket_list` は CLI を1回実行する。成功時は一覧のJSONから、CLIのテキスト出力と同じ順序・表記・末尾改行で `content` を作る。CLIが成功してもstdoutが有効な一覧のJSONでなければtool failureとして返す。

ほかのtoolは初回に `--json` なしで実行し、成功時はstdoutのテキストを空白・改行も含めて `content` にそのまま格納する。各コマンドのテキスト形式はCLI仕様に従う。

`ticket_create` は、作成に成功し、`create` の出力の `status` が `open` の場合だけ `ticket dispatch status --json` で稼働状態を照会する。照会結果にかかわらず作成は成功として返す。`open` 以外は作成結果だけを返す。

| 照会結果 | `content` の作成結果に追記する警告 |
| --- | --- |
| `running: true` | なし |
| `running: false` | dispatcher 停止中: `open` のチケットは自動では着手されない。 |
| 照会失敗（非0終了、JSON不正、`running` が真偽値でない場合など） | dispatcher の状態を確認できなかった。 |

この照会を除き、CLIの非0終了と実行不能はtool failureとして返す。CLIのstderrから末尾の改行を1個だけ除いたテキストを `Error` としてthrowし、piがtool呼び出しを失敗として報告する。stderrが空ならエラーメッセージを使う。

toolのcontentは最大50 KiBまたは2,000行とする。上限を超えるときは先頭を返し、上限・全体量・完全本文をCLIで得る旨をmarkerに含める。

- `ticket_list`: 切詰め時は、表示の元になった `ticket list --json` の配列全体を `details` の値にする。切詰めがなければ `details` を設定しない。
- `ticket_show`: 切詰め時は同じ引数に `--json` を付けてCLIを再実行し、`details` に完全JSONを格納する。
- 書込toolは表示の切詰めを理由に再実行しない。

## 書込順序

`ticket_create`・`ticket_set`・`ticket_edit` はsequentialにdispatchし、同じassistant response内の書込callをmodel orderで実行する。

## 依存

| 依存 | 用途 | 場所 |
| --- | --- | --- |
| `typebox` | tool引数の schema | pi本体が拡張向けに提供（`agent/package.json` 未記載） |
| `@earendil-works/pi-coding-agent` | `ExtensionAPI`・`truncateHead` 等の型と関数 | `agent/package.json` の devDependencies |
| `bun:test` / `node:assert/strict` | テスト | `@types/bun`（devDependencies）、Bun組み込み |
