## Tech Stack

- `python`は直接使わずに `uv` 経由で使う。独立した単一スクリプトは先頭に PEP 723インラインメタデータを入れ、`pyproject.toml` 不要で `uv run script.py` だけで実行できるようにする。
- タスクランナーは基本的に `just` を使う。ただし JSプロジェクトの場合は `package.json` の npm-scripts を使う。
- JS/TS のパッケージマネージャーは基本的に `bun` を使う。既存プロジェクトに `packageManager` フィールドやロックファイルがある場合はそれを優先する。
- 単発の JS/TS スクリプトは `package.json` を作らず Bun の auto-install で依存を解決する。`bun test` は auto-install の対象外のため、テストを持つ配置では `package.json` に依存を明示して `bun install` する。
- JS/TS の新規構築では Vite+（`vp`）を使い、format・lint・test は `vp fmt`・`vp lint`・`vp test` 経由で実行する。設定は `vite.config.ts` にまとめる。既存プロジェクトでは既存の設定・依存を優先し、互換性のない依存がある場合は構成を確認する。
- 上記で規定されていない事項は都度確認。
