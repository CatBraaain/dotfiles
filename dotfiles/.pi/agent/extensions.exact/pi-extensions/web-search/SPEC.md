# web-search拡張機能Spec

pi に **Web検索** と **URL取得** の2つのツールを追加する。この仕様はツールの入出力と起動時の制約を定める。検索・取得の動作は [`browse` CLI の仕様](../../../../../.agents/cli.exact/browse/SPEC.md)（以下 **CLI spec**）に従う。

## ツール一覧

| ツール | 入力 | 出力 |
| --- | --- | --- |
| web_search | 検索クエリ1つ ＋ lang（任意） | 検索結果（最大10件・Markdown） |
| web_fetch | URL1つ | ページ本文（Markdown）＋タイトル（タイトルはTUIの結果行表示のみに使い、ツール出力本文には含めない） |

## 実行

各ツールは、セッションの作業ディレクトリを使い、pi のプロセス環境を継承して、配置済みの `browse` をシェルなしで起動する。登録 Bash を経由せず、pi と同じユーザー権限で動作する。実行ファイルの配置は「CLI実行ファイルのパス解決」に従い、ツール入力では変更できない。

| ツール | CLI 引数 |
| --- | --- |
| `web_search` | `search` `<query>`（lang 指定時は `--lang` と `<lang>`）`--json` |
| `web_fetch` | `fetch` `<url>` `--json` |

入力は個別の引数として渡す。NUL を含む引数は起動前に拒否する。URL の扱いは CLI spec に従う。

stdout と stderr は分けて回収する。実行時間の上限は300秒、回収する出力の上限はストリームごとに64 MiB とする。中断・期限超過・出力上限超過では起動した子プロセスを停止し、部分出力を成功として扱わない。

| CLI の結果 | ツールの結果 |
| --- | --- |
| 正常終了で stdout が JSON | 本文と details へ変換する（§出力変換） |
| 非ゼロ終了 | stderr をエラーメッセージにする。stderr が空なら `<CLI名> exited with code <code>` |
| 起動失敗・中断・期限超過・シグナル終了・出力上限超過 | 原因をツールエラーとして返す |
| stdout が JSON でない | ツールエラー。`<CLI名>: CLI stdout is not JSON` |

## 出力変換

### web_search

stdout の JSON（CLI spec `--json` のフィールド参照）から、本文Markdown と details を作る。

本文は CLI の markdown出力（CLI spec「markdown出力の構造」）と同じ形式。1行目に `**Query:** "<クエリ>" - **Engines:** <engine> - **Took:** <秒>s` を置き、続けて結果ごとに `### <番号>. <タイトル>`、`**<表示URL>** - <type>`、スニペット、`-> <URL>` の順のブロックを置く。欠損フィールドの行は省略し、タイトル欠損は URL、それも無ければ `(no title)` とする。results は CLI が rank順・上位10件に整形済みのため、そのまま順に番号を振る。

details は `{ engine, tookMs }`。

### web_fetch

本文は stdout の JSON の `body` をそのまま使う。details は `{ backend, title, fallback, tookMs }`（`title` は JSON に無いとき省略、`fallback` は `fallbacks` があるときだけ `backend: error; ...` 形式で追加）。

## 検索・フェッチの振る舞いの委譲

backend の順序とフォールバック、challenge / captcha再試行、タイムアウト、openserp / camoufox常駐サーバーの起動待ち、同一種類コマンドの直列化（`with-lock` による再spawn を含む）、Reddit / StackOverflow の専用取得経路は、すべてCLI spec に従いCLI が行う。この拡張側では実装しない。

環境変数 `OPENSERP_BASE_URL` / `CAMOUFOX_BASE_URL` は子プロセスへ継承され、CLI側の規則（CLI spec「前提と依存」）で解釈される。

## camoufox の表示モード（Xvfb headed と x11vnc）

camoufox server の表示モード（Linux既定の Xvfb `:99` 上の headed と x11vnc による人間への画面引き取り、`CAMOUFOX_HEADLESS`）、server実行環境の上書き（`CAMOUFOX_EXECUTABLE_PATH`・`CAMOUFOX_PLAYWRIGHT_CORE`）、SIGINT / SIGTERM終了時の後始末は、CLI spec「camoufox server のモード」節の正本に従う。この拡張は表示モードに独自の振る舞いを持たず、関連する環境変数も特に設定しない。

## CLI実行ファイルのパス解決

`browse` の配置ディレクトリは、この拡張のディレクトリから5階層上の `.agents/` 配下で解決する。source tree の `dotfiles/.pi/agent/extensions.exact/pi-extensions/web-search/` からは `dotfiles/.agents/cli.exact/`、展開後の `~/.pi/agent/extensions/pi-extensions/web-search/` からは `~/.agents/cli/` を使う。

環境変数 `BROWSE_CLI_DIR` を設定したときは、そのディレクトリを配置ごとの既定ディレクトリの代わりに使う（テスト・開発用）。起動対象は `<配置ディレクトリ>/browse`、Windows では `<配置ディレクトリ>/browse.exe` のコンパイル済みファイルとする。source tree から利用するときも、`BROWSE_CLI_DIR` でその実行ファイルの配置先を指定できる。

## 表示（TUI）

ツールの表示（コール行・結果行）は chat-renderer 拡張が担う。表示形式は [chat-renderer の仕様](../chat-renderer/SPEC.md) に従う。失敗時は `onUpdate` と最終結果の両方でエラー details を渡す。

## 環境変数

| 変数 | 影響 |
| --- | --- |
| `BROWSE_CLI_DIR` | `browse` 実行ファイルの配置ディレクトリ（既定は source tree で `.agents/cli.exact`、展開後は `.agents/cli`） |
| `CAMOUFOX_BASE_URL` | 子プロセスへ継承し、CLI側で解釈される |
| `OPENSERP_BASE_URL` | 子プロセスへ継承し、CLI側で解釈される |
