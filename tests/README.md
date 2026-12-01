# ブラウザ回帰テスト

リポジトリのルートから実行します。Node.js と Playwright 1.62.1、Windows にインストール済みの Chrome / Edge を使用します。Playwright は開発用で、配布ファイルには含まれません。

```powershell
$qaTools = Join-Path $env:TEMP 'hpe-qa-tools'
npm install --no-save --no-package-lock --prefix $qaTools playwright@1.62.1
$env:NODE_PATH = Join-Path $qaTools 'node_modules'
node tests/browser-qa.cjs chrome
node tests/browser-qa.cjs msedge
```

Playwright がインストール済みの場合は、その `node_modules` を指定して実行できます。依存関係の準備後はテストにインターネット接続やローカルサーバーは不要です。各ケースは一時ブラウザコンテキストで単一HTMLを `file://` から開き、オフライン設定で動作を確認します。失敗した場合は終了コード1を返します。クリップボードのケースは合成HTMLをクリップボードにコピーします。

特定のケースを実行する場合は `QA_CASE` に2桁の番号を、別のコミットのHTMLを検証する場合は `QA_APP` にそのファイルの絶対パスを指定します。

```powershell
$env:QA_CASE = '06'
node tests/browser-qa.cjs chrome
Remove-Item Env:QA_CASE
```

画面キャプチャを再生成する場合は、全件実行時に `QA_SCREENSHOTS` に出力フォルダーを指定します。指定先に同名のPNGがある場合は上書きします。

```powershell
$env:QA_SCREENSHOTS = Join-Path $env:TEMP 'hpe-qa-screenshots'
node tests/browser-qa.cjs chrome
Remove-Item Env:QA_SCREENSHOTS
```

使用資料は [3ページの合成資料](fixtures/ui-regression.html)、[スクロール検証資料](fixtures/scroll-regression.html) と、スクリプト内で生成する合成HTMLです。ケース25〜27は選択と元ソースの照合、28〜30は箱のデザインと寸法、31〜33は画像の差し替え、比率維持、形式・容量エラーと読み込み競合を扱います。 [0.1a7の検証記録](../docs/ELEMENT-SELECTION-0.1a7.md) · [0.1a6のQAレポート](../docs/QA-REPORT-0.1a6.md)

ケース34〜36は表の行・列操作と保存・Undo/Redo、空欄セルの位置指定・IME・特殊文字、対応外の表・プレビュー照合失敗時の拒否を扱います。 [0.1a8の検証記録](../docs/TABLE-EDITING-0.1a8.md)

ケース37〜42は一般要素の枠線、CSS優先指定、セル単位・表全体の罫線、区切り線の追加と削除、対応外・不一致時の拒否を扱います。ケース43〜45は改行で囲まれた区切り線と曖昧な位置、分離罫線と一括変更の取り消し、折り畳み罫線の競合を扱います。0.1a9では全45件をWindowsのChromeとEdgeで検証しました。[0.1a9の仕様・検証結果](../docs/BORDER-EDITING-0.1a9.md)

ケース46〜49は装飾混在文章の部分編集、同一文言とコメント・文字参照、複数行の選択枠・IME・自動反映、親選択と不一致時の拒否を扱います。ケース50〜51では拡大縮小時のクリック座標と範囲枠、スクロール、表セルへの切り替え、改行文字参照、保存結果を確認します。0.1a10では全51件をWindowsのChromeとEdgeで検証しました。[0.1a10の仕様・検証結果](../docs/MIXED-TEXT-EDITING-0.1a10.md)

ケース52〜56は0.1公開前のUI/UX最終改修を扱います。52はキー操作（Ctrl+S・Ctrl+Z・Ctrl+Y・Ctrl+Shift+Z、入力欄内の標準動作、保存の抑止）と反映ボタンの有効条件、53は未反映の操作行の固定表示（1366×768・1093×614・760×900）、54は未選択・編集不可・サンプル表示の案内、55は読み込み時の自動幅合わせと手動倍率・部分更新後の倍率維持、56は入力エラーの欄表示と「その他」の折りたたみ・表全体の罫線を確認します。全56件をWindowsのChromeとEdgeで検証しました。[実装・検証記録](../docs/UI-FINAL-0.1.md)

ケース57〜61はF1を扱います。57は階層での選択、文字と枠線、現在値、固定反映行、コードへの移動、表示倍率・アニメーション、BOM・CRLF、履歴と再読み込みを確認します。58は部分文章との連続操作と子要素のCSS、59はプレビューの不一致、通知の送信元・セッション、資料JS実行中の制限を扱います。60は区切り線と曖昧な位置の拒否、61は対象タグと対象外での既存操作を確認します。キャプチャはケース57の `27-f1-fragment-path.png` と `28-f1-paragraph-style.png` です。[F1の実装・検証記録](../docs/PARAGRAPH-STYLE-F1.md)

ケース62〜65は表リサイズの数値入力、ケース66〜75は3方向ドラッグを扱います。ドラッグの試験は、iframe内のハンドル中心を表示倍率に応じてエディタ座標に換算し、`page.mouse` で操作します。ケースごとの確認項目とWindows両ブラウザの結果は検証報告を参照してください。 [表リサイズの検証報告](../docs/QA-REPORT-TABLE-RESIZE.md)

幅の広い資料は読み込み時に自動で縮小表示されます。Playwrightの自動クリックは縮小したiframe内で位置がずれるため、幅の広い資料をクリックするテストは先に表示倍率を100%に戻してください（ケース22・55）。未選択時は文章カードを表示しないため、選択前に手動反映にする場合は補助関数 `manualMode()` を使います。

ケース76〜80はIssue #11のUI改修（Bento参考、案1）を扱います。76は右パネル・コード欄の開閉と未反映入力の保持、開閉後のプレビュー幅と表示倍率、77は「その他」メニュー（キーボード・外側クリック・原本に戻す）、78は太字・揃え等の分割ボタンと既存の選択肢の同期、79はB-1（表・セルの札とセル選択時の表の点線、倍率を打ち消した札の大きさ、保存への非混入）、80は1093×614・760×900・390×844での操作到達を確認します。原本に戻すはメニュー内にあるため、既存ケースは補助関数 `clickReset()` でメニューを開いてから押します。[設計と実装記録](../docs/BENTO-UI-REDESIGN.md)
