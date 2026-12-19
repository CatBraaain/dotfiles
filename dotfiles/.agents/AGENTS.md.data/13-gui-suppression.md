## GUI 表示の抑制

エージェントはコマンド実行時に GUI ウィンドウを表示させない。playwright、chromium、storybook 等のブラウザや GUI を開くツールは headless で動かし、headless ができないものは仮想ディスプレイ上で実行する。

- headless モード・オプションがあるものはそれを使う。playwright-cli は既定 headless なので `--headed` を付けない。playwright test は `--headed` や `headless: false` を指定しない
- ブラウザの自動オープンは無効化する。storybook dev は `--no-open` を付ける
- headless が無い・不可能な GUI 起動は `xvfb-run -a <command>` で仮想ディスプレイ上で実行する。`npx playwright show-report`、chromium 等の直起動が該当する
- ユーザーに内容を見せるときは、URL や生成物のパスを伝えてユーザー自身に開いてもらう
- 例外: ユーザーが明示的に見せることを求めた場面と、公開手順を定める正本（`stealthweb display show` の VNC 公開など）に従う場面
