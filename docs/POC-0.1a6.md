# 0.1a6 文字・デザイン調整
2026-11-29 / 技術検証版

## 実装
選択した単純な文章要素に対して、文字サイズ(px)、文字色・背景色(#RRGGBB)、太字、斜体、下線、文字揃え、行間(倍率)、不透明度、角丸(px)を変更。入力した項目のみ反映。デザイン変更は手動反映で、文章のリアルタイム更新とは独立。空欄は変更なし。数値・色・列挙値を許可範囲で検証。既存の単純なインラインCSSに長形式の宣言を追記し、style属性だけを変更する。既存style属性の引用符・エスケープ・空白表現は変更され得る。元ソースの位置は既存locateと開始タグ候補の差分解析で検証し、CSSOMで値を確認する。複雑なインラインCSS（関数、コメント、引用符、エスケープ、!important等）は安全側に拒否しコード編集へ誘導。外部ライブラリなし。

親側でソース候補を検証→隔離iframeへdesignメッセージ→対応要素・旧style・旧文章を照合し部分更新→成功応答を受けた場合のみcommitChangeで履歴登録。通常の変更は再読み込みなし。既存CSSの!important、継承、アニメーション、CSSの値の正規化などで計算済み値が異なる場合は一般的な注意を表示（厳密な見た目一致判定ではない）。Undo/Redoは0.1a5.1のスクロール復元を利用。失敗時は確定済みソースで再描画。デザイン入力が残っている間は文章・コード編集と競合しないよう制御し、保存や文書切替の既存ドラフト保護を適用。

## UI接続
stylePanel/styleFields/styleStatus：デザイン編集パネル、操作可否、結果表示。
styleSpec：入力ID・CSSプロパティ・値の制約。
fontSize/fontColor/bgColor/fontWeight/fontStyle/underline/textAlign/lineHeight/opacity/borderRadius：入力欄。
styleApply→applyDesign→patchDesign→bridge design→design-patched→commitChange。
styleClear→clearDesign：未反映の入力クリア。
designDirtyをdraftDirtyに追加。refreshEditStateが他の入力との競合を制御。
既存のUI契約はPOC-0.1a4/0.1a5を参照。

## 検証
JavaScript構文確認、許可値・不正値・CSSエスケープ・既存単純宣言の維持・複雑な既存CSS拒否の単体テスト、隔離設定と変更経路の静的確認を実施。GitHub取得後に複雑なCSS拒否を再テスト。
今回の実ブラウザ結合テストは未実施。特に開始タグ特定とstyle変更、計算済み値、既存アニメーション、Undo/Redo時のスクロール、ドラフト競合、BOM/CRLF・保存結果をブラウザで検証する必要がある。Windows file://、実際のIME/クリップボード、実資料互換性も未確認。選択対象は従来通り単一テキストノードを持つ限定要素。複合要素・画像・表の構造編集は後続工程。

## Claude引き継ぎゲート
機能実装は0.1a6まで到達したが、引き継ぎ条件のブラウザ回帰テストと現行画面スクリーンショット、再現可能な代表資料・テスト結果の整備は未完了。次は回帰確認、必要な修正、UI契約の整理と引き継ぎ指示書を作成し、基準コミットを固定してからClaudeの専用ブランチでモダン化する。詳細はROADMAP.md。
