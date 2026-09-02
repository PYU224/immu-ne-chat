# Support Policy / サポート方針

最終更新: 2026-09-02

## 対応範囲

- **OS:** Android 8.0（API 26）以上
- **現行版:** 0.1.0-alpha.1（versionCode 2）
- **実機確認済み:** Google Pixel 6a（Android 17）、Xiaomi XIG03（Android 15）
- **通信:** BLE、Wi-Fi Aware、Nostr

Wi-Fi AwareはAndroid 8.0以上でも端末のハードウェア・ファームウェアが対応していなければ使用できません。メーカー独自の省電力制御により、バックグラウンド動作や再発見が制限される場合があります。

古い版とのプロトコル互換性は原則として維持していません。通信する全端末を同じアプリ版へ更新してください。

## 現在サポートする使い方

- 近距離での実験的な短文交換
- 通信経路を固定したBLE／Aware／Nostrの検証
- 問題発生時にログを取得できる利用者による試験

次は保証対象外です。

- 緊急通報、救命、防災、業務上必須の通信
- 到達・保存・再接続が必須の用途
- BLEだけを使った長文・大容量ファイル
- 多人数密集環境での性能保証
- 改造端末、非標準Android、サポート終了OS

## 不具合報告

[Bug reportフォーム](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)を使用し、可能な範囲で次を記載してください。

- アプリ版とversionCode
- Build identityまたはcommit SHA
- 端末名とAndroid版
- 相手側端末の情報
- BLE／Aware／Nostr／自動のどのモードか
- 発生時刻とタイムゾーン
- アプリが前面、バックグラウンド、画面消灯のどれだったか
- 再現手順、期待した結果、実際の結果
- Bluetooth、付近のデバイス、位置情報、省電力設定
- 編集・確認済みのログ

秘密鍵、復旧情報、個人メッセージ、不要な識別子は提出しないでください。セキュリティ問題は[SECURITY.md](SECURITY.md)に従って非公開で報告してください。

## リリースとAPK

利用者向けAPKは[GitHub Releases](https://github.com/PYU224/immu-ne-chat/releases)へ添付された署名済みRelease APKとSHA-256です。Actionsの一時artifactはビルド確認用で、通常の配布物ではありません。

ストア配布はまだ開始していません。公開範囲、ライセンス、ストア方針は[Issue #26](https://github.com/PYU224/immu-ne-chat/issues/26)で決定します。

---

## English summary

ImmuneChat currently targets Android 8.0/API 26 and later. Wi-Fi Aware additionally requires compatible hardware and firmware. Physical-device testing currently centers on a Pixel 6a and Xiaomi XIG03.

All participating devices should use the same app version. The app is supported only for experimental testing, not emergency, life-safety, disaster-response, or guaranteed-delivery use.

Use the bug report form with app/build identity, device and Android versions, transport mode, time zone, reproduction steps, permission and battery settings, and redacted logs. Report security issues privately according to SECURITY.md.
