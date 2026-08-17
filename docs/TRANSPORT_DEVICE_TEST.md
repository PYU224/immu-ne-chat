# Transport device test

対象は Pixel 6a と Xiaomi XIG03 の2台。1台のPCへ同時接続してよい。
この変更では古いNIP-17 inbox情報を持たない相手との互換性を確認するため、
両端末を同じAPKへ更新してから試験する。

## 準備

1. GitHub Actions の `immunechat-debug-apk` から `app-debug.apk` を取得する。
2. 2台を接続し、`adb devices -l` で各serialを確認する。
3. 各端末へ `adb -s <serial> install -r app-debug.apk` で導入する。
4. ログを消去する。

```text
adb -s <pixel-serial> logcat -c
adb -s <xiaomi-serial> logcat -c
```

別々のターミナルで次を開始する。

```text
adb -s <pixel-serial> logcat -v threadtime > pixel-transport.txt
adb -s <xiaomi-serial> logcat -v threadtime > xiaomi-transport.txt
```

## 順序

1. 両端末を起動し、Nostrログに `publishDmRelayList` と `subscribeDMs` が出ること。
2. 新規アカウント同士で接続申請・承認を行い、両側で同じ表示名になること。
3. 短文を各方向へ5件送信し、順序・重複・`送信中` の残留を確認する。
4. 一方を機内モードにして短文2件を送信後、復帰させる。各IDが一度だけ届くこと。
5. 54KB、89KB、500KB程度の画像を各方向へ1枚ずつ送る。
6. 画像送信直後に短文を送り、制御メッセージが画像の再送に塞がれないこと。
7. 受信側で相手をブロックし、再発見・接続応答・メッセージで連絡先が復活しないこと。
8. 両端末を再起動し、古い未送信項目が二重送信されないこと。

## 注目するログ

- Nostr: `publishDmRelayList`, `gift wrap受信`, `DM復号OK`, `relay ACK OK`
- Outbox: `retryAckWaiting`, `ACK received`, `markSendFailed`
- BLE: `writeEnqueued`, `writeAcked`, `writeNotAcked`, `chunk send failed`
- ブロック: `blocked peer discovery ignored`, `message from blocked peer discarded`

失敗時は、操作時刻、送信側、メッセージまたは画像名、画面表示と、両端末のログを
同じ組として保存する。
