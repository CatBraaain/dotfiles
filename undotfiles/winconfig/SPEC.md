# winconfig SPEC

`undotfiles/winconfig/` は、Windowsの構成(レジストリ・スケジュールタスク・PowerShellスクリプト)を宣言的定義から適用(apply)・解除(revert)する構成を管理する。定義正本 `definitions.yaml` と `actions.yaml`、実行器 `engine.ts` からなり、実行ランタイムはbunである。適用は、定義から生成したPowerShellスクリプトを1プロセスで逐次実行する。

## 用語

- タスク: 定義の1単位。グループ名とタスク名で識別し、`apply`と`revert`の2方向の操作を持つ
- ActionMode: タスクごとの実行指定。`apply` / `revert` / `skip`
- スコープ: 操作の適用単位。`user`(現在のユーザー) / `machine`(システム全体。管理者権限が必要)
- 存在指定: 目標状態を表す文字列。`<Exist>` / `<NotExist>` / `<NotChange>`。実行結果の分類とは別である
- raw本文: スクリプト定義の`apply`または`revert`に書かれたPowerShell本文
- タスク結果: `success`(成功) / `failed`(失敗) / `skipped`(スキップ)の3分類

## コマンド

```
bun undotfiles/winconfig/engine.ts [revert] [--scope user|machine] [--print]
```

| 条件 | 動作 |
| --- | --- |
| 引数なし | Actionsのモードどおりに、スコープ`user`の操作だけを実行する |
| `revert` | Actionsの`apply`を`revert`へ、`revert`を`apply`へ反転して実行する |
| `--scope user` / `--scope machine` | 実行するスコープ。省略時は `user`。選択規則は「スコープ」の節に従う |
| `--print` | Actions選択・`skip`・`revert`反転・スコープ選択に従って生成したPowerShellスクリプトを、実行せずBOMなしで標準出力へ出力する。PowerShellの検索・起動は行わない |

未知の引数、および`--scope`の値が無い・`user` / `machine`以外の場合は、外部コマンドを検索・起動する前に終了コード1になる。

- CLIは引数を検証した後、`--print` なしの実行をWindowsでのみ受け付ける。Windows以外では実行前に終了コード1で止める
- 実行は生成スクリプトをUTF-8 BOM付きの一時ファイルへ書き出し、`pwsh`(無ければ`powershell`)の`-NoProfile` `-ExecutionPolicy Bypass` `-File`へ渡す。一時ファイルは子プロセス終了・起動失敗の後に削除する。PowerShellが見つからない場合は終了コード1で止める
- 実行は呼び出し元の権限で行い、昇格はしない。`--scope machine`と、`HKCU`の`Policies`配下など管理者権限が要る書き込みを含む`--scope user`は、呼び出し側で昇格して起動する
- 終了コードはPowerShellの終了コードを引き継ぐ(失敗1件以上で1)。定義・Actionsの検証エラーも終了コード1

## 定義 definitions.yaml

以下の YAML は記法説明で、`<...>` は値そのものではなく項目のヘルプを表す（存在指定の `<Exist>` などは実際の値）。省略値の記載がない項目は必須。

```yaml
Definitions:
  <グループ名>:
    <タスク名>:
      description: <説明（文字列）。人向けで、生成スクリプトには出ない>
      registries: <レジストリ操作のリスト。省略時 []。形式は下記>
      scheduled_tasks: <スケジュールタスク操作のリスト。省略時 []。形式は下記>
      script: <apply・revert の PowerShell本文と scope。省略時は両方向とも空本文で scope は user。形式は下記>
```

すべての層で、ここに挙げないキーは検証エラーになる。サービス定義(`services`)には対応しない。

### registries

```yaml
registries:
  - path: <レジストリキーパス。HKCU / HKLM で始める>
    old_existence: <revert時のキー目標。下記の存在指定。省略時 <Exist>>
    new_existence: <apply時のキー目標。下記の存在指定。省略時 <Exist>>
    entries:
      - name: <値の名前。(default) はキーの既定値>
        type: <String / ExpandString / Binary / DWord / MultiString / QWord>
        old_value: <revert時の値目標（文字列）。<NotExist> は削除、それ以外は設定>
        new_value: <apply時の値目標（文字列）。<NotExist> は削除、それ以外は設定>
```

`entries` はキー配下の値の操作リストで、省略時は `[]`。`path` は `HKEY_CURRENT_USER\` や `HKCU:\`、`Registry::` 付きも正規化して受け付ける。ルートは正規化後に `HKCU` か `HKLM` のみで、`HKCR` / `HKU` / `HKCC` は検証エラーになる。

存在指定と扱い:

| 値 | 意味 |
| --- | --- |
| `<Exist>` | キーが存在する状態。無ければ作成し、あれば維持する |
| `<NotExist>` | キーが削除済みの状態。存在すれば削除する |
| `<NotChange>` | キー自体を操作しない。エントリの操作は指定に従う |

- `old_existence`の`<Exist>`は既定値なので省略できる。明記するのは`<NotExist>`のときだけ
- エントリの `<NotChange>` は文字列として設定され、キーの存在指定とは意味が異なる
- エントリの値は YAML上で文字列として書く（`"0"` など）。`Binary` は `"80 75 5 6"` のようにバイト列をスペース区切りで書く
- エントリの値にはレジストリへ設定される最終値をそのまま書く。PowerShell文字列への埋め込み時に必要なエスケープ(`"`・`$`・バックネット)はエンジンが行う

パスはPowerShellのワイルドカード(`*`・`?`・`[`・`]`)として解釈せず、文字どおりのキー名として解決する。`HKLM\Software\Classes\*` の `*` は名前が `*` のキー(すべてのファイル種別)を指す。レジストリ操作は、操作時点でのキー・値の状態に応じて結果判定される。

### scheduled_tasks

```yaml
scheduled_tasks:
  - full_path: <タスクのフルパス（ルートフォルダは \）>
    old_state: <revert時の状態。Enabled / Disabled>
    new_state: <apply時の状態。Enabled / Disabled>
    scope: <user / machine。省略時 user>
```

既存タスクの有効・無効だけを切り替える。存在しないタスクは失敗(対象未存在)になり、新規作成はしない。

### script

```yaml
script:
  scope: <user / machine。省略時 user>
  apply: |-
    <apply時の PowerShell本文（文字列）。省略時は空本文で操作なし>
  revert: |-
    <revert時の PowerShell本文（文字列）。省略時は空本文で操作なし>
```

- 本文の終了通知は`return`または`throw`である。`return`はタスク内の実行を終え、そこまでの操作結果で判定する。`throw`は失敗を通知する
- 本文の通常出力はタスク結果行の前に出力される。出力に`<PermissionDenied>`などの文字列が含まれても、それだけでは失敗と判定しない
- 定義の`Security > DisableSmartAppControl`の`script`は、`apply`・`revert`の両方向で`CiTool --refresh --json`の標準出力を破棄する

## actions.yaml

```yaml
Actions:
  <グループ名>:
    <タスク名>: <実行モード。apply / revert / skip>
```

| 条件 | 動作 |
| --- | --- |
| モードが`apply` / `revert` | その方向でタスクを実行する(`revert`実行時は反転) |
| モードが`skip`、または定義に存在するタスクがActionsに無い（グループ未指定を含む） | `skip`として実行しない。`Skipped: <group> > <task>[skip]`を出力する |
| Actionsが定義に無いタスクを参照している | 検証エラーとし、実行前に終了コード1で止める(定義とActionsの乖離を防止する) |

未指定Actionの`skip`補完は、[元CLIの設定ロード処理](https://github.com/CatBraaain/winconfig/blob/bdcf66eafeb63d5e39af513f5261a1be4d9d9844/src/config.ts#L68-L95)に準拠する。通知の出力形式は「結果の集約と表示」に従う。

## スコープ

`--scope`は、実行する操作の範囲を`user` / `machine`から選ぶ。スコープはこの指定だけから決まる。

| 操作 | 属するスコープ |
| --- | --- |
| レジストリ(`path`のルートが`HKCU`) | `user` |
| レジストリ(`path`のルートが`HKLM`) | `machine` |
| `script` | `scope`の値。省略時は`user` |
| `scheduled_tasks`の各項目 | 項目の`scope`の値。省略時は`user` |

- 選んだスコープに一致する操作だけを残し、残った操作だけでタスクを生成する。タスク内の操作順と生成形式はスコープによらない
- 選んだスコープに操作が1件も無いタスクは実行しない。Actionsの`skip`と同じ `Skipped: <group> > <task>[skip]` を出力する。`skip`と重なったときも通知は1回だけである
- `revert`の反転は、選んだスコープに残った操作にだけ効く

## 生成されるPowerShell

- スクリプトは先頭に`$ErrorActionPreference = 'Stop'`とヘルパー関数定義を置き、タスク定義順に各タスクを逐次実行し、最後に集計行と終了コードを出力する
- 各タスクは3行のコメントバナー(タイトル行`# <group> > <task> - [<mode>]`を同文字幅のハイフン行で挟む)と空行1行の後に、`Invoke-WinconfigTask`呼び出しが続く
- タスク内の操作順は、各レジストリのキー → エントリ、次に`scheduled_tasks`、最後にraw本文である
- `apply`は`new_*`側、`revert`は`old_*`側の宣言から操作を生成する
- 1タスクの失敗で他のタスクを止めず、実行対象を全件実行する

### 操作結果の判定

| 条件 | 結果 |
| --- | --- |
| 削除対象が既に存在しない | success(削除済み) |
| 変更・作成対象のキーやタスクが存在しない | failed(対象未存在) |
| 権限を拒否される | failed(権限不足。管理者権限が必要) |
| 通常のPowerShellエラー | failed(エラーの理由) |
| 同じ値・状態が既に設定されている | success(実際の変更の有無を成功条件にしない) |
| 選択後に残った操作が無い(片方向だけのraw本文を逆方向で実行した場合など)、または`<NotChange>`のみ | skipped |
| 上記のいずれにも該当せず操作が完了する | success |

失敗条件は成功条件より優先し、タスク内で最初の失敗が起きた時点で残りの操作を止める。実行済みの変更は戻さない。

### 結果の集約と表示

| 条件 | タスク結果 | 表示 |
| --- | --- | --- |
| 1つ以上の操作が失敗 | `failed` | `TaskError: <group> > <task>[<mode>] - <最初の失敗理由>` |
| 失敗がなく成功した操作が1つ以上ある | `success` | `Success: <group> > <task>[<mode>]`(理由は出さない) |
| 失敗も成功もなく、選択後に残った操作が無いか、空または`<NotChange>`のみ | `skipped` | `Skipped: <group> > <task>[<mode>] - <理由>` |

全タスクの出力後、標準エラーへ次の順で出力する。

1. 空行1行
2. `─`（U+2500）40文字の区切り行
3. `Summary: success=<n> failed=<n> skipped=<n>`の集計行

集計行と区切り行には時刻を付けない。`<n>`は各分類のタスク件数で、3件数の合計は実行タスク数に等しい。失敗1件以上で終了コード1、それ以外は0である。

選択通知・タスク結果は、ローカル時刻の`HH:mm:ss.SSS | `を先頭に付け、標準エラーへ出力する。`--print`の標準出力は生成したPowerShellスクリプトだけである。

標準エラーがTTYであり、環境変数`NO_COLOR`が未定義の場合だけ、次のANSI色で着色する。`NO_COLOR`が空文字でも定義されていれば無着色とする。

| ラベル | 色 | ANSIコード |
| --- | --- | --- |
| `TaskError` | 赤 | `31` |
| `Success` | 緑 | `32` |
| `Skipped` | 黄 | `33` |

選択通知・タスク結果の着色範囲はラベル文字列（コロンを除く）と、存在する場合の理由だけとする。理由はモード直後の「半角空白・ハイフン・半角空白」の区切りより後を指す。着色した各部分の直後にANSIリセット`0`を出力する。時刻、タスク名、モード、区切りは無着色とする。

集計行は、上記の着色条件を満たし、かつ失敗件数が1件以上の場合だけ、`failed=`の数値部分を赤（ANSIコード`31`）にし、その直後にANSIリセット`0`を出力する。失敗件数0の数値、`success`・`skipped`の数値、集計行内のすべてのラベルと区切り行は無着色とする。

選択通知・タスク結果のラベル・着色範囲は[元CLIの結果表示](https://github.com/CatBraaain/winconfig/blob/bdcf66eafeb63d5e39af513f5261a1be4d9d9844/src/engine.ts#L30-L108)、出力先・時刻形式は[元CLIのロガー](https://github.com/CatBraaain/winconfig/blob/bdcf66eafeb63d5e39af513f5261a1be4d9d9844/src/cli.ts#L10-L41)に準拠する。集計表示は本節で定める。

## 検証

- `engine.test.ts`がロード・検証・モード解決・スクリプト生成を自動テストする(Windows外で実行可)。実行は `cd undotfiles/winconfig && bun test`
- 型検証はリポジトリルートの`bunx tsc --noEmit`で行う
