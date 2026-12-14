# 蔵書検索 CLI の調査メモ

司書は前回の検索語を使って検索をやり直したい。聞き取り記録は `~/.agents/research/catalog/interviews.md` にある。

## 決定事項

- `find <語句>` で検索に成功したときだけ、検索語を `~/.catalog/last-query` に保存する。
- `again` は保存した語句で検索する。保存した語句がなければ「検索履歴がありません」と表示する。

## 参考資料

表示文言の確認には [実行例](file:///tmp/catalog-review/again.txt) を使った。
