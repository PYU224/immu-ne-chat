# Immu(ne)Chat

プライバシー重視・検閲耐性を持つ分散型チャットアプリ（Android）。

インターネット・BLEメッシュ・WiFi Aware の3つの経路を自動で使い分け、
どれか1つでも生きていればメッセージが届くことを目指しています。

## 機能

- **Nostr + geohash** による近隣ユーザー発見（インターネット経由）
- **NIP-17（gift wrap）DM** — メタデータ保護付きE2E暗号化（NIP-04から移行済み）
- **BLEメッシュ**（自作 `ble-mesh-plugin`、TTL3ホップ中継、〜100m）によるオフライン発見・通信
- **WiFi Aware (NAN)**（自作 `WifiAwarePlugin`）による高速オフライン通信
- **トランスポートE2EE** — BLE / WiFi Aware 上のメッセージ・配達確認(ACK)・端末間同期を
  NIP-44 v2 で暗号化（fail-closed: 暗号化できない場合は送信しない）
- **配達保証** — 保留キュー＋ACK待ち再送（ピア再発見時に自動再送）
- **Markdown** メッセージ（DOMPurifyでサニタイズ済み）
- 画像・ファイル添付（画像は自動圧縮）
- 会話のエクスポート（Markdown / HTML）
- フォロー / ブロック、マルチデバイス同期（秘密鍵 or QRコード）
- ダークモードデフォルト / 日本語・英語対応

## 技術スタック

- Vue 3 + Ionic Framework 8 + Capacitor 8（Android）
- TypeScript + Pinia
- nostr-tools（NIP-17 / NIP-44）
- 自作 `ble-mesh-plugin`（BLEメッシュ、GATT + アドバタイズ）
- 自作 `WifiAwarePlugin`（WiFi Aware NAN + TCPデータパス）
- libsodium-wrappers（secretbox: 大容量ハイブリッド暗号・ファイル暗号化）
- DOMPurify（受信Markdownのサニタイズ）
- marked / ngeohash

## セットアップ

```bash
npm install
npm run build
npx cap sync android
npx cap open android
```

実機要件: WiFi Aware は対応端末のみ（Pixel 6a / Redmi 12 5G で動作確認）。
非対応端末では BLE と Nostr のみで動作します。

## アーキテクチャ

```
インターネットあり → Nostr（geohashチャンネルで発見 + NIP-17 gift wrap DM）
インターネットなし → BLEで発見 → WiFi Aware（対応機）or BLEメッシュで通信
                     全トランスポートで NIP-44 E2EE + メッセージID横断の重複排除
```

送信は WiFi Aware → BLE → Nostr の順に試行し、失敗時は自動フォールバック。
未達メッセージは保留キューに入り、相手を再発見した時点で自動再送されます。

## セキュリティ

- トランスポート層（BLE / WiFi Aware）のメッセージは NIP-44 v2 で暗号化。
  65,535バイト超のペイロードは secretbox 本体暗号 + NIP-44 鍵ラップのハイブリッド方式
- 暗号化に失敗した場合は平文で送らず送信自体を中止（fail-closed）
- 受信Markdown・添付メタデータは DOMPurify + エスケープで描画（XSS対策）
- 受信メッセージ内URLのリンクプレビューはタップ時のみ取得（IPリーク対策）
- 既知の残課題は `HANDOFF.md` の「未対応事項」を参照

## 開発者向けドキュメント

- `HANDOFF.md` — 設計判断の背景と変更時の注意（**変更前に必読**）
- `CHANGES.md` — 直近の変更履歴

## ライセンス

MIT
