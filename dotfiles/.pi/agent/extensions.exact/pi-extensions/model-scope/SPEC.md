# model-scope拡張機能Spec

pi の対話モードのセッション開始時に、利用可能なモデルから各ファミリーの最新だけを `settings.json` の `enabledModels` へ反映する拡張機能。反映先は次回起動のモデルスコープ（バナー・Ctrl+P・`/model` 補完）である。この仕様は、利用者と実装・保守担当者に向け、起動条件・対象モデルの選択・`settings.json` の更新規則と既知の限界を定める。本文で指定しない実現方法は実装に委ねる。

## 起動条件

`session_start` の時点で `ctx.hasUI` が真のときだけ動く。`reason` は問わない。`ctx.hasUI` が偽のときは何もしない。

## 選択の対象

pool は `ctx.modelRegistry.getAvailable()` の返り値のうち、プロバイダーが `zai` または `openai-codex` のモデルとする。これ以外のプロバイダー（`commandcode`・`openrouter`・`openai` など）のモデルは照合前に除外する。モデル ID は最後の `/` より後（basename）で照合する（例: `z-ai/glm-5.3-flash` → `glm-5.3-flash`）。

### ファミリー

ファミリーは次の順で定義する。正規表現は basename に完全一致させる。

| ファミリー | 正規表現 |
| --- | --- |
| `glm` | `^glm-\d+(?:\.\d+)?$` |
| `glm-flash` | `^glm-\d+(?:\.\d+)?-flash$` |
| `gpt-luna` | `^gpt-\d+(?:\.\d+)?-luna$` |
| `gpt-terra` | `^gpt-\d+(?:\.\d+)?-terra$` |
| `gpt-sol` | `^gpt-\d+(?:\.\d+)?-sol$` |
| `gpt-astra` | `^gpt-\d+(?:\.\d+)?-astra$` |

`-turbo`・`-highspeed` などの接尾辞を持つモデルはどのファミリーにも属さない。`gpt-5.6-luna` と `gpt-6-luna` は同じファミリーに属する。

### 選択

ファミリーごとに、プロバイダーごとの最新1件を選ぶ。最新はバージョン (major, minor) が最大のものとする。バージョンは数値として比較し、`gpt-6.2-astra` > `gpt-6-astra`、`glm-5.4` > `glm-5.3`、`glm-5.10` > `glm-5.9` となる。同じファミリーを複数プロバイダーが持つ場合は、限定後の pool に対してプロバイダーごとに1件ずつ選び、プロバイダーをまたいで絞らない。

### 並び順

選択結果は、ファミリーは定義順、同じファミリー内ではプロバイダー名の昇順に並べる。

### 選択結果が空のとき

pool が空、または選択結果が空のときは何もしない。現在の `enabledModels` を維持する。

## settings.json の更新

`settings.json` は pi の agent directory（`getAgentDir()`）直下にある。現在の `enabledModels` が新規配列と deepEqual なら書かない。違うときだけ、ファイルを読み、`enabledModels` だけを差し替え、他のキーとキー順を維持して `JSON.stringify(obj, null, 2)` で書く。書き込みは一時ファイル + rename で原子的に行う。

ファイルが無い・JSON として解析できない・ルートが JSON object でない・`enabledModels` が文字列配列でない場合は書かずに stderr へ `[model-scope]` 接頭の1行を出す。どんな失敗もセッションへ例外を出さない。

## 既知の限界

- 新モデルの反映は次回 `session_start` 以降になる。
- 手動の `/scoped-models` は次回起動で上書きされる。
- pi が同じセッションで `enabledModels` を保存した場合は pi の値が勝つが、次回起動で復帰する。
- 起動時の初期モデルは、保存済みの既定モデルがスコープ外なら一覧の先頭になる。
