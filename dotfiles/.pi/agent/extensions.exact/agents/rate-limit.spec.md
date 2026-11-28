# レート制限時の再試行Spec

レート制限の判定、モデルの待機状態、フォールバックと再試行を定める。読者は利用者と実装・テストの担当者。候補選択と適用タイミングは [モデル選択](model-routing.spec.md) に従う。

## エラーの判定

| 確認できたこと | 結果 |
| --- | --- |
| プロバイダの利用枠を使い切った | [利用枠切れによる切り替え](#利用枠切れによる切り替え)に従う |
| 同時実行制限を受けた | モデルを維持し、[provider-error-retry](../provider-error-retry/SPEC.md#concurrency待機リトライ) の待機・再試行に委ねる |
| HTTP 429 を受けたが、原因が判別できない | モデルを維持し、pi 本体が再試行できる場合だけ同じモデルで再試行する |

利用枠切れの証拠には、`insufficient_quota`、Z.AI の `1308`・`1310`（利用枠切れ）・`1113`（残高不足）、期間の利用上限や使用可能な残高を使い切ったと明示するエラーが含まれる。利用枠切れが確認できた場合は、同時実行制限の判定より優先する。

HTTPステータス、`Retry-After`、`reset`・`rate limit`・`throttling` といった汎用の文言だけでは利用枠切れと判定しない。コンテキスト長・出力長の上限、リクエスト流量の制限、同時実行制限は利用枠切れに含めない。一過性の障害（5xx、`overloaded`、`service unavailable`、タイムアウト等）は pi本体の再試行に任せる。判定には失敗したリクエストに対応するエラーを使い、別のモデルの応答や、別リクエストのヘッダーに基づいて切り替えない。

利用枠切れで待機期間を決める際は、該当する失敗リクエストの `Retry-After` を次のように解釈する。Z.AI の利用枠切れは30分固定とする。

| `Retry-After` の内容 | 待機期間 |
| --- | --- |
| 秒数 | その秒数 |
| HTTP-date | その日時までの残り時間 |
| ない・解釈不能 | 30分 |

## 利用枠切れによる切り替え

```mermaid
flowchart TD
    A([利用枠切れを確認]) --> B[現在のモデルを cooldown に入れる]
    B --> C{class 内に次候補あり?}
    C -->|なし| D[エラーを通知してターンを終了]
    C -->|あり| E[次候補へ切り替える]
    E --> F[pi が許可する場合は同じユーザーメッセージで再試行]
```

- 現在の実効mode・実効class内の有効な次候補を [モデル選択](model-routing.spec.md#class-によるモデル選択)の順で適用する。同じターンの再試行には切り替え先を使う。自動状態で次のターンを開始するときは [セッション中のモデル維持](model-routing.spec.md#セッション中のモデル維持) に従う。
- 手動状態でも同じ流れでフォールバックする。切り替え先を手動状態で維持する。
- 次候補への切替後に pi が再試行する場合は、フォールバックによる追加待機を入れず、現在のユーザーメッセージを使う。ユーザーメッセージの履歴件数は増えない。
- 再試行の可否・回数・間隔は pi の `settings.retry` に従う。同じターンで利用枠切れと判定した候補へは戻らない。
- フォールバックで切り替えに成功したら `rate limited on <provider>/<model>; switched to <provider>/<model>` を warning で通知する。
- フォールバックに成功した場合、利用枠切れとなった最終assistantメッセージのエラー文言を、再試行可能な置換文言へ差し替えてから pi本体へ渡す。置換後の文言には元のエラー文言を含めない。quota・課金系の文言（`insufficient_quota` 等）が残ったまま再試行されると、pi本体がそのメッセージを再試行不可と判定してターンがエラー終了するためである。
- 次候補を適用できない場合は `rate limited on <provider>/<model>; no fallback available` を error で通知し、自動再試行せずにターンを終了する。この通知には元のエラー文言と、ユーザーによるメッセージ再送を促す案内を含める。

### セッション記録

既存の判定・切替箇所から、非コンテキストcustom entry `agents-rate-limit` をbest-effortで保存する。保存例外は記録処理内で吸収し、既存の戻り値・元の例外・モデル選択・abort・通知を維持する。記録失敗の追加通知や例外本文の保存は行わず、記録の完全性は保証しない。`event` と保存内容は次のとおり。

| 観測点 | `event` | 保存する事実 |
| --- | --- | --- |
| HTTP 429 を観測 | `http_429` | 実HTTP値 `status: 429`、観測時の `modelKey`（モデル不明時はnull）、`decision`（分類を保留したか、モデル不明か） |
| cooldownを設定してfallbackを開始 | `fallback_started` | `source: assistant_error`、`rateLimitedModelKey`、`cooldownMs`、`cooldownUntil` |
| fallback処理を終了 | `fallback_finished` | 同じ `source`・元モデル、`switchedTo`（切替先またはnull）、`outcome`（`switched` / `unavailable` / `failed`） |
| 最終assistantエラーを判定 | `assistant_error` | メッセージの `messageModelKey`、`classification`（利用枠切れ・同時実行制限・原因不明の区別）、`decision`（切り替えか維持か） |
| 再試行可能な形式に書き換え | `retryable_rewrite` | `messageModelKey`、失敗したリクエストの `rateLimitedModelKey`、`source: assistant_error` |

HTTP応答経路だけが実HTTP statusを持つ。最終assistantエラーの `classification` は実HTTP statusとは扱わない。HTTP由来の最終エラー処理では `rateLimitedModelKey` も保存し、メッセージのモデルと区別する。

置換前は固定分類・構造化事実だけを記録し、生のerrorMessage、会話、payload、headers、URL、metadata、認証情報、自由文の失敗理由は複製しない。`fallback_finished` はモデル選択APIの結果、`retryable_rewrite` は変換の事実であり、本体の再試行の実行・成功を示さない。

### pi の再試行設定

配布設定では、フォールバックに pi の agent-level retry を使い、provider-level retry は無効とする。`~/.pi/agent/settings.json` の該当部分は次のとおり。

```json
{
  "retry": {
    "enabled": true,
    "maxRetries": 5,
    "baseDelayMs": 0,
    "provider": {
      "maxRetries": 0
    }
  }
}
```

### cooldown（待機状態）

| 状況 | 結果 |
| --- | --- |
| 待機期間中のモデルが候補になる | 除外して次候補を探す |
| 待機期間の終了 | そのモデルを再び候補にする |

cooldown は provider/model を単位にmode間で共有する。同じモデルの待機状態はmode切替でも維持する。

cooldown の破棄・維持は、発生タイミングごとに[モデルの適用タイミング](model-routing.spec.md#モデルの適用タイミング)の表が定める。待機期間が終わったことだけで元のモデルに切り戻さない。同時実行制限や原因不明の429では cooldown に入れない。
