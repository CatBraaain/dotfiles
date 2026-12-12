# model-sync拡張機能Spec

pi が公式対応するProvider の現在のモデル一覧を Provider の models endpoint または models.dev から取得し、pi の ModelRegistry へ動的登録する拡張機能。pi本体の静的なモデル定義（models.jsonファイルと組み込みカタログ）は書き換えない。この仕様書は、観測できる結果に加え、本文で指定した対象Provider・認証解決・鋳型コピー・キャッシュ・表示の方式を定める。それ以外の方式は実装に委ねる。

## 同期の全体フロー

```mermaid
flowchart TD
    A([同期開始]) --> B[pi の認証状態を確認し\nキャッシュを読み込む]
    B --> C{利用可能な\nキャッシュあり?}
    C -- はい --> D[キャッシュから登録リストを合成]
    D --> E[registerProvider で動的登録]
    E --> F{キャッシュは\n12時間以内?}
    F -- はい --> Z([終了])
    F -- いいえ --> G[バックグラウンド更新]
    C -- いいえ --> G
    G --> H[pi の認証解決・認証状態で\n認証済み Provider を抽出]
    H --> I{対象 Provider あり?}
    I -- なし --> Z
    I -- あり --> J[endpoint 取得型の models endpoint を\n並列に取得（タイムアウト15秒）]
    J --> K[models.dev api.json を取得]
    K --> L[Provider ごとに登録リストを合成]
    L --> M[registerProvider で動的登録]
    M --> N[キャッシュを更新]
    N --> Z

    J -- 個別失敗 --> P1[その Provider をスキップ]
    P1 --> K
    K -- 失敗 --> P2[endpoint 取得型は既定値等で補完して続行\n鋳型コピー型はスキップ]
    P2 --> L
```

失敗時とキャッシュの詳細な扱いは、それぞれ「失敗時の扱い」「キャッシュ」で定める。

## 対象Provider

同期対象は次の2表の Provider。表に無いProvider（Custom Provider、他の OAuth専用 Provider、クラウドアカウント紐付けの Provider等）は同期しない。

### endpoint 取得型

Provider の models endpoint からモデル一覧を取得し、models.dev のメタデータで補完する Provider。

| pi provider | endpoint（既定baseUrl + path） | 認証 | 応答形式 | 既定api | models.dev |
| --- | --- | --- | --- | --- | --- |
| openai | `https://api.openai.com/v1` + `/models` | Bearer | OpenAI | openai-responses | openai |
| openrouter | `https://openrouter.ai/api/v1` + `/models` | Bearer | OpenAI | openai-completions | openrouter |
| deepseek | `https://api.deepseek.com` + `/models` | Bearer | OpenAI | openai-completions | deepseek |
| xai | `https://api.x.ai/v1` + `/models` | Bearer | OpenAI | openai-responses | xai |
| groq | `https://api.groq.com/openai/v1` + `/models` | Bearer | OpenAI | openai-completions | groq |
| mistral | `https://api.mistral.ai` + `/v1/models` | Bearer | OpenAI | mistral-conversations | mistral |
| together | `https://api.together.ai/v1` + `/models` | Bearer | OpenAI | openai-completions | - |
| fireworks | `https://api.fireworks.ai/inference` + `/v1/models` | Bearer | OpenAI | openai-completions | - |
| cerebras | `https://api.cerebras.ai/v1` + `/models` | Bearer | OpenAI | openai-completions | cerebras |
| nvidia | `https://integrate.api.nvidia.com/v1` + `/models` | Bearer | OpenAI | openai-completions | nvidia |
| moonshotai | `https://api.moonshot.ai/v1` + `/models` | Bearer | OpenAI | openai-completions | moonshotai |
| moonshotai-cn | `https://api.moonshot.cn/v1` + `/models` | Bearer | OpenAI | openai-completions | moonshotai-cn |
| huggingface | `https://router.huggingface.co/v1` + `/models` | Bearer | OpenAI | openai-completions | huggingface |
| zai | `https://api.z.ai/api/coding/paas/v4` + `/models` | Bearer | OpenAI | openai-completions | zai |
| zai-coding-cn | `https://open.bigmodel.cn/api/coding/paas/v4` + `/models` | Bearer | OpenAI | openai-completions | - |
| baseten | `https://inference.baseten.co/v1` + `/models` | Bearer | OpenAI | openai-completions | baseten |
| ant-ling | `https://api.ant-ling.com/v1` + `/models` | Bearer | OpenAI | openai-completions | - |
| xiaomi | `https://api.xiaomimimo.com/v1` + `/models` | Bearer | OpenAI | openai-completions | xiaomi |
| qwen-token-plan | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` + `/models` | Bearer | OpenAI | openai-completions | - |
| qwen-token-plan-cn | `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` + `/models` | Bearer | OpenAI | openai-completions | - |
| qwen-token-plan-individual | `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1` + `/models` | Bearer | OpenAI | openai-completions | - |
| vercel-ai-gateway | `https://ai-gateway.vercel.sh` + `/v1/models` | Bearer | OpenAI | anthropic-messages | - |
| anthropic | `https://api.anthropic.com` + `/v1/models` | x-api-key | Anthropic | anthropic-messages | anthropic |
| minimax | `https://api.minimax.io/anthropic` + `/v1/models` | x-api-key | Anthropic | anthropic-messages | minimax |
| minimax-cn | `https://api.minimaxi.com/anthropic` + `/v1/models` | x-api-key | Anthropic | anthropic-messages | minimax-cn |
| google | `https://generativelanguage.googleapis.com/v1beta` + `/models?pageSize=1000` | x-goog-api-key | Google | google-generative-ai | google |

models.dev列が `-` の Provider は models.dev に該当エントリが無く、メタデータは endpoint と既定値のみで構成する。

### 鋳型コピー型

models endpoint を持たず、models.dev のモデル一覧から pi の既存モデル定義を鋳型としてコピー登録する Provider。

| pi provider | 認証 | models.dev |
| --- | --- | --- |
| openai-codex | OAuth（pi 認証状態） | openai |

## 同期の起点

| 起点 | 動作 |
| --- | --- |
| pi起動（session_start、reason が `startup` または `reload`） | キャッシュを読み、利用可能な登録リストを直ちに反映する。キャッシュが欠損または12時間より古い場合だけ、ネットワーク同期をバックグラウンドで開始する |
| セッション切替（reason が `new` / `resume` / `fork`） | 同期しない（同一プロセス内のため） |
| `/model-sync` コマンド | キャッシュ鮮度にかかわらずネットワーク同期を実行し、完了を待って結果を通知する |

期限内のキャッシュがある起動では、キャッシュの登録リストが `/model` に直ちに反映される。キャッシュが無い場合または期限切れの場合は、バックグラウンド同期が完了した時点で反映される。

## Provider の選択と endpoint URL

1. キャッシュ起動時は、pi の認証状態（`ctx.modelRegistry.getProviderAuthStatus`）が configured の Provider だけを使う。endpoint 取得型は現在の baseUrl とキャッシュの baseUrl が一致するProvider のキャッシュだけを使い、鋳型コピー型はキャッシュ済みの models.dev データを使う。
2. バックグラウンド同期と `/model-sync` では、endpoint 取得型は pi の認証解決（`ctx.modelRegistry.getProviderAuth`）で API key が解決できたProvider だけを同期し、解決できないProvider の endpoint は呼ばない。鋳型コピー型は pi の認証状態（`ctx.modelRegistry.getProviderAuthStatus`）が configured の Provider を同期する（API key 不要）。他の endpoint 取得型が未認証でも、鋳型コピー型が認証済みであれば models.dev の取得・キャッシュ更新および鋳型コピー型の同期を実行する。
3. endpoint 取得型の endpoint URL は「pi が解決したbaseUrl」に表の path を連結したものを使う。models.json で baseUrl を上書きしている場合（プロキシ運用等）はその URL へ向かう。解決した認証ヘッダ（`auth.headers`）があればリクエストに付与する。

拡張は `auth.json` や環境変数を独自に走査しない。pi の認証状態・認証解決の結果だけを使う。

## リクエストの認証ヘッダ（endpoint 取得型）

| 認証方式 | ヘッダー |
| --- | --- |
| Bearer | `Authorization: Bearer <API key>` |
| x-api-key | `x-api-key: <API key>` ＋ `anthropic-version: 2023-06-01` |
| x-api-key（anthropic のみ、key が `sk-ant-oat` で始まる場合） | `Authorization: Bearer <token>` ＋ `anthropic-version: 2023-06-01` ＋ `anthropic-beta: oauth-2025-04-20` |
| x-goog-api-key | `x-goog-api-key: <API key>` |

1リクエストのタイムアウトは15秒。Provider間は並列に実行する。

## モデル一覧の抽出（endpoint 取得型）

### 応答形式ごとの抽出規則

| 応答形式 | 配列 | model ID | provider側メタデータ |
| --- | --- | --- | --- |
| OpenAI | `data[]` | `id` | OpenRouter のみ後述のフルセット、他は `name`（あれば） |
| Anthropic | `data[]` | `id` | `display_name`（表示名） |
| Google | `models[]` | `name` から `models/` 接頭辞を除去 | `displayName`（表示名）、`supportedGenerationMethods` |

### チャットモデルのフィルタ

抽出後、モデルID（小文字比較）に次の文字列を含むモデルを除外する。

```text
embed, whisper, tts, dall-e, gpt-image, imagen, sora, flux,
stable-diffusion, diffusion, moderation, guardrail, rerank,
babbage, davinci, transcribe, asr, ocr, speech
```

Google はこの汎用フィルタに加えて、`supportedGenerationMethods` に `generateContent` を含むモデルだけを残す。

フィルタ後のモデルが0件になったProvider は失敗扱いとし、登録をスキップする。

## メタデータの正規化（endpoint 取得型）

各フィールドは次の優先順位で決める。上書きのないフィールドは下位の情報源の値を使う。

```text
Provider models endpoint ＞ models.dev ＞ pi の現在の定義 ＞ 既定値
```

| フィールド | Provider endpoint（OpenRouter のフィールド。表示名は Anthropic `display_name` / Google `displayName` を `name` として使う） | models.dev | 既定値 |
| --- | --- | --- | --- |
| name | `name` | `name` | model ID |
| reasoning | `supported_parameters` が `reasoning` または `include_reasoning` を含む | `reasoning` | `false` |
| input | `architecture.input_modalities` に `image` を含むなら `["text","image"]` | `modalities.input` に `image` を含むなら `["text","image"]` | `["text"]` |
| contextWindow | `context_length` | `limit.context` | `128000` |
| maxTokens | `top_provider.max_completion_tokens` | `limit.output` | `16384` |
| cost | `pricing`（per-token文字列を per-million数値へ変換し小数第4位で丸める。`prompt`→`input`、`completion`→`output`、`input_cache_read`→`cacheRead`、`input_cache_write`→`cacheWrite`） | `cost.input` / `cost.output` / `cost.cache_read` / `cost.cache_write`（per-million のまま） | 全項目 `0` |

OpenRouter以外の Provider の endpoint は表示名のみを提供し、残りは models.dev と既定値で補完する。

## 登録リストの合成

### endpoint 取得型

Providerごとに、次の入力から登録リストを組み立てる。

- 抽出したremote のモデル一覧
- pi の現在のモデル定義（`ctx.modelRegistry.getAll()` の当該Provider分）
- `~/.pi/agent/models.json`（pi が models.json を置くパス）の `providers.<provider>.models[].id`

| モデルID の所在 | 登録する定義 |
| --- | --- |
| models.json のカスタムモデル（remote にある・ない両方） | pi の現在の定義をそのまま使う |
| remote にあり、pi に既存定義がある | 既存定義をベースに、正規化メタデータで `name` / `reasoning` / `input` / `contextWindow` / `maxTokens` / `cost` を上書き。`api` / `baseUrl` / `compat` / `thinkingLevelMap` / `samplingParams` は既存の値を保持 |
| remote にのみある（新規） | 正規化メタデータと既定値で構成 |
| remote になく、pi に組み込み定義だけある | 登録リストに入れない |
| remote になく、どこにもない | 登録リストに入れない |

新規モデルの `api` と `baseUrl` は、pi の当該Provider の既存モデルの値を引き継ぐ。既存モデルが1つもない場合は表の「既定api」と「endpoint（既定baseUrl）」を使う。

models.json の `modelOverrides` は pi が登録結果の上へ自動適用する（ユーザー設定が常に最優先）。上書き対象のモデルが登録リストから外れた場合、その `modelOverride` は適用されない。

合成したリストを `pi.registerProvider(providerId, { models })` で登録する。登録は remote の取得に成功したProvider だけが行う。

### 鋳型コピー型

Providerごとに、次の入力から登録リストを組み立てる。

- models.dev の該当 Provider（`openai-codex` は `openai`）のモデル一覧
- pi の既存モデル定義（`ctx.modelRegistry.getAll()` の当該Provider分から、`model-sync` が過去に追加した鋳型コピーモデルを除いたもの）

既存モデル定義の扱い:

- pi がもともと持つモデル定義（組み込み・カタログ・models.json のカスタムモデルを含む）は変更も除外もしない。
- バックグラウンド更新・`/model-sync`・拡張再読み込みなどの再実行時も、`model-sync` 自身が過去に追加したコピーモデルを既存モデル定義と混同しない。

バージョン抽出と型一致の規則:

1. モデルID を `-` で分割し、先頭セグメント（インデックス 0、非空）以外のセグメントのうち最初に数値バージョン（`.` 区切りの非負整数列、`^\d+(?:\.\d+)*$`）へ一致するセグメントをバージョン部分とする。
2. バージョン部分をプレースホルダーへ置き換えた文字列を「型」とする。例: `gpt-6.2-astra` は型 `gpt-<ver>-astra`・バージョン `[6, 2]`、`gpt-6-luna` は型 `gpt-<ver>-luna`・バージョン `[6]`、`gpt-5.1-codex-mini` は型 `gpt-<ver>-codex-mini`・バージョン `[5, 1]`。
3. 先頭以外のセグメントに数値バージョンが無いモデルID（例: `gpt-4o`、`o3`、`gpt-daybreak-red-latest`）は型を持たない。

鋳型の選出と複製:

1. 既存モデル定義ごとに型とバージョンを抽出し、同じ型の中でバージョンが最大の既存モデルをその型の鋳型とする。バージョンは先頭要素から数値として比較し、欠けた下位桁は `0` とみなす（例: `6.10` > `6.2` > `6`、`6.2.1` > `6.2`）。同じ型に同値バージョンの既存モデルが併存する場合は、カタログ順（`ctx.modelRegistry.getAll()` の並び順）で先頭のモデルを優先する。
2. models.dev のモデルのうち、既存モデル定義に同じ ID が無く、かつ同じ型の鋳型が存在するモデルだけを新規追加対象とする。型が一致する既存定義が無いモデル（例: `-healthcare` 系、`o3`、`gpt-4o`、embedding、`gpt-image-2` 等）は追加しない。
3. 新規追加する各モデルは、鋳型のモデル定義をネストオブジェクトを含めてディープコピーし、`id` と `name` だけを models.dev 側の値（`name` が未定義または空白のみなら `id` にフォールバック）へ差し替える。`contextWindow`、`maxTokens`、`cost`、`compat`、`thinkingLevelMap`、`inputLimits`、`api`、`baseUrl`、`reasoning`、`input` などの他フィールドは鋳型の値をそのまま保持し、models.dev 側の値で上書きしない。

登録:

- 新規追加モデルが 1 件以上ある場合、既存モデル定義の末尾へ新規追加モデルを加えたリストを `pi.registerProvider(providerId, { models })` で登録する。
- 新規追加モデルが 0 件の場合、過去に `model-sync` が追加したコピーモデルがあれば既存モデル定義のみで登録し直して古いコピーモデルを除き、無ければ `pi.registerProvider` を呼ばない。
- models.json の `modelOverrides` は pi が登録結果の上へ自動適用する。

既知の限界:

- 再登録では Model に載らない定義フィールド（例: `headers`）は保持されない。
- 登録中のプロセス内では以後のカタログ更新・`models.json` 変更（`modelOverrides` の削除を含む）は `openai-codex` に反映されず、次の起動で解消する（他の model-sync 対象 Provider と同じ性質）。

## 失敗時の扱い

| 状況 | 扱い |
| --- | --- |
| endpoint 取得型の endpoint取得失敗（HTTPエラー・タイムアウト・JSONパース失敗・フィルタ後に0件） | その Provider の登録をスキップする。キャッシュと前回の同期で登録した内容がある場合はそれを維持する |
| models.dev の取得失敗（または鋳型コピー型の対象 Provider が models.dev に無い） | endpoint 取得型は同期を続行し、メタデータは endpoint・期限内または最後に取得したmodels.devキャッシュ・既定値の順で補完する。鋳型コピー型は失敗扱いとし、登録をスキップして既存状態と前回キャッシュを維持する |
| キャッシュの読み取り・検証失敗 | キャッシュを無いものとして扱い、バックグラウンド同期を開始する |
| キャッシュの書き込み失敗 | 同期済みの登録は維持する。`/model-sync` の結果に注意行を出す |
| models.json の読み取り失敗 | 同期を続行する。endpoint 取得型のカスタムモデルの保護（上表1行目）は適用されず、`/model-sync` の結果に注意行を出す |

## キャッシュ

キャッシュは pi の agent directory にある `model-sync-cache.json` に保存する。キャッシュファイルには、endpoint 取得型の Providerごとの endpoint から抽出したモデル一覧・その endpoint の baseUrl・取得時刻と、models.dev の Provider metadata・取得時刻だけを保存する。models.json、pi の既存定義、認証情報、最終的に登録したモデル定義は保存しない。

| 条件 | 動作 |
| --- | --- |
| キャッシュがあり、endpoint 取得型は Provider の baseUrl が現在のものと一致、鋳型コピー型は対象の models.dev データがある | キャッシュの内容を現在の pi定義（および endpoint 取得型は models.json）へ合成して直ちに登録する |
| 同期に必要な Provider endpoint（endpoint 取得型）と models.dev のキャッシュがあり、各取得時刻が12時間以内 | endpoint と models.dev へのネットワーク取得を行わない |
| 必要な Provider endpoint または models.dev のキャッシュが無い、または取得時刻が12時間より古い | 起動を待たせず、該当するendpoint と models.dev をバックグラウンドで更新する |
| `/model-sync` | 期限内のキャッシュがあっても endpoint と models.dev を取得して更新する |

Provider endpoint と models.dev はそれぞれの取得時刻で鮮度を判定する。更新に失敗したデータは上書きせず、次の起動で再試行する。models.dev の取得に成功しても認証済み Provider の対象エントリが欠けている場合（`models` がオブジェクトでないエントリは欠けているものとして扱う）は、取得できた Provider だけを前回キャッシュへ上書きマージし、models.dev の取得時刻は更新しない。キャッシュの書き込みは同じdirectory の一時ファイルを renameして原子的に行う。

## 表示

### 通常の同期（session_start起点）

| 状態 | 表示 |
| --- | --- |
| 期限切れ・未作成キャッシュのバックグラウンド更新中 | footer status（`model-sync` キー）に `model-sync: syncing…` を表示 |
| 期限内キャッシュの起動 | footer status を表示しない |
| 更新完了 | footer status を消す |
| 同期対象の Provider が全て失敗 | warning通知 `model-sync: all providers failed` |
| 一部失敗・成功 | 通知しない |

footer status は TUI / RPCモードのときだけ表示する。

### `/model-sync` コマンド

キャッシュ鮮度にかかわらずネットワーク同期を実行して完了を待ち、Providerごとに1行ずつ通知する。

| 状態 | 行 |
| --- | --- |
| 成功 | `✓ <provider>: <モデル数> models (<新規数> new)` |
| 未認証でスキップ | `- <provider>: no auth` |
| 失敗 | `✗ <provider>: <エラーメッセージ>` |
| models.json またはキャッシュ書き込み失敗 | 冒頭に `! <対象>: <エラーメッセージ>` |

成功行の `<新規数>` は、endpoint 取得型では前回の登録状態（`ctx.modelRegistry.getAll()` の既存定義）に無かった remote モデル数、鋳型コピー型では既存モデル定義（コピーモデルを除く）を基準に今回登録リストへ追加した総追加数を表す。

## セッション中の models.json編集

同期は各セッション開始時の models.json の内容でリストを合成する。セッション中に models.json を編集しても、`/model-sync` の再実行か pi の再起動まで、同期済みProvider の一覧には反映されない。
