# usage CLI

`usage` は provider の利用制限枠と ChatGPT のサブスクリプション特典で付与された OpenAI API クレジットの残量率を問い合わせる独立CLI。利用者と保守担当者が、コマンドの入出力・認証・照会の共有・失敗時の挙動を確認するための振る舞い正本である。外部から観測できる振る舞いと、本文で明示した方式だけを定める。

## コマンド

| 入力 | 結果 |
| --- | --- |
| `usage` | 設定済みの対応providerを問い合わせ、人間可読レポートを出す |
| `usage <provider> ...` | 指定した対応providerだけを問い合わせる。未設定の指定も失敗状態として報告する |
| `usage --json` | 同じ照会結果をJSON配列で出す |
| `usage <provider> ... --json` | 指定providerの照会結果をJSON配列で出す |
| `usage list` | 全対応providerのID・表示名・用途区分・認証種別をタブ区切りで出す。通信しない |
| `usage list --json` | 一覧をJSON配列で出す。通信しない |
| `usage subscribe --json` | 共有サーバーへの購読用の接続情報を JSON で出す |
| `usage login openai` | API クレジット照会用の専用ブラウザで OpenAI Platform にログインする |
| 不明なprovider・不明なフラグ・`list` の余分な引数・購読コマンドの引数不正・`login openai` 以外のログイン引数 | stderrに `usage:` 付きの理由と使用方法を出す。通信しない |

照会・一覧・購読では `--json` を引数の前後に置ける。照会の重複指定は1件にまとめる。結果は既定providerを先頭にし、残りは下表の順序で出す。指定順では並べ替えない。

引数なしでも、保存認証が期限切れ・不正なproviderは省略せず欠損値で報告する。認証の設定がないproviderだけを省略する。対象が0件のとき、人間可読出力は空、JSON出力は `[]` となる。

## 対応provider

providerごとに用途を保持し、異なる枠・通貨の数値を合算しない。APIが値を返さない場合は未知として扱い、0や無制限を補わない。APIが省略を0と定義するフィールドは、その定義に従う。

| ID | 表示名 |
| --- | --- |
| `openai-codex` | Codex |
| `openai` | OpenAI |
| `commandcode` | Command |
| `zai` | Z.AI |

Z.AI の照会先は `quota/limit` のみとする。

Command Code は `subscriptions` の照会が終わり次第、`credits` の完了を待たずに `usage/summary` を照会する。表示結果は `credits` を含む各照会の成否が揃ってから確定する。補足応答を取得できない場合は、取得できた通常の利用制限枠から残量率を返す。

Command Codeのrolling枠の `resetAt` が数値の0、または数字文字列として0を表す場合、リセット日時は未知として扱う。残量率は取得できた利用量と上限から求める。

## 認証と既定provider判定

`$HOME/.pi/agent/auth.json` と `$HOME/.pi/agent/settings.json` を読み取る。HOMEがない環境ではOSのhomeを使う。ファイルの不在は空の設定として扱い、読み取り不能・不正JSON・object以外の内容はコマンドの失敗となる。

`openai` を除く保存認証はprovider IDをキーとするobjectで、環境変数より優先する。保存認証が不正・期限切れの場合も、別の保存認証や環境認証へ黙って切り替えない。

| 保存形式 | 挙動 |
| --- | --- |
| `type: "api_key"`、非空の `key` | API keyを使う |
| `type: "oauth"`、非空の `access`、文字列の `refresh`、有限数値の `expires` | 保存されたtokenを使う。`expires` はUnix epochミリ秒 |
| `expires <= 現在時刻` | 照会せず欠損値を返す |
| `!` で始まる保存API key | コマンド形式のkeyは認証不可とする。コマンドを実行しない |
| 上記以外 | 照会せず欠損値を返す |

provider の保存認証については OAuth refresh通信・認証ファイルへの書き戻し・ログイン操作を行わない。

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

### OpenAI API クレジット

`usage login openai` でのみ対話用のブラウザを開く。利用者は現在の Codex アカウントに対応する OpenAI Platform にログインし、特典の受取先組織を選ぶ。選択した組織の Credit grants の応答を確認できたら、その組織と現在の Codex の `accountId` を照会対象として確定する。対象を特定できない場合や中断時はログイン失敗とする。ログイン状態は利用者ごとの専用ブラウザプロファイルで保持する。普段使いのブラウザや provider の保存認証から Cookie やトークンを移さず、専用プロファイルからも取り出さない。

`openai` は専用ログインの記録があれば設定済みとする。`auth.json` の `openai` や API key は使わない。現在有効な Codex の保存 OAuth の `accountId` がログイン記録と一致する場合に限り、一覧の認証種別を `browser` とし、照会時に専用プロファイルをヘッドレスで再利用する。`usage openai` は Codex の利用制限枠を照会せず、`usage openai-codex` は特典を照会しない。

残高の情報源は [Credit grants 画面](https://platform.openai.com/settings/organization/billing/credit-grants) 自身が取得した `GET https://api.openai.com/v1/dashboard/billing/credit_grants` の成功応答の JSON のみとする。今回の応答がログイン時の組織のものと確認できない場合は採用しない。再認証が必要な場合は `usage login openai` で再開できる。

`grants.data` のうち、次の条件をすべて満たす明細を集計する。

- `id` が `chatgpt_api_credits_promo_` で始まる。購入分や他の特典は含めない。
- `effective_at` 以上、`expires_at` 未満の期間内に現在時刻がある。日時は Unix 秒で比較する。
- `is_scheduled` と `is_held_for_prepaid_transition` がともに `false` である。

残量率は `100 × (付与総額 − 使用総額) / 付与総額` を最後に整数に丸める。付与総額は `grant_amount` の合計、使用総額は `used_amount` の合計とし、使い切った明細も含める。各明細の付与額は正の有限数、使用額は 0 以上かつ付与額以下の有限数とする。全額使用済みなら 0% とする。失効日時は対象明細のうち最も早い `expires_at` とする。

未ログイン、特典の照会失敗、該当明細なし、対象の判定や金額・日時の確定ができない場合は `openai` の照会失敗とし、推定値で補わない。Codex の利用制限枠と特典の照会は独立しており、一方の照会が失敗しても他方の結果は表示する。

## 共有サーバーと購読

同じ OS ユーザーで、通信や応答の解釈に影響する実行環境が同じクライアントは、ローカルサーバーを1つ共有する。単発照会または購読の開始時にサーバーがなければ自動起動する。単発照会は結果を受け取ると終了し、応答が届かないまま切断またはタイムアウトした場合は自動で再照会せずエラーとする。

`usage subscribe --json` は購読用の接続情報を標準出力に返して終了する。クライアントはサーバーに直接接続し、初回と更新時に `usage --json` と同じ形式・順序で設定済み provider の残量を受け取る。接続情報は機密として扱い、provider の認証情報を含めない。切断すると購読が終了する。

### 照会の共有と更新間隔

単発照会と購読は、provider・認証情報・アカウントが同じ枠の取得結果と進行中の照会を共有する。ほかの provider の有無、引数の順序、別名の表記、表示形式だけでは照会を分けない。認証不可と認証済みの結果は分ける。購読中も更新時に認証を確認し、認証が変わった場合は以前の結果を返さない。

`openai` 以外の各 provider の取得完了から次の期限まで結果を再利用する。参照しても期限は延びない。期限に達すると、購読中なら再取得し、それ以外は次の照会時に取得する。

| 取得結果 | 次の期限 |
| --- | --- |
| 成功し、表示する `short` または `long` の整数残量率が2%以下 | 10秒後 |
| その他の成功（残量率が不明な場合を含む） | 60秒後 |
| 取得失敗・認証不可 | 欠損値を返し、60秒後 |

成功時に、取得完了より後で期限より早いリセット時刻があれば、両枠のうち最も早いその時刻を期限とする。補足応答が失敗しても、[対応provider](#対応provider) の規定どおり通常の枠を返す場合は成功とする。

`openai` の照会結果は残量率にかかわらず取得完了から60秒間共有し、失効日時に達したら再利用しない。再ログイン時は以前の特典の結果を引き継がない。

最後の購読が終了したら定期取得を停止する。購読も処理中の照会もない状態で60秒間アクセスがなければ、サーバーは終了する。

## 出力

人間可読出力は、先頭行を `short`・`shortResetsAt`・`long`・`longResetsAt` のヘッダとし、providerごとに表示名と各値を同じ順序の独立した整列列で1行に並べる。表示名は対応provider表に従う。残量率は0〜100%の整数に丸めた `%` 付き数値とする。リセット日時は各残量率と同じ枠の値を使い、実行環境のローカルタイムゾーンで `MM/DD HH:mm` と表示する。不明な日時・対象枠がない日時・失敗したproviderの日時は `—` とする。選択されたlongの残量率が不明でも、日時が既知なら表示する。タイトル・バー・プラン・認証状態・notesは付けない。

`openai` は月次の API クレジットだけを `long` とし、残量率を `long`、最初の失効日時を `longResetsAt` に出す。`short` と `shortResetsAt` は常に欠損値とする。全対象明細の開始日時と失効日時がそれぞれ一致する場合、`longWindowMinutes` は `effective_at` から `expires_at` までの分数とする。一致しない場合は期間だけを `null` とする。

ほかの provider では、通常表示とJSON照会の対象は、正の有限数値の `windowMinutes` がある利用制限枠である。Command Codeの月次credits（`monthly`）も対象に含め、その期間は30日として扱う。Z.AIのMCP月次枠（`mcp-monthly`）は対象から除く。longは期間が最長の1枠とする。shortはlong以外の1枠とする。Command Codeでは、shortは残量率が最小の枠とする。Command Code以外では、shortは消費率が最小（残量率が最大）の枠とする。同順位では取得結果の先頭の枠を選ぶ。期間や残量率をリセット時刻・枠の位置から推測しない。

残量率はpercent枠では `remaining`、他の単位では正の有限数値の `limit` に対する `remaining` の割合から求める。`remaining` が有限数値でなければ、有限数値の `used` から残量を求める。残量率が不明な枠はshort候補から除く。対象枠がないセル・選択されたlongの残量率が不明なセル・失敗したproviderの両残量率セルは `—` とする。

```text
         short  shortResetsAt   long  longResetsAt
Codex      80%    06/17 18:00    70%   06/20 09:00
OpenAI       —              —    63%   07/01 09:00
Command    90%              —    98%             —
Z.AI         —              —    60%   06/21 00:00
```

JSON照会結果は、各要素に次の6フィールドだけを持つ配列である。枠選択・残量計算・整数への丸めは通常表示と同じとし、`%` を付けず数値で返す。リセット日時は各残量率と同じ枠の日時を、実行環境のローカルタイムゾーンで秒までの `YYYY-MM-DDTHH:mm:ss±HH:mm` 文字列として返す。時差はその日時に適用されるUTC offsetを使い、夏時間を反映する。UTC環境の時差は `+00:00` とする。小数秒は出力しない。対象枠がない値・不明な値は `null` とする。成功・認証不可・取得失敗のいずれも同じフィールド構成とする。

| フィールド | 内容 |
| --- | --- |
| `provider` | provider ID（`openai-codex`・`openai`・`commandcode`・`zai`） |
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
    "provider": "openai",
    "short": null,
    "shortResetsAt": null,
    "long": 63,
    "longResetsAt": "2026-07-01T09:00:00+09:00",
    "longWindowMinutes": 43200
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

CLI が直接送る HTTP 要求は provider 固有の公式endpointへだけ接続し、redirectを拒否する。認証できるすべての対象 provider の照会を並行して開始する。1 providerの失敗が他の結果を失わせない。特典を含む照会の基本の制限は15秒で、HTTP要求には残りの制限時間を渡す。対話ログインの待ち時間には適用しない。

成功bodyは基本64KiB、エラーbodyは4KiBまで読む。provider固有の応答サイズが必要な要求はその上限に従う。成功bodyの上限超過・不正JSON・object以外のJSONは取得失敗とする。

照会結果はメモリだけに保持する。共有サーバーは、別の OS アカウントや権限のないプロセスには認証情報も照会結果も渡さない。認証情報はコマンドライン・ログ・外部から参照できるキャッシュキーに含めない。

出力する成功値・失敗理由は、既知の認証情報を除去してから表示用の制御文字除去・短縮を行う。HTTP失敗時は生の応答本文を表示せず、失敗した照会で取得できなかった項目だけを欠損値として返す。OSC・CSIなどの端末制御列は表示として実行しない。

| 状況 | 終了コード |
| --- | --- |
| 1件以上の provider が成功、一覧成功、対象0件、購読用の接続情報の取得成功、ログイン成功 | `0` |
| 試行した provider の照会がすべて失敗、設定ファイルの読み取り・解析失敗、共有サーバーから結果や接続情報を受信できない、ログイン失敗 | `1` |
| 引数の誤り | `2` |

コマンド全体のエラーはstderrへ `usage: <理由>` と出す。provider単位の失敗は標準出力の結果に含める。JSONは2スペースインデント、出力がある場合は末尾改行を付ける。

## 帰属

provider処理・正規化・整形は [narumiruna/pi-extensions の pi-usage](https://github.com/narumiruna/pi-extensions/tree/80566d6cf05e93b068d02ff235e3ae55d22ba01a/packages/pi-usage) v0.68.1に基づく。
