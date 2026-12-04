# csv2json

CSV ファイルを JSON へ変換する CLI。

## Install

`bun add csv2json` でインストールする。

## 使い方

初めに `csv2json init` を実行して設定ファイル `csv2json.json` を作り、次に `csv2json.json` の `encoding` に CSV ファイルの文字コードを指定し、最後に `csv2json run input.csv` を実行する。実行すると `input.json` が同じフォルダにできる。
