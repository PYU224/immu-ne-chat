# HANDOFF.md — 開発引き継ぎメモ

> ## ⚠️ 変更前の確認について（必読）
>
> **このコードベースの数値パラメータ・責務分担・一見冗長に見える構造は、
> 実機（Redmi 12 5G / Pixel 6a）での試行錯誤の結果です。**
> AIモデル・共同開発者を問わず、以下に該当する変更を行う前には
> 必ず本ドキュメントの該当節を読み、「この設計になっている理由」を確認した上で、
> 変更内容と影響範囲を一文でも良いので作者（PYU）に提示・確認してください。
>
> - セッション管理・リスナー登録の場所を移す（App.vue ↔ composable間）
> - タイムアウト・上限・間隔などの数値を変える
> - 「死にコードに見える」ものを削除する
> - 暗号化・重複排除・再送まわりのロジックを「整理」する
>
> リファクタリングの善意が、実機でしか再現しない不具合を復活させた前例が
> 複数あります。**動いている理由が分からないコードは、分かるまで触らない。**

---

## 1. 全体構成

| 層 | ファイル | 役割 |
|---|---|---|
| UI | `src/pages/chat/ChatPage.vue` | 会話画面。Markdown描画(DOMPurify)・OGP・添付 |
| 送信戦略 | `src/composables/useTransport.ts` | WiFi Aware → BLE → Nostr の並走・フォールバック |
| WiFi Aware | `src/composables/useWifiAware.ts` | チャンク分割/再組立・送信失敗通知(モジュールレベル共有) |
| BLE | `src/services/bleMessaging.ts` / `bleService.ts` | ペイロード組み立て・複数端末送信 |
| E2EE | `src/services/transportCrypto.ts` | BLE/WiFi Aware共通のNIP-44暗号化層 |
| 配達保証 | `src/stores/conversations.ts` | 保留キュー・ACK待ち再送 |
| 永続化 | `src/services/storage.ts` → `src/services/db.ts` | SQLite(会話・メッセージ)。Web/失敗時はPreferencesにフォールバック |
| ネイティブ | `ble-mesh-plugin/` / `android/.../*.kt` | BLEメッシュ・NAN・Keystore・SQLite |

## 2. 意図的にこうなっている設計（変更前に理由を確認）

### 2.1 WiFi Awareのセッション管理はApp.vue、送信戦略はuseTransport
`startPublish/startSubscribe` と `messageReceived` 等のライブリスナーは
**App.vueが生プラグイン(`WifiAware`)を直接操作**しています。
composable(`useWifiAware`)側にも同種のリスナー登録コード(`_attachListeners`)が
ありますが、**ライブ経路はApp.vue側**です。

- 理由: セッションはアプリ全体で1つであり、ページ遷移で生成/破棄される
  composableインスタンスに持たせると、画面遷移のたびにセッションが落ちる
  問題があったため。
- このため2026-07-18の改修で、チャンク再組立(`ingestAwarePacket`)・
  チャンク送信(`sendChunkedAwareMessage`)・送信失敗通知
  (`registerAwareSendFailed`/`notifyAwareSendFailed`)を
  **モジュールレベル(インスタンス非依存)** に昇格し、App.vueとuseTransportの
  両方から同じ状態を共有するようにしました。
- **やってはいけないこと**: 「App.vueのリスナーをuseWifiAwareに統合して
  すっきりさせる」— 過去にこれで再組立とBLEフォールバックが
  沈黙の死にコードになっていました(§4.1)。

### 2.2 数値パラメータ（実測由来）
（2026-07-19追加分: aware pending保持8秒はNACK再送猶予込み。DM再購読5分。
SQLite削除チャンク900件=バインド上限999の安全域。移行バッチ500文）

| 値 | 場所 | 理由 |
|---|---|---|
| NAN_BUDGET 240B/動的content | `useWifiAware.ts` | **固定145Bは廃止**。外装込みで255B超過し全滅した事故(2026-07-18)を受け、「240B−実測外装サイズ」の動的計算に変更。パケットが255Bを超えることは構造的に不可能 |
| チャンク間10ms | 同上 | 連続送信でのSTATUS_QUEUE_FULL回避 |
| NACK発動2.5秒/1バッファ1回 | 同上 | 欠損チャンクの再要求。送信側は送信済みチャンクを60秒/32グループキャッシュ |
| MAX_CHUNKS 160 | 同上 | ≒24KB(AWARE_MAX_SEALED_BYTES)との整合 |
| aware pending保持8秒 | `useTransport.ts` | messageSendFailedが非同期で遅れて届く+NACK再送分の猶予 |
| peerDiscovered/peerFound相関5秒 | `useTransport.ts` | WiFi Aware対応判定。短いと取りこぼし、長いと誤判定 |
| ACK待ち: ピアあたり5件/TTL 3h/再送クールダウン5分/1回3件 | `conversations.ts` | 再送スパムと配達保証のバランス |
| seenMids LRU 512件 | `useWifiAware.ts`/`useTransport.ts` | ネイティブ側MeshProtocolのLRUと同じ上限 |
| AWARE_MAX_SEALED_BYTES 24,000B | `useTransport.ts` | これ超はNAN follow-upではなく`WifiAware.sendFile`(TCP DataPath)へ |
| BLEスキャン: フィルタ付き+3分毎定期再起動 | ネイティブ | §2.6参照。**フィルタなし+生存検出は廃止** |
| ファイル転送: 20MB上限/handshake 30秒 | `WifiAwarePlugin.kt` | OOM DoS対策と放置ソケット回収 |
| ChunkAssembler: 64chunks/32groups/512KB | `MeshProtocol.kt` | 不正パケットによるメモリ枯渇防止 |

### 2.3 fail-closed暗号化
`transportCrypto.sealForPeer` は鍵未設定・暗号化失敗時に**例外**を投げ、
呼び出し側は送信を中止します。「とりあえず平文で送る」フォールバックを
追加してはいけません（暗号化失敗が沈黙の平文送信になる事故防止）。

### 2.4 後方互換は存在しない（2026-07-18に全削除済み）
テスト段階で利用者が作者のみのため、**旧形式の受信互換は完全に削除**しました
(`bleEncryption.ts`削除、平文/NIP-04/旧チャンク形式の受理コード削除)。
- BLE: プロトコル`v:3`かつ`c`がsealed(ENCv2)でないパケットは全type破棄
- WiFi Aware: v2チャンク形式(`m/i/t/s/c`)以外・非sealedは破棄

**含意: 全端末を必ず同時に更新すること。** 新旧混在では一切通信できません
(意図した挙動です)。将来ユーザーが増えたらプロトコルバージョンネゴシエーションを
検討してください。

### 2.5 添付ファイルの経路
添付は `__IMG__`/`__FILE__` プレフィックス + base64 data URI を
メッセージ本文として送る方式です。大容量はNIP-44の65,535B制限を超えるため
`transportCrypto` がハイブリッド方式(`ENCv2L:`)に自動切替します。
`AWARE_MAX_SEALED_BYTES`(24KB)超のseal結果は、相手がWiFi Aware発見済みなら
**`WifiAware.sendFile`(TCP DataPath・2026-07-18完全実装)** → 失敗時BLE/Nostr。
DataPathの中身は「seal済み文字列のバイト列」で、受信側は復号後に通常の
メッセージ経路(`handleBleMessage`)に合流します(ファイル名等の平文メタは
実質ダミー)。フォロー外からのfileOfferは受けません。

### 2.6 BLEスキャン戦略（2026-07-18方針転換）
**フィルタ付き(SERVICE UUID)スキャン + 3分毎の無条件定期再起動**です。
- 旧方式「フィルタなし+90秒無結果で再起動」は、HyperOS(Xiaomi XIG03)が
  フィルタなしスキャン自体を絞め殺し(実測2分で8件)、生存検出の前提が崩壊。
- フィルタ付きはOSの省電力制限で優遇される代わりに「0件=相手不在(正常)」と
  なり生存判定に使えないため、判定をやめ時間ベースにしました。
- **やってはいけないこと**: 「生存検出のためフィルタなしに戻す」(HyperOSで再死)、
  「定期再起動を消してすっきりさせる」(スタック静死からの回復手段が消える)。

### 2.7 WiFi Aware DataPathの役割分担
送信側=Responder(ServerSocket+setPort付きspecifier)、
受信側=Initiator(ポートなしspecifier→`onCapabilitiesChanged`の
`WifiAwareNetworkInfo`からpeerIpv6+portを取得して`network.socketFactory`で接続)。
PSKはJS層(`getAwarePsk`)がNIP-44会話鍵から導出するペア固有値
(旧: 全端末共通の固定文字列)。ServerSocketは全インターフェースにバインド
されるため、accept側でリンクローカルIPv6以外を拒否しています。API 29+必須。

## 3. 2026-07-18改修の概要
`CHANGES.md` 参照。同日2回の大改修:
- **第1弾**: トランスポートE2EE(NIP-44)導入、XSS修正(DOMPurify)、
  WiFi Aware再組立/フォールバックの配線修正、OGPのIPリーク対策、
  libsodium interop修正、ACK暗号化。
- **第2弾(全面書き換え・後方互換なし)**: 第1弾を両端末に導入した結果
  「全WiFi Aware送信が255B超過で失敗」する実機事故が発生
  (E2EEでの膨張が旧チャンク外装の計算ミスを顕在化させた)。
  チャンクプロトコルv2(動的サイズ)、BLEプロトコルv3(暗号化必須)、
  送信経路の`transportSend()`一本化、二重送信/誤送信済み表示の修正、
  BLEスキャン戦略転換、ネイティブ堅牢化(ChunkAssembler検証・接続リトライ・
  bleDebugイベント)、ファイル転送完全実装、Keystore秘密鍵保護、NACK再要求。

## 3.5 2026-07-19改修（第3弾: 実機ログ由来のバグ修正 + SQLite化）
実機ログで計装(bleDebug/chain:イベント)が効き、死点が特定できた。要点:

1. **Nostrリレー判定の致命的誤り(最重要)** — `pool.publish()`のPromiseは
   「resolve=リレーがOK(true)受理／reject=拒否」で、resolve値の理由文字列は
   成功時に空が正常。旧コードは**空文字列を失敗扱い**し、実際は届いている
   のに全滅と誤判定→全メッセージを保留中に落としていた。ログの
   `relay response: (empty)`×N→`all relays failed`は全てこの誤判定。
   これがNostr経路が「常に失敗」していた唯一かつ全ての原因。
2. **WiFi Aware staleハンドル** — 古い`PeerHandle`がリスト先頭に残り、
   `firstOrNull()`で選ばれ続けて片方向送信が全滅していた
   (ログ: 一方向のみ`code=unknown`連発)。受信/再発見したハンドルを
   **先頭(最優先)に登録**し、送信失敗時はそのハンドルを退避して
   **別ハンドルで自動再送**する自己修復を`WifiAwarePlugin.kt`に実装。
3. **送信成功判定のレース** — チャンク送信の`await`完了前にネイティブの
   非同期失敗が届き、「フォールバック開始」と「sent via aware」が競合。
   `_pendingAware`に`inFlight/failedInFlight`を持たせ、in-flight中の失敗は
   同期側が引き取るようにした(`useTransport.ts`)。
4. **DM購読の沈黙死** — `subscribeMany`は自動再接続しないため5分ごとに
   張り直す(wrap idで重複排除)。sinceは常に「今−7日」で再計算。
5. **wifiAwareReadyの立つのが遅い** — ChatPageを開くまで立たず起動直後の
   flushがNostrに流れていた。App.vueがセッション開始した瞬間に立てる。
   加えて起動直後にNANがunavailableを返す実機事象(Xiaomi)に対し、
   リスナーを可用性チェックの前に無条件登録し、セッション開始を
   20秒×最大15回リトライ。
6. **BLE可視化の追加** — 広告(advertiseOk/Fail)・GATTサーバー
   (gattServerOpened/Fail・serverConn)を計装。Pixel側total=0(相手広告が
   見えない)/status=147(接続タイムアウト)の切り分け用。広告失敗時の
   自動再試行、2回目接続以降のautoConnect=true、watchdogでの広告/GATT
   サーバー復旧も追加。
7. **SQLite移行** — 会話・メッセージをPreferences(巨大JSON)から
   自作SQLiteプラグイン(`NativeDbPlugin.kt`+`db.ts`)へ。1件更新で履歴
   全体を書き換えていた線形悪化を解消。移行は2段階コミット
   (挿入→件数検証→フラグ確定→旧キー削除。検証失敗時は旧データ温存)。
   `conversations.ts`の店独自キー(`immunechat_conversations`/`msgs_`)も
   取り込み対象。バインド変数上限(999)対策として削除はJS側差分計算+
   900件チャンクのIN句。Web/DB失敗時はPreferencesに自動フォールバック。

**まだ未解決(次回ログで確定)**: Pixelのスキャンに相手広告が映らない
(total=0)問題がHyperOSの広告抑制なのか広告開始失敗なのか。今回の
advertise計装で切り分く。status=147もサーバー側serverConn有無で切り分く。

## 4. 過去に踏んだ地雷（同じ穴に落ちないための記録）

### 4.1 「死にコード」が2系統あった（2026-07-18発見）
`useWifiAware._attachListeners` はライブ経路では一度も呼ばれておらず、
その中のチャンク再組立・`onSendFailed`発火が死にコードでした。結果:
- 145B(日本語約48文字)超のメッセージは最初のチャンクだけ保存され残りは破棄
- WiFi Aware送信失敗→BLEフォールバックが一度も発火していなかった
  (App.vue側リスナーは「sendMessage()が処理する」というコメントと共にログのみ)

教訓: **リスナーがどこで登録され、どちらが実際に発火しているかを必ず確認する。**
コメントは実装と乖離することがある。

### 4.2 libsodium-wrappersのESM distはdefault exportのみ
`import * as sodium` や名前空間経由の `sodium.ready` は環境によりundefinedになり、
`await undefined` が沈黙で通過して後段の関数呼び出しで初めて落ちます。
`getSodium()` は `mod?.default ?? mod` の防御的interopにしてあります。

### 4.3 Math.random()によるメッセージID生成禁止
再送のたびにIDが変わり重複排除をすり抜けます。`mid` または
`送信元pubkey+ts` による安定IDを使うこと（`App.vue handleBleMessage`参照）。

### 4.4 Androidランダム化MACとBLEアドレス
crメッセージの送信元MACは送信可能なアドレスと一致しないことがあります。
`_sendToAllDevices` がpubkey→全既知アドレスを試すのはこのためです。

### 4.5 nostr-tools pool.publish()の戻り値の意味（2026-07-19）
返るPromiseは「resolve=リレーがOK(true)で受理／reject=OK(false)・接続失敗」。
**resolve値の文字列は理由であって、成功時は空文字列が正常**。
空やパターンで成否を判定してはいけない(resolve/rejectそのものが成否)。
これを取り違えて全メッセージが送信失敗扱いになった前科がある。

### 4.6 WiFi Aware PeerHandleは鮮度が命（2026-07-19）
同一ピアでもセッション再確立でPeerHandleは変わり、古いハンドルへ送ると
NAN層が失敗を返す。`peerHandles[peerId]`は**最後に受信/発見したものを
先頭**に保ち、`firstOrNull()`が常に最新を返すようにすること。末尾追記に
すると古いハンドルが永遠に優先され片方向不通になる。

### 4.7 SQLiteのバインド変数上限（2026-07-19）
既定999。`... IN (?,?,…)`や`NOT IN`で1000個以上のプレースホルダは
"too many SQL variables"で落ちる。削除対象はJS側で差分計算し900件ずつ
分割すること(`db.ts`の全量置き換えロジック参照)。

### 4.8 postDelayedラムダ内のthis（2026-07-19）
`AdvertiseCallback`内で`mainHandler.postDelayed { ... this ... }`と書くと
thisはRunnable/ラムダのレシーバを指しコールバックにならない。外側で
`val cb = this`と束縛してから使うこと。

## 5. 未対応事項（優先度順・次セッションへの引き継ぎ）

1. **実機E2E検証（最優先・§7の手順参照）** — 本改修は全て机上+Node単体テスト。
   特に「WiFi Aware全チャンク≤240B」「配達ACKが往復して送信済み→配達済みに
   なること」「Xiaomiでフィルタ付きスキャンがpeerFoundまで到達すること」。
2. **Keystore移行の実機確認** — 実装済み(storage.ts 2段階コミット)だが、
   実機で「既存アカウント→起動→移行ログ確認→再起動→ログイン維持」を
   確認するまでは安心しないこと。検証失敗時は平文のまま維持される設計
   なので鍵消失はしないはずだが、必ず事前にアカウントエクスポートを取る。
3. **fileOfferのUI承諾** — 現在はフォロー済みピアから自動承諾。
   将来はサイズ・ファイル名を見せて確認ダイアログにする。
4. **file_meta/acceptへの署名** — DataPathはPSK(会話鍵由来)+中身のE2EEで
   保護されるが、ハンドシェイクNAN msg自体は平文。offerのなりすましで
   無駄な接続を張らせるDoSは可能(実害は小さい)。
5. **Tor SOCKS実配線** — 設定UIは存在するが通信に未適用。
6. **SQLite移行** — Preferences(JSON)のままでは会話量増で性能限界。
7. **Blossomプロトコルでのメディア外部化** — Nostr鍵認証HTTPファイルサーバー。
8. **ANNOUNCE署名** — BLE announceのpubkey申告は無署名(なりすまし=
   ルーティング汚染は可能、E2EEにより盗聴・偽メッセージは不可)。

## 7.5 実機テスト手順（2026-07-19第3弾の受け入れ確認）
両端末を**同時に**新APKへ更新してから:
1. **Nostr往復** — 2台ともWiFi/BLE圏外(またはWiFi Awareオフ)にして、
   一方から送信 → 数秒で相手に届き**送信済み→配達済み**になること。
   旧: `relay response:(empty)`で全て保留中に落ちていた。ログに
   `relay OK`または`relay ACK OK`が出れば修正成功。
2. **staleハンドル自己修復** — WiFi Awareで数分間放置後に送信し、
   片方向だけ`code=unknown`が出ても`retrying via alternate handle`の後に
   届くこと(以前は一方向が永久に不通だった)。
3. **SQLite移行** — 更新後の初回起動ログに
   `Preferences→SQLite移行完了: 会話N件 / メッセージM件`が一度だけ出る。
   再起動しても会話履歴が残っていること。移行前に必ずエクスポート推奨。
4. **BLE死点の可視化** — Xiaomi↔Pixelが繋がらない場合、デバッグログの
   `chain:`/`advertiseOk`/`advertiseFail`/`serverConn`を確認。
   - Xiaomi側に`advertiseFail`が出る → HyperOSが広告を止めている(端末側の
     省電力/自動起動設定でImmuneChatを許可する必要)。
   - Xiaomi側に`advertiseOk`が出るのにPixelのscan total=0のまま → 電波/
     フィルタ側の問題。
   - Pixel側`serverConn`が出ないのにXiaomiがstatus=147 → 接続要求が
     サーバーに届いていない(広告/GATT公開の問題)。

## 7. 実機テスト手順（2026-07-18第2弾の受け入れ確認）
両端末を**同時に**新APKへ更新してから:
1. 双方向に短文(「テスト」)→ 相手に届き、送信側が数秒で**配達済み**になること
   (旧: ACKが返らず保留中/送信済み止まり)。
2. 日本語200文字超+絵文字 → 完全な本文で届くこと(チャンク分割の検証)。
3. 片方を機内モード→解除 → 保留メッセージが自動再送され二重表示されないこと。
4. 5MB画像添付(相互フォロー状態で) → fileOffer自動承諾→受信されること。
   デバッグログに `fileOffer accepted` / `fileReceived` が出る。
5. デバッグログで `chain:` イベント(scanResult→connecting→connected→mtu→
   servicesDiscovered→announceRead)を確認。途中で止まる場合はその段階が
   BLE死点(以前は完全に不可視だった)。
6. Xiaomi側で `scanHeartbeat` のtotalが増え続けること(旧: 8件で停止)。
7. 起動ログに `privkey migrated to Keystore` が一度だけ出て、再起動後も
   ログイン維持されること。

## 6. テスト環境
- Redmi 12 5G (XIG03): WiFi Aware対応確認済
- Pixel 6a: WiFi Aware対応確認済
- Headwolf Hpad5: WiFi Aware対応未確認
- TypeScript検証: `npx vue-tsc --noEmit` / `npm run build`
- Node単体検証(2026-07-18第2弾): チャンクv2プロパティテスト33件
  (全パケット≤255B保証・順不同再組立・NACK復旧)、暗号10件
  (E2EE往復・改竄検知・第三者復号不可・PSK対称性)。全て合格。
  実機E2Eは未実施 — §7の手順を必ず実施のこと。
  **旧バージョン端末との相互通信は仕様上不可能**(§2.4)。
