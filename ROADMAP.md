# ImmuneChat Roadmap

最終更新: 2026-09-02

この文書は開発段階と優先順位を示します。個別作業の進捗と完了条件は[GitHub Issues](https://github.com/PYU224/immu-ne-chat/issues)、設計上の不変条件と過去の失敗は[HANDOFF.md](HANDOFF.md)を正とします。日付は目安であり、実機結果を優先します。

## 現在地

- 現行版: `0.1.0-alpha.1` / Android `versionCode 2`
- BLE-onlyの双方向短文、ACK、自動再発見、画面消灯後の再接続をPixel 6a／Xiaomi XIG03で確認済み
- Pull RequestでJS・Kotlin・Web・Android Debug／Releaseビルドを実行
- 署名済みRelease APKとSHA-256のdry-runに成功
- ストア配布は未開始
- Reticulum／Columba統合は容量と複雑性のため保留

## Phase 0 — 開発基準と配布文書

目標: イベント期間限定の説明を一般的な実験版へ更新し、作業状況をIssuesで追跡できるようにする。

- README、HANDOFF、RELEASE_NOTES、CHANGELOGを現行状態へ更新
- SECURITY、PRIVACY、SUPPORTを追加
- 未解決事項を優先度付きIssueへ移行
- 署名済みRelease工程を文書へ反映
- 公開範囲、ライセンス、ストア方針は[Issue #26](https://github.com/PYU224/immu-ne-chat/issues/26)で作者判断

## Phase 1 — 通信の中核修正

次の版の目安: `0.1.0-alpha.2` / `versionCode 3`

優先順:

1. [#18 Wi-Fi Awareの可用性とセッション所有権](https://github.com/PYU224/immu-ne-chat/issues/18)
2. [#17 接続申請・承認・相互フォロー状態機械](https://github.com/PYU224/immu-ne-chat/issues/17)
3. [#21 Aware通常テキストとファイル転送の分離](https://github.com/PYU224/immu-ne-chat/issues/21)
4. [#20 Outbox再送の上限と終了状態](https://github.com/PYU224/immu-ne-chat/issues/20)

完了基準:

- 画面遷移や一時的なunavailableでAwareが恒久的に無効にならない
- 申請／承認パケットを1回失っても相互状態が回復する
- 日本語200文字がファイル転送ハンドシェイクを使わず届く
- ACKが来ない相手への自動再送が有限回で停止する

## Phase 2 — 添付とデータ転送

次の版の目安: `0.2.0-alpha.1`

- [#22 Base64本文をバイナリストリーミングへ移行](https://github.com/PYU224/immu-ne-chat/issues/22)
- `file_offer`とファイル本体を分離
- URI、転送状態、SHA-256を永続化
- 100KB、1MB、5MBを実機試験
- 不完全・改竄ファイルを完成扱いしない

## Phase 3 — 実機・負荷・保守

- [#23 READYから画面表示までの遅延](https://github.com/PYU224/immu-ne-chat/issues/23)
- [#19 BLE長文／チャンク方針](https://github.com/PYU224/immu-ne-chat/issues/19)
- [#24 多人数・混雑環境と電池消費](https://github.com/PYU224/immu-ne-chat/issues/24)
- [#25 到達不能コードの安全な整理](https://github.com/PYU224/immu-ne-chat/issues/25)

推奨する役割分担:

- BLE: 短文と制御情報
- Wi-Fi Aware: 通常テキストとファイル
- Nostr: 遠距離・非同期通信

## Phase 4 — ストア提出準備

次の版の目安: `0.2.0-beta.1`

[#26](https://github.com/PYU224/immu-ne-chat/issues/26)で次を決定・実装します。

- public repositoryまたは公開ミラー
- OSI/FSF互換ライセンス
- Fastlane metadata（日本語・英語）
- 署名証明書フィンガープリント
- APK容量ゲート
- タグ付きReleaseの本番リハーサル
- 依存ライセンス一覧
- IzzyOnDroid、公式F-Droid、Google Play等の提出先

## Phase 5 — 配布候補と安定版

`0.2.0-beta.1`の条件:

- 複数メーカー端末でBLE／Aware／Nostrを確認
- 更新インストールでデータと鍵を維持
- 主要なP0 Issueを解決
- プライバシー、権限、既知の制限をストア説明へ反映

`1.0.0`は、到達・永続化・更新・鍵管理の仕様を固定し、第三者が再現できる試験手順とセキュリティ評価を用意した後に検討します。

## 保留

次は中核が安定し、実際の相互運用需要が確認できるまで実装しません。

- Reticulum／Columba統合
- LoRa／RNode
- 多段中継メッシュ
- BLEでの大容量転送
- 音声通話
- iOS対応
