# スワイプ終了・画面消灯時の受信診断

BLEで受け取った暗号化ペイロードは、WebViewが停止していてもネイティブ受信箱へ
最大128件・24時間保存する。アプリ復帰後にJSへ再配送し、会話DBの保存が完了してから
配達ACKを要求し、最後にネイティブ受信箱から削除する。復号・保存が失敗した行は
次回起動へ残す。強制停止後の無線受信や、OSがプロセスを完全終了した後のBLEエンジン
再構築を保証するものではない。

## 実機テスト

1. Pixel / Redmiの両方をこのPRのAPKに更新する。通信モードと時刻を記録する。
2. まず両方を開いたまま短文を1通送り、正常時の比較ログを取る。
3. 受信端末を最近使ったアプリからスワイプし、電源ボタンで画面を消す。
   設定の「強制停止」は別条件なので使わない。
4. 送信端末から識別しやすい短文を1通送る。送信時刻、通知の有無・時刻を記録する。
5. 1〜2分後に受信端末を開き、開いた時刻とメッセージ表示時刻を記録する。
6. 両端末のデバッグ画面からJSONを共有する。送受信を逆にして同様に試す。
7. 必要ならBLEのみ／ローカルのみで同じ試験を行い、経路を切り分ける。

ログ消去は試験前だけに行う。共有とクリップボードコピーの両方に
Android側の履歴を含める。共有直前の権限状態だけで試験中の状態を断定しない。

## 読み方

`_diagnostics.nativeBackground.events` はWebViewを経由せずSQLiteへ記録した
直近1000件。プロセス再作成後も残る。古い記録は件数上限で削除され、
デバッグ画面の消去でこちらも削除される。メッセージ本文・暗号文・鍵は記録しない。
イベントごとに `ts`、`elapsedRealtimeMs`、`processSession`、`pid`、`sequence` を持つ。
PIDは再利用され得るためプロセス識別には `processSession` も使う。
`elapsedRealtimeMs` は同一端末・同一起動内の比較用で、端末をまたいで引き算しない。

| 記録 | 意味 |
| --- | --- |
| `task_removed` | Androidがサービスへタスク除去を通知した |
| `foreground_started` | 常駐通知を開始した。BLEエンジン生存とは別で `bleEngineActive` を確認する |
| `ble_start_requested` / `ble_stop` | BLEエンジンの開始要求／停止理由 |
| `wake_scan_registration` / `wake_receiver` | 保険スキャンの登録結果／受信。近傍検知であり本文受信ではない |
| `native_receive` | BLEパケット／AwareチャンクがAndroidの処理入口へ来た |
| `bridge_emit` | 画面側へのイベント通知を呼ぶ直前。`listener=true` でもJS実行完了を保証しない |
| `bridge_received` | JSリスナーまで到達した |
| `ble_payload_parsed` | BLEの外側 `wireId` とアプリの `messageId` を対応付ける。まだ認証成功とは限らない |
| `aware_reassembly` | Awareチャンクの再構成結果。partialには重複も含む |
| `message_decrypted` | 復号処理が成功した |
| `pending_inbox_enqueued` | BLE暗号化ペイロードをネイティブ受信箱へ保存した |
| `pending_inbox_replay_listed/completed` | 起動時に再配送対象を列挙／JS側で処理完了した |
| `pending_inbox_acknowledged` / `pending_inbox_js_ack` | JS処理完了後にネイティブ行を削除した |
| `pending_inbox_enqueue_failed/replay_failed/ack_failed` | 受信箱の保存・読出し・削除に失敗した。本文の到達保証なし |
| `delivery_ack_requested_after_save` | 会話DB保存または既存行確認後に配達ACKを要求した |
| `message_save_started/completed/failed` | 会話ストアの保存処理開始／完了／例外。completedは保存APIの成功であり画面描画完了ではない |
| `message_duplicate_in_memory` | メモリ上の重複判定。永続化済みの証明ではない |
| `ack_retry_selected` | ACK待ちから再送対象になったアプリのメッセージID |
| `notification_attempt/submitted/failed` | 通知APIの呼び出し。submittedでもユーザーに表示された証明にはならない |

BLEのnative側 `messageId` は外側の `wireId`。JSの `ble_payload_parsed` で
アプリ側のIDへつなぐ。native_receiveのdetailにも外装から読んだ
`applicationMessageId` を記録するため、JSへ届かない場合も照合できる。
これは未認証の申告値であり、復号成功とは区別する。
Awareのnative側IDはチャンクID。TCPへ回ったテキストは
`native_tcp_body_received` → `bridge_emit_tcp` と既存の受信ログを確認する。

権限、通知全体とチャンネルの有効状態、画面点灯、Doze、省電力、
バッテリー最適化除外、バックグラウンド制限をスナップショットで確認する。
チャンネル重要度のnullは未作成であり、拒否と同義ではない。

記録がない場合、未受信のほか、履歴上限・書き込み失敗・プロセス停止も候補になる。
`writeFailuresThisProcess` と `readErrorType` を確認する。突然のプロセス終了には
`onDestroy` が呼ばれる保証がないため、終了イベントがないことも生存の証拠にならない。
現行wake処理は通知と常駐サービスの開始であり、BLE受信エンジンの再構築を保証しない。

`_diagnostics.nativeBackground.pendingBleInbox` は共有時点の未処理件数。正常に復帰・保存
できた後は0になる。送信側が「受信済み」になる前に、受信側で
`message_save_completed` → `delivery_ack_requested_after_save` の順になっていることを確認する。

診断と受信箱のSQLite書き込みは件数制限付き・同期実行であり、測定自体のI/O負荷はある。
通知送信、TransportPolicy、暗号方式、権限要求は変更しない。
