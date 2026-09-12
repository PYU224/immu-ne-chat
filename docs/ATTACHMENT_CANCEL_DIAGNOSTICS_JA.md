# 添付中断の診断（Issue #30）

2026-09-12。PR #29のバイナリ添付実装を対象とする計測追加。
元の試験では約4MBのTCP書き込みが約1.27秒で終わっており、
中断操作が完了に間に合わなかった可能性がある。中断操作の時刻がないため、
当該試験だけでは転送中断の失敗を確定できない。

## 記録の読み方

すべての転送イベントで省略しないgidを使う。JSログのts / monoMs / sessionIdに加え、
ネイティブ診断にはnativeTs（Unixミリ秒）とnativeElapsedMs（Android起動からの単調時刻）を残す。
JSのmonoMsとnativeElapsedMsは原点が違うため、直接減算しない。
端末間の時計も一致するとは限らない。同一端末・同一時計の順序とgidを照合する。
fileProgressのtsはJS到着時刻。発生時刻が必要な終端イベントはfileDiagnosticを使う。

| イベント | 意味 |
| --- | --- |
| cancel_button_pressed | 中断ハンドラ開始。表示状態、方向、進捗%、サイズ |
| cancel_requested_native | ネイティブが中断要求を受領。各転送レジストリに対象があるか |
| cancel_target_native | 対象の方向・レジストリ・サイズ・v2平文処理量・ソケットの有無 |
| cancel_result_native | 既存APIが返すcancelled / not_found。現在の実装は相手への取消通知を試みない |
| cancel_call_resolved / cancel_call_rejected | JSが受け取った中断APIの結果 |
| cancel_ui_update_completed | JSがcancelledへの更新処理を終えた。転送停止の証明ではない |
| tcp_write_flushed_native | 送信側の書き込み・flush終了。受信側の検証成功の証明ではない |
| send_completed_native | 既存送信経路が成功処理へ進み、レジストリから外した時点 |
| receive_verified_saved_native | 受信側で認証・サイズ・ハッシュ検証と一時ファイルの確定が終了 |
| file_sent_event_received / attachment_send_resolved | JSが送信完了イベント／Promiseの成功を受領 |
| attachment_send_rejected / file_error_event_received | JSが送信Promise拒否／転送エラーイベントを受領 |
| offer_dialog_present_requested / offer_dialog_presented | 受信確認画面の表示要求／表示完了 |
| offer_dialog_dismissed | 確認画面の閉鎖とconfirm / cancel等のrole |
| abort_send_succeeded / abort_received_native | 既存file_abort制御の送達成功／受信。UI中断専用ではない |

plainBytesProcessedは暗号処理を通った平文量であり、ソケット上の暗号文バイト数ではない。
受信側のGCM実装によっては検証直前まで0のままになり得る。v1経路ではこの診断カウンターを使わない。
進捗値や100%だけで完了を判定しない。

not_foundは「対象が現在レジストリにない」という意味だけで、完了済みと断定しない。
同じgidのsend_completed_native等と照合する。cancelledも既存APIの返答であり、
競合する完了処理を排除できたことや相手への通知成功を保証しない。

## このPRの範囲

ログと診断用カウンターを追加する。中断・再送・暗号・UI状態更新の既存動作は維持する。
fileDiagnosticはfileProgressと独立し、受信しても転送状態を変更しない。
新しい診断には鍵、URI、ファイル名、本文を含めず、peerはJSログで先頭16文字とする。

実装調査で、cancelFileはローカルの資源を解放するが相手へ取消通知を送らず、
JSはcancelFileのnot_foundや拒否後にもcancelledへ更新することが分かった。
これは観察された試行の原因確定とは別のコード上の所見。Issue #30で追跡し、
本PRでは挙動の修正や転送速度制限を追加しない。

## 実機確認

両端末を本PRの同じAPKに揃え、Wi-Fi Awareのみで、一度に1ファイルを扱う。
各試験直後に両端末のログをアプリから書き出す。

1. 通常送信を1回行い、受信側のreceive_verified_saved_nativeと保存・プレビューを確認する。
2. 受信確認画面で承認せず、送信側の中断を押す。画面が残る／閉じるか記録する。
   残った場合、続けて受信を押した結果も記録する。
3. 次は受信を承認し、送信側の転送中表示で中断を試す。
   間に合ったかは画面の印象で判断せず、同じgidのnative時刻とAPI結果で判定する。
4. 中断後、新しいファイルを送って通常転送ができるか確認する。
5. Pixel→XiaomiとXiaomi→Pixelで繰り返す。

各試験には方向、ファイルサイズ、承認前／承認後、見えた画面の結果を添える。
可能なら画面録画も使う。短時間で終わる転送を何度も手動で狙う必要はない。
途中中断を確実に再現する速度制限・停止フックは、別変更で検討する。
