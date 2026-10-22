## 0.1.0-alpha.25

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

# ImmuneChat 0.1.0-alpha.3 — Unreleased

Android versionCode 4。文章はNAN優先、BLEへ切り替える場合は暗号化本文4KiBまで。
画像・ファイル本体は専用NAN転送のみとし、旧インライン添付の自動再送を停止します。
スワイプ時は通常スキャンからPendingIntentスキャンへ排他的に切り替えます。

実機検証手順: [alpha.3のローカル通信試験](docs/LOCAL_DELIVERY_ALPHA3_JA.md)

プロセス終了後の復旧はOSの制約も受けます。強制停止中は対象外です。
復号と受領ACKはまだJS依存であり、画面を再表示するまで完了しない場合があります。
NANのBLE経由オンデマンド起動・転送打診は今後の実装です。

Text prefers NAN and falls back to BLE within a 4 KiB encrypted-content budget.
Attachment bodies use the dedicated NAN transfer only. Swipe-away discovery hands off
exclusively to a PendingIntent scan. Device recovery and battery impact need testing;
message decryption/delivery ACKs still depend on the WebView. BLE-triggered NAN startup
and transfer negotiation remain future work.

---

# ImmuneChat 0.1.0-alpha.2 — Unreleased

Android `versionCode 3`。BLEの通常スキャンと復帰用スキャンの重複を抑止し、
検出結果0件の切り分けに必要なネイティブ診断を追加しました。
電池消費の改善、長時間待受・プロセス終了後の復帰は実機での確認待ちです。

検証手順: [BLE待受・重複登録の回帰試験](docs/BLE_SCAN_OWNERSHIP_TEST_JA.md)

Update both devices to alpha.2 before comparing results. This release prevents overlapping
normal/wake scan registrations and adds native discovery diagnostics. Physical-device
reliability and battery improvements remain unverified; the batching interval is unchanged.

---

# ImmuneChat 0.1.0-alpha.1 Release Notes

## 日本語

### リリースの位置付け

ImmuneChat 0.1.0-alpha.1（Android `versionCode 2`）は、近距離・遠距離の複数通信経路を実機で検証するための実験的プレリリースです。

2026年8月29日・30日のオニオンケット11に合わせて最初の公開試験を行いましたが、イベント公式アプリではなく、主催者による保証・推奨を受けたものでもありません。イベント終了後も一般的な開発版として保守を継続しています。

近くのAndroid端末間ではBLEまたはWi-Fi Awareを使用し、遠隔地との通信にはNostrとインターネット接続を使用します。

### 確認済みの動作

2026年8月28日、Google Pixel 6a（Android 17）とXiaomi XIG03（Android 15）のBLE-only試験で次を確認しました。

- 双方向の短文送信と配送ACK
- 起動後の自動探索
- 一方の端末を再起動した後の再発見
- 画面消灯・スリープ後の再接続と受信

無線上の発見・接続はおおむね数秒以内でしたが、画面のピア一覧への反映にはさらに時間がかかる場合があります。

### 主な内容

- BLEエンジンをプロセス内で単一所有
- CCCD descriptorの設定完了後だけ接続をREADYとして公開
- READYなBLEクライアント接続だけを送信先として使用
- 接続喪失時限定の高速再探索と段階的バックオフ
- ACKを最大5分間保留し、相手の再接続後に再送
- WebView再生成後に既存BLEピアを復元
- BLE／Wi-Fi Aware／Nostrを固定できるTransportPolicy
- NIP-44による共通暗号化層
- GitHub Actionsによる回帰テスト、Web／Androidビルド
- 署名済みRelease APKとSHA-256の自動生成

### 配布工程

Pull Requestと`main`へのpushでは、Debug APKとunsigned Release APKまでビルドします。

`Signed Android release` workflowは、登録済みリリース鍵を復元し、署名を検証したRelease APKとSHA-256を生成します。手動実行はdry-run artifactのみを保存し、`v<versionName>`タグから実行された場合はGitHub ReleaseへAPKとチェックサムを添付します。

2026年8月31日に署名済みdry-runの成功を確認しました。正式なストア配布はまだ開始していません。

### 既知の制限

- メッセージの到達、保存、再接続を保証しません。
- 長文とBLEチャンク経路は十分に検証されていません。
- Awareの通常テキストが重いファイル転送経路へ回る場合があります。
- 画像はBase64を含む本文として扱うため、サイズが大きく膨らみます。
- ファイル転送、Wi-Fi Aware、Nostrは、短文BLE通信ほど実機検証されていません。
- 多人数が密集する環境での接続上限、輻輳、電池消費は未検証です。
- 独立した第三者セキュリティ監査は受けていません。
- 緊急通報、救命、防災、業務上必須の連絡には使用しないでください。

未解決事項と優先順位は[ROADMAP.md](ROADMAP.md)および[GitHub Issues](https://github.com/PYU224/immu-ne-chat/issues)を参照してください。

### 不具合報告

[不具合報告フォーム](https://github.com/PYU224/immu-ne-chat/issues/new?template=bug_report.yml)へ、端末名、Android版、アプリ版、Build identity、通信モード、発生時刻とタイムゾーン、再現手順を記載してください。

ログには公開鍵、通信識別子、端末情報などが含まれる場合があります。秘密鍵や不要な個人情報を削除してから共有してください。

---

## English

### Release status

ImmuneChat 0.1.0-alpha.1 (Android `versionCode 2`) is an experimental pre-release for physical-device testing of multiple nearby and remote transports.

Its first public test was held around Onionket 11 on August 29–30, 2026. It was not an official event app and was not endorsed by the organizers. Development continues after the event.

Nearby Android devices can use BLE or Wi-Fi Aware. Remote communication uses Nostr relays and requires Internet access.

### Verified behavior

On August 28, 2026, bidirectional short-text delivery, delivery acknowledgements, automatic discovery, rediscovery after restarting one device, and reconnection after screen-off were verified between a Google Pixel 6a running Android 17 and a Xiaomi XIG03 running Android 15 in BLE-only mode.

### Release pipeline

Pull requests and pushes build Debug and unsigned Release APKs after regression tests. The signed-release workflow restores the configured release keystore, verifies the resulting APK, and creates a SHA-256 file.

Manual runs publish a dry-run artifact only. A matching `v<versionName>` tag creates a GitHub Release containing the signed APK and checksum. A signed dry-run completed successfully on August 31, 2026. App-store distribution has not started.

### Known limitations

Delivery, persistence, and reconnection are not guaranteed. Long text, BLE chunking, attachments, Wi-Fi Aware, Nostr, dense environments, congestion, and battery use require more testing. The app has not received an independent security audit and must not be used for emergency, life-safety, disaster-response, or otherwise essential communication.

See [ROADMAP.md](ROADMAP.md) and [GitHub Issues](https://github.com/PYU224/immu-ne-chat/issues) for current work.


