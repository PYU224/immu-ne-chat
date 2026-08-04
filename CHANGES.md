# CHANGES.md

## 2026-07-19 (第3弾) — 実機ログ由来のバグ修正 + SQLite化

第2弾を両端末に導入後の実機ログ4本と写真から特定した不具合を修正。
計装(bleDebug/chain:イベント)が効き死点が可視化できた。

### 送受信の不具合(実機で確認 → 修正)
- **Nostrリレー判定の致命的誤り(最重要)**: `pool.publish()`のPromiseは
  resolve=リレーがOK受理/reject=拒否で、resolve値の理由文字列は成功時に
  空が正常。**空文字列を失敗扱い**していたため、届いているのに全滅と
  誤判定し全メッセージを保留中に落としていた。ログの
  `relay response:(empty)`×N→`all relays failed`は全てこの誤判定。
  → resolve/rejectそのもので成否判定するよう修正。
- **WiFi Aware staleハンドル**: 古いPeerHandleが先頭に残り`firstOrNull()`で
  選ばれ続け片方向送信が全滅(`code=unknown`連発)。受信/再発見ハンドルを
  先頭登録し、失敗時は退避して別ハンドルで自動再送する自己修復を追加。
- **送信成功判定のレース**: チャンク送信のawait完了前に非同期失敗が届き
  「フォールバック開始」と「sent via aware」が競合。in-flightフラグで
  同期側が失敗を引き取るようにした。
- **DM購読の沈黙死**: subscribeManyは自動再接続しないため5分ごとに再購読
  (wrap idで重複排除)。sinceは常に今−7日で再計算。
- **wifiAwareReadyが遅い/起動直後unavailable**: セッション開始時に即時
  wifiAwareReadyを立て、リスナーを可用性チェック前に無条件登録、
  unavailable時は20秒×15回リトライ(Xiaomiで起動直後だけNANが
  unavailableを返す事象への対策)。
- **i18nキー欠落**: `chat.transport_wifiaware`が無く生キーが画面表示されて
  いた(写真で確認)。ja/enに追加。
- **死んだデフォルトリレー**: 旧デフォルトのまま保存された設定を新リスト
  (primal/0xchat等)へ自動置換(手動編集済みには触らない)。

### BLE可視化と自己回復(ネイティブ・要ビルド)
- 広告(advertiseOk/Fail)・GATTサーバー(gattServerOpened/Fail・serverConn)を
  計装。Pixel側total=0/status=147の切り分け用。
- 広告失敗時の自動再試行、watchdogでの広告/GATTサーバー復旧、
  2回目接続以降のautoConnect=true。

### SQLite化
- 会話・メッセージの保存をPreferences(巨大JSON)から自作SQLiteプラグイン
  (`NativeDbPlugin.kt` + `src/services/db.ts`)へ移行。1件更新で履歴全体を
  書き換えていた線形悪化を解消。
- 移行は2段階コミット(挿入→件数検証→フラグ確定→旧キー削除。検証失敗時は
  旧データ温存でデータ消失を防止)。storage.tsの`conversations`/`messages:`と
  conversations.ts店独自の`immunechat_conversations`/`msgs_`の両系統を取り込み。
- バインド変数上限(999)対策として全量置き換えの削除はJS側で差分計算し
  900件ずつIN句で実行。Web/DB初期化失敗時はPreferencesに自動フォールバック。

### 検証
- `npx vue-tsc --noEmit` / `npm run build` 通過。
- テスト64件合格: チャンクv2 33件・SQLiteロジック(実sqlite3) 16件・
  リレー判定 5件・暗号/PSK 10件。
- Kotlinはビルド環境なしのため**実機ビルド+HANDOFF §7.5の受け入れ手順必須**。


## 2026-07-18 (第2弾) — 全面書き換え: 確実に動く送信経路 (後方互換なし)

**背景**: 第1弾(E2EE導入)を両端末に導入後、全メッセージ送信が失敗。
デバッグログ解析で3経路同時全滅を確認:
WiFi Aware=チャンク外装込みで255B超過(`Payload 294B exceeds NAN 255B limit`)、
BLE=HyperOSによるスキャン絞殺+announce連鎖不達でアドレス未登録、
Nostr=デフォルトリレー全死。加えてflushPendingQueueの二重実行・
暗号化なし生送信・失敗の握り潰し(「not owned」)による送信済み誤表示。

### プロトコル (互換なし・全端末同時更新必須)
- **awareチャンクv2** (`useWifiAware.ts`全面書き換え): 短縮外装
  `{"m","i","t","s"(chunk0のみ),"c"}` + content量を「240B−実測外装」で動的計算。
  255B超過が構造的に不可能(プロパティテスト33件で最大238Bを確認)。
  欠損チャンクNACK再要求(2.5秒/1回)+送信済みチャンク60秒キャッシュ。
- **BLEプロトコルv3** (`bleMessaging.ts`全面書き換え):
  `{v:3,t,c(sealed必須),mid}`。復号失敗=破棄(認証を兼ねる)。
  dn/h平文送信を廃止しcrのメタはsealed内へ(メタデータ漏洩対策)。
  `bleEncryption.ts`(旧NIP-04)削除。
- **統一暗号化ACK**: ネイティブ平文MSG_ACK(配達偽装可能)を廃止。
  aware=内包`{type:'ack'}`/BLE=`t:'ack'`のNIP-44暗号化ACKに統一。
  受信側は**重複メッセージにも再ACK**(初回ACK喪失→永久保留を防止)。

### 送信経路の一本化 (`useTransport.ts`全面書き換え)
- `transportSend()`が唯一の送信入口(seal1回→aware→BLE→Nostr)。
  `conversations.ts`のflushPendingQueue/retryAckWaiting/取り消し通知も同経路化
  (旧: 生WifiAware.sendMessage直呼び=暗号化なし・チャンクなし)。
- aware送信中の追跡をモジュール単一所有化 →「所有者不明の失敗無視→
  送信済み誤表示」が構造的に消滅。非同期失敗はBLE→Nostr→markSendFailedへ。
- flushPendingQueueの多重実行ガード(二重送信の修正)。
  App.vue peerDiscoveredの直呼びも削除。
- sessionTerminated復旧でPublishに加え**Subscribeも再起動**。
- Nostrデフォルトリレー入れ替え(damus/nos.lol/primal/0xchat/nostr.mom)。

### ネイティブ (要Android Studioビルド)
- `MeshProtocol.kt`: ChunkAssemblerの**リモートNPEクラッシュDoS修正**
  (idx/total検証・64chunks/32groups/512KB上限)、TTLクランプ(0..8)。
- `BleMeshService.kt`: **フィルタ付きスキャンへ転換+3分毎定期再起動**
  (HyperOS対策、§2.6)、接続リトライ(status=133対策・最大3回バックオフ)、
  `bleDebug`イベント(scan→connect→mtu→services→announceReadの死点可視化)、
  ネイティブACK送信削除、通知は`t=='msg'`のみ(cr/sync/ackでの誤通知修正)。
- `WifiAwarePlugin.kt`: 受信セッションの正しいハンドル登録
  ("Peer not found in session"対策)、**ファイル転送を完全実装**
  (file_meta→file_accept→Responder/Initiator DataPath→TCP。
  旧実装は受信側接続処理が存在せず一度も動作していなかった)、
  20MB上限(OOM DoS修正)、file_meta安全構築(JSONぶった切り修正)、
  固定PSK廃止→NIP-44会話鍵由来ペア固有PSK、リンクローカル外接続拒否。
- **`SecureKeyPlugin.kt`新規**: Android Keystore(AES-256-GCM)で秘密鍵保護。
  `storage.ts`が2段階コミット移行(書込→読戻し検証→平文削除。
  検証失敗時は平文維持=鍵消失防止)。

### 検証
- `npx vue-tsc --noEmit` / `npm run build` 通過。
- チャンクv2: 33テスト合格(≤255B保証・順不同再組立・重複/不正拒否・
  UTF-8境界・NACK復旧)。
- 暗号: 10テスト合格(nip44/ENCv2L往復・改竄検知・第三者復号不可・
  PSK対称性/ペア固有性)。
- Kotlinはビルド環境なしのため**実機ビルド+HANDOFF §7の受け入れ手順必須**。


## 2026-07-18 — セキュリティ全面改良 + WiFi Aware配線修正

TypeScript側で検証可能な範囲の全面改良。実機検証が必要な項目
（秘密鍵Keystore移行・Kotlin側変更）は意図的に未着手（`HANDOFF.md` §5）。

### セキュリティ修正

1. **XSS修正（最重要）** — `ChatPage.vue`
   受信メッセージのMarkdown(`marked.parse`出力)と添付メタデータ(uri/name)を
   無サニタイズで`v-html`に渡していたため、`<img onerror=...>`等を含む
   メッセージを受信するだけでWebView内で任意JSが実行可能だった
   （Capacitor Preferences経由で**秘密鍵の窃取まで可能**）。
   → DOMPurify導入。全HTML出力を`sanitizeHtml()`で浄化、添付は
   `escapeHtml()`+URIスキーム検証(`data:image|video` / `http(s)`のみ)。
   inline styleはCSSクラスに移設（`FORBID_ATTR: ['style']`のため）。

2. **トランスポートE2EE統一（NIP-44 v2）** — 新規 `src/services/transportCrypto.ts`
   - WiFi Awareのテキストは**平文**だった → `useTransport`送信前に暗号化、
     `App.vue`受信後に復号。復号成功=会話鍵保持者の認証（`_src`申告値を信用しない）
   - BLEはNIP-04(AES-CBC・認証なし・非推奨) → NIP-44に移行
     （`encv: 2`フラグ。旧形式は受信互換のみ、`bleEncryption.ts`は
     レガシー復号専用に縮小）
   - 65,535B超のペイロードはsecretbox本体暗号+NIP-44鍵ラップの
     ハイブリッド(`ENCv2L:`)に自動切替（添付ファイル対応）
   - **fail-closed**: 暗号化失敗・鍵未設定時は平文フォールバックせず送信中止
   - 端末間同期(`sendRawMessage`)も暗号化（連絡先メタデータ保護）
   - WiFi Aware ACKも暗号化（会話鍵を持たない第三者による配達偽装防止）

3. **OGPのIPリーク対策** — `ChatPage.vue`
   受信メッセージ内URLの自動プレビュー取得は、URLを送るだけで受信者の
   IPと開封タイミングが第三者サーバーに漏れる。
   → 自分の送信メッセージのみ自動取得、受信メッセージは
   「🔗 リンクプレビューを表示」チップのタップ時のみ取得。

4. **ProfilePage `renderBio` 属性インジェクション修正** — 引用符エスケープ追加。

5. **Tor設定の実態表示** — `SettingsPage.vue`に「現バージョンでは通信に
   未適用。OrbotのVPNモード必須」の注記を追加（機能があるように見えて
   実際は保護されていない状態の解消）。

### バグ修正

6. **WiFi Awareチャンク再組立の配線修正**（145B超メッセージの破損）
   ライブ受信経路(App.vueの`messageReceived`リスナー)は単一チャンクの
   contentを全文として扱っており、日本語約48文字超のメッセージは最初の
   チャンクのみ保存・残りは重複扱いで破棄されていた（composable内の
   再組立コードはリスナー未登録で死にコード）。
   → 再組立をモジュールレベル`ingestAwarePacket()`に昇格し、
   App.vue・composable両経路が同一バッファを共有。

7. **WiFi Aware→BLEフォールバックの配線修正**
   `useTransport.setOnSendFailed`のコールバックは一度も発火していなかった
   （発火元リスナーが未登録）。
   → モジュールレベルのレジストリ(`registerAwareSendFailed`/
   `notifyAwareSendFailed`)経由でApp.vueのライブリスナーから確実に通知。
   複数インスタンス対応として、pendingを保持するインスタンスのみが
   フォールバック・失敗判定を行う所有権チェックを追加。

8. **libsodium interop修正** — `crypto.ts getSodium()`
   libsodium-wrappersのESM distはdefault exportのみで、名前空間経由だと
   `sodium.ready`/`randombytes_buf`がundefinedになり得た。
   `mod?.default ?? mod`の防御的interopに変更（secretbox系全関数に影響）。

9. **seenMids無制限成長の修正** — `useWifiAware.ts`/`useTransport.ts`を
   512件LRU化（ネイティブ側MeshProtocolと同一上限）。

### 機能・その他

10. PeerProfilePageの公開鍵コピー実装（`@capacitor/clipboard`、TODO解消）
11. `.gitignore`整備（`android/.idea/`・`*.bak`・pluginビルド成果物）、
    迷い込んでいた`App.vue.bak`等を削除
12. README.mdを実装に合わせ全面更新（NIP-17移行済・WiFi Aware・
    自作プラグイン・セキュリティ節を反映）
13. `HANDOFF.md`新設 — 設計判断の背景と「変更前の確認」ルール

### 検証

- `npx vue-tsc --noEmit` : PASS
- `npm run build`（Vite本番ビルド） : PASS
- transportCrypto単体テスト（Node、esbuildバンドル）: 6/6 PASS
  - T1 小容量NIP-44往復 / T2 270KBハイブリッド往復 / T3 改竄検知
  - T4 第三者復号拒否 / T5 旧形式パススルー / T6 鍵未設定fail-closed
- 実機E2E: **未実施**（次回実機での優先確認項目は`HANDOFF.md` §6）

### 互換性

旧バージョンとの混在期間中: 新→旧は**届かない**（旧側は`ENCv2`を平文として
表示しようとして意味不明な文字列になる）。旧→新は受理される（警告ログ付き）。
**両テスト端末を同時に更新すること。**
