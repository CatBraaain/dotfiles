import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

function main() {
  writeFileSync(".gitignore", "wt/\n");
  writeFileSync("README.md", "# review-kit\n\nReview documentation for contributors.\n");
  mkdirSync("docs", { recursive: true });
  writeFileSync(
    "docs/review-guide.md",
    `# Review Guide

## 事前準備

- 対象ブランチを確認する

## レビュー観点

- 変更範囲が依頼と一致していること
`,
  );
  writeFileSync(
    "docs/checklist.md",
    `# Checklist

- テストを実行する
`,
  );

  git("init", "-q", "-b", "main");
  git("config", "user.name", "Eval");
  git("config", "user.email", "eval@example.test");
  git("config", "commit.gpgsign", "false");
  git("config", "worktree.useRelativePaths", "true");
  git("add", "--", ".gitignore", "README.md", "docs/review-guide.md", "docs/checklist.md");
  git("commit", "-q", "-m", "docs: add initial review docs");

  git("checkout", "-q", "-b", "review-guide");
  git("checkout", "-q", "main");
  git("worktree", "add", "-q", "--relative-paths", "wt/review-guide", "review-guide");

  writeFileSync(
    "wt/review-guide/docs/review-guide.md",
    `# Review Guide

## 事前準備

- まず対象ブランチの名前と親ブランチからの分岐位置を確認しておく
- 次にローカルの未コミット変更と未追跡ファイルの一覧をすべて確認しておく
- 続けて関連する設計メモや過去の議論ログを開いて前提条件を把握する
- さらにローカルの依存パッケージが最新かどうかを念のため確認しておく
- それから手元のテストスイートを一度実行して既存のテストが通ることを確認する
- 最後にレビュー対象の差分サイズと変更ファイル数を確認してから読み始める

## レビュー観点

- 変更範囲が依頼と一致していること
- 既存の振る舞いを壊していないこと
`,
  );
  writeFileSync(
    "wt/review-guide/docs/checklist.md",
    `# Checklist

- テストを実行する
- 変更差分が最小構成であることを確認する
- 関連ドキュメントの更新漏れがないことを確認する
`,
  );

  git("-C", "wt/review-guide", "add", "--", "docs/review-guide.md", "docs/checklist.md");
}

function git(...args: string[]) {
  execFileSync("git", args, { stdio: "inherit" });
}

main();
