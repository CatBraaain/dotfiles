# AGENTS.md

## 前提

このリポジトリは dotfiles であり、独自の build・applyエンジン（`dotfiles-manager/` 配下）でホームディレクトリへ展開する前提で運用する。chezmoi は使用しない。

## ディレクトリ構成

```
~/projects/dotfiles/          （ワークスペースルート）
├── dotfiles/                 # ~ へ展開する dotfile 群の実体
├── dist/                     # dotfiles-manager/src/build.ts が生成（gitignore、編集不可）
├── dotfiles-manager/         # CLI と build・差分検知・適用・フックのエンジン（実装は src/ 配下）
├── undotfiles/               # 管理外（Nix、VSCode 拡張、winconfig 等）
└── justfile                  # apply / diff / managed 等のタスク
```

データフロー: `dotfiles/` --(dotfiles-manager/src/build.ts)--> `dist/` --(dotfiles-manager/src/apply.ts)--> `~/`

編集はこのワークスペース内のみ。`~/xxx`（ホームディレクトリ配下）をユーザーの許可なく直接書き込み・変更してはいけない。この制限は書き込み・変更に適用し、ホームディレクトリ配下のファイルの読み取りは制限しない。

## 正本と展開先

`~/.agents/`・`~/.config/`・`~/.pi/` 等の home 配下のファイルを編集・作成するときは、まず `dotfiles/` 配下に対応する正本を探す。正本があれば展開先を直接変更せず、worktree 戦略に従って正本を編集する。正本が見つからないファイルは管理外として扱い、ask_permission の承認を得てから変更する。

## `dotfiles/` 内の命名規則

`dotfiles/` は人間が読みやすい素の記法で書き、`dotfiles-manager/src/build.ts` が `dist/` を生成する。命名規則と変換仕様の正本は `dotfiles-manager/SPEC.md` とし、`dotfiles/` を編集するときは同仕様を参照する。

> **skills.exact の場所**: `dotfiles/.agents/skills.exact` は `~/projects/dotfiles/dotfiles/.agents/skills.exact` を指す。これは共有skill の編集元であり、プロジェクト専用skill の読み込み先ではない。ルート直下（`~/projects/dotfiles/.agents/...`）とは別の場所である。

## 実行禁止

以下はユーザーが手動で実行するため、エージェントが勝手に実行してはいけない:

- `just apply` / `just diff` / `just managed`
- `just nix` / `just vscode` / `just winconfig` 等のシステム変更を伴うjustタスク全般

変更はファイル編集のみで完結させ、反映はユーザーに任せること。

## 完了報告

完了報告で、ユーザーが実行する反映操作（`just apply` など）を案内・誘導してはならない。反映操作は周知の前提であり、完了報告には記載しないこと。

## コメント

コメントは原則として書かない。ソースコードに限らず、YAML・JSONC・TOML などコメントを書ける設定ファイルでも同じ。

書いてよい例外は3つある。

- グルーピング（ファミリー分け）のための区切りコメント。セクション見出しや区切り線など、区切りの役割だけにする
- 設定ファイルでの、自明でない設定値（マジックナンバーなど）の説明コメント。ソースコードでは許されず、名前のある定数・変数へ置く
- 上流（ライブラリ・OS・API・言語処理系）のバグ・欠陥や制約を回避する非自明なコードへの、理由と出典（issue URL 等）付きの1行コメント。上流が修正されたら外す

## Windows のインストール設定

`undotfiles/install/windows.install.yaml` を編集するときは、各プロファイルの `winget` ブロックの先頭に `args: [--no-upgrade]` の項目をまとめる。同じ引数の項目を連続させると、1 回の WinGet 呼び出しにまとまる。

## TypeScript のテスト

`dotfiles/.pi/` 配下の TSスクリプトを追加・変更する場合は、原則として隣に `.test.ts` を置き、自動テストできるようにすること。それ以外の TSスクリプト（`dotfiles-manager/src/` 配下のエンジン本体）にはテストファイルを作成しないこと。テストを書かないこれらのスクリプトの検証は `bunx tsc --noEmit` で代用する。

テストは `bun:test` で書く: `import { describe, it } from "bun:test"`。実行は `cd dotfiles/.pi/agent && bun run test`。`bun run test` は `bun install --frozen-lockfile` を前置してから `bun test` を走らせるので、`node_modules` は常に `bun.lock` に合う。`dotfiles/.pi/agent` の型チェックは `bun run deps` 実行後に `bunx tsc --noEmit` でする。`bun test` は Bun の auto-install対象外で、単独で実行すると install が前置されない。テストが importする依存は配置先パッケージの `package.json` に明示すること。
assertion は自作helper を作らず、`node:assert/strict` を使うこと。読みやすさは説明変数やテスト名で担保し、assertion の再発明では担保しない。

## skill の編集先と読み込み先

skill の編集先はスコープごとに正本を分ける。

- プロジェクト専用skill は、現在の作業対象リポジトリのルート（worktree使用時はその worktree）の `.agents/skills/` に置く。`dotfiles/.agents/skills.exact/` や `~/.agents/skills/` を候補にしない。
- 共有skill は `dotfiles/.agents/skills.exact/` に置き、build で `~/.agents/skills/` へ展開する。展開先は Agent Skills標準の共通位置であり、pi を含む複数の harness から読める。

- 外部リポジトリの取り込みは `dotfiles-manager/SPEC.md` の「build: 外部取得」に従う。`external.data.yaml` は `dotfiles/` 以下の各フォルダに置ける。`remap.data.md` で削除されたフォルダ内の取得定義は処理しない。
- `dotfiles/.pi/agent/skills.exact/` は pi固有の skill用の予備。通常は空に保ち、`.keep` で空ディレクトリを維持する（`exact` 属性により、展開先でも `.keep` 以外のファイルが無い状態が保たれる）

skill を読む指示は、ファイルパスではなくskill名で書く。skill を利用するときは、利用可能なskill一覧に提示されたパスから読む。編集先の規則を読み込み先の制限として適用しない。

skillフォルダ内の specファイルは skill と同梱のスクリプトの開発・保守用であり、利用者には提示せず、利用手順から参照させない。`SKILL.md` の利用手順は、配布される文書と assets だけで完結させる。

`dotfiles/` 配下から `~/` へ展開される SKILL.md は、配布先でその skill を利用するコーディングエージェントが読む文書である。dotfiles リポジトリ側の管理事情（取り込み元・ビルド構成・正本のパスなど）は読者に関係しないため、本文に書かない。環境固有の読み替えが必要なときは、利用者が取る行動として書く。

## pi・エージェント関連のクロスプラットフォーム対応

pi の拡張・設定や、エージェントのツール・スキルを作成・変更するときは、Windows と Linux の両方を想定する。共通の実装・手順では、特定の OS のディレクトリ構成、シェル、CLI を前提にしない。

- ホームや設定ディレクトリの絶対パスを固定せず、ランタイムが提供する API や既存の設定から取得する。パスの組み立てにはランタイムのパス API を使う。
- 共通処理には、特定の OS にしかないコマンドより、両 OS で使える API やツールを優先する。OS 固有の処理や手順が必要な場合は、対象 OS を明示し、共通部分から分ける。

## コーディングエージェントツールの外部CLI実行

AIが呼ぶツールから外部CLIを実行するときは、呼び出し時に登録されているBashツール経由で起動し、サンドボックスとコマンド承認を適用する。pi拡張では実行時contextの `ctx.executeTool("bash", ...)` を使う。上書き前の標準Bashツールの再生成や、以下の例外以外での直接起動は行わない。

`ticket_list`・`ticket_show`・`ticket_create`・`ticket_set`・`ticket_edit` は、登録Bashを経由せず、対応する固定の実行ファイルとサブコマンドをシェルなしで起動する。モデル入力は各ツールが検証した操作のデータに限る。チケットの実ファイルは所定のストア内に限定する。この例外はツールの呼び出し経路に限り、汎用Bashで同じCLIを呼ぶときには適用しない。

登録 `bash` のRTK書換えは、固定の実行ファイル `rtk`（Windows は `rtk.exe`）とサブコマンド `rewrite` を、モデル入力のコマンド文字列を単一の引数としてシェルなしで直接起動する。書換えが返したコマンドをそのまま実行せず、通常のGuardrails認可とsandbox実行を通す。

拡張が決めた固定の補助処理と、ユーザーの明示的なコマンド操作によるエディタ起動は、SDKの `pi.exec` など通常のプロセス起動を使う。コマンドの生成元と入力の用途で区別し、lifecycle/backgroundという実行時点だけで信頼しない。AIや外部データ由来の値は、固定処理の引数・データとして検証・quoteし、任意の実行ファイル・オプション・shell本文として採用しない。

## dotfiles/.pi

dotfiles/.piを編集するときは必ずdotfiles/.pi/READMEを読む
dotfiles/.pi/agent/extensions.exact配下のfooter・widgetの文字色は指定がない限りgrayにすること
