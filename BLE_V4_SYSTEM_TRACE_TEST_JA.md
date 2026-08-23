# BLE discovery protocol v4 実機試験

## 重要事項

- v4 は旧版と通信互換性がありません。Pixel と Xiaomi の両方へ同じ APK を入れてください。
- APK 更新後は両端末でアプリを強制終了し、Bluetooth を一度オフ・オンしてから開始します。
- 通信方式は両端末とも「BLEのみ」にします。
- アプリ内デバッグログは通信方式を切り替えても過去セッションを保持します。

## 端末単体でSystem Traceを記録する

1. `設定 > システム > 開発者向けオプション > システム トレース`を開きます。
2. 「クイック設定タイルを表示」を有効にします。
3. 可能なら「長時間トレース」を有効にし、最大時間を15分以上にします。
4. アプリを強制終了した状態でクイック設定の「トレースを記録」を押します。
5. 60秒待ってからImmuneChatを起動します。
6. BLEのみで2分間何も操作せず待機します。
7. PixelからXiaomiへ短文を3件送り、続けて逆方向へ3件送ります。
8. 画像または509バイトを超える長文を1件送ります。
9. 画面を消して1分待ち、再度開いて短文を1件ずつ送ります。
10. トレースを停止し、保存通知からファイルを共有します。
11. 両端末のアプリ内デバッグログJSONも同じ試験直後に書き出します。

## Perfettoで確認する項目

アプリプロセス内で`IC_BLE_`を検索します。

- `IC_BLE_CLIENT_CONNECTED`: 送信用GATT接続数
- `IC_BLE_CLIENT_READY`: announce取得まで完了した送信可能接続数
- `IC_BLE_CLIENT_CONNECTING`: セットアップ中の接続数（常に0または1が正常）
- `IC_BLE_CONNECT_QUEUE`: 接続待ち台数
- `IC_BLE_SERVER_CONNECTED`: 相手から接続されたGATTサーバー側の数
- `IC_BLE_PHYSICAL_DEVICES`: 安定deviceIdで識別した物理端末数
- `IC_BLE_PENDING_WRITES`: ACK待ちGATT write数
- `IC_BLE_START_SCAN`: スキャン開始処理
- `IC_BLE_CONNECT_GATT`: `connectGatt()`呼び出し
- `IC_BLE_GATT_WRITE`: 送信開始からGATT ACKまで
- `IC_BLE_GATT_RECEIVE`: 受信処理

2台だけの試験では、各端末の`CLIENT_READY`は通常1です。同じ相手に対して2以上へ増え続ける場合は異常です。

## アプリ内ログで確認する項目

- `chain:identityBound`: `deviceId`と現在アドレスの対応が確定
- `chain:addressRotated`: 同じ物理端末のアドレス変化を検出
- `chain:addressRetired`: 旧アドレス/GATTを破棄
- `chain:duplicateGattClosed`: 同一アドレスの重複GATTを破棄
- `chain:staleGattCallbackIgnored`: 古いGATTの遅延callbackを無視
- `chain:metrics`: 接続数スナップショット
- `chain:protocolRejected`: 片側が旧APK

期待する`chain:metrics`の例:

```text
clientConnected=1 clientReady=1 connecting=0 queued=0 serverConnected=1 physicalDevices=1 pendingWrites=0
```

端末やタイミングによって`serverConnected`は一時的に変動しますが、`clientReady`が同じ相手について増殖しないことが重要です。

