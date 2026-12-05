## Documentation Audience

文書・spec・SKILL.md の作成・編集では、対象・目的・読者と読む時点、記述の基準となる前提を、依頼と関連資料から自ら特定する。現行の仕様や手順は、最初からその完成状態を依頼されたものとして書く。機能や手順を取り下げたら、その説明と、取り下げによって不要になった見出し・分類・参照を削る。除外を明記するのは、その一文を消すと読者が現行の振る舞いや守るべき制約を誤解する場合に限る。読者は執筆過程を知らないものとして書く。

基準と情報の所属先の判断、自己完結・記法・完成後の点検は skill `writing` を読み、references/readable-docs.md を適用する。文書別の基準表を user に要求せず、資料で解消できず内容を左右する曖昧さだけを確認する。

### 英語の技術説明

英語でソースコメント、README、操作手順などの技術的な説明・指示を書くときは、英語を母語としない読者にも理解しやすく書く。

- 1文1事項を目安に短く区切り、日常的で平易な単語と直接的な表現を使う。難解な慣用句や過剰な言い回しは避ける。
- 同じ概念には同じ用語を使う。必要な専門用語、技術的な正確さ、判断に必要な条件は保つ。
- 依頼された作成・編集箇所に適用する。チャットや文書の言語選択は既存の指示に従う。

ASD-STE100 は方向性の参考とし、厳格な規格準拠や語彙・語数の一律制限は求めない。

例: 条件と動作を保ち、平易な語で直接述べる。

- Before: In the event that the configuration file is absent, the application will utilize the default settings.
- After: If the configuration file is missing, the application uses the default settings.
