# pi-mux の仕様

`pi-mux` は、固定した会話IDの pi を専用tmux内で起動・再接続し、workspace登録と復元対象の会話集合を保存・復元するCLIである。利用者と、実装・保守・評価を行う開発者に向け、観測できる振る舞いと本文で指定する実現方法を定める。それ以外の実現方法は実装に委ねる。本書を最上位の正本とする。

会話は pi の会話IDで識別する。pi実体は、動作中の piプロセスとその実行PTYを指す。空新規は、動作中で、最初の user または assistantメッセージが保存されておらず、会話ファイルの実体がない新規会話を指す。

## OS 差の責務境界

pi-mux が、セッション管理に必要な OS とバックエンド（tmux・psmux）の差を吸収する。利用側は、同じ操作の呼び出しと結果の処理に pi-mux のインターフェースを使い、そのために OS を判定したりバックエンドを直接操作したりしない。

各操作で定める OS 固有の処理は pi-mux が担う。たとえば接続コマンドを返す操作では、pi-mux が実行環境に合うコマンドを生成し、利用側はバックエンドに合わせて組み立て直さずに使える。

## 保存会話の探索範囲

`open`・`restore`・`metadata` の保存会話解決と `list --all` の列挙が対象にする保存先は、次の順で最初に得られたパスとする。空文字列の環境変数は未指定として次へ進む。パスの先頭の `~` はホームディレクトリへ展開し、相対パスは呼び出し時のcwdを基準に絶対パスへ解決する。呼び出し時のcwdは、`new` では起動cwd（§new 参照）を使う。

1. 環境変数 `PI_CODING_AGENT_SESSION_DIR` の値
2. settings の `sessionDir`。呼び出し時のcwdの `.pi/settings.json` に `sessionDir` がなければ `${PI_CODING_AGENT_DIR:-~/.pi/agent}/settings.json` の値を使う
3. 既定の `${PI_CODING_AGENT_DIR:-~/.pi/agent}/sessions`

settings の読み込みに失敗した、または `sessionDir` が文字列でない場合も、コマンドは失敗する。

pi本体は、環境変数・settings の保存先へcwdグループを作らずに会話ファイルを直接保存し、既定の保存先へのみcwdグループを作る。探索対象の `*.jsonl` は、解決元ごとに次のとおりとする。

| 解決元 | 探索対象の `*.jsonl` |
| --- | --- |
| 環境変数・settings | 保存先直下 |
| 既定 | 各cwdグループ直下（通常側）と、その `archive/` 直下（archive側） |

既定の保存先直下のcwdグループは、絶対cwdから先頭のセパレータを除き、`/`・`\`・`:` を `-` へ置き換え、前後を `--` で挟んだ名前とする。

CLIのsession-dirs記録と、稼働piの保存先を探索に使わない。

## 定期実行

`pi-mux new`（サブコマンドなしの `pi-mux` を含む）、`open`、`restore`、`restart` は、専用serverの管理先を単位として、スケジューラがなければ独立したバックグラウンドプロセスとして起動する。専用serverが停止中に `reload` が実行する復元でも同じように起動する。同じ管理先で複数の操作が重なっても、動作するスケジューラは1つ。起動できない場合は理由を通知するが、会話の起動・接続には影響させない。

対話クライアントを閉じてもスケジューラは動き続ける。[`pi-mux stop`](#stop) は、専用serverがなくてもスケジューラを停止する。開始済みの定期会話は、ほかの会話と同じ `stop`・`stop --force` の停止条件に従う。

`stop` の後や OS の再起動後は、pi-mux の起動対象操作がスケジューラを起動してから定期実行を受け付ける。OS の起動やログオンでは自動起動しない。

### タスクの定義

`~/.agents/scheduled-agents/` 直下にある拡張子 `.md` の通常ファイルを読み込む。ファイル名から `.md` を除いた部分をタスクIDとする。ディレクトリがなければ定期タスクはない。`sample-agent.md.sample` はこの形式のサンプルであり、実行しない。ファイルの追加・変更・削除は以後の予定の判定に反映し、受付済みの回には反映しない。

| 設定 | 内容 |
| --- | --- |
| `cron` | YAML frontmatter に書く、分・時・日・月・曜日の5欄の cron 式。スケジューラの実行環境のローカル時刻で評価する |
| `cwd` | YAML frontmatter に書く、作業ディレクトリの絶対パス。先頭の `~/` はホームディレクトリに展開する |
| 本文 | 空白だけではない Markdown。frontmatter を除き、改行や引用符を保持した初期依頼1引数として渡す |

`cron` で日と曜日の両方を限定した場合は、どちらか一方が一致すればよい。日時のほかの欄はそれぞれ一致を要する。

frontmatter に許可するキーは `cron` と `cwd` のみ。定期タスクは `new --detached --cwd` と同じ起動経路で独立会話を作る。本文はこの経路にデータとして渡し、シェル構文や `pi-mux` のCLIオプションとして解釈しない。定義を読み込めない、または形式が不正な場合は対象と理由を記録し、他の有効なタスクの処理や pi-mux の通常操作を妨げない。

### 発火から終了まで

| 条件 | 結果 |
| --- | --- |
| スケジューラの稼働中に観測した分の切り替わりが cron に一致する | そのタスクの予定を1回受け付ける |
| 起動時点ですでにその分に入っている、または停止・スリープなどで切り替わりを観測できなかった | その分を後から受け付けない |
| 定期実行の枠が埋まっている | 受け付けた回をスケジューラの稼働中だけ保持し、空き次第開始する。同じタスクの別の予定も別々に受け付ける |
| 受け付けた回を開始するとき、専用serverが止まっている | 通常の非接続起動と同様に、専用serverを起動してから会話を作る |
| スケジューラが終了した | 待機中の回を破棄し、次の起動に引き継がない |

枠の解放条件は、当該会話の初期依頼の確定終了、初期入力の処理完了とエージェント実行がなかったことの確認、または起動失敗・実行実体の終了の確認。会話を作成した時点や、初期入力の処理が終わる前の入力待ちでは解放しない。初期依頼が未終了のまま承認や回答を待っている間は、枠を保持する。

実行の失敗・中断は対象と理由を記録し、再試行しない。診断にはプロンプト本文を含めない。保存会話は通常の会話と同じように扱い、復元時は本文を再投入しない。

## 操作

| 入力 | 結果 |
| --- | --- |
| `pi-mux` | `pi-mux new` と同じ |
| `pi-mux -h`、`pi-mux --help` | ヘルプを表示する |
| `pi-mux new [--detached] [--max] [--client-pid <pid>] [--cwd <absolute-cwd>] [--group-id <group-id>] [initial-request]` | 初期依頼がなければ[再利用条件](#new)に合う warm 会話を使い、該当がなければ新規起動する。初期依頼があれば独立会話を起動する。通常はTUIへ接続する。`--detached` では会話IDと接続コマンドを返す。`--max` ではpiに `--max` を付けて起動する。`--client-pid <pid>` では会話確保後に指定クライアントの表示をその会話へ切替え、会話IDと接続コマンドを返す。`--cwd <absolute-cwd>` では指定cwdで会話を確保する |
| `pi-mux open [--temporary] [--detached] <session-id>` | 完全一致する会話IDのpi実体へ接続する。稼働していなければ、保存会話を元のcwdで再開する。`--temporary` は一時再開、`--detached` は非接続を指定する |
| `pi-mux open --detached --expect-file <absolute-jsonl-path> <session-id>` | 指定した保存ファイルに限定して、非接続で旧会話を再開する |
| `pi-mux inspect <session-id>` | 完全一致する会話IDの稼働状態と、停止中なら保存会話ファイルを調べる |
| `pi-mux inspect --paths` | 管理先の専用socketとtmux設定ファイルの絶対パスをJSONで返す |
| `pi-mux metadata <session-id>` | 完全一致する保存会話の担当・最終更新・最終閲覧・未読を取得する |
| `pi-mux state <session-id> <state> --source <JSON> --title <JSON>` | 通知元を照合して実行フェーズ・タイトル・確定終了を公開する。`running` は一時再開を通常へ昇格させる |
| `pi-mux state <session-id> --clear --source <JSON>` | 通知元が公開した実行フェーズ・タイトル・確定終了を除去する |
| `pi-mux send [--wait <seconds>] <session-id> <text...>` | 稼働している対象会話へ短いメッセージを1件届ける。稼働はpi実体の生存を指し、エージェントの実行状態は送信の可否に影響しない。`--wait` は対象の受信拡張が消費するまで待つ |
| `pi-mux close <session-id>` | 完全一致する会話IDのpiを非対話で終了し、その会話を復元対象から除く。保存会話・workspace登録を保持する。対象の保存会話に git の worktree 一覧に登録されているworktreeが残っていれば終了も除去もせずエラーにする |
| `pi-mux close --force <session-id>` | worktreeの確認を行わないほかは `close` と同じ |
| `pi-mux close --if-temporary <session-id>` | 一時再開中のpiだけを `close` と同じ手順で終了し、復元対象から除く。worktreeの確認は行わない。通常状態のpiと稼働対象がないIDは、変更せず成功する |
| `pi-mux list [--json]` | 稼働中のpiと通常側の保存会話を統合して列挙する |
| `pi-mux list --active [--json]` | 稼働中のpiを列挙する。JSONには空workspaceの登録も含める |
| `pi-mux list --all [--cwd <absolute-cwd>] [--json]` | 保存済み会話を列挙する |
| `pi-mux list --displayed [--client-pid <pid>] [--json]` | 表示中のpi会話をクライアントごとに列挙する |
| `pi-mux gc [--exclude <session-id>]... [--json]` | 登録済みworkspaceの通常側の保存会話のうち、稼働中でない古いものをarchive側へ退避する |
| `pi-mux switch <session-id> [--client-pid <pid>]` | 接続クライアントが表示するtmuxセッションを、会話IDのpi実体のtmuxセッションへ切り替える |
| `pi-mux workspace register <cwd>` | piを起動せずworkspaceを登録する |
| `pi-mux workspace unregister <cwd>` | 対象workspaceの稼働piを終了し、登録と復元対象を除く。保存会話ファイルは保持する |
| `pi-mux snapshot [server-generation]` | 稼働中の専用serverから通常の管理会話を採取して保存する。serverを起動せず、指定世代と異なるserverの記録は変更しない |
| `pi-mux restore` | 専用serverを起動し、保存された会話集合を非接続で開く |
| `pi-mux restore --dry-run [--json]` | 復元を実行せず、保存された会話集合の各候補について、[`restore` での扱い](#restore---dry-run)を一覧にする |
| `pi-mux stop [--force]` | [定期実行](#定期実行)を止める。通常は全piの入力待ちを待って会話集合を保存し、専用serverを停止した後、piが使うmachine単位のserver群を `pi-servers stop` で止める。`--force` では待機を省略する |
| `pi-mux reload [<session-id>]` | 稼働中のpiを、安全に置き換えられる状態になった順に新しいpiプロセスへ置き換え、専用serverを維持する。会話IDを指定すると、その会話だけを対象にする |
| `pi-mux restart [--force]` | 通常は全piの待機を待って会話集合を保存し、専用serverと配下の全piを停止した後、machine単位のserver群を `pi-servers stop` で止めてから専用serverと保存会話を再起動する。`--force` では待機を省略する |

`open` は対話TUIへ接続する。新しい会話IDは `new` の起動時にCLIが採番する。

シェルの `a` は `pi-mux` を呼ぶ。`pi` コマンド自体と、ほかのaliasは維持する。

### ヘルプ

トップレベルの引数が `-h` または `--help` の1個だけの場合、利用書式と「操作」表の各操作の呼び出し書式をstdoutへ表示し、終了コード0で終了する。出力は `Usage` などのラベルとコマンド構文からなる簡潔な一覧とする。

ヘルプ表示では、設定の読み込み・検証、依存コマンドの確認、tmux操作、状態の作成・変更を行わない。

`new` の初期依頼の位置にある1個の引数が `-h` または `--help` の場合（`new --detached -h`、`new --detached --help` も同じ）、その引数を初期依頼に採用せず、トップレベルと同じヘルプを表示して終了コード0で終了する。

### new

`initial-request` は、シェルで引用した1引数として受け取る。空文字列・空白のみ・NULを拒否し、空白・引用符・改行・先頭の `-` を保持する。`-h`・`--help` は初期依頼に採用せず、ヘルプを表示する。

| 引数 | 解釈 |
| --- | --- |
| `new --detached` | 初期依頼なしで非接続起動する |
| `new --detached 'fix the build'` | 初期依頼ありで非接続起動する |
| `new --detached --max 'fix the build'` | 初期依頼ありで非接続起動し、pi に `--max` を付けて起動する |
| `new 'fix the build'` | 初期依頼ありで起動し、TUIへ接続する |
| `new '--option-like request'` | 先頭の `-` を依頼の一部として渡す |
| `new -h`、`new --help` | 初期依頼に採用せずヘルプを表示する |
| `new --`、`new --detached --` | `--` 自体を初期依頼として渡す |
| `new -- request`、`new first second` | 複数の末尾引数としてエラーにする |
| `new --client-pid <pid>` | 非接続で会話を確保し、指定PIDのtmuxクライアントをその会話へ切替える |
| `new --client-pid <pid> 'fix the build'` | 初期依頼ありで非接続起動し、指定クライアントをその会話へ切替える |
| `new --cwd <absolute-cwd>` | 指定cwdで起動し、初期依頼なしで会話を確保する |
| `new --cwd <absolute-cwd> 'fix the build'` | 指定cwdで初期依頼ありの独立会話を起動する |
| `new --group-id <group-id> 'fix the build'` | 指定グループの新規会話を起動する。グループ ID は会話 ID と同じ形式（`^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$`）に限る。形式外の値を指定した場合や、ID だけ指定して初期依頼がない場合はエラーにする |
| `new --cwd relative/path` | 複数の末尾引数としてエラーにする |
| `new --detached --detached` | 先頭を非接続指定、末尾を初期依頼文字列 `--detached` として扱う |
| `new --max`、`new --detached --max` | 初期依頼がない `--max` はエラーにする |

`new` の直後にある先頭1個の `--detached`・`--max` と、初期依頼より前の1個の `--client-pid <pid>`・`--cwd <absolute-cwd>`・`--group-id <group-id>` をオプションとして消費し、順序は問わない。`--client-pid` の値は `switch` と同じ正の整数、`--cwd` の値はabsoluteパスとする。指定の重複・不正値・値の欠落の位置から先は、オプションとして解釈せず初期依頼の規則に従う。区切りの `--` は使わない。その後の1引数が `-h` または `--help` のときはヘルプを表示し、それ以外は初期依頼としてそのまま渡す。`@file` を含め、pi CLIへ渡した後の処理は標準pi CLIに従う。

`--max` は初期依頼と併用する。指定時は、起動するpiの引数に `--max` を付ける。

起動cwdは、`--cwd <absolute-cwd>` の指定cwd、未指定なら呼び出しシェルのcwdとする。起動するpi実体の選択、workspace登録、保存先解決の `.pi/settings.json` 参照は、このcwdを基準とする。指定が存在しないディレクトリ・ファイルのときは、起動せずエラーにする。

初期依頼なしの `new` で作成された空新規をwarm会話とする。起動cwdに準備済みのwarm会話があれば、同時呼び出しや `--detached`・`--client-pid` の有無によらず、同じ会話ID・pane・piプロセスを使う。未送信の入力欄も保持する。別cwdのwarm会話や、初期依頼ありで作られた空新規は再利用しない。

起動した会話のTUIへは、両オプションのどちらも指定がなければ接続し、どちらかがあれば接続せず会話IDとその会話への接続コマンドを返す。新しいsessionの最初のwindow名はCLIが `pi` とする。

`--client-pid <pid>` を指定した場合、`--detached` の有無によらず、会話の確保とworkspace登録の後に、`switch` と同じ機構（PIDとその親プロセスからのクライアント特定、セッション名の厳密一致による切替）で、指定クライアントの表示をその会話のtmuxセッションへ切り替える。呼び出し元端末へは接続しないため、`--detached` の併用は結果を変えない。会話の確保に失敗したときは指定クライアントの表示を変えない。クライアントの特定・切替に失敗したときは、確保済みの会話を停止せず維持したままエラーにする。

Windows の `new --client-pid` は、切替指示後、特定した実クライアントPIDが切替先セッションの同じpsmuxサーバー・管理世代に接続登録されたことを確認してから成功を返す。期限内に確認できなければ切替結果は不明としてエラーを返し、成功時の接続コマンドは出力しない。切替指示から確認または期限切れまで `new` の既存ロックを保持し、どちらの場合も解放する。`restart` はこのロックの解放を待つ。確認対象は接続登録であり、画面の描画完了、指示の取り消し、外部操作によるその後の表示変更までは保証しない。

保存済みになった会話は、`open` で同じpi実体へ戻れる。

初期依頼があれば、新しい pi は標準の `main` として起動する。`--group-id` 指定時は、起動する pi の環境に `PI_AGENT_GROUP_ID`（指定グループ ID）と `PI_TMUX_SESSION_ID`（新たに採番した会話 ID）を渡す。未指定の新規会話には、呼び出し元や tmux サーバーに `PI_AGENT_GROUP_ID` があっても渡さない。

初期依頼ありの起動では、会話ID・piプロセス・paneを確認した作成受付で接続または結果返却へ進み、全拡張の初期化完了や初期依頼の完了は待たない。

初期依頼なしの起動では、paneに公開されたmetadataの初期化完了（`startup` が `ready`）を確認し、workspace登録へ進む。Linux（WSLを含む）またはWindowsで呼び出し元端末に接続する場合、新しく作成したpaneを識別できた時点で、初期化完了を待たずに接続する。Windowsでは同じ管理世代のpsmuxセッションを完全一致名で指定する。それ以外の場合は、初期化完了を確認してから接続または結果返却へ進む。

この先行接続では、同じpiのTUIを使い、初期化をまたいで未送信の入力を保持する。送信できる時点と送信操作は pi の入力処理に従う。先行接続後に起動確認に失敗したときは、その呼び出しで開始した接続だけを閉じ、呼び出し元端末に標準エラーで理由を表示して終了コード1を返す。

通常負荷のWSLでは、呼び出しからTUIの初回表示までと、初回表示直後に入力した文字の描画までの両方を1秒未満とすることを目標とする。

初期依頼はpi CLIへそのまま1回だけ渡す。pi の起動処理に初期依頼を引き渡すため、利用者専用の一時ファイルを使う。`@file` のテキスト・画像・空ファイル・不正パスの扱い、slash command・skill入力の展開、`input.source` は標準pi CLIに従う。内部の起動通知を初期依頼・通常input・保存履歴へ混ぜない。

warm会話の初回送信は、稼働中のpiプロセスで通常のpi入力として処理する。

### open

会話IDは省略しない。「保存会話の探索範囲」に従い、cwdを横断してヘッダーの会話IDの完全一致を解決する。復元時の保存会話解決も同じ検索順に従う。

| 通常側の一致件数 | 保存候補の取得先 |
| --- | --- |
| 1件以上 | 通常側の一致だけを使い、archive側を探索しない |
| 0件 | archive側を探索し、その一致を使う |

以下の保存候補数と重複判定は、この検索順で採用した側の一致だけで数える。

| 状態 | 結果 |
| --- | --- |
| 同じ会話IDのpi実体が稼働中で、保存候補が0件または1件 | 同じpiプロセス・PTYへ接続し、会話の再読み込みや初期入力の再実行をしない |
| 稼働しておらず保存会話が1件 | その保存ファイルを元のcwdで再開する。別cwdへのfork確認は行わない |
| 稼働しておらず保存会話が0件で、旧版が保存した初回入力の下書きが残っている | 同じ会話IDと元のcwdで起動し、下書きを入力欄に戻す |
| 会話IDが存在しない、稼働状態によらず保存先が複数一致、または同じIDの稼働実体が複数 | 接続・起動せずエラー |
| 元のcwdが存在しない | 代替cwdで起動せずエラー |
| 同時に同じIDを `open` | 同じ会話のpi実体を重複起動しない |

旧版が保存した下書きは、保存会話の有無によらず、piの起動時に確認する。同じ会話の保存履歴に下書きと完全一致するユーザー発言があれば、履歴中の順序によらず下書きを削除する。一致しなければ、下書きを自動送信せず入力欄に戻す。CLIは本文を読まず、引数・tmux環境・診断ログに渡さない。稼働中の会話で回復するには、`pi-mux close <id>` で終了してから `pi-mux open <id>` で開き直す。

通常は保持・復元対象とし、一時再開は閲覧中のpi実体を保持しながら復元対象から除いた状態とする。`--temporary` と `--detached` は会話IDの前に各1回まで、順不同で指定できる。会話IDの後の指定・重複・余分な引数はエラーにする。

`--detached` を指定した場合はpi実体の確保と通常の記録更新を行い、端末を接続せず会話IDと接続コマンドを返す。既存の端末表示を変更しない。

| 指定 | 同じIDの現在の状態 | 結果 |
| --- | --- | --- |
| 通常open | 未起動 | 通常状態で再開する |
| 通常open | 一時再開中 | 同じpiプロセス・PTYを通常状態にし、その操作で復元記録を更新する |
| 通常open | 通常状態で稼働中 | 同じpi実体と通常状態を維持する |
| `open --temporary` | 未起動 | 起動時から一時再開にし、そのIDを復元候補から除く |
| `open --temporary` | 一時再開中 | 同じpi実体と一時状態を維持する |
| `open --temporary` | 通常状態で稼働中 | 同じpi実体と通常状態を維持する |

一時再開の指定IDは、server起動に伴う復元より先に一時再開の対象として扱う。同じIDが保存済みの復元候補にあっても、先に通常状態で復元しない。他の候補の復元は維持する。引数・会話解決の失敗では、一時指定を理由に既存の候補を除去しない。

ライフサイクル操作は、専用socketまたは状態ディレクトリの実体を共有する操作と排他する。同じ専用socketを別のpi保存先やシンボリックリンク経由で参照する場合も排他する。

一時再開の起動と復元候補の除去、通常openによる昇格と復元記録更新は、snapshot・restore・new・open・close・state・workspace解除と排他する。復元記録の読取・検証失敗は「workspace登録」で定める保存保留に従う。それ以外の更新途中の失敗はIDと理由を報告して非0で終了し、既に起動しているpiを停止しない。再度の同じopenで記録更新を修復でき、復元保証は最後に保存完了した集合に従う。

#### 保存ファイルを指定した非接続再開

`open --detached --expect-file <absolute-jsonl-path> <session-id>` は、Linux と Windows の初期復元済み専用サーバー上で、指定ファイルだけを再開対象とする。ファイルは、既定のcwdグループまたは現在有効なカスタム保存先の直下、もしくはそれぞれの `archive/` 直下にある正規の絶対パスを持つ `.jsonl` の通常ファイルとする。ヘッダーの会話IDは指定IDと一致し、ヘッダーのcwdは実在する絶対ディレクトリでなければならない。

既存のライフサイクルロック内で、指定IDが初期化完了済みであれば、保存パスとcwdが一致する実体だけを再利用する。稼働・起動・復元中の実体がなければ、指定ファイルとヘッダーのcwdで起動し、初期化後に同じ条件を照合する。別ファイル、起動中で未確認の実体、復元中の対象、管理先の世代不一致、移動・改名されて指定パスにないファイルはいずれもエラーとする。専用の管理先の初期化・自動復元・会話IDのみでの再検索は行わない。成功時は端末に接続せず、会話IDと接続コマンドを返す。

### inspect

`pi-mux inspect <session-id>` は専用tmux上の稼働実体、起動中の管理セッション、復元中の対象を確認する。不在は、同じ管理先の世代の整合した状態で、稼働・起動・復元のいずれにも対象がないと確認できた場合に限る。piの起動・接続・復元や、保存履歴・復元記録・workspace登録の変更は行わない。

| 照会結果 | 標準出力のJSON |
| --- | --- |
| 対象が稼働・起動・復元中 | `{"state":"present"}` |
| 正常な照会で対象が不在 | `{"state":"absent","file":<path or null>}`。保存会話は `open` と同じ解決順で、1件なら絶対パス、なければ `null` |
| ライフサイクルロックが競合した | 標準出力なし。終了コード75。理由を標準エラーに出す |
| 専用serverに接続できない、その他の照会失敗、同定不能な起動や対象の重複 | 標準出力なし。終了コード1。理由を標準エラーに出す |

`pi-mux inspect --paths` は引数を取らず、管理先の解決だけを行い、標準出力の1行に `{"socket":"<専用socketの絶対パス>","config":"<tmux設定ファイルの絶対パス>"}` を返して終了コード0で終了する。`socket` は「専用tmux」の管理先の規則で解決した専用socket、`config` は起動時に専用serverへ明示指定する設定ファイルである。[ヘルプ](#ヘルプ) と同じ扱いとし、拡張ファイルや設定ファイルの存在確認、依存コマンドの確認、tmux操作、状態ディレクトリの作成・変更、ライフサイクルロックの取得、serverの起動を行わない。引数を付けた場合はエラーにする。

#### チケットディスパッチ用の内部起動

`pi-mux inspect --dispatch-ticket <owner-id> <socket> <project> <ticket-id> <session-name> <absolute-cwd> <prompt>` は、Linux と Windows の専用サーバーで所有者会話の不在を再確認し、通常の新規 piを起動する内部インターフェースである。`pi-mux inspect --dispatch-open-ticket <socket> <project> <ticket-id> <session-name> <absolute-cwd> <prompt>` は、両 OS の専用サーバーで、所有者会話ではなく同一project と ticket ID の組の不在を確認して起動する。どちらも保存会話ファイルは探索しない。

| 引数 | 条件 |
| --- | --- |
| `owner-id` | 通常の `inspect` と同じ完全一致の会話ID |
| `socket` | pi-mux の設定済み専用socketと完全一致 |
| `project` | 空・`.`・`..` ではない1個のパス要素。`/`・`\`・NUL を含まない |
| `ticket-id` | `^[0-9]{8}-[0-9]{6}(?:[-._][A-Za-z0-9][A-Za-z0-9._-]*)?$` に完全一致する252文字以下のID |
| `session-name` | `handle_<変換ID>` または `handle_<projectのUTF-8小文字16進表記>_<変換ID>`。変換IDは `ticket-id` の `.` をすべて `_` に置換 |
| `absolute-cwd` | 実在するディレクトリの絶対パス |
| `prompt` | 空ではなく、NUL を含まない1引数 |

`--dispatch-ticket` と `--dispatch-open-ticket` はライフサイクルロックを待機せずに取得する。Linux の `--dispatch-open-ticket` と `--create-dispatch-worker` は、専用サーバーが停止中なら起動し、未初期化なら `pi.conf`・世代・snapshot hook を設定する。稼働中のセッションはそのまま維持し、保存した会話集合は復元しない。Linux の `--dispatch-ticket` は初期化済みで稼働中のサーバーを必要とする。Windows では両方のチケット起動に初期復元済みの管理先を必要とする。

所有者を指定した場合は、同一世代でその会話の稼働・起動・復元状態を監査する。不在を確認した場合に限り、実体へ解決したcwdを履歴用workspaceに登録し、そのcwdで通常の `pi` を起動する。初期プロンプトは改行や引用符を含めて1引数として渡す。ディスパッチの識別にはセッション環境の `TICKET_DISPATCH_ROLE=pi`、`TICKET_DISPATCH_PROJECT`、`TICKET_DISPATCH_ID` を使う。起動元の `HOME`・`PATH` と pi保存先の環境設定を維持し、過去の管理セッションの `PI_TMUX_*` 値は引き継がない。起動するpiには、pi-mux が解決済みの専用socketの絶対パスを `PI_TMUX_SOCKET` として渡す。

| 結果 | 出力 |
| --- | --- |
| 所有者が稼働・起動・復元中、または `--dispatch-open-ticket` で同じチケットの起動済み pi が存在 | 標準出力に `{"state":"present"}`。workspace登録と起動は行わない |
| `present` に該当せず、要求した名前と完全一致するセッションが存在する、または新規作成時に同名で競合した | 標準出力に `{"state":"collision"}`、終了コード0。管理外も含め既存セッションを維持する |
| 不在を確認し、新規起動とそのセッションの `instanceId` を確定した | 終了コード0。標準出力に `{"state":"launched","instanceId":"<識別値>"}` を返す。Linux／WSL では作成した tmux セッションを同定し、Windows では起動権で開始した pi とセッションを照合する |
| 不正な引数、監査不能、workspace登録または起動の失敗、作成したセッションを同定できない | 標準出力なし。非0終了し、理由を標準エラーに出す |

`instanceId` は空でない文字列であり、管理先の同じ世代における同じセッションの生存期間を識別する。起動確定時と同じセッションの稼働一覧で値が一致する。管理世代の交代やセッションの再作成後は、同名・同一作成秒でも別の値となる。同じ管理先の別セッションに、終了したセッションの値を再利用しない。利用側は値の完全一致だけで照合する。

Linux では監査したサーバーが停止または世代交代した場合は起動に失敗し、別サーバーに切り替えたりサーバーを新設したりしない。Windows では「管理先と起動権」の規則に従う。呼び出し元は `collision` を受けた場合、同じ名前で起動を再試行しない。Linux ではロックを tmux の起動コマンドが完了するまで保持する。Windows では不在の最終確認から起動の確定または起動権の失効まで、同じチケットを起動する操作を排他する。所有者を指定した場合は担当会話を開く操作も排他する。呼び出し元はこの内部起動にタイムアウトを設けず、実行中のプロセスを終了させない。

#### チケットディスパッチ用の dispatcher lifecycle

`ticket` CLI の dispatcher（`ticket dispatch` の start・stop・status）は、tmux や psmux を直接操作せず、次の内部インターフェースを呼ぶ。Linux と Windows の違いはここで吸収する。dispatcher用セッションの名前は `ticket_dispatch_all` または `ticket_dispatch_<projectのUTF-8小文字16進表記>` で、セッション環境に `TICKET_DISPATCH_ROLE=dispatcher`・`TICKET_DISPATCH_PROJECT`・`TICKET_DISPATCH_WORKER_TOKEN`・`TICKET_DISPATCH_SETTINGS` を持つ。

| インターフェース | 役割 |
| --- | --- |
| `pi-mux inspect --dispatch-inventory <socket>` | 専用サーバーを識別する値と、起動済み pi の一覧を返す |
| `pi-mux inspect --dispatch-status <socket>` | 所有を認定した dispatcher用セッションごとに、生存中の pane の有無と設定を返す |
| `pi-mux inspect --create-dispatch-worker <socket> <server> <name> <project> <token> <settings> <locked> <absolute-cwd> <command>` | dispatcher用セッションを作る |
| `pi-mux inspect --stop-dispatch-worker <socket>` | 所有を認定した dispatcher用セッションをすべて終了する |

| 引数 | 条件 |
| --- | --- |
| `socket` | pi-mux の設定済み専用socketと完全一致 |
| `server` | `--dispatch-inventory` が返した `generation` を、その形式を解釈せずに渡す |
| `name` | `ticket_dispatch_` に、`project` が空なら `all`、空でなければ `project` のUTF-8小文字16進表記を続けたもの |
| `project` | 空、または `.`・`..` ではない1個のパス要素。`/`・`\`・NUL を含まない |
| `token` | `^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$` に完全一致する値 |
| `settings` | 空でなく NUL・CR・LF を含まない文字列。呼出元の設定をそのまま `TICKET_DISPATCH_SETTINGS` へ渡す |
| `locked` | `0` または `1` |
| `absolute-cwd` | 実在するディレクトリの絶対パス |
| `command` | base64化した JSON配列。先頭は絶対パスで、各要素は NUL を含まない文字列 |

表にある4つの操作は、専用の状態ディレクトリを用意してから、他のライフサイクル操作と同じ待機上限でライフサイクルロックを待機して取得する。

`pi-mux inspect --dispatch-target` は、接続に使う `socket`（設定済みの絶対パス）と、排他先の選択に使う `lockRoot`・`lockKey`（空でない小文字16進バイト列）を1行の JSON で返す。`lockRoot` は、管理先がソケットの実体パスだけで識別できる場合は `null`、レジストリと名前空間の組で識別する場合はレジストリの実体の絶対パスとする。`lockKey` は前者ではソケットの実体パスの SHA-256、後者では小文字化した名前空間の UTF-8 バイト列を16進表記した値とする。同じ管理先に解決する指定では、`lockKey` が一致し、`lockRoot` はいずれも `null` か、同じディレクトリを指す。別の管理先とはキーまたはディレクトリで区別できる。専用サーバーの作成・停止・世代交代でこの識別は変わらない。照会は引数を取らず、サーバーへの接続・起動、状態の変更、ロックの取得を行わない。管理先を解決できない場合は標準出力なしで非0終了する。

`--dispatch-inventory` は、Windows では「チケットディスパッチ用の内部起動」と同じ監査で起動済み pi を集め、管理先の世代を `generation` として返す。Linux では `TICKET_DISPATCH_ROLE=pi` のセッションを `TICKET_DISPATCH_PROJECT`・`TICKET_DISPATCH_ID` とともに列挙し、server の `#{pid}:#{start_time}` を `generation` として返す。照合開始時に server が停止していれば `generation` を空文字、pi を空の一覧として返し、server を起動しない。

Linux では所有判定に使う環境変数を対象セッションから読む。tmux の hidden 環境変数は未設定として扱い、global 環境変数や user option で補わない。識別に必要な環境変数が未設定のセッションは一覧から除く。環境を照会できない場合は、同じ server でそのセッションの消滅を確認できた場合だけ除く。チケットの project または ID が空文字として設定されている場合、それ以外の照会失敗、および照合中の server の停止・交代・識別失敗では、一覧を出力せず非0終了する。

`--dispatch-status` と `--stop-dispatch-worker` の所有の認定では、一覧した dispatcher用セッションの session ID と名前を照合し、`TICKET_DISPATCH_ROLE` が `dispatcher`、`TICKET_DISPATCH_PROJECT` から導いた名前がセッション名と一致することを確認する。Windows では `TICKET_DISPATCH_WORKER_TOKEN` が引数の表の形式であることも確認し、Linux では値があれば形式を確認する。認定したセッションの生存中の pane は `pane_dead` が `0` の pane の有無で判定する。`--dispatch-status` は生存中のセッションについてだけ `TICKET_DISPATCH_SETTINGS` を読み、未設定なら `settings` を `null` として返す。照合の途中で一覧から消えたセッションは結果に含めない。

`--create-dispatch-worker` は、Windows では管理先を監査して初期復元済みで稼働中であることと `server` が管理先の世代と一致することを確認し、同名セッションがなければ `TICKET_DISPATCH_WORKER_TOKEN`・`TICKET_DISPATCH_ROLE`・`TICKET_DISPATCH_PROJECT`・`TICKET_DISPATCH_SETTINGS`・`PI_TMUX_SOCKET` をセッション環境に置き、呼出元の `HOME`・`USERPROFILE`・`PATH`・`PSMUX_DATA_DIR`・`TICKET_TEST_TMUX_SOCKET`・`TICKET_TEST_TICK_MS`・`PI_CODING_AGENT_DIR`・`PI_CODING_AGENT_SESSION_DIR` を PowerShell の `-EncodedCommand` で設定してから `command` を起動するセッションを作り、作成後に管理先が同じ世代であることを再確認する。Linux では `server` が空でなければ現在の server と一致することを確認し、同名セッションがなければ `HOME`・`PATH`・`TICKET_TEST_TMUX_SOCKET`・`TICKET_TEST_TICK_MS` と上記の5変数をセッション環境に置き、`locked` が `1` なら `XDG_RUNTIME_DIR`・`PI_CODING_AGENT_DIR` も置いて `PI_CODING_AGENT_SESSION_DIR` を設定または除去してから `command` を `exec` する `/bin/sh -c` を、`0` なら `command` を `exec` する文字列を pane として起動する。専用サーバーの初期化は「チケットディスパッチ用の内部起動」に従う。

`--stop-dispatch-worker` は、Windows では「管理先と起動権」の監査で終了対象のセッションを受け持つ server process を特定し、その process への認証済み接続で session ID と `TICKET_DISPATCH_WORKER_TOKEN` を再照合してから、同じ接続先にだけ `kill-session` を送り、process の終了と session が一覧から消えることを確認する。照合後に process が変わった場合は停止しない。Linux では終了対象の server を `#{pid}:#{start_time}` で照合し、一致した場合だけ `kill-session` を送り、session が一覧から消えることを確認する。一致しなければ停止しない。終了対象が照合の途中で消えた場合はそのセッションを終了済みとして扱う。

| 結果 | 出力 |
| --- | --- |
| `--dispatch-inventory` が成功 | 終了コード0。標準出力に `{"generation":...,"sessions":[{"name":"<セッション名>","project":...,"ticketId":...,"created":<整数>,"instanceId":"<識別値>"}]}` を返す。いずれかの行を確定できず一覧全体を検証できない場合は、部分一覧を返さず非0終了する |
| `--dispatch-status` が成功 | 終了コード0。標準出力に `{"dispatchers":[{"name":"<セッション名>","live":<真偽値>,"settings":<文字列またはnull>}]}` |
| `--stop-dispatch-worker` が成功 | 終了コード0。標準出力に `{"stopped":["<セッション名>"]}`。認定したセッションがなければ空配列 |
| `--create-dispatch-worker` が成功 | 終了コード0。標準出力なし |
| 不正な引数、ライフサイクルロックを待機上限までに取得できない場合、管理先・server の不一致、所有の照合または作成・終了の失敗 | 標準出力なし。非0終了し、理由を標準エラーに出す |

### state

会話IDは `open` と同じ完全一致形式で指定する。`<state>` は `running`・`compacting`・`waiting-approval`・`waiting-user` のいずれかとする。`--source` と `--title` はそれぞれ1個のJSON引数で、順序は入れ替えられる。`--title` は文字列または `null` を受け付け、引用符・改行・tmux formatに見える文字列も文字通りの値として公開する。`--clear` にはstateとtitleを指定しない。引数の不足・過剰・重複、不正JSON、不正な型は、変更せずエラーにする。

`waiting-user` は、現在の実行が確定終了し、`send` で受理したメッセージの処理予定が残っていないときに公開する。メッセージは対象paneへの書き込みが成立した時点で受理済みとなり、同時に既存の `waiting-user` の公開を取り下げる。Pi に引き渡したメッセージは、引き渡し先の実行が確定終了した時点で処理済みまたは取り消し済みとして扱う。

`state <会話ID> --send-delay <JSON> --source <JSON>` は一覧表示用の送信待ちを同じ通知元のpaneに公開する。`--send-delay` は猶予の終了時刻（epoch msの正の安全な整数）または解除を示す `null` とする。実行フェーズ・タイトル・確定終了・昇格・復元記録は変えない。`reload` と `restart` は従来どおり公開された実行フェーズで判定する。

sourceは通知元が捕捉した次の情報を持つJSON objectとする。会話IDだけから対象を選ばない。

| 項目 | 型・値 |
| --- | --- |
| `socket` | 専用socketの絶対パスの文字列 |
| `serverPid` | 専用serverのPIDを表す正の整数 |
| `pane` | 通知元のpane IDの文字列 |
| `pid` | 通知元piのPIDを表す正の整数 |
| `token` | 通知元piの起動トークンを表すUUID文字列 |
| `settledMessageId` | `waiting-user` 通知でのみ使う任意のUUID文字列。受理済みメッセージの処理予定がなくなった時点で、最後に受理したメッセージのIDを指定する |

受理記録が残っている場合は、`settledMessageId` がその記録と一致したときだけ `waiting-user` を公開し、受理記録を除去する。

起動トークンは、CLIがpiを起動する単位で新規に発行し、`PI_TMUX_LAUNCH_TOKEN` 環境変数でpiへ渡し、paneの `@pi-mux-launch` に記録する。CLIが起動したpiでは、拡張が公開するpaneメタデータ(`@pi-tmux-session`)も同じトークンを記録する。専用tmux内でCLIによらず起動したpiは、拡張が生成したトークンをpaneメタデータへ記録して使う。トークンは起動ごとに新しく、再利用しない。

通知元の生存期間は `serverPid` と起動トークンで識別する。CLI初期化の有無によらず照合し、「snapshotと復元」のCLI発行 `server-generation` は通知元の必須条件にしない。

sourceの全項目、会話ID、現在のpaneのpi実体を、稼働中の専用serverと照合してから変更する。照合では、paneの `@pi-mux-launch` のトークン(記録がない場合はpaneメタデータのトークン)と source の `token` の一致を確認する。トークンは起動ごとに新しいため、PIDの再利用、pane IDの再利用、serverの再起動は同じ通知元と見なさない。未知・停止済み・複数実体・対応不一致の通知は、公開値・一時状態・復元記録を変更せずエラーにする。server起動・初期化・復元・pi起動・接続・workspace登録は行わない。

| 通知・状態 | 結果 |
| --- | --- |
| `waiting-user` の公開条件を満たさない | 公開済みの状態を変えず、終了コード0で完了する |
| 一時再開中に `compacting`・`waiting-user`・`waiting-approval`、またはその状態のタイトル変更 | stateとtitleを公開し、一時状態を維持する |
| 一時再開中に `running` | stateとtitleを公開し、既存piを再起動せず通常状態へ昇格させ、その操作で復元記録を更新する |
| 通常状態に任意の有効なstate | stateとtitleを公開し、通常状態を維持する |
| 昇格通知を再送 | 重複起動せず、通常状態と復元記録を修復する。同値の公開済みstateだけを理由に記録更新を省略しない |
| `--clear` | 同じ通知元が公開した値だけを除去する。新しいpi実体の値を保持し、一時状態・workspace登録・復元候補を維持する |

昇格の基準は `running` 通知であり、userメッセージの保存ではない。拡張や自動処理による実行開始も同じ条件で扱う。

state の処理は、排他ロックを要しない「pane 公開」と、必要なときだけロックを取る「昇格・修復」の2段で構成し、この順で実行する。

#### pane 公開（排他の外）

実行フェーズの通知と `--clear` では、source検証と、ガード付きの pane 属性書込み（`@pi_session_state` と `@pi-mux-state-source` の公開、`@pi-mux-pending-restart-blocker` の除去）を行う。`waiting-user` の公開条件は、この書込みのガードで確認する。`compacting`・`waiting-user`・`waiting-approval`・`--clear` はここまでで完了する。`--send-delay` は同じsource検証を使い、送信待ちの表示用属性だけを更新または解除する。

#### 昇格・修復（排他の中）

`running` で、一時再開中の昇格（`PI_TMUX_TEMPORARY` 除去）または server世代の修復（`@pi-mux-generation` 存在による snapshot repair）を要するときだけ、snapshot・restore・new・open・close・workspace解除と同じ排他の中で両方を行う。ロックの取得は待たない。これにより起動・復元が保持するロックを状態通知が待ち続けない。競合した場合は、`@pi-mux-pending-restart-blocker` と `@pi-mux-restart-veto` を書き、`@pi_session_state_pending` を公開して終了する。ロック部分が成功したときは `@pi_session_state_pending` を除去する。

| 終了条件 | 終了コード |
| --- | --- |
| pane 公開が完了し、昇格・修復が不要または完了した | 0 |
| 昇格・修復のロックが競合した（pane 公開は完了済み、昇格・修復は未完了） | 75 |
| pane 公開の失敗など、競合以外の失敗 | 1 |

成功時はstdout・stderrへ出力しない。競合以外の失敗はIDと理由をstderrへ表示する。公開・昇格・記録更新の途中失敗では一部が反映済みの場合があり、piの動作は継続する。同じ通知の再送で未完了の更新を修復できる。保存済みの復元記録が不正な場合は上書きせず、復元保証は最後に保存完了した集合までとする。

#### pane optionの公開契約

pane-local user option `@pi_session_state` に、次のJSON文字列を公開する。state・title・lastRunは同時に置き換え、tmux format展開は行わない。

```json
{
  "version": 1,
  "sessionId": "<会話ID>",
  "state": "running",
  "title": "Fix the build"
}
```

| 項目 | 値 |
| --- | --- |
| `version` | `1` |
| `sessionId` | 通知で指定した会話ID |
| `state` | 通知で指定した実行フェーズ |
| `title` | 通知で指定した文字列または `null` |
| `lastRun` | `waiting-user` の通知で、会話ファイルから取得した最後の確定終了。取得できなければ省略 |

`waiting-user` を公開する際は、通知元に対応する会話ファイルから、`customType` が `pi-mux-last-run` の `custom` エントリを探す。ヘッダーと `data.sessionId` が対象 ID に一致し、`data.atMs` が正の安全な整数（epoch ms）、`data.aborted` が真偽値の記録のうち、最後に追記されたものの `atMs` と `aborted` を公開する。中断が最後ならその値を使い、非中断の終了へさかのぼらない。公開を長時間止めないよう、末尾16 MiB以内のエントリを対象にする。読み取り中の変更や失敗があれば1回だけ読み直す。対象の記録がない、またはファイルを読めない場合も、stateとtitleは公開する。`waiting-user` 以外では読み取らない。

ロック部分の競合時は、pane-local user option `@pi_session_state_pending` に、次のJSON文字列を公開する。公開は source検証済みのpaneへガード付きで行い、tmux format展開は行わない。

```json
{
  "version": 1,
  "sessionId": "<会話ID>",
  "attemptAt": 1735689600000
}
```

| 項目 | 値 |
| --- | --- |
| `version` | `1` |
| `sessionId` | 通知で指定した会話ID |
| `attemptAt` | 競合した昇格・修復の試行時刻を表す正の整数（epoch ms） |

ロック部分が成功したときと `--clear` 成功時に、`@pi_session_state_pending` を除去する。`compacting`・`waiting-user`・`waiting-approval` は `@pi_session_state_pending` を変えない。通常openによる昇格やpaneの置換でも、`@pi_session_state_pending` を変えない。公開値はworkspace登録と復元候補とは別に扱う。pane終了でpane-localの値も消滅する。

### send

`send [--wait <seconds>] <session-id> <text...>` は、稼働している対象会話のpi実体へ短いメッセージを1件届ける。稼働はpi実体の生存を指し、エージェントループの実行状態は送信の可否に影響しない。実行中・アイドル・承認やユーザー回答の待機中のいずれの状態にも送信でき、届くタイミングは受信側の状態で決まる(後述の表)。稼働していない会話へは、`open` で復元してから `send` する。`open` の完了時点で実体は稼働しているため、復元直後のセッションにも届く。並行する会話間で、重複作業の発見や引き継ぎの交渉を、対象のエージェントループへ直接通知するために使う。

会話IDは `open` と同じ形式の完全一致で指定し、`switch` と同じ稼働実体の解決を使う。serverの起動・復元、piの起動・接続、workspace登録は行わない。稼働実体がないIDと同じIDの実体が複数のときは、エラーにする。

`--wait` は `send` の直後に1回だけ指定でき、正の整数の秒数を受け付ける。それ以外の位置の `--wait` はテキストの一部として扱う。`<text...>` は会話ID以降の引数を単一スペースで連結した文字列とし、空白・引用符・改行・先頭の `-` を保持する。空文字列・空白のみ・NULを含むテキスト、および2800 code pointsを超えるテキストは、エラーにする。

送信側の識別はCLIが `PI_SESSION_ID` 環境変数から埋め、未設定のときは `external` とする。呼び出し元が送信者を指定する引数は持たない。

#### メッセージoptionの契約

メッセージは pane-local user option で届ける。option名はメッセージごとに `@pi-mux-msg-<uuid>` とし、値は次のUTF-8 JSONエンベロープをbase64エンコードした文字列とする。1メッセージ1optionとし、複数送信の読み書き競合を避ける。

```json
{
  "v": 1,
  "id": "<uuid>",
  "from": "<session-id or \"external\">",
  "at": "<ISO-8601>",
  "text": "<message>"
}
```

| 項目 | 値 |
| --- | --- |
| `v` | `1` |
| `id` | メッセージのUUID。option名のUUIDと同じ値 |
| `from` | 送信したCLIプロセスの `PI_SESSION_ID`。未設定のとき `external` |
| `at` | 送信時刻のISO-8601文字列 |
| `text` | メッセージ本文。2800 code points以下 |

テキスト上限の2800 code pointsは、tmux optionの計測容量（約4KBのbase64値は格納可能、16KBは失敗）から設定した運用上限である。

optionの書き込みは、対象paneのserver PID・pane ID・pane PIDの一致を条件とする。書き込みとoption値の読み戻しは、同じサーバー側のコマンド列で行う。Windows 以外では、対象の照合・書き込み・読み戻しを `source-file` 上の `if-shell` で行う。Windows の経路は「Windows での挙動差」に従う。消費を待つ場合は、読み戻した値が一致した後に消費を確認する。書き込みを確認できないとき、および対象paneが書き込み時点で消滅・置換しているときはエラーにする。

受信側(pi-mux-bridge拡張)は、専用tmux内のTUIセッションで自身のpane optionを約2秒間隔で確認し、`@pi-mux-msg-` 接頭辞のoptionを処理する。有効なエンベロープのメッセージは、送信側の識別と時刻を本文に付した attributed custom message(`customType: "agent-message"`)として `deliverAs: "steer"`・`triggerTurn: true` で会話へ注入し、注入後に同一条件の `if-shell` でoptionを除去する。不正な値のoptionは注入せず、除去して記録する。

| 受信側の状態 | 配信 |
| --- | --- |
| 現在のターンへ引き渡せるストリーミング中 | 現在のassistantターンのtool実行後・次のLLM呼び出し前にsteerとして届く |
| アイドル | ただちにターンを開始して届く |
| 実行の終了処理中など、引き渡すターンが未確定 | paneに保持し、引き渡せるようになった時点で届ける。ユーザー入力は待たない |
| 承認・ユーザー回答待ち | メッセージは次のターン境界まで待機する。保留中の承認は自身のUIで先に解決する |

Pi が現在の実行を中断しても、まだ Pi に引き渡していないメッセージは pane に保持し、次の実行で届ける。

受信監視を継続する失敗が起きたら、Pi の TUI の入力欄付近に、最後の失敗の時刻・処理・判別できる失敗種別を1行で表示する。応答や受信確認の成功を挟んでも表示を保持し、次に失敗したら同じ1行を上書きする。診断にはメッセージ本文・ペイン設定一覧・コマンドの生出力を含めない。ペイン不在で受信監視を停止する場合は診断を更新しない。

診断は Pi プロセスの起動中だけ表示し、ファイルには保存しない。会話ファイルに保存済みの診断は変更せず、会話履歴には表示しない。

消費の信号はoptionの除去とする。`--wait <seconds>` 指定時は、CLIがoptionの消失をポーリングして確認する。消失を確認したら `delivered` をstdoutへ出力して終了コード0で終了する。対象paneの消滅によりoptionが失われたときは配信失敗として扱う。`--wait` 省略時はoptionの書き込み確認後に、stdout・stderrへ出力せず終了コード0で終了する。

| 失敗 | 結果 |
| --- | --- |
| 稼働実体がない、同じIDの実体が複数 | optionを書かずエラーにする |
| 対象paneが書き込み前に消滅・置換 | optionを書かずエラーにする |
| テキストが上限を超える、空・不正 | 理由をstderrへ表示して終了コード1 |
| `--wait` 中にoptionが消費されない | option名とともにstderrへ表示して終了コード1 |
| `--wait` 中に対象paneが消滅 | 配信失敗としてoption名とともにstderrへ表示して終了コード1 |

### close

会話IDは省略せず、`open` と同じ形式の完全一致で指定する。前方一致や大文字小文字の正規化は行わない。専用tmux内の稼働piと起動途中の管理piを対象とし、piの起動・接続・復元・確認プロンプトを行わない。

`close` は停止の前に、[metadata](#metadata) の `worktrees` と同じ抽出で対象の保存会話を読む。記録された各パスについて、そのパスを照会先とした [Worktreeスナップショット](#worktreeスナップショット) の git の一覧（パスが属するリポジトリの worktree 一覧）に登録されているとき、そのパスを「残っているworktree」とする。パスのディレクトリが存在しない、または Git リポジトリでないときは残っていないものとして扱う。保存会話が見つからなければworktreeは空として扱う。`close --force <session-id>` と `close --if-temporary <session-id>` はこの読み取りと確認を行わない。確認の後の停止の手順は3つで共通である。`--force` は `close` の直後に1回だけ指定する。

| 状態 | 結果 |
| --- | --- |
| 登録されているworktreeが残っている | 停止や記録更新を行わずエラーにする。stderrへ残っているパスの一覧と `--force` を案内する |
| 保存会話を読み取れない、または Git の不在・照会の失敗などで worktree の一覧を取得できない | 停止や記録更新を行わずエラーにする |
| 同じ会話IDのpiが稼働中 | 対象piを終了し、終了を確認してから、そのIDの復元候補を除く |
| 同じ会話IDの管理piが起動途中 | 安全に特定した対象piを同じ手順で終了する |
| 対象piが停止済み、専用serverが不在、または有効な形式の未知ID | serverを起動せず、残っている同じIDの復元候補を除く。候補もなければ成功する |
| 引数が不足・過剰、`--force` と `--if-temporary` の併用、または会話IDの形式が不正 | 停止や記録更新を行わずエラーにする |
| 同じIDの稼働実体・管理sessionが複数、または起動途中の対象を安全に特定できない | 停止や記録更新を行わずエラーにする |
| 復元記録が不正 | 停止や記録更新を行わずエラーにする |
| 停止・終了確認・復元候補の除去に失敗 | IDと理由を報告してエラーにする。既に終了したpiを再起動しない |
| 最後のpiを停止 | 専用serverとworkspace登録を維持する。ほかに復元対象がなければ、各登録workspaceの `sessions` は空配列になる |

`close --if-temporary <session-id>` は、`--if-temporary` を `close` の直後に1回だけ指定する。条件付き停止は `close` と同じ排他の中で対象の一時状態を判定してから扱う。起動途中の管理piは、一時再開として起動したものであれば一時状態として扱う。

| 対象の状態 | 結果 |
| --- | --- |
| 同じ会話IDのpiが一時再開中 | `close` と同じ手順で終了と復元候補の除去を行う |
| 同じ会話IDのpiが通常状態 | 停止も復元候補の除去も行わず、終了コード0で終了する |
| 有効な形式のIDで稼働対象がない | serverを起動せず、停止も記録更新も行わず、終了コード0で終了する |
| 同じIDの稼働実体・管理sessionが複数、または起動途中の対象を安全に特定できない | `close` と同じく停止や記録更新を行わずエラーにする |

成功時はstdout・stderrへ出力せず終了コード0、失敗時はstderrへ理由を表示して終了コード1で終了する。保存完了済みの会話ファイル・workspace登録・他のpiとpaneを保持する。

停止成功後のsnapshot・restoreでは、停止したIDを復元対象へ戻さない。同じIDを通常openで再び起動した場合は通常の復元対象になる。停止処理はsnapshot・restore・new・open・state・workspace解除と排他し、他会話の復元候補とserver世代の保護を維持する。

#### piの終了手順

`close`（`--force`・`--if-temporary` を含む）と `workspace unregister` で対象piを終了するときの手順を定める。シェル配下のpiを停止するときはシェルを保持する。対象のpiだけを占有するpaneは終了し、空になったtmux sessionは消滅する。停止開始から全体の終了確認タイムアウトまでに終了を確認し、期限までに終了しない場合は終了確認の失敗とする。

POSIX では、対象piを次の規則で終了する。

| 条件 | 挙動 |
| --- | --- |
| 対象がシェル配下のpi | 対象piへ `SIGTERM` を送る |
| 対象がpaneを直接占有するpiで、停止開始時にtmux側の対象paneの `#{pane_pid}` が対象piのPIDと一致する | 対象piへ `SIGTERM` を送り、一定の猶予時間を上限に通常終了を待つ |
| 対象がpaneを直接占有するpiで、`SIGTERM` 送信後の猶予時間内に終了しない | tmux の `if-shell` で対象paneの `#{pane_pid}` が再び対象piのPIDと一致することを確認し、一致する場合に限り同じ `if-shell` から `kill-pane` で対象paneを強制終了する |
| 対象がpaneを直接占有するpiで、各確認時点で対象paneが不在（対象piが既に終了している場合）、またはtmux側の対象paneの `#{pane_pid}` が対象piのPIDと一致しない | その時点の停止操作（`SIGTERM` 送信または `kill-pane`）を行わない |
| 対象がpaneを直接占有するpiで、対象piが生存したままtmuxの照会または停止コマンドが失敗した | 停止の失敗としてエラーにする |

### workspace登録

フロントエンドがpiの起動前にもworkspaceの登録状態を判定し、空workspaceへ新規会話を事前ロードできるようにする。登録の正本は「snapshotと復元」で定める復元記録の `workspaces` とする。登録workspaceと復元対象の会話IDはpi-muxが更新し、稼働pi・実行フェーズ・公開タイトルは専用tmuxから取得する。登録の取得・更新は復元記録に対して行う。

`<cwd>` は呼び出し時のcwdから絶対パスへ解決する。registerは存在するディレクトリを受け付け、unregisterは消失済みのディレクトリも受け付ける。同じ絶対パスは1登録とする。

| 状態・操作 | 結果 |
| --- | --- |
| 未登録workspaceをregister | `sessions: []` のworkspaceを復元記録に追加する。piとtmux serverを起動しない |
| 登録済みworkspaceをregister | 既存の登録と復元候補を保持する |
| `new`・`open` の起動・再接続成功 | そのcwdを登録する。復元記録の読取・検証に失敗した場合は下記の保存保留に従う |
| 専用tmux内で外部から起動したpi | paneを直接占有するpiと、paneのシェル配下のpiを、拡張が公開したmetadataから `list` の既定モードと `--active` が検出し、そのcwdを登録する。専用tmux外のpiは取り込まない |
| workspaceをunregister | 全windowを対象に、そのcwdの稼働piと起動途中の管理piを[piの終了手順](#piの終了手順)に従って終了する。終了を確認してからworkspace登録と同じcwdの復元候補を除く。他workspaceと保存会話ファイルを保持する |
| 未登録workspaceをunregister | 稼働pi・復元候補があれば同じ終了・除去を行い、なければ成功する |
| 起動途中の管理piのpaneを安全に特定できない | 他paneを終了せず、workspace登録と復元候補を保持して非0で終了する |
| 不正な復元記録、または終了の失敗 | 理由を報告して非0で終了し、workspace登録を保持する。既に終了したpiは再起動しない |

登録の追加・解除では、他workspaceの登録と復元候補、および保存済みのserver世代を保持する。不正な復元記録は上書きしない。通常のpi終了後もworkspace登録は保持する。解除後の新しい起動は再び登録対象になる。登録の変更はsnapshot・restore・new・open・close・stateと同じ排他で行い、同時更新による登録や復元候補の欠落を防ぐ。

`new`・`open` では、復元記録を読み取れない、または内容が不正な場合も、起動・接続可能なpiへの接続と非接続起動の結果返却を継続する。既存記録を上書きせず、登録と復元候補の保存を保留し、理由をstderrへ表示する。記録の復旧後は、`list` の既定モードか `--active`、または次の `new`・`open` で登録を保存できる。復元保証は最後に保存完了した集合に従う。記録の書込み失敗、通知元の不一致、server世代の不一致はこの保存保留に含めず、各操作のエラーとして扱う。

register・unregisterの成功時はstdout・stderrへ出力せず終了コード0、失敗時はstderrへ理由を表示して終了コード1で終了する。

### metadata

完全な会話IDを1つ指定する。保存会話を通常側、archive側の順で探し、同じ層に同じIDのファイルが複数あれば失敗する。カスタム保存先の場合はその層だけを使う。会話ファイルが見つからない場合は `pi-mux: Saved session not found (use the complete ID): <session-id>` をstderrに表示し、stdoutへ結果を出さず終了コード1で終了する。対象の履歴を読み取れない場合は、理由をstderrに表示し、stdoutへ結果を出さず非0で終了する。取得に稼働piやtmuxを必要とせず、履歴を変更しない。

成功時は次の6項目を持つJSONオブジェクトと末尾改行をstdoutへ出力する。時刻はUTCのISO 8601文字列とする。

| 項目 | 値 |
| --- | --- |
| `id` | 会話ID |
| `ticket` | チケット起動時にpiが履歴に保存した `{project,id}`。起動時の記録がなければ `null` |
| `worktrees` | 会話IDが一致する最後の `session-worktree-metadata` の絶対パス配列。記録がなければ `[]`。該当する最後の記録で配列が不正なら取得は失敗する |
| `updatedAt` | 空白以外の表示テキストを含むassistant応答のうち、履歴の追記順で最後の応答の時刻。該当する応答がなければ `null` |
| `viewedAt` | VS Codeで会話を表示した時刻のうち、piが履歴に保存した最新の時刻。記録がなければ `null` |
| `unread` | 閲覧記録がなければ `null`。最新の閲覧記録が指す応答IDと`updatedAt` が選んだ応答のIDが異なれば `true`、同じなら `false`。応答がまだなければ応答IDは `null` |

チケットと閲覧はその会話IDで保存した記録だけを使い、別の会話からコピーされた記録は使わない。閲覧は表示確認に成功した場合だけ記録する。閲覧記録には、表示操作前の履歴から `updatedAt` と同じ基準で選んだ応答のIDを保存する。対象履歴の置き換えを検出した場合や、この応答が現在の分岐にない場合は閲覧記録を保存しない。稼働中のpiが書き込む履歴を外部から同時に差し替えた場合、検証と追記の間の置き換えは検出を保証しない。表示操作の開始後に保存された応答は、閲覧通知が届くまでに保存されたものでも既読にしない。閲覧通知は同じ会話を保持するpiが処理し、表示時刻が等しい記録は履歴の追記順で最後のものを使う。

個別取得では対象以外の会話本文を集計しない。前回解決したパスは、対象のIDと探索条件が一致する場合に再利用する。ファイルの移動・消失や探索条件の変化を検出した場合は保存会話を探し直す。対象の履歴が変わらなければ本文を再読せず、通常の追記では最後に処理した改行から先を集計する。末尾の未完行は改行が届くまで集計しない。履歴の置き換え・縮小・追記境界の不一致、キャッシュの欠損・破損を検出した場合は履歴から再集計する。同一ファイルをその場で書き換えたうえで、直前の追記境界を保ったまま伸ばす任意の編集は追記との区別を保証しない。

### Worktreeスナップショット

`pi-mux worktree snapshot <JSON>` は、呼出時の cwd を基準に Git worktree の実状態と操作対象のパスを取得する内部インターフェースである。Git を直接起動し、Bash・WSL・tmux・稼働中の pi を必要としない。リポジトリ・セッション履歴・復元記録は変更しない。

入力は `{ "shellDirectories": string[], "gitDirectories": string[], "paths": string[] }` 形式の単一の JSON 引数とする。次の順で照会先と操作対象のパスを解決する。パスが空文字列、または NUL を含む場合は受け付けない。

1. 呼出時の cwd から `shellDirectories` の各 `cd` を順に適用する。通常の Bash の論理 `cd` と同じく、`link/..` はリンク先ではなくリンク自体の親を指す。
2. その位置の実体を基準に、`gitDirectories` の各 `git -C` を順に適用する。`link/..` は OS 上で Git が移動する位置を指す。最後の位置にあるリポジトリを照会する。
3. Git の作業ディレクトリを基準に `paths` の操作対象を解決する。まだ存在しないパスも受け付ける。

Windows では、Git for Windows の Bash で使う `/c/path` などのドライブパスと、`C:/path` などの Windows パスを受け付ける。出力のパスは実行 OS の絶対パスにそろえる。既存部分はシンボリックリンクを解決し、同じ対象を指すパスは同じ値で返す。

成功時は `{ "cwd": string, "worktrees": [{ "path": string, "identity": string }], "paths": string[] }` 形式の JSON と末尾改行を stdout に出す。`cwd` は Git の一覧先頭のリポジトリルート、`worktrees` は Git の一覧順に並ぶ現存する非 bare worktree、`identity` は同じ worktree を移動前後で識別するための値、`paths` は指定順の操作対象パスとする。入力や Git の出力が不正、または照会に失敗した場合は stdout に結果を出さず、理由を stderr に表示して非0で終了する。

### 一覧系コマンドの出力形式

`list` と `restore --dry-run` は、既定でstdoutへ見出し付きのプレーンテキスト表を出力する。データが0件の表は見出しだけを表示する。欠損値は `-` とし、セル中の制御文字（Unicodeの `Cc` と `Bidi_Control`）と行・段落区切り文字は `\uXXXX` 表記にする。

`--json` を付けると、表の代わりに各コマンドで定めるJSONと末尾改行をstdoutへ出力する。オプションの順序は問わない。

### list

| オプション | 対象と出力 |
| --- | --- |
| 指定なし | [統合一覧](#統合一覧)：稼働中のpiと通常側の保存会話を1つの一覧にする |
| `--active` | [稼働一覧](#稼働一覧)：保存会話を一覧の掲載対象として列挙しない |
| `--all` | [保存済み一覧](#保存済み一覧)を出力する。専用tmuxを参照しない。任意で `--cwd <absolute-cwd>` を指定できる |
| `--displayed` | [表示中の会話一覧](#表示中の会話一覧)。任意で `--client-pid <pid>` を指定できる |

`list` は上表のオプションと `--json` を受け付け、各オプションは1回まで指定できる。`--active`・`--all`・`--displayed` は同時指定できない。`--cwd` は `--all` と、`--client-pid` は `--displayed` とだけ組み合わせる。

#### 統合一覧

登録済みworkspaceの保存会話は、[保存済み一覧](#保存済み一覧)と同じ抽出条件で通常側だけを列挙する。カスタム保存先では保存済み一覧と同じ範囲を使う。これらの履歴の出所を `normal` とする。

`normal` の履歴に会話IDがない場合、稼働一覧の `sessions` にあるpaneが公開したファイルから履歴を個別に取得する。対象は、親ディレクトリが既定の保存先における登録済みcwdグループの `archive/` とファイルシステム上で同一であり、ヘッダーの会話IDが一致する、読み取り可能な `.jsonl` の通常ファイルに限る。末尾のファイル名がシンボリックリンクの場合は参照先を読み取らない。この方法で取得した履歴の出所を `live-archive` とする。archive側は列挙せず、公開されたパスから取得できない場合も別のファイルを探さない。

JSONは `[{cwd,sessions:[{id,file,active,saved,state,title,publishPending,lastRun?,btime,mtime,size,temporary?,groupId?,history?}]}]` の配列。セッション0件の登録済みworkspaceも含める。workspaceは稼働一覧の順とし、履歴だけに現れるcwdはその後に並べる。同じ会話IDはcwdが異なっても1件にまとめる。IDごとに稼働一覧と履歴の各先頭を採用し、所属cwdは稼働一覧の値を優先する。各workspaceでは稼働一覧の順に稼働中の会話を並べた後、保存済みだけの会話を保存済み一覧と同じ順に並べる。

| 項目 | 値 |
| --- | --- |
| `active` | 稼働一覧にある会話は `true`、それ以外は `false` |
| `saved` | 会話ファイルの存在が稼働一覧で確認できるか、履歴で取得できる場合は `true`、それ以外は `false` |
| `id`・`file` | 会話IDとファイルパス。履歴があれば履歴のパス、それ以外はpaneが公開するパス |
| `state`・`publishPending` | 稼働一覧の値。値がないときは `null` |
| `lastRun` | 稼働一覧に値があるときだけ、その値を含める |
| `temporary` | 稼働一覧で一時再開中の場合にだけ `true` |
| `groupId` | 稼働中・保存済みだけの会話ともに、[稼働一覧](#稼働一覧)と同じ規則で所属グループを返す。単独の会話では省略する |
| `title` | 稼働一覧のタイトル、なければ履歴のタイトル。どちらもなければ `null` |
| `btime`・`mtime`・`size` | 履歴の値。値がないときは `null` |
| `history` | 保存会話の履歴を取得できたときだけ `{cwd: string, title: string \| null, source: "normal" \| "live-archive"}` を含める。`cwd` は保存ファイルのヘッダーのcwd、`title` は保存ファイルから解決したタイトル（解決できなければ `null`）、`source` は履歴の出所とする。履歴のファイルパスと日時・サイズは外側の `file`・`btime`・`mtime`・`size` を使う |

表は `WORKSPACE`・`SESSION ID`・`STATE`・`UPDATED (UTC)`・`TITLE` の順で同じ会話を列挙する。時刻の表記は保存済み一覧と同じとする。`STATE` は稼働していなければ `inactive`、送信待ちなら `waiting-send`、それ以外でまだ保存されていなければ `unsaved`、保存済みで稼働中なら `state` の値（なければ `active`）を表示する。

稼働一覧の自動登録の結果を保存済み会話の探索対象に反映する。取得に失敗した場合は部分結果を出力せず、stderrへ理由を出して非0で終了する。

#### 稼働一覧

登録済みcwdと専用tmuxの稼働piを統合する。表は `WORKSPACE`・`SESSION ID`・`STATE`・`TITLE` の順で、稼働piごとに1行を表示する。workspaceはJSONと同じ順で、各workspaceでは `sessions`、`empty` の順に表示する。`empty` の行は送信待ちなら `waiting-send`、それ以外は `unsaved` とする。稼働piがないworkspaceは表に行を作らない。

JSONは `[{cwd,sessions:[{id,file,state,title,publishPending,lastRun?,temporary?,groupId?,reloadStatus?,reloadedAt?}],empty:[{id,file,state?,temporary?,reloadStatus?}]}]` 形式の配列と末尾改行を返す。workspaceの `cwd` は絶対パスで、`sessions` と `empty` は該当する会話がなければ空配列になる。復元候補を稼働piとして代用しない。PID・tmux targetは内部検証に使う。

稼働piは、metadataの `file` が存在すれば `sessions` に、未作成なら `empty` に掲載する。`empty` の要素は送信待ちの間だけ `state: "waiting-send"` を持ち、`title`・`publishPending`・`lastRun` は持たない。どちらの配列でも一時再開中だけ `temporary: true` を追加する。

`list --active --json` は [reload の待機状態](#reload-の待機状態)を `reloadStatus` で示す。`waiting-reload` は掲載対象の稼働piに付ける。`reloading` は、登録済みcwdに属し、対象paneが終了済みでなく現在の専用serverに存在する間、metadataの公開有無にかかわらず付ける。このモードの `reloading` だけが、metadata未公開のpaneを掲載できる例外である。対象paneが終了済みになったか消失した会話は、`reloading` として掲載しない。どちらの状態でもない要素では `reloadStatus` を省略する。`reloading` の掲載と `state`・`title`・`publishPending` の値は `list --active --json` にだけ適用し、ほかのモードでは metadata未公開の間は稼働piとして掲載せず、公開後は通常の稼働piとして掲載する。

`reloading` の会話は、現在の専用serverで実行中の `reload` が書いた待機レコードのsessionとpaneの照合で特定する。sessionは、Linuxではtmux session ID、Windowsではsession IDと `name` を照合する。対象paneの起動記録 `@pi-mux-launch` との照合は、起動記録が現在のプロセスを指す間の補助とする。Linuxで起動記録が置き換え前のpiプロセスを指す間も、レコードとの照合で掲載を続ける。起動記録が現在のプロセスを指し、その会話IDがレコードと一致しない場合は掲載しない。`id`・`cwd`・`temporary`・`file` には、レコードに保持した置き換え直前の対象paneの値を使う。この照合に必要な追加のtmux照会は、reload待機レコードがある場合だけ行う。

`reloading` の `file` は、metadataの `file`（未作成の保存予定先を含む絶対パス）をレコードから使う。`sessions` と `empty` の区分は、その `file` が `list` の実行時点に実在するかで判定する。置き換え後に会話ファイルが作られた場合も同じで、実在すれば `sessions` に、実在しなければ `empty` に掲載する。`sessions` に掲載する要素の `state` は `null`、`title` は会話ファイルから解決した値（解決できなければ `null`）、`publishPending` は `null` とし、`lastRun` は省略する。

対象paneのmetadataが公開済みでも、`reloading` の間はその会話を1要素として掲載し、通常の稼働piとして重ねて掲載しない。`reloading` の終了後は、稼働piの掲載条件を満たす場合だけ通常の規則で掲載する。

`list --active --json` の `sessions` は、現在のpiが `reload` による置き換えで起動し、その公開が確認されていれば `reloadedAt` を返す。値は公開を確認した時刻（Unix epoch ミリ秒の正の安全な整数）。同じ起動実体の一覧再取得や別の `reload` による置き換え済みの確認では値を変えない。`reloading` の要素や、現在のpiに対する成功時刻を確認できない要素では省略する。

| 項目 | 型 | 値 |
| --- | --- | --- |
| `id` | `string` | 会話ID |
| `file` | `string` | 会話ファイルの絶対パス。未作成の保存予定先も含む |
| `groupId` | `string` | 会話ファイルの custom entry `agents.group` の `data`（`{sessionId,groupId}`）から、`sessionId` がその会話の `id` に一致し、`groupId` が会話 ID 形式の文字列である最初の記録を採用する。該当する記録がなければ単独の会話として省略する |
| `state` | `string \| null` | `running`・`compacting`・`waiting-approval`・`waiting-user`・`waiting-send` のいずれか。確認できない場合は `null` |
| `title` | `string \| null` | セッションのタイトル。公開値を優先し、公開値がなければ会話ファイルから解決したタイトル（保存済みセッション名、なければ最初の user メッセージ）を使う。いずれも確認できない場合は `null` |
| `publishPending` | `{"attemptAt": number} \| null` | pane に未完了の昇格・修復の試行が記録されているとき、その試行時刻を含むオブジェクト。それ以外は `null` |

`lastRun` は同じpane optionの会話 ID と version が一致し、`atMs` が正の安全な整数、`aborted` が真偽値のときだけ返す。保存会話を読んで補完しない。欠落や不正値は他の項目に影響しない。

`reloading` 以外の実行フェーズとtitleは、同じpane option `@pi_session_state` のJSONから取得する。現在の会話と起動実体に対応する送信待ちの終了時刻がまだ来ていなければ、保存の有無を問わず一覧の `state` を `waiting-send` とする。titleは公開値を優先し、公開値がなければ会話ファイルから解決したタイトル（保存済みセッション名、なければ後述の最初の user メッセージ）を使う。公開形式と更新契約は「state」の「pane optionの公開契約」に従う。接続・セッションのアクティブ化・保存会話の再読み込みを行わず、タイトル公開後の `list` に反映する。

| 条件 | `state` | `title` |
| --- | --- | --- |
| optionが未公開、不正JSON、`version` が1でない、または `sessionId` が一覧の会話IDと一致しない | `null` | 会話ファイルから解決したタイトル |
| `version` と `sessionId` が有効 | `running`・`compacting`・`waiting-approval`・`waiting-user` のいずれかなら採用し、それ以外は `null` | 文字列ならそのまま採用し、`null`・欠落・その他の型は会話ファイルから解決したタイトル |

共通のversion・会話ID検証後はstateとtitleを独立して検証する。titleを持たない旧形式やtitleの型が不正な値でも、有効なstateは保持する。stateが不正でも有効なtitleは保持する。いずれの値が `null` でも、pi自体は一覧に残す。

`reloading` 以外の`publishPending` は、pane option `@pi_session_state_pending` のJSONから取得する。optionが未公開、不正JSON、`version` が1でない、`sessionId` が一覧の会話IDと一致しない、または `attemptAt` が正の整数でない場合は `null` とし、それ以外は `{"attemptAt":<attemptAt>}` を返す。公開形式と除去の契約は「state」の「pane optionの公開契約」に従う。`publishPending` は追加フィールドであり、既存項目の型・値・検証を変えない。`@pi_session_state_pending` が未公開のpaneでは `publishPending` は `null` になり、この項目を解釈しない一覧の読み手は、既存項目だけを同じ契約で扱える。

会話ファイルから解決したタイトルは、会話ファイル内で最後の `session_info` エントリの `name` とし、セッション名が利用できない場合は最初の user メッセージとする。セッション名は、ファイル末尾から逆順に走査して最初に見つけた `session_info` エントリを使う。`name` が空白のみを含む文字列・空文字列・`undefined` のエントリはセッション名の明示的なクリアとして扱い、さらに前のエントリへは辿らない。これはpi本体がセッション名の共有値として返す規則と同じである。セッション名が利用できない場合、titleは最初の user メッセージへフォールバックする。ファイル先頭から順に走査し、`type` が `message` で `message.role` が `user`、テキスト部分が空でない最初のエントリを使う。`content` が文字列ならそのまま使い、配列なら `type` が `text` のブロックの `text` を単一のスペースで結合する。pi本体のセッション一覧が最初のメッセージとして扱う規則と同じである。フォールバックのタイトルは、改行を含む連続する空白を単一のスペースへ置き換え、前後の空白も取り除いた上で、最初の80 code pointsへ切り詰める。サロゲートペアは1 code pointとして数え、省略記号は付けない。会話ファイルが未作成・読み取れない場合や、セッション名も最初の user メッセージも解決できない場合は、titleを `null` にする。

通常の掲載にはmetadataが必要であり、会話IDと絶対パスのcwd・fileを検証する。paneを直接占有するpiは、公開したpi PIDとpane PIDの一致を検証する。シェル配下のpiは、公開したpane PIDの一致とpi PIDがその子孫であることを検証し、終了済みpiを一覧から除く。終了済みpaneは含めない。不正metadataはエラーとする。startupを持たないmetadataと、startupが `accepted` または `ready` のmetadataを受け付ける。一覧への掲載は復元成功を示さず、復元では `ready` を必須とする。

| 状態 | 結果 |
| --- | --- |
| 専用serverが未起動、または掲載対象の会話がない | 表は見出しだけを表示する。JSONは登録済みworkspaceを空の `sessions`・`empty` とともに返し、登録もなければ `[]` を返す。どちらも終了コード0とする |
| tmuxからの取得に失敗 | 理由をstderrへ表示し、非0で終了する |

`list` の既定モードと `--active` は、metadataで稼働を確認した未登録cwdがある場合だけworkspace登録を書き込む。workspace登録と「再取得とキャッシュ」で定めるタイトルキャッシュ以外のディレクトリ作成・JSON書込みを行わない。server起動・復元は行わない。登録の追加時は既存の復元候補とserver世代を保持する。

#### 表示中の会話一覧

専用tmuxに接続中のクライアントごとに、表示中のwindowのactive paneに稼働piがあれば1件を返す。同じ会話を複数のクライアントが表示していれば、クライアントごとに1件を返す。保存前の会話も対象とする。

`--client-pid <pid>` を指定すると、[switch](#switch) のPID照合と同じ条件でクライアントを絞る。複数のクライアントが一致する場合は、表示内容にかかわらずエラーにする。

表の列は `CLIENT PID`・`WORKSPACE`・`SESSION ID`・`TMUX TARGET`・`FILE` の順とする。JSONは件数とPID指定の有無にかかわらず `[{"clientPid":123,"id":"session-id","cwd":"/path/to/workspace","file":"/path/to/session.jsonl","target":"tmux-session-name"}]` 形式の配列を返す。`clientPid` は絞り込みに指定した値ではなくtmuxクライアント自身のPID、`target` は表示先のtmuxセッション名とする。`id`・`cwd`・`file` はactive paneのpiのmetadataの値とする。

| 状態 | 結果 |
| --- | --- |
| 専用serverが未起動、対象クライアントがいない、または対象クライアントがpiを表示していない | 表は見出しだけ、JSONは `[]` を出力し、終了コード0 |
| PIDが複数クライアントと一致、またはtmuxからの取得に失敗 | 理由をstderrへ表示し、非0で終了 |

状態は変更しない。server・piの起動や接続、workspace登録、保存会話の探索は行わない。

### gc

`gc [--exclude <session-id>]... [--json]` は、登録済みworkspaceの通常側の保存会話のうち古いものをarchive側へ退避し、保存先を読む一覧の対象を小さく保つ。`--exclude` は何回でも指定でき、指定した会話IDを退避対象から除く。会話IDは `open` と同じ形式で、完全一致で扱う。指定した会話IDが保存会話に無くてもエラーにしない。

退避は、[保存会話の探索範囲](#保存会話の探索範囲)のうち既定の保存先のときだけ行う。保存先が環境変数・settings のときは何も移動せず、移動0件で終了する。

退避対象は、[保存済み一覧](#保存済み一覧)と同じ抽出条件・同じ並び（`mtime` 降順、`null` は後方、同値は `file` 昇順）で列挙した通常側の保存会話のうち、次の4つすべてに当てはまる会話とする。cwdグループは会話ファイルの親ディレクトリで判別する。

1. 同じcwdグループの並びで先頭から50件より後ろにある
2. [稼働一覧](#稼働一覧)の `sessions` と `empty` のどちらにも会話IDが現れない
3. [復元記録](#snapshotと復元)の `sessions` に会話IDが現れない
4. `--exclude` で指定された会話IDに一致しない

通常終了した会話は復元記録から外れるため、以後は退避対象になり得る。

退避先は、対象の会話ファイルと同じcwdグループの `archive/` 直下に同じファイル名で置いたパスとする。`archive/` がなければ作る。退避先に同じファイル名のファイルがある会話は移動失敗として扱う。移動は同じファイルシステム内の `rename` で、ファイルの内容は変えない。

1件の移動に失敗したときは理由をstderrへ出し、残りの対象を続ける。退避対象の選定後に移動元が消えた場合（`ENOENT`）は、成功にも失敗にも数えず、stderrにも出さない。終了コードは0とする。

`gc` は `new`・`open`・`restore` と同じ排他の中で、稼働一覧の取得・復元記録の読取・保存会話の列挙・移動を行う。排他の待機上限は他の操作と同じで、上限までに取れない場合は理由をstderrへ出して非0で終了し、何も移動しない。稼働一覧は `list --active --json` と同じ掲載条件で取得する。稼働一覧を取得できない、または復元記録の読取・検証に失敗した場合は、何も移動せず、理由をstderrへ出して非0で終了する。

`--json` では `{"moved":[{"from":"/path/to/session.jsonl","to":"/path/to/archive/session.jsonl"}],"failed":[{"file":"/path/to/other.jsonl","error":"…"}]}` 形式のJSONと末尾改行をstdoutへ出す。`moved` には移動が成功した会話だけを、`failed` には失敗した会話だけを、それぞれ退避対象の並びの順で含める。`file` は移動元のパス、`error` はstderrに出した理由と同じ文字列とする。失敗が0件なら `failed` は空配列とする。

`--json` を付けないときは、移動が成功した件数を `archived N sessions to archive/` とstdoutへ出す。N は移動が成功した会話の件数で、0件のときも出す。

workspace登録、復元記録、piの起動、serverの起動・接続、archive側の既存ファイルの変更は行わない。タイトル・`btime`・`mtime` の解決には[再取得とキャッシュ](#再取得とキャッシュ)と同じキャッシュを使う。保存会話の列挙に失敗した場合は部分結果を出力せず、理由をstderrへ出して非0で終了する。

### switch

`switch <session-id> [--client-pid <pid>]` は、専用tmuxに接続中のクライアントが表示するtmuxセッションを、その会話IDのpi実体が属するtmuxセッションへ切り替える。会話IDは `open` と同じ形式の完全一致で指定する。serverの起動・復元、piの起動、workspace登録は行わない。

切替先は、全生存paneのmetadataから会話IDと一致するpi実体を探し、tmuxセッション名の完全一致で解決する。同じ会話IDの実体が複数ある、または未知のIDのときは切替せずエラーにする。

クライアントの特定は次のとおり行う。

| 条件 | 結果 |
| --- | --- |
| `--client-pid <pid>` 指定時 | 接続中クライアントのうち、クライアントプロセスのPIDが `pid` と一致するか、`/proc/<クライアントPID>/status` のPPidが `pid` と一致するものを1つ使う。該当がない・複数あるときは切替せずエラーにする。Windows での親プロセス照合は「Windows での挙動差」に従う |
| `--client-pid` 省略時 | 接続中クライアントがちょうど1つのときそれを使う。0個または2個以上のときは切替せずエラーにする |

Linux・WSL の切替は `switch-client -c <クライアント> -t =<tmuxセッション名>` で行う。

Windows では、特定したクライアントが移動元の psmux セッションに接続する唯一のクライアントだと確認してから、そのセッションに切替要求を送る。一意と確認できない場合は要求を送らず、終了コード1を返す。他のセッションに接続するクライアントの数は、この確認に影響しない。切替先の名前で始まる別セッションが同じ専用 psmux に存在する場合も、要求を送らず終了コード1を返す。

Windows では、特定した実クライアントPIDが切替先に接続登録されたことを確認してから成功を返す。期限内に確認できない場合は切替結果は不明として終了コード1を返す。psmux は選択したクライアントと切替先を確認から実行まで固定しない。確認後に移動元の接続が変わる競合や、切替先の消失と前方一致する別セッションの出現が重なる競合は防げない。これらの制限は、psmux が指定クライアントと切替先を実行時に厳密に指定できるまで適用する。

成功時は stdout・stderr へ出力しない。失敗時は理由を stderr へ表示する。

| 終了コード | 結果 |
| --- | --- |
| `0` | 切替成功 |
| `2` | 生存 pane に指定 ID の Pi が見つからない |
| `3` | 対象 Pi は見つかったが、該当する接続クライアントがない。接続を待つ場合は呼び出し側が再試行する |
| `1` | その他の失敗（該当する Pi またはクライアントが複数ある場合を含む） |

### 保存済み一覧

`list --all` は、復元記録の `workspaces` に登録されたcwdごとの保存会話を列挙する。`--cwd` を指定した場合はその絶対パスだけを対象とし、未登録なら結果は0件となる。

表は `WORKSPACE`・`SESSION ID`・`UPDATED (UTC)`・`TITLE` の順で、JSONと同じ並びで1会話につき1行を表示する。更新日時は `mtime` をUTCのISO 8601形式で表示する。日時として表現できない値は欠損値と同じ `-` で表示する。

JSONでは `[{"id":"session-id","cwd":"/path/to/workspace","file":"/path/to/session.jsonl","title":"name","btime":1735689600000,"mtime":1735693200000,"size":1024}]` 形式のJSON配列と末尾改行を返す。

「保存会話の探索範囲」のうち、対象cwdに対応するグループの通常側とarchive側を列挙する。保存先が環境変数・settings のときは、保存先直下の `*.jsonl` のうちヘッダーのcwdが対象cwdに一致する会話を列挙する。同じ会話IDが通常側とarchive側にある場合は通常側を返し、そのIDのarchive側を結果から除く。

各要素は次の7項目を持つ。

| 項目 | 型 | 値 |
| --- | --- | --- |
| `id` | `string` | 会話ファイル先頭行（ヘッダー）の会話ID |
| `cwd` | `string` | ヘッダーのcwd。グループディレクトリ名より優先する |
| `file` | `string` | 会話ファイルの絶対パス |
| `title` | `string \| null` | `list` と同じ規約で会話ファイルから解決したタイトル（保存済みセッション名、なければ最初の user メッセージ）。いずれも解決できない場合は `null` |
| `btime` | `number \| null` | 会話ファイル内で物理的に最初に現れる、`type` が `message` で `message.role` が `user` のエントリの `timestamp` をミリ秒へ解釈した値。初回ユーザーメッセージの送信日時 |
| `mtime` | `number \| null` | 会話ファイル内で物理的に最後に現れる、`timestamp` をミリ秒へ解釈できる有効な `message` または `compaction` エントリの `timestamp`。会話の最新活動時刻。該当するエントリがなければ `null` |
| `size` | `number` | 会話ファイルのサイズ（バイト） |

`btime` の対象となる最初の user メッセージは、テキストの有無によらず選び、画像のみのメッセージも含む。時刻は `message.timestamp` ではなく、そのメッセージを保存したエントリ側の `timestamp` を使う。後続のメッセージ送信で `btime` を更新しない。

ヘッダーが読めない・不正なファイル、および `timestamp` をミリ秒へ解釈できないヘッダーのファイルは結果から除く。有効なヘッダーを持つ保存会話は、次のとおり結果に含める。

| 条件 | 結果 |
| --- | --- |
| 最初の user メッセージが未保存 | `btime: null` として結果に含める |
| 最初の user メッセージが保存済み | そのエントリの時刻を `btime` として結果に含める |

並びは `mtime` の降順とする。`mtime` が `null` の要素は有効な `mtime` を持つ要素の後方に並べ、`mtime` が等しい要素は `file` の昇順とする。archived（負論理）の判定は行わず、対象cwdの保存会話全件を返す。復元記録と会話ファイルへの書込み、serverの起動、piの起動は行わない。

#### 再取得とキャッシュ

`list --all` のタイトル・btime・mtime の取得と、`list` で公開titleがない場合のタイトル解決は、同じファイル単位のキャッシュを呼び出し間で共有する。どちらで取得した結果も、もう一方で再利用できる。キャッシュは最終的に解決したタイトル、すなわち保存済みセッション名または最初の user メッセージのフォールバックと、btime・mtime を保存する。後にセッション名を付けると会話ファイルの fingerprint が変わるため、再解決ではセッション名が優先される。公開titleの優先順位と「list」で定めるタイトルの解決規約は維持する。

キャッシュは会話ファイルと復元記録から独立した再生成可能なものとし、CLIが管理する。利用者による作成・更新・削除を前提にしない。キャッシュの有無によらず、一覧の各項目と並び順は原本から取得した結果と同じにする。

| 条件 | 結果 |
| --- | --- |
| 会話ファイルに変更がなく、有効なキャッシュがある | 会話ファイル本文を読み直さず、保存済みのタイトル・btime・mtime の解決結果を再利用する |
| 会話ファイルを追加・追記・上書き・切り詰めた | 次の `list --all` と、タイトルを解決する次の `list` に現在の内容を反映する。変更したファイルのタイトル・btime・mtime は原本から解決する |
| 会話ファイルを改名・削除した | 次の `list --all` に現在のファイル構成を反映する |
| キャッシュがない・破損している・未対応の形式である | 原本から結果を取得する |
| キャッシュの保存に失敗した | 原本から取得した結果を返す。キャッシュ保存の失敗だけを理由に取得を失敗させない |

`list --all` で保存会話129件・合計約1.43GBを対象とする性能の受入基準は、次のとおりとする。

| 条件 | 応答時間 |
| --- | --- |
| 有効なキャッシュがあり、原本に変更がない再取得 | 1秒以内に返す |

### snapshotと復元

復元記録は `${PI_CODING_AGENT_DIR:-~/.pi/agent}/pi-tmux/pi-mux-restore.json` に、次のJSON形式で保存する。`workspaces` は登録済みworkspaceの全件を表し、稼働piや復元候補がないworkspaceも保持する。ワークスペースは起動cwdの絶対パスでまとめ、`sessions` は復元対象として保持する会話IDの文字列配列とする。

```json
{
  "version": 1,
  "generation": "server-generation",
  "workspaces": [
    {
      "cwd": "/path/to/workspace",
      "sessions": ["session-id", "retry-session-id"]
    },
    {
      "cwd": "/path/to/empty-workspace",
      "sessions": []
    }
  ]
}
```

| 項目 | 値 |
| --- | --- |
| `version` | `1` |
| `generation` | 保存対象のserver世代を表す文字列。記録がなく、serverを起動せず登録だけを保存する場合は空文字列。既存記録の登録変更では保存済みの値を保持する |
| `workspaces` | cwdごとの登録workspace配列。登録がない場合だけ空配列 |
| `cwd` | ワークスペースの起動cwdの絶対パス |
| `sessions` | そのcwdで通常の復元対象として保持する会話IDの配列。稼働中・復元途中・復元失敗・初期化未完了の会話を含み、起動や復元成功だけでは除外しない。復元対象がなければ空配列 |

同じcwdは1つのワークスペースにまとめる。同じ会話IDに異なるcwdが指定された記録はエラーとする。記録がなければ登録と復元候補は空として扱う。不正・未対応形式・読取り失敗は理由を報告し、既存記録を上書きしない。

snapshotと復元候補の更新は、登録workspaceを保持したまま `sessions` を更新する。新しい管理会話のcwdは登録に加える。最後の候補の除外、一時再開、復元失敗、保存会話の消失、server再起動・復元の途中でも登録を除かず、登録の除去はworkspace解除に従う。

`server-generation` は、専用serverの1回の生存期間を識別するCLI発行の内部IDである。CLIが専用serverを初期化するときに発行し、同じserverの生存中は同値、再起動後は別の値にする。sessionの作成・終了hookは発火元の世代を `snapshot` の引数へ渡す。CLIは現世代と照合し、旧世代の遅延処理による新世代の記録変更を防ぐ。通常の `snapshot` で引数を省略した場合は、現世代を対象とする。`generation` が空文字列の記録は復元候補を持たない登録用の記録とし、専用serverの初期化・復元または現世代のsnapshotで、登録を保持したまま現世代に更新する。引数で指定された旧世代のsnapshotは、この場合も記録を変更しない。

管理会話は、tmux session環境の `PI_TMUX_SESSION_ID` と、そのsessionの起動cwdで識別する。これらはpi起動前から設定する。snapshotはpaneに起動後公開されるmetadataを待たず、通常状態の管理会話を採取し、復元途中・復元失敗・初期化未完了の候補と合わせて `sessions` に保持する。一時状態はpi起動前から判別可能とし、初回と後続のsnapshotのどちらでも一時再開中のIDを除外する。過去の候補との統合でも、そのIDを復元対象へ戻さない。sessionの作成・終了hookでsnapshotを実行する。

| 状態・操作 | 結果 |
| --- | --- |
| 正常稼働中にsessionを作成・終了 | 新しい管理会話を `sessions` に加え、通常終了した会話を除く。最後の復元対象がなくなっても登録workspaceを `sessions: []` で保持する |
| serverが消失・接続拒否・shutdown中、または採取に失敗 | 保存完了済みの集合を保持し、失敗理由を報告する |
| 古いserver世代のhookが遅延実行 | 新しい世代の記録を変更しない |
| server起動（[チケットディスパッチ用の内部起動](#チケットディスパッチ用の内部起動)・dispatcher作成を除く）または `restore` | 保存集合のうち保存会話があるものを、同じID・cwd、1会話1sessionで非接続起動する。起動準備と復元記録の更新は直列に行う。初期化完了の待機だけを最大2件並行し、枠が空き次第、次の候補の起動準備に進む |
| 保存会話が存在しないことが確定 | その候補を記録から除外する。未保存の空新規もこの条件に従う |
| 作成受付だけ確認済みの稼働pi が復元候補に含まれる | 作成受付を復元成功と見なさず、初期化完了を確認できない候補として理由を報告し、次回の復元対象に保持する |
| 復元するpi の拡張初期化中 | 起動成功として扱わず、その候補を次回の復元対象に保持する |
| 拡張初期化を完了して入力待ちになったpi の通常終了 | その会話を復元対象から外す |
| 保存先の重複・アクセス失敗・不正データ・cwd欠落・pi起動失敗・初期化中の終了・起動タイムアウト | IDと理由を報告し、その候補を次回の復元対象に残す。他の候補と通常の `new`・`open` は継続する |
| 失敗候補が残った状態で通常snapshot | 稼働会話と失敗候補を同じ `sessions` に保持する |
| 同じIDが既に稼働中 | 同じpi実体と一時・通常の状態を維持し、重複起動しない |
| workspace登録・解除・snapshot・restore・new・open・close・stateの同時実行、または復元処理の異常終了 | 復元途中の部分集合で候補を消さず、重複起動を防ぐ。異常終了した実行者の排他は後続処理を妨げない |

復元は保存会話を開いた入力待ち状態にする。初期入力・LLM再送信・tool再実行・自動続行は行わない。window/paneの配置は復元しない。復元保証の基準は最後に保存完了した集合であり、保存完了前の書込みと未保存の会話内容は保証しない。

#### restore --dry-run

`restore --dry-run [--json]` は、復元を実行せずに、復元記録の各候補について、今すぐ `restore` を実行した場合の扱いを一覧にする。`--dry-run` と `--json` は各1回まで指定できる。`--json` は `--dry-run` とだけ組み合わせる。それ以外の引数はエラーにする。

専用serverとスケジューラを起動しない。専用serverが稼働していないときは全候補を稼働なしとして判定する。piの起動、復元記録・復元中の目印 (`@pi-mux-restoring-<id>`)・tmuxのoptionの変更は行わない。

| action | 本番の `restore` での扱い |
| --- | --- |
| `keep` | そのまま。再起動しない |
| `start` | 解決した保存ファイルで起動する |
| `remove` | 復元記録から除外する |
| `fail` | 復元記録に残したままエラーを報告する |

判定は `restore` が候補ごとに行う保存会話の解決・稼働検査・起動準備と同じ条件で行い、候補ごとに次の表の上から順に最初に一致した行の `action` と `detail` を採用する。保存会話は[保存会話の探索範囲](#保存会話の探索範囲)で解決する。候補の並びは復元記録の順（`workspaces` の順、各 `sessions` の順）とする。

| 条件 | action | detail |
| --- | --- | --- |
| 同じIDの管理会話が一時再開中 | `remove` | `temporary session` |
| 保存会話が見つからない | `remove` | `saved conversation not found` |
| 保存会話の解決に失敗した（保存先の重複、保存先へのアクセス失敗、不正なヘッダー） | `fail` | `Ambiguous session ID: <id> (<n> files)`、`Invalid session header: <file>` など |
| 保存会話のcwdが記録のcwdと一致しない | `fail` | `Saved working directory differs from snapshot: <保存会話のcwd>` |
| 稼働検査に失敗した（同じIDの稼働実体が複数、paneのmetadataの不正など） | `fail` | `Multiple pi processes are running for session <id>` など |
| 同じIDのpi実体が稼働中で、初期化完了（`startup` が `ready`）を確認している | `keep` | `running` |
| 同じIDのpi実体が稼働中で、初期化完了を確認していない（作成受付だけ確認済み） | `fail` | `Running pi has not confirmed initialization completion` |
| 同じIDの管理会話が起動中で、paneのmetadataが未公開（拡張初期化中） | `keep` | `starting` |
| 保存会話のcwdのディレクトリが存在しない | `fail` | `Session working directory does not exist: <cwd>` |
| 上記のどれにも当てはまらない | `start` | 解決した保存ファイルの絶対パス |

`fail` の `detail` は、`restore` が同じ候補について `pi-mux: restore <id>: ` に続けてstderrへ出すエラーメッセージとする。`fail` は pi を起動する前に判定できる失敗だけとし、`start`・`keep` と判定した候補が本番の `restore` で起動や初期化に失敗した場合は、その候補は `restore` の失敗として報告され、復元記録に残る。

既定では[一覧系コマンドの出力形式](#一覧系コマンドの出力形式)の表を、`id`・`cwd`・`action`・`detail` の順で候補ごとに1行出力する。`id`・`cwd` は復元記録の値、`detail` は上表の値とする。

```text
id                                    cwd                           action  detail
1e6f08ef-c73b-44f3-9480-fd2e2b3ae723  /home/user/projects/dotfiles  keep    running
9b789e05-8514-4d6c-bdce-d3650496e7d5  /home/user/projects/dotfiles  remove  saved conversation not found
```

`--json` では `[{id,cwd,action,file?,reason?}]` の配列と末尾改行をstdoutへ出力する。

| 項目 | 値 |
| --- | --- |
| `id`・`cwd` | 復元記録の会話IDとcwd |
| `action` | `keep`・`start`・`remove`・`fail` のいずれか |
| `file` | `action` が `start` のときだけ含める。解決した保存ファイルの絶対パス |
| `reason` | `action` が `remove`・`fail` のときだけ含める。表の `detail` と同じ値 |

### reload

`reload [<session-id>]` は、専用tmux外の端末から実行し、専用serverを止めずに、稼働中のpiを同じ会話ID・cwdの新しいpiプロセスへ順次置き換える。pi・拡張・pi-mux・`pi.conf` の更新を、稼働中の会話と接続クライアントを壊さずに反映するための操作である。`<session-id>` には `open` と同じ形式の完全一致の会話IDを指定でき、指定時は対象をその会話のpiに絞り、他のpiは実行フェーズによらず変更しない。専用tmux内からの実行、引数の過剰・不正な形式は、置き換えや記録更新を行わずエラーにする。

稼働中のpiは「list」と同じ実体照合で特定する。一時再開中・空新規・非表示のwindowやpaneのpiも照合する。会話IDを指定しない場合の対象は、開始時の最初の照合で稼働中または起動途中と特定した会話IDに限る。

実行開始時に、専用serverへ現在のpi-muxの設定を再適用する。「専用tmux」の専用設定を `source-file` で読み込み直し、「snapshotと復元」のhook commandを現行のpi-muxで再設定する。serverの世代・稼働中のpi・復元記録の対象は変えない。

CLIは対象の状態を繰り返し確認し、置き換えの条件を満たすpiから1会話ずつ順次置き換える。実行フェーズは「state」と「list」に従って検証する。これとは別に、同じpiプロセスが初期化と初期入力の処理を完了したことを置き換え専用の通知で確認し、paneで置き換えの影響を受ける範囲を照合する。通常の起動通知や `waiting-user` だけでは、初期入力の完了を確認したことにならない。

| 対象の状態 | 挙動 |
| --- | --- |
| 初期化が完了し、未処理の初期入力がなく、実行フェーズの公開が有効な `waiting-user` | 置き換えの候補にする |
| `running`・`compacting`・`waiting-approval`、または実行フェーズが未公開・不正 | `waiting-user` になるまで待つ |
| 稼働piの `running` 通知が排他で遅延している | 遅延した通知が処理されるまで待つ |
| 起動途中、または置き換え専用の通知が初期入力の処理中を示す | 初期化と初期入力の処理が完了するまで待つ |
| 稼働中だが置き換え専用の通知が未対応・欠落・不正 | 置き換えず、理由を報告して対象から外す |
| 同じ会話IDの稼働実体が複数、または同じ会話IDでcwdの矛盾がある | 置き換えず、理由を報告して対象から外す |
| paneの置き換えで Pi の子孫以外のプロセスやpaneを巻き込む、または対象のpiとその子孫だけを置き換えられることを確認できない | 置き換えず、理由を報告して対象から外す |
| 確認済みの対象が、稼働中・起動途中のいずれとしても確認できなくなった | 置き換えず、理由を報告して対象から外す |

待機中はpiの処理・状態通知・他のCLI操作を継続できる。待機時間だけを理由に置き換えへ切り替えない。置き換えの直前に対象の実行フェーズを再確認し、有効な `waiting-user` を確認できない場合は待機へ戻る。[Windows での挙動差](#windows-での挙動差) を除き、この再確認に加え、`respawn-pane` の実行を、他のtmuxクライアントによるpane属性の書込みを挟まないtmuxのコマンド列の中で行い、そのコマンド列の中でも、対象の公開実行フェーズが `waiting-user` であることを公開値の形式一致で確認する。対象がなくなった時点で終了する。中断では、置き換え済みのpiを維持し、残りの対象は現状維持のまま終了する。それまでに出力された再読込済みの会話IDが進捗を示す。

1会話の置き換えは、既存の変更操作と同じ排他の中で次の順で行う。

1. 「snapshotと復元」に従い、現在の通常管理会話・保持中の復元候補・workspace登録を保存する。置き換える会話は、通常管理会話と同じ条件で復元候補に保存する。一時再開と未保存の空新規の復元範囲も同節に従う。
2. 保存完了を確認した後、新しいpiの起動トークンを発行し、呼び出し環境を準備する。新しいpiの呼び出し環境は現在の呼び出し元に揃え、過去の呼び出しにだけ存在した環境変数を持ち越さない。起動側へ渡す環境変数は、OS共通のJSON形式で所有者だけが読める一時ファイルに書く。
3. [reload の待機状態](#reload-の待機状態)に従って対象を `reloading` として記録し、対象paneのpiプロセスを同じpaneで新しいpiプロセスへ置き換える。起動側は渡された参照を使い、両OSで同じ読み取り処理により一時ファイルを一度だけ読み取って削除する。新しいpiは、同じ会話ID・cwd・tmux session・paneで入力待ちとして起動し、初期入力・LLM再送信・tool再実行・自動続行は行わない。一時再開中のpiは一時再開の状態を、空のwarm会話は `new` の再利用対象であることを維持する。sessionに接続中のtmuxクライアントは切断しない。piの子孫プロセスは、piの終了に伴って終了するものとして扱い、置き換えの確認はpiだけを対象とする。paneの起動記録を新しいプロセスで書き直す。置き換えから新しいpiのmetadata公開までは、対象paneのmetadataは未公開になる。
4. sessionが対象だけに属すると確認できた場合に限り、sessionの環境変数も更新する。それ以外ではsessionの環境変数を変えず、新しいpiにだけ更新後の環境を渡す。Windows 以外では、置き換えとsessionの環境変数の更新のコマンド列はtmuxのコマンド引数ではなく標準入力に与える。

新しいpiのmetadata公開は会話ごとに上記の排他の外で確認する。先に置き換えたpiが公開待ちでも、条件を満たす別の会話の置き換えに進む。各会話の成功は公開確認後に報告する。後続の対象確認や保存に失敗した場合も、専用serverが同一で公開確認を続けられる限り、開始した置き換えの結果を確認してから終了する。公開確認が終わるまでは、別の `reload` も同じ会話を置き換えない。`reload` の開始時に公開されていたpiが、その `reload` の開始後に別の pi に入れ替わっていた場合、その `reload` はその会話を置き換えず、置き換え済みとして `reloaded <会話ID>` を出力する。

置き換えでは「restart」と同じ競合防御を適用する。保存後の終了hookや遅延snapshotが保存した候補を上書きしない。置き換え・保存・待機中に専用serverの同一性が変わった場合は、別のserverを停止せずエラーにする。同時の `reload` は重ねて実行できる。`restart` と `reload` の保存・置き換えは同じ排他で直列化する。

| 状態・失敗 | 結果 |
| --- | --- |
| 専用serverが不在で、会話IDを指定していない | 既存の保存集合と登録を保持したまま、`restore` と同じ起動・復元を行う |
| 専用serverが不在で、会話IDを指定した | 専用serverを起動せず、復元せずにエラーにする |
| 指定した会話IDが稼働していない、または未知のID | 置き換えや記録更新を行わずエラーにする |
| 復元記録の読取・検証・保存、または対象確認に失敗 | 置き換えずエラーにする |
| 1会話の置き換えに失敗 | その会話のIDと理由を報告し、他の会話の待機と置き換えを継続する。復元候補と登録は保持し、次の `restore` で再試行できる |
| すべての対象の置き換えが完了した | 置き換えが完了した会話ごとに `reloaded <会話ID>` をstdoutへ1行出力し、終了コード0で終了する |
| 置き換えられなかった会話が残った | 理由をstderrへ表示して終了コード2で終了する |

Linux で Pi の子孫以外のプロセスが端末を共有していることを検出して置き換えを拒否した場合は、そのプロセスの PID、プロセス名、検出した条件を拒否理由に含める。条件は、Pi の子孫以外のプロセスが Pi と同じ OS セッションに属する、Pi の子孫以外のプロセスに pane の端末が制御端末である、Pi の子孫以外のプロセスが pane の端末を開いている、のいずれか。

Windows で Pi とは別の pane プロセスや検証済みの起動ラッパーに複数の直接の子がいるため置き換えを拒否した場合は、検出した親子関係と、観測した直接の子のうち Pi 自身を除いたプロセスの PID・名前を拒否理由に含める。名前は実行ファイル名だけを表示する。

プロセス名を取得できない場合も PID と条件を報告し、名前は不明と表示する。

置き換えた会話は復元記録の対象から外さず、保存済みの会話ファイルを維持する。待機条件を満たしたpiには実行中の処理がないため、`--force` や待機の省略は持たない。

#### reload の待機状態

現在の専用serverで実行中の `reload` は、対象会話ごとに次の状態を持つ。

| 状態 | 期間 |
| --- | --- |
| `waiting-reload` | 対象になってから、`reloading` として記録するまで |
| `reloading` | 復元記録の保存完了後、対象paneのプロセスを置き換える直前に待機レコードへ記録してから、`reload` が新しいpiのmetadata公開を確認するまで |

プロセスを置き換える前に、待機レコードにその会話が置き換え中であること、書いた `reload` を識別する情報、対象会話・session・paneを識別する情報、および直前に確認した対象paneの `cwd`・`temporary`・`file` を保存する。直前の再確認で置き換えず待機に戻る場合は `waiting-reload` に戻す。`list` は、書き手がいないレコードを無効として扱う。

対象会話の成功・失敗が確定したとき、または対象から外れたときに、その操作の状態を解除する。操作が中断・異常終了した場合や専用serverが置き換わった場合も、その操作の状態を解除する。複数の操作が重なった場合は、有効な状態が1件以上ある間だけ表示し、同じ会話の `reloading` を `waiting-reload` より優先する。

### stop

`stop [--force]` は専用server外から実行する。会話の停止手順に入る前に、スケジューラによる定期タスクの受付と新規起動を止め、スケジューラの終了または不在を確認する。専用serverが不在の場合も同じ確認を行う。会話の待機から終了確認までは、同じ引数の [`restart`](#restart) と同じ規則に従う。`--force` が省略するのは実行フェーズの待機だけで、会話の保存・停止対象の確認・世代保護・server群の停止は維持する。停止後は専用serverを起動せず、会話を復元せずに返る。

Windows では、現在の専用server世代で発行した起動記録と、監査したpaneに起動トークンまたはプロセスの同一性で結び付く起動記録を照合する。停止対象の特定に必要な照合、または照合対象の記録の起動結果を確定できなければ、専用serverを停止せずエラーにする。現世代に属さず、監査したどのpaneにも結び付かないと確認できた過去の記録は、停止判定に使わず、そのまま保持する。`--force` でも同じ規則に従う。

専用serverと配下のpiの停止を確認した後、piが使うmachine単位のserver群を止める。`~/.agents/cli/pi-servers`（Windows では `~/.agents/cli/pi-servers.exe`）へ `stop` を渡して起動し、止める対象と停止の手順は `pi-servers` の仕様に委ねる。`pi-servers` がなければ対象なしとして成功扱いにし、何も起動しない。専用serverが不在のときは `pi-servers` を起動しない。

`pi-servers` のstderrはそのまま利用者へ渡す。終了コードが0のときは成功とし、0以外（シグナル終了を含む）は失敗として、`pi-servers stop` が失敗した終了コードを理由にstderrへ1行出す。server群の停止に失敗したときは、専用serverを停止したまま会話を復元せず、理由をstderrへ表示して非0で終了する。

起動を完了していた会話は、停止後に保存会話が存在しないと確認できた場合に復元候補から除く。保存会話がある候補と、保存会話の有無を確認できない候補は保持する。workspace登録は保持する。

成功時の終了コードは0。専用server内からの実行、`--force` の重複、その他の引数、待機・保存・停止・終了確認の失敗は非0で、理由をstderrへ表示する。保存した会話は `restore` で復元できる。

### restart

`restart [--force]` は、専用tmux外の端末から実行し、専用serverと配下の全piを終了した後、保存会話を新しいpiプロセスで非接続復元する。専用tmux内からの実行、`--force` の重複、その他の引数は、停止や記録更新を行わずエラーにする。

通常の `restart` は、専用server配下の全piについて、現在の実行フェーズが `waiting-user` であることを確認してから停止へ進む。一時再開中・空新規・全windowのpiも待機判定に含める。判定には「state」の公開契約と「list」の実体照合・state検証を使う。初期依頼を伴う起動のpiは、`reload` の置き換え専用の通知と同じ契約で初期入力の処理完了を確認でき、公開実行フェーズが有効な `waiting-user` であれば、起動途中と見なさない。

| 現在の状態 | 通常の `restart` | `restart --force` |
| --- | --- | --- |
| `waiting-user` | 停止可能として扱う | 状態を待たず停止へ進む |
| `running`・`compacting`・`waiting-approval` | `waiting-user` になるまで待つ | 状態を待たず停止へ進む |
| 実行フェーズが未公開・不正・不一致、または管理piが起動途中 | 停止可能と見なさず、有効な `waiting-user` を確認できるまで待つ | 状態を待たず停止へ進む |
| 配下にpiがない | 状態を待たず停止へ進む | 状態を待たず停止へ進む |

待機中はpiの処理・状態通知・他のCLI操作を継続できる。待機時間だけを理由に強制停止へ切り替えない。`--force` がなければ、停止開始の直前に対象pi集合と各状態を再確認し、新しいpiや有効な `waiting-user` を確認できないpiがあれば待機へ戻る。`--force` を指定せず、[Windows での挙動差](#windows-での挙動差) に該当しない場合は、この再確認に加え、停止の実行を、他のtmuxクライアントによるpane属性の書込みを挟まないtmuxのコマンド列の中で行う。そのコマンド列の中でも、各paneの公開実行フェーズが `waiting-user` であることを公開値の形式一致で確認する。待機中の中断ではpiを停止しない。

待機中は、待機の原因となったpiとその状態を、stderrに次の形式で表示する。2行目以降には、待機の原因となったpiをその状態とともに1行に1つずつ置く。

```text
pi-mux: <操作>: waiting for waiting-user: <待機中の数>/<配下のpiの数> busy:
  <会話ID> (<状態>)
```

<操作>は `restart` または `stop` とし、会話IDを確認できないpiでは `<会話ID>` を `?` とする。<状態>は、次の表の上から順に最初に一致した行を適用する。

| 待機の原因 | <状態> |
| --- | --- |
| `@pi-mux-pending-restart-blocker` が公開されている | `blocked` |
| 管理piが起動途中 | `startup` |
| 公開された実行フェーズが `running`・`compacting`・`waiting-approval` のいずれか | その実行フェーズ |
| 実行フェーズが未公開・不正・不一致 | `unpublished` |

待機の開始時に表示する。以後、stderrが端末のときは表示内容が変わったときと5秒ごとに同じ表示を更新し、待機を停止へ進むことで終えるとき、または待機をエラーで終えるときに、その表示を改行で確定する。端末でないときは、表示内容が変わったときに同じ形式の表示を追記する。表示の更新には npm パッケージ `log-update` を使う。

待機条件が成立した場合、または `--force` を指定した場合は、次の順で処理する。

1. 「snapshotと復元」に従い、現在の通常管理会話・保持中の復元候補・workspace登録を保存する。一時再開と未保存の空新規の復元範囲も同節に従う。
2. 保存完了を確認してから、その専用serverと配下の全piを終了する。接続中のtmuxクライアントは切断される。他のtmux serverと専用tmux外のpiを保持する。
3. 旧serverの終了を確認した後、`stop` と同じ方法でmachine単位のserver群を `pi-servers stop` で止める。
4. 新世代の専用serverを起動し、保存集合を「snapshotと復元」の条件で復元する。同じID・cwdの保存会話を入力待ちに戻し、途中のLLM・tool処理は自動再開しない。

保存から復元までは、既存の変更操作と同じ排他で扱い、同時の `restart` も重ねて実行しない。全piの待機を待つ間は、その排他を占有し続けない。保存後の終了hookや旧世代の遅延snapshotが、再起動用に保存した候補を部分集合や空集合で上書きしない。待機・保存・停止中に専用serverの同一性が変わった場合は、別のserverを停止せずエラーにする。

| 状態・失敗 | 結果 |
| --- | --- |
| 専用serverが不在 | `pi-servers` を起動せず、既存の保存集合と登録を保持したまま、`restore` と同じ起動・復元を行う |
| 復元記録の読取・検証・保存、または停止前の対象確認に失敗 | serverとpiを停止せず、既存の保存完了済み記録を保持してエラーにする |
| 旧serverの停止・終了確認に失敗 | 新serverを起動せず、保存集合を保持してエラーにする |
| `pi-servers stop` に失敗 | 新serverの起動と復元を続ける。復元に失敗すれば `restore` と同じ2、復元が成功すれば停止失敗の理由をstderrへ表示して1で終了する |
| 新serverの起動・復元に失敗、または停止後に処理が中断 | 保存集合と登録を保持する。復元候補の保持・除外は「snapshotと復元」に従い、次の `restore` で再試行できる |

`--force` が省略するのは実行フェーズの待機だけとし、保存・対象確認・世代保護・server群の停止を維持する。終了前に保存されていない会話内容と実行中の処理は失われ得る。成功時は終了コード0、停止までの失敗と新serverの起動準備の失敗は1、復元候補または記録の復元失敗は `restore` と同じ2で終了し、失敗理由をstderrへ表示する。

## 読取系コマンドの応答時間

対象は、次の呼び出しとする。

- `pi-mux -h` と `pi-mux --help`
- `list`・`list --active`・`list --all`・`list --all --cwd <absolute-cwd>`（登録済みcwdと未登録cwdの両方）
- `list --displayed` と `list --displayed --client-pid <pid>`

`list` は表とJSONの両形式を対象とする。

応答時間は、コマンドの起動から結果の受信完了までの時間とする。保存会話1500件・登録workspace 3件・稼働pane 3枚の状態では、1回の呼び出しの応答時間は、次のとおりとする。

| 条件 | 応答時間 |
| --- | --- |
| キャッシュ全体の作成・再構築を伴う呼び出し | 200ms以内を求めない |
| それ以外の呼び出し（会話ファイル1件の追加・更新・削除の後を含む） | 200ms以内に返す |

通常負荷で連続20回の呼び出しがすべて200ms以内であることを合格基準とする。OSの停止や外部プロセスの無応答時の絶対時間は保証しない。

## 会話IDの固定

専用tmux内の対話TUIでは、1つのpiプロセスが1つの会話IDを保持する。`/new`・`/resume`・`/fork`・`/clone`・`/import` など、会話IDを変更する操作は切替前に拒否し、理由を表示する。ショートカットと拡張APIからの同じ操作も拒否する。

会話IDを維持する `/tree`・`/compact`・`/reload` などは利用できる。pi本体のCLIによる会話選択・forkは pi標準の動作を維持する。専用tmux外のpiは、会話IDを変更する操作もpi標準の動作に従う。

## 専用tmux

Windows 以外の対象環境は、PATH上の pi と tmux 3.8である。Windows での前提は「Windows での挙動差」に示す。全pi実体を起動時から専用tmux内で実行する。接続クライアントの切断や起動元端末の終了後も、同じpi実体と進行中の処理が存続する。

| 項目 | 振る舞い |
| --- | --- |
| 管理先 | 環境変数 `PI_TMUX_SOCKET` に絶対パスがあればそれを専用socketとして使う。なければ POSIX では `${XDG_RUNTIME_DIR:-/run/user/<uid>}/pi-tmux/server.sock` を、Windows では `~/.local/state/pi-tmux/server.sock` を使う。`PI_TMUX_SOCKET` が設定されていて絶対パスでない場合はエラーにする。管理ディレクトリは専用socketの親ディレクトリとし、所有者専用とする。Windows では `-S` のパスをサーバー識別に使い、socketファイルは作成・検査しない。呼出元は pi-mux が pi へ渡す `PI_TMUX_SOCKET` の値をそのまま使い、自分で指定する場合は `<ディレクトリ>/pi-tmux/server.sock` の形で `<ディレクトリ>` を所有者専用にする。`reload` と初期依頼ファイルがこの形と配置を前提とし、管理先の解決では検証しない |
| 起動 | `new`・`open`・`restore` は専用serverがなければ起動して復元する |
| 存続 | クライアントや会話がなくなってもサーバーを存続させる |
| 設定 | 起動時に、POSIX の tmux には `~/.config/tmux/pi.conf`、Windows の psmux には `~/.config/psmux/pi.conf` を明示指定する。通常の mux 設定を読み込まず、他のサーバーへ作用しない |
| マウス | mouseを有効にする。rootテーブルの `C-MouseDrag1Pane` だけを解除し、Ctrl+左ドラッグによるfloating pane作成を無効にする。その他のマウス操作は維持する |
| status・prefix | `status off`・`prefix None` とし、status barを非表示、prefixキーを無効にする |
| タイトル | `set-titles on`・`set-titles-string "#{pane_title}"` とし、paneタイトルを接続先端末へ転送する |
| リンク | POSIX の専用tmux は、端末名 `xterm-256color` で接続する端末へ、`-T hyperlinks` の指定なしで OSC 8 のリンクを転送する |
| 修飾キー | `extended-keys on` とし、POSIX の tmux ではさらに `extended-keys-format csi-u` とする。`extended-keys-format` が未対応の場合は、その設定だけを飛ばす |
| Shift+Enter | rootテーブルの `S-Enter` を、paneへCSI-uシーケンス `ESC [ 13 ; 2 u`（hex: `1b 5b 31 33 3b 32 75`）を送るbindにする。`S-Enter` キー名または `send-keys -H` が未対応の場合は、そのbindだけを飛ばす |

上記の未対応による例外以外で設定の適用に失敗した場合は、起動準備のエラーとして扱う。

新しいpi実体は、現在の呼び出し環境とtmux・CLIが必要とする生成値で起動する。過去の呼び出しにだけ存在した環境変数を持ち越さない。同時起動でも環境を混線させず、既に稼働しているpi実体の環境は変更しない。

pi-mux は、`new`・`open`・`restore`・`reload`・`restart`・チケットディスパッチの内部起動で起動するすべてのpi pane と、dispatcher用セッション、snapshotのhookに、解決済みの専用socketの絶対パスを `PI_TMUX_SOCKET` として渡す。`PI_TMUX_SOCKET` は親の呼び出し環境から子へ引き継ぐ値であり、過去の呼び出しの値の除去対象には含めない。`TICKET_TEST_TMUX_SOCKET` は dispatcher用セッションの環境へ渡すだけで、pi-mux 自身の管理先の解決には使わない。解決結果は `pi-mux inspect --paths` で確認できる。

## Windows での挙動差

Windows では、tmuxの代わりに PATH上の `tmux` コマンドとして psmux を用いる。この節に挙げる差異を除き、本書の各操作の振る舞いはプラットフォームで共通とする。

| 項目 | 振る舞い |
| --- | --- |
| shell実行 | tmux設定のhookとpaneコマンドなど、shell として解釈するコマンド文字列は Windows PowerShell の構文で実行する。pwsh または powershell が PATH上に必要である |
| マウス | psmux 専用設定で `mouse-selection off` とし、psmux 側のドラッグ選択ではなく pi のスクロールバーを操作できるようにする。専用設定を読むセッションの作成時に、初期ペインへ `@mouse-force on` を適用する。psmux がマウス登録を検出しなくても、そのペインへホイール入力を転送する |
| 修飾キー | psmux は `extended-keys` を未実装でも値として保持する。専用設定の `extended-keys on` に config警告 (`unknown option`) が出ても、終了コード0なら起動準備のエラーに含めない |
| IME | Windows で `pi-mux` が起動する pi プロセスにのみ `PI_HARDWARE_CURSOR=1` を渡し、IME が参照する端末カーソルを表示する |
| 排他 | 操作の排他に使う接続先を名前付きパイプに切り替える。排他の待機・競合時の扱いは共通とする |
| サーバーとpaneの同一性 | サーバーの識別は `#{pid}` のPIDとserver世代で、piの識別は起動トークンで行い、POSIXと同じ手順で通知元を検証する |
| メッセージ・閲覧通知 | 対象会話を所有する psmux プロセスに送信操作を送り、そのプロセスと pane の一致を条件に、書き込みと値の読み戻しを同じサーバー側のコマンド列で行う。消費の確認は書き込んだプロセスと pane を対象とする。閲覧通知が時間内に消費されない場合は、同じプロセスと pane の一致を確認できた場合に限り、option の削除を試みる。 |
| `reload`・通常の `restart` | psmux 3.4.0 では、1セッションに1 pane・1 pi が対応する構成で置き換え・復元を行う。pi-mux 経由の起動・停止・置き換えを同じ排他で扱い、専用管理先と対象を照合して操作の直前に有効な `waiting-user` を再確認する。確認と操作は不可分ではないため、同じ pi の実行フェーズがその間に変わる競合を許容する。psmux の直接操作による同時の分割、pi 起動、同じ pane でのプロセス置き換えは、この排他と競合防御の対象外とする。 |
| 起動中piの特定 | 起動中の管理piを `/proc` の環境変数とcwdで照会しない。paneの `@pi-mux-launch` の会話ID・PID・トークンの形式の一致だけで特定する |
| `list --active --json` の置き換え対象 | 置き換え中に起動記録が一時的にない間も、対象session・paneを照合した待機レコードで会話を特定し、掲載を続ける |
| クライアント特定 | `--client-pid` は、接続中の `psmux` クライアント自身の PID、またはそのクライアントを直接起動した稼働中の `pi-mux` の PID と照合する。親 PID が再利用されている場合は一致とみなさない。一致候補の件数は `switch`・`list --displayed` の規定に従う。親子関係を照合できず別の一致を排除できない場合は、確認済みの一致が1件でもエラーにする |
| 実行ファイル | npm でグローバルにインストールした `@earendil-works/pi-coding-agent` の CLI を `node.exe` で直接実行する。パッケージは npm のグローバルインストール先から解決する。`pi` コマンドの有無は問わない。`pi-mux.exe` は Windows 上で `bun build --compile` して用意し、クロスコンパイルは行わない |
| 作業ディレクトリ | pi は対象の作業ディレクトリで起動する。対象が UNC パス（WSL の共有パスを含む）の場合、pi の作業ディレクトリも UNC パスとする。対象ディレクトリで起動できない場合はエラーにする |

### pi 実行先のキャッシュ

Windows で pi の実行先を初めて解決するときは、`npm root --global` の結果からエントリーポイントを検証し、確認済みの解決結果を利用者専用のキャッシュに保存する。npm の既定の `%APPDATA%\npm`、またはローカル絶対パスの `npm_config_prefix` を使い、追加設定がレジストリやその認証の指定だけの場合は、Node・npm・prefix と検証済みの実行先が変わっていなければ、別の呼び出しでも npm を起動せずキャッシュを再利用する。再利用する場合も、エントリーポイントとその実体がともに pi パッケージの境界内にあり、実体パスが保存された結果と一致することを確認する。キャッシュの内容だけを根拠に起動先を選ばない。

キャッシュがない、読めない、または破損している場合や、現在の npm 環境の同一性と実行先の有効性を確認できない場合は、起動前に `npm root --global` で解決し直す。キャッシュの保存に失敗しても、現在の問い合わせで検証できた実行先を使う。pi を起動した後は、pi の一般エラーを理由に解決や起動をやり直さない。

### 管理先と起動権

Windows での `inspect`、保存ファイル指定の再開、チケットディスパッチ用の内部起動は、psmux のレジストリ領域と専用 socket の組を一つの管理先とする。psmux がセッションごとに作るプロセスの PID は、管理先の世代とは別に扱う。`PI_CODING_AGENT_DIR` が異なる呼び出しでも、同じ管理先の操作は同じ排他と起動権に従う。

`inspect` と監査付きの起動は、初期復元済みの管理先が稼働中の場合だけ行う。起動権を使う側でも、実体を開始する直前に同じ世代が引き続き稼働中であることを照合する。管理先が消失または世代交代したら、未使用の起動権では実体を開始しない。残存記録や、その起動権を使うために新設された psmux プロセスだけでは、管理先の稼働を確認したことにならない。

| 条件 | 結果 |
| --- | --- |
| 稼働・起動・復元中の対象がないことを確定した | 同じ会話IDまたは同じチケットに一度だけ使える起動権を発行する。起動側は pi を開始する直前に、起動権が現世代で有効なことを確認する |
| `open`・`new`・復元・`reload`・`restart` と対象が競合する | 同じ起動権の規則で排他し、同じ対象を二重起動しない。通常の再開が既存の実体を再利用できる場合は既存規則に従う |
| psmux の照会が不完全、または起動結果が未確定 | 不在・起動成功を返さない。起動元が終了した後も、発行済みの起動権で実体が開始し得る間は再発行しない |
| 元の起動権が使われず失効した、またはその権利で開始した実体の終了が確認できた | 以後の起動判定に進める。不明な結果を経過時間だけで不在と扱わない |

この排他は pi-mux または対応する dispatcher を経由した操作に適用する。管理先の既存セッションは監査対象に含め、状態を確定できなければ起動しない。専用管理先の外や、pi-mux を通さず並行して起動する操作には排他は及ばない。

## エラー

引数の不足・過剰、未知の操作、依存コマンドの欠落、保存会話の解決失敗、専用先の準備・pi起動・接続の失敗では、理由をstderrへ表示して非0で終了する。成功した接続後の終了はtmux標準の動作に従う。`restore` は全候補の処理を完了すると0、候補または記録の復元に失敗すると2で終了する。起動準備自体の失敗は1で終了する。`restore --dry-run` は一覧を出力すると0で終了する。復元記録の読取・検証に失敗した、または専用tmuxの管理会話を参照できない場合は、一覧を出力せず理由をstderrへ表示して非0で終了する。
