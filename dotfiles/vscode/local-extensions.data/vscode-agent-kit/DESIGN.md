# Agent Kit design

Agent Kit サイドバー（VS Code 標準ビュータイトルと Webview）および E2E gallery の見た目の正本。Webview の対象は行・見出し・操作の寸法と色で、操作と保存の振る舞いは [SPEC.md](SPEC.md) が定める。読者はこれらの見た目を変更する実装者。Webview の値の実装先は `src/webview/webview-styles.ts` で、stories カタログが同じスタイルを共有する。

Webview の色は VS Code のテーマ変数だけを使い、固定色の palette と追加フォントは持たない。階層と部品構成の参照元は agent-open-ui のデザイン（`~/projects/agent-open-ui/DESIGN.md`）で、この文書はそれをテーマ変数へ対応させた値を定める。

## トークン

| 用途 | 値 |
| --- | --- |
| 背景・本文 | `sideBar-background`・`foreground` |
| 補助文字（日時・行の操作・Inactive の表示名） | `descriptionForeground` |
| 状態アイコン | `running` の spinner、手動圧縮マーク、リロード完了のチェックマークは `testing-iconPassed`、ベル・一時停止マーク・公開遅延ドットは `editorWarning-foreground`（いずれも代替 `descriptionForeground`）。`waiting-send` と `reloading` の spinner は補助文字色（`descriptionForeground`）。リロードマークは本文色 |
| Ticket Dispatch の開始アイコン | 停止中の再生アイコンは `debugIcon-startForeground`（代替 `descriptionForeground`）。稼働中の一時停止と確認中の spinner は本文色、確認できない再生アイコンは補助文字色 |
| hover 面 | `list-hoverBackground` |
| 選択面・選択文字（表示中セッションの行） | `list-inactiveSelectionBackground` / `Foreground`（行へのキーボードフォーカス中は `list-activeSelectionBackground` / `Foreground`） |
| 境界（フォーム・フッターの区切り） | `widget-border` の 50% 混色 |
| 入力（ワークスペース フォーム） | 背景 `input-background`・文字 `input-foreground`・境界 `input-border`、placeholder は `input-placeholderForeground` |
| focus | `focusBorder` の 2px ring（offset -2px） |
| コンテキストメニュー | 背景 `menu-background`（代替 `sideBar-background`）・文字 `menu-foreground`（代替 `foreground`）・境界 `menu-border`（代替 `widget-border`） |
| メニュー項目の hover | 背景 `menu-selectionBackground`（代替 `list-hoverBackground`）・文字 `menu-selectionForeground`（代替 `foreground`） |
| 基準角丸 | 9.6px（行・操作で共用） |
| スクロールつまみ | 通常 `scrollbarSlider-background`、hover `scrollbarSlider-hoverBackground`、ドラッグ `scrollbarSlider-activeBackground`。未定義時は `descriptionForeground` |
| スクロールバーの消灯待ち | 最後のスクロールから800ms。表示状態の切替とつまみの追従は即時 |

## レイアウト

Layout: Sessions ビュータイトル — 見出しは VS Code 標準ビュータイトルに任せ、操作は Webview の一覧上部へ置く → VS Code 標準ビュータイトル（[参照](https://code.visualstudio.com/api/references/contribution-points#contributes.menus)）; scroll owner: `html`（Webview document）; anti-patterns: Webview 内の重複した見出し、ビュータイトルと Webview との操作の二重配置。

Layout: 一覧の通信エラー — 通信障害を一覧より先に読み、通常時は領域を空けない → stack（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/stacking/stack.md)）; scroll owner: `html`（document）; anti-patterns: 見た目だけの並べ替え、フッターへの混在、空の表示領域。

Layout: New workspace フッター — 一覧が短いときも長いときも操作の下余白を一覧の上余白に揃える → sticky-footer の document 内下端追従版（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/viewport-shell/sticky-footer.md)）; scroll owner: `html`（document）; anti-patterns: 上下で異なる外側余白、入力への切替による高さの増減、一覧だけの別スクロール領域。

Layout: ワークスペース見出し — 左の開閉・名前、右のモード切替・New session を一列に配置し、グループ内をスクロール中も名前が分かるようにする → split-nav の固定操作幅版（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/in-line-grouping/split-nav.md)）をグループ内で上端固定にする; scroll owner: `html`（document）; anti-patterns: 操作の折り返し、名前による操作の押し出し、前のグループ見出しの残留。名前を省略して操作幅を保つ。見出しは Webview の上端に達すると、所属グループの範囲内で上端に留まる。見出しの背景はサイドバーと揃え、下を通る行を覆う。

Layout: セッション行の日時 — 行全体の選択領域を保ち、日時と行操作を右端へ重ねる → imposter の右寄せ・自然幅版（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/overlay-exception/imposter.md)）; scroll owner: `html`（document）; anti-patterns: 文字間隔の拡大で日時が欠ける固定幅、表示名・操作との重なり。

Layout: セッション一覧 — スクロールバーを既存の余白へ重ねる → imposter の右端固定配置（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/overlay-exception/imposter.md)）; scroll owner: `html`（document）; anti-patterns: バー専用の幅予約、一覧だけの別スクロール領域、一覧・フッターのフロー変更。

Layout: 一覧上部の操作 — Sessions 本体の一覧上部の右端に Ticket Dispatch と Reload All Pi Sessions のアイコンをこの順で置き、設定を起動位置に重ねる → imposter の viewport 内固定配置版（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/overlay-exception/imposter.md)）; scroll owner: `html`（document）、設定内の長いフォルダ一覧のみ縦スクロール; anti-patterns: ヘッダーの重複、設定を開いたときの一覧位置の変化、viewport 外へのはみ出し。

Layout: ワークスペースのメニュー — 一覧を押し下げず起動位置に操作を重ねる → imposter の viewport 内固定配置版（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/overlay-exception/imposter.md)）; scroll owner: `html`（document）; anti-patterns: 一覧幅・行位置の変化、viewport 外へのはみ出し、メニュー内の追加スクロール領域。

| 対象 | 値 |
| --- | --- |
| 全体の余白 | Webview viewport を基準に、アプリが上と左右12pxを一度だけ確保する。`body` の padding は0。下はフッターの12pxで確保する。グループ間は12px |
| ビュータイトル | VS Code 標準の `Sessions` タイトルのみ。操作は置かない |
| 一覧上部の操作 | 一覧より前に、右端へ `Ticket Dispatch`・`Reload All Pi Sessions` の順で24px四方の操作を置く。間隔4px。右端はアプリの右余白に揃える |
| フッター | 一覧の下。上境界線（境界トークン）と上下・左右12pxの余白で区切る。操作の下余白は、一覧の長さとスクロール位置によらず一覧の上余白と同じ12pxとする |
| 取得状態・操作エラー表示 | 文字があるときだけフッターの操作より上に表示し、高さ16px以上、操作との間隔8pxとする。空のときは表示領域と間隔を確保せず、上境界線の下端から操作の上端まで12pxとする |
| 通信エラー表示 | 一覧より前の document フローに配置する。12px文字・`errorForeground`・高さ16px以上とし、一覧との間隔は8px。空のときは表示領域と間隔を確保しない |
| フォーム（開いたとき） | New workspace と同じ位置・幅・高さ。開閉で周囲の配置とスクロール範囲を保つ |
| グループ見出し | 高さ24px、右の補助操作との間隔4px。開閉ボタンはアプリ左端の余白から8px左へ広げ、chevron と名前の間隔は0pxとする。chevron の領域は24px四方を保つ。見出し名の内側余白は常時左0px・右6px。文字は14px・600・20px行で省略表示。長い名前は右端のモード切替・New session を押し出さないよう省略し、chevron と右の補助操作は24px四方を保つ |
| セッション行 | 高さ32px、見出し直後の単独行は上余白4px。すべての行の左端はグループ見出しの開閉領域と揃え、アプリ左端の余白から8px左へ広げる。ボタンの内側の左余白は4px、アイコン・表示名の間隔は8pxとし、表示名の文字開始位置をグループ見出し名と揃える。hover・選択の背景面とfocus ringはボタン全体に描く。既存の状態アイコンは表示名の左側に置き、ボタンの一部として操作できる。文字・状態アイコン・日時・行操作の位置と幅は各状態で維持する |
| チームのまとまり | 表示中の先頭行から末尾行まで、左に幅2pxの連続した縦線を1本引く。線は `tree-indentGuidesStroke`（代替 `descriptionForeground`）。線は viewport 左端から1pxの余白に描き、行をインデントしない。状態アイコンと表示名は単独行と同じ列に揃える。チームの上に12px空ける。単独行に線は付けない。 |
| オーバーレイスクロールバー | viewport の右端に幅12pxの透明なトラックを重ねる。つまみは幅8px・右余白2px・角丸4px。高さは表示範囲の比率に合わせ、最小24px・最大トラック高。バーの有無によらず左右12pxの全体余白と行幅を保つ |

トラックの操作幅12pxは [WCAG 2.5.8](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) の24px条件を満たさない。

## 部品

New workspace フッターの主操作はワークスペースの登録。情報の優先順は一覧、取得状態・操作エラー、登録操作。New workspace とフルパス入力欄は同じ領域を使い、左側の folder-plus アイコン、状態・エラー表示と入力のヒントを保持する。操作とキー入力は SPEC「New Workspace アクション」に従う。

セッション一覧の主操作は会話の選択・再開。情報の優先順は表示名、状態、更新日時。表示名・日時・状態のヒント・選択表示・右端の Activate / Deactivate を保持する。左端の状態アイコンと補助マークの表示条件は SPEC「実行フェーズの表示」に従う。状態の違いは左端のアイコンとヒントで示し、行内に独立したラベルは置かない。

| 部品 | 定義 |
| --- | --- |
| グループ見出しの開閉ボタン | chevron と名前を合わせた領域全体に、基準角丸の hover 面と focus トークンの ring を描く。右のモード切替・New session はこの領域の外に置き、個別の hover 面と focus ring を保つ |
| chevron | 24px 四方の領域に12px の SVG、本文色。展開で下向き、折りたたみで右向きに示す。開閉の操作と状態は SPEC「Webview の表示」に従う |
| グループ見出しの New session | 24px 四方の ghost 操作、本文色。通常は12px の plus SVG、SPEC「New Session アクション」の待機表示中は同じ位置・寸法・本文色で既存の spinner SVG に置き換える。操作領域と周囲の配置は保つ。hover は hover 面。ホバーのヒントは `New session` |
| グループ見出しのメニュー | 固定配置で一覧に重ね、viewport 端から4px以上内側に収める。最小幅160px・最大幅は viewport 幅から8pxを除いた幅。内側余白4px、境界1px、角丸は基準角丸。メニューの色はコンテキストメニュートークン。項目は全幅・高さ32px以上・左右余白8px・13px文字・基準角丸で、長い文字は折り返す。hover はメニュー項目トークン。表示層はスクロールバーより上に置く。項目と操作は SPEC「グループ見出しのメニュー」に従う |
| Ticket Dispatch アイコン | グループ見出しの補助操作と同じ24px四方の ghost 操作。停止中は開始色の再生、稼働中は本文色の一時停止、確認・操作中は同じスロットの本文色の spinner。確認できないときは補助文字色の再生アイコンとし、ツールチップで確認できないことを示す。操作とキーボードフォーカスは SPEC「Ticket Dispatch アクション」に従う |
| Ticket Dispatch 設定 | 起動アイコンの近くでコンテキストメニューの面・文字・境界・角丸を共用する。上にラベルと現在値を持つスライダー、下に対象モードとフォルダ一覧を縦に置く。開閉時に一覧の配置を変えない。設定が確認できない間は入力を無効にする |
| Reload All Pi Sessions アイコン | Ticket Dispatch アイコンの右隣に置く、同じ24px四方の ghost 操作・本文色。12px のリロード円弧 SVG は、リロード待ちのマークと同じ円弧と矢印を使う。hover は hover 面。ホバーのヒントは `Reload All Pi Sessions`。操作は SPEC「Reload All Pi Sessions アクション」に従う |
| セッション行のコンテキストメニュー | グループ見出しのメニューと同じ外観・配置を使う。高さが足りないときはメニュー内を縦にスクロールして全項目へ移動できる。項目と表示条件は SPEC「セッション行のコンテキストメニュー」に従う |
| フッターの New workspace | フル幅・高さ32px・角丸9.6pxの ghost 操作。13px・500 ラベル、本文色、hover は hover 面。開くとアイコンの位置を保ったまま文字部分が入力へ切り替わる。構造の参照元は agent-open-ui の `SidebarFooter` |
| フッターの folder-plus | ボタンと入力に共通する16pxの装飾SVG、本文色。操作領域の左端から11px・上端から8pxに配置する。文字先頭は操作領域の左端から33pxで、アイコンの右端との間隔は6px。入力中は入力面の左内側に置く |
| ワークスペース フォーム | New workspace の文字部分を置き換える入力欄1つ。入力は境界を含め高さ32px・角丸9.6px・入力トークン・13px 文字、左内側余白32px・右内側余白8px、placeholder は `/absolute/path`、focus は `focusBorder` の 2px ring。構造の参照元は agent-open-ui の `SidebarWorkspaceForm` |
| グループ見出しのモード切替 | 見出し名の右、New session の左に常時表示する。New session と同じ24px 四方の ghost 操作。16px の既存の目の SVG、補助文字色、hover は本文色と hover 面。Active 表示では斜線付きの目、All 表示では目を示す。focus は focus トークンの ring。ヒントと操作は SPEC「表示モード」に従う |
| 状態アイコンのスロット | 全行で12px 四方の固定領域。アイコンを中央に置き、表示名との間隔は8px。空の場合も幅を保持する |
| 公開遅延ドット | スロットの12px 四方の内側の右下へ重ねる6px の塗り円（角丸は直径の半分）。フェーズアイコンの有無によらず同じ位置に置き、スロット・表示名の開始位置と寸法は変えない。色は状態アイコントークンの `editorWarning-foreground`。点滅などの動きは加えない。表示条件は SPEC「実行フェーズの表示」に従う |
| リロード待ち・進行中・完了のマーク | いずれも8px 四方の線画SVG。状態アイコンのスロット右上に隣接させ、表示名までの既存の間隔内に収める。スロット内のフェーズアイコンと公開遅延ドットを覆わない。スロット・表示名の開始位置と行の寸法は保つ。独立した操作やフォーカス先にはしない |
| リロード待ちのマーク | 静止した円弧と矢印で示す。線端と線結合は既存の線画アイコンと同じ丸型とし、円弧と矢印の形状は実装に委ねる |
| リロード中の spinner | 右上のマークに spinner と同じ円弧を使う。色は状態アイコントークンに従い、中央のアイコンとは独立して回転する |
| リロード完了のチェックマーク | 線幅・線端・線結合は spinner と同じ。色は状態アイコントークンに従う |
| 手動圧縮マーク | `running` の spinner と同じ12px の枠に、四隅から中央へ向く4本の矢印を配置する |
| spinner・ベル・一時停止マーク | 既存の行内操作と同じ12px SVG、`viewBox="0 0 24 24"`、塗りなし・`currentColor` の線幅2・丸い線端と線結合。spinner は開いた円弧（`M21 12a9 9 0 1 1-6.219-8.56`）。ベルは本体（`M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9`）と下端（`M10 21a2 2 0 0 0 4 0`）の輪郭線。一時停止マークは2本の縦線（`M9 4v16`・`M15 4v16`）。色は状態アイコントークンに従う |
| 表示名 | 13px・20px 行・省略表示 |
| 日時 | 等幅（`editor-font-family` 代替 `ui-monospace`）、10px・tabular-nums、右端から36pxの位置に右寄せし、文字間隔を広げても全文を収める自然幅とする。行内では右側に `36px + 5ch + 8px` を予約する |
| 行の操作（Activate・Deactivate） | 24px 四方の ghost 操作。12px の `currentColor` SVG、補助文字色、hover は本文色と hover 面。右端から4pxの位置に重ねる。Deactivate と Activate は同じ位置を切り替えて使い、Inactive の行では Activate（上向き矢印付きの箱の SVG）を出す。SPEC「Activate と Deactivate」の待機表示中は同じ位置・寸法・色で既存の spinner SVG に置き換え、操作領域と周囲の配置は保つ |

セッション一覧の主操作はセッションを開くこと。情報の優先順はグループ、セッション名と状態、更新日時と行操作。標準ビュータイトルの Sessions と、Webview の一覧上部の操作・グループ見出し・モード切替・行操作・New workspace・フォームを保持する。スクロール位置の操作は補助操作とし、装飾や追加のツールバーは設けない。

## Motion & Interaction

アニメーション対象の反映(SPEC「一覧更新のアニメーション」)では、動いた行は実要素が前後の位置を滑らかに移動する。移動中も行の当たり位置は見た目と一致する。前回の表示に無かった行は移動せず即時に表示する。移動は700ms・`cubic-bezier(0.45, 0, 0.25, 1)` とし、行の詰まり全体を視線で追える速度にする。`prefers-reduced-motion: reduce` では即時に切り替える。

セッションを正常に開いた後の既読化では、表示中のベルを200ms・ease-outで不透明度1から0へフェードアウトして消す。変化させるのは `opacity` のみとし、行・スロット・表示名の位置と寸法を保つ。フェードアウト中にリロードが始まっても、フェードアウトを続ける。`prefers-reduced-motion: reduce` では即時に消す。

ワークスペース見出しは [beui.dev の shared-layout-bg](https://beui.dev/r/shared-layout-bg/raw) の共通背景を参照し、chevron と名前で1つの hover 面を共有する。背景の切替は即時とし、アニメーションは加えない。hover・focus で文字位置・余白・寸法を変えない。

ワークスペースのメニューは [beui.dev の context-menu](https://beui.dev/r/context-menu/raw) の起動元・viewport 内への位置調整を参照する。開閉と位置調整は即時とし、アニメーションは加えない。

手動圧縮マークの4本の矢印は常に見える状態で中央を向いたまま、一緒に中央へ寄り、各隅へ戻る。回転や点滅はせず、折り返しで休止することなく往復を繰り返す。`prefers-reduced-motion: reduce` では4本とも静止表示する。

spinner は中心を軸に1秒・linear・無限反復で1回転する。回転は `transform` のみで行い、行やスロットの寸法を変えない。`prefers-reduced-motion` での表示は、セッション行では SPEC「実行フェーズの表示」に従い、New session と行の操作では `reduce` のとき静止表示する。

## 状態

| 状態 | 表示 |
| --- | --- |
| 行の hover | hover 面 |
| 行の選択 | 選択面。選択中の表示名・日時は選択文字色 |
| Inactive の行 | 表示名・日時を補助文字色にする |
| 空の一覧・状態表示 | 補助文字色・12px。空の案内と取得失敗の案内は余白24px の中央寄せ |
| スクロールバーの表示 | document に縦 overflow があるとき、Webview へのホバー・スクロール中・つまみのドラッグ中・バーのキーボードフォーカス中だけ表示する。キーボードフォーカスには focus トークンの ring を出す |

## E2E gallery

`e2e-gallery.html` は、開発者がケース見出し、比較画像の順に結果を確認するビューアー。主操作は画像の原寸表示。画像・添付名・原寸リンク・ケース見出し・合否・エラー・未実行と画像なしの表示を保持する。列数の設定や新しい操作は設けず、色・文字・余白は既存 HTML の値を使う。

Layout: E2E gallery — 比較画像の縮小を抑えた折り返し → ram-grid の列数制限版（[参照](https://github.com/changeroa/StyleGallery/blob/main/patterns/grid-repetition/ram-grid.md)）; scroll owner: `html`; anti-patterns: 画像数だけ列を増やす配置、横スクロール、表示順の入れ替え。

| 対象 | 配置 |
| --- | --- |
| ケースの画像 | 画面幅800px超では画像数に応じて1列または2列。3枚目以降は元の順序で次行へ折り返す |
| 狭幅の画像 | 画面幅800px以下では1列 |
| 1枚だけの画像 | ケースの表示幅いっぱいに配置する |
