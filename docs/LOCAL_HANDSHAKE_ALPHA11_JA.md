# alpha.11：消灯直後のNAN受信承諾

両端末を 0.1.0-alpha.11 / versionCode 12 に更新。Nostrをオフにし、BLEとWi-Fi Awareを有効にする。端末の電池設定は前回から変えない。

## 変更

NANのfile_accept/file_readyを残し、同じ承諾・Responder準備完了を既存の相手別暗号化BLEチャネルでも送る。画像本体をBLEで送る変更ではない。補助送信は3秒間隔・最大45秒。受信許可・メタデータ照合・相手/転送IDの一致が必要。NANのpublish/subscribe役割に合うPeerHandleがない場合は補助応答だけで進めず、従来のNAN応答を待つ。

消灯中のNANがOS/ドライバ側で停止する場合まで保証する変更ではない。追加ログで残る停止箇所を判定する。

## 実機試験

1. PixelからXiaomiへ2〜4MBの画像を送る。Xiaomiで「受信」を押した直後に電源ボタンで消灯する。
2. Xiaomiを再点灯せず、Pixelの「承認待ち」→「接続中」→完了を確認する。最大90秒程度待ち、進まない場合も再送せず記録を取る。
3. その後Xiaomiを開いて画像と検証済みを確認。両端末のデバッグJSONとバグレポートを取得する。操作時刻の手書きは不要。方向・再点灯が必要だったか・中断したかを添える。
4. Xiaomi→Pixelでも同じ試験を1回行う。
5. 別の画像で拒否、別の転送で中断を確認。拒否/中断した画像が補助再試行により転送開始・再開しないことを確認する。

## ログ

- `file_accept_committed`：受信側の承認確定。
- `file_recipient_ready`：送信側が承諾とNAN発見準備を確認。
- `nan_control_attempt/success/failure/throw`：NAN制御の試行番号、所要時間、セッション種別/識別子、相手ハンドル識別子、電源状態。callback_failedの場合、Android APIが具体的な失敗理由を提供しないことを明記。
- `handshake_ble_attempt`：暗号化BLE補助のキュー投入結果。queued=trueだけでは相手への到達とはしない。
- `handshake_ble_received`：相手認証後に実行中の対象転送と一致した補助応答。
- `handshake_waiting_role`：NANの役割に合う相手情報が不足。これが続く場合は次の調査対象。
- `handshake_responder_requested` → `handshake_datapath_start`：Responder先行でNAN接続を要求。
- `receive_verified_saved_native` → `receipt_confirmation_native` / `receipt_close_native`：最終保存と双方の終了確認。

BLE補助とNAN応答は順序が前後し得る。重複してもNAN接続・TCP送信は二重に開始しない。遅いNAN callbackでobsolete=trueなら診断のみで、進行済み・終了済み転送を失敗へ戻さない。診断はネイティブ側にも保存し、WebView停止中の観測を残す。
