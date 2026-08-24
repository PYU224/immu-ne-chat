# BLE適応スキャン 初回実機テスト

対象: `agent/ble-adaptive-scan-v1`

## 変更の狙い

- 起動直後10秒だけ `LOW_LATENCY` で発見性を確保する。
- その後はUUIDフィルタ付き `LOW_POWER` に移行する。
- 対応端末では結果を5秒単位でバッチ化し、CPU起床回数を減らす。
- 3分ごとの無条件scan再登録を廃止し、失敗時だけ復旧する。
- announceを取得できない端末へのGATT再試行を抑制する。

## テスト手順

1. 両端末でアプリを強制終了し、Bluetoothを一度オフ・オンする。
2. 両端末を「BLEのみ」にする。
3. 片方を先に起動し、10秒以上待ってからもう片方を起動する。
4. 双方向に短文を3回ずつ送る。
5. 画面を消して2分待ち、再度双方向に送る。
6. 片方を強制終了して1分後に再起動し、再発見と送受信を確認する。
7. デバッグログと可能ならSystem Traceを保存する。

## 正常時に確認するログ

- `chain:scanWindowStart ... phase=DISCOVERY_BURST`
- 約10秒後に `chain:scanWindowStop ... reason=mode_transition`
- 続いて `chain:scanWindowStart ... phase=LOW_POWER`
- 30秒ごとの `chain:connectionState` に `scanActive=true phase=LOW_POWER`
- 相手の認証後に `chain:identityBound` と `peerFound`
- 送信時に `writeEnqueued`、`writeAcked`

失敗端末が周囲にある場合は、次のログも正常な抑制動作である。

- `chain:connectCooldownStarted ... cooldown=120000ms`（以降は最大15分）
- `chain:connectSuppressed ... reason=global_failure_budget`

## 比較したい数値

- 3分間の `totalResultsSeen`
- `connectGatt` 相当の `chain:connecting` 件数
- `connectGiveUp` 件数
- `connectSuppressed` の最終total
- System Traceの `IC_BLE_SCAN_ACTIVE` / `IC_BLE_SCAN_PHASE`
- 同じ試験時間における端末のバッテリー減少率

## 注意

`totalResultsSeen` は `startScan()` の実行回数ではなく、受信した広告結果の件数である。
LOW_POWER化後も広告結果は届くため、件数がゼロにならなくても異常ではない。
