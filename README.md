# Immu(ne)Chat

プライバシー重視・検閲耐性を持つ分散型チャットアプリ。

## 機能（v0.1 MVP）

- **Nostr + geohash** による近隣ユーザー発見（5〜40km）
- **BLE（capacitor-bitchat）** によるオフライン近隣発見（〜100m、距離順ソート）
- **WiFi Direct** によるオフライン通信（KoreMDプラグイン流用）
- **NIP-04 E2E暗号化DM**（NIP-17への移行予定）
- **Markdown** メッセージ（見出し・太字・斜体・コード・画像・動画プレビュー）
- **会話のエクスポート**（Markdown / HTML）
- **フォロー / ブロック** リスト
- **Torプロキシ対応**（SOCKS5 / Orbot）
- **マルチデバイス同期** - 秘密鍵 or QRコードでアカウント移行
- ダークモードデフォルト / 日本語・英語対応

## 技術スタック

- Vue 3 + Ionic Framework 8
- Capacitor 7（Android）
- TypeScript + Pinia
- nostr-tools（Nostrプロトコル）
- @capacitor-trancee/bitchat（BLEメッシュ）
- KoreMD wifi-direct-plugin（WiFi Direct）
- libsodium-wrappers（暗号化）
- marked（Markdownレンダリング）
- ngeohash（geohash計算）

## セットアップ

```bash
npm install

# WiFi Directプラグインをkoremdからコピー
cp -r ../koremd/wifi-direct-plugin ./

npm run build
npx cap sync android
npx cap open android
```

## アーキテクチャ

```
インターネットあり  → Nostr（位置チャンネルで相手発見 + NIP-04 DM）
インターネットなし  → BLEで相手発見 → WiFi Directで接続・通信
```

## ライセンス

MIT
