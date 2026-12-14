# dotfilesマネージャspec

`dotfiles/` ツリーから `dist/` ツリーを生成し、dist の内容を home へ差分適用し、その前後でフックを実行するシステムの観測可能な振る舞いを定める。chezmoi を用いない構成における正本であり、読者はこの spec だけを読んで要件を go/no-goするユーザーと、実装・テストの担当者。

- 経路表記: 本文のパスは、build側はリポジトリルートからの相対パス、差分検知と適用側は home相対パスとする。
- 用語: home は展開先ディレクトリ（既定は `~`）。適用は dist の内容に home を一致させる処理。差分は dist と home の不一致。フックはライフサイクルの特定のポイントで実行されるリポジトリ内スクリプト。
- dist は home と同じ相対構造を持つ。`.exact`・`.executable`・`.symlink` および §フックシステム の宣言ファイルは dist上の名前のまま残り、差分検知・適用時に解釈される。置換sidecar は build時に完成形へ変換され、dist から取り除かれる。`.ignore` で終わるエントリは build時に dist へコピーされない。
- chezmoi命名（`dot_`・`exact_`・`executable_`・`symlink_` の source名変換）は存在せず、dist に chezmoi の設定ファイル・state も現れない。

## ライフサイクル

`just apply` は次の順でステージを実行する。各ステージの失敗は終了コード非0 で終了し、後続のステージを実行しない。

```mermaid
flowchart LR
  A[build: dist 生成<br>パス対応・外部取得・merge・置換 sidecar・ローカルフック・lnk 宣言の変換] --> B[差分検知]
  B --> D[適用]
  D --> E[apply スクリプト]
```

buildステージは、内部で次の順に処理する。

1. dist再構築（コピー時にパス対応表を反映）
2. パス対応表の再適用（入力設定とフックの配置を確定）
3. ローカルフックを一度収集（名前・配置フォルダ・検出時の内容を保存）
4. buildデータのマシン固有マージ
5. 外部取得
6. merge変換
7. 置換sidecar
8. 保存済みローカルフックの実行
9. lnk 宣言の変換

フック完了後は先行する処理を再実行しない。完成済みdist が、そのまま差分検知の入力になる。パス対応表・buildデータのマシン固有マージ・外部取得・merge変換・置換sidecar が失敗した場合は、フックを実行せずbuild を異常終了する。

## 特殊なファイル・ディレクトリ名

`dotfiles/` に配置する名前から、処理の概要と詳細仕様を引くための一覧。`[修飾]` は省略するか、OS 修飾（`linux-`・`windows-`・`macos-`）または `machine-` のどちらか1つを書く。`<ext>` は `json`・`yaml`・`toml`・`ini` のいずれか。

| 名前 | 処理の概要 | 詳細 |
| --- | --- | --- |
| `<name>.<os>.<extension>` | 対象 OS でだけ `<name>.<extension>` にしてコピーする | [dist再構築](#build-dist再構築) |
| `<name>.ignore` | ファイルやディレクトリを dist へのコピーから除外する | [dist再構築](#build-dist再構築) |
| `remap.data.md` | OS ごとにパスの配置先や除外を指定する | [パス対応表](#build-パス対応表) |
| `external.[修飾]data.yaml` | GitHub から取得する内容と、OS・マシンごとの上書きを指定する | [外部取得](#build-外部取得) |
| `<name>.[修飾]merge.<ext>` | `<name>.<ext>` にマージする。`<name>.data.machine-merge.yaml` は外部取得前に `<name>.data.yaml` へ、それ以外は外部取得後に処理する | [buildデータのマージ](#build-buildデータのマシン固有マージ)・[merge変換](#build-merge変換) |
| `<name>.[修飾]merge-existing.<ext>` | 対応する home ファイルがある場合だけマージする | [merge変換](#build-merge変換) |
| `<name>.replace.yaml` | home の `<name>` の内容（ファイルがなければ空文字列）に正規表現置換を適用し、結果を dist に書き出す | [置換sidecar](#build-置換sidecar) |
| `<name>.[修飾]build.ts`、`<name>.[修飾]postbuild.ts` | build 中に dist 内でフックを実行する | [ローカルフック](#build-ローカルフック)・[フックの命名](#フックシステム) |
| `<name>.lnk` | Windows では YAML 宣言をショートカットに変換し、Linux・macOS では宣言を除去する | [lnk 宣言の変換](#build-lnk-宣言の変換) |
| `<name>.exact/` | `.exact` を除いた名前で配置し、対応する home ディレクトリの直下にある余剰項目を削除する | [`.exact` の解釈](#exact-の解釈) |
| `<name>.executable` | Linux・macOS では接尾辞を除いた名前で配置し、所有者の実行権を付ける | [`.executable` の解釈](#executable-の解釈) |
| `<name>.symlink` | `.symlink` を除いた名前で、ファイル内容をリンク先とするシンボリックリンクを作る | [`.symlink` の解釈](#symlink-の解釈) |
| `*.data.*`、`*.data`、`.build*` | 差分検知・適用・管理一覧から除外する。ディレクトリは配下ごと除外する | [差分検知](#差分検知) |
| `<name>.[修飾]apply.ts`、`<name>.[修飾]postapply.ts` | home への適用後にフックを実行する | [applyスクリプト](#applyスクリプト)・[フックの命名](#フックシステム) |

## コマンド

| コマンド | 結果 |
| --- | --- |
| `just apply` | 差分を表示し、確認せずに適用と applyスクリプトの実行へ進む |
| `just apply --ask` | 差分を表示し、確認プロンプトへの `y` の回答があったときだけ適用と applyスクリプトの実行へ進む |
| `just diff` / `just apply --dry-run` | build 後に差分を表示する。確認、home の更新、applyスクリプトの実行は行わない |
| `just managed` | build を実行し、適用対象エントリの home相対パス一覧を表示する。home を変更しない |

各 `just` レシピは対応する `bun dotfiles-manager <apply|diff|managed>` を呼び、`apply` はオプションを内部CLI へ渡す。`bun` はディレクトリパスを `package.json` の `main` で解決するため、エントリファイル名を明示せずに呼べる。内部CLI は引数の検証、依存準備、build の順に実行する。いずれかに失敗すると後続処理を実行せず非0 で終了する。引数なし、不明なサブコマンド、余分な引数の場合は使用方法を表示する。`--ask`、`--dry-run`、`--yes` は `apply` 専用とする。`--ask` と `--dry-run` を併用した場合は不正な引数として扱う。`--yes` は既定の動作を変えない互換オプションである。

依存準備では、`dotfiles-manager/node_modules/` があり、`dotfiles-manager/package.json` と `dotfiles-manager/bun.lock` の内容が前回のインストール成功時と一致する場合、インストールを省略する。それ以外の場合は、以前の成功記録を無効にし、`dotfiles-manager/node_modules/` があれば取り除いてから、`dotfiles-manager/` で `bun install --frozen-lockfile` を実行する。Bun のグローバルキャッシュは再利用する。依存の読み込みは準備の後に行う。インストールが成功したときだけ今回の内容を記録し、失敗時はエラーを stderr に表示する。

内部CLI の `apply` は、`--dry-run` を指定しない場合、適用ステージの差分検知の所要時間と §差分表示 に従う差分を表示する。`--ask` では適用予定の追加・変更・種別不一致・削除のうち0でない件数に続けて `Apply? [y/N]` を stdout に表示し、標準入力から 1行を読む。回答の前後の空白を除いた値が大文字小文字を問わず `y` のときだけ、適用と applyスクリプトの実行へ進む。`y` 以外の回答、または標準入力が回答の前に終端に達したときは `apply aborted` を表示し、home を変更せずapplyスクリプトを実行せず、終了コード0 で終了する。`apply --dry-run` は適用ステージの代わりに diffステージを実行する。

### apply のログ

内部CLI の `apply` は、build の開始時に `Build` と `Steps` の見出しを表示する。各工程の完了時に工程名と所要時間を実行順に1行ずつ表示する。工程名は `rebuild dist`、`path map`、`externals`、`merge`、`replace` とする。buildフックを実行するときは、その行を `Hooks` の見出しの下にまとめる。

適用ステージの開始時に `Apply` と表示する。ファイル適用が成功したときは、変更がなければ `No managed file changes`、変更があれば追加・変更・削除のうち0でない件数を表示する。適用対象外の余剰件数は表示しない。applyフックを実行するときは、その行を `Hooks` の見出しの下にまとめる。

| 対象 | 成功時 | 失敗時 |
| --- | --- | --- |
| フック | 完了時に所要時間を表示する。出力がなければ短縮名と同じ行に表示し、出力があればフック名の下に `complete` とともに表示する | dist 内の宣言ファイルの絶対パス、`Failed` と所要時間を表示する。エラー本文は stderr に残す |
| Build / Apply | `✓ Build complete` / `✓ Apply complete` と所要時間を表示する | `✗ Build failed` / `✗ Apply failed` と所要時間を表示する |
| コマンド全体 | `✓ Done` と所要時間を表示する | `✗ Failed` と所要時間を表示する |

フックの短縮名は、ファイル名から `build`・`apply`・`postbuild`・`postapply` の種別と拡張子を除いた名前を基準にする。修飾がある場合は `.machine` のように末尾に残す。同一ステージのフックを区別するため、必要な場合は親ディレクトリを添える。短縮名で区別できない場合は dist相対パスを使う。

フックの stdout と stderr は、それぞれ元の出力先に、短縮名を見出しとして本文の全行をその下に字下げして表示する。改行を受けた行はフックの完了を待たずに表示し、最後の行に改行がなければストリームの終了時に補う。空行と本文の字下げは保つ。完了行は stdout に表示する。本文と字下げした完了行は、別のフックに切り替わったときに見出しを表示してから続ける。stdout と stderr が同じ出力先と判定できない場合は、出力先ごとにも必要な見出しを表示する。

### diff / managed のログ

内部CLI の `diff` / `managed` では、build の開始に `[build] Started`、成功時に `[build] Complete (<秒>s)`、失敗時に `[build] Failed (<秒>s)` を stdout に表示する。実行する各buildフックの開始には `  [<path>] Started`、成功時には `  [<path>] ✓ Complete (<秒>s)`、失敗時には `  [<path>] ✗ Failed (<秒>s)` を表示する。`<path>` はフックの dist相対パスであり、フック行の先頭には半角スペースを 2個置く。build の各フェーズの完了時には `  [build] <フェーズ> (<秒>s)` をフック行と同じインデントで表示する。`<フェーズ>` は dist再構築の `rebuild dist`、パス対応表の `path map`、buildデータのマシン固有マージと外部取得の `externals`、merge変換の `merge`、置換sidecar の `replace` であり、行は実行順に現れる。フック自身の stdout / stderr は §フックシステム の出力規則に従う。

diff / managedステージは開始時に `stage <name> start`、成功または失敗時に `stage <name> <success|failure> (<秒>s)` を表示する。最後に `command <name> <success|failure> (<秒>s)` をコマンド開始からの経過秒数とともに stdout に表示する。`apply --dry-run` の差分ステージも同じ形式とする。

内部CLI の経過時間はそれぞれの開始から数え、小数第2位までの秒数で表示する。適用ステージと `apply` 全体の経過時間には、確認プロンプトの表示から回答または標準入力の終端を受け取るまでの時間を含めない。ログは差分表示や `managed` のパス一覧と同じ stdout に現れる。失敗時のエラー表示先は stderr とする。不正な引数では build 前に非0で終了し、経過時間ログを表示しない。

内部CLI はロックを取得せず、同一workspace・home の同時実行を排他しない。依存準備は同一 workspace での単独実行を前提とする。`src/build.ts`、export関数、`src/diff.ts` と `src/apply.ts` の直接CLI、単独フック、手動Git も同様に排他しない。

例えば `diff` が成功した場合のログは次の形式になる（差分表示は省略）。

```text
[build] Started
  [build] rebuild dist (0.31s)
  [build] path map (0.01s)
  [build] externals (0.02s)
  [build] merge (0.00s)
  [build] replace (0.00s)
  [.config/foo.build.ts] Started
  [.config/foo.build.ts] Compiling...
  [.config/foo.build.ts] ✓ Complete (0.42s)
[build] Complete (1.20s)
stage diff start
stage diff success (0.08s)
command diff success (1.28s)
```

`bun dotfiles-manager/src/diff.ts [--managed] [--json] [distRoot] [homeRoot]` は build を行わない。引数を省略したときは `dist` と `~` を使う。`--managed` は管理対象の一覧を表示し、`--json` より優先する。それ以外では dist と home を比較する。`--json` は `changed`、`typeMismatches`、`added`、`removedExact`、`removedIgnored` の各分類についてhome相対パスの配列を 2スペースインデントの JSON と末尾改行で出力する。`unchanged` は JSON に含めない。通常の表示は §差分表示 に従う。

`managed` と `--managed` の一覧は、§差分検知 のパス対応と除外規則に従い、管理対象の home相対パスを UTF-16 コード単位の昇順で 1行ずつ表示する。home に対応する項目がなくても、dist の項目とその配下は一覧に含める。種別が異なる場合はその項目だけを表示し、配下は走査しない。一覧の取得ではファイルの内容やリンク先を読み取らず、実行権を比較しない。home 側だけにある項目は列挙しない。管理対象のパスや種別の判定に必要な走査に失敗した場合は、一覧を出力せずエラーにする。

`bun dotfiles-manager/src/apply.ts [--dry-run] [--yes] <distRoot> <homeRoot> [--json]` は build を行わず、指定したdist と home の差分を検知して適用する。`--dry-run` は差分を表示するだけで、home の更新と applyスクリプトの実行を行わない。`--dry-run --json` は `src/diff.ts --json` と同じ分類を出力する。`--json` を単独で指定した通常適用の出力は変わらない。通常適用は差分検知に `diff: <内訳> (<秒>s)`、適用に `apply: <内訳> (<秒>s)`、applyスクリプトの実行に `apply scripts: <数> scripts (<秒>s)` を表示し、`<秒>s` は各処理の開始からの経過秒数である。通常適用は内部CLI の `apply --ask` と同じ確認を行う。`--yes` を指定すると確認せずに適用する。

`src/diff.ts` と `src/apply.ts` の直接CLI は成功時に終了コード0 を返す。必須引数がないとき、位置引数が多すぎるとき（`src/diff.ts`）、dist または home がディレクトリでないとき、または処理に失敗したときは、エラーを stderr に表示して非0 で終了する。

## build: dist再構築

dist を削除し、`dotfiles/` をコピーして作り直す。名前が `.ignore` で終わるファイルやディレクトリは、その配下ごと dist へコピーしない。前回実行で dist にあった内容は残らない。コピーは各フォルダの `remap.data.md` を読みながら行い、現行OS の `-` の key は配下ごとコピーせず、移動先が定まったkey は移動先へ直接配置する（§build: パス対応表）。

`dotfiles/` の通常ファイル `<name>.<os>.<extension>` は、最後の拡張子の直前が `linux`、`windows`、`macos` のいずれかなら、その OS でだけコピーする。たとえば `config.windows.json` は Windows 向けの `config.json` になる。

コピー時の `remap.data.md` は元のファイル名で照合し、移動先を指定した場合はその名前で配置する。同じソースフォルダに共通ファイルと対象 OS の専用ファイルがあり、どちらも移動先を指定せず同じ名前にコピーする場合は、専用ファイルを使う。専用ファイルを除外または別パスに配置する場合は、共通ファイルを使う。明示的な移動先が専用ファイルの既定のコピー先と同じ場合は、明示した配置を優先する。パス対応表の再適用では、サフィックスを除いた後の dist のパスを照合する。たとえば `config.json` を除外する行は、専用ファイルからできた `config.json` も除外する。

`dotfiles/` の `.symlink` 宣言（通常ファイル）を dist へコピーするとき、リンク先の区切り文字を対象 OS に揃えて書き出す。コピー元・先ともに、§差分検知 の対応関係で symlink に対応し、親ディレクトリも含めて同節の除外規則に該当しない相対パスを対象とする。宣言内の `/` と `\` はどちらも区切り文字として扱い、Windows 向けは `\`、Linux・macOS 向けは `/` に揃える。元ファイルと区切り文字以外の内容はそのまま保つ。この規則は再構築時のコピーに適用し、後続の工程で生成・編集された宣言は書き直さない。

## build: ローカルフック

`dotfiles/` 以下に、§フックシステム の build宣言に一致する通常ファイルを置くと、ローカルフックとして扱う。通常フックと postフックがあり、1フォルダにそれぞれ複数置ける。ローカルフックは、外部取得・merge・置換sidecar が完了したdist の内容を観測し、対応するdistフォルダ以下の完成エントリを生成・変更・移動・削除できる。処理済みの merge / replace sidecar は消費済みである。生成物の配置はフック自身が決め、生成したエントリや `remap.data.md` への自動の後段パス変換は行わない。フックが生成したexternal / merge / replace の入力sidecar を同じbuild で処理する構成はサポートしない。

各フックを独立した bun プロセスとして直接実行する。拡張子の規則は §フックシステムに従う。フックは `import.meta.main` を判定して `main()` を実行するスクリプトであり、実行が完了してから次のフックへ進む。フックが変更したプロセスの cwd・環境変数・メモリ状態は、別のフックへ引き継がない。

- `cwd`: パス変換後のフック配置に対応するdist内のフォルダ
- 環境変数: §フックシステム のとおり `DOTFILES_DIST_DIR`・`DOTFILES_HOME_ROOT`・`DOTFILES_MANAGER_SRC` を受け取る
- フックは `cwd` のフォルダ以下を生成・変更・移動・削除の対象として使う。Bun実行時の `process.cwd()` はそのフォルダに解決され、`import.meta.dir` から自身の dist内コピー（実行用スナップショット）を参照できる

ローカルフックが `loadHookContext()` で取得する共有コンテキストの操作を以下に示す。

- `context.syncGithubMirror(repo)`: GitHub の `<owner>/<repo>` mirror を §build: 外部取得 の既定6時間・強制更新・pull失敗規則で同期し、読み取り用の絶対パスを返す。mirror同期方法は §build: 外部取得 と同じくWSL接続の自己解決を含む。GitAliasフックは Windows でこの method を使う
- `context.resolvePaths(path)`: `path` に `cwd` 相対のファイルパスを渡すと、対応するdist と home の絶対パスを `{ distPath, homePath }` で返す。home側は §差分検知 の対応関係を使い、親ディレクトリの `.exact`、末尾ファイルの `.executable` / `.symlink` を変換する。現在のファイルの有無にかかわらず解決し、ファイル内容の読み書きや symlink の実体追跡は行わない。`..` を含むパスは dist内に解決される場合に使える。絶対パス、dist外に解決されるパス、ファイルを指定しない空パスや末尾が `/`・`.`・`..` のパスはエラーになる。パスの解決はフックの生成・変更・移動・削除の対象範囲を広げない
- `context.transform(path, edit)`: `context.resolvePaths(path)` の `distPath` で解決される dist側ファイルの内容を読み、`edit` の返り値を書き戻す。`edit` は読み込んだ内容の文字列を受け取り、変換後の文字列を返す。読み込みと書き込みの両方で、内容が空文字列でないとき末尾の改行は1つに正規化される。dist側ファイルが存在しないときは何もせず、`edit` は呼ばれない。書き込みはフックの生成・変更の対象範囲に含まれる
- `context.merge(path, patch)`: `path` はフックの `cwd` からの相対ファイルパス。対応する dist フォルダ以下の既存の通常ファイルを [merge変換](#build-merge変換) の基底と同じ規則で読み、`patch` オブジェクトを対象形式の1レイヤーとして [パッチ適用](#パッチ適用) し、同じ canonical 形式で書き戻す。対象の拡張子（`.json`・`.yaml`・`.toml`・`.ini`）が形式を決める。パッチの値は対象形式で表せる値を使う。対象が存在しない場合や未対応の拡張子の場合はエラーになる
- `context.compileWithCache({ cliDir, buildPath, bytecode?, installDependencies? })`: build の通常・postフック向け。Bun で `cliDir` の `src/main.ts` から単体実行ファイルを作り、`buildPath` に書き出す。フック作者は、対応する dist フォルダ配下の絶対パスを両方に渡し、出力先は `cliDir` の外に置く。最終配置とソースの後始末はフック自身が行う。
  - コンパイルオプションは `--compile --compile-autoload-package-json` を既定とする。`bytecode` が `true` なら `--bytecode --format=esm` を加える。
  - キャッシュは dist の外に保存する。`cliDir` の末尾のディレクトリ名、実行 OS、Bun のバージョン、コンパイルオプション、`cliDir` 配下のファイルの相対パスと内容が一致し、保存済みバイナリがあれば、再コンパイルせずに `buildPath` にコピーする。フックがこの API を使う前に生成したキャッシュにも同じ一致条件を適用する。
  - コピーが `ENOENT` で失敗した場合だけ、フックが指定した `installDependencies`（`() => Promise<void>`）をコンパイル前に1回呼ぶ。依存のインストールに失敗した場合は、コンパイルせずに `compileWithCache` がそのエラーで拒否される。
  - 依存のインストールが成功した場合、または `installDependencies` を省略した場合は、キャッシュミス時に指定のオプションでコンパイルする。キャッシュを更新できた場合は、同じディレクトリ名・OS の古いエントリを削除する。キャッシュの更新や古いエントリの削除に失敗しても、生成済みの実行ファイルは使える。
  - 戻り値は `Promise<void>`。書き出しが完了したら成功し、`ENOENT` 以外のコピーエラーやコンパイルの失敗では拒否する。コンパイラが非ゼロで終了した場合は、拒否する前に `buildPath` の削除を試みる。
- `context.hasWslDistro()`: Windows の `wsl.exe --list --quiet` の出力から、ユーザー用のディストリビューションが1つ以上インストールされているかを `Promise<boolean>` で返す。Docker Desktop が内部で登録する `docker-desktop` および `docker-desktop-` で始まるものは数えない。`wsl.exe` が実行環境に存在しないとき、または非0 で終わったときは `false` を返す。その他の起動や出力の読み取りに失敗したとき、および5秒以内に終了しないときは拒否する

対応するdistフォルダ以下という生成・変更・移動・削除の範囲はフック作者が守る契約であり、システムはフックの操作先を検証したりサンドボックスで制限したりしない。フック自身は dist へそのまま残り、差分検知と適用の対象外である。

検出と順序:

1. パス対応表の再適用後・外部取得前に、`node_modules/` 以下を除きdist を再帰走査し、§フックシステム の build宣言に一致する通常ファイルの名前・配置フォルダ・内容を保存する。この 1回だけ検出し、外部取得や別フックが追加したbuildフックはその build で実行しない。外部取得が既存フックを上書きしても、保存した検出時のスクリプト内容を実行する。現行OS の対応表で削除される配下のフックは dist に存在しないため検出されない。
2. 収集時のフォルダ階層を使い、distルートから各フォルダで次の順に実行する。名前の比較は UTF-16コード単位の昇順とする。
   1. 直下の通常フックをファイル名順に実行する。
   2. 子フォルダをフォルダ名順にたどり、各子フォルダでこの3段階を再帰的に実行する。
   3. 直下の postフックをファイル名順に実行する。
3. 実行時に保存した配置フォルダがなくなっている場合、そのフックは実行しない。実行時点で配置フォルダが dist上に残っているフックだけを収集時に確定した順序で実行し、実行の要否はフックを置く場所の選択でフック作者が決める。

通常フックだけの構成では、親フォルダのフックを子孫より先に実行する従来の順序を保つ。ファイル名の prefix（`01-` など）は、同じフォルダの通常フック同士、または postフック同士の順序を制御する。

フックが終了コード非0 で終了した、シグナルで終了した、またはエラーが発生したとき、エラーメッセージにフックのパス変換後の dist相対パスを含めて異常終了する。フックの stdout と stderr は §フックシステム の出力規則で転送する。エラー発生後は後続のフックを実行しない。dist の rollback と staging による原子的な置換は行わない。

## build: lnk 宣言の変換

`dotfiles/` 以下の `<名前>.lnk` に、Windows ショートカットを1件ずつ UTF-8 の YAML で宣言できる。たとえば `dotfiles/tools/Editor.lnk` の親フォルダをパス対応表で `Desktop` に移した場合、出力は `dist/Desktop/Editor.lnk` となる。

宣言は次のキーを持つ1つの YAML マッピングとする。重複キーと未定義のキーはエラーとする。

| キー | 値 |
| --- | --- |
| `target` | 必須。文字列で、下記の規則に従うパス指定、またはプリセット `powershell` を指定する。プリセットは `PATH` 上の `pwsh.exe` を優先し、見つからない場合は `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe` を使う。 |
| `arguments` | 任意。起動引数を表す文字列。既定値は空文字列。 |
| `windowStyle` | 任意。`normal`（既定）または `minimized`。それぞれショートカットの `SW_SHOWNORMAL` または `SW_SHOWMINNOACTIVE` に対応する。 |

Windows 向けの build は、パス指定の `target` とすべての `arguments` に含まれる次の参照を展開する。参照は文字列の先頭にも途中にも書ける。展開した値は再展開しない。

- `%NAME%` は build プロセスの環境変数の値に置き換える。変数名の大文字小文字は区別しない。未定義の変数は宣言エラーとする。
- `${hybrid:~/path}` はホーム配下のファイルまたはディレクトリを表す。§Windows の WSL接続で選んだユーザーのホームに指定のパスが存在すれば UNC パスを使う。WSL 接続がない場合や WSL 側で存在を確認できない場合は、Windows のホームを起点とする絶対パスを使う。Windows 側での存在は要求しない。`~/` に続くパスは `/` 区切りで、空の要素、`.`、`..` を含めない。形式に合わない `hybrid` 参照は宣言エラーとする。

ショートカットには展開後の `target` と `arguments` を保存する。`target` がドライブ文字から始まる絶対パスと UNC パスのいずれでもない場合は宣言エラーとする。リンク先の実行ファイルの存在は要求しない。`arguments` は空白と引用符をそのまま保つ。

次の例では、Windows 版の AutoHotkey で `Main.ahk` を実行する。build 時に WSL 側に `Main.ahk` があればその UNC パスを、なければ Windows 側の絶対パスを引数に設定する。

```yaml
target: '%USERPROFILE%\scoop\shims\autohotkey.exe'
arguments: '"${hybrid:~/projects/ahkfiles/Main/Main.ahk}"'
```

全フックの実行後、dist 内の管理対象の通常ファイルで、拡張子が `.lnk`（大文字小文字を区別しない）のものを処理する。走査は §差分検知 の対象外規則に従う。処理対象と内容はこの時点の dist で決まる。フックが宣言と同じパスにバイナリ `.lnk` を書いた場合は、その出力を使う。[Windows Shell Link ヘッダー](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-shllink/c3376b21-0931-45e4-b2fc-a48ac0e60d15) の `HeaderSize` と `LinkCLSID` が規定値に一致するファイルはバイナリ `.lnk` として変換せず、その他は宣言として扱う。

| 対象 OS | 宣言の処理 |
| --- | --- |
| Windows | Windows ホストでショートカットを生成し、dist の宣言を同じパスで置き換える。リンク先や引数は build 中に実行しない。 |
| Linux / macOS | 宣言の内容は解析せず、dist から取り除く。 |

Windows 向けで宣言があり、実行ホストが Windows ではない、宣言が不正、同じ home パスを指す別の管理対象エントリがある、またはショートカットを生成できない場合は、宣言の dist 相対パスと原因を表示し、build を異常終了する。Windows の home パスの衝突は大文字小文字を区別しない。`dotfiles/` の元ファイルは変更しない。

## build: パス対応表

`dotfiles/` 以下の各フォルダに `remap.data.md` を置ける。各フォルダの `remap.data.md` の OS列は2度適用される。1回目は dist再構築のコピー時で、dist のルートから親フォルダを子フォルダより先に処理し、`-` の key はコピーせず、移動先が定まったkey は移動先へ直接配置する。2回目は dist再構築後・フック収集前に全表を再適用し、glob key を含む対応を反映して入力設定とフックの配置を確定する。コピー時に移動した key に対応するパスが dist に存在しなければ、再適用では何もしない。親の対応表がフォルダを移動したときは、移動後のフォルダで子の対応表を処理する。対応表のないフォルダは変更しない。すべてのパス対応表を終えてから buildデータのマシン固有マージ、外部取得、merge変換、置換sidecar を行う。パス対応自体はローカルフックではなく、フックの実行ログにも現れない。

表の列は `key | linux | windows | macos` の順とし、各行の `key` はその表を置いたフォルダからの相対パス、各OS列は次の結果を表す。

| セル | dist での結果 |
| --- | --- |
| 空欄 | 元のパスのまま残す |
| `-` | key に一致するエントリを配下ごと対象外にする。コピー時は配下ごとコピーせず、フック収集前の再適用では配下ごと削除する。`*`・`?`・`[]` を含むkey は glob として扱う |
| 相対パス | key のエントリを表の設置フォルダからの相対パスへ配置する。コピー時は移動先へ直接コピーし、フック収集前の再適用では移動先が存在するときに置き換える。key が存在しないときは何もしない |

削除を表の行順に行ってから移動を表の行順に行う。削除の照合では `.exact` ディレクトリの末尾を取り除いたパスと祖先の各パスを照合し、ファイル名の末尾は変換しない。移動先は絶対パスを指定できず、glob key に移動先を指定できない。移動先が dist の外に配置される指定と、dist 内のリンクを辿って dist の外へ配置される移動は、コピー時と再適用時のどちらでも build を異常終了する。dist の外の判定は、移動先と経路上のリンクを build を実行する OS のパス規則に従い解決した実配置先が distルートの内側にあるかで行う。列・区切り・行が不正な場合、key が空欄または重複する場合は build を異常終了する。`remap.data.md` は dist に残るが、差分検知と適用の対象外である。

たとえば Windows の `vscode` を `AppData/Roaming/Code/User` へ移す場合、その配下に配置されたローカルフックは移動先の `dist/AppData/Roaming/Code/User` で実行される。macOS で `vscode` を削除する場合、その配下のフックは dist に存在しないため実行されない。先行フックが別のフックの配置フォルダを削除・移動した場合のスキップ規則は §build: ローカルフック に従う。

## Windows の WSL接続

Windows で実行するbuild と内部CLI は、外部取得、GitAlias、lnk 宣言の `hybrid` 参照に使う WSL接続を解決する。ソースworkspace が `\\wsl.localhost\<distro>\...` または `\\wsl$\<distro>\...` 上ならその distro、それ以外なら WSL の既定distro を使う。選択したdistro の既定ユーザー名・HOME と既存Bun の実行パスを取得し、以降の Git、`run_after`、mirror読み取りへ同じdistro/user/HOME を固定して渡す。接続の解決と Bun bridge の確認は dist再構築より前に行う。

`wsl.exe` が実行環境に存在せず起動できないとき、および `wsl.exe` が存在してもディストリビューションが1つもインストールされていないとき（Docker Desktop が内部で登録する `docker-desktop` などは、ユーザー用のディストリビューションではないため数えない）、Windows は WSL接続を使わず、§build: 外部取得 の Windowsローカルmirror で外部取得と GitAlias を行う。ディストリビューションの有無の判定は §build: ローカルフック の `context.hasWslDistro()` と同じ方法で行う。この判定が拒否されたとき、およびディストリビューションがインストールされているにもかかわらず distro・ユーザー・HOME・Bun・bridge のいずれかの解決や確認に失敗したときは、Windowsローカルmirror へ切り替えず異常終了する。

## build: buildデータのマシン固有マージ

パス対応後・外部取得前に、同じフォルダの `<name>.data.machine-merge.yaml` を dist の `<name>.data.yaml` に §パッチ適用 の規則でマージする。両方が通常ファイルのときだけ処理し、home は参照しない。合成結果でベースを更新し、処理済みの sidecar を dist から削除する。この sidecar は外部取得後の [merge変換](#build-merge変換) には使わず、`dotfiles/` 内の設置階層によらず gitignore の対象となる。

## build: 外部取得

buildデータのマシン固有マージの後、`external.data.yaml` をルートから親フォルダ優先で処理する。`dotfiles/` 以下の各フォルダに置ける。親の対応表で削除された設定は処理せず、移動された設定は移動後のフォルダから読み取る。取得先の `destination` は設定を置いたフォルダからの相対パス。したがって、Linux と Windows では移動後の Rimeフォルダへ辞書を取得し、macOS では Rime の設定が削除されるため取得しない。skills の外部取得および `run_after` は Linux と Windows で行い、`.agents` が削除される macOS では行わない。

`repos` の各リポジトリは GitHub mirror を使う。mirror の場所と更新方法は、Windows では WSL接続を解決できるかどうかで決まる（§Windows の WSL接続）。Linux/macOS と、WSL接続を解決できないWindows は、実行環境の home直下の `mirrors/github.com/<owner>/<repo>`（Windows は Windows側home）をローカルGit で使う。それ以外の Windows は選択済みWSLユーザーの `<HOME>/mirrors/github.com/<owner>/<repo>` を使い、Git を WSL内で実行する。いずれの経路でも既存mirror の移動・削除は行わない。Windowsローカルmirror のGit は `core.longpaths=true` を渡して実行し、Windows の既定のパス長上限（260 文字）を超えるmirror 内パスの操作・削除を可能にする。

WSL mirror を使う Windows の build では、`dist/` が mirror と同じWSLディストリビューション上にあり、シンボリックリンクを経由せず通常ファイルとフォルダだけを扱い、パスを両環境で同じ対象に解決できる設定は、その WSL 内でコピー・編集する。この条件を満たさない設定は、コピーを始める前に Windows 側を選ぶ。Windows 側では mirror を UNC経由で読み取る。

mirror がなければ shallow cloneし、存在するときは前回の取得から `ttlHours`（既定6時間）が経過すると `git pull --ff-only` で更新する。`BUILD_FORCE_PULL=1` は更新を強制する。Git pull が非0 を返したときは、mirror にアクセスできれば警告を表示して既存mirror を利用する。WSL/bridge の失敗は pull の警告として扱わず異常終了する。`entries` のファイルやフォルダを `destination` にコピーし、`run_after` が空でなく、clone または更新前後の HEAD に変更があった場合だけ、mirror cwd で `git clean -fdX` の後に `run_after` の argv配列を記載順に実行してからコピーする。WSL mirror を使うWindows ではこれらを同じWSL内で実行し、Windowsローカルmirror では Windows の mirror cwd で実行する。mirror の `.git/build-pull-time` に epochミリ秒を保存し、clone / 成功したpull（HEAD不変を含む）の後、`run_after` より前に更新する。TTL内の省略と失敗したpull では stamp を保持する。

Linux と Windows の build では、Git の実行環境で `GIT_TRACE2_PERF` が未設定の場合、外部取得の `git pull` ごとに、その環境の一時フォルダへ Git Trace2 の性能ログを記録する。変数が設定済みの場合はその設定を使う。一時ファイルを用意できない場合も pull は続行する。

Git Trace2 の保存先と警告は、内部CLI の `apply`（`--dry-run` を含む）以外の build でのみ stderr に表示する。

- 一時ファイルを用意できた場合は、リポジトリ名と保存先を表示する。Windows から WSL の Git を使う場合は、保存先を Windows から開ける UNC パスで表示する。UNC パスに変換できない場合は、保存先の代わりに警告を表示する。ログの記録は WSL 内で続ける。
- 一時ファイルを用意できなかった場合は、警告を表示する。

同じフォルダの `external.{platform}-data.yaml`（`linux`・`macos`・`windows` のいずれか）があれば、対応するOS の build でリポジトリ単位で共有設定を置き換える。他のOS の build では、このファイルは存在しないものとして扱う。

同じフォルダの `external.machine-data.yaml` があればリポジトリ単位で共有設定を置き換える。このマシン固有ファイルは `dotfiles/` 内の設置階層によらずgitignore の対象となる。置換は 前段のマシン固有マージ後の `external.data.yaml`→ `external.{platform}-data.yaml`（対応するOS のとき）→ `external.machine-data.yaml` の順に行い、後段ほど優先する。

同じ設定の repo は並列に処理し、失敗時は build を中断する。Windows で WSL を使う場合は、外部取得の成功・失敗にかかわらず、後続のログを出力する前にコンソールの改行動作を外部取得前の状態に戻す。外部取得はローカルフックの実行ログに現れない。

ルートの `.gitconfig.build.ts` は Linux と Windows で `GitAlias/gitalias` の同じGitHub mirror・既定6時間の更新規則を使い、`gitalias.txt` を dist の `.gitconfig` に追記する。Windows では `context.syncGithubMirror` を使い、WSL が使えるなら §Windows の WSL接続 の mirror を、WSL接続を解決できなければ Windowsローカルmirror を使う。Linux ではフック内のローカル同期が home直下の mirror を同じ規則で同期する。同名の alias が `.gitconfig` に手書きされている場合は手書きの値を有効にする。macOS では追記しない。`.gitconfig` は別ファイルの `.gitconfig.alias` を includeしない。

### 取得ファイルの除外

各repo に `exclude` を任意で指定し、`entries` で選択した取得内容から不要なファイルやフォルダを除外できる。値はglobパターンの文字列配列とし、省略時と空配列では従来どおりコピーする。配列でない値や文字列でない要素は入力エラーになり、エラーにはrepo と `exclude`、要素のエラーではその添字を含める。

- パターンは取得元リポジトリのルートからの相対パスを基準とし、区切りはOS にかかわらず `/` とする。`destination` や各entry からの相対パスではない。glob の構文と照合は `Bun.Glob.match` に従う。
- コピー対象自身と祖先フォルダの取得元パスのいずれかが、いずれかのパターンに一致すると除外する。ファイルはそのファイルだけ、フォルダはその配下ごとコピーしない。`entries` で明示したファイルやフォルダにも同じ除外を適用する。一致しないパターンはコピー結果を変えない。
- 各entry は除外の適用前に取得元で解決し、一致先が0件または複数ならエラーになる。解決したentry がすべて除外される場合は、コピーせず正常に完了する。
- `run_after` と取得ファイルの編集・入力検証は除外の指定によって変わらず、編集で生成したファイルもコピー時の除外対象になる。除外は当該repo からのコピーだけに適用し、mirror や既にdist にある同名エントリを削除しない。

次の設定は、`skills/example` のうち、直下と子孫フォルダの `*.test.ts` だけをコピー対象から除く。

```yaml
repos:
  example/skills:
    destination: .
    entries:
      - skills/example
    exclude:
      - "**/*.test.ts"
```

### 取得ファイルの編集

各repo に `edit` と `edit_markdown` を任意で指定できる。編集パスは取得元リポジトリのルート相対であり、`destination` 相対ではない。両編集は `entries` で選択したフォルダ配下のファイルに適用する。ファイル単体のentry は編集対象にならず、どのフォルダentry にも含まれない編集パスはエラーになる。対象ファイルがない場合は空文字列から開始するが、その親フォルダは取得元に存在する必要がある。

編集は `run_after` 後の取得内容に毎build適用し、mirror の内容を変更しない。`edit`、`edit_markdown` の順に適用してから `destination` へコピーする。フォルダentry のコピーでは、既にdist にある同名ファイルを保持する。

`edit` は `<取得元ファイルパス>.$append` と文字列のmapping とする。対象の末尾が改行でない場合だけ改行を1つ挟み、指定テキストを追記する。空ファイルには区切りを加えない。

### Markdown のfield・節の上書き

`edit_markdown` は取得元ファイルパスをキー、次の2項目を持つmapping を値とする。同じファイルでは `frontmatter`、`sections` の順に適用する。両項目は省略でき、省略した項目は変更しない。空のmapping は何もしない。

| 項目 | 入力 | 結果 |
| --- | --- | --- |
| `frontmatter` | field名とYAML値のmapping | 指定field の値を丸ごと上書きし、field がなければ追加する |
| `sections` | 見出し名とMarkdown本文の文字列のmapping | 一致する節の本文を上書きし、節がなければ文書末尾へ追加する |

```yaml
repos:
  example/skills:
    destination: .
    entries:
      - skills/example
    edit_markdown:
      skills/example/SKILL.md:
        frontmatter:
          description: Use this skill to check project files.
          metadata:
            category: development
        sections:
          Local workflow: |
            Follow the project's validation commands.
```

#### frontmatter

先頭BOM は許容して保持し、frontmatter の認識時には除いて扱う。その先頭行が `---` である場合、次の `---` 行までをYAML frontmatter とする。区切り行は改行を除いて厳密に `---` と一致するものとし、末尾空白を認めない。閉じ区切りがない場合、不正なYAML、キー重複、ルートがmapping でない場合はエラーになる。YAML はstrict に解釈し、ネストしたmapping のキー重複も拒否する。

`frontmatter` のfield名はトップレベルのキーそのものとし、点を含む名前も文字通り扱う。指定値は文字列・数値・真偽値・null・配列・mapping の6種とし、それ以外の型はエラーになる。配列とmapping もfield全体を置き換える。指定外field の値は保持する。frontmatter がない文書では、指定field を持つ `---` 区切りのfrontmatter を先頭（BOM があればその直後）に追加する。

生成するfrontmatter の改行はLF とする。frontmatter更新ではYAML部分の表記が変わることがあるが、後続のMarkdown本文は原文のまま保持する。`sections` だけを指定した場合、既存frontmatter の表記もそのまま保持する。

#### sections

見出しの認識は [CommonMark 0.31.2](https://spec.commonmark.org/0.31.2/) のATX見出しとSetext見出しに従い、文書直下の見出しだけを対象とする。frontmatter、コードブロック、引用、リスト内の見出しは節の選択にも境界判定にも使わない。

キーは見出し記号を含まない見出し内容の原文とし、前後の空白を除いて、大文字小文字を区別して一致させる。インライン装飾の解釈や見出しレベルによる絞り込みは行わない。空白除去後に空文字列または同名になるキー、改行を含むキーはエラーになる。

節の本文は見出し全体（Setext の下線行を含む）の直後から、次の同じか浅いレベルの見出しの直前、または文書末尾までとする。深いレベルの小節も本文に含む。

| 一致する見出しの数 | 結果 |
| --- | --- |
| 1つ | 見出しの表記とレベルを保持し、本文を指定値で置き換える |
| 0 | `## <見出し名>` と指定本文からなるレベル2の節を文書末尾へ追加する |
| 2つ以上 | レベルが異なる場合も、対象を一意に選べないためエラーになる |

すべての選択先は編集前の本文から決める。同時に指定した節同士が包含関係にある場合はエラーになる。追加する節はmapping の記載順に並べる。指定本文に文書直下の見出しがある場合、そのレベルは対象節より深い必要があり、同じか浅い見出しはエラーになる。

置換する本文は、見出しとの間に空行1行を置き、指定値の前後の改行を除いた本文と末尾改行1つで書く。次の節があるときは空行1行で区切る。新規節の追加では、文書が空（先頭BOM を除く）なら先行空行を置かない。それ以外では追加位置の末尾改行だけを補正し、新規節の前に空行1行を設ける。末尾改行がない場合も、改行を補ってこの区切りを設ける。生成する改行はLF とし、編集対象の本文と追加位置の末尾改行の補正範囲以外は、改行コード・空白・装飾を含め元のテキストを保持する。文書全体を再整形しない。

更新後も各指定節を一意に選べ、その本文範囲が今回置換・追加した本文範囲と一致することを必須とし、満たせない場合はエラーになる。同じ `edit_markdown` を結果へ再適用しても内容は変わらず、追加した節は二重化しない。独自の追加節を管理する場合も、同じ見出し名を使い続ける。

#### 入力エラー

この項のパス制約と詳細な入力エラー規則は `edit_markdown` に適用する。既存の `edit` の拒否条件は変更しない。

`edit_markdown`、ファイルごとの値、`frontmatter`、`sections` がmapping でない場合、`sections` の値が文字列でない場合、ファイルごとの値に上記2項目以外がある場合はエラーになる。`edit_markdown` の編集パスは空でない通常ファイルの相対パスとし、絶対パス、取得フォルダの外へ解決されるパス、glob を含むパスはエラーになる。

`edit_markdown` のエラーにはrepo と対象の取得元ファイルパス、原因となるfield名または見出し名を含める。失敗後のbuild の扱いは §エラーと終了コード に従う。

## build: merge変換

sidecar を使って設定ファイルを合成し、dist に書き出す。`<ext>` は `json`・`yaml`・`toml`・`ini`、`<platform>` は `linux`・`macos`・`windows` のいずれか。

### レイヤーと適用順

`{}` から始め、基底の後に、存在する sidecar のうち採用条件を満たすものを表の順に適用する。後段ほど優先する。`<name>.data.machine-merge.yaml` は [外部取得前のマージ](#build-buildデータのマシン固有マージ) 専用とし、この節の sidecar には含めない。

| 順 | レイヤー | 採用条件 | Git 管理 |
| --- | --- | --- | --- |
| 1 | 基底（[基底の選択](#基底の選択)） | 採用する sidecar がある | plain base のみ git |
| 2 | `<name>.merge.<ext>` | home の有無を問わない | git |
| 3 | `<name>.<platform>-merge.<ext>` | build 対象 OS が一致する | git |
| 4 | `<name>.merge-existing.<ext>` | home に対象ファイルがある | git |
| 5 | `<name>.<platform>-merge-existing.<ext>` | OS が一致し、home に対象ファイルがある | git |
| 6 | `<name>.machine-merge.<ext>` | home の有無を問わない | gitignore |
| 7 | `<name>.machine-merge-existing.<ext>` | home に対象ファイルがある | gitignore |

- home の判定では空ファイルも存在として扱う。採用条件を満たさない sidecar は読み込まず、内容が不正でもエラーにしない。
- 採用したレイヤーが空ファイル、または YAML のパース結果が `null` / `undefined` なら `{}` として扱う。

### ターゲット解決

表の sidecar と同じディレクトリの `<name>.<ext>` を mergeターゲットとする。build 対象と異なる OS の sidecar は、ターゲットの決定に使わない。入力と出力の拡張子は同じで、同じ出力パスに対応する sidecar は1ターゲットにまとめる。対応する home パスは、出力パスから [差分検知](#差分検知) と同じ規則で解決する。

表にないファイルは sidecar として認識せず、mergeターゲットでないファイルは dist にそのまま残す。

### 基底の選択

plain base は、sidecar と同じディレクトリにあるリポジトリ側の `<name>.<ext>`。空ファイルも存在として扱う。

| plain base | 基底 |
| --- | --- |
| ある | plain base。home の内容は読み込まず、不正でもエラーにしない |
| ない | home の対象ファイル。なければ `{}` |

### dist への出力

| 採用する sidecar | `<name>.<ext>` の出力 |
| --- | --- |
| ある | 合成結果を canonical形式（[パッチ適用](#パッチ適用)）で書き出す。plain base があれば上書きする |
| ない | コピー済みの plain base があればそのまま残す。なければ生成しない |

採用の有無にかかわらず、対象外 OS のものも含め、すべての sidecar を dist から削除する。

### 例

`.agents/config.exact/agents.yaml` + `agents.machine-merge.yaml`（共有merge なし）:

1. 合成: plain base（`agents.yaml`）→ machine-merge
2. 出力: `dist/.agents/config.exact/agents.yaml`。sidecar は削除され、plain base は完成形で上書きされる

`foo.json` と4種類の sidecar が揃い、home に `foo.json` が存在する場合:

1. 合成: plain base → merge → merge-existing → machine-merge → machine-merge-existing
2. 出力: `foo.json`。全sidecar は削除され、plain base は完成形で上書きされる

plain base がなく、`foo.merge.json` と home の `foo.json` が存在する場合:

1. 合成: home → merge
2. 出力: `foo.json`。sidecar は削除される

## build: 置換sidecar

`<name>.replace.yaml` で、home現状への正規表現置換の列を宣言する。

```yaml
# dotfiles/<dir>/<name>.replace.yaml
replacements:
  - pattern: "(EnableAutoUpdates)=.*"
    replacement: "${1}=false"
```

merge変換の後、`<name>.replace.yaml` があるとき次を処理する。

| 条件 | 操作 | 結果 |
| --- | --- | --- |
| home に `<name>` がある | その内容へ replacements を上から順に適用する | 置換結果を dist の `<name>` へ書き出す |
| home に `<name>` がない | 空文字列を入力としてreplacements を適用する | 置換結果を dist の `<name>` へ書き出す |

- pattern は JavaScript正規表現、replacement は `${1}` 形式のキャプチャ参照を解釈する。pattern の一致箇所すべてを置換する。
- `<name>` の homeパスは、§差分検知 の対応関係規則で完成形の dist相対パスから解決する。
- どの pattern も一致しない入力は、変化せずそのまま出力になる。
- sidecar自体は dist から削除され、dist には完成形 `<name>` だけが残る。

## パッチ適用

buildデータのマシン固有マージ、merge変換、置換sidecar の入力となる構造化データ（JSON/YAML/TOML/INI）は、ここで定義する1回分のパッチ適用に従う。

### 1レイヤー内の処理順

1. 操作キー（下記）をレイヤー内の任意の深さから取り除く。
2. 残りのキーをベースへ深くマージする。
3. 取り除いた操作キーを下記の規則でベースへ適用する。

出力に操作キーは残らない。

### 深いマージ（通常キー）

同じキーが両方でプレーンオブジェクトのときだけ再帰し、それ以外（スカラー・配列・オブジェクトと非オブジェクトの組合せ）はレイヤー側の値で丸ごと置き換える。片側にだけあるキーの値は維持する。

### 操作キー（`$append` / `$remove` / `$replace` / `$unset`）

操作キーはレイヤー内の任意のオブジェクトに置ける。ただし、buildデータのマシン固有マージで `external.data.yaml` を合成するときは、各リポジトリ定義の `edit`・`edit_markdown` 配下のキーを通常キーとして扱う。同一レイヤー内で通常キーが重複するとエラーになる。YAML エイリアスはレイヤー内で参照先の値に展開する。`sections` はベースの記載順を保ち、新しいキーを末尾に追加する。キー名が次の形式で、かつ認識条件を満たすものだけが操作キーになる。

```
<local>.$<op>
```

| 部分 | 内容 |
| --- | --- |
| `<local>` | そのオブジェクト内での操作対象の相対パス（例: `bundles`, `provider`） |
| `<op>` | `append` / `remove` / `replace` / `unset` のいずれか |

認識条件:

- `<op>` が上表の 4種のいずれかである。
- `<local>` が空でない。
- `<local>` に `[` を含まない。

操作キーの `<path>` は、キーを置いたオブジェクトからレイヤーのルートまでの祖先キーを `.` で連結し、`<local>` を末尾に付けたものである。`<path>` に配列インデックス（`[0]` など）は書けない。

認識条件を満たさない `.$` を含むキー（例: `x.$nope`、`a[0].$replace`）は操作キーではなく通常キーとして扱い、深いマージでそのまま出力に残る。

操作キーの値は、その中をさらに走査せず、そのまま操作の値として扱う。

操作キーだけを含むオブジェクトは通常キーのマージに寄与せず、その祖先キーごと欠落として扱う。

### 操作の意味

| キー | `<path>` の値の型 | 値 | 結果 |
| --- | --- | --- | --- |
| `<path>.$append` | 配列 | 要素の配列 | 末尾に追加する。重複していても追加する |
| `<path>.$remove` | 配列 | マッチャの配列 | 一致する要素をすべて削除する（§配列要素の一致） |
| `<path>.$remove` | オブジェクト | キー名の配列 | 列挙されたキーを削除する |
| `<path>.$unset` | 任意 | `true` または値なし | `<path>` が指す値を親から削除する |
| `<path>.$replace` | 任意 | 任意 | `<path>` の値を値で丸ごと置き換える |

`$append` は配列にだけ適用できる。`$remove` は配列とオブジェクトに適用できる。`$replace` と `$unset` は任意の型に適用できる。

### 同一 `<path>` に複数操作があるとき

同じ `<path>` に対して複数の操作キーがあるとき、次の順で適用し、先に適用した結果を次の操作の入力とする。

1. `<path>.$replace` — 存在するとき、`<path>.$unset` / `<path>.$remove` / `<path>.$append` は無視する
2. `<path>.$unset`
3. `<path>.$remove`
4. `<path>.$append`

同じ `<path>.$<op>` のキーが複数あるとき（同一レイヤー内）、値は配列なら要素を連結し、それ以外は後勝ちで上書きする。

### 異なる `<path>` 間の適用順

同一レイヤー内に異なる `<path>` の操作キーが複数あるとき、レイヤー内での出現順に path を 1つずつ処理し、あるpath の操作適用結果を次の path の操作の入力とする。親path と子path の両方に操作を書いたとき、出力はレイヤー内での出現順に依存する。

### 配列要素の一致（`$remove` の削除対象）

マッチャと配列要素が次を満たすとき一致する。

| 配列要素の型 | 一致条件 |
| --- | --- |
| 文字列・数値・真偽・null | 値が等しい |
| 配列 | 長さが等しく、同じ位置の要素が一致する |
| オブジェクト | キー集合が等しく、各キーの値が一致する（キーの並びは問わない） |

### 出力形式（canonical）

mergeターゲットの完成形は、毎回同一形式で書き出す。

| 形式 | 規則 |
| --- | --- |
| JSON | 2スペースインデント、末尾改行1つ、改行コードLF |
| YAML | YAML形式、改行コードLF |
| TOML | TOML形式、末尾改行1つ、改行コードLF |
| INI | UTF-8 / BOM なし、末尾改行1つ、改行コードLF。値の規則は §INI の操作と出力 |

JSON数値は、採用する各レイヤーにある有効な JSON数値トークンを保持する。ネストしたオブジェクト・配列要素・`$replace` / `$append` の更新値も同様とし、小数末尾のゼロ・指数表記・負のゼロ・整数表記を維持する。後段で上書きした値は後段の表記を採用し、`$remove` の一致は表記によらず従来の値で判定する。

JSON の各merge sidecar および plain base の JSON入力にはコメント（JSONC）を書ける。TOML の各merge sidecar および plain base の TOML入力にはコメントを書ける。

### YAML のアンカーと Alias

YAML はキー・マップ・配列の構造に対して既存のマージ・パッチ操作を適用し、結果に残る `&name`・`*name` の表記を入力の名前のまま保持する。これらを参照として解釈せず、展開・改名・参照先の解決や検証を行わない。コメント・空白・引用符などの完全な表記一致は保証しない。

### INI の入力と値

INI はルートのキーと1段のセクションを持ち、値をすべて文字列として扱う。各レイヤーに同じ読み書き規則を適用する。

| 入力 | 読み取り結果 |
| --- | --- |
| UTF-8、先頭の UTF-8 BOM、LF / CRLF | BOM・物理改行を値に含めず受理する |
| 空行、行頭空白後の `#` 行 | 読み飛ばす |
| `[Section]` | 大小文字を区別した単一セクション。名前内の点は文字通り扱う |
| `Key=Value` | 最初の `=` を区切りとし、残りを値とする。行頭のスペース・タブは装飾として扱う |
| 値の前後空白、引用符、`=` / `#` / `;`、数値・真偽値・`null` の表記 | 型変換・引用符除去・コメント除去をせず文字列として保持する |
| 値の `\\` / `\r` / `\n` | それぞれバックスラッシュ1文字・CR・LFへ復号する。それ以外のバックスラッシュ列と末尾バックスラッシュは保持する |
| `Key=` | 空文字列 |

受理する名前は空でなく、前後空白と NUL / CR / LF を含まない。セクション名は角括弧を含まず、ヘッダーの後にはスペース・タブだけを置ける。キー名は `=` を含まず、先頭が `[` / `#` ではない。キー名の点・`[]`・引用符・`;` は通常文字として扱う。

名前と操作対象の各名前について、`Object.prototype` が持つプロパティ名（`__proto__` / `constructor` / `toString` など）と `prototype` は予約名として異常終了する。

同一入力内の通常キー重複・セクション重複は異常終了する。ルート通常キーとセクションが同じ名前になる入力、およびレイヤー間の通常マージで同じルート名が文字列とセクションの両方になる場合も異常終了する。明示的な操作によるセクションの置換・削除は操作規則に従う。

不正UTF-8、NUL、裸の CR、正しくないヘッダー、通常の裸キー（`=` なし）、上記の名前違反は異常終了する。入力エラーは対象の home相対パスと、行番号または名前を含む。物理的な多行値は使わず、値内の改行を `\r` / `\n` で記述する。

### INI の操作と出力

INI でも一般の操作キー認識条件・操作順・対象がない場合の規則を適用する。ルートでは単一名を対象とし、セクション内ではそのセクションの単一キーを対象にする。認識された操作の対象名、または操作を置くセクション名に点がある場合は、通常名とパスの区切りが曖昧になるため異常終了する。通常キーとセクション名の点は保持する。

| 記述 | 操作値と結果 |
| --- | --- |
| `Key.$replace=Value` | 文字列で既存の値を置換する |
| `Key.$unset=true` / `Key.$unset=` / 裸の `Key.$unset` | 対象を削除する。実行対象の unset が他の値を持つ場合は異常終了する |
| `Key.$append=...` / `Key.$remove=...` | 値は文字列なので、実行時に配列値必須エラーになる |

新規キーは操作キーではなく通常代入で作成する。replace により無視されるunset の値は検証しない。空セクションは保持する。

出力はルートのキーを全セクションより前に置き、それぞれのマップ内では JavaScript のプロパティ列挙順に書く（整数インデックス名は昇順）。セクションを `[Section]`、値を `Key=Value` と書き、値のバックスラッシュ・CR・LFを入力規則の逆にエスケープする。値の引用符・空白は値の一部として保持し、追加の引用符を付けない。コメント・インデント・装飾空白・空行は保持しない。空の合成結果は LF 1つとする。

例: `basic.merge.ini`

```ini
[Output]
Mode=Advanced
[AdvOut]
RecFormat2=mp4
RecRB=true
RecRBTime=1800
OldSetting.$unset=true
```

### 記述例

共有レイヤーで package を追加:

```jsonc
// settings.merge.json
{
  "packages.$append": [
    {
      "source": "https://github.com/makenotion/skills",
      "skills": ["skills/notion-cli"],
      "extensions": [],
      "prompts": [],
      "themes": [],
    },
  ],
}
```

マシン固有で tiers を上書き:

```yaml
# config.machine-merge.yaml
tiers:
  high:
    - provider: cursor
      model: grok-4.6:slow
```

ネストで操作キーを書く。次の 2つは等価である:

```yaml
# config.machine-merge.yaml
tiers:
  high:
    "$replace":
      - provider: cursor
```

```yaml
# config.machine-merge.yaml
"tiers.high.$replace":
  - provider: cursor
```

TOML では `$` を含むキー名を quoted key で書く。次の 2つは等価である:

```toml
# config.machine-merge.toml
[tiers.high]
"$replace" = [{ provider = "cursor" }]
```

```toml
# config.machine-merge.toml
tiers.high."$replace" = [{ provider = "cursor" }]
```

## 差分検知

dist を再帰走査し、home の対応するエントリと対照する。エントリの対応関係は、dist の相対パスを次の規則で home相対パスへ変換したものとする。

| dist上の名前 | 対応するhome相対パス |
| --- | --- |
| 通常の名前 | そのままの名前 |
| `<name>.exact`（ディレクトリ） | `<name>`（`.exact` を除いた名前） |
| `<name>.executable` | `<name>` |
| `<name>.symlink` | `<name>` |

内容の比較は次の規則に従う。通常ファイルは、両方の内容が厳密に UTF-8 として復号でき、NUL を含まないときにテキストとして扱う。それ以外はバイナリとして扱う。

- テキスト比較のとき、CR を除去し、末尾の LF を 1個除去して比較する。CRLF と LF、末尾改行1個の有無は同一視する。JSON/JSONC の空白・末尾カンマは通常の内容差として扱う。
- バイナリ比較のとき、バイト列が一致するかを比較する。同じコマンドの build で宣言から生成した Windows ショートカットは、バイト列が異なる場合も下記の条件で比較する。
- symlink は、リンク先（末尾改行1つを除いた内容）を比較する。
- 実行権は、linux と darwin で owner実行権の有無を比較する。windows では実行権を比較しない。

同じコマンドの build で宣言から生成した Windows ショートカットを比較するとき、両側に Windows Shell Link ヘッダーがあり、次の最終アクセス時刻を除いたバイト列が一致すれば、Windows から起動先を取得できない場合も変更なしとする。

- ヘッダーにある起動先の最終アクセス時刻
- 起動先の ID リストの先頭にあるルートフォルダーの最終アクセス時刻。両側で拡張ブロック `0xBEEF0026`（バージョン1）の形式を確認できる場合に限る。

それ以外は、起動先・引数・作業フォルダー・ウィンドウ状態の4項目が一致すれば変更なしとする。この比較は、両側がローカルパスを持つ対応形式であり、説明・アイコン・ホットキーなどの追加設定が既定で、既知のフォルダー・プロパティ情報が同じ場合に限る。相対パスがあれば、そのショートカットの場所を基準に解決したパスが記録された起動先と一致することも確認する。対象外の形式や設定、または必要な設定を取得できない場合は通常のバイト比較の結果を使う。時刻や、確認済み形式の追跡識別子だけの違いは起動設定の差に含めない。

起動先は、保存されたローカルパスと Windows が読み取ったパスが一致するときに比較する。追跡情報に差がある場合は、両側に追跡情報があり、現在の起動先を追跡に頼らず確認できる場合に限る。例外として `%LOCALAPPDATA%\Microsoft\WindowsApps` 内の `pwsh.exe` と `Microsoft.PowerShell_8wekyb3d8bbwe\pwsh.exe` は、Windows の `AppExecLink` 再解析データが取得できて完全に一致するときに限り同一とする。比較のためにリンク先を実行せず、ショートカットを再生成・コピーしない。この判定は差分表示と適用で共通に使う。

dist の相対パスの各要素が `.build` で始まるエントリ、名前に `.data.` を含むか `.data` で終わるエントリ、`external.windows-data.yaml` 等の外部取得データファイル、§フックシステム の宣言ファイル名に一致するファイルは、差分検知と適用の対象外であり、管理対象の一覧にも含めない。除外対象のディレクトリは配下ごと除外する。これらのデータ名は build 時のコピーを妨げない。`.build` 接頭辞はリネーム前のデータファイル名との互換のために残す。フックが生成した `node_modules/` は通常のエントリと同じく差分検知・適用の対象になる。`<name>.machine.{json,yaml,toml,ini}` と `.edit.ts` は、上記の除外条件に当たらなければ通常のエントリとして差分検知・適用される。`.edit.ts` は buildフックとして実行されない。

| dist | home | 分類 |
| --- | --- | --- |
| あり | あり・同種・内容と実行権が同一 | 変更なし |
| あり | あり・同種・内容または実行権が異なる | 変更 |
| あり | あり・種別が異なる（ファイル⇔ディレクトリ⇔symlink） | 種別不一致 |
| あり | なし | 追加 |
| なし | あり | 余剰 |

## 差分表示

`just diff`、直接CLI の通常表示、および `apply --dry-run` の通常表示は、ファイルごとの見出しと差分本文を表示する。`delta` の PATH上の有無によらず、同じ表示契約に従う。

表示対象は §差分検知 の変更・種別不一致・追加・余剰（exact対象）とし、同節の除外規則に従う。exact対象以外の余剰（`removedIgnored`）は表示・改名検出の対象に含めない。見出しのパスは home相対パスとし、旧パスは home側、新パスは dist側に対応する。両側とも §差分検知 のパス対応規則を使う。

差分表示は home・dist の元エントリをファイル単位で読み取り、改名判定・差分本文・属性差分をプロセス内で生成する。外部Gitや差分ツールを起動せず、表示用の一時領域作成、ファイルのコピー、属性を再現するための書込みを行わない。home・dist の元エントリは内容・実行権・リンク先を含めて保持する。表示対象がない場合は無出力とする。

表示対象の余剰（exact対象）と追加の間で、次の規則により改名を検出する。改名は人間向け表示上の対応付けであり、JSON出力と適用は §コマンド・§適用 の分類と操作に従う。

1. 同種の候補のうち、§差分検知 の比較規則で内容が同一の組を優先して対応付ける。実行権の違いはこの対応付けを妨げない。
2. 残った通常テキストファイルは、正規化後の共通行数を両側の多い方の行数で割った類似度が50%以上の組を改名候補とする。正規化は §差分検知 のテキスト比較規則に従い、共通行数は行の出現回数を両側の少ない方まで数える。
3. 各段階で類似度の高い組を優先し、同率なら旧パス、新パスの順にUTF-16コード単位の昇順で選ぶ。各エントリは最大1組に対応付ける。

バイナリファイルとsymlink は、同種かつ内容同一の候補を対応付ける。対応付けられないものは削除と追加として扱う。追加側または余剰（exact対象）側に候補となるファイルやsymlink がない場合は、改名判定を省略し、その他の差分表示を続ける。

表示順は、変更、種別不一致、改名、未対応の追加、未対応の削除とする。種別不一致は各エントリの旧側を削除、新側を追加の順で表示する。ディレクトリは配下の対象ファイルやsymlink ごとの節へ展開し、symlink のリンク先は再帰走査しない。

| 条件 | 表示 |
| --- | --- |
| 同一パス・同種のエントリの内容・実行権・symlink のリンク先に差分がある | `Modified` の見出しと差分本文 |
| 同一パス・種別が異なる（ファイル⇔ディレクトリ⇔symlink） | 削除と追加の節として表示する（`Deleted` / `Added`） |
| 改名に対応付けられ、内容・実行権に差分がない（pure rename） | `Renamed` の見出しに旧パスと新パスを表示し、本文を付けない |
| 改名に対応付けられ、内容または実行権に差分がある | `Renamed` の見出しに旧パスと新パスを表示し、差分本文を付ける |
| 改名に対応付けられない追加エントリ | `Added` の見出しに新パスを表示する |
| 改名に対応付けられない余剰（exact対象） | `Deleted` の見出しに旧パスを表示する |
| 対応する通常ファイルの内容差が正規化で同一視され、実行権にも差分がない | 出力しない |

- 通常ファイルの内容差分の表示要否は、改名の有無によらず §差分検知 のテキスト・バイナリ比較規則に従う。他の内容差がある場合は元の入力を比較して表示するため、行末差も diff に現れ得る
- `Added` と `Deleted` の節は見出しのみとなる
- `Modified` の通常ファイルのうち、内容差があり、少なくとも一方に NUL を含む `.lnk`（大文字小文字を区別しない）では、両側のショートカットから起動設定を読み取れる場合、保存された `target`・`arguments`・`workingDirectory`・`windowStyle` を1項目1行にして、home を旧側、dist を新側とするテキスト差分を表示する。4項目が同じ場合は、起動設定は一致するがファイルの内容が異なる旨を表示する。どちらかを読み取れない場合はバイナリ差分の通知を表示する。
- その他の通常ファイルの内容差は、いずれかの入力にNULが含まれる場合はバイナリ差分の通知、それ以外はテキスト形式で表示する。NULのない不正UTF-8も内容はバイト単位で比較し、不正な部分を置換文字として表示する。異なるバイトが同じ置換文字になっても、変更行の削除と追加を表示する
- テキスト本文は unified diff のハンク見出し、文脈行、追加行、削除行で表す。変更箇所の前後に最大3行の文脈を付け、重なる文脈は1つのハンクにまとめる。行番号・行数は元の入力に対応する。本文を生成するときはBOMを保持し、末尾改行の有無が異なる最終行は削除と追加で表す。末尾改行のない行には `\ No newline at end of file` を添える
- バイナリ差分の通知は `Binary files <old> and <new> differ` とする。通常のパスは旧側を `a/<home相対パス>`、新側を `b/<home相対パス>` とする。通知内のパスに制御文字・引用符・backslash があるときはエスケープして二重引用符で囲む
- 実行権の差は `old mode <mode>` / `new mode <mode>`、symlink の差は旧リンク先 / 新リンク先のテキスト差分で表す。内容差分がないmode-only の変更も表示する。実行権とsymlink の期待値はdistの指定から求め、元ファイルへ反映せず表示する
- 差分本文には、ハッシュやパスを重複表示するファイルヘッダーを含めない。ハンク本文の `-` / `+` 行は、ヘッダーに似た文字列で始まっていても内容として保持する
- ファイルごとの差分本文は最大50行を表示する。本文が50行を超える場合は、先頭50行に続けて `… <省略行数> more lines omitted` を1行表示する
- 改名の対応付けとハンク分割は同じ入力に対して決定的とし、Gitとの完全一致は求めない

### 見出し

1ファイルの表示を、見出しとそのファイルの本文からなる節として並べる。見出しは、見出し行を `─` のフェンス行で上下から囲んだ形式とし、通常の変更・追加・削除では対象パスを 1回だけ置く。

```text
───────────────
<label>: <path>
───────────────
```

改名では同じ見出し内に旧パス、矢印、新パスを並べる。

```text
──────────────────────────────
Renamed: <oldPath> → <newPath>
──────────────────────────────
```

`<path>`・`<oldPath>`・`<newPath>` は home相対パス。ラベルの直後に `:` を置き、半角スペース1個の後にパスを続ける。改名のパス間に `→` を置き、その前後は半角スペース1個とする。フェンス行は `─` を並べた行であり、上下とも、装飾を除いた見出し行と同じ表示セル幅とする。見出し幅の計測は、文字数ではなく端末の表示セル幅を基準とする。フェンスの長さは端末幅に依存しない。パスは省略せず、長いパスでも見出し行と同じ長さのフェンスで囲む。

### 文字装飾

| 要素 | 装飾 |
| --- | --- |
| ハンク見出し（`@@ ... @@` 行） | gray |
| ハンクの追加行（先頭の `+` を含む行全体） | green |
| ハンクの削除行（先頭の `-` を含む行全体） | red |

見出し（フェンス行、ラベル、ラベル後の `:`、矢印、パスを含む）は端末既定の色・装飾を使う。合意済みの装飾は端末表示で適用し、固定RGB値や別フォントは指定しない。上記以外の要素（文脈行、metadata など）も端末既定の色・装飾を使う。非TTY出力では色・太字の ANSI装飾を付けず、同じ文字列レイアウトを出力する。

### 余白

本文を持つ節は、見出しと本文の間に空行1行を置く。ファイル節同士の間には空行2行を置く。本文を持たない節も、後続の節との間に空行2行を置く。

### 表示例

以下は文字列と見出し・本文間の空行の例であり、色と太字は「文字装飾」の定義を適用する。各例は単独ファイル節を示す。本文中の行頭スペースは文脈行の一部。

#### Modified

```text
────────────────────────────────────
Modified: .agents/config/agents.yaml
────────────────────────────────────

@@ -1,3 +1,3 @@
 agents:
-  model: old-model
+  model: new-model
   enabled: true
```

#### Added

```text
─────────────────────────────────
Added: .config/tool/settings.json
─────────────────────────────────
```

#### Renamed（pure rename）

```text
──────────────────────────────────────────────────────
Renamed: .config/tool/old.conf → .config/tool/new.conf
──────────────────────────────────────────────────────
```

#### Renamed（内容変更あり）

```text
──────────────────────────────────────────────────────
Renamed: .config/tool/old.conf → .config/tool/new.conf
──────────────────────────────────────────────────────

@@ -1,2 +1,2 @@
-mode=old
+mode=new
 enabled=true
```

#### Deleted

```text
───────────────────────────────────
Deleted: .config/tool/obsolete.conf
───────────────────────────────────
```

## 適用

分類ごとに次の操作を行う。操作順序は、削除伝播・種別不一致の解消を先に行い、その後ツリー順に追加・変更を適用する。

| 分類 | 操作 | 結果 |
| --- | --- | --- |
| 追加 | 親ディレクトリを必要に応じて作成し、エントリを配置する | home に dist と同じ内容のエントリが現れる |
| 変更（内容） | 一時ファイルへ書き出した後、rename で置換する | home の内容が dist と一致する。書き込み途中の状態が home に現れない |
| 変更（実行権） | 実行権を設定する | home の実行権が dist の規則と一致する |
| 変更（symlink のリンク先） | 既存リンクを削除し、改めてsymlink を作成する | リンク先が一致する |
| 種別不一致 | home側エントリを削除し、追加として処理する | home に dist と同種のエントリが現れる |
| 余剰（各 `.exact` ディレクトリに対応するhomeディレクトリの直下） | 削除する | home から消える |
| 余剰（それ以外） | 何もしない | home に残る |

エントリの適用に失敗しても、残りのエントリの適用を続ける。種別不一致の解消で home側エントリを削除できなかった場合は再作成に進まない。適用対象のディレクトリを配置できなかった場合は、その配下を適用しない。適用に成功したエントリは元に戻さない。失敗が1件以上あれば、失敗ごとに home相対パスと理由を stderr に報告し、applyスクリプトを実行せずに終了コード非0 で終了する。

### `.exact` の解釈

dist の `<name>.exact` ディレクトリは、home の `<name>` ディレクトリに対応し、直下の余剰エントリを常に削除する。余剰がディレクトリのときはその配下ごと消える。通常の子ディレクトリの内部は余剰管理の対象外であり、home側だけのファイルは残る。子ディレクトリも `.exact` なら、その直下の余剰エントリも削除する。

### `.symlink` の解釈

dist の `<name>.symlink` ファイルは、home の `<name>` へ symlink として配置する。リンク先はファイル内容（末尾改行1つを除く）で、相対パスはリンクが置かれるディレクトリから解決する。既存symlink のリンク先が一致するとき、再作成しない。

Windows で symlink の作成が `EPERM` で失敗した場合は、元のエラーに次の2つの対処方法をこの順で追記する。

1. Windows の設定で開発者モードを有効にして再試行する。
2. 開発者モードを使えない場合や解消しない場合は、管理者として開いた PowerShell で再試行する。

### `.executable` の解釈

dist の `<name>.executable` ファイルの展開名は、Windows を含むすべての OS で §差分検知 の対応規則に従う。Linux と macOS では、配置時に所有者の実行権を付ける。Windows では、この接尾辞による実行権の変更は行わない。

## フックシステム

フックはフォルダ置き型で、ポイントごとに決まった名前のファイルを `dotfiles/` の任意のフォルダへ置くことで宣言する。build と apply の各ポイントに通常フックと postフックを置ける。post は同じライフサイクル内の後段であり、通常フックと同じ実行環境・ログ・失敗規則を使う。

| ポイント | 通常フックの宣言ファイル | postフックの宣言ファイル | 実行タイミング | 標準入力 | 失敗時の結果 |
| --- | --- | --- | --- | --- | --- |
| build | `*.[修飾]build.<拡張子>` | `*.[修飾]postbuild.<拡張子>` | 外部取得・merge・置換sidecar の完了後（§build: ローカルフック のとおり） | なし | dist生成を中断する |
| apply | `*.[修飾]apply.<拡張子>` | `*.[修飾]postapply.<拡張子>` | 適用の後（§applyスクリプト のとおり） | なし | 失敗を記録し、後続の applyスクリプトを実行してから非0 で終了する |

通常・post とも、`machine-` の有無によって実行規則は変わらない。OS 修飾（`linux-`・`macos-`・`windows-`）を付けたフックは、修飾が実行 platform と一致するときだけ実行し、それ以外の build・apply では実行しない。build / apply のフックは `.ts` ファイルだけをサポートし、Bun で実行する。`.sh`、`.bash`、`.ps1` を含むその他の拡張子は未対応である。shebang の有無や内容は実行に影響しない。未対応拡張子はエラーにし、build ではパス変換後の dist相対パス、apply では dist相対パスをエラーメッセージに含める。

フックは独立した bun プロセスとして、実行用コピーから直接実行される。コピーの配置と `cwd` は §build: ローカルフック と §applyスクリプト に従う。実行プロセスには、通常の親プロセス環境に加えて環境変数で `DOTFILES_DIST_DIR`（distルートの絶対パス）、`DOTFILES_HOME_ROOT`（homeルートの絶対パス）、`DOTFILES_MANAGER_SRC`（dotfiles-managerの `src` ディレクトリの絶対パス）を渡す。build / apply のフックが必要とする外部パッケージは、実行時に Bun の auto-install で解決する。auto-install は依存のバージョン固定ができない。

build / apply の通常・postフックでは、import せずに `await loadHookContext()` で共有コンテキストを取得できる。たとえば build フックでは `const { merge } = await loadHookContext()` で取り出した `merge` は、`merge(path, patch)` として直接呼び出せる。`context.distDir` は distルートの絶対パスである。コンテキストの各操作は §build: ローカルフック を参照する。

### フックの出力

内部CLI の `apply` でのフック出力は [apply のログ](#apply-のログ) に従う。それ以外の実行では、build / apply の通常・postフック自身の出力を、各行の先頭に `[<path>]` ラベルを付けて実行中に転送する。`<path>` は実行元フックの dist相対パスであり、ラベルの前に半角スペース2個、後に半角スペース1個を置く。stdout は親の stdout、stderr は親の stderr へ転送し、それぞれの出力内の順序と、元の本文の字下げを保つ。フックが起動したコマンドの出力も、そのフックの出力として同じラベルを使う。

接頭辞付きの表示は次のとおりとする。

| フックの出力 | 表示 |
| --- | --- |
| 複数行 | 各行に同じ接頭辞を付ける。出力の分割位置によらず、本文とラベルが欠落・重複しない |
| 空行 | 接頭辞を付けた空行を表示する |
| 出力がない | 行を追加しない |
| 末尾改行のない出力 | 最終行にも接頭辞を付け、終了時に改行を補い、後続のログを新しい行に表示する |

## applyスクリプト

| 条件 | 操作 | 結果 |
| --- | --- | --- |
| dist に §フックシステム の apply宣言に一致する通常ファイルがある | 宣言ファイルは通常の適用対象に含めず、適用の後で実行する | スクリプトの副作用が生じる |
| 実行のたび | dist の宣言ファイルを、宣言の位置（`.exact` を除いた名前）に対応するhomeディレクトリへ同じ名前でコピーする | `cwd` と `import.meta.dir` はともにその homeディレクトリを指す |
| 実行が非0 で終了する | 残りの applyスクリプトを実行してから、非0 で終了する | 失敗はスクリプトごとに stderr の1行に報告される |

通常フックと postフックの実行対象は適用前にパスだけを一度収集する。収集後に追加したスクリプトは、その apply では実行しない。適用後に対応拡張子の宣言ファイルを dist から収集順にコピーしてから、フックの実行を開始する。未対応拡張子の宣言はコピーせず、そのフックを失敗とする。コピー先の親ディレクトリの実体は homeルート内にあり、コピー先は dist の宣言ファイルと重ならないものとする。

home に同名の通常ファイルやシンボリックリンクがあれば、コピーが成功した後にその項目を置き換える。リンク先には書き込まず、置き換えた項目は実行後に復元しない。同名のディレクトリなど置き換え対象でない項目がある場合は、そのフックを準備段階で失敗とする。複数の宣言が同じ home パスに対応する場合は、競合するフックをいずれも準備段階で失敗とし、そのパスには書き込まない。競合の判定では Windows と macOS のパスの大文字と小文字を区別しない。

実行順序は次のとおりとし、名前の比較は UTF-16コード単位の昇順とする。

1. 通常フック全件を並行に実行する。開始は dist相対パス全体の昇順とし、完了順は問わない。
2. 全通常フックの完了後、収集時のフォルダ階層を使い、distルートから子フォルダをフォルダ名順にたどって postフックを実行する。各フォルダでは子フォルダ以下の postフックをすべて実行してから、直下の postフックをファイル名順に実行する。

これにより、各 postフックは全通常フックと子孫の postフックの完了後に実行される。通常フックは互いに独立として扱うため、通常フック同士の完了順序や出力の行間に依存した構成はサポートしない。`src/apply.ts` の直接CLI の `apply scripts: <数> scripts (<秒>s)` は通常・post の合計を数える。

`src/apply.ts` の直接CLI では各applyスクリプトの処理開始時に `  [<path>] Started`、処理完了時に成功なら `  [<path>] ✓ Complete (<秒>s)`、失敗なら `  [<path>] ✗ Failed (<秒>s)` を stdout に表示する。`<path>` は dist相対パスで、行頭には半角スペースを2個置く。秒数は、そのスクリプトの準備・実行・後始末を含む経過時間を小数第2位まで表示する。未対応拡張子の場合も失敗行を表示する。

フック作者は、フックの実行・後始末が終わるまで実行用コピーとその配置先を保持し、他のフックの実行用コピーや配置先に干渉しないよう管理する。コピーや起動に失敗した場合、復元や再試行はせず、該当フックを失敗とする。

フックが終了した場合も起動に失敗した場合も、配置時の home パスから実行用コピーを削除する。コピーやその親が移動された場合や、クラッシュで後始末ができなかった場合はファイルが残ることがある。一時ファイルの作成・削除は home を監視するプログラムから見えることがある。

`just diff` では applyスクリプトを実行しない。スクリプトの失敗（未対応拡張子を含む）は通常・post の別によらず後続の実行を止めず、スクリプトごとにパスと理由を含む1行（`apply script failed: <dist相対パス> (exit code <N>)` など）を stderr に表示する。失敗が1件以上あるときの適用全体の終了コードは非0 である。

## エラーと終了コード

| ステージ | 失敗時の結果 |
| --- | --- |
| build（ローカルフック・パス対応表・外部取得・merge・置換sidecar を含む） | 非0 で終了する。後続ステージを実行しない |
| 差分検知 | 非0 で終了する。適用しない |
| 適用 | [適用](#適用) の失敗時の規則に従う |
| applyスクリプト | 失敗を報告し、後続を実行してから非0 で終了する |

build内のデータ変換エラーのメッセージと振る舞い:

| 条件 | 振る舞い |
| --- | --- |
| `<path>.$append` の `<path>` が配列でない | `merge append requires array at path: <path>` を出力して異常終了 |
| `<path>.$remove` の `<path>` が配列でもオブジェクトでもない | `merge remove requires array or object at path: <path>` を出力して異常終了 |
| `<path>.$append` / `<path>.$remove` の値が配列でない | `merge <op> value must be array: <path>.$<op>` を出力して異常終了 |
| `<path>.$remove`（オブジェクト）の値の要素が文字列でない | `merge remove object keys must be strings: <path>.$<op>` を出力して異常終了 |
| `<path>` がベースに存在しない（`$unset` / `$remove` / `$replace`） | 何もしない（エラーにしない） |
| `<path>` がベースに存在しない（`$append`） | `merge append path not found: <path>` を出力して異常終了 |

エラーが発生しても dist を元に戻さない。フックと適用エントリのエラーの報告方法は、それぞれ [build: ローカルフック](#build-ローカルフック)、[適用](#適用)、[applyスクリプト](#applyスクリプト) に従う。
