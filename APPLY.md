# パッチ適用手順 (2026-08-15)

対象: `immunechat-2026-08-15-ble-handoff.patch`

## 前提

このパッチは、**前回のTS修正を適用済みの状態**を前提にしています。
つまり以下が既に済んでいること:

- `src/stores/conversations.ts` を差し替え済み
- `src/services/storage.ts` を差し替え済み
- `src/stores/contacts.ts` を削除済み
- `tests/social/` を配置済み

前回配布した全部入りパッチが当たらなかったのは、これらが既に適用済みで
二重に当てようとしたためです。今回は**新規分だけ**にしてあります。

## 含まれるもの

| ファイル | 種別 |
|---|---|
| `HANDOFF.md` | **全面書き直し** |
| `src/services/bleMessaging.ts` | 変更 |
| `src/services/bleService.ts` | 変更 |
| `tests/ble/wire.test.mjs` | 新規 |
| `tests/ble/README.md` | 新規 |

## 1. 適用できるか確認

```powershell
git apply --check --verbose .\immunechat-2026-08-15-ble-handoff.patch
```

5ファイル分の `Checking patch ...` が並び、エラーが出なければOKです。

## 2. 適用

```powershell
git apply .\immunechat-2026-08-15-ble-handoff.patch
```

コミットまで一度に:

```powershell
git apply --index .\immunechat-2026-08-15-ble-handoff.patch
git commit -m "BLE 1パケット予算の是正 + HANDOFF全面改訂"
```

## 3. 確認

```powershell
git --no-pager diff --stat HEAD
```

```
 HANDOFF.md                   | 800 ++++++++++++++++++++-------------
 src/services/bleMessaging.ts |  87 ++++-
 src/services/bleService.ts   |  46 ++-
 tests/ble/README.md          |  31 ++
 tests/ble/wire.test.mjs      |  84 +++++
 5 files changed, 753 insertions(+), 295 deletions(-)
```

## 4. テスト

```powershell
node tests/social/social.test.mjs   # → PASS 23 / FAIL 0
node tests/ble/wire.test.mjs        # → PASS 15 / FAIL 0
npm run build
```

`tests/ble/wire.test.mjs` はビルド不要です（`nostr-tools` を直接使います）。

## 取り消し

```powershell
git apply -R .\immunechat-2026-08-15-ble-handoff.patch
```

## 5. Kotlin（パッチには含まれません）

`KOTLIN_PATCH.md` の **P-1 は必須**です。
このパッチで `MeshMessage.payload` の二重base64をやめたため、
`isChatMessagePayload()` を直さないと **BLE受信のネイティブ通知が出なくなります**。

Kotlin はコンパイル検証ができていないので、貼り付けてビルドが通ることを
必ず確認してください。P-2（計装）は任意ですが、
BLEチャンク経路がなぜ死んでいるのかを次のログで確定させるために強く推奨します。

---

## 適用後、実機で見ること

HANDOFF.md §6.2 に全項目があります。今回の変更を直接確認できるのは:

1. 日本語20文字を送る → `BleMessaging: sent t=msg ... wire=NNNB` が **509B以下**
2. `sendToAddress →` から結果まで **20ms以内**（900msならチャンク経路＝届かない）
3. 双方向に接続リクエスト → どちらでも `Incoming connect request` が出る
