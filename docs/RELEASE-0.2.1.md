# HTML Presentation Editor 0.2.1

v0.2の不具合修正版。資料右下のページ送りと倍率操作が重ならないようにし、狭いPCウィンドウでプレビュー領域を改善しました。機能、資料互換性、原本保全、CSP・sandbox、オフライン利用条件はv0.2と同じです。

## 修正内容

- 倍率操作欄をプレビュー下部の独立行に移動。
- 短い狭幅PCウィンドウで編集パネルの高さ配分を調整。
- ケース95を追加し、ケース81に800×614の条件を追加。

## 検証

PR #22の独立検証（`10438a4`）では、Windows Chrome・Edgeで95・81、Chromeで80・76が合格（81は初回に一時的な失敗があり再実行で合格）。800×614で両パネルを開いたプレビュー高は両ブラウザーとも120.06 CSS px。合格した実行のHTTP(S)要求と未捕捉JavaScriptエラーは各0件。今回の局所的なHTML/CSS改修では全95件の再実行は行っていない。実業務資料・実OS表示倍率は未確認。 [独立検証報告](https://github.com/rmatsuoka-jpn/HTML-Presentation-Editor/pull/22#issuecomment-7338200168)

## 配布予定

- `html-presentation-editor.html`
- `html-presentation-editor-v0.2.1-field-test.zip`（本体、操作ガイド、チェックシート、架空サンプル、右下ページ送りの確認用資料）
- `quick-operation-guide.html`
- `field-test-checklist.html`

[従来の利用条件](RELEASE-0.2.md)。正式なGitHub Release作成・資産登録は別途必要です。
