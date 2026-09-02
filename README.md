# ImmuneChat — 実験的P2P Androidメッセンジャー

[日本語](#日本語) | [English](#english)

[![Transport core CI](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml/badge.svg?branch=main)](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml)
[![Signed Android release](https://github.com/PYU224/immu-ne-chat/actions/workflows/signed-release.yml/badge.svg)](https://github.com/PYU224/immu-ne-chat/actions/workflows/signed-release.yml)

<img src="sample.jpg" width="480">

<img src="sample2.jpg" width="480">

<img src="sample3.jpg" width="480">

---

## 日本語

### 概要

ImmuneChatは、インターネット接続が不安定または利用できない状況でも、近くにいるAndroid端末同士でメッセージ交換を試みる実験的なP2Pメッセンジャーです。遠隔地との通信にはNostrリレーとインターネット接続を使用します。

2026年8月29日・30日のオニオンケット11に合わせて最初の公開試験を行いました。イベント公式アプリではなく、主催者による保証・推奨を受けたものではありません。イベント終了後も一般的な実験版として開発を継続しています。

**現在のテスト版:** 0.1.0-alpha.1（Android versionCode 2）

- [リリース情報](RELEASE_NOTES.md)
- [変更履歴](CHANGELOG.md)
- [ロードマップ](ROADMAP.md)
- [サポート範囲](SUPPORT.md)
- [プライバシー](PRIVACY.md)
- [セキュリティ](SECURITY.md)
- [不具合を報告](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)

### 通信方式

- **Bluetooth Low Energy（BLE）**：近くの端末の発見、短いメッセージ、制御情報
- **Wi-Fi Aware（NAN）**：対応端末間の近距離通信。アクセスポイントは不要ですが、端末・OSの対応が必要です
- **Nostr**：インターネットとリレーを使用する遠距離・非同期通信

近距離試験では両端末で同じ通信モードを選んでください。BLEやWi-Fi Awareは、離れた場所の端末を直接接続するものではありません。

### 確認済みの範囲

2026年8月28日、Google Pixel 6a（Android 17）とXiaomi XIG03（Android 15）のBLE-only試験で次を確認しました。

- 双方向の短文送信と配送ACK
- 起動後の自動探索
- 一方の端末を再起動した後の再発見
- 画面消灯・スリープ後の再接続と受信

無線上の発見・READYはおおむね2秒以内でしたが、画面のピア一覧への反映にはさらに時間がかかる場合があります。メーカー独自の省電力制御によって挙動は変わります。

### インストール

現在、ストア配布は行っていません。試験する場合は[GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases)に添付された署名済みAPKを使用し、同時に公開されるSHA-256ファイルと照合してください。Actionsの一時artifactや第三者が再配布したAPKは、通常の利用者向け配布物ではありません。

1. 通信する全端末を同じバージョンへ更新します。
2. Androidの案内に従い、APKをインストールします。
3. Bluetooth、付近のデバイス、通知、必要に応じてWi-Fi／位置情報の権限を許可します。
4. アカウントを作成または読み込み、秘密鍵・復旧情報を安全に保管します。
5. 最初の近距離試験では両端末を「BLEのみ」にします。
6. 相手が表示された後、短い文章を送り、配送状態を確認します。

アンインストールやアプリデータ消去を行うと、端末内のアカウント、会話、設定、ログが失われる場合があります。

### 既知の制限

- 開発中のプレリリースであり、到達、保存、再接続を保証しません。
- 長文、BLEチャンク、画像・ファイル転送、Wi-Fi Aware、Nostrは短文BLEほど検証されていません。
- 日本語33文字を超えるAwareテキストが重いファイル転送経路へ回る問題を追跡中です。
- 画像は現在Base64を含む本文として扱うため、大きく膨らみます。
- 多人数が密集した環境の接続上限、輻輳、電池消費は未検証です。
- BLEやWi-Fi Awareは端末の存在を近隣機器へ示す可能性があります。
- Nostrリレーやネットワーク提供者から、通信時刻などのメタデータが見える可能性があります。
- 独立した第三者セキュリティ監査を受けていません。
- Tor、VPN、OnionShareの代わりにはなりません。
- 緊急通報、救命、防災、その他失敗が重大な影響を与える通信には使用しないでください。

### 開発

必要環境はNode.js 24、JDK 21、Android SDKです。

```bash
npm ci
npm test
npm run build
npx cap sync android
cd android
./gradlew assembleDebug assembleRelease
```

Pull Requestと`main`へのpushでは、回帰テスト、Kotlin純ロジック、型検査、Webビルド、Capacitor同期、Debug／unsigned Release APKビルドを実行します。手動実行または`v*`タグでは、登録済みのリリース鍵を使って署名済みAPKとSHA-256を生成します。

プロジェクトのライセンスと公開配布方針は現在検討中です。決定は[Issue #26](https://github.com/PYU224/immu-ne-chat/issues/26)で追跡します。

---

## English

### Overview

ImmuneChat is an experimental peer-to-peer Android messenger intended to exchange messages between nearby devices when Internet access is unreliable or unavailable. Remote communication uses Nostr relays and requires Internet access.

The first public test was held around Onionket 11 on August 29–30, 2026. ImmuneChat was not an official event app and was not endorsed by the organizers. Development continues as a general experimental pre-release after the event.

**Current test version:** 0.1.0-alpha.1 (Android versionCode 2)

See the [release notes](RELEASE_NOTES.md), [changelog](CHANGELOG.md), [roadmap](ROADMAP.md), [support policy](SUPPORT.md), [privacy notice](PRIVACY.md), and [security policy](SECURITY.md).

### Transports

- **Bluetooth Low Energy (BLE):** nearby discovery, short messages, and control data
- **Wi-Fi Aware (NAN):** nearby communication without an access point on supported Android devices
- **Nostr:** remote and asynchronous communication over Internet relays

Use the same transport mode on both devices for nearby testing.

### Verified baseline

On August 28, 2026, bidirectional short-text delivery, delivery acknowledgements, automatic discovery, rediscovery after restarting one device, and reconnection after screen-off were verified between a Google Pixel 6a running Android 17 and a Xiaomi XIG03 running Android 15 in BLE-only mode.

### Installation

There is no app-store distribution yet. Testers should use a signed APK attached to [GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases) and compare it with the published SHA-256 file. Temporary Actions artifacts and third-party APK mirrors are not normal user releases.

Update every participating device to the same version, grant the requested Android permissions, and use BLE-only mode for the first nearby test. Uninstalling or clearing app data may remove local identities, conversations, settings, and logs.

### Limitations

ImmuneChat is an unaudited experimental pre-release. Long messages, attachments, Wi-Fi Aware, Nostr, dense environments, congestion, and battery use require more testing. It is not a replacement for Tor, a VPN, OnionShare, emergency communications, or any system whose failure could affect life, property, or legal rights.

### Development

Node.js 24 and JDK 21 are required. CI runs regression tests, Kotlin protocol tests, the web build, Capacitor synchronization, and Android Debug/Release builds. The signed-release workflow creates a signed APK and SHA-256 file for manual dry-runs or `v*` tags.

Licensing and public distribution are being decided in [Issue #26](https://github.com/PYU224/immu-ne-chat/issues/26).
