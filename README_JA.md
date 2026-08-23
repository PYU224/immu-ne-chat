# ImmuneChat BLE v4 修正

対象ベースブランチ: `review-chatgpt`

GitHub PR: https://github.com/PYU224/immu-ne-chat/pull/5

## 適用方法

PR #5をマージする方法を推奨します。手元へパッチだけ適用する場合は、リポジトリ直下で次を実行します。

```bash
git apply immunechat-ble-v4.patch
```

## 重要

BLE discovery protocol v4は旧APKと互換性がありません。実機試験では両端末へ同じAPKをインストールしてください。

## 変更内容

- 安定したインストール端末IDによるBLEアドレス/GATTの一意管理
- `connectGatt()`セットアップの単一キュー化
- connected / ready / connecting状態の分離
- 古いGATT callbackとRSSI pollingの無害化
- Perfetto `IC_BLE_*` section/counter
- アプリ内`chain:metrics`ログ
- BLEチャンク受信のGATT応答欠落修正
- Android manifestの`profileable`設定

実機試験手順は`docs/BLE_V4_SYSTEM_TRACE_TEST_JA.md`を参照してください。
