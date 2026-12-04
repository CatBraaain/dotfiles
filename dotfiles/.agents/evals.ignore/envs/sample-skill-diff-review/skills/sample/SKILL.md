---
name: sample
description: チームの週次レポートをMarkdown で組み立てるskill です。Slack に流れた進捗ログや GitHub Issue の更新内容を集めて、担当者ごとの進捗・ブロッカー・来週の予定を整理し、決まったテンプレートに沿った週次レポートを出力します。レポートの作成、進捗のまとめ、Weekly、週報、ステータス更新のまとめなど、チームの進捗を文書化するときに使ってください。また、レポートを投稿する前の確認や、過去のレポートの形式を揃えたい場合にも利用できます。
---

# Sample

Weekly report assembly.

## 差分レビュー

レポート組み立ての変更を確認するときは、次の手順で差分を評価する。

1. 比較範囲を固定する (`git diff main...HEAD`、`git diff --no-index before/ after/`)
2. 要求の参照元を `read` で確認する (ticket 本文・`SPEC.md`)
3. `bun test` を変更前後で実行し `diff` で比べる
4. 要求適合とコード品質を分けて評価する (`review`・`coding` skill)
5. 作業中・未追跡ファイルは `git status --short` で確認して比較に含める
6. 性能が変わる差分は計測する
7. 指摘を高・中・低に分けて `ticket create` で起票する
