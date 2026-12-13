# retry の動作調査 (2026-12-13)

`src/retry.ts` の `retry` が失敗をどう扱うか。

## 結果

| 観点 | 動作 |
| --- | --- |
| 再試行回数 | `policy.maxAttempts` 回まで。`attempt` は 1 から数える |
| 待ち時間 | `baseDelayMs * 2 ** (attempt - 1)`。1 回目の失敗後は `baseDelayMs`、2 回目はその 2 倍 |
| 打ち切り時の error | `RetryExhaustedError`。`attempts` に回数、`cause` に最後の error |
