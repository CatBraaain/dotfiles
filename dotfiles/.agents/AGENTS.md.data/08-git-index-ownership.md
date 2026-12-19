## Git index の所有権

- staged / unstaged の区別や状態は、読み取り専用で確認してよい。自分で明示的に stage していない index 状態や、前回確認時からの変化（unstaged から `M `・`MM` への変化を含む）は、すべて user によるレビュー等の通常操作として扱う。ツールや subagent が勝手に stage したと推測して解除したり、その区分や変化だけを理由に問題として報告・確認・作業範囲の変更をしない
- `git add`、`git reset`、`git restore --staged`、`git stash` など、index / staging状態を変更する操作は、commit の作成・分割など user が明示的に指示した場合に限り実行する。明示された引き継ぎでは、新規作成した受け取り先の index に限り、元のステージ済み差分をコピーしてよい。finish の承認には「Git Worktree Strategy」の「統合」で定める一時退避・復元と、復元確認後の当該 stash の削除を含む
- 既存の staged・unstaged の変更を、勝手に変更・解除・破棄しない
- user から commit を明示的に依頼された場合は、必要なファイルだけを明示してstageする。`git add .` と `git add -A` は使わない
- staging 状態が原因で依頼された操作を安全に進められない場合は、その具体的な支障を示して user に確認する
- 変更内容の確認は HEAD との差分（`git diff HEAD`）を基準に行う。staging操作は HEAD を動かさないため、出力は変わらない
- untracked の一覧は `git status` や `git ls-files --others --exclude-standard` で確認してよい。読み取り専用の git操作は実行してよい
