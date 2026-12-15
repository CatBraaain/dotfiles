# browse CLI spec

コマンド `browse` の仕様。サブコマンド `search` / `fetch` / `server` / `display` を持ち、人間とコーディングエージェントが、Web検索と URLフェッチと camoufox server の管理をコマンドラインから実行するための CLI。`~/.agents/cli/browse` は、apply が owner実行権を付与する実行ファイルである。

usage:

```
usage: browse search "<query>" [--lang <code>] [--json]
       browse fetch <url> [--json]
       browse login twitter
       browse server start
       browse server stop
       browse server restart
       browse display show
       browse display hide
```

## 前提と依存

- SERP解析は openserp（既定 `http://127.0.0.1:7000`）に依存し、ブラウザ描画は camoufox（既定 `ws://127.0.0.1:9378/camoufox`）に依存する
- YouTube のメタデータ・字幕取得は yt-dlp に依存する。PATH上の yt-dlp を使い、無いときは `uvx yt-dlp@latest` で実行する。uv も無いときは YouTube backend が失敗し、後続の backend へ進む
- Twitter のタイムライン・検索・リプライ取得は同梱の Pythonスクリプト `scripts/twikit_client.py`（twiforkパッケージ）に依存し、`uv run --no-project` で起動する。cookie は `<XDG_CACHE_HOME または ~/.cache>/pi/web-search/twitter-cookies.json` に保存する
- GitHub API は `GITHUB_TOKEN` または `GH_TOKEN` 環境変数があれば認証付きで呼ぶ。discussions の GraphQL は token が必須で、無いときは GitHub backend が失敗する
- `OPENSERP_BASE_URL` / `CAMOUFOX_BASE_URL` 環境変数で接続先を変更できる
- openserp の `/ready` が起動前の確認で成功した場合は、そのサーバーを使う。それ以外は `openserp serve -a <host> -p <port> --quiet --log_level error`（`<host>`・`<port>` は `OPENSERP_BASE_URL` の authority）をバックグラウンド起動し、250ms間隔で `/ready` を確認する。serve の stderr は破棄する。
- `/ready` が15秒の期限までに成功しなければ、起動時のエラーや子プロセスの異常終了を観測した場合はその原因（エラー内容、終了コード、またはシグナル）を表示する。それ以外は応答待ちタイムアウトとして報告する。
- camoufox server は `browse` 自身の内部サーバーモード（`browse __server <ポート番号>`。usage には出ない）として起動し、`browse server stop` / `browse server restart` かプロセスの kill まで動き続ける。server が未接続のときは `browse server start` をバックグラウンド起動し、websocket接続（1接続1秒上限）で healthy を判定し、250ms間隔で再プローブして15秒で断念する
- camoufox server と `browse server start` のログは `<XDG_CACHE_HOME または ~/.cache>/pi/web-search/` 配下の `camoufox-server.log` へ、Xvfb と x11vnc の出力は同じディレクトリの `xvfb.log`・`x11vnc.log` へ追記する
- camoufox server は起動引数に待受ポート番号を持つ。`CAMOUFOX_BASE_URL` のポートを使い、省略時は `ws:` が80、`wss:` が443とする。ポート0は拒否する。PID ファイルの読み書きは行わない。新規起動の判定・停止・再起動・自動復旧では、同じ OS 上で同じユーザー・同じ実行ファイル・同じポート番号のローカルサーバーを探す。ホストやパスが異なっても、同じポート番号で複数台を管理することはできない。Windows は PowerShell のプロセス情報、Linux は `pgrep` と `/proc` を使う
- camoufox ブラウザは、`camoufox@0.5.9` が pairing した build `158.0.1-beta.41`（以下 paired build）を使う。CLI の version と paired build は `browse` が定数として持つ。paired build がインストール先に無いとき、`browse server start` は PATH 上の `bunx`（Windows は `bunx.exe`）で外部コマンド `bunx camoufox@0.5.9 fetch official/158.0.1-beta.41` を実行してから起動する。`bunx` が PATH に無ければ fetch せずエラーにする。`browse __server` は download せず、paired build が無ければ理由をサーバーログに出して異常終了する。配置先と実行ファイルの特定規則は「camoufox server のモード」で定める
- pi 起動時の priming（pi-servers が `browse server start` を detached で起動する）が初回の browser download を担う。初回は `bunx` が npm registry から `camoufox@0.5.9` を取得し、次に browser（約 1.3GB・数分）を download するため、npm registry への access も要る。進捗は `camoufox-server.log` へ追記される。download 中に `search` / `fetch` が server を要求したときは、server 起動待ちの 15 秒を過ぎて失敗する
- `search` と `fetch` が Camoufox で描画するときは、Playwright CLI の動作に上書きがなく、PATH 上の Playwright CLI と同じインストール先から `playwright-core` の接続 API を読み込める場合は、その JS API で稼働中のサーバーに直接接続する。試行ごとに新しいブラウザコンテキストを使い、cookie とページ状態を分離する。試行の成否にかかわらず、そのコンテキストを解放して接続を閉じる。接続の終了ではサーバーを停止しない。
- サーバーの機能ヘルスチェックと、Windows 以外で行う `login twitter` は、Camoufox を firefox の remote endpoint に指定した `playwright-cli` を使う。描画でも、環境変数やユーザー全体の設定で Playwright CLI の動作を上書きする場合、作業ディレクトリに `.playwright/cli.config.json` がある場合、または `playwright-core` の接続 API を利用できない場合は、同じ経路を使う。ユーザー全体または環境変数の出力先設定だけでは Playwright CLI の動作を上書きしたとはみなさない。Windows では PATH 上の `playwright-cli.cmd` に対応する `@playwright/cli` を Node.js で直接起動し、それ以外では PATH 上の `playwright-cli` を起動する。
- Camoufox を使う描画の前に、対話用 Playwright CLI の接続先を `<XDG_CACHE_HOME または ~/.cache>/pi/web-search/playwright-cli.config.json` に書き出す。
- playwright-cli を使う描画と機能ヘルスチェックは、検索が `web-search-<n>`、フェッチが `web-fetch-<n>`、機能ヘルスチェックが `web-health-<n>`（`<n>` は renderスロット番号。Linux 以外、または `~/.agents/cli/with-lock` が無い環境ではプロセスの PID）をセッションキーに使い、各実行の冒頭と終了時に対象セッションを閉じる。
- server の機能ヘルスチェックは、websocket接続と、ローカルHTTP（127.0.0.1）へのページopen の完了で判定する。ページopen がタイムアウトまでに完了しなければ応答不能とする（websocket応答だけでは、ページopen は成功するが HTTPナビゲーションが一切完了しないbrowser のハングを検知できない）
- Linux の renderスロットと restartロックの排他は `~/.agents/cli/with-lock` に依存する。ロックは保持プロセスが終了した時点で OS が解放し、ファイルは作らない
- camoufox を使う `search` と `fetch` は、renderスロットセマフォ（既定4スロット）で並列実行する。スロットは `~/.agents/cli/with-lock` に依存し、Linux 以外、または `~/.agents/cli/with-lock` が無い環境では待ち合わせずに実行する。Linux 以外では server の停止・再起動・自動復旧でもロックを取得しない。スロットの獲得は、コマンド自身を内部サブコマンド `__locked`（usage には出ない）付きで空いているスロットの `~/.agents/cli/with-lock` の下へ再実行することで行う。4スロットすべてが埋まっていれば待つ。待機中と獲得の直後には restartロックの保持を探知し、server停止・再起動が進行していれば、まだrender を開始していない分はその完了まで待機し、完了後にスロットを取り直す。`__locked` が直接渡された実行はスロットを取得せずにコマンド本体を実行する。この再入は、スロット保持中の search / fetch が detached で server起動を依頼するときにも使う
- `browse server stop` と `browse server restart` は Linux で `~/.agents/cli/with-lock` があるとき、restartロックと 4つすべての renderスロットを `~/.agents/cli/with-lock` で獲得してから実行する。実行中の render は完了まで、新規の render は停止・再起動操作の完了まで待つ
- Linux で `~/.agents/cli/with-lock` があるとき、render復旧に伴うserver再起動は restartロックで仲裁する。restartロックを獲得した側は、自分の renderスロット以外を獲得してから再起動する（自身のスロットは呼び出し元が保持中のため、4スロットすべてが再起動中に排除される）。獲得できなかった側は再起動を申請せず、server の healthy を 15秒まで待つ
- server が起動してから 30秒以内の render復旧による再起動申請は、再起動せずserver の healthy を 15秒まで待つ。起動時刻は OS が報告するプロセスの開始時刻とする。対象がいない、または時刻を取得できない場合はクールダウンを適用しない
- Reddit / StackOverflow / YouTube / Twitter / Hacker News / Wikipedia / arXiv の専用経路と `server start` は renderスロットを取得しない。

## 共通の振る舞い

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| `--json` がある | 成功時 | 単一の JSON を stdout へ出力する（jq でパース可能） |
| `--json` がない | 成功時 | markdown を stdout へ出力する |
| すべての backend が失敗した | 実行 | `All <operation> backends failed: <backend>: <error>; ...`（`<operation>` は `web search` または `web fetch`）を 1行stderr へ出力し、終了コード1 で終わる |
| render が abortされる | 実行 | ローカルHTTP へのページopen を含む機能ヘルスチェックを行い、応答不能ならserverを自動再起動して同じbackendを再試行する。自動復旧後も全backendが失敗した場合は、`All ... failed` 行の次行へ `Hint: ...` 形式で、失敗が過渡的な可能性を示した再試行と、手動再起動 `~/.agents/cli/browse server restart` を案内する |
| challenge / captcha を検出した | 実行 | 同一backend を1回だけ新しいsessionで再試行し、それでも失敗したら次のbackendへ進む |
| Camoufoxのrenderがabort・timeout・切断した | 実行 | serverの機能ヘルスチェックを行う。応答不能ならserverを再起動してから新しいsessionで同じbackendを再試行する。再起動の仲裁は「前提と依存」の排他規則に従う。1コマンド全体のserver復旧再試行は1回までとし、失敗後は次のbackendへ進む |
| 直接接続による描画で対象 URL が `file:`、またはページが JavaScript ダイアログを開く | 実行 | 描画失敗とし、DOM を返さない |
| 引数が `--help` だけ | 実行 | 冒頭の usage を stdout へ出力し、stderr には出力せず、終了コード0 で終わる |
| 上記のヘルプ指定以外で、引数がないか、未知のサブコマンドを渡した | 実行 | usage を stderr へ出力し、終了コード1 で終わる |
| 未知のフラグを渡した | 実行 | 対象サブコマンドの usage行を stderr へ出力し、終了コード1 で終わる |
| 必須引数が不足している（位置引数0個） | 実行 | 対象サブコマンドの usage行を stderr へ出力し、終了コード1 で終わる |
| 位置引数が 2つ以上ある | 実行 | 対象サブコマンドの usage行を stderr へ出力し、終了コード1 で終わる |
| 値を要求するフラグが引数の末尾にあり、値を取れない | 実行 | 対象サブコマンドの usage行を stderr へ出力し、終了コード1 で終わる |
| 値を要求するフラグの直後の引数 | 扱い | `--` 始まりかどうかを検査せず、そのまま値として使う |
| 単一ダッシュで始まる引数（`-` を含む） | 扱い | フラグではなく位置引数として扱う |
| `server` の action がない・未知の action を渡した・余分な引数を渡した | 実行 | `browse server` の usage を stderr へ出力し、終了コード1 で終わる |
| `display` の action がない・未知の action を渡した・余分な引数を渡した | 実行 | `browse display` の usage を stderr へ出力し、終了コード1 で終わる |

| 対象 | タイムアウト |
| --- | --- |
| server起動待ち・セッションclose・restartロック競合時の再起動完了待ち | 15秒 |
| server起動からの render復旧再起動の申請抑制期間 | 30秒 |
| server 群の各対象の最初の終了要求後の待機（`browse server stop` / `browse server restart`） | 10秒 |
| ページopen・ナビゲーション・DOM取得 | 30秒 |
| 直接接続による描画で、ナビゲーションが `DOMContentLoaded` に到達した後 | `load` を最大5秒待ち、完了または待ち時間の満了後に challenge 検出待ちへ進む。描画全体の上限の内側で待つ |
| Linux で `~/.agents/cli/with-lock` を使っており、render中に他の実行の server再起動が始まったとき | 実行中の render は再起動を待たず実行を継続する（再起動側が renderスロットの解放を待つため、実行中render が再起動の完了を待つ循環待ちは起きない） |
| openserpパース・trafilatura変換・Reddit の各要求・StackOverflow の各要求・GitHub API の各要求・Hacker News / Wikipedia / arXiv / RSS / fxtwitter の各要求・google の `/goto` の link の解決の各要求 | 15秒 |
| yt-dlp によるYouTubeメタデータ・字幕の取得 | 60秒 |
| `twikit_client.py` の実行（login・ツイート・タイムライン・検索） | 120秒 |
| challenge検出待ち | networkidle待ち5秒・上限5秒（250ms間隔で DOMポーリング） |
| server機能ヘルスチェック | ローカルHTTP へのページopen・close を含めて5秒 |
| 再試行 | 1コマンドあたりserver復旧を伴う再試行は1回。challengeの再試行はbackendごとに1回 |

challenge / captcha の検出は、Cloudflare系シグナルと Google固定ページ（CAPTCHA/sorry、JSリトライのみの soft block）の構造シグナルで行い、ロケール依存の文言は使わない。

## fallback / retry の流れ

Camoufox の render failure には自動復旧を適用する。Reddit / StackOverflow の専用経路には適用しない。challenge / captcha の再試行は共通の振る舞い表に従う。

| 経路 | 取得方法 | render failure時の扱い |
| --- | --- | --- |
| `search` | Google → DuckDuckGo → Bing | 同じengine の再試行後、次の engine へ進む |
| `fetch` の Reddit | 専用経路（RSS → embed → oEmbed） | Camoufox を使わない |
| `fetch` の StackOverflow | 専用経路（StackExchange API → 質問フィード） | Camoufox を使わない |
| `fetch` の Camoufox 経路 | Camoufox → trafilatura | 次の図に従う |

### Camoufox render failure

```mermaid
flowchart TD
  Render["Camoufox render"] --> Result{"結果"}
  Result -- "成功" --> Output["出力"]
  Result -- "abort / timeout / 切断" --> Health["server の機能を確認"]
  Health -- "応答可能" --> Retry["新しい session で同じ backend を再試行"]
  Health -- "応答不能" --> Restart["server を再起動"]
  Restart -- "成功" --> Retry
  Restart -- "失敗" --> Failure["search: 次の engine / fetch: 失敗"]
  Retry --> RetryResult{"再試行の結果"}
  RetryResult -- "成功" --> Output
  RetryResult -- "失敗" --> Failure
```

server の復旧を伴う再試行は1コマンド全体で1回までとする。詳細な timeout、stderr、JSON出力は各コマンドの表に従う。

## server 群

pi が使う server は machine 単位で動き、`browse server start` / `stop` / `restart` が次の4つを起動・停止する。各 server の稼働判定・起動・停止の方法はこの表で定め、subcommand の条件と終了コードは後続の節に従う。camoufox server と openserp を priming 対象と呼ぶ。

| server | 稼働判定 | 起動 | 停止 |
| --- | --- | --- | --- |
| camoufox server | WebSocket 接続が成功する | priming 対象。`browse server start` が paired build の browser を確認し（無ければ `bunx camoufox@0.5.9 fetch official/158.0.1-beta.41` で導入）、`browse __server <ポート番号>` を detached で起動する | 待受ポートで特定したプロセスと同一であることを確認して SIGTERM → 10秒待つ → SIGKILL → 2秒待つ |
| openserp | `GET /ready` が 2xx | priming 対象。「前提と依存」の openserp 起動規則に従い detached で起動する。`openserp` が PATH に無ければ起動を省略して成功とする | 待受ポートの listener プロセスを特定し（Linux は `/proc`、Windows は PowerShell）、同一であることを確認して SIGTERM → 10秒待つ → SIGKILL → 2秒待つ（Windows は camoufox server と同じ終了要求の手法）。対象がいなければ何もしない。`openserp` が PATH に無ければ対象から外す |
| `Xvfb :99` | ディスプレイの socket（`/tmp/.X11-unix/X99`。ファイルシステムsocket または Linux abstract socket）がある | priming 対象外。headed の camoufox server が依存として起動する | comm が `Xvfb` で引数に `:99` を含むプロセスを特定して SIGTERM → 10秒待つ → SIGKILL → 2秒待つ。Linux のみ。Windows では対象から外す |
| x11vnc | localhost:5900 への TCP 接続と `/proc/<pid>/comm` | priming 対象外。`browse display show` / `browse login twitter` が起動する | PID を特定して SIGTERM → 10秒待つ → SIGKILL → 2秒待つ。Linux のみ。Windows では対象から外す |

## `browse server start`

priming 対象（camoufox server と openserp）の起動を保証する冪等なサブコマンド。camoufox server を先に、次に openserp を準備する。CLI内部（search / fetch の server確保）と共通startup script の priming の両方が、このサブコマンドを detached に起動する。paired build の fetch は server 起動待ちの 15 秒の外で行う。

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| camoufox server が起動済み（websocket接続が成功する） | 実行 | 何もせず openserp の準備へ進む |
| 設定先が応答せず、Linux・Windows で同じポートに対応するローカルサーバーが1件見つかった | 実行 | 追加起動せず、設定先への WebSocket 接続が成功するまで待つ |
| 設定先が応答せず、起動対象がいない | 実行 | [ブラウザの特定規則](#ブラウザの特定規則)に従って paired build を確認し、無ければ導入する。準備完了後に内部サーバーモードをバックグラウンド起動し、WebSocket 接続が成功するまで250ms間隔で待つ |
| 別の `browse` が browser を導入中で、`with-lock` を使う | lock の待機 | 実行ファイルが見えても、lock が解放されるまで最大15秒待つ。取得できなければ別の `browse` が fetch 中であることを stderr に出力し、終了コード1 で終わる |
| paired build が無く、browser の配置先が空でなくて `.0.5_FLAG` が無い | fetch | `camoufox fetch` が配置先を初期化してから導入する。中断された fetch の残骸もこの初期化で削除される |
| paired build が無いときに、PATH 上に `bunx` が無い、fetch が 0 以外で終了する、または fetch の後も browser が無い | 実行 | 理由を stderr へ出力し、終了コード1 で終わる（openserp は準備しない） |
| camoufox server の待ちが 15秒に達した（待ちは browser の導入後に始まる） | 実行 | エラー1行を stderr へ出力し、終了コード1 で終わる（openserp は準備しない） |
| 起動に失敗したserver がポートを占有している | 実行 | 2番目以降の server はポート衝突で終了する（先の server が serve を続けるため無害） |
| `openserp` が PATH に無い | 実行 | openserp を起動せず、終了コード0 で終わる |
| `openserp` が PATH にあり、`/ready` が 2xx を返す | 実行 | 何も起動せず、終了コード0 で終わる |
| `openserp` が PATH にあり、`/ready` が 15秒の期限までに成功しない | 実行 | エラー1行を stderr へ出力し、終了コード1 で終わる |

## `browse server stop`

[server 群](#server-群)の4つすべてを、依存の逆順（x11vnc → camoufox server → `Xvfb :99` → openserp）で停止する。各対象は稼働していなければ何もしない。停止の全体を「前提と依存」の排他規則で restartロックと renderスロット4つを獲得してから行う。後続の起動は [`browse server start`](#browse-server-start) に従う。

| 条件・状態 | 結果 |
| --- | --- |
| 全対象の停止に成功した、または停止対象がいない | 起動し直さず、終了コード0 で終わる |
| 1つの対象の停止に失敗した（候補が複数ある、探索に失敗した、対象の終了を確認できないなど） | 残りの対象も停止してから、失敗した対象と理由をまとめたエラー1行を stderr へ出力し、終了コード1 で終わる |
| プロセス探索に対応していない環境で実行した | 対応していない対象の分を失敗として扱い、同じ形式のエラー1行を stderr へ出力し、終了コード1 で終わる |

## `browse server restart`

hangしたserver の復旧用に、[`browse server stop`](#browse-server-stop) と同じ方法で [server 群](#server-群)を停止して起動し直す。

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| 停止に成功した、または停止対象なし | 起動 | [`browse server start`](#browse-server-start) と同じ起動を行う |
| 停止に失敗した | エラー | 起動せず、`browse server stop` と同じエラー1行を stderr に出力して終了コード1で終わる |

## `browse login twitter`

共有camoufoxブラウザで X (Twitter) に人間がログインし、後続の Twitter取得用に cookie を保存するサブコマンド。X がパスワードログインflow を廃止したため、CLI は認証情報を受け取らず人間のブラウザ操作に頼る。利用には Xアカウントが必要で、スクレイピングはアカウント凍結リスクを伴うため捨てアカウントの使用を推奨する。Windows は未対応の案内を stderr に1行出し、ブラウザ操作も cookie 保存も行わず終了コード0 で終わる。下表は Windows 以外に適用する。

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| 実行 | 準備 | Linux で `~/.agents/cli/with-lock` があるときは renderスロットを取得する。camoufox server を確保し、session `twitter-login` で `https://x.com/login` を開く。`display show` と同じ条件で画面を公開する。公開できなくてもログイン待ちへ進む |
| 準備後 | 待ち合わせ | 「ログイン待ち」である旨と `browse display show` の案内を stderr へ出力し、x.com / twitter.com の cookie に `auth_token` が現れるまで pollする。poll間隔5秒、上限10分 |
| `auth_token` を確認したら | 保存 | x.com / twitter.com の cookie を `twifork` の `load_cookies` が受け付ける `{name: value}` の flat JSON に変換し、`<XDG_CACHE_HOME または ~/.cache>/pi/web-search/twitter-cookies.json` に保存する |
| 保存成功 | 終了 | `Logged in. Cookies saved to <path>` を1行stdout へ出力し、終了コード0 で終わる |
| 上限の 10分を過ぎた | 実行 | エラー1行を stderr へ出力し、終了コード1 で終わる |
| 実行の冒頭と終了 | 実行 | `twitter-login` session を閉じる（cookie / ページ状態の持ち越し防止。冒頭の閉鎖失敗は無視） |

## `browse display show` / `browse display hide`

Xvfb `:99` 上の headed browser を VNC で人間へ引き継ぐための接続受付を切り替える。ブラウザ、ページ、cookie、playwright-cliセッションは再起動しない。headless browser そのものを headed に変更する操作ではない。Windows は未対応の案内を stderr に1行出し、VNC を操作せず終了コード0 で終わる。下表は Windows 以外に適用する。

x11vnc の待受先は localhost のポート5900 に限定し、起動時は接続を拒否する。x11vnc は `display show` や `login twitter` の終了後も稼働し、後続の `display show` / `display hide` で制御でき、[`browse server stop`](#browse-server-stop) / [`browse server restart`](#browse-server-restart) で停止する。

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| `:99` の x11vnc が稼働中で制御できる | `browse display show` | 既存の x11vnc で接続受付を開き、終了コード0 で終わる |
| Linux で引き継ぎ対象のローカル camoufox が headed で `Xvfb :99` を使っており、x11vnc は未起動 | `browse display show` | x11vnc をバックグラウンドで起動する。起動が完了してから接続受付を開き、終了コード0 で終わる |
| 既存・新規のどちらの x11vnc でも接続受付を開けない | `browse display show` | エラー1行を stderr へ出力し、終了コード1 で終わる |
| `:99` の x11vnc が稼働中で制御できる | `browse display hide` | 新しい接続を拒否し、接続中のクライアントを切断する。x11vnc は停止せず、終了コード0 で終わる |
| x11vnc が未起動か制御できない | `browse display hide` | x11vnc は起動しない。エラー1行を stderr へ出力し、終了コード1 で終わる |

## camoufox server のモード

内部サーバーモード（`browse __server`）の表示モード、補助プロセス、実行環境、終了時の振る舞い。依存パッケージ（`xvfb`・`x11vnc`）は dotfiles bootstrap が導入する。

表示モードは次の条件で決まる:

| 条件 | 表示モード |
| --- | --- |
| Windows で `CAMOUFOX_HEADLESS=0` | headless。headed は未対応である旨をサーバーログに出す |
| Windows で上記以外 | headless |
| Windows 以外で `CAMOUFOX_HEADLESS=1` | headless |
| Windows 以外で上記以外 | headed |

headless の server 起動時は Xvfb と x11vnc を起動せず、x11vnc の探索も行わない。headless と headed の両方で Firefox の content・GMP・RDD・socket process sandbox を有効に保つ。headed のとき、server は起動時に次のとおり補助プロセスを整える:

- ディスプレイの socket（`/tmp/.X11-unix/X99`。ファイルシステムsocket または Linux abstract socket）が存在しなければ `Xvfb :99` をバックグラウンドで起動し、socket が出現するのを待ってからブラウザを起動する。10秒以内に出現しなければ起動を断念し、server はエラーメッセージを出力して終了コード1 で終わる
- ブラウザは起動時に `DISPLAY=:99` と Wayland の無効化（`MOZ_ENABLE_WAYLAND=0`）を与えられ、ウィンドウは Xvfb の :99 へ出る。`WAYLAND_DISPLAY` がある環境（WSLg など）でも、実画面（Wayland・XWayland を含む）にはウィンドウを表示しない
- Linux では server 起動時に x11vnc の探索・起動を行わない。x11vnc の起動は[画面引き継ぎ](#browse-display-show--browse-display-hide)の条件に従う
- Linux 以外の headed server では、x11vnc が PATH にありポート5900 が空いていれば x11vnc をバックグラウンドで起動する。x11vnc が PATH に無ければ警告をログへ出して続行する

server の実行環境は環境変数で上書きできる:

| 変数 | 上書き対象 | 未指定時の解決 |
| --- | --- | --- |
| `CAMOUFOX_EXECUTABLE_PATH` | camoufoxブラウザの実行ファイル | [ブラウザの特定規則](#ブラウザの特定規則)で特定した paired build の実行ファイル |
| `CAMOUFOX_PLAYWRIGHT_CORE` | サーバーが使う `playwright-core`。接続クライアントとメジャー・マイナーバージョンを揃える | PATH 上の Playwright CLI と同じインストール先の `playwright-core` |

ローカル server は、Playwright で paired build の Camoufox ブラウザを起動する。ブラウザ指紋や WebGL の設定には、Camoufox と Playwright の既定値を使う。ブラウザ本体は `browse server start` が `bunx camoufox@0.5.9 fetch official/158.0.1-beta.41` で導入する。pi 本体や拡張のインストールは不要。

server は SIGINT / SIGTERM を受け取ったとき、browser server を closeし、終了コード0 で終わる。この終了は server 単体のもので、稼働中の Xvfb と x11vnc はこの時点で停止しない。Xvfb と x11vnc を含む停止は [`browse server stop`](#browse-server-stop) が行う。

### ブラウザの特定規則

`CAMOUFOX_EXECUTABLE_PATH` が指定されているときは、そのパスを実行ファイルとして使う。lock の取得、`bunx` の探索、fetch は行わない。未指定のときは、`browse` が定数として持つ paired build `158.0.1-beta.41`（`camoufox@0.5.9` が pairing した build）と次の配置先から、実行ファイルを特定する。

| 項目 | Linux | Windows |
| --- | --- | --- |
| browser の配置先 | `$XDG_CACHE_HOME`（未設定・空なら `~/.cache`）配下の `camoufox` | `%LOCALAPPDATA%\camoufox\camoufox\Cache` |
| 実行ファイル | 配置先の `browsers/official/158.0.1-beta.41-<sha8>/camoufox-bin` | 配置先の `browsers/official/158.0.1-beta.41-<sha8>/camoufox.exe` |

`<sha8>` が8桁の16進数で、実行ファイルがある配置だけを候補とする。候補が複数あるときは、実行ファイルを特定できないとしてエラーにする。

1. Linux で `with-lock` が使えるときは、実行ファイルの確認前に `camoufox-fetch:<配置先の実パス>` の lock を取る。配置先の最も近い既存の親ディレクトリの symlink を解決し、残りのパスを連結する。待機上限は [`browse server start`](#browse-server-start) の表に従う。Windows、または `with-lock` が無い環境では排他しない。
2. 実行ファイルがあれば fetch しない。無ければ fetch する。配置先が空でなく `.0.5_FLAG` が無い場合、`camoufox fetch` の仕様により配置先を初期化してから導入する。中断された fetch の残骸もこの初期化で削除される。
3. PATH 上の `bunx`（Windows は `bunx.exe`）を外部コマンドとして起動し、引数を `camoufox@0.5.9 fetch official/158.0.1-beta.41` とする。標準入出力は `browse server start` から継承する。終了コードが0なら実行ファイルを再確認する。終了コードが0以外、または完了後も実行ファイルが無い場合はエラーにする。
4. `with-lock` を使う場合は、実行ファイルの確認と必要な fetch・再確認が終わるまで lock を保持する。サーバーは準備処理が成功し、lock が解放されてから起動する。

## `browse search "<query>"`

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| 引数あり | 検索実行 | engine を google → duckduckgo → bing の順で試行し、最初に成功したengine の結果上位10件を出力する |
| google の結果の `url` が相対参照（ルート相対・パス相対・query・fragment・protocol-relative） | 検索結果を出力 | 検索ページの URL を基準に絶対URL へ補完する。例: `/goto?url=…` は `https://www.google.com/goto?url=…` |
| google の結果の `url` が `https://www.google.com/goto?…` | 検索結果を出力 | 出力順に 1件ずつ、検索ページを描画した browser context でリダイレクトを追わずに要求し、3xx の `Location` に `http:`・`https:` の URL があればその URL に置き換える。`Location` にその URL が無い、または要求が失敗したときは 6秒後に 1回だけ同じ link を再要求し、再失敗なら残りの `/goto` の link は要求しない。解決できなかった結果は出力から除く。残った結果が 0件ならその engine は空結果として扱う |
| 結果の `url` が絶対URL・空文字列・欠損、または engine が google以外 | 検索結果を出力 | URL の補完を行わず、前後の空白を除いたURL を出力する。空文字列・欠損の URL は出力を省略する |
| `--lang <code>` がある | 検索実行 | `<code>` を小文字へ正規化する。google は `hl` へ常に設定し、`gl` は対応表にあるlang のみ設定する。bing の `mkt`・duckduckgo の `kl` も対応表にあるlang のみ設定する。対応表にないlang では `gl`・`mkt`・`kl` を付与せず、google の `hl` のみ設定される |
| engine が空結果・captcha・challenge で失敗した | 検索実行 | 次の engine へ進む |
| OpenSERP の応答を JSON として読めない、`results` が配列でない、結果要素がオブジェクトでない、または結果フィールドの型が不正 | 検索実行 | その engine を失敗として次の engine へ進む |
| engine のrenderがabort・timeout・切断した | 検索実行 | 同一engineを新しいsessionで再試行する。server復旧再試行を既に消費している場合は再試行せず、次のengineへ進む |
| すべての engine が失敗した | 検索実行 | 共通の全backend失敗の振る舞いに従う |

markdown出力の構造: 1行目に `**Query:** "<query>" - **Engines:** <engine> - **Took:** <秒>s` を置き、続いて結果ごとに `### <番号>. <title>`、`**<display_url>** - <type>`、スニペット、`-> <url>` の順のブロックを置く。欠損フィールドの行は省略し、タイトル欠損は URL、それも無ければ `(no title)` とする。`type` 欠損の結果は `organic` と表示し、`display_url` 欠損の結果は `**<display_url>** - <type>` 行を出力しない。

OpenSERP の各結果フィールドは省略できる。フィールドが存在する場合、`rank` は数値、`title`・`url`・`display_url`・`type`・`snippet` は文字列とする。

`--json` のフィールド: `query`、`engine`、`tookMs`、`results`（各要素は上記の結果フィールド。欠損フィールドは省略し、markdown出力の `type` 既定値 `organic` は補わない）。

`**Took:** <秒>s`（小数第1位まで）と `tookMs`（ミリ秒）は、成功したbackend の最終試行1回の所要時間とする。google は `/goto` の link の解決と再要求までの待ちを含む。失敗した先行backend と同一backend への再試行に要した時間は含まない。

## `browse fetch <url>`

GitHub と RSS のバックエンドは render スロットを取得せず、元の CLI プロセスで実行する。直接取得では `with-lock` の起動（restart ロックの確認・待機を含む）も CLI の再実行も行わない。成功したらその結果を出力して終了する。失敗した場合は、[前提と依存](#前提と依存) の排他規則に従って Camoufox 経路へ進む。スロットの待機・獲得や描画の再試行で、直接取得は繰り返さない。

| 条件・状態 | 操作 | 結果 |
| --- | --- | --- |
| 引数が絶対URL でない | 実行 | エラー1行を stderr へ出力し、終了コード1 で終わる |
| Reddit投稿パーマリンク | フェッチ | RSS（コメント上限500）→ embed → oEmbed の順で取得し、投稿本文とコメントを markdown で出力する（camoufox を使わないためrenderスロットも取得しない） |
| StackOverflow質問パーマリンク | フェッチ | StackExchange API（投票順・1ページ100件で最大500件・`backoff` 指定時は指定秒待機）→ 質問フィードの順で取得し、質問と回答を markdown で出力する（camoufox を使わないためrenderスロットも取得しない） |
| YouTube動画URL（`youtube.com/watch`・`youtu.be/<id>`・`/shorts/<id>`） | フェッチ | yt-dlp でメタデータと字幕URL（手動字幕を優先し自動字幕にフォールバック。ja → en の順で利用可能なもの）を取得し、字幕VTT を plain text化してdescription とともに markdown で出力する（camoufox を使わないためrenderスロットも取得しない） |
| ツイートURL（`x.com/<user>/status/<id>` と twitter.com同等形） | フェッチ | fxtwitter API（`api.fxtwitter.com/status/<id>`、ログイン不要）で本文・統計・メディア・引用ツイートを markdown で出力する。失敗したらtwikit backend（cookie があればリプライも含む）を試す（renderスロットを取得しない） |
| ツイートURL で fxtwitter が失敗し cookie がある | フェッチ | twikit backend が `scripts/twikit_client.py tweet <id>` を実行し、本文とリプライを markdown で出力する |
| Twitterユーザーページ（`x.com/<user>`）・検索URL（`x.com/search?q=<query>`） | フェッチ | twikit backend が `scripts/twikit_client.py user` / `search` を実行し、ツイート一覧を markdown で出力する。cookie が無いときはエラーになり後続backend へ進む |
| GitHubリポジトリ（`<owner>/<repo>`） | フェッチ | GitHub API でメタデータと README（base64デコード）を markdown で出力する |
| GitHub issues / pull request URL | フェッチ | GitHub API で本文（issue comments、PR は review comments も含む）を markdown で出力する |
| GitHub discussions URL | フェッチ | `GITHUB_TOKEN` / `GH_TOKEN` があれば GraphQL で本文とコメントを markdown で出力する。token が無いときは GitHub backend が失敗する |
| 上記以外の GitHub URL（コード・リリース等） | フェッチ | その他の URL と同じ経路を使う |
| Hacker NewsアイテムURL | フェッチ | Algolia API（`hn.algolia.com/api/v1/items/<id>`）でタイトル・ポイント・コメントツリーを markdown で出力する（camoufox を使わないためrenderスロットも取得しない） |
| Wikipedia記事URL（`<lang>.wikipedia.org/wiki/<title>`） | フェッチ | MediaWiki action API で plain text の本文を markdown で出力する（camoufox を使わないためrenderスロットも取得しない） |
| arXiv abs URL（`arxiv.org/abs/<id>`） | フェッチ | arXiv API でタイトル・著者・カテゴリ・abstract を markdown で出力する（camoufox を使わないためrenderスロットも取得しない） |
| その他の URL | フェッチ | RSS backend が直接取得し、RSS / Atom / RDF としてパースできれば記事情報を markdown で出力する。成立しなければ Camoufox 経路へ進む |
| Reddit / StackOverflow で全取得経路が失敗した | フェッチ | 共通の全backend失敗の振る舞いに従う。`<error>` は Reddit では `Unable to fetch Reddit post <postId> (RSS <status>)`（`<status>` は RSS要求の HTTP status番号。要求自体が失敗したときはそのエラー文言）、StackOverflow では `Unable to fetch StackOverflow question <questionId>` |

markdown出力の構造（Reddit）: `# <title>`、`- Author:`、`- Permalink:`、`- Updated:`（feed の更新日時を取得できたときのみ出力）、`- Comments:`（常に出力。feed を取得できたときは `<n> fetched` または `<n> fetched / <m> displayed`、取得できなかったときは `unavailable`（embed から表示コメント数が取れるときは `unavailable (Reddit displays <m>)`））、`## Post`、`## Comments (<n> retrieved)`（feed を取得できたときのみ）、コメントは `### <番号>. <author>`。コメントのスコアと返信階層は RSS に無い旨の注記を入れる。

markdown出力の構造（StackOverflow）: `# <title>`、`- Author:` `- Permalink:`（API成功時は `- Score:` `- Answers: <n> retrieved / <total> total` `- Tags:`）、`## Question`、`## Answers (<n> retrieved)`、回答は `### <番号>. <author> (accepted, score <n>)`。フィードのみで取得したときは、score・accepted・投票順が取れない旨の注記を入れる。

markdown出力の構造（StackOverflow）: `# <title>`、`- Author:` `- Permalink:`（API成功時は `- Score:` `- Answers: <n> retrieved / <total> total` `- Tags:`）、`## Question`、`## Answers (<n> retrieved)`、回答は `### <番号>. <author> (accepted, score <n>)`。フィードのみで取得したときは、score・accepted・投票順が取れない旨の注記を入れる。

markdown出力の構造（YouTube）: `# <title>`、`- Channel:`、`- URL:`、`- Published:`（upload_date が取れたときのみ）、`- Duration:`、`- Views:`（取れたときのみ）、`## Description`、`## Transcript`（字幕がないときは `No subtitles available`）。

markdown出力の構造（ツイート）: `# <author name> (@<screen_name>)`、`- Posted:`（ISO 8601、取れたときのみ）、`- URL:`、`- Stats:`（likes・retweets・replies のうち取れたものを `, ` で連結）、`## Tweet`、メディアがあるときは本文の後に `- Media: <url>` を1行ずつ、投票があるときは `## Poll` に選択肢と票数、引用ツイートがあるときは `## Quoted tweet` に著者と本文。twikit backend のときは `## Replies (<n> retrieved)` と `### <番号>. <author> (@<screen_name>)` が続く。

markdown出力の構造（Twitterユーザーページ・検索）: `# <header>`（ユーザーは `<name> (@<screen_name>)`、検索は `Twitter search: <query>`）、`- URL:`、cookie から取得した情報があれば補足、`## Tweets (<n> retrieved)`、ツイートは `### <番号>. <author> (@<screen_name>)` と本文、メディアURL があるときは `- Media: <url>`。

markdown出力の構造（GitHubリポジトリ）: `# <owner>/<repo>`、`- Author:`（owner login）、`- URL:`、`- Description:`（あれば）、`- Stars: <n>`、`- Language:`（あれば）、`## README`（raw README。無いときは `No README found`）。

markdown出力の構造（GitHub issues / pull request）: `# <title>`、`- Author:`、`- URL:`、`- State:`（PR は `open` / `closed` / `merged`）、`- Labels:`（あれば）、`## Body`、`## Comments (<n> retrieved)`、コメントは `### <番号>. <author>`。コメントは issue comments が先で、PR はその後に review comments が続く。discussions は `## Body` と `## Comments (<n> retrieved)` の構造を共通にする。

markdown出力の構造（Hacker News）: `# <title>`、`- Author:`、`- URL:`（リンク投稿のみ）、`- Points: <n>`、`- Comments: <n>`、`## Comments (<n> retrieved)`、コメントは `### <番号>. <author>` と本文。返信は `> ` の前置で1段ごとにインデントする。

markdown出力の構造（Wikipedia）: `# <title>`、`- URL:`、`- Summary:`（最初の段落、extract が取れたときのみ）、`## Article`（plain text本文）。

markdown出力の構造（arXiv）: `# <title>`、`- Authors:`、`- URL:`、`- Published:`、`- Updated:`、`- Categories:`、`- Comments:`（あれば）、`## Abstract`。

markdown出力の構造（RSS）: `# <feed title>`、`- URL:`、`- Entries: <n> retrieved`、`## Entries (<n> retrieved)`、エントリは `### <番号>. <title>`、`- Author:`（あれば）、`- Published:`（あれば）、`- Link:`、本文（summary / content）。エントリは最大20件とする。

`--json` のフィールド: `url`（Reddit / StackOverflow / ツイート / GitHub issues・pull / Hacker News / Wikipedia / arXiv は permalink に正規化）、`backend`、`title`、`body`（markdown）、`tookMs`、`fallbacks`（先行試行が失敗したときだけ、`backend` と `error` の配列）。`title` は `body` の markdown見出しから抽出する: 最初の `# <text>` 見出し、なければ最初の `## <数字>. <text>` / `### <数字>. <text>` 見出しのテキスト（前後の空白を除去）を使い、該当する見出しが無ければ `title` を省略する。`fallbacks` は同一backend の再試行失敗と後続backend の失敗を試行順に含み、成功した最終試行は含めない。
