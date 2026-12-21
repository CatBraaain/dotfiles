# Linux install spec

`undotfiles/install/linux.ts` の観測可能な振る舞いの仕様。対象は、BunでCLIを実行するときの、`undotfiles/install/linux.install.yaml` に書かれた環境構成から、ホストのグローバルパッケージと指定コマンドの実行結果への同期である。読者は、このspecだけを読んで要件を承認するユーザーと、実装・テストの担当者。本文で指定したコマンドや実行方法以外は実装に委ねる。

- 対応プラットフォーム: Linux。
- 実行形式: `bun undotfiles/install/linux.ts <sync|diff>`。引数は`sync`または`diff`の1つだけを受け付ける。
- 引数の省略または追加、`sync`・`diff`以外の引数は、使用法を出力して終了コード0以外で終了する。
- 実行には、リポジトリルートの`.env`に`INSTALL_PROFILE=dev|work|personal`で宣言したプロファイルを必須とする。`.env`が存在しない、`INSTALL_PROFILE`が未定義、または値が`dev`・`work`・`personal`以外のときは、マーキングエラーを出力して異常終了し、パッケージ操作と`run`の実行を行わない。
- `sync` はパッケージ操作と`run`の実行の前に、`sudo -v` で認証する。認証に失敗したときは異常終了し、パッケージ操作と`run`の実行を行わない。以後のsudo呼び出しはsudoの通常の認証キャッシュを利用し、有効期限が切れた場合は再入力を求めることがある。
- `diff` はsudoを実行しない。
- `just install` は `sync` を実行する入口とする。`setup.sh`はBootstrapの外部呼び出し元であり、このspecの対象外とする。
- パッケージ値はバージョン指定を含められる。バージョン指定がない値の最新化と、指定がある値への同期は、対象Managerの管理方式に従いバックエンドに委譲する。
- `sync` と `diff` は、状態取得、パッケージ操作、Custom Handler、`run`の失敗を記録して後続処理を続ける。すべての処理後、失敗が1件以上あれば終了コード0以外で終了する。

## 設定

設定ファイルは`linux.ts`と同じディレクトリにある`linux.install.yaml`である。トップレベルは`dev`・`work`・`personal`をキーとするマップとし、省略した配列は空として扱う。`sync`と`diff`の対象は次のとおり。

| プロファイル | 対象の配列（処理順） |
| --- | --- |
| `dev` | `dev` |
| `work` | `dev`、`work` |
| `personal` | `dev`、`work`、`personal` |

各項目は下表のキー1つと文字列の値からなるマップとする。各配列内の項目順は維持する。`sync`では`apt`項目を例外として先頭で一括処理する。

| キー | 値 | 管理方式 |
| --- | --- | --- |
| `apt` | Debianパッケージ指定 | 存在保証 |
| `flatpak` | FlatpakアプリID | 宣言的 |
| `uv` | Pythonパッケージ指定 | 宣言的 |
| `bun` | npmパッケージ指定 | 宣言的 |
| `npm` | `name` または `@scope/name`。末尾に `@version` を指定できる | 宣言的 |
| `cargo` | crates.io の crate名または `crate@version` | 宣言的 |
| `go` | Go tool のパッケージパス。末尾に `@version` を指定できる | 宣言的 |
| `brew` | Homebrew Formula名 | 宣言的 |
| `brew-cask` | Homebrew Cask名 | 宣言的 |
| `custom` | Custom Handler名 | Handlerによる存在保証 |
| `run` | シェルコマンド | 毎回実行 |

`dev` 配列では、`uvx playwright install chrome-for-testing` で Chrome for Testing を導入する。

設定の例:

    dev:
      - apt: build-essential
      - uv: ruff
      - bun: prettier
    work:
      - run: "git config --global init.defaultBranch main"
    personal:
      - custom: blender

パッケージキーの値は、対応するバックエンドが受け付けるパッケージ指定として扱う。各Managerは、その指定からバックエンドが導入対象として識別するパッケージ識別子を解決する。バージョン指定はこの識別子を変えず、導入するバージョンだけを指定する。

同じYAMLマップでキーが重複すると、最後に書いた値だけを採用する。重複自体は設定エラーにならないため、キーは同じマップ内で一度だけ指定する。

設定ファイルがない、YAMLとして読めない、または読み取り後の内容が上記の形式を満たさない設定は無効とする。少なくとも1つの配列に項目が必要である。`sync`と`diff`は無効な設定を検出すると、設定エラーを出力して異常終了し、パッケージ操作と`run`の実行を行わない。`dev`プロファイルでは`dev`配列に1件以上の項目が必要であり、sudo認証やホストの状態取得より先に設定を検証する。

## Personal-only Handler

`custom` Handlerのうち、linux.tsがPersonal-only Handlerとして定義している名前をPersonal-only Handlerとする。現在のPersonal-only Handlerは`blender`である。Personal-only Handlerはpersonalプロファイルのマシンでのみ目的状態を持つため、その名前は`personal`配列にだけ置く。

- `dev`と`work`では、選択した項目にPersonal-only Handlerの名前があれば、その項目を実行せず失敗として記録する。
- `personal`では、Personal-only Handlerは通常の`custom` Handlerと同じ振る舞いをする。

## Desired State

`dev` を含む全プロファイルで、選択した配列を連結し、宣言的Managerのキーごとにパッケージ識別子の集合を作る。これをそのManagerのDesired Stateとする。別のキーや選択外の配列に同じ名前があっても含めない。

| キー | 現在状態の範囲 | 識別子 |
| --- | --- | --- |
| `flatpak` | 実行ユーザーのアプリのみ。system のアプリと全 runtime は保持 | アプリID |
| `uv` | `uv tool` で導入したツール | extras と導入元を除いたパッケージ名。小文字にし、`.`、`_`、`-` の連続を1つの `-` とみなす |
| `bun` | Bun でグローバルに直接追加したパッケージ | スコープを含むパッケージ名 |
| `npm` | 実行ユーザーの npm の有効なグローバルプレフィックス1つに直接導入したパッケージ | スコープを含むパッケージ名 |
| `cargo` | 有効なインストールルートで `cargo install --list` が追跡する crate。Git 由来も含む | crate名 |
| `go` | Go の導入先直下の実行ファイル | ビルド情報のパッケージパスと、そのパスに対する `go install` の実行ファイル名 |
| `brew` | Homebrew の Formula | Formula名 |
| `brew-cask` | Homebrew の Cask | Cask名 |

Go の既定の導入先は `GOPATH` の先頭のディレクトリの `bin` とし、`GOBIN` が指定されていればその値を使う。`sync` と `diff` は次の規則を適用する。

- 導入先が既定と異なるか、ディレクトリ自体がシンボリックリンクなら、理由を報告して失敗とし、Go の削除をすべて見送る。既定の導入先が存在しないだけなら現在状態は空とする。
- ビルド情報と実行ファイル名が一致する通常の実行ファイルは、手動でコピーしたものも `go install` と区別せず管理する。リンク、バックアップ、他のファイルは保持し、混在していても識別できたツールは照合する。
- 選択した全配列で異なるパッケージパスが同じ実行ファイルに出力される場合、または出力先に管理外のファイルがある場合は、導入前に失敗として記録する。該当する出力先への導入と削除を行わず、`diff` でもその両方の予定を省く。

`apt` は未宣言を理由にパッケージを削除しない。`custom`と`run`はパッケージのDesired Stateを持たない。Custom Handlerの個別の目的状態は、この共通契約の対象外とする。`drawio`、`android-sdk`、`blender`、`musescore`、`openwhispr`、`rustdesk`、`surge-xt`は目的状態を保証する。

`blender`の目的状態は、download.blender.orgの最新安定版releaseのlinux-x64 tarballを`/opt/blender-{version}-linux-x64`（`{version}`は`数字.数字.数字`）へ展開し、`/usr/local/bin/blender`がその中の`blender`実行ファイルへのsymlinkであることとする。同じrelease versionが既に`/opt`に展開済みなら再取得せず、symlinkが目的と異なるときだけ張り直す。workプロファイルでの削除対象は、`/usr/local/bin/blender`のsymlink先が`/opt/blender-{version}-linux-x64/blender`に一致するときのsymlinkと、`/opt`直下で`blender-{version}-linux-x64`に一致するディレクトリであり、それ以外のblender関連パスは管理外として削除しない。releaseの一覧の取得に失敗した場合、またはx86_64以外のLinuxで実行した場合は失敗として記録する。

`openwhispr` は、[OpenWhispr の最新 GitHub release](https://github.com/OpenWhispr/openwhispr/releases/latest) の x86_64 Linux 向け `OpenWhispr-{version}-linux-x64.tar.gz` をユーザー領域に導入する。以下の配置先はデータディレクトリからの相対パス。データディレクトリには絶対パスの `XDG_DATA_HOME` を使い、未設定・空・相対パスなら `$HOME/.local/share` を使う。

管理対象の本体は、固定配置の実ディレクトリで、インストーラーが記録した release tag を持つものに限る。メニュー項目は、固定配置向けにこの Handler が生成する内容と完全に一致する通常ファイルだけを管理対象とする。

| 条件 | 結果 |
| --- | --- |
| 初回または release tag が異なる | アーカイブのルート `OpenWhispr-{version}-linux-x64`、実行可能な `open-whispr` と `open-whispr-app`、`resources/app.asar`、`resources/src/assets/icon.png` を確認してから、`openwhispr/app` に配置する |
| 管理下の配置が同じ tag | 本体を再取得・再展開せず、パッチ済みの ASAR を保持する |
| 専用のメニュー項目がない | 同じ tag でも `applications/open-whispr-dotfiles.desktop` を表示名 `OpenWhispr (User)` で作成し、固定配置のランチャーとアイコンを参照させる |
| 本体の配置先またはメニュー項目が管理外 | 上書きせず、失敗として記録する |
| x86_64 以外、または取得・検証に失敗 | 失敗として記録し、導入済みの旧版を保持する |
| 旧版を退避してから新版の配置に失敗 | 旧版を元の場所に戻す。復元にも失敗した場合は旧版を退避先に残し、その場所を報告する |
| 旧版の退避後、新版の配置前にインストーラーが強制終了 | 旧版は退避先 `openwhispr/.openwhispr-install-*/previous` に残る。次回実行時にも自動復元しない |

この Handler は既存の `open-whispr.desktop` を変更せず、システム版のメニュー項目を隠さない。専用の項目に MIME 型は登録しない。システムに導入済みのパッケージ、起動中のアプリ、MIME 関連付け、自動起動、sandbox の設定・権限は変更しない。

`rustdesk`の目的状態は、RustDeskのx86_64 Linux向け最新GitHub releaseに含まれる`.deb`（`rustdesk-{version}-x86_64.deb`）を導入し、既に同じrelease versionが導入済みなら再導入しないこととする。releaseの取得に失敗した場合、またはx86_64以外のLinuxで実行した場合は失敗として記録する。

`surge-xt`の目的状態は、Surge XTのx86_64 Linux向け最新GitHub release（`surge-synthesizer/releases-xt`）に含まれる`.deb`（`surge-xt-linux-x64-{version}.deb`）を導入し、既に同じrelease versionが導入済みなら再導入しないこととする。releaseの取得に失敗した場合、またはx86_64以外のLinuxで実行した場合は失敗として記録する。

`musescore`は個人用の`personal`配列に置くCustom Handlerとする。目的状態は、公式GitHub release `musescore/MuseScore`の`v4.7.6`にある`MuseScore-Studio-4.7.6.261022093-x86_64.AppImage`をFUSE不要の方式で展開した内容が`/opt/musescore-4.7.6-x86_64/`にあり、`/usr/local/bin/musescore`が、その中の`AppRun`を絶対パスで呼び出して引数をそのまま渡す実行可能なwrapperであることとする。メニュー登録と既定のファイル関連付けは変更しない。wrapperの内容は次の2行と末尾の改行に完全一致するものとする。

```bash
#!/usr/bin/env bash
exec "/opt/musescore-4.7.6-x86_64/AppRun" "$@"
```

| 条件 | 結果 |
| --- | --- |
| x86_64以外のLinux | 失敗として記録し、取得・配置を行わない |
| 配置先が実ディレクトリで、その`AppRun`が実行可能なファイル。wrapperは存在しない | 固定版が導入済みと判定し、release照会・取得・展開を行わない |
| 目的の内容の通常ファイルwrapperと既存配置がある | 特権で配置を確認する。配置先はsymlinkでないディレクトリ、`AppRun`はsymlinkでない実行可能な通常ファイルであり、配置内の全エントリはroot:root所有で、全ディレクトリはgroup・otherから書き込み不可、エントリの種類はディレクトリ・通常ファイル・symlinkだけの場合に限り、権限を修復する。通常ファイルのgroup・other書き込み権限が残る配置は、配置先トップにgroup・other双方の通過権限がない場合だけ修復可能とし、既に通過可能な配置では拒否する。一般ユーザーから`AppRun`を確認できない配置もこの条件で判定し、取得・展開は行わない。条件を満たさなければ配置を維持して失敗として記録する |
| 配置先が存在しない | 固定名のAppImageと同releaseの`checksums.sha256.txt`を取得する。対象ファイル名に完全一致する1行の有効なSHA-256とAppImageのSHA-256が一致した場合だけ展開する。展開先の`AppRun`が実行可能なファイルであることを確認してから、完成したディレクトリを配置先へ公開する |
| 配置先がsymlink、または配置先が存在して導入済み・修復可能のどちらにも該当しない | 既存の配置先を維持し、失敗として記録する |
| wrapperが存在しない | 目的のwrapperを作成する |
| wrapperが目的の内容と一致する通常ファイルで、実行可能 | wrapperを変更しない |
| wrapperが目的の内容と一致する通常ファイルで、実行不可 | 内容を維持し、実行権限を修復する |
| wrapperのパスがsymlink、通常ファイル以外、または内容が目的と異なる | 管理外のパスとして維持し、取得・配置前に失敗として記録する |
| 取得・checksum照合・展開・配置に失敗 | 失敗として記録し、未完成の展開を導入済みと判定しない |

新規配置の公開時と既存配置の権限修復時には、配置内の全ディレクトリを全ユーザーから読み取り・通過可能にし、通常ファイルを全ユーザーから読み取り可能にする。既にいずれかの実行ビットがある通常ファイルは全ユーザーから実行可能にし、実行ビットのない通常ファイルには実行権限を追加しない。ディレクトリ・通常ファイルからgroup・otherの書き込み権限を除去する。symlinkをたどって権限を変更しない。新規配置は外部から通過できないstaging内で権限を完成させてから公開する。既存配置の修復では、トップのgroup・otherアクセスを制限し、配下の補正を完了した後にトップの読み取り・通過権限を最後に公開する。

管理範囲は固定版の配置先とwrapperだけとし、別版・別経路のMuseScore、楽譜、ユーザー設定は変更しない。`diff`では共通のCustom Handler表示規則に従い、`custom: musescore`を表示する。

`opendesign`の目的状態は、次の3つを保証することとする。

- `~/mirrors/github.com/nexu-io/open-design`が`nexu-io/open-design`のcloneである。
- リポジトリ内のdaemonとwebのbuild成果物（`apps/daemon/dist/cli.js`と`apps/web/out/index.html`）がある。
- リポジトリにcdしてから`corepack pnpm exec od`を実行するwrapperが`~/.local/bin/opendesign`にある。

既存のcloneの更新は対象外とする。

`tmp-disk`の目的状態は、次の2つを保証することとする。

- `tmp.mount` unitがmaskedであり、`/tmp`がtmpfsとしてマウントされないこと。
- `/etc/tmpfiles.d/tmp.conf`が`q /tmp 1777 root root 2d`であり、systemd-tmpfilesの定期掃除で、2日以上更新のない`/tmp`直下のエントリが削除されること。

## sync

`sync` は全プロファイルで Install / Ensure Phase、状態取得、Uninstall Phase の順で環境を同期する。宣言的Managerの導入・状態取得・削除は実行ユーザーの権限で行う。

### 1. Install / Ensure Phase

最初に設定配列から全`apt`項目を収集し、1つのバッチとして処理する。その後、`apt`項目を除いた設定配列を先頭から末尾へ処理する。宣言的Managerでは、配列上で連続する同じキーの項目を1つのバックエンド操作にまとめる。`custom`と`run`はまとめない。異なるキーが挟まれたあとに再び同じキーが現れた場合は、別のバッチとして処理する。`go install`は同一バッチ内の引数でバージョンsuffixが一致している必要があり、不一致のときはバックエンドが失敗する。`flatpak` 以外の宣言的Managerと `run` の各項目は、導入済みかどうかにかかわらず実行する。

`dev`でも選択した項目の通常の更新と依存パッケージの導入を許容する。ただし、インストーラーからのAPT導入操作で導入済みのパッケージの削除が必要な場合は、APT操作を失敗として記録して後続処理を続ける。Homebrew FormulaとCaskの導入時は、Homebrewの自動クリーンアップを抑止する。`run`ではPlaywright CLIの既存ブラウザーの自動クリーンアップを抑止した環境でコマンドを実行する。

| キー | 振る舞い |
| --- | --- |
| `apt` | 設定配列中の全パッケージ値から解決したDebianパッケージ名について`dpkg-query -W`で導入済みか確認し、未導入のものだけを1回のinstall操作で導入する。全対象が導入済みなら何もしない。未導入のものがあるときだけ、install操作の前に`sudo apt update`を1回実行する。 |
| `flatpak` | 各アプリIDについて `flatpak info --user` で導入済みか確認し、未導入のものだけユーザー単位で導入する。バッチ内の対象がすべて導入済みなら何もしない。未導入のものがあるときだけ、最初の`flatpak`バッチ処理前に`flatpak remote-add --if-not-exists --user flathub https://dl.flathub.org/repo/flathub.flatpakrepo`を1回実行する。 |
| `uv` | 指定されたPythonパッケージごとに `uv tool install -q` を実行する。連続する`uv`項目は1つの処理単位にまとめるが、1パッケージずつ実行する。導入済みの already installedメッセージは出ない。 |
| `bun` | 指定されたnpmパッケージに対して `bun add -g --silent` を実行する。`bun add` の installed要約は出ない。 |
| `npm` | 指定されたパッケージに対して `npm install -g` を実行する。 |
| `cargo` | 指定されたRust binary crateに対して `cargo install --quiet` を実行する。有効なインストールルートにある導入済みcrateはCargoの判定に従って最新化または維持する。 |
| `go` | 指定されたGo toolに対して`go install`を実行する。バージョンsuffixがない値には`@latest`を付けて実行する。 |
| `brew` | 指定されたFormulaに対して `HOMEBREW_NO_ENV_HINTS=1 brew install --quiet` を実行する。already-installed警告、reinstall案内、Homebrew の環境ヒントと進捗表示は出ない。 |
| `brew-cask` | 指定されたCaskに対して `HOMEBREW_NO_ENV_HINTS=1 brew install --quiet --cask` を実行する。Not upgrading警告、Homebrew の環境ヒントと進捗表示は出ない。 |
| `custom` | 名前に対応するCustom Handlerを呼び出し、Handlerが定義する目的状態を保証する。Personal-only Handlerの適用範囲は同名の節に従う。`rustdesk`と`surge-xt`はGitHub releaseの`.deb`を`sudo apt install -y`で導入する。名前に対応するHandlerがなければ失敗として記録する。 |
| `run` | 指定されたコマンドを`bash -c`で実行する。同期ごとに必ず実行する。 |

### 2. State Read

`sync` と `diff` は宣言的Managerごとに次の規則で現在状態を取得する。

| 条件 | 結果 |
| --- | --- |
| Manager が未導入で宣言が0件 | そのManagerをスキップする |
| Manager が未導入で宣言がある | 失敗として記録する |
| Manager が導入済みで状態取得に成功 | 現在状態を Desired State と照合する。宣言が0件なら Desired State は空集合とする |
| Manager の有無・導入先・宣言・導入済み一覧・必要な依存関係を取得または解析できない | 未導入とみなさず、失敗として記録し、そのManagerの削除をすべて見送る |

### 3. Uninstall Phase

現在状態にあって同じキーの Desired State にない項目を、次の表の順で削除する。保持する項目と同期処理に必要な直接・間接の依存先、npm 本体と Node.js 同梱ツールは保持する。

| Manager | 削除の単位 |
| --- | --- |
| `brew-cask` | Cask群 |
| `brew` | Formula群。依存する側から削除し、他の Formula や Cask がまだ必要とするものは残す |
| `bun` | Bun のグローバルパッケージ群 |
| `cargo` | `cargo uninstall` で追跡中の crate群 |
| `flatpak` | ユーザーのアプリIDごと。アプリデータは保持する |
| `go` | 識別した実行ファイルのみ |
| `npm` | 同じプレフィックスのグローバルパッケージ群 |
| `uv` | uv のツール群 |

`work` のみ、このフェーズの最後に導入済みの各Personal-only Handlerの管理下パスを削除する（`blender`の削除対象は`blender`の目的状態の節に従う）。

## diff

`diff` はホストを変更しない。全プロファイルで、現在状態に Uninstall Phase と同じ削除・保持規則を適用し、同じManager順で削除予定を表示する。状態取得に失敗したManagerの削除予定と導入予定は表示せず、他の項目の表示を続ける。

Install / Ensure Phaseの予定は「設定」の表に示した配列順と各配列内の項目順に従い、1項目ずつ表示する。APTとFlatpakは導入済みの項目を省く。それ以外のパッケージ項目は、導入済みかどうかにかかわらずinstall / update予定として表示する。`custom`と`run`は同期時に呼び出すHandler名または実行するコマンドを表示する。実行できないCustom Handlerはその位置で失敗として記録する。`work`では表示の最後に、導入済みのPersonal-only Handlerを`remove custom: {name}`として表示する。

差分の有無にかかわらず、失敗がなければ`diff`は終了コード0で終了する。設定エラーは処理せずに異常終了する。
