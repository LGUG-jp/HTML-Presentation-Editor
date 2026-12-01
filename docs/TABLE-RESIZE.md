# Issue #9 表リサイズ：技術検証と実装設計

2026-12-01 / 基準 main: ba54ca6ad4abbdaed093729da3e7b651e2cd6e2a (0.1a10)

## 状態
本PRは最小PoCと設計記録。配布用HTML・既存テスト・mainは未変更。0.1公開前総合検証の完了は未確認。#9 はOpenのまま、#11のデザイン全面改修とは分離する。PR #10は未マージだが参照済み。

## 試作と予備検証
[tests/fixtures/table-resize-poc.html](../tests/fixtures/table-resize-poc.html) は固定の合成表専用の独立した試作。既存アプリと同様の sandbox="allow-scripts"、iframe自体のtransformによる倍率変更、セッション・送信元確認、CSPを用いる。表を直接変更せず仮枠を表示し、pointerupで幅/高さの候補値だけを報告する。保存、履歴、実アプリのソース照合、3方向のハンドルはまだ実装していない。probeは合成表のCSS制約を調べる試験専用経路であり製品には移植しない。

Linux Chromium 144.0.7559.96、Python Playwright、headless、viewport 1100×900、オフライン設定。環境の管理ポリシーにより file:// は ERR_BLOCKED_BY_ADMINISTRATOR のため、同一HTMLを page.set_content() で読み込んだ（file:// 動作保証ではない）。登録ファイルのblob SHAはローカルで検証したファイルと一致。

| 項目 | 実測結果 |
|---|---|
| 25/50/75/100/150/200% | 各倍率で資料内の+40/+20 CSS pxを意図したマウス移動に対し、6/6で候補値の増分が+40/+20、表styleと寸法は不変 |
| Esc | 当初、pointerdownのpreventDefaultによりフォーカスが残り失敗。親側Esc処理とiframeハンドルの明示フォーカスを加え、再試験で取消・変更なし |
| 移動なし | noop、変更候補なし |
| 内容による縮小制限 | 180×80pxの表に10×10pxを試験指定した結果、実寸178.28125×59px。試験終了後style文字列と180×80pxの実寸を復元 |
| 未捕捉pageerror・HTTP(S)リクエスト | 観測0件（合成試験のみ） |

座標については、iframe内のclientX/Y差分はiframe側CSS pxとして取得できたため、同じ座標系なら親の倍率で再除算しない。25%では10pxのハンドルが2.5画面pxになり操作しにくいため、製品は画面上の操作領域を一定程度確保する。transformされた表・祖先、スクロール、罫線/box-sizing、CSS制約などの網羅検証は未実施。

### 再現手順（Codex）
WindowsのChrome/Edgeで試作ファイルをfile://からオフラインで開く。倍率25/50/75/100/150/200%ごとに右下ハンドルをドラッグし、statusに出るproposalのbefore/afterが同じこと、候補増分を確認する。Playwrightでは縮小iframeのlocator.clickだけに頼らず、親側frame位置＋frame内getBoundingClientRectのハンドル中心×倍率でpage.mouseを操作する。資料内40×20pxの増分を試すなら親画面の移動は倍率×40、倍率×20。Esc、移動なし、pointercancel、lostpointercapture、親側Cancel、スクロールも確認。親の開発者コンソールから send('probe',{w:10,h:10}) を試せる。表示されたafter/restoredを比較する。これは合成データ専用。

## 製品実装の次段階
1. 現行の表全体選択・開始タグ・selected.tableの検証を使う。パネル数値入力（px、空欄は変更なし、暫定1〜10000px）を先行する。
2. patchLocatedAttributes / styleChange / verifyInlineStyle / patchBoxDesign相当の部分更新を再利用する。既存の表照合（beginTableChange等）またはデザイン部分更新を限定拡張し、対象の一意性、変更前後のプレビュー照合、対象以外のソース保全、commitChangeを必須とする。表行列の処理や通常の文章・箱の編集経路を広範囲に書き換えない。
3. 指定値と実際の表示寸法を区別（getComputedStyleの寸法とgetBoundingClientRectの矩形は同義ではない）。%/auto/calc/クラス指定等を固定pxへ変更する場合は明示。!importantを強制上書きしない。安全に扱えない座標・CSSではドラッグを抑止。文字、セル、親CSS、table-layout等を自動変更しない。
4. 表だけを対象に右辺・下辺・右下の3ハンドル。原本を触らず仮枠、確定時に数値入力と同じ経路を通し1操作1Undo。pointerupの最終座標も取り込み、旧セッション・未反映入力・IME・別操作・JS実行中・選択変更・倍率変更等を拒否/取消。pointer captureと親/子両方のEscを検証。ハンドルは保存HTMLに含めない。任意資料CSSとの衝突・画面上の操作領域・スクロール追従・ズーム中断を検証。
5. JS停止中・既存対応の静的な表に限定。結合/入れ子/動的表・疑似表、列/行個別寸法、画像/箱への展開は今回対象外。
6. 既存61ケース＋追加ケースをCodexが独立検証。Windows Chrome/Edge、file://、オフライン、Undo/Redo、差分、保存再読込、BOM/CRLF、対象外バイト、CSS/JSアニメーション、印刷、IME、安全性。配布用HTMLに依存を追加しない。

## 判断・残課題
最小PoCでは座標計算・非破壊な候補表示・取消・CSSによる寸法制約の存在が確認できた。製品への組込み可否は実アプリのソース照合、競合管理、Windows両ブラウザでの検証後に判断する。数値入力を先行し、成立した共通経路へドラッグを接続する。0.1公開前総合検証を妨げず、#9をCloseしない。UI全面改修は#11でClaudeが担当する。
