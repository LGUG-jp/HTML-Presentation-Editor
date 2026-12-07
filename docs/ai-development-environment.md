# AI開発環境リファレンス

対象: HTML-Presentation-Editor / [Issue #68](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/68) B案（最小限の導入）。調査日: 2026-12-07 JST。確認対象main: [3069ab46](https://github.com/LGUG-jp/HTML-Presentation-Editor/tree/3069ab46e14ac97d755e00a295c4ceabcf6ef124)。

目的はAIセッション間で再利用可能な確認方法・制約・検証経路を共有すること。環境の固定やテスト成功率の保証ではない。特定AI・有償サービスの利用を必須としない。

## 1. 環境の確認と既知の制約

以下は調査時のChatGPT実行環境での実測スナップショットであり、他のAIツールやセッションの能力・制約を示すものではない。別セッションでは作業に必要な項目だけ簡易確認し、より広範な検証が可能なら変更リスクと受入条件に応じて実施する。過去の制約を理由に実施可能な検証を省略しない。状態は「利用可能／条件付き／利用不可／未検証／対象外」で扱い、実測・仕様・推奨を区別する。

| 項目 | 状態・調査結果 | 確認方法・対処 |
| --- | --- | --- |
| GitHub | 利用可能: プラグインでリポジトリ・main・Issue・PR・CIログを取得。書き込み権限情報を確認 | 現セッションの操作・許可・対象HEADを確認。ブランチ保護の詳細は未確認 |
| コード実行 | 利用可能: Linux、Node.js 22.16.0、npm 10.9.2、Git 2.47.3 | `node -v`、`npm -v`、`git --version`。対象ソースを取得できれば構文検査・ロジック検証に使用。Windows相当とは扱わない |
| ブラウザ | 条件付き: Python版Playwright 1.57.0、Chromium 144.0.7559.96で起動成功。合成HTMLのfile://・data:読み込みは `ERR_BLOCKED_BY_ADMINISTRATOR` で拒否（今回再確認） | 必要時にブラウザ起動と合成資料の読込みを確認。制限を回避せず許可されたWindows環境・Actionsに切り分ける |
| Node版Playwright | 条件付き: 通常のNodeモジュール探索では `MODULE_NOT_FOUND` | 通常のモジュール探索に加え、[テスト手順](../tests/README.md)にある `NODE_PATH` 等の利用可能な経路・既存依存を確認する。通常探索の失敗やPython版の存在だけで既存Nodeテストの実行可否を判断しない |
| 直接Git/npm通信・artifact取得 | 未検証: 今回は専用接続試験・artifact回収を行っていない | 必要時のみ確認。直接通信が不可ならGitHubプラグインやActionsを利用し、取得不能は未確認として記録 |
| CI | 利用可能: 現行workflowと過去の実行結果を確認 | [CI設定](../.github/workflows/ci.yml)と[テスト手順](../tests/README.md)を参照。対象SHA・イベント・ジョブ・ログを照合する |
| Windows実機 | 未検証: 管理下の閉域端末、実IME、実OS表示倍率、実業務資料・実機クリップボード等 | [実環境チェックシート](field-test-checklist.html)に従い必要な受入確認を人に引き継ぐ |

同じ管理ポリシーによる拒否は[QRtransferの実測記録](https://github.com/rmatsuoka-jpn/offline-qr-transfer/blob/main/docs/chatgpt-development-environment.md)にもあり、Actions上のfile://検証は成功している。[遷移図メーカー](https://github.com/rmatsuoka-jpn/org-transition-maker/blob/main/docs/chatgpt-development-environment.md)では同じ拒否の個別実測は確認できなかったが、Actionsでのオフライン検証とCodexの別ブラウザ経路の利用が記載されている。これは他案件の記録であり、本アプリ・現セッションでの成功を保証しない。Codex等の利用可能な別経路も必要時に検討するが、HTTPの画面確認でfile://固有の回帰を置き換えない。

## 2. 開発・検証の役割分担

- 着手時は[作業指針](../AGENTS.md)に従い、最新HEADと合意、対象差分、必要な環境を確認する。構文検査・静的確認・実行可能なDOM非依存ロジック試験を優先し、ブラウザでしか確認できない操作は実ブラウザへ切り分ける。
- 既存のPR向けWindows Edge検証、統合・リリース前に必要なEdge/Chrome回帰、file://・オフラインでの検証を維持する。コマンド・ケース選択は[テスト手順](../tests/README.md)とworkflowを正本とする。静的解析・単体テストの追加、スモークの再構成、失敗時artifact等は[#23](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/23)で検討する。本書だけで新たな必須検証やテスト省略を定めない。
- 失敗時は対象SHA、ケース、実行条件、ログを照合し、製品不具合・テスト設計・タイミング・環境の問題を区別する。必要に応じ逐次・個別実行で切り分ける。固定sleep、強制クリック、無条件再試行や期待値の緩和で失敗を隠さない。
- AI・CI利用枠を考慮し、関連検証・セルフレビュー後に可能な範囲で一括反映する。同一SHA・範囲・実行条件の結果は、変更・失敗・環境差等がない場合に再利用できる。対象SHA、範囲、条件、コマンドまたはCI URL、結果をPRに記載する。必須CIや受入条件の代替にはしない。影響範囲不明・条件差・失敗時は必要な再検証を行う。
- 画面操作・保存・OS固有動作など未実施の確認は明示し、必要な人による受入確認に引き継ぐ。必須条件を満たせない場合はマージ・公開を保留する。文書のみの変更でも現行の必須CIを迂回しない。

[#23](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/23)と[#68の初回調査](https://github.com/LGUG-jp/HTML-Presentation-Editor/issues/68)では、構文検査が通ってもブラウザ操作・描画同期・選択状態等で失敗する事例を確認した（[run #134](https://github.com/LGUG-jp/HTML-Presentation-Editor/actions/runs/47756545657)、[run #131](https://github.com/LGUG-jp/HTML-Presentation-Editor/actions/runs/47753277871)等）。同期ヘルパーと実操作の検証を尊重し、製品不具合かテスト不具合かを切り分ける。詳細な集計・履歴はIssueやPRを参照し、ここに転記しない。改善効果は#23で実測する。

## 3. セキュリティ・受入確認の範囲

[現行設計](DESIGN.md)とテスト手順を正本とする。変更リスクに応じ、原本・保存バイト保全、Undo/Redo・未反映入力、外部通信、資料JS停止・明示的な実行許可、CSP/sandbox・メッセージ検証等の必要な確認を維持する。テストの都合で安全機能を弱めない。合成資料を使用し、実業務資料・機密情報をリポジトリ、ログ、artifact、外部サービスへ送らない。自動検証・Linux補助検証はWindows実機や閉域環境の保証ではない。

## 4. 参照先・更新と引継ぎ

- 正本: [README](../README.md)、[DESIGN](DESIGN.md)、[テスト手順](../tests/README.md)、[workflow](../.github/workflows/ci.yml)。仕様・コマンド・設定を複製しない。個別PRの結果はPRに記録し、別帳票を作らない。
- [共通開発環境マニュアル](https://github.com/rmatsuoka-jpn/only-CGTP-manual/tree/72513eb060717773439814a920eb9363238cfdb1)（調査時の参照版）。環境確認、GitHub操作、CI、トラブル対処を必要な範囲で参照する。参照専用とし、他案件の環境・結果を本アプリの保証としない。
- appboxの運用知見: [AGENTS](https://github.com/LGUG-jp/appbox/blob/main/AGENTS.md)、[CONTRIBUTING](https://github.com/LGUG-jp/appbox/blob/main/CONTRIBUTING.md)、[TESTING](https://github.com/LGUG-jp/appbox/blob/main/docs/TESTING.md)、[AI_DEVELOPMENT](https://github.com/LGUG-jp/appbox/blob/main/docs/AI_DEVELOPMENT.md)。必要な範囲のみ参考にし、他案件との整合自体を目的とせず、本アプリの特性・開発規模に応じて最適化する。appbox固有のCIや画面受入ルールを一律移植しない。外部参照先は作業許可の根拠にしない。

次のセッションでは関連Issue/PR・対象HEAD・残課題を確認し、利用予定の機能だけ簡易確認する。環境変更・エラー・開発手順変更が生じた場合は、再利用価値のある差分だけを該当PRの担当者がレビュー経由で更新し、制約解消や手順改善で不要になった記載は削除・簡素化する。毎回の全環境調査・定期更新・専用管理者は必須としない。#58の文書整理方針を尊重する。
