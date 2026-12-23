## 0.2.0-beta.6 (2026-12-23)

- Return delivery receipts over a route that confirms them. Messages sent over BLE could arrive but stay unconfirmed and turn into "failed". The receipt went back as a Bluetooth notification, which counts as sent even when the other app never receives it. Receipts now go first as a Bluetooth write, which the other app answers, and use the notification only without such a connection. If the same message arrives again, the app keeps trying until a receipt is confirmed or handed to Wi-Fi Aware.
- Register for Bluetooth notifications again when a connected device has been silent for 75 seconds, when its services change, and when the app opens. In device logs, notifications on one connection had stopped while messages still went out on it.

## 0.2.0-beta.5 (2026-12-22)

- Open quickly after hours in the background. BLE keeps running while the screen side of the app is frozen, and its signal-strength, diagnostic and peer events piled up. All of them were handled before the screen responded: up to 11.7 seconds in device logs. These events are no longer sent while the app is suspended; on return the app reads the current peers once. Messages are stored separately and are not affected. BLE diagnostics from the background no longer appear in the debug log.
- Never delete conversations because they could not be read. If reading the conversation list failed at startup, the app treated it as empty, saved that, and deleted every conversation and message. Rows that cannot be read now stay on disk, and a row too large for one read is read in parts.
- Do not load remote images by themselves. An image URL in a received message, or the avatar of a connection request, told the sender's server this device's IP address. Remote images in messages are now links that open when tapped. In connection requests, the conversation list and chats, a remote avatar is shown only for people you follow.
- Do not rewrite all contacts when a nearby contact is found again with an unchanged profile.

## 0.2.0-beta.4 (2026-12-20)

- Save only the messages that changed. Every new message, delivery receipt and read mark rewrote the whole conversation to the database. In long conversations each save took 0.2 to 0.8 seconds on devices, and saves got slower as the conversation grew. The app now writes only the rows that changed or were removed.
- Open long conversations faster. The chat screen showed every message at once. It now shows the latest 50; scrolling to the top, or tapping "Show earlier messages", adds 50 more without moving the message being read.
- Make the debug log screen lighter. It drew up to 10,000 lines and redrew all of them for every new log line, several times a second while connected. It now draws the latest 300 lines, adds more on request, and updates at most twice a second. The log file and the JSON export are unchanged.

## 0.2.0-beta.3 (2026-12-13)

- Send the bio to nearby contacts too. The bio was only in the Nostr profile, so a contact never saw it while either side was in local-only mode. The signed local profile now carries a fingerprint of the bio. The receiver asks for the text over Wi-Fi Aware or BLE, and falls back to Nostr. It accepts the text only if it matches the signed fingerprint, even from an older Nostr profile. Without a bio, the signed profile keeps its old format, so older versions still accept it.
- Count a bio-only edit as a profile change. Before, only name, handle and avatar edits moved the profile's update time forward, so a new bio never looked newer to contacts.
- Show the matched contact's key pattern and fingerprint in the look-alike warning. It showed only that contact's name, so a warning caused by an old contact with the same name looked like it was about the profile itself.

## 0.2.0-beta.2 (2026-12-13)

- Fetch a contact's new avatar over Wi-Fi Aware first, then Nostr. When a nearby contact's signed profile shows a different avatar, the app asks that contact for it over Wi-Fi Aware and accepts it only if it matches the signed fingerprint; relays then never learn whose profile was fetched. Without Wi-Fi Aware, or if no reply comes within 20 seconds, it falls back to Nostr.
- Retry the avatar from Nostr after 15 s, 45 s and 2 min instead of once. Right after a change, relays can still return the previous profile, so a second avatar change could stay stale until the 15-minute refresh. A device also re-asks a contact for a missing avatar each time it finds that contact nearby.
- Send the signed profile to nearby contacts only after the Nostr publish finishes.
- Show the latest profile in search results. Name search relays can return an old index, so results are refreshed from regular relays and from saved contacts, whichever is newer. Contacts are also matched by their saved name, so a renamed contact is found by the new name.
- Tapping a nearby user shows their profile: avatar, name, bio, contact and follow status, and a "View profile" button. The profile screen opened from a chat works again; it received no public key and stayed blank.
- Show a pattern and a short fingerprint made from the public key on profiles, search results and nearby users. A name and an avatar can be copied; these cannot without the key.
- Warn when a profile has the same name or avatar as a saved contact but a different public key.
- Publish and show the profile bio (Nostr `about`).

## 0.2.0-beta.1 (2026-12-12)

- Pick up a contact's name and avatar changes. A contact was fetched from Nostr only while it had no real name yet, so once a name was saved a later rename never arrived. Opening a chat or a contact's profile now fetches the latest profile again (at most once a minute per chat), and contacts with conversations are re-checked every 15 minutes and on app resume.
- Compare every relay's copy of a profile by its signed timestamp and keep the newest, instead of taking the first relay that answers. An older copy from a slow relay can no longer roll a profile back.
- Send profile changes straight to nearby contacts over BLE or Wi-Fi Aware. When a contact comes into range, each side sends its name and a fingerprint of its avatar, signed with its account key and encrypted for that contact. The receiver checks the signature and applies the name if it is newer than the cached one; if the avatar changed, it fetches the avatar from Nostr and accepts it only when it matches the signed fingerprint. Profile edits are sent to contacts already in range at once. Only contacts receive it, and it never shows a notification.
- After a profile edit, publish the new name and avatar on Nostr, BLE and Wi-Fi Aware at once. The Nostr service and the BLE announce kept the profile from app start until the next restart, so contacts that had just received the new name were switched back to the old one.
- Never let a name without a signed time (BLE announce, Wi-Fi Aware discovery, search results) overwrite a signed profile.
- Accept same-account social sync over BLE only from the account's own devices. Before, any contact could send a sync payload that imported follow and block lists.
- Add the Zapstore link to the README.

## 0.1.0-alpha.46 (2026-12-11)

- Check Wi-Fi Aware before the file picker opens. A device without Wi-Fi Aware hardware says it cannot send files; with Wi-Fi off, it asks to turn Wi-Fi and location on. Previously the picker opened and the offer reached the recipient, who could accept it and then wait for a connection that never came.
- A device without Wi-Fi Aware declines incoming file offers at once, without asking its user, and the sender shows that the recipient's device does not support Wi-Fi Aware.
- Stop retrying Wi-Fi Aware start on devices that lack it.
- Add "Share contact" to the contact QR screen. It sends the contact ID through Android's share sheet (messaging apps, email); the recipient pastes the whole message into search, which finds the ID inside the text.
- Add "Read QR code from image" to the profile screen and the scanner, so a contact QR sent as a screenshot can be added without a camera. Images can only add contacts, never import an account.
- Search never sends text that contains an npub, nprofile or nsec to search relays, even when the key is embedded in a sentence.

## 0.1.0-alpha.45 (2026-12-06)

- Treat BLE as a text route only while the Bluetooth radio is on. With Bluetooth switched off but BLE allowed, a long text cut its data path short after 5 s to retry BLE, failed, and then went straight to BLE for 30 s, so it never arrived.
- Send local controls (wake, wake reply, cancel and receipts) as one NAN follow-up when BLE cannot carry them, instead of a data path of about four seconds each.

## 0.1.0-alpha.44 (2026-12-05)

- Send short local texts without a Wi-Fi Aware data path. On two phones 0-1 m apart a text took 5.6-6.4 s because every text first set up a data path (about five seconds), while one BLE write takes about 0.1 s. A text now goes over a ready BLE link first, then as one authenticated NAN follow-up when it fits 255 bytes (about 43 Japanese characters), and only then over a data path. Files and long texts keep the data path.
- Let a text whose data path already reached TCP finish for up to 3 more seconds instead of cancelling it at the 5 s budget and sending it again over BLE.
- Return receipts as one NAN follow-up when BLE cannot carry them, instead of a data path.
- Cache conversation keys and skip identical native configuration before each send, instead of an ECDH per contact on every message.

## 0.1.0-alpha.43 (2026-12-05)

- Ship the Android background Nostr inbox script on Windows builds. `native/nostr/build.mjs` compared `process.argv[1]` with a `file:` URL path, which never matches on Windows, so `npm run build` silently skipped `dist/native-nostr.js` and every native relay frame failed. The build now always writes and checks the file, and CI fails when an APK lacks `assets/public/native-nostr.js`.
- Replace relay sockets the WebView has not noticed are dead. A publish timeout discards that relay's connection and reopens its DM subscription at once; returning after 60 s or more in the background, or a network change, replaces every pooled connection.
- Record why the native inbox fails (engine step, exception class and a short message) and stop treating one failed frame as a reason to reconnect, which replayed the same frame forever.
- Republish relay-accepted texts that have no recipient receipt from the Nostr outbox with backoff (2 min doubling to 30 min), including after a restart. A relay may accept a text the recipient cannot read.

## 0.1.0-alpha.42 (2026-12-05)

- Keep Nostr reception alive in the background. Nostr-only mode runs a `remoteMessaging` foreground service so the cached process is not frozen and keeps network access in Doze. The native inbox no longer stops when the Activity is destroyed, also runs in modes that combine Nostr with local routes, and holds a wake lock while a relay frame is verified, stored and notified.
- Keep chats on the latest message when the browser moves the scroll position by itself (scroll anchoring, re-sorted rows). Only touch, wheel, mouse and key input stop following. Sending and the new-message badge jump to the latest row instead of a 300 ms animation that undid later growth, and the badge stays fixed above the input.

## 0.1.0-alpha.41 (2026-12-05)

- Open chats at the latest message after the Ionic view becomes visible. Follow late history and attachment layout changes until the reader scrolls up.

## 0.1.0-alpha.40 (2026-12-04)

- Receive ordinary Nostr texts while the Activity is in the background in Nostr-only mode. The Android receiver verifies gift wraps, stores accepted texts in the encrypted local inbox, and posts the existing message notification.

## 0.1.0-alpha.39 (2026-12-02)

- Schedule Android Nostr DM reconnect deadlines on the native looper alongside the WebView fallback. The first callback retries once with the existing backoff.

## 0.1.0-alpha.38 (2026-12-02)

- Trace relay WebSocket connections, outgoing DM subscription requests and incoming EVENT, EOSE and CLOSED frames with local correlation IDs.

## 0.1.0-alpha.37 (2026-12-01)

- Keep incoming texts unread and post enabled notifications when the screen is off or the chat is in the background. Mark unread messages read when returning to the visible conversation.

## 0.1.0-alpha.36 (2026-11-29)

- Trace delivery receipt matching, persistence, outgoing bubble status and incoming text notification decisions by message ID. Capture app and screen state for notification diagnostics.

## 0.1.0-alpha.35 (2026-11-19)

- After verified attachment receipt, let the sender release its Wi-Fi Aware path first, with a bounded receiver fallback. Keep independent transfers alive when discovery terminates.
- Record received attachments before marking delivery complete, roll back a failed inbox registration, and reclaim abandoned partial files at runtime startup.

## 0.1.0-alpha.34 (2026-11-17)

- Start a waiting incoming attachment's data path when its peer is rediscovered on the current Wi-Fi Aware subscription. The existing poll remains a fallback. The path-start diagnostic records whether discovery triggered the request.

## 0.1.0-alpha.33 (2026-11-14)

- After attachment consent, require a fresh peer discovery on the current sender subscription before sending metadata. Retry discovery with a bounded per-transfer budget shared with metadata recovery, preserving active transfers and pending follow-ups.

## 0.1.0-alpha.32 (2026-11-11)

- When both devices support it, return an approved attachment's encrypted ready notice in a single Wi-Fi Aware discovery message if BLE is unavailable. This avoids opening a second file transfer for the notice. Ignore late Aware fallbacks for expired offers or completed negotiation.
- Keep a peer's Wi-Fi Aware transfer slot busy until its network callback is unregistered on cleanup. Log request registration and the result of unregistering on both devices to correlate consecutive transfers.

## 0.1.0-alpha.31 (2026-11-10)

- For a coordinated Wi-Fi Aware attachment retry, renew an idle sender publication before registering the second responder. Keep the existing attach, profile, transfer consent and listener. Require a new receiver subscription and peer discovery after the retry acknowledgment. Log both session generations.

## 0.1.0-alpha.30 (2026-11-09)

- Coordinate the second Wi-Fi Aware attachment connection attempt with the sender. Re-register the responder before retrying, preserve an established path, and record retry requests and acknowledgments on both devices. Older peers keep independent recovery.

## 0.1.0-alpha.29 (2026-11-08)

- Record transfer-scoped Wi-Fi Aware discovery callbacks, session changes and usable peer handles at consent, backgrounding and timeout.
- Show saved sender names and decrypted local text or incoming file names in private Android notifications.

## 0.1.0-alpha.28 (2026-11-07)

- Use BLE observation timestamps, with a 30-second freshness gate at discovery, queue admission, GATT start and unresolved retries.
- Bound unresolved candidates to 64 addresses and expire idle entries after 2 minutes without fresh evidence; retain active links and identified peers, invalidate retired retry generations and clean candidate bookkeeping.
- Fall back once per process to immediate low-power background reports when a batched delivery contains only stale service results.
- Add native stale-result, expiry and capacity counters. See `docs/BLE_DISCOVERY_ALPHA28_JA.md` for behavior, tradeoffs and device validation.

## 0.1.0-alpha.27 (2026-11-05)

- Batch background BLE discovery reports at 5 seconds on supported controllers, with immediate reporting on unsupported devices and fallback for unsupported batching errors.
- Process only the newest advertisement per address within each background delivery; keep discovery eligibility on subsequent deliveries and existing GATT reception.
- Add native diagnostic counters for background deliveries, raw results and coalesced processing, plus effective report delay and result age.
- See `docs/BLE_STANDBY_ALPHA27_JA.md` for latency, limitations and device checks.

## 0.1.0-alpha.25

## 0.1.0-alpha.26 (2026-10-28)

- Add received-file size/count inspection and confirmed bulk deletion; preserve history and show removed attachments explicitly.
- Add durable stop-sending controls and same-ID manual retry for failed text messages.
- Stop pending sends when deleting a conversation; prevent late callbacks from recreating deleted chats.
- Serialize history persistence and reconcile missing received files after restart.
- Keep exported copies, source documents, keys, contacts and text history outside received-file cleanup.
- See `docs/STORAGE_OUTBOX_ALPHA26_JA.md` for scope and device checks.


- Nostrの投稿をリレーが受理した際、そのリレーのDM購読が接続失敗・タイムアウトで再試行待ちなら早期に再開。送信は復旧したのに受信確認だけが最大60秒の再接続待ちになる問題を改善します。
- 正常な購読・別リレー・認証拒否・頻度制限・不明な拒否理由の待機は投稿成功で解除しません。同一リレーへの早期復旧は15秒以上空け、既存の再試行回数を維持。古いタイマーやアカウント／通信モード／購読変更前の投稿完了からの再接続を防ぎます。
- `dm_subscription_publish_recovered` と残り待機時間を診断ログへ追加。
- versionCode 26。実機手順: [NOSTR_RECEIVE_RECOVERY_ALPHA25_JA.md](docs/NOSTR_RECEIVE_RECOVERY_ALPHA25_JA.md)。ネイティブ常駐受信・本文付き通知・省電力モードは今回の変更に含みません。

## 0.1.0-alpha.24

- 機内モード/Bluetoothオフ時に再スキャンがnullのスキャナーへアクセスしてクラッシュする問題を修正。無線オフ中は再試行を止め、オン復帰時に有効なローカル設定に従ってBLEを再開します。
- Nostrの未送信Outboxを作成順に処理し、失敗した先頭を後続が追い越さないよう修正。未送信の再試行待ちは5〜30秒とし、既存の30秒周期の確認で処理します。リレー受付後の受信確認待ちとは区別します。
- 投稿・受信確認・プロフィール・受信リレー一覧でリレー別の投稿制御を共有。投稿開始を同一リレーで1秒以上空け、rate-limitedは1分、bannedは15分を起点に最大1時間待機。拒否が続く場合は延長し、待機状態を再起動後も保持します。別の有効な受信リレーでは送信を継続します。
- versionCode 25。実機手順: [TRANSPORT_RETRY_ALPHA24_JA.md](docs/TRANSPORT_RETRY_ALPHA24_JA.md)。Nostrのネイティブ常駐受信・本文付き通知と省電力モードは次の段階です。

## 0.1.0-alpha.23

- Nostrの再送時も元の作成時刻を保持し、受信順に依存せず会話を表示。既存履歴もメッセージIDから時刻を復元して並べ直し、遅れて届いた古いメッセージで会話一覧のプレビューが巻き戻らないよう修正。
- Nostr認証失敗時は、そのリレーの接続を閉じて失敗結果の再利用を防止。認証失敗の再試行間隔を30秒から最大15分へ段階的に延長し、正常な他リレーの購読は維持。
- 変更のない連絡先リレー情報では有効な受信リレーキャッシュを破棄しない。受信リレー情報の取得失敗を「未公開」と断定しない表示へ変更。
- ローカル本文の受信・保存完了後、その送信試行に対応するNAN準備応答を停止。遅延したwakeとBLEキュー内の不要な応答も抑止。
- versionCode 24。両端末を更新してください。実機手順: [MESSAGE_ORDER_ALPHA23_JA.md](docs/MESSAGE_ORDER_ALPHA23_JA.md)。Nostrのネイティブ常駐受信・本文付き通知、省電力モードは今回に含めません。

## 0.1.0-alpha.22

- Nostrで実際にオフラインからオンラインへ戻った際、失敗中のDM再購読の待ち時間を解除。重複した接続通知と遅延タイマーからの二重購読を防止。
- Nostrの未送信テキストを通信復帰・起動・アプリ復帰時と動作中の定期確認で再送。既存ID・再送排他・期限を維持し、リレー受付済みの文章や画像はこの自動再送から除外。
- 相手ごとに５件を超える未配達キューを黙って削除する制限を撤廃。保存を直列化し、取り消し済み・ブロック済みの相手への自動再送を防止。
- リレー認証失敗の段階・安全な原因分類・リレー識別を記録。秘密鍵・認証チャレンジ・本文・生のエラー文は新しい認証診断へ記録しない。
- versionCode 23。実機手順: [NOSTR_RECOVERY_ALPHA22_JA.md](docs/NOSTR_RECOVERY_ALPHA22_JA.md)。Nostrのネイティブ常駐受信・本文付き通知は次の段階。

## 0.1.0-alpha.21

- Nostrの機内モード復帰後にDM購読が止まる問題を修正。ブラウザのタイマー取消と期限超過時の復旧を改善。
- 認証要求の `ERROR: auth-required:` に対応し、認証後の再購読・終了・タイムアウトを管理。
- ライト／ダーク／端末に合わせる設定を保存・復元し、Ionicと独自テーマを統一。
- 設定の保存順序、探索半径の共有、リレー変更後の受信購読、保留期限の反映、バックグラウンド通知設定と診断ログ保持を修正。
- versionCode 22。設定監査の範囲と実機手順: [SETTINGS_NOSTR_ALPHA21_JA.md](docs/SETTINGS_NOSTR_ALPHA21_JA.md)。

## 0.1.0-alpha.20

- ローカル画像送信で、受信準備の制御データをNAN経由で転送中に画像本体を開始し、「file transfer already active for peer」で失敗する競合を修正。共有転送枠が空くまで既存の90秒期限内で待機します。
- 拒否した画像要求を10分間端末内に保存。同じ相手・要求IDの再通知をBLE/NANの両方で抑止し、プロセス再生成後も保持。拒否応答の再送は3秒以上の間隔を空けます。
- NostrのDM購読終了をリレーごとに検知し、2→4→8→16→32→最大60秒の間隔で再購読。アプリ復帰・ネット復帰時にも購読を更新し、連続通知をまとめます。ローカル専用への切替時は再試行を停止します。
- NIP-17の過去時刻を持つメッセージを取りこぼさないよう、再購読時も過去7日を取得し、既存の受信済み記録で重複を除外。リレー別の購読終了・再試行ログを追加しました。
- versionCode 21。実機手順: [TRANSPORT_RECOVERY_ALPHA20_JA.md](docs/TRANSPORT_RECOVERY_ALPHA20_JA.md)。

## 0.1.0-alpha.19

- Nostr専用→ローカル専用などの切替中、終了済みNANセッションへ遅れて届いた開始通知の後片付けでクラッシュする問題を修正。Android側でセッションが無効になっていても、残りのセッション破棄・古い呼出しの終了を続けます。
- BLEのバックグラウンド起動が拒否された場合、再試行を60秒・120秒・240秒・480秒・最大900秒へ段階的に制限。スキャンと定期チェックで状態を共有し、プロセス再生成後も引き継ぎます。起動要求直後の重複要求も15秒間抑えます。
- 復帰待ち通知は一度だけ登録。アプリを開く・BLEエンジンが復帰する・明示停止する際に制限と復帰通知を解除します。OSの起動制限を回避する変更ではありません。
- versionCode 20。実機手順: [LOCAL_RECOVERY_ALPHA19_JA.md](docs/LOCAL_RECOVERY_ALPHA19_JA.md)。

## 0.1.0-alpha.18

- ローカルBLE本文・制御送信の完了待ちを専用スレッドへ移し、メインスレッドの停止を防ぎます。キューは64件、重複・期限切れ・アカウント/通信モード変更後の未送信処理を制限します。
- NANからBLEへ切り替える際は本文を中断通知より先に送信キューへ投入します。直前にNANの準備に失敗した相手へのBLEで送れる短文は30秒間BLEを優先し、その後はNANを再試行します。
- Android 12以降のv2画像/ファイルは、相手固有PSK付きのPublish待受を使い、受信側のSubscribe再探索で古くなるPeerHandleへ固定しません。受信許可・ファイル暗号化・ハッシュ・受信確認は維持します。
- NAN送信側の通信路要求を最大2回、準備全体60秒で復旧。承認と同じTCP待受ポートを保持し、古い要求のコールバックによる再試行中の誤終了を防ぎます。受信側もTCP接続前のネットワーク喪失時に再探索します。
- versionCode 19。両端末を更新してください。実機確認手順: [LOCAL_DELIVERY_ALPHA18_JA.md](docs/LOCAL_DELIVERY_ALPHA18_JA.md)。無線の実機動作は追加確認が必要です。

## 0.1.0-alpha.17

- QRの「自分の連絡先に保存」と「接続申請」を分離。登録済みの相手からの新規申請も承認でき、片側だけのフォロー状態から復旧できます。
- 接続申請ID・期限・未処理申請・承認/拒否をアカウント別に保存。同じ申請をBLE/Nostrで再試行し、返信を公開鍵と暗号化された申請IDで照合します。過去の返信や解除後の再配送でフォローを復活させません。
- BLEの接続制御で、受信したGATT接続への通知返信と現在の公開鍵→READY経路を利用します。承認返信失敗は画面に残し、最大3回の試行後も手動で再試行できます。
- 応答の再配送は回数・間隔を制限。連絡先登録と相手の承認待ちを表示上で区別し、送信した実経路を表示・記録します。
- versionCode 18。両端末を更新してください。旧版で未完了だった接続申請は更新後に再送してください。実機試験手順: [CONNECTION_ALPHA17_JA.md](docs/CONNECTION_ALPHA17_JA.md)。画像は引き続きNANで転送します。

## 0.1.0-alpha.16

- 通信モード切替・停止中の非同期NAN開始処理を無効化し、古い公開セッションの残留を防ぎます。同時attachを単一化し、古い完了処理から新エンジンを操作しないようにしました。
- QR登録の仮IDで取得済みプロフィールを上書きしないよう修正しました。仮IDはチャット再入場時にも補完し、空のハンドルは表示しません。
- ファイルの接続準備タイムアウトを、利用者の受信許可とは別の段階として表示します。元の診断エラーは保持します。
- versionCode 17。セッション世代の診断、JVM・プロフィール回帰テストを追加。実機手順: [LOCAL_SESSION_ALPHA16_JA.md](docs/LOCAL_SESSION_ALPHA16_JA.md)。Nostr購読遅延は今回の変更対象外です。

## 0.1.0-alpha.15

- Nostrの相手をnpub・nprofile・共有URI・公開鍵・旧連絡先QRから登録できるようにしました。プロフィールが取得できなくても登録でき、リレーヒントを端末に保存します。公開フォロー一覧は発行しません。
- 連絡先QRに加えて、リレー情報付きの公開連絡先IDをコピーできます。DMはヒントそのものではなく、相手が署名した受信用リレー一覧に配送します。
- Nostrの「リレー受付済み」と「受信済み」を区別し、受信確認を送り先の公開鍵と照合します。取り消し済みメッセージを遅れた確認応答で復活させません。
- 受信メッセージの保存完了前に処理済みとする問題を修正しました。複数リレーからの同時受信を直列化し、保存失敗時の再受信を可能にします。旧台帳の7日分を一度再処理します。
- 0.1.0-alpha.15 / versionCode 16。実機手順と次段階の範囲: [NOSTR_ALPHA15_JA.md](docs/NOSTR_ALPHA15_JA.md)。消灯中のNostr常駐受信・自動再送は次段階です。

## 0.1.0-alpha.14

- 受信承諾後にNANのファイル情報送信が失敗しても、同じ転送を保持して再発見・再試行します。最大3回、情報送信開始から承諾応答まで全体60秒、失敗後の再発見待ちは各20秒です。応答が消失した試行は12秒で再試行対象にします。
- Subscribeだけを再作成し、Publishや他の進行中転送を保護します。古い送信結果・中断後の応答を無視し、受信側に届いていたファイル情報が再送されても進行中の受信を拒否しません。
- 最終失敗は暗号化されたローカル制御通信で相手へ通知します。通知が失われても、受信側の期限付き準備完了再送に応答して再通知します（最短3秒）。受信側は承諾済み待機を終了し、失敗を表示します。通知を受けて返信し続けるループや、完了済みファイルの取り消しは行いません。
- ファイル本体はNANのままです。10/9午後のPixel→Xiaomi試験で確認した、DataPath接続より前の復旧漏れを修正しました。実機確認手順: [LOCAL_METADATA_ALPHA14_JA.md](docs/LOCAL_METADATA_ALPHA14_JA.md)。

## 0.1.0-alpha.13

- NANの制御通信で使える相手情報と、DataPathの確立に必要な発見情報を分離しました。発見の失効通知とセッションの世代を確認し、古い情報だけで接続を続けないようにしました。
- 受信許可は保持したままSubscribeを再作成し、NANを再発見します。接続要求は最大2回、再発見は各12秒、準備全体は最大60秒です。他の接続・送信が進行中の場合はSubscribeを閉じません。
- BLEで送れる文章はNANへの待機を最大5秒とし、NAN転送の開始後も期限を適用します。期限後はNAN転送を中止してBLEへ切り替え、遅れた完了コールバックを無視します。これは配送完了まで5秒という保証ではありません。
- 再発見・接続試行の診断と、期限・中止・古い応答・重複応答の回帰テストを追加しました。ファイル本体のBLE転送は行いません。
- 10/9のPixel受信側ログで確認した発見キャッシュ欠落への対策です。実機での解消確認は両方向の再試験が必要です。[試験手順](docs/LOCAL_RECOVERY_ALPHA13_JA.md)

## 0.1.0-alpha.12

- ファイル中断の `notifyPeer=false` をローカル通信の入口でも尊重し、中断通知が両端末で往復し続ける不具合を修正しました。同じ転送の重複中断や遅れて届く打診も抑止します。
- Android 12以降では、暗号化BLEで受信承諾を確認した進行中の転送について、Publish側の相手ハンドルが未取得でもペア固有PSKを使ってNANの待受を準備します。ファイル本体はNANで転送し、受信許可は引き続き必要です。
- 画面が背面へ移る時点でBLE復旧を予約し、背面で通信サービスが起動しても予約を取り消さないようにしました。以後は15分間隔を目安にした不正確アラームで確認します。OSの制限や強制停止を回避する保証はありません。
- 中断の往復・重複、NAN待受の条件、復旧予約の回帰テストを追加しました。実機試験手順は [こちら](docs/LOCAL_RECOVERY_ALPHA12_JA.md)。

## 0.1.0-alpha.11

- 消灯直後にNANの受信承諾が遅れる問題への対策として、受信承諾とResponder準備完了を暗号化BLEでも補助送信します。本体はNANのままで、受信許可は引き続き必要です。
- 補助送信は3秒間隔・最大45秒。相手・転送ID・実行中の状態を照合し、接続開始後の重複応答や遅いNAN送信結果で転送をやり直しません。
- 受信承諾のNAN再試行でSubscribeからPublishへ役割が変わらないようにしました。
- 送信側で承諾を確認したら接続準備表示へ進み、遅いメタデータ通知で承認待ちへ戻さないようにしました。
- 制御送信の試行・結果・使用セッション/ハンドル・消灯/電源状態・CPUウェイクロック状態をネイティブ診断に記録します。APIが失敗理由を返さない場合はその旨を記録します。本文や鍵は追加ログに含めません。
- NANの役割に合う相手情報が未取得の場合、BLEだけで接続情報を作ることはせず待機します。Xiaomi実機での解消確認は更新後の試験が必要です。

## 0.1.0-alpha.10

- 画像の受信打診を専用通知にし、タップした会話へ移動して受信確認を表示します。本文通知との上書きを防ぎます。
- 受信許可後はNANで相手を発見してから準備完了を送信し、転送開始まで期限付きで再試行します。待機の期限切れを受信側にも記録します。
- 本文のNAN送信は今回の要求に対応する相手の準備完了を待ちます。短い本文は準備できなければBLEへ切り替えます。
- 通知タップ、許可クリック、ネイティブ受付、準備待ち、転送開始・期限切れの診断を追加しました。
- この版は10/5の停止経路への対策です。実機での解消確認はこれから行います。

## 0.1.0-alpha.9

- Keep the sender's NAN request until the receiver closes after reading the final confirmation, with a bounded five-second cleanup wait.
- Separate verified-receipt send errors from confirmation EOF, timeout, and connection closure in diagnostics.
- Preserve verified delivery through cleanup errors and late cancellation; stop the receive timeout after durable storage.
- Add completion-order and fault regressions plus Japanese phone-only debug and battery comparison instructions.

## 0.1.0-alpha.8

- Keep the receiving NAN data path until the sender confirms reading the verified-file receipt (bounded wait); never treat EOF alone as attachment success.
- Return authenticated text receipts over the inbound BLE notification connection, with negotiated-MTU chunking and bounded retries when no return route is ready.
- Fix native delivery receipts being ignored for outgoing messages stored with an empty sender. Bind receipts to the authenticated peer and prevent late send failures from downgrading delivered messages.
- Add receipt diagnostics and regressions for stream completion ordering, BLE notification framing, and delivery status.

## 0.1.0-alpha.7

- Wire manual discovery to a bounded native BLE discovery burst with request coalescing.
- Validate existing GATT connections on foreground return with a serialized remote announce read; discard stale connections and rediscover.
- Attempt one inexact recovery after task removal, log OS startup rejection, and offer tap-to-open recovery. OEM restrictions may prevent recovery; no guarantee after process termination.
- Add native recovery/probe diagnostics and probe regression tests.

## 0.1.0-alpha.6

- Fix long pasted drafts overflowing the chat footer: use a bounded three-line input with native vertical scrolling, keeping attachment/send buttons accessible. No truncation of message text.

## 0.1.0-alpha.5

- Prevent Wi-Fi Aware permission failures in asynchronous discovery callbacks from crashing BLE and the app.
- Declare nearby Wi-Fi usage as neverForLocation; Wi-Fi is used for communication, not location derivation.
- Refresh stalled BLE discovery when returning to the foreground; avoid restarting healthy scans.
- Show waiting for local connection instead of Nostr when internet transport is disabled.
- Device validation is required for background discovery and delivery.

# 0.1.0-alpha.4

Native local text receipt/ACK, BLE-coordinated NAN setup, consent-gated NAN attachments, durable inbox replay, and screen-independent transfer ownership. Update both devices. Physical-device background delivery remains to be verified. See [test procedure](docs/LOCAL_DELIVERY_ALPHA4_JA.md).

# Changelog

## [0.1.0-alpha.3] - Unreleased

- 文章はNANを優先し、NAN失敗・利用不可時のBLE送信を暗号化本文4KiB以内に制限。
- 旧インライン添付本体を文章送信APIとBLE送信APIで拒否し、自動再送の対象外に変更。新規ファイルは専用NAN転送のみ。
- スワイプ時、通常スキャンを停止してからPendingIntentスキャンへ切り替える。GATT接続と受信保管は維持し、再表示で通常スキャンへ戻す。
- スキャン登録失敗時は通常スキャンへ復帰。二重登録防止を維持。
- versionName 0.1.0-alpha.3 / versionCode 4。
- 実機でのプロセス終了後の復旧は未確認。受信後の復号・受領ACKは引き続きJS処理に依存。


## [0.1.0-alpha.2] - Unreleased

- 通常BLE処理が稼働中のタスクスワイプで、復帰用スキャンを重複登録しないよう修正。
- 通常スキャン開始と復帰用登録を直列化し、残留登録・ローカル通信無効時の復帰通知を解除。
- WebView停止中も取得できるBLEスキャン開始・停止・広告状態と5分間隔の待受診断を追加。
- Android versionCodeを3へ更新。診断情報にインストール済みアプリの版数を追加。
- 検出0件の完全解消と実機の消費電力改善は未検証。5秒の結果回収間隔は変更していません。


このプロジェクトの利用者向け変更履歴です。開発上の判断と未解決事項は [HANDOFF.md](HANDOFF.md)、配布時の説明は [RELEASE_NOTES.md](RELEASE_NOTES.md) を参照してください。

This file records user-facing changes. See [HANDOFF.md](HANDOFF.md) for engineering decisions and [RELEASE_NOTES.md](RELEASE_NOTES.md) for distribution notes.

## [Unreleased] - 2026-09-02

### Added

- 一般公開後の開発段階とIssue優先順位を示すROADMAP
- SECURITY、PRIVACY、SUPPORTの各方針文書
- HANDOFFの未解決事項を追跡するGitHub Issues

### Changed

- READMEとRelease Notesを、オニオンケット11期間限定版から継続開発中の実験版へ更新
- HANDOFFへNode.js 24、署名済みRelease APK、SHA-256、タグ連動GitHub Releaseの現行工程を反映
- HANDOFF §7をGitHub Issuesへの設計背景・索引として整理

## [0.1.0-alpha.1] - 2026-08-29

オニオンケット11期間中の公開試験に使用する、Android向け実験的プレリリースです。

### Added

- BLE、Wi-Fi Aware、Nostrを個別に許可・禁止できるTransportPolicy
- 通信経路、セッション、接続状態を追跡する診断ログとPerfettoイベント
- WebView再生成後にネイティブ側の接続済みBLEピアを復元する処理
- 接続回復後に配送ACKを再試行する短期キュー
- Social、TransportPolicy、BLE、Wi-Fi Aware、Kotlin、Android APKビルドを確認するGitHub Actions CI
- 日本語・英語の試験公開README

### Changed

- BLEエンジンをプロセス内の単一所有へ変更
- BLE送信先を、現在READYなGATTクライアント接続だけに限定
- GATTのREADY公開をCCCD descriptor書き込み成功後へ変更
- 起動直後は短時間の高速探索、その後は低電力探索へ移行
- 接続喪失時の再探索を15秒から最大120秒までの段階的バックオフへ変更
- Android版数を`versionName 0.1.0-alpha.1`、`versionCode 2`へ更新

### Fixed

- 切断済み・古いBLEランダムアドレスへ送信し続ける問題
- 受信用GATTで観測したアドレスを送信用経路として公開する問題
- CCCD設定中の送信による`WRITE_BUSY`
- BLE-only設定の確定前にNostr探索が始まる起動順序競合
- ACK送信失敗を成功扱いし、配達済みへ進まなくなる問題
- BLEサービス／スキャナー／GATTサーバーが多重起動する問題

### Verified

2026年8月28日、Google Pixel 6a（Android 17）とXiaomi XIG03（Android 15）のBLE-only試験で次を確認しました。

- 双方向の短文送信と配送ACK
- 起動後の自動探索
- 一方の再起動後の自動再発見
- 画面消灯・スリープ後の再接続と受信

### Known limitations

- 実験的プレリリースであり、到達、保存、再接続は保証されません。
- 長文、BLEチャンク、画像・ファイル転送、Wi-Fi Aware、Nostrは短文BLEほど検証されていません。
- 多人数が密集する環境でのGATT接続数、電池消費、輻輳耐性は未検証です。
- 無線上の発見後、画面のピア一覧へ反映されるまで数秒かかる場合があります。
- Debug APKは正式なリリース署名版ではありません。
- 緊急通報、救命、防災、業務上必須の連絡には使用しないでください。



