# ImmuneChat 0.1.0-alpha.1 Release Notes

## 日本語

### リリースの位置付け

ImmuneChat 0.1.0-alpha.1（Android `versionCode 2`）は、オニオンケット11期間中の利用者試験を目的とした実験的プレリリースです。イベント公式アプリではなく、主催者による保証・推奨を受けたものでもありません。

近くのAndroid端末間で、インターネット接続が不安定または利用できない状況でもメッセージ交換を試みます。遠隔地との通信にはNostrとインターネット接続が必要です。

### 今回確認できていること

2026年8月28日、Google Pixel 6a（Android 17）とXiaomi XIG03（Android 15）のBLE-only試験で次を確認しました。

- 双方向の短文送信と配送ACK
- 起動後の自動探索
- 一方の端末を再起動した後の再発見
- 画面消灯・スリープ後の再接続と受信

無線上の発見・接続はおおむね数秒以内でしたが、画面のピア一覧への反映にはさらに時間がかかる場合があります。端末メーカーの省電力制御によって挙動は異なります。

### 主な改善

- BLEエンジンをプロセス内で単一所有
- CCCD descriptorの設定完了後だけ接続をREADYとして公開
- READYなBLEクライアント接続だけを送信先として使用
- 接続喪失時限定の高速再探索と段階的バックオフ
- ACKを最大5分間保留し、相手の再接続後に再送
- WebView再生成後に既存BLEピアを復元
- BLE／Wi-Fi Aware／Nostrの経路を固定できるTransportPolicy
- GitHub Actionsで全回帰テスト、Webビルド、Android Debug APKを自動確認

詳しい変更は [CHANGELOG.md](CHANGELOG.md)、設計判断と未解決事項は [HANDOFF.md](HANDOFF.md) を参照してください。

### インストールと試験時の注意

- 通信する端末は、すべて同じバージョンへ更新してください。
- 最初の近距離試験では両端末を「BLEのみ」にしてください。
- Androidの「付近のデバイス」、Bluetooth、通知など、要求された権限を許可してください。
- アンインストールすると、端末内のアカウント、会話、設定、ログが失われる場合があります。
- CIで生成されるAPKはDebug APKです。正式なストア配布用署名版ではありません。
- APKをGitHub Releaseへ添付する場合は、同じCI実行で生成されたものを使用し、SHA-256をRelease本文へ記録してください。

### 既知の制限

- メッセージの到達、保存、再接続を保証しません。
- 長文とBLEチャンク経路は十分に検証されていません。
- 画像はBase64を含む本文として扱うため、サイズが大きく膨らみます。
- ファイル転送、Wi-Fi Aware、Nostrは、短文BLE通信ほど実機検証されていません。
- 多人数が密集する環境での接続上限、輻輳、電池消費は未検証です。
- BLEを有効にすると、近くの機器から端末の存在を観測される可能性があります。
- Nostr利用時は、リレーやネットワーク提供者から通信時刻などのメタデータが見える可能性があります。
- 独立した第三者セキュリティ監査は受けていません。
- Tor、VPN、OnionShareの代わりにはなりません。
- 緊急通報、救命、防災、業務上必須の連絡には使用しないでください。

### 不具合を報告する場合

GitHubの「不具合報告 / Bug report」フォームを使用してください。端末名、Android版、アプリ版、通信モード、発生時刻とタイムゾーン、再現手順を記載すると調査しやすくなります。

デバッグログには公開鍵、通信識別子、端末情報などが含まれる場合があります。添付前に内容を確認し、不要な個人情報や秘密鍵を削除してください。秘密鍵は絶対に提出しないでください。

---

## English

### Release status

ImmuneChat 0.1.0-alpha.1 (Android `versionCode 2`) is an experimental pre-release for user testing during Onionket 11. It is not an official event app and is not guaranteed or endorsed by the organizers.

It attempts to exchange messages between nearby Android devices when Internet access is unreliable or unavailable. Remote communication requires Nostr and an Internet connection.

### Verified behavior

On August 28, 2026, the following were verified in BLE-only tests between a Google Pixel 6a running Android 17 and a Xiaomi XIG03 running Android 15:

- Bidirectional short-text delivery and delivery acknowledgements
- Automatic discovery after launch
- Rediscovery after restarting one device
- Reconnection and message reception after screen-off or sleep

Radio discovery and connection generally completed within a few seconds, but the peer list may take longer to update. Vendor-specific battery management can change the behavior.

### Main improvements

- A single process-wide owner for the BLE engine
- GATT connections are published as READY only after CCCD descriptor setup succeeds
- Only currently READY BLE client connections are used as send routes
- Short discovery bursts after link loss with progressive backoff
- Delivery ACKs are queued for up to five minutes and retried after reconnection
- Existing native BLE peers are restored after WebView recreation
- TransportPolicy can restrict communication to BLE, Wi-Fi Aware, or Nostr
- GitHub Actions runs regression tests, the web build, and the Android Debug APK build

See [CHANGELOG.md](CHANGELOG.md) for detailed changes and [HANDOFF.md](HANDOFF.md) for engineering decisions and unresolved work.

### Installation and testing notes

- Update every participating device to the same app version.
- Use “BLE only” on both devices for the first nearby test.
- Grant the requested Nearby devices, Bluetooth, notification, and related permissions.
- Uninstalling may remove local accounts, conversations, settings, and logs.
- The APK produced by CI is a Debug APK, not a formally signed store release.
- When attaching an APK to a GitHub Release, use the artifact from the same CI run and record its SHA-256 in the release body.

### Known limitations

- Message delivery, storage, and reconnection are not guaranteed.
- Long messages and the BLE chunk path are not sufficiently verified.
- Images are carried as Base64-containing message content and expand significantly in size.
- File transfer, Wi-Fi Aware, and Nostr have received less physical-device testing than short BLE messages.
- Connection limits, congestion behavior, and battery use in dense crowds are unverified.
- Enabling BLE may reveal the presence of a nearby device.
- Nostr relays and network providers may observe metadata such as timing.
- The app has not received an independent third-party security audit.
- It is not a replacement for Tor, a VPN, or OnionShare.
- Do not use it for emergency, life-safety, disaster-response, or otherwise essential communication.

### Reporting a problem

Use the GitHub “不具合報告 / Bug report” form. Include the device model, Android version, app version, selected transport mode, approximate time with time zone, and reproduction steps.

Debug logs may contain public keys, transport identifiers, and device information. Review and redact them before attaching. Never submit a private key.
