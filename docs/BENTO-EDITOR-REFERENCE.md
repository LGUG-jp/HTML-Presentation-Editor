# Bentoを参考にしたHTML Presentation Editorの編集機能・UI改善案

作成日: 2026-12-01  
状態: 検討・引継ぎ用（実装仕様の承認・実装完了ではない）  
現行エディター基準: `ba54ca6ad4abbdaed093729da3e7b651e2cd6e2a`（0.1a10、main）  
参照Bento: [rmatsuoka-jpn/bento_lgwn](https://github.com/rmatsuoka-jpn/bento_lgwn/tree/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489)（slides 1.3.0、main 66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489）  

## 1. 検討の経緯と役割分担

Bentoは独自のJSONデータモデルに座標・図形・文字・表・アニメーションを保持するスライド制作ツール。一方、本エディターは生成AIなどが作成した一般のHTML資料を原本の構造・CSS・JavaScript・演出をできるだけ維持して微修正するツールである。Bentoへ一般HTMLを変換するには変換エンジンが必要で、任意のCSS/JSやFlex/Grid構造の再現は難しい。Bento標準アニメーションを持つことと、既存HTMLアニメーションを引き継げることは別である。

今回の提案は、**現行HTML Presentation Editorをベースに、Bentoの編集操作やデザインの考え方を取り入れる**こと。PowerPointの再実装や独自データモデルへの変換を目的にしない。Bento LGWAN版の調査は別プロジェクトであり、統合や中止は本資料で決定しない。Bento側の関連検討: [Issue #5](https://github.com/rmatsuoka-jpn/bento_lgwn/issues/5)、[調査 PR #4](https://github.com/rmatsuoka-jpn/bento_lgwn/pull/4)。

## 2. 変更しない基本原則

- 単一HTML、ブラウザ標準API、外部ライブラリ/CDN/外部フォントなし、閉域Edge/Chrome運用。
- 保存用HTMLソースを正本とし、DOM全体の再シリアライズや座標モデルへの全面移行をしない。対象以外のソース・構造・演出を可能な限り保全する。
- 資料JS停止時を視覚編集の基本とする。信頼できる資料のJS実行プレビューは現行の制約のまま。任意JSの完全な安全性や通信禁止を保証しない。既存CSP、sandbox、メッセージ検証を緩めない。
- 既存の原本保全、差分、別名保存、Undo/Redo、編集の反映、未反映入力保護、IME、表示位置復元を共通経路として使う。
- 0.1公開前の総合検証を優先し、Bento参考の改善は後続工程で個別に採否を決める。未実装UIを追加しない。
- [ROADMAP.md](ROADMAP.md)、[HANDOFF-UI-FOLLOWUP.md](HANDOFF-UI-FOLLOWUP.md)、[UI-FINAL-0.1.md](UI-FINAL-0.1.md) の既存決定を優先。特に2ペイン・常設レイヤー一覧なしを維持。

## 3. 現状との差分と優先順位（提案）

| 優先 | 機能 | 現行 | 取り入れる内容／境界 |
|---|---|---|---|
| 高 | 表のサイズ編集 | 行列・セル・罫線編集あり | [#9](https://github.com/rmatsuoka-jpn/HTML-Presentation-Editor/issues/9) を最初の候補とし、横幅/高さを右欄・ハンドルで調整 |
| 高 | 選択枠・リサイズハンドル | ホバー/選択枠あり、箱・画像の数値編集あり | 表の検証後に箱・画像へ最小限展開。対象外はハンドルを出さない |
| 高 | プロパティパネル | 対象別カード、現在値、パンくず、折りたたみ、未反映操作の固定あり | 既存デザインを維持し、寸法の共通表示・単位・制約・直接操作との同期を改善 |
| 高 | 要素追加・削除 | 表行列・区切り線あり | ROADMAPの前後挿入案に沿い、文章・箱などを選択要素の前後に追加。既存構造を壊さない |
| 中 | ページ移動 | 複数ページ表示・幅合わせあり | 認識可能なページの番号移動、必要時に折りたたみ可能なサムネイル。常設レイヤー一覧は作らない |
| 中 | テキスト直接編集 | 部分テキスト選択・右パネル編集・段落全体書式あり | ダブルクリック等のインライン入力を限定検討。既存C案（範囲装飾）の設計を尊重 |
| 中 | 一括配色 | 対象要素の色変更あり | 同じ種類・CSS変数等、対象件数/範囲を明示して確認。初期値は一要素。グローバルな文字列置換は禁止 |
| 中〜低 | 複数選択・整列 | 未確認／現行の選択は基本単一 | 共通親・同じ構造等、意味の明確な場合に限定。Flex/Gridでは親の整列・gap等を優先 |
| 保留 | 自由移動・回転・レイヤー順序・グループ化 | 汎用座標編集は目的外 | position:absolute 等の限定ケースのみ将来検討。DOMの親子や順序を無条件に変更しない |
| 保留 | アニメーションGUI・新規資料作成・モーフ | 原資料の演出保全が目的 | Bentoのアニメーションエンジンを移植しない。まず原本の演出が保存後にも機能すること |
| 対象外 | Bento JSON、ネット同期、外部更新、PPTX互換 | 別用途 | 導入しない |

## 4. 最初の候補: 表のリサイズ（既存Issue #9）

### 操作イメージ
1. プレビューで表全体を選択する（セルを選んでいるときは既存の親選択を使う）。
2. 選択枠に必要最小限のハンドルを表示。右欄には指定値と実際の表示寸法を区別して表示する。
3. 右辺・下辺などからドラッグ、または右欄で幅/高さを指定。ドラッグ中の表示は仮変更とし、確定時に既存の変更検証・履歴処理に接続。
4. 1回のドラッグは1回のUndo。Esc・pointercancel・選択変更・再描画等ではキャンセルし、原本を変えない。変更できない場合は理由を通知する。

### 詳細設計で確認する点
- ハンドルはツール側の一時表示とし、保存用HTMLには混入させない。iframe内の選択位置、スクロール、ズーム倍率、viewport、CSS transform、devicePixelRatioの座標関係を確認。Pointer Events、pointer capture等を候補にし、操作領域とフォーカスを考慮する。
- 表の幅・高さは内容、min/max、box-sizing、列幅、行高、border-collapse、table-layout、Flex/Grid、重要度、継承等で制約される。指示した値と実寸が異なる場合は誤魔化さず通知する。内容をはみ出させて強制縮小する仕様を自動導入しない。
- px/%/auto等の既存指定を読み取り、変更単位は明示する。ドラッグで相対単位を無断で固定pxにしない。最初の対応単位を限定してもよい。
- 現行の正本への部分パッチ、事前検証、一意の対象特定、変更後の再解析、履歴・保存を必ず利用。プレビューDOMだけ変更して保存したように見せない。未反映入力、JS実行中、ソースが変更中、対象が曖昧、サポート外の表は拒否または明示。
- 表以外への一般化は表で検証してから。Moveable等の外部依存追加を前提にしない。実装・テスト手順は #9 で管理し新しい重複Issueを作らない。

## 5. デザイン・操作の参考

### 現行2ペインのまま
```
┌──── ファイル / Undo・Redo / 保存 / 表示倍率 / JS状態 ─────┐
│                                  │ 選択中：表             │
│  プレビュー                     │ 階層：ページ > 表      │
│  ┌───────────────┐              │ 幅・高さ（現在値/単位）│
│  │       表      ●              │ 表の操作                │
│  └───────●───────┘              │ 罫線・デザイン          │
│                                  │ その他（折りたたみ）    │
│  必要時のみページ移動            │ 未反映時の反映操作      │
└─────── 開閉できるコード欄 ────────┴───────────────────────┘
```

- Bentoから参考にするのは選択状態の明確さ、直接操作、コンテキストに合うパネル、アイコンとラベルの整理、選択に応じた数値表示、操作単位ごとのUndo、拡縮・スクロールに追従する表示。
- 既存のUI-FINALの整理を壊さない。幅・高さは近接表示し、単位と現在値を明確にする。色だけで状態を伝えず、無効理由を示す。狭い幅・キーボード・日本語IMEで操作できること。
- レイヤー一覧の発想は要素名の明確化・既存パンくず改善に限定。常設3ペイン、常設全属性表示、複雑なツールバーのコピーはしない。ページ移動は明確な構造を持つ資料でだけ提供。
- CSSのレイアウト制約によって操作が無意味になる場合は、操作を隠す/無効化する。例えばFlex/Gridで子の座標を変える代わりに親の配置を検討。
- Bento自身の過去のUX監査にも、ツールバーのはみ出し、レイアウト下で無効な整列操作等の課題が記録されている。現行の修正状況は未検証なので、UIを無批判に模倣しない。

## 6. 参照するソース・調査資料

Bentoは上記基準コミットに固定して参照。下記は実装の所在と設計上の着眼点であり、コード移植の指示ではない。

| 参照箇所 | 着眼点 |
|---|---|
| [canvas.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/canvas.ts) | Moveable/Selectoによる選択・リサイズ・ズーム・スナップ、編集確定の境界 |
| [inspector/controls.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/inspector/controls.ts) | scrubによる数値ドラッグ、入力制約、1操作1Undo、フォーカス維持 |
| [inspector/arrange.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/inspector/arrange.ts) | 寸法、配置、整列、レイアウト制約時の操作抑止 |
| [inspector/table.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/inspector/table.ts) | 表に特化した設定、数値操作の履歴集約 |
| [inspector/text.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/inspector/text.ts) | 文字設定、整列、必要に応じた高さ調整 |
| [layers.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/layers.ts) | 選択とハイライトの同期、要素の命名。常設レイヤーは移植しない |
| [editor.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/editor.ts) | ツールバー・サムネイル・パネル・コマンドの配置 |
| [model.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/model.ts) / [animate.ts](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/slides/src/editor/inspector/animate.ts) | Bento固有のアニメーションと文書モデル。一般HTMLとは異なる |
| [UX監査（2026-10-30）](https://github.com/rmatsuoka-jpn/bento_lgwn/blob/66daec38e8d79b0ebadf7d0ceb4c9ed9d5eb5489/docs/audit/ux-pyramid-2026-10-30.md) | UX上の失敗例・改善観点。過去の監査であり現在の状態の保証ではない |

現行側: [html-presentation-editor.html](../html-presentation-editor.html) の selectionKind / reportSelection / acceptSelection / renderSelectionPath / currentStyle / updateSelectionStyle、locate / patchLocatedAttributes / patchBoxDesign / applyDesign / patchTable、startPreview / previewModel / render / refreshEditState / editHistory を確認の起点とする。関数の責務・最新名は実装前に再確認する。

## 7. 安全性・ライセンス

Bento本体はMIT、主要な編集依存Moveable/Selectoもロック上MIT。だがライブラリの追加は本エディターの「外部ライブラリなし」方針と異なる。今回は参考に留め、コード・アイコン・フォント等を複製しない。将来コードを再利用する場合は出所・対象ファイル・ライセンス本文・著作権表示・依存関係・脆弱性を個別確認し、方針変更の合意を得る。Bentoリポジトリ内のserver/directoryはAGPLであり、今回の対象ではない。

プレビューでの任意JSの実行を新機能の前提にしない。メッセージの送信元、セッション、対象ソース、選択識別子を検証し、古いイベントを破棄する。ハンドル等のツールUIを資料側から操作可能な特権経路にしない。テストでは保存用HTMLに編集用属性やスクリプトが混入しないこと、外部参照・信頼されない入力の処理が悪化しないことを検証する。

## 8. 受入テスト・進め方

- 現行テスト ([tests/README.md](../tests/README.md)、[ui-regression.html](../tests/fixtures/ui-regression.html)、[scroll-regression.html](../tests/fixtures/scroll-regression.html)) を回帰実行。表・箱・画像・装飾混在文章、A4印刷、複数ページ、CSS/JS演出を含む合成資料を必要に応じ追加。機密実資料は公開しない。
- 表の幅/高さについて、通常・auto/%/固定値、縮小表示・スクロール、Flex/Grid内、border-collapse、内容による最小寸法、対応外構造、JS停止/実行中、未反映変更、連続ドラッグとキャンセル、Undo/Redo、保存・再読込を確認。
- 変更前後の差分で対象外のHTML/CSS/JSが維持されること。CSS演出/信頼済みJSの再生、印刷・改ページ、Windows Edge/Chrome・IMEを検証。既存挙動で再描画に伴う演出状態のリセットは許容するが、コード消失は不可。
- まず既存0.1公開前の総合検証。次に #9 の設計→小さなPoC→レビュー→実装→回帰確認。表で成立後に画像・箱への共通化を判断し、その後に要素追加・ページ移動等を検討する。
- 機能候補は採用決定後にIssue化し、既存のIssueと重複させない。実装とレビューは別セッションを推奨。仕様、実際のテスト結果、残課題を記録する。

## 9. 次の開発セッションへの依頼

本資料はBentoを参考にするための設計材料であり、全機能の実装指示ではない。最新main・README・ROADMAP・既存Issue #9を確認し、表のリサイズの実現方法と既存のソース保全・履歴・セキュリティとの整合性を検討する。対応外ケース、最小PoC、受入条件、追加依存の有無を示し、実装前に過剰な機能追加や設計の矛盾をレビューする。既存の0.1公開準備を妨げない。

今回の調査はリポジトリのREADME・設計資料・主要ソースの静的確認のみ。画面での実動作比較、ビルド、試作、実装、テストは未実施。優先順位・UI案・実装時期は提案。
