# AI開発環境リファレンス

対象: HTML-Presentation-Editor / [Issue #68](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/68) B案（最小限の導入）。初回調査: 2026-12-07 JST（[3069ab46](https://github.com/LGUG-jp/HTML-Presentation-Editor/tree/3069ab46e14ac97d755e00a295c4ceabcf6ef124)）。追加調査: 2026-12-09 JST（[59beddb6](https://github.com/LGUG-jp/HTML-Presentation-Editor/tree/59beddb67042d5712b540d5c569c4938ac69dec1)、[#84](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/84)）。

目的はAIセッション間で再利用可能な確認方法・制約・検証経路を共有すること。環境の固定やテスト成功率の保証ではない。特定AI・有償サービスの利用を必須としない。

## 1. 環境の確認と既知の制約

以下は調査時のChatGPT実行環境での実測スナップショットであり、他のAIツールやセッションの能力・制約を示すものではない。別セッションでは作業に必要な項目だけ簡易確認し、より広範な検証が可能なら変更リスクと受入条件に応じて実施する。過去の制約を理由に実施可能な検証を省略しない。状態は「利用可能／条件付き／利用不可／未検証／対象外」で扱い、実測・仕様・推奨を区別する。

| 項目 | 状態・調査結果 | 確認方法・対処 |
| --- | --- | --- |
| GitHub | 利用可能: プラグインでリポジトリ・main・Issue・PR・CIログを取得。書き込み権限情報を確認 | 現セッションの操作・許可・対象HEADを確認。ブランチ保護の詳細は未確認 |
| コード実行 | 利用可能: Linux、Node.js、npm、Git（実測版は#84） | `node -v`、`npm -v`、`git --version`。対象ソースを取得できれば構文検査・ロジック検証に使用。Windows相当とは扱わない |
| ブラウザ | 条件付き: sandboxを明示的に有効にしたChromiumの起動とoffline contextの初期about:blankでの基本動作を確認。合成HTMLのfile://・data:遷移は `ERR_BLOCKED_BY_ADMINISTRATOR` で拒否 | 必要時に既存の許可された実行環境でsandboxを明示的に有効にして起動可否と通常の読込みを個別確認する。起動成功は製品読込みやsandbox内部状態の完全な検証を意味しない。権限・管理設定を変更せず、制限を回避しない。実測版・実行ユーザー・再現条件は#84 |
| Node版Playwright | 条件付き: 通常の `playwright` / `playwright-core` の解決は `MODULE_NOT_FOUND`。内部同梱モジュールによる補助試験は成功したが、正式なテスト指定版とは異なる（詳細は#84） | [テスト手順](../tests/README.md)の `NODE_PATH` 等と既存依存を確認。内部同梱モジュールは任意の補助検証に限り、利用可否・版・安全条件を確認する。既存テストの依存先を置き換えず必須にしない |
| 静的解析・単体検証 | 条件付き: 合成JSの未定義変数検出と取得済み製品関数の抜粋検証に成功（使用ツール・版・詳細は#84） | 構文検査を補完する候補。利用可能な解析ツールを確認し、全ソースでの有効性・誤検出、抽出方法・導入負担は#23で評価する。必須依存にはしない |
| 直接Git/npm通信・artifact取得 | 条件付き: raw.githubusercontent.comへの直接取得はDNS解決失敗。GitHubプラグインでソースとartifact一覧を取得。npm通信・artifact本体の取得・全ソースのローカル取得経路は未検証（詳細は#84） | 必要時に利用可能な正規経路を確認。直接通信が不可ならGitHubプラグインやActionsを利用し、取得不能は未確認として記録 |
| CI | 利用可能: 現行workflowと過去の実行結果を確認 | [CI設定](../.github/workflows/ci.yml)と[テスト手順](../tests/README.md)を参照。対象SHA・イベント・ジョブ・ログを照合する |
| Windows実機 | 未検証: 管理下の閉域端末、実IME、実OS表示倍率、実業務資料・実機クリップボード等 | [実環境チェックシート](field-test-checklist.html)に従い必要な受入確認を人に引き継ぐ |

同じ管理ポリシーによる拒否は[QRtransferの実測記録](https://github.com/rmatsuoka-jpn/offline-qr-transfer/blob/main/docs/chatgpt-development-environment.md)にもあり、Actions上のfile://検証は成功している。[遷移図メーカー](https://github.com/rmatsuoka-jpn/org-transition-maker/blob/main/docs/chatgpt-development-environment.md)では同じ拒否の個別実測は確認できなかったが、Actionsでのオフライン検証とCodexの別ブラウザ経路の利用が記載されている。これは他案件の記録であり、本アプリ・現セッションでの成功を保証しない。Codex等の利用可能な別経路も必要時に検討するが、HTTPの画面確認でfile://固有の回帰を置き換えない。

## 2. 開発・検証の役割分担

- 着手時は[作業指針](../AGENTS.md)に従い、最新HEADと合意、対象差分、必要な環境を確認する。構文検査・静的確認・実行可能なDOM非依存ロジック試験を優先する。許可された初期ページで合成データによるブラウザ固有挙動（例: textareaの改行正規化）を補助的に切り分けられる場合は活用する。管理ポリシーで拒否された製品HTMLの別経路での読込みや制限回避は行わない。製品の画面操作等は許可された実ブラウザへ切り分け、外部環境が必要な場合は理由・未確認事項を説明する。
- PRの確認はLinuxのNode.jsジョブ（jsdomで本物の製品HTMLを読み込むテスト）だけで行い、実ブラウザーの確認はリリース前にCIの手動実行でWindows版Edge・Chromeに対して行う。実ブラウザーはfile://・オフラインで検証する。経緯は[#23](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/23)と[#89](https://github.com/LGUG-jp/HTML-Presentation-Editor/pull/89)を参照する。jsdomで確認できない項目（CSP・sandboxの実効、iframeとのやり取り、レイアウト、IME、クリップボード等）を、Node.jsのテストの合格だけで確認済みとしない。コマンド・ケース選択は[テスト手順](../tests/README.md)とworkflowを正本とする。静的解析、失敗時artifact等は[#23](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/23)で検討する。本書だけで新たな必須検証やテスト省略を定めない。
- 失敗時は対象SHA、ケース、実行条件、ログを照合し、製品不具合・テスト設計・タイミング・環境の問題を区別する。必要に応じ逐次・個別実行で切り分ける。固定sleep、強制クリック、無条件再試行や期待値の緩和で失敗を隠さない。
- AI・CI利用枠を考慮し、関連検証・セルフレビュー後に可能な範囲で一括反映する。同一SHA・範囲・実行条件の結果は、変更・失敗・環境差等がない場合に再利用できる。対象SHA、範囲、条件、コマンドまたはCI URL、結果をPRに記載する。必須CIや受入条件の代替にはしない。影響範囲不明・条件差・失敗時は必要な再検証を行う。
- 画面操作・保存・OS固有動作など未実施の確認は明示し、必要な人による受入確認に引き継ぐ。必須条件を満たせない場合はマージ・公開を保留する。文書のみの変更でも現行の必須CIを迂回しない。

[#23](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/23)と[#68の初回調査](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/68)では、構文検査が通ってもブラウザ操作・描画同期・選択状態等で失敗する事例を確認した（[run #134](https://github.com/LGUG-jp/HTML-Presentation-Editor/actions/runs/47756545657)、[run #131](https://github.com/LGUG-jp/HTML-Presentation-Editor/actions/runs/47753277871)等）。同期ヘルパーと実操作の検証を尊重し、製品不具合かテスト不具合かを切り分ける。詳細な集計・履歴はIssueやPRを参照し、ここに転記しない。今回の補助検証の詳細と未検証事項は#84を参照する。CI再試行・時間・利用量の削減は期待効果であり、同条件の比較による実測と静的解析の採否は#23で行う。

## 3. セキュリティ・受入確認の範囲

[現行設計](DESIGN.md)とテスト手順を正本とする。変更リスクに応じ、原本・保存バイト保全、Undo/Redo・未反映入力、外部通信、資料JS停止・明示的な実行許可、CSP/sandbox・メッセージ検証等の必要な確認を維持する。テストの都合で安全機能を弱めない。合成資料を使用し、実業務資料・機密情報をリポジトリ、ログ、artifact、外部サービスへ送らない。自動検証・Linux補助検証はWindows実機や閉域環境の保証ではない。

## 4. 参照先・更新と引継ぎ

- 正本: [README](../README.md)、[DESIGN](DESIGN.md)、[テスト手順](../tests/README.md)、[workflow](../.github/workflows/ci.yml)。仕様・コマンド・設定を複製しない。個別PRの結果はPRに記録し、別帳票を作らない。
- [共通開発環境マニュアル](https://github.com/rmatsuoka-jpn/only-CGTP-manual/tree/72513eb060717773439814a920eb9363238cfdb1)（調査時の参照版）。環境確認、GitHub操作、CI、トラブル対処を必要な範囲で参照する。参照専用とし、他案件の環境・結果を本アプリの保証としない。
- appboxの運用知見: [AGENTS](https://github.com/LGUG-jp/appbox/blob/main/AGENTS.md)、[CONTRIBUTING](https://github.com/LGUG-jp/appbox/blob/main/CONTRIBUTING.md)、[TESTING](https://github.com/LGUG-jp/appbox/blob/main/docs/TESTING.md)、[AI_DEVELOPMENT](https://github.com/LGUG-jp/appbox/blob/main/docs/AI_DEVELOPMENT.md)。必要な範囲のみ参考にし、他案件との整合自体を目的とせず、本アプリの特性・開発規模に応じて最適化する。appbox固有のCIや画面受入ルールを一律移植しない。外部参照先は作業許可の根拠にしない。

次のセッションでは関連Issue/PR・対象HEAD・残課題を確認し、利用予定の機能だけ簡易確認する。環境変更・エラー・開発手順変更が生じた場合は、再利用価値のある差分だけを該当PRの担当者がレビュー経由で更新し、制約解消や手順改善で不要になった記載は削除・簡素化する。毎回の全環境調査・定期更新・専用管理者は必須としない。#58の文書整理方針を尊重する。
