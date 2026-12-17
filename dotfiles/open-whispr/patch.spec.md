# open-whispr patch の仕様

`dotfiles/open-whispr/patch` は、公式配布版 OpenWhispr の `app.asar` に、音声認識へ送るプロンプトを宣言した文字列で置き換える追記を行う。利用者と、実装・保守・評価を行う開発者に向け、apply フックと手動 CLI の条件と外部から観測できる結果を一意に定め、パッチの性質・バックアップの置き場所・asar の整合性については実現方法も定める。それ以外の実現方法は実装に委ねる。要件は `patch.requirements.md` に従う。

## 構成

| ファイル | 役割 |
| --- | --- |
| `patch.apply.ts` | dotfiles の apply の後で実行されるフック。実行 OS にインストールされた OpenWhispr にパッチを当てる |
| `patch.build.ts` | build で `patch.apply.ts` を `patch.data.src/` のモジュールと結合し、1 ファイルのフックにする |
| `patch.data.src/` | 本体 (`patch.ts`・`hook.ts`・`mock-stt.ts`)、宣言 (`stt-prompt.ts`)、手動 CLI (`main.ts`)、テスト。名前に `.data.` を含むため dotfiles の適用対象外である |
| `patch.spec.md`・`patch.requirements.md` | この文書と要件。`dotfiles/remap.data.md` の `*.spec.md`・`*.requirements.md` の規則で適用対象外である |

## 用語

- オーディオチャンク : `app.asar` 内の `src/dist/assets/*.js` のうち、音声認識を扱うクラス (コンストラクタの先頭が `this.mediaRecorder = null`) が定義されている 1 ファイル
- 辞書チャンク : `app.asar` 内の `src/dist/assets/*.js` のうち、直接 HTTP バッチ認識で multipart の `keywords[]` 用に先頭 900 語を取り出す関数が定義されている 1 ファイル
- プロンプト : `stt-prompt.ts` の `STT_PROMPT` の値。前後の空白を除いたものを使う
- オリジナル : パッチ適用前の `app.asar`
- バックアップ識別子 : オリジナル全体の SHA-256 の先頭 12 桁 (16 進)。適用済みの判定と、オリジナルの復元の検証に使う
- プロンプト識別子 : プロンプトの SHA-256 の先頭 8 桁 (16 進)

## 対象

| 実行 OS | OpenWhispr の `app.asar` |
| --- | --- |
| Linux | `<データディレクトリ>/openwhispr/app/resources/app.asar` |
| Windows | `%LOCALAPPDATA%\Programs\OpenWhispr\resources\app.asar` |

Linux のデータディレクトリは、絶対パスの `XDG_DATA_HOME` があればその値、なければ `~/.local/share` である。設定フックも同じ `openwhispr/app` を参照する。Linux の既定先では、インストーラーが記録した release tag と通常ファイルの `app.asar` を確認してから読み込む。アプリディレクトリ・`resources`・`app.asar` がシンボリックリンクなら処理しない。システムに残っている `.deb` 版は既定の対象にしない。

apply フックは実行 OS の OpenWhispr だけを対象にする。手動 CLI は `--asar <path>` で対象を変えられる。WSL から Windows 版へ当てるときは、`--asar /mnt/c/Users/USERNAME/AppData/Local/Programs/OpenWhispr/resources/app.asar` を指定する。

## パッチの内容

パッチはオーディオチャンクと辞書チャンクの末尾に、それぞれ追記する。既存のバイトは変えない。どちらの追記も `/* ow-local-patch v1 <バックアップ識別子> <プロンプト識別子> */` のマーカーで始まる。

| チャンク | 追記する内容 |
| --- | --- |
| オーディオチャンク | 音声認識クラスのプロトタイプの `getWhisperPrompt` メソッドを、プロンプトを返す関数に差し替える代入文。プロンプトが空文字のときは `null` を返す |
| 辞書チャンク | `keywords[]` 用の語列表を返す関数を、空配列を返す関数に差し替える代入文 |

| 対象 | パッチ後 |
| --- | --- |
| 直接 HTTP バッチ音声認識の `prompt` | 上流が `prompt` を付ける経路では宣言したプロンプトだけを送る。空文字のときは送らない。個人辞書の語やスニペットのトリガー、中国語の簡体字・繁体字指定を自動で付け足さない |
| 直接 HTTP バッチ音声認識の `keywords[]` | 送らない |
| ローカル Whisper の初回認識 | 宣言したプロンプトを使う |
| スニペット置換・クリーンアップモデル | 従来どおり |
| 辞書の登録内容・自動登録・一覧 | 従来どおり |

OpenRouter 宛てや `orukeet-v0.1.0` など、従来から `prompt` を付けない経路には付けない。プロキシ経由でも置換したプロンプトを使う経路はあるが、Gemini や Deepgram realtime などが別のフィールドで送る辞書ヒントは止めない。

前後の空白を除いたプロンプトが 890 UTF-16 コード単位を超えるとき、パッチは当てない。

追記の対象となるチャンクは、それぞれちょうど 1 ファイルでなければならない。そうでないビルドでは、パッチは何も書き換えずに失敗する。

パッチ適用後の `app.asar` は、次を満たす。

- オリジナルの各エントリのうち 2 チャンク以外の内容は、オリジナルと同一である
- 2 チャンクの内容は、オリジナルの内容に追記分を続けたものである
- ヘッダーに記録された各エントリのサイズ・位置が実際の配置と一致し、ハッシュが実際の内容と一致する。2 チャンクのハッシュはブロック単位も記録し直す。他のエントリは、データとハッシュ記録の両方がある場合に、ファイル全体のハッシュを検証する

## 復元

マーカーのあるチャンクについて、マーカーの直前までをオリジナルの内容とし、ヘッダーを組み直して `app.asar` を復元する。復元した `app.asar` 全体の SHA-256 の先頭 12 桁が、マーカーのバックアップ識別子と一致しなければ失敗する。マーカーが 1 チャンクにしかないとき、2 チャンクのマーカーが一致しないときも失敗する。

## apply フック

dotfiles の apply の後で、`patch.apply.ts` が実行 OS の OpenWhispr に対して次のいずれかの状態で終わる。

| 状態 | 条件 | 結果 |
| --- | --- | --- |
| `applied` | 未適用、またはプロンプト識別子が宣言と違う適用済みで、追記の対象が 1 ファイルずつ見つかり、反映に成功する | 適用済みなら一度復元してから、パッチ済み `app.asar` を生成して検証し、オリジナルをバックアップ先へ保存し、対象へ反映する |
| `unchanged` | マーカーのプロンプト識別子が宣言と一致する | 何も変えない |
| `prepared` | パッチ済み `app.asar` の生成と検証は成功したが、対象への反映に失敗した | 対象の `app.asar` は反映前の内容のまま。バックアップとパッチ済み `app.asar` はバックアップ先に残す |
| `skipped` | 対象の `app.asar` が存在しない (OpenWhispr が未インストール) | 何もしない |
| `error` | `app.asar` の読み込みに失敗する (存在しない場合を除く)、Linux の既定先がインストーラーの管理対象でない、マーカーが 1 チャンクだけにある、マーカーが一致しない、追記の対象が見つからないか複数ある、プロンプトが 890 UTF-16 コード単位を超える、復元の検証に失敗する、対象チャンクの記録されたハッシュが内容と違う、パッチ済み `app.asar` が検証に失敗する、バックアップ先の作成または保存に失敗する | 対象の `app.asar` は変更しない。バックアップ先の作成や保存の途中で失敗したときは、作成済みのディレクトリやファイルが残ることがある |

dotfiles の apply では `unchanged` の対象を出力しない。その他の対象と、`patch.apply.ts` を単独で実行したときの全対象について、`status=<状態> code=<OK|APPLY_FAILED> target=<linux|win32> detail=<説明>` を 1 行ずつ出力する。`detail` に改行を含むときは `; ` に置き換える。出力先は `applied` と `unchanged` が stdout、`prepared`・`skipped`・`error` が stderr である。`error` の `code` は `APPLY_FAILED`、それ以外は `OK` である。`error` が 1 件以上あれば終了コード 5、なければ 0 で終わる。Linux と Windows 以外では `status=error code=INVALID_INPUT` を出して終了コード 2 で終わる。

`prepared` の `detail` には、反映に失敗した理由と、失敗時の案内を含める。Windows では OpenWhispr を終了して再試行するよう案内する。Linux ではユーザーが `resources` ディレクトリに書き込めることを確認して再試行するよう案内する。

## 手動 CLI

`bun run dotfiles/open-whispr/patch.data.src/main.ts <status|apply|revert> [--asar <path>]`
`bun run dotfiles/open-whispr/patch.data.src/main.ts mock [--port <n>]`

`--asar` は `status`・`apply`・`revert` が、`--port` は `mock` が使う。コマンドなし・未知のコマンド・値のない `--asar`/`--port` は、使用方法を標準エラー出力へ出して終了コード 1 で終わる。1〜65535 外の `--port` は `invalid --port: <値>` を出して 1 で終わる。失敗のメッセージは `open-whispr patch: ` を先頭に標準エラー出力へ出す。成功時は 0 で終わる。

### status

`app.asar` を読み、次を標準出力へ出して 0 で終わる。ファイルは変えない。マーカーが 2 チャンクで一致しないときは失敗 (1) する。

| 行 | 内容 |
| --- | --- |
| `asar:` | 対象のパス |
| `version:` | `app.asar` 内 `package.json` の `version`。読み取れないか、有効なバージョン表記でなければ `unknown` |
| `patch:` | 下表の状態のいずれか |
| `multipart prompt:` | 現在の宣言を multipart の形式 (改行を CRLF に統一) にしたときのプロンプト識別子。宣言が空なら `none` |
| `backup:` | バックアップの `app.asar` のパス。なければ `none` |
| `integrity:` | データとハッシュ記録の両方がある各エントリのファイル全体の SHA-256 が記録と一致すれば `ok`。一致しないエントリがあれば `<件数> file(s) mismatch` |

| `patch:` の状態 | 意味 |
| --- | --- |
| `applied (prompt <プロンプト識別子>)` | マーカーがあり、プロンプト識別子が宣言と一致する |
| `outdated (asar has prompt <識別子>, declared <識別子>)` | マーカーがあるが、プロンプト識別子が宣言と違う |
| `partially patched (<オーディオチャンク>, <辞書チャンク>)` | マーカーが 1 チャンクだけにある |
| `not applied (anchors found in <オーディオチャンク> and <辞書チャンク>)` | マーカーがなく、追記の対象が見つかる |
| `not applicable (patch anchors not found)` | マーカーがなく、追記の対象が見つからない (このビルドには適用できない) |

### apply

apply フックの対象 1 件と同じ処理を行う。`applied` と `unchanged` は結果を stdout に出して 0、`prepared` は案内を stderr に出して 0、`error` はメッセージを stderr に出して 1 で終わる。

### revert

| 状態 | 終了 | 結果 |
| --- | --- | --- |
| マーカーが 2 チャンクにあり、復元の検証に成功する | 0 | 復元した `app.asar` をバックアップ先の `app.asar.restored` に置き、対象へ反映 (反映の方法は `apply` と同じ) し、`restored <対象> (original <バックアップ識別子>)` を出す |
| マーカーがない、または 1 チャンクだけにある | 1 | `not patched` のメッセージ |
| 復元の検証に失敗する | 1 | その旨のメッセージ |

### mock

OpenWhispr から音声を外部へ送らずにパッチの効き目を見るための、ローカルの音声認識モックを起動する。`127.0.0.1` の `--port` (既定 8787) で待ち受け、`mock STT server listening on http://127.0.0.1:<ポート>` を出す。中断するまで動く。

HTTP リクエストごとに、標準出力へ 1 行の JSON `{"method": <メソッド>, "url": <パス>, "contentType": <Content-Type>, "fields": [<フィールド名>...], "promptHash": <識別子>}` を出力する。`fields` は Content-Type が `multipart/` のときだけ解析し、multipart の各 part の名前を並び順に並べ、ファイルの part は `<名前> (file: <ファイル名>)` と書く。boundary は引用符付きにも対応する。multipart でなければ `fields` は空配列である。Content-Type がなければ `contentType` は `null` である。`promptHash` は、テキストの `prompt` が 1 つだけあるとき、その値を UTF-8 として計算した SHA-256 の先頭 8 桁。それ以外は `null` とする。プロンプト本文は出さない。本文の読み取りに失敗した場合は `400`、それ以外は `200` の `application/json` で `{"text": "mock transcript"}` を返す。

## バックアップ

パッチの適用は、バックアップ先に `app.asar` (オリジナル) と `app.asar.patched` (パッチ済み) を置く。`revert` は `app.asar.restored` (復元した `app.asar`) を置く。バックアップ先は `<基点>/backups/<バージョン>-<バックアップ識別子>/` である。基点は、`openwhispr-patch` を付けた、Linux では上記のデータディレクトリ、Windows では `LOCALAPPDATA` の値 (未設定ならホームディレクトリ) である。復元はバックアップに依存せず、マーカーのバックアップ識別子で検証する。

## 検証

静的 : 手動 CLI の `status` で `patch:` が `applied (prompt <識別子>)`、`integrity:` が `ok` であることを確認する。識別子は宣言したプロンプトのものと同じである。

動的検証は、ループバックだけに通信を制限した検証環境で行う。OpenWhispr の辞書にテスト用の語を登録し、スニペットにもテスト用のトリガーを 1 つ以上用意する。

1. `bun run dotfiles/open-whispr/patch.data.src/main.ts mock` を起動する
2. OpenWhispr の設定 → AIモデル で、音声認識をカスタムエンドポイント `http://127.0.0.1:8787/v1` に向ける
3. 未適用のまま音声を書き取る
4. パッチを適用して OpenWhispr を起動し直し、同じ操作で音声を書き取る
5. 設定を元に戻し、モックを止める

次のモデルごとに、パッチ未適用時と適用後の同じローカル宛先への音声認識 POST を比べる。いずれも multipart で、`fields` に音声ファイルの part が必要。POST または未適用時の期待するフィールドを確認できなければ、該当ケースは判定不能とする。

| モデル | 未適用時 | 適用後の合格条件 |
| --- | --- | --- |
| `whisper-large-v3-turbo` | `prompt` がある | `promptHash` が `status` の `multipart prompt:` の値と一致する。宣言が空なら `prompt` がない |
| `gpt-transcribe` | `keywords[]` がある | `keywords[]` がなく、プロンプトが上の行と同じ条件を満たす |

カスタムエンドポイントは、Groq など他の直接 API の提供者と同じ送信判定を通る。この手順で確認できるのはその共通の判定である。

## 既知の上限

- Electron の ASAR 整合性検証 (fuse) が既定 (無効) のビルドが対象である。fuse は検査しない。fuse が有効なビルドでは、パッチ済みの `app.asar` は OpenWhispr が起動しない。そのビルドが配られたら、この方式は使えない。
- 更新 (winget、`just install`、OpenWhispr のアプリ内更新) で `app.asar` が置き換わるとパッチは失われる。apply フックは dotfiles の apply のたびにパッチを確認して当て直す。更新後の版で追記の対象が見つかることは、効果の保証ではない。更新後は「検証」の動的手順で効果を確かめる。
- Linux の導入・更新直後は、パッチの結果が `applied` または `unchanged` になるまで新しい版を起動しない。`prepared` は未反映を示す。
- [Groq の公開仕様](https://console.groq.com/docs/speech-to-text#prompting-guidelines)での上限は 224 トークンである。パッチは OpenWhispr のクライアント側の上限である 890 UTF-16 コード単位だけを検査する。この検査に通っても、Groq が受理するとは限らない。
- 中国語の音声認識では、上流が `prompt` に付けていた script bias (簡体字・繁体字の指定) が付かなくなる。
- パッチ適用後に OpenWhispr が起動することは、フックと手動 CLI は確認しない。
