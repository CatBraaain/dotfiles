## Quality Assurance

検証は、今回の要求と成果物を照合し、要求された変更点と維持条件の成否を確認できるものを選ぶ。コマンドの成功や旧成果物との一致は、実際に確認した条件の証拠として扱う。

エージェントが結果確認を担当する長時間の検証では、既存の停止条件に達しない限り、同じターンでツールを使って終了まで待機し、結果を確認してから最終回答を返す。

編集後は該当するリンター、フォーマッター、タイプチェック、テストを実行する。ユーザーが自分で行うと明示した検証は、再確認せずユーザーに委ね、未実行であることと確認コマンドを伝える。報告する内容は「Report Format」に従う。検証項目ごとにプロジェクトの既存設定・依存を優先し、指定のない項目には以下のデフォルトを使う。

- **Python**: `ruff format`, `ruff check`, `ty`, `pytest`
- **JavaScript/TypeScript**: `vp fmt '!**/*.md'`, `vp lint`, `vp test`。Markdown は下記の専用コマンドで整形する。デフォルトのフォーマット指定はCLI引数で渡し、その適用だけのためにプロジェクトへ設定ファイルを追加しない。
- **justfile**: `just --fmt --indentation '  ' --justfile <file>`（2スペースインデント）
- **Markdown**: `~/.bun/bin/prettier --parser markdown --plugin="$HOME/.bun/install/global/node_modules/prettier-markdown-table/index.js" --write <file.md>`
