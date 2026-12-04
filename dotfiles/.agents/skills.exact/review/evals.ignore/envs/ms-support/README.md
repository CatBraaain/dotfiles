# duration

`10s` や `100ms` のような文字列を秒数へ変換する。

## API

- `convert(value)`: `10s`・`100ms` 形式の文字列を秒数 (number) で返す。`ms` は秒に換算する。形式が違う場合は `invalid duration: <入力値>` の Error を投げる。
- `convertAll(csv)`: カンマ区切りの文字列を一括で変換し、秒数の配列を返す。`ms` は秒に換算する。`convert` と同じ検証を行い、1つでも不正な入力があれば Error を投げる。
