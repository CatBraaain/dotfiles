# usage CLI

`usage` は provider の利用制限枠の残量率を問い合わせる独立CLI。利用者と保守担当者が、コマンドの入出力・認証・照会の共有・失敗時の挙動を確認するための振る舞い正本である。外部から観測できる振る舞いと、本文で明示した方式だけを定める。

## コマンド

| 入力 | 結果 |
| --- | --- |
| `usage` | 設定済みの対応providerを問い合わせ、人間可読レポートを出す |
| `usage <provider> ...` | 指定した対応providerだけを問い合わせる。未設定の指定も失敗状態として報告する |
| `usage --json` | 同じ照会結果をJSON配列で出す |
| `usage <provider> ... --json` | 指定providerの照会結果をJSON配列で出す |
| `usage list` | 全対応providerのID・表示名・用途区分・認証種別をタブ区切りで出す。通信しない |
| `usage list --json` | 一覧をJSON配列で出す。通信しない |
| 不明なprovider・不明なフラグ・`list` の余分な引数 | stderrに `usage:` 付きの理由と使用方法を出す。通信しない |

`--json` は引数の前後に置ける。照会の重複指定は1件にまとめる。結果は既定providerを先頭にし、残りは下表の順序で出す。指定順では並べ替えない。

引数なしでも、保存認証が期限切れ・不正なproviderは省略せず欠損値で報告する。認証の設定がないproviderだけを省略する。対象が0件のとき、人間可読出力は空、JSON出力は `[]` となる。

## 対応provider

providerごとに用途を保持し、異なる枠・通貨の数値を合算しない。APIが値を返さない場合は未知として扱い、0や無制限を補わない。APIが省略を0と定義するフィールドは、その定義に従う。

| ID | 表示名 |
| --- | --- |
| `openai-codex` | Codex |
| `commandcode` | Command |
| `zai` | Z.AI |

Z.AI の照会先は `quota/limit` のみとする。

Command Code は `subscriptions` の照会が終わり次第、`credits` の完了を待たずに `usage/summary` を照会する。表示結果は `credits` を含む各照会の成否が揃ってから確定する。補足応答を取得できない場合は、取得できた通常の利用制限枠から残量率を返す。

Command Codeのrolling枠の `resetAt` が数値の0、または数字文字列として0を表す場合、リセット日時は未知として扱う。残量率は取得できた利用量と上限から求める。

## 認証と既定provider判定

`$HOME/.pi/agent/auth.json` と `$HOME/.pi/agent/settings.json` を読み取る。HOMEがない環境ではOSのhomeを使う。ファイルの不在は空の設定として扱い、読み取り不能・不正JSON・object以外の内容はコマンドの失敗となる。

保存認証はprovider IDをキーとするobjectで、環境変数より優先する。保存認証が不正・期限切れの場合も、別の保存認証や環境認証へ黙って切り替えない。

| 保存形式 | 挙動 |
| --- | --- |
| `type: "api_key"`、非空の `key` | API keyを使う |
| `type: "oauth"`、非空の `access`、文字列の `refresh`、有限数値の `expires` | 保存されたtokenを使う。`expires` はUnix epochミリ秒 |
| `expires <= 現在時刻` | 照会せず欠損値を返す |
| `!` で始まる保存API key | コマンド形式のkeyは認証不可とする。コマンドを実行しない |
| 上記以外 | 照会せず欠損値を返す |

OAuth refresh通信・認証ファイルへの書き戻し・ログイン操作は行わない。

Codexの保存OAuthには、非空かつ制御文字を含まない `accountId` を要求し、`ChatGPT-Account-Id` ヘッダに使う。

Z.AIは保存認証がない場合に `ZAI_API_KEY` を使う。Codex・Command Codeは保存認証だけを使う。

`settings.json` の `defaultProvider` に一致するproviderを既定providerとする。これは既定設定との一致であり、稼働中セッションの選択モデルを表すものではない。

### Command Codeの別名

`command-code` は `commandcode` の別名。入力・保存認証・既定provider判定で受け付け、出力IDは `commandcode` に統一する。

| 条件 | 使用する保存認証 |
| --- | --- |
| 片方のIDだけを保存 | 保存された方 |
| 両方を保存、引数なし・list・canonical指定 | `commandcode` |
| 両方を保存、`command-code` だけを明示指定 | `command-code` |
| 両方のIDを明示指定 | `commandcode`。照会は1回 |

## 同時照会と1秒キャッシュ

- 照会中に同じ照会が来たら、外部には追加で問い合わせない。後から来た CLI は、失敗も含めて先頭の照会と同じ結果を受け取る。
- 全 provider が成功したら、全件の結果が揃ってから1秒未満は、同じ照会にキャッシュを返す。使っても期限は延びない。失敗を含む結果はキャッシュしない。
- 同じ照会が進行中でなく、使えるキャッシュもなければ、新たに外部へ照会する。

各 CLI は共有の前に、provider ごとに使う認証情報とアカウントを確定する。期限切れなどで認証できない場合も、認証できる照会とは分ける。同じ照会かどうかは、対象 provider、確定した認証、要求や応答の解釈に影響する設定・実行環境で決まる。引数の順序や別名の表記だけでは照会を分けない。既定 provider や出力形式など、表示だけに関わる処理は各 CLI が行う。

キャッシュの成功判定は provider ごとの取得成否で決まり、表示対象の枠があるかどうかは問わない。認証不可は成功に数えない。補足応答が失敗しても、[対応provider](#対応provider) の規定どおり通常の枠を返す場合は成功とする。

CLI は呼び出しごとに起動する。引数の検証と設定の読み込みに成功し、対象 provider が1件以上ある照会だけを短命な補助プロセスで共有する。結果を受け取ったらキャッシュ期限を待たず、出力して終了する。補助プロセスの異常終了や待機上限で結果が届かなければ、自動で再照会せずコマンド全体のエラーとする。

## 出力

人間可読出力は、先頭行を `short`・`shortResetsAt`・`long`・`longResetsAt` のヘッダとし、providerごとに表示名と各値を同じ順序の独立した整列列で1行に並べる。表示名は対応provider表に従う。残量率は0〜100%の整数に丸めた `%` 付き数値とする。リセット日時は各残量率と同じ枠の値を使い、実行環境のローカルタイムゾーンで `MM/DD HH:mm` と表示する。不明な日時・対象枠がない日時・失敗したproviderの日時は `—` とする。選択されたlongの残量率が不明でも、日時が既知なら表示する。タイトル・バー・プラン・認証状態・notesは付けない。

通常表示とJSON照会の対象は、正の有限数値の `windowMinutes` がある利用制限枠である。Command Codeの月次credits（`monthly`）も対象に含め、その期間は30日として扱う。Z.AIのMCP月次枠（`mcp-monthly`）は対象から除く。longは期間が最長の1枠とする。shortはlong以外の1枠とする。Command Codeでは、shortは残量率が最小の枠とする。Command Code以外では、shortは消費率が最小（残量率が最大）の枠とする。同順位では取得結果の先頭の枠を選ぶ。期間や残量率をリセット時刻・枠の位置から推測しない。

残量率はpercent枠では `remaining`、他の単位では正の有限数値の `limit` に対する `remaining` の割合から求める。`remaining` が有限数値でなければ、有限数値の `used` から残量を求める。残量率が不明な枠はshort候補から除く。対象枠がないセル・選択されたlongの残量率が不明なセル・失敗したproviderの両残量率セルは `—` とする。

```text
         short  shortResetsAt   long  longResetsAt
Codex      80%    06/17 18:00    70%   06/20 09:00
Command    90%              —    98%             —
Z.AI         —              —    60%   06/21 00:00
```

JSON照会結果は、各要素に次の6フィールドだけを持つ配列である。枠選択・残量計算・整数への丸めは通常表示と同じとし、`%` を付けず数値で返す。リセット日時は各残量率と同じ枠の日時を、実行環境のローカルタイムゾーンで秒までの `YYYY-MM-DDTHH:mm:ss±HH:mm` 文字列として返す。時差はその日時に適用されるUTC offsetを使い、夏時間を反映する。UTC環境の時差は `+00:00` とする。小数秒は出力しない。対象枠がない値・不明な値は `null` とする。成功・認証不可・取得失敗のいずれも同じフィールド構成とする。

| フィールド | 内容 |
| --- | --- |
| `provider` | 既存のprovider ID（`openai-codex`・`commandcode`・`zai`） |
| `short` | shortの整数残量率、または `null` |
| `shortResetsAt` | shortのローカル日時・時差付き文字列、または `null` |
| `long` | longの整数残量率、または `null` |
| `longResetsAt` | longのローカル日時・時差付き文字列、または `null` |
| `longWindowMinutes` | 選択されたlong枠と同じ枠の正の有限な全期間（分単位）、または `null` |

```json
[
  {
    "provider": "openai-codex",
    "short": 80,
    "shortResetsAt": "2026-06-17T18:00:00+09:00",
    "long": 70,
    "longResetsAt": "2026-06-20T09:00:00+09:00",
    "longWindowMinutes": 10080
  },
  {
    "provider": "commandcode",
    "short": null,
    "shortResetsAt": null,
    "long": null,
    "longResetsAt": null,
    "longWindowMinutes": null
  }
]
```

### JSON一覧

JSON一覧の各行は `id`・`displayName`・`semantics`・`authenticated`・`authType` を含む。`authenticated` はローカルで認証情報を解決できたことだけを表し、API受理の証明ではない。認証不可の `authType` は `null` となる。

## 通信・安全性・終了コード

provider固有の公式endpointへだけ接続し、redirectを拒否する。認証できるすべての対象 provider の照会を並行して開始する。1 providerの失敗が他の結果を失わせない。HTTP要求には残りの制限時間を渡し、基本の制限は15秒である。

成功bodyは基本64KiB、エラーbodyは4KiBまで読む。provider固有の応答サイズが必要な要求はその上限に従う。成功bodyの上限超過・不正JSON・object以外のJSONは取得失敗とする。

照会結果はメモリだけに保持する。補助プロセスは、別の OS アカウントや権限のないプロセスには認証情報も照会結果も渡さない。認証情報はコマンドライン・ログ・外部から参照できるキャッシュキーに含めない。

出力する成功値・失敗理由は、既知の認証情報を除去してから表示用の制御文字除去・短縮を行う。HTTP失敗時は生の応答本文を表示せず、providerの残量率を欠損値として返す。OSC・CSIなどの端末制御列は表示として実行しない。

| 状況 | 終了コード |
| --- | --- |
| 1件以上成功、一覧成功、対象0件 | `0` |
| 試行した照会がすべて失敗、設定ファイルの読み取り・解析失敗、補助プロセスから結果を受信できない | `1` |
| 引数の誤り | `2` |

コマンド全体のエラーはstderrへ `usage: <理由>` と出す。provider単位の失敗は標準出力の結果に含める。JSONは2スペースインデント、出力がある場合は末尾改行を付ける。

## 帰属

provider処理・正規化・整形は [narumiruna/pi-extensions の pi-usage](https://github.com/narumiruna/pi-extensions/tree/80566d6cf05e93b068d02ff235e3ae55d22ba01a/packages/pi-usage) v0.68.1に基づく。
