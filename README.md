# ImmuneChat — オニオンケット11期間限定テスト公開

[日本語](#日本語) | [English](#english)

[![Transport core CI](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml/badge.svg?branch=main)](https://github.com/PYU224/immu-ne-chat/actions/workflows/transport-core.yml)

<img src="sample.jpg" width="480">

<img src="sample2.jpg" width="480">

<img src="sample3.jpg" width="480">

---

## 日本語

### 概要

ImmuneChatは、インターネット接続が不安定または利用できない状況でも、近くにいるAndroid端末同士でメッセージを交換することを目指した実験的なP2Pメッセンジャーです。

このAPKは、[オニオンケット11（2026年8月29日・30日）](https://onioncomic.market/)に合わせた期間限定のテスト公開版です。オニオンケット公式アプリではなく、主催者による保証・推奨を受けたものではありません。

**現在のテスト版:** 0.1.0-alpha.1（Android versionCode 2） — [リリース情報](RELEASE_NOTES.md) / [変更履歴](CHANGELOG.md) / [不具合を報告](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)

### 通信方式

- **Bluetooth Low Energy（BLE）**：近くの端末の発見と短いメッセージの送受信
- **Wi-Fi Aware（NAN）**：対応端末間の近距離通信。端末・OSによっては利用できません
- **Nostr**：インターネットとリレーを利用する遠距離通信

近距離通信を試す場合は、両方の端末で同じ通信モードを選んでください。BLEやWi-Fi Awareは、オンラインイベント上の離れた参加者同士を直接接続するものではありません。離れた場所との通信にはNostrとインターネット接続が必要です。

### 2026年8月28日時点で確認できたこと

Google Pixel 6a（Android 17）とXiaomi XIG03（Android 15）の2台をBLEのみの設定で試験し、次を確認しています。

- 双方向の短文送信と受信確認
- アプリ起動後の自動スキャンと相手の発見
- 片方の端末を再起動した後の自動再発見
- 画面消灯・スリープ後の再接続とメッセージ受信

今回のログではBLEの電波上の発見と接続はおおむね2秒以内に完了しましたが、画面への反映には数秒以上かかる場合があります。特にメーカー独自の省電力制御がある端末では挙動が異なる可能性があります。

### インストールと試し方

1. このページからAPKをAndroid端末へダウンロードします。
2. Androidの案内に従い、この配布元からのAPKインストールを一時的に許可します。
3. ImmuneChatを起動し、Bluetooth、付近のデバイス、通知など、表示された必要権限を許可します。端末やAndroidの版によっては位置情報またはWi-Fi関連の権限も必要です。
4. アカウントを作成または読み込みます。秘密鍵や復旧情報が表示された場合は、他人へ送らず安全に保管してください。
5. 近くの2台で試す場合は、両方で同じ通信モード（最初は「BLEのみ」を推奨）を選びます。
6. 相手が表示されるまで数秒待ち、接続・フォロー操作を行ってから短い文章を送ります。
7. 「受信済み」などの配送状態を確認します。表示されない場合、相手が再接続した後に再送されることがあります。

### うまく発見できない場合

- 両端末でBluetoothがオンになっているか確認してください。
- 両端末で同じ通信モードが選ばれているか確認してください。
- アプリを前面に表示したまま10〜30秒ほど待ってください。
- Androidの「付近のデバイス」などの権限が拒否されていないか確認してください。
- Xiaomi／HyperOSなどでバックグラウンド動作が止められる場合は、端末のアプリ別省電力設定を確認してください。
- 改善しない場合は、アプリを終了して再度起動してください。データを残したい場合は、アンインストールしないでください。

### セキュリティとプライバシー

- メッセージ本文は各通信経路で共通のNIP-44暗号化層を通します。
- ただし、この試験版は独立した第三者によるセキュリティ監査を受けていません。高い機密性が必要な用途には使用しないでください。
- ImmuneChatはTor、VPN、OnionShareの代わりではなく、インターネット通信を自動的に匿名化するものでもありません。
- BLEを有効にすると、近くの機器から端末の存在を観測される可能性があります。Nostr利用時は、リレーなどに通信時刻や接続元に関するメタデータが見える可能性があります。
- デバッグログには端末機種、OS、権限状態、アカウント名・公開鍵、通信識別子などが含まれる場合があります。公開または他人へ送る前に内容を確認してください。

### 既知の制限

- 開発中の試験版であり、メッセージの到達、保存、再接続を保証しません。
- 現在の実機確認は上記2機種が中心で、Android端末ごとの差が大きくあります。
- 長文、画像、ファイル転送、Wi-Fi Aware、Nostr、複数人が密集した環境での負荷は、短文のBLE通信ほど十分に検証されていません。
- 初回起動、アプリの完全終了後、画面復帰後には相手の表示まで時間がかかる場合があります。
- 緊急通報、救命、防災、業務上必須の連絡など、失敗が人命・財産・権利に影響する用途には使用しないでください。
- アンインストールすると、端末内のアカウント、会話、設定、ログが失われる場合があります。

[不具合報告フォーム](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)には、端末名、Androidの版、アプリ版、選択した通信モード、発生時刻とタイムゾーン、再現手順を記載してください。デバッグログを送る場合は、個人情報や識別子が含まれていないか先に確認し、秘密鍵は絶対に提出しないでください。

---

## English

### Overview

ImmuneChat is an experimental peer-to-peer messenger intended to exchange messages between nearby Android devices when Internet access is unreliable or unavailable.

This APK is a temporary test release for [Onionket 11, held on August 29–30, 2026](https://onioncomic.market/). It is not an official Onionket app and is not guaranteed or endorsed by the event organizers.

**Current test version:** 0.1.0-alpha.1 (Android versionCode 2) — [Release notes](RELEASE_NOTES.md) / [Changelog](CHANGELOG.md) / [Report a bug](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)

### Transports

- **Bluetooth Low Energy (BLE):** nearby peer discovery and short messages
- **Wi-Fi Aware (NAN):** nearby communication between supported devices; availability depends on the device and OS
- **Nostr:** long-distance communication through Internet relays

For nearby testing, select the same transport mode on both devices. BLE and Wi-Fi Aware do not connect physically distant participants merely because they are attending the same online event. Remote communication requires Nostr and an Internet connection.

### Verified as of August 28, 2026

The following were tested in BLE-only mode between a Google Pixel 6a running Android 17 and a Xiaomi XIG03 running Android 15:

- Bidirectional short-text delivery and delivery acknowledgements
- Automatic scanning and peer discovery after launch
- Automatic rediscovery after restarting one device
- Reconnection and message reception after screen-off/sleep

In this test, radio discovery and connection completed within roughly two seconds, but the peer list may take several more seconds to update on screen. Behavior may differ on devices with aggressive vendor-specific power management.

### Install and try it

1. Download the APK from this page to an Android device.
2. Follow Android's prompt to temporarily allow APK installation from this source.
3. Launch ImmuneChat and grant the requested Bluetooth, Nearby devices, and notification permissions. Depending on the device and Android version, location or Wi-Fi permissions may also be required.
4. Create or import an account. If a private key or recovery information is shown, keep it private and store it safely.
5. For a nearby two-device test, select the same transport mode on both devices. **BLE only** is recommended for the first test.
6. Wait a few seconds for the peer to appear, complete the connection/follow step, and send a short text message.
7. Check the delivery state. If acknowledgement is delayed, the app may retry after the peer reconnects.

### If peers are not discovered

- Confirm that Bluetooth is enabled on both devices.
- Confirm that both devices use the same transport mode.
- Keep the app in the foreground and wait 10–30 seconds.
- Check that Android's Nearby devices and related permissions have not been denied.
- If Xiaomi/HyperOS or another vendor stops background activity, review the per-app battery settings.
- If the problem continues, close and relaunch the app. Do not uninstall it if you need to preserve local data.

### Security and privacy

- Message content passes through a shared NIP-44 encryption layer on every transport.
- This test build has not received an independent third-party security audit. Do not use it for highly sensitive communication.
- ImmuneChat is not a replacement for Tor, a VPN, or OnionShare, and it does not automatically anonymize Internet traffic.
- Enabling BLE may reveal the presence of a nearby device. When using Nostr, relays and network providers may observe metadata such as timing and connection information.
- Debug logs may contain the device model, OS version, permission state, account name/public key, and communication identifiers. Review logs before publishing or sharing them.

### Known limitations

- This is an experimental pre-release build. Message delivery, storage, and reconnection are not guaranteed.
- Most physical-device testing currently uses the two models listed above; Android behavior varies significantly by device.
- Long messages, images, file transfer, Wi-Fi Aware, Nostr, and dense multi-user environments have not been tested as thoroughly as short BLE messages.
- Initial launch, a full app restart, or wake from screen-off may delay peer display.
- Do not rely on this app for emergency calls, life-safety use, disaster response, or any communication whose failure could affect life, property, or legal rights.
- Uninstalling the app may remove local accounts, conversations, settings, and logs.

Use the [bug report form](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml) and include the device model, Android version, app version, selected transport mode, approximate time with time zone, and reproduction steps. Before sharing a debug log, check it for personal information and identifiers. Never submit a private key.
