# Tools — 仕様書

pi の標準7ツールを登録する Tools拡張の振る舞いを定める。読者はツールの利用者と保守担当である。本書は `read` の画像・テキスト返却、7ツールの実行を担う worker、外部コマンド実行の境界を定める。認可と隔離実行は [Guardrails 仕様](../guardrails/SPEC.md) に従う。

この仕様書は、ツール結果・エラー・worker の入出力など観測可能な振る舞いを確定し、実現方法は実装に委ねる。実現方法まで固定するのは、「画像の読み取り」の WASMagic による判定、「テキストread」の pi 公開 `stripFrontmatter` の利用、「実行境界」と「worker」の executor descriptor による entrypoint の受け渡し・`run-tools.ts --worker` 内での `read.ts` と pi 標準定義への振り分け・依存の向き、「ツール登録」の標準tool factory からの定義の取り込み、「Windows ネイティブのシェル」の Git Bash 本体の直接起動と解決結果の worker 内再利用、「BashのRTK書換え」の書換えCLI の呼び出し方、「拡張からの外部コマンド実行」の `ctx.executeTool` と Git Bash 経由の実行経路である。

## 画像の読み取り

Windows、Linux、macOS の `read` は WASMagic でファイルの内容を調べる。Bash と `file` は使わない。画像判定は Guardrails が許可した読み取り処理の中で行う。Linux では判定も fs worker の sandbox 内で実行する。

MIME タイプが `image/*` であれば画像として扱う。ただし `image/svg+xml` はテキストとして扱う。MIME タイプが不明な場合のみ、拡張子 `.png`、`.jpg`、`.jpeg`、`.webp`、`.gif`、`.bmp`、`.tiff`、`.tif` で画像と判定する。

画像ファイルは、`offset` / `limit` を適用せず、元のバイト列と MIME タイプをツール結果の画像ブロックとして返す。モデルへの送信時に画像をどう扱うかは pi 本体に従う。

## テキストread

`read` は、正規化して cwd 基準で解決した指定パスから、次のテキストファイルを全文読みの対象とする。対象ファイルへの symlink を読んだ場合も、リンク先ではなく指定パスで判定する。

- ファイル名が正確に `SKILL.md` のファイル。
- `SKILL.md` が通常ファイルとして確認できるディレクトリの直下にある `references/` 配下のファイル。サブディレクトリも含む。この `SKILL.md` が symlink の場合はリンク先で通常ファイルかを判定する。

| テキストファイル | `stripFrontmatter` | 結果 |
| --- | --- | --- |
| 全文読みの対象 | 省略または `false` | `offset` / `limit` と 2000行・50 KiB の打ち切りを適用せず、UTF-8 の原文を返す。空ファイル・CRLF・末尾改行の有無もそのまま返す。 |
| 全文読みの対象 | `true` | `offset` / `limit` と 2000行・50 KiB の打ち切りを適用せず、UTF-8 で読んだテキストへ `@earendil-works/pi-coding-agent` の `stripFrontmatter` を適用して返す（BOM 除去・改行の LF 正規化を行い、先頭に YAML frontmatter がある場合は除去して本文の前後空白を除く。同関数が送出する不正な YAML frontmatter 等のエラーはそのまま失敗とする）。 |
| その他のファイル | 指定の有無を問わず | `stripFrontmatter` を無視し、標準 `read` の `offset` / `limit` と打ち切りを適用する。 |

全文読みの対象の成功結果はテキストブロック1件だけを持ち、その本文に通知を加えない。`structuredContent` も同じ文字列とし、追加メタデータを返さない。アクセス制御・sandbox・キャンセルは通常の読取と同じである。codemode のスクリプトによる加工と最終出力の制限は codemode の動作に従う。

## 実行境界

Tools は全ツールで、Tools の worker（下記「worker」）の entrypoint を Guardrails の内部 executor descriptor で渡す。モデルのツール引数から executor・entrypoint を採用しない。

認可・sandbox・キャンセルは [Guardrails 仕様](../guardrails/SPEC.md) に従う。画像判定はテキスト処理より先に行う。`references/` の兄弟にある `SKILL.md` は認可後に確認する。全文読みの対象でないテキストは標準 `read` で処理する。worker が失敗した場合は、別の実行経路で読み直さない。

## worker

Tools の worker は `run-tools.ts` の `--worker` モードで、[Guardrails 仕様](../guardrails/SPEC.md) §7 の常駐プロトコルを話す。要求の `tool` ごとの振り分け先は、`read` が Tools の read 処理（`read.ts`）、その他が pi 標準tool definition である。

worker は `bun` で起動されるため Bun 固有の API を使える。拡張プロセスで動く `extension.ts` と、Guardrails と共有するプロトコルの型（Guardrails の `config.ts`）は [.pi/README](../../../../README) の拡張ランタイムの規則に従う。依存の向きは Tools から Guardrails の一方向である。

`run-tools.ts` と `read.ts` は拡張の entry ではない。Tools の entry `extension.ts` は `pi-extensions/index.ts` が読み込み、pi の拡張 discovery は `extensions/*/index.ts` までで、これらのファイルは拡張として読み込まれない。

## ツール登録

モデルに送る pi 標準の `codemode` の説明文には、次の利用指針を日本語で追記する。結果を加工せずツールを1回呼ぶだけで足りる場合、そのツールを直接呼び出せるなら直接使う。条件に合う行・件数・最大値や最小値だけが必要なら、スクリプト内で選択・集計して結果だけを返す。形式確認には見出しを使い、中間の行一覧は出力しない。pi がその時点のツール構成から生成した説明文と、それ以外の宣言は維持する。

追記先はツール宣言の説明文だけである。pi がツール構成から生成する `codemode` のシステムプロンプトセクションには追記しない。

Tools は pi の標準tool factory からツール定義（schema・説明文）を取り込み、既存ツールの execute を差し替える。`read` のパラメータ schema には任意の真偽値 `stripFrontmatter`（既定 `false`）を追加する。`read` の説明文と `stripFrontmatter` のパラメータ説明には、日本語で、スキル利用で `SKILL.md` を読むときに指定する旨（`name` と `description` は一覧に提示済み）と、編集や調査で原文が必要なときは指定しない旨を含め、パラメータ説明には `SKILL.md` とスキルの `references/` 配下（全文読みの対象）にのみ適用される旨も併記する。取り込んだ説明文にはサンドボックスの挙動ガイドを追記する: `read` には画像ファイルを画像ブロックとして返す旨を、`bash` には書き込み失敗（read-only file system）時、対象の最終アクションが `ask` または未設定の場合だけ `ask_permission` で許可要求できること、明示 `deny` と credentials は要求不可であること、承認により Guardrails の共通書込許可が更新され、その許可を利用するすべてのツールに適用されることを、理由必須ゲート（`ask_with_reason`）で差し戻されたときは元のコマンドと理由で `ask_permission` に要求することを追記する。`write` / `edit` には、最終アクションが `ask` または未設定のパスは許可確認の対象になり、承認により Guardrails の共通書込許可が選択したスコープに対してセッション内で有効になること、明示 `deny` と credentials は許可ダイアログを出さず拒否すること（承認スコープ内でも拒否は維持する。[Guardrails仕様](../guardrails/SPEC.md) のbind契約に従う）を追記する。

[warm会話](../../../../../.local/cli.exact/pi-mux/SPEC.md#new) の新しい pi プロセスが対話 TUI を起動するときは、初回入力を待たずに Guardrails の準備を始め、その完了を待たずに入力欄を表示し、キー入力を反映する。`pi-mux new` での作成と、空の warm会話を維持する `pi-mux reload` でのプロセス置き換えが該当する。それ以外の対話 TUI の初回起動では、入力欄を表示してから Guardrails の準備を始め、準備中に入力した文字は準備の結果が確定する前に入力欄へ反映する。

通常メッセージをモデルに送る前に、有効な拡張世代の Guardrails の成功または失敗を確定する。準備に成功した場合は、最初の送信から `ask_permission` の権限案内を含める。SDK で Tools を使うホストは `bindExtensions()` で拡張セッションを開始する。再読み込みで拡張の開始イベントが発火しない SDK では、再読み込み直後にツールを直接使う場合、先に `bindExtensions()` を呼ぶ。

`read` / `write` / `edit` / `grep` / `find` / `ls` / `bash` は、Guardrails 公開APIへ実行を依頼する。通常の SDK 経路の引数検証・tool hooks・実行イベント・履歴は SDK のまま維持する。

Guardrails の保護対象ツール（上記の置き換え対象と `ask_permission`）は、Guardrails の準備に成功した場合に限り実行できる。SDK から直接呼び出す場合も同じ。準備の結果が未確定の間は、呼び出しを待機させず拒否する。準備が失敗した場合は原因を通知し、保護対象ツールの呼び出しを同じ初期化エラーで拒否する。準備中・失敗時とも標準ツールにフォールバックしない。

### Windows ネイティブのシェル

Windows ネイティブでは、Pi の `powershell` をモデルと他のツールから利用できない状態にする。Windows 本体の PowerShell は変更しない。

登録 `bash` のシェル選択は Pi SDK の標準動作に従う。Windows では Git Bash が優先され、見つからない場合は SDK が `PATH` 上の Bash を選ぶことがある。選択結果が Git Bash の launcher (`<インストール先>\bin\bash.exe`) で、同じインストール先に本体 (`usr\bin\bash.exe`) があるときは、本体を直接起動する。本体には launcher が設定する環境を補う。`MSYSTEM` は未設定のときだけ設定する。`HOME` がない場合は、`HOMEDRIVE` と `HOMEPATH` の両方が示す既存パスを使い、それがなければ `USERPROFILE` を使う。`PATH` には、選択した Git アーキテクチャの `bin`、Git の `usr\bin`、Windows 絶対パスとして解決できる場合の `HOME\bin` の順に追加し、既存の `PATH` より前に置く。これにより Git と POSIX ツールが既存の `PATH` より先に解決される。それ以外の補完する環境変数の値は実装に委ねる。本体がないときは launcher のまま起動する。worker は解決したシェルと補う環境を、セッションの worker プロセス内で使い回し、要求ごとの環境変数に合成する。

`bash` から `powershell.exe` や `pwsh.exe` を呼ぶ場合も、外側の呼び出しを `guardrails.yaml` の `commands` に従って判定する。承認の選択肢と有効期間は他のコマンドと同じとする。PowerShell に渡す本文は Bash のコマンドルールでは個別に判定しない。

## BashのRTK書換え

登録 `bash` は `tool_call` の後、認可・実行の前にRTKによるコマンド書換えを試みる。他の拡張の `tool_call` handler は書換え前のコマンドを見る。起動時のRTK実行・version確認・警告は行わない。

| 条件・書換え結果 | 本処理へ渡すコマンド |
| --- | --- |
| 空入力、NUL を含む入力、`rtk ` 始まり、`RTK_DISABLED=1`、中断済み | 元のコマンド |
| 終了コード `0` または `3`、非空の標準出力 | 標準出力の前後空白を除いたコマンド |
| CLI 不在、起動失敗、`0`・`3` 以外の終了コード、signal 終了、2秒の実行timeout、標準出力が上限を超えた、空出力 | 元のコマンド |

書換えCLIは、固定の実行ファイル `rtk`（Windows は `rtk.exe`）と固定のサブコマンド `rewrite` を、元コマンド全体を単一の引数としてシェルなしで直接起動する。Linux では `rtk`、Windows では `rtk.exe` を名前で起動し、OS の実行ファイル検索に任せる。Windows ではプロセスの作業ディレクトリにある `rtk.exe` が PATH 内の実行ファイルより優先される場合がある。登録Bashは経由せず、書換えに sandbox やコマンド承認は適用しない。標準出力の上限の値は実装に委ねる。標準エラーは書換え結果に含めない。実行ファイルが不在 (`ENOENT`) のときは警告を出さず、PATH が同じ間は後続の呼び出しで起動を試みない。呼び出し元の中断信号を引き継ぐ。timeout・出力上限超過・中断のいずれでも書換えプロセスの停止を試み、その結果を採用しない。停止後にプロセス終了通知を受け取れない場合も、有限時間で元のコマンドに戻る。本処理には元または書換え後のコマンドを渡し、どちらも通常のGuardrails認可・実行を通す。

## 拡張からの外部コマンド実行

実行経路は、コマンドを選ぶ主体と入力の用途で決まる。

| 入力元・用途 | 実行経路 |
| --- | --- |
| AIが呼ぶツールの外部CLI・コマンド | 実行時contextの `ctx.executeTool("bash", params, { signal })` で、その時点の登録Bashを呼ぶ |
| 登録 `bash` のRTK書換え (「BashのRTK書換え」) | 固定の実行ファイル `rtk` とサブコマンド `rewrite` をシェルなしで直接起動する |
| 拡張が決めた固定の補助処理 | SDKの `pi.exec` など通常のプロセス起動を使う |
| ユーザーが明示的に実行した閲覧コマンドによるエディタ起動 | ユーザー設定のエディタを通常のプロセスとして起動する |

固定補助処理では、実行ファイルと操作を信頼済みコードで決める。AIや外部データ由来の値は検証した引数・payloadとして扱い、任意のコマンド本文として実行しない。backgroundで動くことや、contextに `executeTool` がないことだけでは固定補助処理に分類しない。

### 登録Bashの呼び出しと結果

通常のコマンド実行は呼び出し元から直接 `ctx.executeTool` に依頼する。引数検証・tool hooks・実行イベント・nested call記録・確認UIはSDKに従い、認可・sandboxは [Guardrails仕様](../guardrails/SPEC.md) に従う。入口不在・context失効・拒否・失敗時は呼び出しを失敗として扱い、直接processや標準Bashの再生成へ切り替えない。

SDK応答の外側 `isError` と、元の `result` にある `content`・内側 `isError`・`details`・`structuredContent` を保持する。tool failureを単なるError文字列へ落とさず、呼び出し元の失敗判定・details・診断へ元情報を渡す。SDKがthrowした例外とsignalの中断理由も保持する。

呼び出し元のsignalを登録Bashへ渡す。開始前の中断では起動せず、開始した呼び出しの終端を待つ。timeoutは秒単位で指定値を維持し、省略時は追加しない。

### CLIの引数と結果回収

CLIのliteral引数変換と結果回収に必要な内部処理は共用できる。その処理自身も同じ実行時contextの `ctx.executeTool("bash", ...)` を使う。

Windows の共通 CLI 経路は、登録 `bash` が Git Bash を選ぶ環境を前提とする。実行ファイル・各引数・cwdのNULは起動前に拒否する。それぞれをshell用にquoteし、各引数をそのままCLIへ渡す。cwdを指定した場合は、空白や日本語を含むパスでもそのディレクトリで実行する。CLIの実行は1要求につき最大1回とする。stdout・stderr・終了コードを分離し、UTF-8 の両streamを空白・改行も含めてそのまま回収する。末尾改行の除去・JSON解釈・表示切詰めは利用者側の契約に従う。

Bashの `structuredContent` にある `output`・`truncated`・`exit_code` を検証し、出力フレームから両streamと0〜255の整数終了コードを検証・復元する。CLIの非0終了も分離した終了コードとして返す。Bashの外側・内側 `isError`、非0のBash終了コード、フレームや符号化の不正は回収失敗とし、不完全な出力を成功として返さない。

Bashが出力を切り詰めた場合は、元の `full_output_path` から全量を回収する。回収先はNULを含まない絶対パスとして検証し、各取得結果の非切詰めとbyte数を確認する。Windows ではドライブ文字付きパスと UNC パスを扱う。回収にも同じcontext・signal・timeoutを使い、CLI自体を再実行しない。回収不能・不完全なら失敗とする。中断後の後続Bash呼び出しは開始しない。

CLI完了時は分離した `stdout`・`stderr`・`code` と最初のBash応答を保持する。回収失敗・中断でも、受領したBash応答と外側 `isError` を保持する。回収中の失敗では失敗した呼び出しの応答を、応答がなければ最初の応答を診断に使う。応答未受領なら元の例外・中断理由を伝える。

### 通常プロセスの終了

固定補助処理とユーザー明示操作は、登録Bashの認可状態やToolsの初期化・停止に依存せず起動する。引数の扱い、timeout・signal・終了待機・cleanupは各機能の契約に従う。起動不能、非0終了、中断、出力切詰めを成功とせず、それぞれの機能へ結果を渡す。子プロセスの終端と、ブラウザなど子孫のcleanup完了は区別する。
