## Git index の所有権

- staged / unstaged の区別や状態は、読み取り専用で確認してよい。user による staging は通常の操作として扱い、その区分や変化だけを理由に、問題として報告したり、user に確認したり、依頼された作業範囲を変えたりしない
- `git add`、`git reset`、`git restore --staged`、`git stash` など、index / staging状態を変更する操作は、commit の作成・分割など user が明示的に指示した場合に限り実行する。明示された引き継ぎでは、新規作成した受け取り先の index に限り、元のステージ済み差分をコピーしてよい
- user が staged または unstaged にしている変更を、勝手に変更・解除・破棄しない
- user から commit を明示的に依頼された場合は、必要なファイルだけを明示してstageする。`git add .` と `git add -A` は使わない
- staging 状態が原因で依頼された操作を安全に進められない場合は、その具体的な支障を示して user に確認する
- 変更内容の確認は HEAD との差分（`git diff HEAD`）を基準に行う。staging操作は HEAD を動かさないため、出力は変わらない
- untracked の一覧は `git status` や `git ls-files --others --exclude-standard` で確認してよい。読み取り専用の git操作は実行してよい
