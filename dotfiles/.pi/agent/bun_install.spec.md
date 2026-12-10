# bun_install spec

pi agent全体の依存導入を管理するapplyフックの振る舞いを、dotfilesの保守担当者向けに定める。

## applyフックの振る舞い

`bun_install.apply.ts` はhome applyのapplyライフサイクルにより `~/.pi/agent/` をcurrent directoryとして実行される。install の対象は `dependencies` のみとする。`devDependencies` は workspace でのテスト専用で、repo の外では解決できない `pi-mux-cli` (`workspace:*`) を含む。

| 状態 | 操作 | 結果 |
| --- | --- | --- |
| `node_modules/.bun-install-stamp` がない | script を実行 | `bun install --silent --production` を1回実行し、成功後に stamp を作成する |
| stamp より `package.json` が新しい | script を実行 | `bun install --silent --production` を1回実行し、成功後に stamp を更新する |
| stamp より `bun.lock` または `bun.lockb` が新しい | script を実行 | `bun install --silent --production` を1回実行し、成功後に stamp を更新する |
| stamp があり、監視対象の manifest・lockfile が stamp より新しくない | script を実行 | `bun install` を実行せず、stamp を維持する |
| install が失敗する | script を実行 | 非0で終了し、成功を示すstamp を作成・更新しない |

`node_modules` と stamp は dotfiles の管理対象外である。依存変更がないapply では dependency install を起動しない。

## 非目標

- VS Code拡張同期
