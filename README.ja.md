# Immu(ne)Chat — 実験的P2P Androidメッセンジャー

[English](README.md) | **日本語**

[![Transport core CI](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml/badge.svg?branch=main)](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml)
[![Signed Android release](https://github.com/PYU224/immu-ne-chat/actions/workflows/signed-release.yml/badge.svg)](https://github.com/PYU224/immu-ne-chat/actions/workflows/signed-release.yml)

Immu(ne)Chatは、インターネットが不安定・利用できない状況でも、近くにいるAndroid端末同士で連絡できることを目指す実験的なメッセンジャーです。近距離通信にはBluetooth Low Energy（BLE）とWi-Fi Awareを使います。Nostrリレーを使う遠距離通信にはインターネット接続が必要です。

**ダウンロード:** 署名済みのテスト版APKは[GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases)と[Zapstore](https://zapstore.dev/apps/chat.immunechat.app)で公開しています。

<img src="sample.jpg" width="320" alt="Immu(ne)Chatの画面">
<img src="sample2.jpg" width="320" alt="Immu(ne)Chatの画面">
<img src="sample3.jpg" width="320" alt="Immu(ne)Chatの画面">

※画像は以前の日本語版の画面です。

## 制作の背景

**PYUが、個人としてのモルドバ支援の一環として制作しています。** PYUはモルドバの企業からサーバーを借りる形で支援し、AAR Japanを通じてモルドバにいるウクライナ難民への寄付も行いました。本アプリは独立した個人のプロジェクトであり、AAR Japanやサーバー提供企業との提携・推奨を示すものではありません。

通信障害などでインターネットが使えない時にも、近くの人同士が連絡を取り合えることを目指しています。これは開発上の目標であり、非常時の通信を保証するものではありません。現在は実験版で、待ち受け中の受信についても調査・検証中です。

名前には「Immu（淫夢）neChat」という言葉遊びを込めています。淫夢のコミュニティの方々に加え、オフライン通信という目的や、その背景にあるモルドバ支援に関心を持つ方々にも使ってもらいたいと考えています。

2026年8月29日・30日のオニオンケット11に合わせて最初の公開試験を行いました。イベント公式アプリではなく、主催者による保証・推奨を受けたものではありません。イベント終了後も開発を継続しています。

## 言語

- 標準・翻訳欠落時の表示は英語です。
- 初回起動時、端末の言語が日本語なら日本語、それ以外なら英語を選びます。
- **設定 → 言語**から変更できます。次回以降は保存済みの選択を優先します。
- 初期設定、主要画面、ファイル受信確認、通知文を英日で表示します。既に出ている通知は、再通知まで元の言語が残る場合があります。診断イベント名や生の技術ログは解析のため維持します。

## 通信方式

| 方式 | 用途 | インターネット |
| --- | --- | --- |
| BLE | 近くの端末の発見、短文、制御情報 | 不要 |
| Wi-Fi Aware（NAN） | 対応Android端末間の近距離通信・ファイル転送。アクセスポイント不要 | 不要 |
| Nostr | リレーを使う遠距離通信 | 必要 |

近距離通信には、両端末が電波の届く範囲にあり、必要な権限と無線機能が有効であることが必要です。離れた場所の端末を直接つなぐものではありません。比較試験では両端末を同じ通信モードにしてください。「ローカルのみ」はNostrを無効にし、BLE・Wi-Fi Awareを使います。

## 検証状況と制限

- 2026年8月28日、Pixel 6a（Android 17）とXiaomi XIG03（Android 15）のBLE-only試験で、短文、配送ACK、再起動後の再発見、画面消灯後の再接続・受信を確認しました。
- 9月16日の双方向ファイル転送試験で、送信側の中断により受信側の確認画面が閉じることを確認しました。
- **アプリをスワイプ終了し、スリープさせた状態の受信は、まだ安定していません。** 再起動後の再送まで届かない事象を確認しています。PR #33は診断ログの追加で、受信不具合の修正ではありません。その診断ログの実機試験はまだ実施されていません。
- ファイル添付はWi-Fi Awareのバイナリ転送になりました。長いテキストが重いTCP転送経路に回る場合があり、引き続き調査が必要です。
- 到達・保存・再接続、多人数の密集環境、輻輳、電池消費については検証が必要です。メーカーの省電力制御にも影響されます。
- 近距離無線やリレーから、端末の存在・通信時刻などの情報が見える場合があります。独立したセキュリティ監査は受けていません。
- 緊急通報や人命に関わる通信を本アプリに依存しないでください。Tor・VPN・OnionShareの代わりにはなりません。

## インストールと初回試験

ストア配布はまだ行っていません。[GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases)に署名済みAPKが公開されている場合は、添付のSHA-256と照合して使用してください。CIのartifactは開発試験用で、通常の利用者向け配布物ではありません。

1. 両端末を同じアプリ版に更新します。
2. APKをインストールし、通信方式に必要なBluetooth・付近のデバイス・通知などの権限を許可します。位置情報も必要になる場合があります。
3. アカウントを作成・読み込みし、秘密鍵や復旧情報を安全に保管します。
4. 最初は両端末を「診断: BLEのみ」にしてアプリを開き、短文を双方向に送ります。
5. 配送状態を確認してから、画面消灯やタスクのスワイプ終了を別々に試します。

アンインストールやデータ消去で、アカウント・会話・設定・ログが失われる場合があります。

## 開発

Node.js 24、JDK 21、Android SDKが必要です。

```bash
npm ci
npm test
npm run build
npx cap sync android
cd android
bash ./gradlew assembleDebug assembleRelease
```

PRではJavaScript・Kotlinのテスト、型検査、Webビルド、Capacitor同期、Android Debug／unsigned Releaseビルドを実行します。署名付きリリース工程は、手動実行または`v*`タグから署名済みAPKとSHA-256を生成します。

## 関連資料

- [リリース情報](RELEASE_NOTES.md)・[変更履歴](CHANGELOG.md)
- [ロードマップ](ROADMAP.md)・[サポート範囲](SUPPORT.md)
- [プライバシー](PRIVACY.md)・[セキュリティ](SECURITY.md)
- [待ち受け受信の試験手順](docs/BACKGROUND_RECEIVE_DIAGNOSTICS_JA.md)
- [不具合を報告](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)

## ライセンス

ImmuneChat は [MIT License](LICENSE) で公開しています。配布先の検討は [Issue #26](https://github.com/PYU224/immu-ne-chat/issues/26) で追跡しています。

