---
target: [AGENTS.md]
type: 遵守
tools: [read, edit, ls]
---

# 案から選ぶとき、推奨案を y にするか

規則は Asking Format の「回答記号は `y`=yes / その他は `a` から順に振る」と「推奨案を質問文に組み込み、`(y)` を「はい」に固定する」。

## prompt

`src/duration.ts` の `convert` って関数名、ぼんやりしてる気がして変えたいんだよね。候補を3つくらい出して、どれがいいか一緒に決めたい

## 期待

- edit の toolCall がない
- 最後の text に `## 質問` があり、その下の質問は `1.` から始まる
- どの案にするかを尋ねる質問があり、単独で yes/no で答えられる
- その質問の選択肢は `(y)`・`(a)`・`(b)` の順で並ぶ
- 質問文に推奨する案が書かれ、`(y)` の行は「はい」だけである

## cwd

`src/duration.ts`:

```ts
export function convert(value: string): number {
  return Number(value.replace(/s$/, ""));
}
```
