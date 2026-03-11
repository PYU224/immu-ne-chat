# immunechat-ble-mesh-plugin

ImmuneChat用 BLEメッシュネットワークプラグイン（Android専用）

## 概要

- **BLEアドバタイズ** によるピア存在通知
- **GATT Server/Client** によるデータ送受信
- **最大3ホップメッシュリレー**（TTL方式、ループ防止付き）
- **RSSI → 距離推定** で距離順ソート
- **Capacitor 7/8 対応**（`@capacitor/core >= 6.0.0`）

## 想定カバレッジ

| ホップ数 | 屋内推定到達距離 | 用途 |
|---|---|---|
| 1ホップ（直接） | 〜50m | 同じフロア・近隣エリア |
| 2ホップ | 〜100m | 展示ホール1棟 |
| 3ホップ | 〜150m | 東京ビッグサイト西展示棟全域 |

## メッセージプロトコル

```json
{
  "msgId": "uuid",       // 重複リレー防止（512件LRUキャッシュ）
  "ttl": 3,              // 残りホップ数（0でリレー停止）
  "type": "message",     // announce | message | wd_invite
  "srcPubkey": "hex",    // 送信元Nostr公開鍵
  "dstPubkey": "hex",    // 宛先（null=ブロードキャスト）
  "payload": "base64"    // エンコード済みペイロード
}
```

## セットアップ

このプラグインはプロジェクトローカルに置いて使います：

```
immu-ne-chat/
  ble-mesh-plugin/     ← このプラグイン
  src/
  android/
```

`android/app/build.gradle` に追加：

```groovy
dependencies {
    implementation project(':ble-mesh-plugin')
}
```

`android/settings.gradle` に追加：

```groovy
include ':ble-mesh-plugin'
project(':ble-mesh-plugin').projectDir = new File('../ble-mesh-plugin/android')
```

## 使い方

```typescript
import { bleService } from '@/services/bleService'

// 初期化（最大3ホップ）
await bleService.initialize(myPublicKey, myHandle, myDisplayName, 3)

// 開始
await bleService.start()

// 距離順ピア一覧
const peers = bleService.getPeersSortedByDistance()

// 特定ピアにメッセージ送信
await bleService.sendToAddress(deviceAddress, myPubkey, dstPubkey, encryptedPayload)

// WiFi Direct招待（1ホップのみ）
await bleService.sendWifiDirectInvite(deviceAddress, myPubkey, dstPubkey, wdOffer)
```

## 必要な権限

- Android 12以上: `BLUETOOTH_ADVERTISE`, `BLUETOOTH_CONNECT`, `BLUETOOTH_SCAN`
- Android 11以下: `BLUETOOTH`, `BLUETOOTH_ADMIN`, `ACCESS_FINE_LOCATION`
