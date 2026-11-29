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
