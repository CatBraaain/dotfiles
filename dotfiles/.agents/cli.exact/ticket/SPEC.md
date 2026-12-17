# ticket spec

`ticket` は `~/.agents/tickets/` の Markdown ticket を操作するCLIである。CLIの利用者と保守担当に向け、ストア形式、コマンドの入出力と実行結果を定める。

## ストアと安全境界

- 1 ticket は `~/.agents/tickets/<project>/<YYYYMMDD-HHMMSS>.md`。ストアルート `~/.agents/tickets` は、環境変数 `TICKET_HOME` が設定され空でないときは `<TICKET_HOME>/.agents/tickets` である。ID は拡張子を除くファイル名、順序は ID の辞書順
- `TICKET_HOME` はストアの位置にだけ効く。`~/projects/<project>`、tmux socket、セッション保存先など、ストア以外のパスはホームディレクトリを使う。ストアの基点（ホームディレクトリ、`TICKET_HOME` 設定時は `<TICKET_HOME>`）は、実パスへ解決したうえでリンクや再解析点でない通常のディレクトリとして開けることを確認する。開けない場合は終了コード1とし、ストアを作成しない
- frontmatter は `status`（必須）と `after`（任意、単一ID）を持つ。本文の最初の H1 を title とし、なければ ID を title とする
- `project` は空でなく、`/`、`\`、NUL を含まず、`.` と `..` ではない単一のパス要素である。Windows ではデバイス名、代替データストリーム、末尾のピリオド・空白など、通常のパス要素と異なる解釈をされる名前も拒否する
- チケット操作は通常のディレクトリのストアとproject を使う。リンクや再解析点でそれらを別の場所に置き換えられない。チケットと復旧journal は単一リンクの通常ファイルに限る。危険な形状や、ストア内への限定を確認できない場合は終了コード1とする。全projectの列挙では、ディレクトリでない項目をproject として扱わない
- 専用ツールからは、固定サブコマンドに続く `--session-cwd <absolute-path>` でprojectの既定値を解決するディレクトリを受け取る。ファイル操作はホームのストア内に限定し、セッションcwd をストアとしては使わない
- `after` は同一project内の ID または一意な ID接頭辞で指定する。保存時は完全な ID に正規化する
- `status` は `draft`、`open`、`blocked`、`locked`、`closed`、`cancelled` のいずれか
- 同じfrontmatter内の `status` または `after` の重複は破損である。読み書きコマンドは失敗し、`check` は `invalid-frontmatter` として報告する

専用ツールの実行先は Linux と Windows である。Linux は Landlock ABI 3 以上を必要とし、適用できなければ失敗する。境界は実行時に開いたストアルートの実体である。別プロセスによるルート自体の改名は防がない。Windows ではストアの階層を開いたまま固定し、再解析点は辿らない。ファイルの発行と置換は、検査済みの一時ファイルを同じディレクトリ内で改名する。置換先の名前の参照先を書き換えず、名前が指すディレクトリエントリを置き換える。並行書込みに対し、事前検査した置換先の末端と実際に置換した末端が同じであることは保証しない。

専用ツール経路では stdin の先頭の1バイト `S` が開始許可である。許可なしの EOF や不正な開始バイトは中断として扱い、プロジェクト解決やストア操作へ進まない。許可後の EOF は、中断を通知する。

専用ツールで既定project を求める Git は、Linux の `/usr/bin/git` または Windows の Program Files にある Git for Windows 本体に限る。利用できなければセッションcwd のbasename を使う。中断時は実行中の Git の終了を待ち、未着手の書込みへは進まない。すでに開始した書込トランザクションは、中断通知を理由に途中で停止しない。

## 共通の振る舞い

| 条件 | 結果 |
| --- | --- |
| `-p/--project <name>` | project指定に対応するコマンドで、指定project を使う |
| project未指定 | project単位の操作では、Gitリポジトリ内なら main worktree の basename、それ以外なら cwd の basename を使う |
| `-a/--all` | `list` / `check` で全project を横断する。project指定は無視する |
| 対象project のチケットストアがない | 起票条件を満たす `create` はストアを作成し、その他は終了コード1 |
| `--json` | 成功時stdout は単一JSON。失敗時stdout は `{ "error": "..." }`、stderr は同じ1行、終了コードは失敗種別に従う。省略時はテキスト出力になり、`check` は `ok` または `file: kind: detail` 行、`list` は 1 ticket = 1行の tab区切り、`show` はフィールド行と本文、`create` / `set` / `edit` は `created` / `updated` 行に共通フィールドを続ける |
| `--` | 後続を位置引数として扱う |
| I/O例外 | stderr に 1行を出し終了コード1。書込みトランザクションは復元し、復元不能なら次の書込み前に journal から復元する |

終了コードは成功が 0、値・状態・環境・I/O の不備が 1、未知の flag/command、必須引数不足、JSON の型不備、許可外key、空 `set`、空 `edit.old` が 2 である。書込みコマンドは validation failure時に ticket を変更しない。

## 排他と原子性

- `create`、`set`、`edit` は projectごとの排他区間で、読込み、検証、書込み、依存解放を直列化する
- `create` は排他的ファイル作成で ID を確保する。同一秒の競合時は次秒以降の ID で再試行し、既存ticket を上書きしない
- 1コマンドの複数ticket更新は journal と一時ファイルを用いる。すべての次内容を準備してから置換し、失敗時は既に置換した内容を復元する。復元はjournal 全体が妥当で、すべての変更先が同じproject の通常のチケットファイルであると確認してから行う。検証に失敗したjournal は書き換えずに残す
- `set` が `closed` にする場合、排他区間内で再読した `status: blocked` かつ `after` が対象ID の ticket だけをすべて `open` にする

## セレクタ

`show`、`set`、`edit` の selector は完全ID、一意な接頭辞、または `next`。省略時は `next`。複数候補、不存在、actionable ticket不在は終了コード1。actionable は `status: open` かつ `after` が未設定または参照ticket が `closed` の ticket である。

## after と status

`after` の設定先は存在し、`closed` / `cancelled` でなく、循環を作らないticket である。未解決の after を status明示なしで設定すると `blocked`、`after: null` を status明示なしで blocked ticket に設定すると `open`。status明示時はその値を優先する。

## コマンド

### `ticket list [-s|--status <s>[,<s>...]] [-p|--project <project>] [-a|--all] [--json]`

位置引数を指定すると usageエラー（終了コード2）とする。

既定では open ticket を出力する。`-s` は指定status だけを出力する。テキスト出力は `[project<TAB>]ID<TAB>status<TAB>title` 形式の 1 ticket 1行で、0件のときは `no tickets` を出す。`--all` 時だけ `project` を前置する。JSON共通フィールドは `id`、`status`、`after`（未設定は `null`）、`title`、`path`、`--all` 時だけ `project`。

### `ticket stats [--json]`

全project の ticket を、project別・status別に集計する。project名の辞書順に出力し、status は `draft`、`open`、`blocked`、`locked`、`closed`、`cancelled` の順とする。ticket がないproject も各件数を0として出す。

テキスト出力は先頭行を列見出し、以降を1 project 1行とし、全project行の後に区切り行、さらに total 行を続ける。total 行は先頭列に `total`、各status列に全projectのそのstatusの件数の合計を出す。区切り行は total 行の直前に出し、各列にその列の表示幅と同数の `─` を出す。先頭列の見出しは `project`、件数列の見出しは各status名である。列間は半角スペース2個とし、各列を次の規則で整列する。幅は文字数ではなく端末上の表示幅で求め、日本語の全角文字は半角文字2個分として扱う。

| 列 | 幅 | 揃え |
| --- | --- | --- |
| project名・total | 見出し、全project名、`total`の最大表示幅 | 見出し・名前とも左揃え |
| 各statusの件数 | 見出し、全projectの件数の十進表記、total行の合計の十進表記の最大表示幅 | 見出し・件数とも右揃え |

JSON は `project` と各status名をkeyとする件数を持つオブジェクトの配列である。project が0件なら、テキストは `no tickets`、JSON は空配列を返す。ストアルートの不存在と不正なticket は終了コード1とし、部分的な集計結果を返さない。

位置引数と未対応のオプションは usageエラー（終了コード2）とする。

### `ticket show [<selector>] [-p|--project <project>] [--json]`

ID、status、after、title、本文全体を返す。テキスト出力は `id:`、`status:`、`after:`、`title:` の各フィールド行、空行、`body:` 行、本文の順で、本文の末尾空白・改行を保持する。JSON は共通フィールドと末尾空白・改行を保持した `body` を返す。

### `ticket create <json> [-p|--project <project>] [--json]`

project の指定方法や起票時の status にかかわらず、`~/projects/<project>` がディレクトリであることを起票条件とする。存在しない、ディレクトリでない、または確認できない場合は、対象パスを含むエラーを返して終了コード1で終了する。チケットもチケットストアも作成・変更しない。

JSON は必須の `title` と任意の `status`、`after`、`body` を持つ。作成するファイルでは frontmatter終端と H1 の間に空行を1行置く。body は H1 の後の空行を挟んで置く。after が未解決で status未指定なら blocked で作る。成功時は `created <id>` に status、after、path を続けるテキスト、または JSON共通フィールドを返す。

### `ticket set [<selector>] <json> [-p|--project <project>] [--json]`

JSON の許可key は `status` と `after` だけであり、少なくとも一方を含む。frontmatter と status連動を更新する。`status: closed` は上記の原子操作で依存ticket を解放する。成功時は `updated <id>` に status、after、path を続けるテキスト、または JSON共通フィールドを返す。

### `ticket edit [<selector>] <old> <new> [-p|--project <project>] [--json]`

frontmatter を除く本文全体（H1 を含む）の literal な `<old>` を検索する。正確に 1回なら `<new>` へ置換する。0回または複数回なら出現数と現在本文を stderr に出し、変更しない。空の old は usage error、空の new は削除である。成功時は `updated <id>` に status、after、path を続けるテキスト、または JSON共通フィールドを返す。

### `ticket check [-p|--project <project>] [-a|--all] [--json]`

frontmatter、重複field、status、missing after、after cycle を検証する。問題の JSON要素は `file`、`kind`、`detail` を持つ。問題なしは `ok` または空配列を返す。

### `ticket dispatch`

dispatcher は ticket store から起動可能な ticket を探してプロンプトを生成し、tmux 上に ticketごとの piセッションを起動する。ticket の status とセッションの有無を監視し、空いた稼働枠へ次の起動可能ticket を補充する。稼働枠とは、その dispatcher が監視し、今回の実行でまだ解放していない piセッションごとの枠を指す。

| コマンド | 動作 |
| --- | --- |
| `ticket dispatch status` | dispatcher の稼働状態と、チケットに割り当てられた現存セッションをテキストで表示する |
| `ticket dispatch status --json` | dispatcher の稼働状態・設定と、全project の対象区分を JSON で取得する |
| `ticket dispatch start [options]` | dispatcher を detached tmuxセッションで起動する。稼働中なら置き換える |
| `ticket dispatch [options]` | `start` と同じ動作 |
| `ticket dispatch stop` | dispatcher を停止する |
| `ticket dispatch one --project <project> <id>` | 指定した ticket 1件を手動で起動する |
| `ticket dispatch --help` | usage を stdout に表示し、終了コード0を返す。dispatcher や ticket store は参照・変更しない |

dispatcher は同じ専用 tmux socket に最大1つ。呼出時のディレクトリ・worktree や対象project に依存せず同じ dispatcher を操作する。Linux では、同じ socket パスを指す別表記やシンボリックリンク経由の操作も、socket の作成前から同じ排他を使う。

Linux の `start` と `one` は、専用サーバーが停止中なら pi-mux で起動する。未初期化なら `pi.conf`・世代・snapshot hook を設定し、保存会話は復元しない。

Windows ネイティブでは、[pi-mux の専用管理先](../../../.local/cli.exact/pi-mux/SPEC.md#管理先と起動権) を使い、WSL を必要としない。`start` と `one` にも以下の共通ルールを適用する。専用管理先が初期復元済みで稼働中でなければ、`start` と `one` は管理先を初期化せず、理由を stderr に表示して終了コード1を返す。

#### 入力と配置

dispatcher の cwd は呼出時の cwd。新規pi の cwd は ticket が属するproject の `~/projects/<project>` とする。起動先のGitリポジトリや main worktree の basename に置き換えない。

| start のオプション | 既定値 | 内容 |
| --- | --- | --- |
| `--include <project>` | 指定なし | 指定なしなら全project。1つ以上指定した場合は指定値の集合だけを対象とする |
| `--exclude <project>` | 指定なし | 繰り返し指定でき、対象から指定値の集合を除く。両方で指定したproject は除外する |
| `--max N` | `5` | 全project と選択した状態で共有する、自動補充に使う稼働数の上限。1以上の整数 |
| `--status <status>` | `open` | `open` または `locked`。繰り返し指定した場合は指定値の集合を対象とする |

include・exclude の値は「ストアと安全境界」のproject名の制約に従い、空白・引用符を保持する。その名前のストアが存在しなくても指定できる。名前が `--` で始まるときは `--include=<project>` または `--exclude=<project>` の形式で指定する。絞り込みはストア名の完全一致で、新規自動起動の候補にだけ適用する。ストアの追加・削除は次の tick で反映する。

| 入出力 | パス・規則 |
| --- | --- |
| 固定本文 | `open` は `dispatch-prompt.md` に ticket ID を埋め込む。`locked` は `dispatch-locked-prompt.md` に対象project、ticket ID、担当会話の完全な ID と履歴ファイルの絶対パスを渡す |
| tmux socket | `pi-mux inspect --paths` が返す専用socket。`PI_TMUX_SOCKET` の解決も pi-mux が行う |
| tick間隔の上書き（テスト用） | `TICKET_TEST_TICK_MS` に0より大きい数値を指定すると、その値をミリ秒としてtick間隔に使う。不正な値・0以下の場合は既定の3秒を使う |

固定本文は dispatch の実行ごとに読み込む。作業ディレクトリにテンプレートを用意する必要はなく、ソースからの実行とコンパイル済みCLI のどちらでも同梱本文を使う。dispatch は ticket と作業ディレクトリの既存ファイルを変更しない。dispatch の引数、ticket読取り、ログ、終了条件は本節に従う。

#### 固定プロンプト

生成するプロンプトの内容の正本は CLI同梱の `dispatch-prompt.md`（`open`）と `dispatch-locked-prompt.md`（`locked`）とする。どちらも通常の pi セッションとして起動し、状態によって渡す初期プロンプトを選ぶ。`locked` のプロンプトはチケットと旧会話の記録を確認し、このセッションで対処を続けるか、旧セッションの再開を提案するかの判断を求める。旧セッションを開く場合だけ、その会話IDを示して会話内で新たにユーザーの承認を得るよう求める。

#### status

`ticket dispatch status` は呼出時の cwd にかかわらず同じ管理先を照会する。

`--json` を省略すると、dispatcher の稼働・停止、稼働中の設定上限 `max`、チケットに割り当てられた現存セッション数をテキストで表示する。セッションがあれば `project/ID` とセッション名を1件ずつ並べる。件数は停止中も表示し、0件なら一覧を省略する。チケットの完了や dispatcher の停止後も残るセッションを含むため、この件数は使用中の稼働枠の数とは異なる。件数と一覧には、同じ管理先の `pi-mux inspect --dispatch-inventory <socket>` が返す全セッションを使う。dispatcher の include・exclude では絞らず、ticket store は読み取らない。状態・設定・一覧を確認できない場合は stderr に理由を表示し、終了コード1を返す。

`--json` を指定すると、確認した dispatcher の状態を単一の JSON として返す。

| 条件 | 標準出力 |
| --- | --- |
| 稼働中 | `running: true`、既定値で補った現在の設定 `max`・`include`・`exclude`・`statuses`、および `projects` |
| 停止中 | `running: false` と `projects` のみ |
| 状態・稼働中の設定・project 一覧を確認できない | 共通の `--json` エラー形式。終了コード1 |

`include`・`exclude` は展開した対象一覧ではなく、起動時に指定したproject名の集合を配列で返す。`projects` は、ticket store 直下の全project フォルダを名前の辞書順で並べた `{name, included}` の配列とする。稼働中の `included` は、現在の include・exclude の規則に照らして自動起動の対象なら `true`、対象外なら `false`。停止中は全項目が `null`。空のproject フォルダも含め、ticket ファイルは読み取らない。ストアルートが存在しないか空なら `projects` は空配列とする。

#### start と stop

| 条件・操作 | 結果 |
| --- | --- |
| dispatcher が起動済みで start | 新しい設定を事前検証し、既存の dispatcher用セッションだけを終了して作り直す。成功時は `dispatcher restarted: <セッション名>` を stdout へ出す。事前検証が失敗した場合は稼働中の dispatcher を保持する |
| dispatcher が未起動で start | 固定本文・対象範囲の ticket store を事前確認し、detached tmuxセッション `ticket_dispatch_all` を作る。成功時はセッション名を stdout へ出す |
| dispatcher の起動確定 | 終了コード0で戻る。起動確定は dispatcher用セッションの作成成功を指す。dispatcher 本体の開始と全ticket の完了は待たない |
| dispatcher が起動中で stop | dispatcher用セッションだけを終了し、停止した旨を stdout へ出して終了コード0。起動済みpi は作業を続ける |
| dispatcher が未起動で stop | 停止済みである旨を stdout へ出して終了コード0 |

dispatcher の start・stop・status・one と定期処理（tick）は、pi-mux の `inspect --dispatch-target` が返す値で SQLite ロック先を選ぶ。`lockRoot` が `null` なら `/tmp/ticket-dispatch-<lockKey>.sqlite`、絶対パスなら `<lockRoot>/ticket-dispatch/<lockKey>/lifecycle.sqlite` を使う。同じ管理先を指す別表記は同じロックを使い、別の管理先とは互いに待たない。管理先の照会に失敗した操作は、ロック先を推測して続行しない。ロックは本節で定める start の直列化区間、stop の停止確認まで、status の状態・設定の読取、one のチケット再確認から起動結果まで、および下記の tick の排他区間（チケット・在庫の再確認から枠の更新・起動の判定まで）を保護する。

同じ管理先の start は事前確認から起動確定までを直列化する。事前確認を通った時点で start を受理し、後から受理されて起動に成功した設定を有効にする。呼出元でコマンドを実行した時刻では順序を決めない。以前のバージョンの dispatcher が残っている場合も、start はこの CLI の dispatcher であると照合したものをすべて停止してから起動する。stop は起動先ディレクトリへの移動を行わず、ticket store と起動先ディレクトリに依存しない。

Linux と Windows のどちらでも、dispatcher の操作、稼働中の ticket の在庫取得、pi の起動は pi-mux に委ねる。在庫照会が非0で終了した場合など、在庫を確認できない tick では、稼働枠の解放も新規起動も行わず、次の tick を待つ。ほかの dispatch 操作がロックを保持していて、tick が待機上限（ロックの取得を待つ上限時間）までにロックを取得できない場合も、稼働枠の解放も新規起動も行わず、その旨を dispatcher のログへ出して、dispatcher を終了せずに次の tick を待つ。dispatcher用セッションの所有をセッション名の一致だけでは認定しない。セッション環境の `TICKET_DISPATCH_ROLE`・`TICKET_DISPATCH_PROJECT`・`TICKET_DISPATCH_WORKER_TOKEN` から、この CLI が起動した dispatcher であり、セッション名に対応するproject の dispatcher であることを pi-mux が確認する。確認できないセッションは所有せず、停止も置き換えもしない。稼働中は、所有を認定した `ticket_dispatch_all` に生存中の pane があることとし、pane の process だけが終了した場合と、dispatcher の終了などで pane が1つも残っていない場合を停止中として扱う。照合の途中でそのセッションが一覧から消えた場合は、そのセッションを対象から外す。

start は事前確認で専用サーバーを識別する値を pi-mux から受け取り、作成直前に同じサーバーであることを pi-mux が再確認する。stop と start による置き換えでは、所有を認定したセッションだけを終了し、名前やセッションIDで停止対象を引き直さない。Windows では、終了対象のセッションを受け持つ psmux の server process を管理先の監査で特定し、その process への認証済み接続でセッションIDと `TICKET_DISPATCH_WORKER_TOKEN` を再照合してから、同じ接続先にだけ停止を送る。照合後に接続先の process が変わった場合は停止しない。Linux では、終了対象の server を pid と起動時刻で照合し、変わっていれば停止しない。停止は対象の終了と、そのセッションIDが一覧から消えたことを確認してから完了し、置き換えでは確認の後に次の作成に進む。セッション一覧の取得や所有の照合に失敗した場合は、不在や停止成功として扱わずエラーとする。

start は、全project の ticket CLI が起動した残存pi を起動済み・稼働中として引き継ぐ。引き継いだpi のセッション名と cwd は保持し、同じ ticket の pi は二重起動しない。絞り込みの対象外にあるpi も稼働数に含め、残存pi の数が今回の `--max` 以上なら、その数が上限未満になるまで自動補充を待つ。

`locked` の履歴検索は、Pi の通常の保存先と、対象 cwd に適用されるカスタム保存先の通常履歴・アーカイブを対象とする。カスタム保存先と新規会話の保存先は、呼び出し元の `PI_CODING_AGENT_SESSION_DIR` が空でなければその値を優先し、未設定・空文字なら通常の保存先設定に従う。tmux server の環境にだけある値は使わない。

start の成功は、その後の監視継続や pi起動成功を保証しない。ソースからのCLI起動とコンパイル済みCLI のどちらでも同じ動作を提供する。

#### one

`one` では `--project` と完全な ticket ID を必須とする。指定project の ticket store から該当する1件を選び、`~/projects/<project>` を cwd として「固定プロンプト」と「piセッションの起動」の規則で piセッションを起動する。dispatcher の起動・停止は行わず、稼働数が `--max` 以上でも手動起動できる。

指定した ticket が存在しない、起動時点で `open` の actionable 条件を満たさない、または起動済みなら、終了コード1で拒否する。`one` で起動済みと判定するのは、同じ tmux socket に対象project と ID の組に対応する ticket CLI 所有の piセッションが現存する場合に限る。

対象cwd が存在しない、ディレクトリでない、または移動できない場合は、新規セッションを作らず終了コード1で終了する。pi-mux から起動確定を受け取れなかった場合は、理由を stderr に出して終了コード1で終了する。

#### piセッションの起動

ticket はproject と ID の組で識別し、異なるproject に同じ ID があっても別ticket として起動・監視する。手動起動と自動起動が同じ ticket を同時に選んでも、piセッションの起動は1回に限る。

自動起動と `one` のセッション名は、固定の接頭辞 `handle_`、project名をUTF-8として小文字の16進表記にした文字列、`_`、ID の `.` を `_` に全置換した文字列を連結した名前とする。

起動対象ごとに生成した prompt の内容全体を単一引数として `pi` へ直接渡す。本文の空白・引用符・末尾改行を保持する。

pi-mux は `open` では同じ project と ID の pi、`locked` では担当会話の存在を、名前の衝突より先に判定する。不在でも、既存セッションと名前が完全一致する場合や作成時に同名で競合した場合は、そのセッションを変更せず、その ticket の起動失敗を記録する。衝突したセッションを稼働中として扱わず、今回の実行中はその ticket を再起動しない。

`open` の自動起動で名前が衝突した場合や起動結果を確認できなかった場合、または `locked` の起動で名前が衝突した場合は、`tmux new-session failed for <セッション名>: <エラー内容>` を dispatcher の stderr と stdout へ出す。`open` で起動確定・既存・名前衝突のどれも判定できなかった場合は、その起動を `launch-unconfirmed` として診断ログに記録し、そのチケットを起動済みには含めない。次の tick 以降、空き枠があれば他の起動可能ticket と同じ規則で再び起動する。再試行でも起動結果を確認できなかった場合は、そのチケットを起動済みとして扱って以後再候補に含めず、`launch-abandoned` を記録する。再試行は1回まで（起動は合わせて上限2回。現在は `locked` の再試行上限と同じ値）。

#### tick と監視の継続

起動時に `dispatcher start max=<max>` を記録する。最初の tick を直ちに行い、その後は3秒ごとに次の順で繰り返す。各 tick でproject一覧を読み直し、絞り込みの対象project の ticket store から起動可能ticket を判定する。対象外のストアでは、稼働枠の解放判定に必要な ticket の status だけを確認する。

各 tick では、下表の判定前に、全project の新たな手動起動を起動済み・稼働中として取り込む。起動応答と稼働一覧の実体照合には、両 OS で [pi-mux が返す `instanceId`](../../../.local/cli.exact/pi-mux/SPEC.md#チケットディスパッチ用の内部起動) の完全一致だけを使う。名前と作成秒が同じでも、実体が変われば新たなセッションとして数える。自動補充に使う稼働数には、手動・自動を問わず、枠を解放していない piセッションを数える。

稼働一覧を取得・検証できない tick では、確認済みの稼働枠を保持し、補充しない。有効な一覧を取得した tick で、起動結果を確認できなかったチケットのセッションが一覧にあれば通常の規則で数え、元の試行の成功とは記録しない。一覧になければ、そのチケットを再候補として同じ tick で空き枠を補充できる。

| 順 | 条件 | 結果 |
| --- | --- | --- |
| 1 | 稼働中ticket の status が `closed`、`cancelled`、`blocked`、`draft` のいずれか | `done <ID> status=<status>` を記録し、piセッションを保持したまま稼働枠を解放する |
| 2 | 1で解放していない稼働中セッションが tmux 上に存在しない | `incomplete <ID> status=<status\|none> session exited without close` を記録し、稼働枠を解放する。その ticket は再起動しない |
| 3 | 稼働数が `--max` 未満で、起動可能ticket がある | 起動可能ticket を ID の古い順に空き枠の数だけ選び、起動する。起動確定を受け取った場合だけ `launched <ID> as <セッション名>` を記録する |
| 4 | 稼働数が0で、起動可能ticket がない | 起動直後でも全件の完了後でも監視を継続し、次の tick で再び起動可能ticket を探す |

1の解放をすべて行ってから2へ進む。同じ tick で解放した稼働枠を3の補充に使う。

起動可能ticket は、選択した状態の条件を満たし、稼働中でも今回の実行で起動済みでもない ticket である。

| 状態 | 起動条件 |
| --- | --- |
| `open` | 「セレクタ」の actionable の条件を満たす。after は同一project 内で判定する |
| `locked` | 履歴から担当会話を一意に特定でき、その会話が pi-mux の専用 tmux socket に存在しないと確認できる。担当不明、稼働中、起動・復元中、照会不明のときは除外して理由を記録する |

担当会話は、そのチケットに `status: locked` を明示した直接の `ticket_set` が最後に成功した会話である。呼び出しと成功結果を照合し、結果のストア内パスと完全な ID でチケットを特定する。更新前の状態は履歴から区別できないため、すでに `locked` だったチケットへの明示的な指定も含む。その後に `locked` 以外への成功結果がある、記録がない、または元の会話を一意に特定できない場合は担当不明とする。手作業や別ツールの変更はこの履歴からは特定できない。稼働の確認範囲は専用 tmux 内に限り、専用 tmux 外での稼働は判定しない。

空き枠があるとき、チケットのファイル世代を控えて候補の履歴をまとめて検索し、対象の起動先 cwd から担当会話を事前照会する。事前照会後、履歴を再検索する。担当会話か履歴パスに変化があった場合や、担当を特定できなくなった場合は、その照会結果を使わない。変化のない履歴の内容は読み直さない。読み取り中に変化した履歴ファイルは1回再読し、それでも検索を完了できなければ、担当不明とは区別して履歴照会不可を記録する。

履歴検索と事前照会の間も、同じ socket 上で別の dispatch 操作を行える。`open` も選択している場合、次の tick までに最初の履歴検索が終わらなければ、検索を続けたまま `open` の起動判定を行う。検索中または新たに見つかった `locked` 候補は、空き枠を消費せず照会結果を待つ。

再検索後は、同じ socket 上の dispatch 操作と排他して、チケットの状態と稼働セッションを読み直し、起動済みを除外して `--max` の空き枠を数え直す。最終確認を呼び出すのは、チケットが引き続き `locked` で、チケットのファイル世代が最初の検索前から変わらず、担当会話の履歴ファイルの世代も再検索時から変わっていない場合に限る。同じ内容への置換も変更とみなす。他の履歴ファイルと履歴の新規追加は再検索で確認できた範囲までを扱う。履歴やストアの書き込みとは排他しない。

担当会話の不在の最終確認と新規 pi の起動は、同じ専用 tmux socket を使い、`pi-mux` の起動・復元など、同じロックを使う操作が間に入らないように一体で行う。この処理が完了するまで、同じ socket 上で別の dispatch 操作による起動・再起動・停止の判定を並行して行わない。

事前照会で pi-mux のライフサイクルロックが競合した場合は、起動せず、後続の tick で1回再照会する。履歴照会不可、再確認での見送り、最終確認での担当会話の存在、または最終確認・起動の結果を確認できない場合は、理由を記録する。以降の tick で起動条件を満たせば1回だけ再試行する。ただし、tmux セッション名が衝突した場合は再試行しない。

`open` と `locked` の両方を指定しても、同じチケットを同時に、または同じ実行中に繰り返し起動しない。対象project の候補をまとめて ID の辞書順に選び、同じ ID はproject名の辞書順にする。ID の日時部分を作成日時として扱う。

引き継いだ ticket、done や incomplete で解放した ticket、再試行上限に達した ticket も今回の起動済みに含まれ、再び起動しない。実行中に store へ追加された ticket と、`after` の解消で open になった ticket は、次の tick から起動可能になる。

#### ログとエラー

ログはローカル時刻の `[YYYY-MM-DD HH:MM:SS] <メッセージ>` を1行として dispatcher の stdout へ出す。ticket別ログでは `<ID>` を `<project>/<ID>` として表示する。呼出元CLI の stdout は start・stop の操作結果を示す。

dispatcher の継続不能なエラー、`open` チケットの起動結果、今回の実行中に再度起動しない理由を、ストアルートの `.ticket-dispatch-<管理先の識別子>.jsonl` に診断ログとして記録する。同じ SQLite ロック先を選ぶ管理先は同じファイルを使い、別のロック先を選ぶ管理先は別のファイルを使う。1行は JSON 1件で、時刻、dispatcher の実行識別子、下表の理由を持つ。チケットごとの記録には project とチケット ID も含める。実行識別子は dispatcher を起動するたびに変わる。

| 記録する場面 | 理由 |
| --- | --- |
| dispatcher が継続不能なエラーで終了する | `dispatcher-error`（`detail` にエラー内容を記録） |
| 自動起動を確認した | `launched` |
| tick の冒頭で既存のチケット用セッションを引き継いだ、または pi-mux が起動前に同じチケットのセッションを見つけた | `existing-session` |
| セッション名が衝突した | `name-collision` |
| 起動結果を確認できず、後続の tick で再試行する | `launch-unconfirmed` |
| 起動結果を確認できず、再試行上限に達した | `launch-abandoned` |
| チケットが `open` のままセッションがなくなった | `session-ended-open` |

同じ判定は tick ごとに繰り返し記録しない。`launch-unconfirmed` は起動試行ごとに記録する。保管件数は管理先ごとに直近200件で、dispatcher の再起動後も残る。チケット本文とプロンプトは保存しない。`launch-unconfirmed` と `launch-abandoned` の行は、その起動で `tmux new-session failed for <セッション名>` に出す `<エラー内容>` と同じ内容を `detail` として持つ。pi-mux がエラー内容を出さずに非0で終了した場合の `<エラー内容>` は、終了コードを含む理由である。診断ログは単一リンクの通常ファイルに限り、ストア外やリンク先へ書き込まない。診断ログを保存できなければ dispatcher のログに理由を出して処理を続ける。診断ログは候補の選定や再試行の判定には使わない。

| 条件 | 結果 |
| --- | --- |
| サブコマンドが受け付けない位置引数・オプションの指定、必須の引数・値の不足、`--max` または `--status` の値の不正 | usage を呼出元CLI の stderr へ出し、終了コード2 |
| project名がストアと安全境界の制約に違反 | 既存CLI と同じ validationエラーを呼出元CLI の stderr へ出し、終了コード1。dispatcher は起動・停止しない |
| start の cwd、または新規起動候補となるticket の対象cwd がディレクトリでない、または移動できない | `I/O error: <エラー内容>` を呼出元CLI の stderr へ出し、終了コード1。dispatcher は起動せず、pi も起動しない |
| 新規起動候補となるticket の対象cwd が存在しない | そのticket は新規起動せず `skipped <project>: cwd not found: <cwd>` を出し、他の候補の確認・起動を続ける。start の事前確認では dispatcher も起動する。ログは start の事前確認では呼出元CLI の stdout へ、各 tick では時刻付きで dispatcher の stdout へ出す |
| start の事前確認で ticket の値・状態・環境が不正 | 既存CLI と同じ validationエラーを呼出元CLI の stderr へ出し、終了コード1。dispatcher は起動しない |
| start の事前確認で固定本文読込みに失敗 | `I/O error: <エラー内容>` を呼出元CLI の stderr へ出し、終了コード1。dispatcher は起動しない |
| dispatcher用tmuxセッションの作成、または稼働中dispatcher の停止に失敗 | 操作と理由を呼出元CLI の stderr へ出し、終了コード1 |
| start成功後に ticket読取り、固定本文読込み、新規起動候補の対象cwd確認などの継続不能なエラー | エラーを dispatcher の stderr と stdout へ出し、dispatcher用セッションを終了する。起動済みpi は作業を続け、呼出元CLI の終了コードは変化しない |

新規起動候補の対象cwd は、start の事前確認と各 tick の新規起動前にまとめて確認する。`locked` を選択した場合は、起動対象にできる形式の未起動 `locked` チケットも対象とする。ディレクトリでない・移動できない対象cwd が1つでもあれば、その確認に続くpi起動を行わず、上表の失敗時の動作に従う。存在しない対象cwd のproject は上表のとおりスキップし、スキップは各確認で再評価するため、後から対象cwd が作られれば次の tick の起動候補に戻る。

#### ライフサイクル

dispatcher を終了させると監視と補充が止まる。tmux server の終了または OS再起動で dispatcher と piセッションが消え、自動では再開しない。
