# Privacy Notice / プライバシーについて

最終更新: 2026-09-02

ImmuneChatは開発中の実験的アプリです。この文書は現行版 `0.1.0-alpha.1` の設計を説明するもので、独立した監査結果や法的助言ではありません。

## 端末内に保存する情報

ImmuneChatは、機能を提供するために次の情報を端末内へ保存します。

- アカウント名、公開鍵、秘密鍵または秘密鍵を保護する情報
- フォロー、ブロック、接続申請の状態
- 会話、メッセージ、配送状態、Outbox
- 通信モード、Nostrリレー、権限・表示設定
- 診断ログ、端末・OS・Build identity、通信セッション情報

会話とメッセージは主にSQLiteへ保存し、設定やフォールバックデータにはAndroid Preferencesを使用する場合があります。秘密鍵はAndroid Keystoreを利用して保護する設計ですが、端末改変、OSの欠陥、バックアップ設定、画面やログの共有など、すべての漏えい経路を防げるとは保証しません。

## 他の端末・サービスへ送る情報

### BLE / Wi-Fi Aware

近隣端末の発見、接続、暗号化メッセージの配送に必要な公開識別子、セッション情報、通信タイミングが周囲の対応端末から観測される可能性があります。BLE MACアドレスなどはAndroidにより変化する場合があります。

### Nostr

Nostrモードでは設定された外部リレーへ接続します。リレー運営者やネットワーク提供者は、接続元IPアドレス、時刻、転送量、公開イベント情報などのメタデータを観測できる可能性があります。本文の暗号化は、こうした通信メタデータまで隠すものではありません。

### リンクプレビュー

自分が送るメッセージのURLではプレビュー情報を取得する場合があります。受信メッセージのリンクプレビューは、利用者が表示操作をした場合に取得します。アクセス先には端末のネットワーク情報が伝わる可能性があります。

## 解析・広告・クラッシュ報告

2026年9月2日時点の現行版には、広告SDK、行動解析SDK、常時自動送信する外部クラッシュ報告SDKを意図的に組み込んでいません。Nostrなど、利用者が有効にした通信機能による外部接続は行われます。

## デバッグログ

ログには次の情報が含まれる場合があります。

- 端末機種、Android版、権限状態
- アプリ版、Build identity
- アカウント名、公開鍵
- peer ID、BLEアドレス、session ID、message ID
- 発生時刻、通信経路、成功・失敗理由

ログは利用者が明示的にエクスポート・共有しない限り、自動的に開発者へ提出されるものではありません。共有前に不要な個人情報を削除してください。秘密鍵と復旧情報は絶対に提出しないでください。

## 削除

アプリ内の削除機能、Androidの「ストレージを消去」、またはアンインストールによりローカルデータを削除できます。ただし、Nostrリレーや相手端末へすでに送られた情報は、端末側の削除だけでは回収できません。

アプリデータ消去やアンインストールの前に必要な秘密鍵・復旧情報を安全な場所へ保管してください。

## 匿名性と安全性

ImmuneChatはTor、VPN、OnionShareの代わりではなく、匿名性、到達、削除、再接続を保証しません。緊急通報、救命、防災、その他失敗が重大な影響を与える用途には使用しないでください。

---

## English summary

ImmuneChat stores identities, contact state, conversations, delivery state, settings, and diagnostic logs locally. Nearby transports may expose device presence and timing. Nostr relays and network providers may observe IP addresses and other metadata even when message content is encrypted.

The current build intentionally includes no advertising, behavioral analytics, or always-on remote crash-reporting SDK. Debug logs are shared only when the user exports them, but may contain public keys, device details, transport identifiers, and timing. Never share a private key.

Clearing app data or uninstalling removes local data, but cannot recall information already sent to another device or relay. ImmuneChat does not provide guaranteed anonymity or delivery.
