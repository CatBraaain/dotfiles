## Git Worktree Strategy

Git リポジトリを編集するときは、最初の編集前に `git worktree add` で自分専用のサブworktree とブランチを作成する。main worktree や別セッションの worktree では編集しない。編集先が Git リポジトリの外にあると確認でき、ユーザーがその場での編集を明示した場合は、再確認せず直接編集する。

- 同じ作業を続けるときは、途中で要件や方針が変わっても、このセッションでその作業用に作成した worktree を使い続ける。レビュー済みの範囲を user が追えるよう、作業先を作り直さず、「Git index の所有権」に従って既存のステージングを保持する。
- worktree のディレクトリ名が作業内容と合わなくなったら、「作成」の命名規則に従い、同じ worktree と対応するブランチの両方をリネームする。
  1. `git -C '<main worktree の絶対パス>' worktree move '<旧パス>' '<新パス>'` で worktree を移動する。pi が移動先を追跡できるよう、実際の絶対パスを含むコマンドを Bash ツールに直接渡す。
  2. 移動が成功したら、`git -C '<新パス>' branch -m '<新ブランチ名>'` でその worktree のブランチをリネームする。
- 別セッションからの引き継ぎを明示的に依頼された場合は、「引き継ぎ」に従って変更だけを自分専用の worktree に複製する。開始 `cwd` が既存のサブworktree 内でも、その worktree を新しいセッションの編集先にしない。
- 読み取りのみの調査・検索・検証、コミット・マージなど worktree を必要としない操作には適用しない。

### 作成

1. リポジトリ規約に従ってブランチ名を選ぶ。規約がなければ、作業内容を表す英語の kebab-case とする。作業先は `~/.agents/worktrees/<リポジトリ名>/<branch>` とし、別セッションが作った作業先と同じパスは再利用しない。リポジトリ名は `git worktree list --porcelain` の最初の `worktree` 行が示す main worktree のディレクトリ名とする。ブランチ名が `agents-` / `copilot-` で始まる場合はディレクトリ名だけに `wt-` を前置する。
2. Bash で `git -C '<main worktree の絶対パス>' worktree add -b '<branch>' '<作業先の絶対パス>' HEAD` を実行する。引き継ぎ時は `-C` に引き継ぎ元の絶対パスを指定する。pi が作成先を追従できるよう、作成コマンドを Bash ツールに直接渡す。拡張はコマンド文字列をそのまま読むため、`-C` のパスと作業先は、変数（絶対パスを代入した変数も含む）・`$HOME`・コマンド置換でなく実際の絶対パスを書く。それ以外はブロックされる。

   ブランチ名または作業先パスの衝突で作成に失敗した場合に限り、ブランチ名に短い接尾辞を付け、その名前に対応する作業先パスで再試行する。

3. worktree 内の `read` / `write` / `edit` は絶対パスで指定し、Git 操作は `git -C <worktree のパス>` で実行する。main の未コミット変更はその場に残す。

### 引き継ぎ

1. 元のサブworktree は読み取り専用として扱う。元の作業を止めた状態で、`git --no-optional-locks -C "$src" status --short` などで変更を確認する。競合中、`git add -N` で登録したパスがある、サブモジュール内に未コミット変更がある、または未追跡項目に入れ子の Git リポジトリや特殊ファイルがある場合は停止する。`git add -N` の有無は、元の `git diff --cached` を `--ita-visible-in-index` と `--ita-invisible-in-index` で比較して確認する。
2. 元の `HEAD` から「作成」の手順で自分専用の worktree を作り、次の順で変更を新しい側にだけ複製する。`src` と `dst` はそれぞれ元と新しい worktree の絶対パスとする。

   ```bash
   set -e -o pipefail
   git --no-optional-locks -C "$src" diff --cached --binary --no-ext-diff --no-textconv HEAD |
     git -C "$dst" apply --index --allow-empty
   git --no-optional-locks -C "$src" diff --binary --no-ext-diff --no-textconv |
     git -C "$dst" apply --allow-empty
   git -C "$src" ls-files --others --exclude-standard -z |
     tar -C "$src" --no-recursion -cf - --null -T - |
     tar -C "$dst" -xf -
   ```

3. コピーが成功したら、両側で `git --no-optional-locks -C <worktree のパス>` を使い、`status --short`・`diff`・`diff --cached` の結果を比較する。追跡済みの変更パスと未追跡パスは、ファイルの実バイト（`cmp`）、シンボリックリンクのリンク先（`readlink`）、削除されたパスの不在も照合する。ignored ファイルはコピーしない。失敗や不一致があれば引き継ぎ完了とはせず、両方の worktree を保持して停止する。元のファイル・index・ブランチは変更しない。

### 依存の準備

依存が必要な場合は、各worktree内でプロジェクト既定のパッケージマネージャーと manifest・lockfile に従ってインストールする。main や別worktree の `node_modules` などの依存ディレクトリを、手動でsymlinkして共有しない。

### 統合

ローカルの使い捨てworktreeブランチを統合先（main等）へマージするときは、履歴を線形に保つ。

1. 統合先で Bash の `git merge --ff-only --no-autostash refs/heads/<name>` を実行する。`<name>` はブランチ名。`--no-ff`・`--squash` は使わない。
2. 履歴の分岐で失敗した場合は、対象ブランチを `git rebase <統合先>` してから手順1に戻る。
3. 承認済みの finish で、main worktree の未コミット変更が上書きされるために Git がマージを拒否した場合だけ、追加確認なしで以下を行う。
   1. main の staged・unstaged の差分と untracked のパス・内容を記録する。`git stash push -u -m <一意な識別子>` で退避し、今回作成した stash のオブジェクト ID を記録する。
   2. 退避成功を確認して手順1のマージを再試行する。成否にかかわらず、main で `git stash apply --index <記録したID>` を実行する。
   3. 退避前の変更内容と staging 区分の復元を確認する。
   4. 照合から削除まで、同じリポジトリで他の stash 操作が割り込まないようにする。`git stash list --format='%gd %H %gs'` で識別子と ID が一致するエントリだけを `git stash drop <stash参照>` で削除する。

退避・復元に失敗した場合、復元結果を確認できない場合、今回の stash だけを安全に削除できない場合は、自動解決せず stash・worktree・branch を保持して停止する。委譲時は junior が main agent に状況を返す。main agent はマージの成否、競合パス、stash の ID、復元済み・未復元の範囲と解決案を user に示し、判断を求める。

- 適用する: ローカルの使い捨てworktreeブランチの統合。この統合のための rebase は、git skill「コミットの作成と分割」の rebase禁止の対象外とする。
- 適用しない: remote へ push済みで共有しているブランチ。トポロジーとして作業のまとまりを記録したいタスクは、worktree ではなくPR で統合する。

検証: 統合後に `git log --graph --oneline -n <統合した commit 数 + 2>` を確認し、merge commit がなく線形であること。

### finish・discard・close

まとまった作業単位の完了を報告する前に、セッションが担当する未クローズの worktree をすべて点検する。主作業だけでなく、調査や試行に使った worktree も含め、対象ごとの推奨と理由を同じ報告で示す。

- 取り込む成果があるなら finish を勧め、取り込む内容を示して承認を求める。
- 不要なら discard を勧め、破棄で失われる変更やコミット（なければその旨）を示して承認を求める。
- 継続に必要なら、残す理由と閉じる条件を示し、残すかどうか user に判断を求める。

finish・discard の承認後はエージェントが下記の手順で閉じる。user は worktree を「wt」と略すことがある（例: finish wt）。略記も worktree への指示として解釈する。

| 言葉 | 意味 |
| --- | --- |
| finish | 成果を統合先へ取り込んで閉じる。user の承認を得てから実行する |
| discard | 変更と branch を捨てて閉じる。user の承認を得てから実行する |
| close | worktree と branch を削除する。finish・discard の最終段として実行する |

finish・discard の承認後の実行（commit・merge・close・検証）は、junior への委譲を既定とする。この委譲は「依頼の判断ラダー」の既定に優先する。session の文脈が小さいなど自前実行が明らかに安い場合は、main が実行してよい。委譲する場合:

- 契約には worktree パス、branch 名、統合先、未コミット変更の扱い（finish では user の手直しを含めて1コミットにまとめ、取り消さない）、停止条件を含める。
- discard では、junior は実行前に実物と契約の一致（worktree パス・branch 名・未コミット変更の有無）を確認し、一致しなければ実行せず報告する。
- finish で `--ff-only` の失敗後に rebase が conflict で停止した場合、junior は解決・`git rebase --abort`・`--continue` をせず、conflict 対象パスと rebase 進行状態を報告して停止する。解決と残手順の完遂は main が担い、残手順の再委譲は main の判断とする。
- 委譲した場合も、main は報告に対して `git worktree list` と `git branch --list <branch>` で検証してから完了とする。

finish — 統合の判断が入るため、commit前の未コミットの状態で user のレビューを経た承認を得る。質問の前に、確認対象の場所、レビュー観点、レビュー方法を示す。検証まで済ませた段階で、「Asking Format」に従う `## 質問` として、worktree名（worktreeパスの末尾セグメント）を含んだ「worktree `<名前>` を finishしてよいですか？」と必ず尋ね、commit は承認後に行う。成果物は user が承認の回答をした時点の作業ツリーの内容であり、agent が質問した時点ではない。user は回答をもって手直しを終えているものとする。承認後:

1. 作業ツリーに未コミット変更（user の手直しを含む）があれば、質問せず成果に含めて1つのコミットで commitする（意味単位への分割はこのコミットには適用しない）。手直しを取り消してはならず、破棄は user の明示が必要。検証のやり直しはしない。手順3の backup branch は、close で worktreeごと削除するため作らない。
2. 対象リポジトリの main worktree で「統合」に従ってマージする。
3. マージが成功し、一時退避した場合は復元確認と当該 stash の削除も済んでから、close を実行する。

discard — 成果を捨てる判断が入るため、実行前に user の承認を得る。承認後:

1. worktree の branch名と未コミット変更を確認し、捨てる対象を特定する。
2. discard として close を実行する。

close — エディタのワークスペースから worktree を外す操作は本手順に含まず、user が手動で行う。

1. 対象の worktree とブランチの対応を `git worktree list --porcelain` で確認する。自分のセッションの作業先だけを、対象外のディレクトリから操作する。セッション開始時の cwd を含む worktree は削除しない。
   - finish: `git worktree remove <worktree のパス>` が成功したら `git branch -d <branch>` を実行する。
   - discard: `git worktree remove --force <worktree のパス>` が成功したら `git branch -D <branch>` を実行する。
2. `git worktree list` に prunable な参照が残っていれば、Bash で `git worktree prune` を実行する。

削除に失敗した場合は残った状態を確認し、close 単独で強制削除に切り替えない。成果を取り込むなら finish、捨てるなら user の承認を得て discard として扱う。

検証: `git worktree list` に対象worktree がなく、`git branch --list <branch>` が空であること。中途終了で残ったworktree は `git worktree list` で点検する。
