# Claude UI改修 引継ぎ指示書
2026-11-29 / 0.1a6 / ブラウザ回帰確認待ちの引継ぎ候補

## 依頼
HTMLプレゼンテーションエディターの画面構成・操作動線をモダン化する。AI生成の自己完結型HTML資料の微修正に特化したWindows Edge/Chrome用ツール。利用者はHTMLに詳しくない自治体職員等も想定。原本の構造・演出を保持することが最優先。mainに直接変更せずUI専用ブランチで作業する。機能追加は今回の対象外。

基準アプリのコミット: dc26fe1e33a4581cb98a4242e25db7961309ea07、blob: 01530f2387e6483ef4b33ee1fb49af9df5a79e89。この後のmainの文書更新はアプリ変更ではない。回帰テストで修正が必要なら新基準を明示してからUI改修する。
参照: README.md、docs/DESIGN.md、docs/ROADMAP.md、docs/POC-0.1a4.md、docs/POC-0.1a5.md、docs/POC-0.1a6.md。

## デザインの要件
- 中央のプレビューを最大限広く確保。右側に選択要素のプロパティ、コード欄は開閉可能。ヘッダーはコンパクト、主要操作（開く/貼り付け/保存/Undo/Redo）を分かりやすく。補助操作（差分、原本復元、JSモード）を整理する。
- 日本語、明確なラベル、システムフォント、十分なコントラスト、キーボードフォーカス、無効状態とエラーを明示。狭い画面でも操作を失わない。必要以上の説明や装飾を減らす。
- 文章/デザインの編集モードや選択状態が見て分かるようにする。既存の手動・自動更新の区別を保持。デザイン入力は現状手動反映。HEX入力を色選択UIで補助してもよいが、空欄=変更なしを維持し、勝手に既定色を書き込まない。
- 後続のレイアウト、画像、表の行列、罫線を追加しやすい右パネル設計。未実装機能を動作するように見せるダミー操作は置かない。汎用デザインシステムの過剰構築は不要。
- CSS変数、共通クラス、必要最小限のSVGアイコン（自作）を使用。外部ライブラリ、CDN、外部フォント、フレームワーク、テレメトリーなし。単一HTML配布・file://起動の維持。

## 変更境界
HTML/CSSおよび表示・UIイベント接続の変更を許可。ID変更は原則避け、必要なら参照とテストを同時更新。
以下の処理は原則変更しない: parse/preflight/locate/patchSource/patchDesign、source/original/savedの意味、commitChange/editHistory、loadFile/validateInput/acceptInput、保存用Blob、prepare/bridge/renderとsandbox/CSP/postMessageの検証、JS既定停止、IME/デバウンス/履歴集約、スクロール記録・復元。変更が必要なら理由・影響範囲を事前に提示し別途レビュー。
iframeのallow-same-origin追加、srcdocの無制限アクセス、プレビューDOMの保存、入力内容の外部送信は禁止。任意JSの完全な隔離や全HTML互換を保証しない。
機密資料をClaudeや公開リポジトリへ入力しない。合成テスト資料を利用する。

## UI接続の一覧
現在のHTML内ID（静的照合で重複なし・参照先欠落なし）:
`open`, `paste`, `file`, `drop`, `safe`, `trusted`, `undo`, `redo`, `diff`, `reset`, `save`, `fileName`, `previewColumn`, `preview`, `codePanel`, `codeSearch`, `findPrev`, `findNext`, `copyCode`, `code`, `codeLive`, `codeApply`, `codeDiscard`, `codeStatus`, `mode`, `selected`, `value`, `live`, `apply`, `showCode`, `stylePanel`, `styleFields`, `fontSize`, `fontColor`, `bgColor`, `fontWeight`, `fontStyle`, `underline`, `textAlign`, `lineHeight`, `opacity`, `borderRadius`, `styleApply`, `styleClear`, `styleStatus`, `editState`, `status`, `notice`, `pasteDialog`, `pasteTitle`, `pasteSource`, `pasteError`, `pasteActions`, `pasteCancel`, `pasteLoad`, `diffDialog`, `diffTitle`, `diffSummary`, `diffBefore`, `diffAfter`, `diffClose`, `source`
主要関数と状態はPOC文書を参照。文章・コード・デザインの未反映入力は排他的に扱う。操作の無効化はrefreshEditStateが管理。クリア、キャンセル、エラー、未反映、処理中、未選択、信頼済みJSモード、原本との差分を見える状態にする。

## 回帰・受入確認
合成資料 tests/fixtures/ui-regression.html を使う。基準版と改修後の両方で同じ手順を実施。未確認事項を成功と記載しない。
1. Windows Edge/Chromeで単一HTMLをfile://起動し、ネット接続なしにファイル読み込み・貼り付け・保存。Markdownフェンス、無効入力の拒否。
2. 1ページ目の重複文言を1つだけ修正、装飾・特殊文字を保持。自動更新ON/OFF、日本語変換中は未反映、連続編集Undo/Redo。
3. 2ページ目の編集対象に10種類のデザイン変更を適用し、対象外のstyle/HTMLが不変、複雑CSSを拒否、未反映入力とコード編集が競合しない。
4. 3ページ目で文章・デザインを変更→Undo/Redoで縦スクロール位置を維持。新規読み込みは最上段。JSページ番号/再生状態の維持は保証外。
5. 資料JS停止を既定にし、明示許可後はカウンターが動く。通常の部分編集でアニメーションとカウンター状態が維持される。Undo/Redo等の再描画は例外。
6. コード欄の検索・選択連携・手動/自動更新・取り消し・コピー、差分確認、原本復元。コード更新でJS停止。保存出力にプレビュー用補助コードが混入しない。
7. ドラフト保護・エラー表示・キャンセル、キーボード操作、狭い画面、100%/125%拡大で操作可能。改修前後のスクリーンショットを取得。外部通信要求がないことを代表例で確認。
8. 既存検証のBOM/CRLF・外部参照拒否・動的生成要素拒否・埋め込み画像も再確認する。

## 現在の確認状況
GitHubの0.1a6現物でJavaScript構文、UI ID重複なし、全静的参照の存在、10種類の入力仕様、sandbox、外部依存なし、正本保存とスクロール復元経路を静的・単体確認した。過去の0.1a5ではヘッドレスChromiumの主要テストが通過。今回0.1a6のブラウザ結合テストとスクリーンショットは未取得（検証環境からGitHubへの直接通信ができず最新版のローカル実体を取得できなかった）。本書は引継ぎ候補であり、回帰完了・UI改修開始承認を意味しない。Windows実機、実IME、クリップボード等も未確認。基準版の回帰を先に行い、重大な不具合があれば別コミットで修正。

## 成果物
UI改修した単一HTML、変更箇所と理由、維持した機能・制約、回帰結果、前後の画面キャプチャ、残課題。別ブランチの差分をレビュー後にmainへ統合する。次の開発は0.1a7（レイアウト/画像）、0.1a8（表）、0.1a9（罫線）。0.1完成時にUI/UXを再評価する。
