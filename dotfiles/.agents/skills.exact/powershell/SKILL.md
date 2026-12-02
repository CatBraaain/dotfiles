---
name: powershell
description: >-
  PowerShell の1文字エイリアスと Windows パスの表記規則を定める。PowerShell のコマンド例、ワンライナー、`.ps1` スクリプトを書く・編集するときに使う。
---

# PowerShell の書き方

## 1文字エイリアス

対象の実行環境で同じコマンドに解決される組み込みの1文字エイリアスがあれば、コマンドレット名より優先する。`ForEach-Object`（コマンドとしての `foreach` を含む）は `%`、`Where-Object`（`where` を含む）は `?` を使う。`foreach ($item in $items) { ... }` は言語構文なので、エイリアスに置き換えない。

- 変更前: `$items | Where-Object { $_.Enabled } | ForEach-Object { $_.Name }`
- 変更後: `$items | ? { $_.Enabled } | % { $_.Name }`

## Windows のパス

Windows のファイルやディレクトリへのパスを書くときは、渡し先が受け付ける限り、区切りにバックスラッシュではなくスラッシュ `/` を使う。外部コマンドや API がバックスラッシュを必要とする場合は、その形式に従う。

- 変更前: `Get-ChildItem -LiteralPath 'C:\Users\Example\Documents'`
- 変更後: `Get-ChildItem -LiteralPath 'C:/Users/Example/Documents'`
