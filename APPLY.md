# パッチ適用手順 (2026-08-17 第2版)

対象: `immunechat-2026-08-17b-aware-fix.patch`

## ⚠️ 第1版は適用しないでください

朝にお渡しした `immunechat-2026-08-17-aware-block.patch` には
**受信を壊すバグが含まれていました**（`unresolved peerId — dropping message`）。
このパッチはその修正を含んだ差し替え版です。**第1版の代わりに**これを当ててください。

第1版を既に当てている場合は、先に戻してから当ててください。

```powershell
git apply -R .\immunechat-2026-08-17-aware-block.patch
```

## 前提

昨晩マージした状態（PR #1 統合済み）が前提です。
いただいた `src.zip` がその状態であることを確認済みです。

## 含まれるもの

| ファイル | 内容 |
|---|---|
| `src/composables/useWifiAware.ts` | チャンク数の削減（`s` は常に載せる／単一チャンクで `i`/`t` を省略／予算248B／キャッシュ180秒） |
| `src/App.vue` | 接続リクエストの重複排除・自動再承認／ブロック中もACK／ACK重複抑止／送信者ヒントの前方一致解決 |
| `src/services/bleMessaging.ts` | `wire=NNNB` ログの復活 |
| `src/pages/settings/SettingsPage.vue` | 「開発者」「ライセンス」の値を読みやすく |
| `tests/aware/` | **新規** チャンク数の回帰テスト（18件） |
| `HANDOFF.md` | 不変条件 I-4、§5.9〜5.13、§6.2 の確認項目 |

## 1. 適用

```powershell
git apply --check --verbose .\immunechat-2026-08-17b-aware-fix.patch
git apply .\immunechat-2026-08-17b-aware-fix.patch
```

`HANDOFF.md` だけエラーが出たら、それを除いて適用し、同梱のフルファイルで上書きしてください。

```powershell
git apply --exclude=HANDOFF.md .\immunechat-2026-08-17b-aware-fix.patch
```

## 2. テスト

```powershell
node tests/aware/chunks.test.mjs     # → PASS 18 / FAIL 0
node tests/ble/wire.test.mjs         # → PASS 15
node tests/social/build.mjs; node tests/social/social.test.mjs   # → PASS 29
powershell -ExecutionPolicy Bypass -File tests\kotlin\run.ps1    # → PASS 22
npm run build
```

---

## 実機で確認してほしいこと

### 受信の取りこぼし（最優先）

1. デバッグログに **`unresolved peerId: peer_... — dropping message` が出ないこと**。
   出ていたら、まだ受信が壊れています。

### 起動直後

2. アプリを再起動して、**接続リクエストのダイアログが連続で開かないこと**。
   同じ相手からは10分に1回までになります。
   既にフォロー済みの相手なら、ダイアログを出さず自動で承認を返し直します。

### WiFi Aware の速度

3. `sendChunked → ... chunks=1` であること（`chunks=2` なら15秒近くかかります）。
4. `awareQueue sent ... callback=NNNms` が6秒以内であること。
5. `ack sent (aware)` が同じmidに1本だけであること。

### ブロック

6. Aをブロック → Aがメッセージを送る → 届かない
7. ブロックを解除 → **さっきのメッセージが流れ込んでこないこと**
8. ブロック解除後に**新しいメッセージが普通に届くこと**
