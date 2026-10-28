# HANDOFF.md — Immu(ne)Chat 開発引き継ぎ

最終更新: 2026-09-02

現行リリース候補: **0.1.0-alpha.1**（Android `versionCode 2`）
基準: `main`（2026-08-25以降のBLE経路・エンジン修正とCI拡張を反映）

---

## 0. このドキュメントの使い方

### 0.1 三つの層に分かれている

| 章 | 内容 | 変更するとき |
|---|---|---|
| §2 **不変条件** | 破れたら壊れる約束。テストで守っている | 破る変更をするなら、まずテストを直し、理由を書く |
| §3 **設計判断** | なぜこの構造なのか。実機での失敗が根拠 | 該当節を読んでから。作者(PYU)に一文で意図を伝える |
| §4 **数値パラメータ** | 実測由来の定数 | **コードが正**。この表はコードの写し |

### 0.2 数値の正はコードにある

§4 の表は**コードの写し**です。食い違っていたらコードが正しいと考えてください。

過去にこの表は4項目すべてがコードとずれていました（`AWARE_MAX_SEALED_BYTES` が
24,000 と書かれていたが実際は 256）。その結果、調査する人が
「長文がTCP経路に落ちるはずがない」と誤読し、実在する不具合を素通りしました。
**古いドキュメントは、無い状態より危険です。**

値を変えたら、**同じコミットでこの表も直してください。**

### 0.3 記述が無い＝安全、ではない

このドキュメントはトランスポート層の記述が異常に厚くなっています。
その結果、**検証の注意もトランスポート層に吸われ、記述の無い領域は
一度も見られない**という偏りが生まれました。

2026-08-14 に見つかったフォロー永続化の不具合（`_saveContacts` が正本を
保存していない、`block()` が computed を書き換えている）は、
どちらも10分見れば気づくレベルのものです。**ここに書かれていないだけでした。**

新しい領域に触るときは、まず「この領域の不変条件は何か」を §2 に足してください。

### 0.4 変更前に確認してほしいこと

以下に該当する変更は、内容と影響範囲を一文でよいので作者に提示してください。

- §2 の不変条件を破る
- §4 の数値を変える
- セッション管理・リスナー登録の場所を移す（App.vue ↔ composable 間）
- 「死にコードに見える」ものを削除する
- 暗号化・重複排除・再送まわりを「整理」する

リファクタリングの善意が、実機でしか再現しない不具合を復活させた前例が
複数あります（§5）。**動いている理由が分からないコードは、分かるまで触らないでください。**

ただしこれは「動いていない理由も調べない」という意味ではありません。
過去にこの原則が横滑りして、壊れている箇所まで保護されていました。

---

## 0.5 2026-09-02 現行ベースライン

この節は、2026年8月25〜31日の実機ログ、署名済みRelease工程、現行`main`を反映した
現在の入口です。古い調査記録と矛盾する場合は、この節、コード、自動テストの順で
確認してください。

- **配布状態**: 0.1.0-alpha.1はオニオンケット11で最初の公開試験を行った
  実験的プレリリース。イベント終了後も一般的な開発版として継続する。
  Pull RequestではDebug／unsigned Release APKを組み立て、`Signed Android release`
  は登録済み鍵による署名済みAPKとSHA-256を生成する。2026-08-31にmanual
  dry-run成功。対応する`v*`タグではGitHub Releaseを自動作成する。
  ストア配布は未開始。
- **実機確認**: 2026-08-28、Pixel 6a (Android 17) と
  Xiaomi XIG03 (Android 15) のBLE-onlyで、双方向短文、配送ACK、起動後の
  自動探索、片方の再起動後の再発見、画面消灯後の再接続・受信を確認。
- **BLE所有権**: GATT server、advertiser、scannerをプロセス内の単一
  `BleMeshService`が所有する。古いWebView／Plugin実体の`stop()`が
  現在の所有者を停止してはならない。
- **BLE READY境界**: announce readだけではREADYにしない。
  CCCD descriptor writeが`GATT_SUCCESS`で完了した後にだけ
  `peerReadyPublished`を出す。送信経路は`readyClientAddresses`に
  含まれるGATTクライアント接続だけ。
- **探索**: 起動直後は10秒の`DISCOVERY_BURST`、その後は
  `LOW_POWER`＋5秒のreport delay。接続喪失時だけ15→30→60→120秒の
  バックオフで短い高速探索へ戻し、READYが45秒安定すると初期化する。
- **ACK**: 即時送信できない配送ACKは最大5分保持し、
  2→5→10→30→60秒で再試行する。相手がREADYになった時も即時再試行する。
- **TransportPolicy**: 設定を起動時の最初に確定し、許可されていない
  BLE／WiFi Aware／Nostrの開始・送信・受信を`guard()`で拒否する。
- **画面復元**: WebView再生成後はネイティブのREADYピア一覧を取得し直す。
  LOW_POWERスキャンの次回通知だけを待たない。
- **CI**: Node.js 24／JDK 21を使用する。`transport-core.yml`はPull Request、
  `main`／`review-chatgpt`へのpush、手動実行で、JS回帰テスト、Kotlin純ロジック、
  型検査、Webビルド、Capacitor同期、Android Debug／unsigned Release APKビルドを行う。
  `signed-release.yml`はrelease environmentのSecretsを使い、署名検証、APK、
  SHA-256、タグ連動GitHub Releaseを扱う。
- **利用者報告**: アプリ版、端末、Android版、通信モード、発生時刻と
  タイムゾーン、再現手順を必須情報とする。ログには公開鍵や通信識別子が
  含まれ得るため、秘密鍵と不要な個人情報を除いてから共有する。

配布説明は [RELEASE_NOTES.md](RELEASE_NOTES.md)、利用者向け変更履歴は
[CHANGELOG.md](CHANGELOG.md)、現在の作業順は [ROADMAP.md](ROADMAP.md) と
[GitHub Issues](https://github.com/PYU224/immu-ne-chat/issues) を参照してください。
利用者向け方針は [SUPPORT.md](SUPPORT.md)、[PRIVACY.md](PRIVACY.md)、
[SECURITY.md](SECURITY.md) に分離しています。

## 1. 全体構成

| 層 | ファイル | 役割 |
|---|---|---|
| UI | `src/pages/chat/ChatPage.vue` | 会話画面。Markdown描画(DOMPurify)・OGP・添付 |
| UI | `src/pages/discovery/DiscoveryPage.vue` | 近傍探索・接続リクエスト送信 |
| 送信戦略 | `src/composables/useTransport.ts` | WiFi Aware → BLE → Nostr のフォールバック。**送信の唯一の入口** |
| 経路制御 | `src/services/transportPolicy.ts` / `transportPolicyRules.ts` | 起動時モード確定・経路ごとの開始/送受信guard |
| WiFi Aware | `src/composables/useWifiAware.ts` | NANチャンク分割/再組立・送信失敗通知 |
| BLE | `src/services/bleMessaging.ts` | BLEプロトコルv3のペイロード組み立て |
| BLE | `src/services/bleService.ts` | ネイティブBLEのラッパ・ピア表・アドレス解決 |
| Nostr | `src/services/nostrService.ts` | NIP-17 DM・geohash探索・プロフィール |
| E2EE | `src/services/transportCrypto.ts` | 全経路共通のNIP-44層 |
| 配達保証 | `src/stores/conversations.ts` | 会話・保留キュー・ACK待ち再送・フォロー/ブロック |
| 永続化 | `src/services/storage.ts` → `src/services/db.ts` | SQLite。Web/失敗時はPreferences |
| ネイティブ | `ble-mesh-plugin/` | BLEメッシュ(GATT) |
| ネイティブ | `android/.../WifiAwarePlugin.kt` | NAN・DataPath・ファイル転送 |
| テスト | `tests/social/` | フォロー/ブロックの永続化・LWW同期 |
| テスト | `tests/ble/` | BLE 1パケット予算 |
| テスト | `tests/aware/` | WiFi Aware のチャンク数 |
| テスト | `tests/kotlin/` | MeshProtocol の純ロジック（JVMで実行） |
| テスト | `tests/transport-policy/` | 経路固定ルールとモード正規化 |
| CI | `.github/workflows/transport-core.yml` | 全回帰テスト・Web/Androidビルド・Debug APK保存 |

### 1.1 データの流れ（送信）

```
ChatPage / DiscoveryPage
   ↓
transportSend()                          ← ここが唯一の入口
   ↓ sealForPeer() で1回だけ暗号化
   ├─ ① WiFi Aware follow-up  (sealed ≤ 256B)
   ├─ ② WiFi Aware TCP DataPath (sealed > 256B)   ← §2.2 の問題あり
   ├─ ③ BLE GATT              (アドレス既知)      ← §2.1 の制約あり
   └─ ④ Nostr                 (リレー)
```

---

## 2. 不変条件

### I-9. 受信ファイル削除と送信中止（alpha.26）

- 受信ファイル削除は `ReceivedFileStorage` の専用領域・完成済みファイルだけ。受信IOとの共通ロックと確認時snapshotを必須とする。
- 削除済み添付の表示を、遅延した完了イベントで復活させない。起動・イベント取込時に実体の不在を照合する。
- 中止したテキストと履歴のないOutbox行を送信しない。会話削除後の遅延callbackで会話を作らない。
- 会話の全量保存は直列化し、古い書き込みで中止状態を上書きしない。送出済みデータの回収は保証しない。
- 検証: `tests/social/management.test.mjs`、Nostr lookup中止テスト、`ReceivedFileStorageTest.kt`。
- 詳細: `docs/STORAGE_OUTBOX_ALPHA26_JA.md`。


破れたら壊れる約束です。可能なものはテストで守っています。

### I-1. BLEの1パケット予算 ✅テストあり

> **日常的な長さのメッセージ（日本語20文字程度まで）は、
> BLEの単発GATT書き込み(509B)に収まらなければならない。**

- 監視: `tests/ble/wire.test.mjs`
- 現在の上限: **日本語21文字**

**なぜ「収まらなければならない」のか**: チャンク経路は実機(2026-08-14)で
**一度も成功していません**。収まらない＝送れない、と等価です。

**破ったときの症状**: ログに `wire=NNNB ... CHUNKED` が出ます。
単発経路は4〜20msで完了します。

> 2026-08-16の変更で `writeMessageToGatt` の3回リトライ（`150+300+450`）が
> 廃止され、`onCharacteristicWrite` を待つ方式になりました。
> **「約900msがチャンク経路の指紋」という以前の判定基準は使えません。**
> 現在は `wire=` のログ、または `chain:writeAcked` の有無で判断してください。

### I-2. 通常テキストは重い経路を使わない ⚠️テストなし

> **通常のテキストメッセージは、WiFi Aware の TCP DataPath 経路
> （`sendFile` / ファイル転送ハンドシェイク）を使ってはならない。**

あの経路はピア単位ロック(TTL 150秒)・3-way handshake・45秒タイムアウトを伴う
重い経路で、テキスト1通に払うコストではありません。

**現状これは破れています。** `AWARE_MAX_SEALED_BYTES = 256` により、
**日本語33文字を超える通常テキストがファイル転送経路に落ちています。**
これが「届くが大きなタイムラグがある」の主因と推定されます（§7-A）。

### I-3. フォロー/ブロック状態の永続化 ✅テストあり

> **`followTimestamps` / `blockTimestamps`（正本）を保存すること。
> 派生ビューである `followList` / `blockList` から書き出してはならない。**

- 監視: `tests/social/social.test.mjs`

派生ビューは正値のみを含むため、解除を表す負値が保存されません。また再起動の
たびに時刻が振り直され、LWW同期で「後に起動した端末が常に勝つ」状態になります。

同じ理由で、**`followList` / `blockList` に対して `.delete()` や `.add()` を
呼んではいけません。** computed が返す一時的な Set を書き換えるだけで、
次の再計算で元に戻ります。エラーも警告も出ません。

### I-4. WiFi Aware のチャンク数 ✅テストあり

> **日常的な長さのメッセージと配達ACKは、
> WiFi Aware follow-up の1チャンクで送れなければならない。**

- 監視: `tests/aware/chunks.test.mjs`
- 現在の上限: **日本語21文字**

**なぜチャンク数が決定的なのか**: NANのfollow-upは1メッセージあたり
**ネイティブのコールバックが返るまで実測2.6〜5.8秒**かかります。
discovery windowに同期する仕様で、アプリ側からは短縮できません。
`INTER_CHUNK_DELAY_MS`（35ms）は所要時間にほとんど寄与しません。

| チャンク数 | 所要時間（実測） |
|---|---|
| 1 | 約3〜6秒 |
| 2 | 約14〜17秒 |

**破ったときの症状**: 送受信が1通あたり15秒近くかかります。
ACKも遅れるため送信側のOutboxが再送を始め、重複受信 → 再ACK と悪化します。

**ただし容量稼ぎのために `s`(送信者ヒント)を省いてはいけません**（§5.12）。
省くと `unresolved peerId — dropping message` で受信が壊れます。
容量は「単一チャンクでは `i`/`t` を省く」「`s` を先頭8hexに切り詰める」で稼ぎます。

### I-5. fail-closed 暗号化 ⚠️テストなし

> **`transportCrypto.sealForPeer` は鍵未設定・暗号化失敗時に例外を投げる。
> 呼び出し側は送信を中止すること。「とりあえず平文で送る」フォールバックを
> 追加してはいけない。**

対になる `openFromPeer` も fail-closed です。新しい受信経路を追加した人が
`isSealed()` を書き忘れても、平文が素通りせず例外で落ちます。

### I-6. 送信経路は一本 ⚠️テストなし

> **メッセージ送信は `transportSend()` のみ。
> `WifiAware.sendMessage` や `bleMessaging` を直接呼んではいけない。**

過去に3系統に分裂し、暗号化なしの生送信・失敗の握り潰し（「所有者不明」による
誤った送信済み表示）が発生しました（§5.2）。

### I-7. BLE送信経路はREADYなGATTクライアントだけ

> **受信用GATTサーバーで観測したアドレス、接続途中のアドレス、切断済みの
> ランダムMACを送信経路として公開してはならない。**

ネイティブの`readyClientAddresses`とJSの`getConnectedPeers()`を正とし、
`useTransport`は非READYアドレスを能力マップからも除去します。
READYはCCCD descriptor write成功後です。announce read直後ではありません。

### I-8. TransportPolicy確定前に通信を開始しない ✅ルールテストあり

> **起動時に保存済みモードを読み、`transportPolicy.configure()`を完了してから
> BLE／WiFi Aware／Nostrを初期化する。**

BLE-onlyでNostr探索が一瞬動く状態は、プライバシー設定違反です。
各経路の入口でも`guard()`を残し、起動順序だけに依存しないでください。

---

## 3. 設計判断（変更前に理由を確認）

### 3.1 WiFi Aware のセッション管理は App.vue、送信戦略は useTransport

`startPublish/startSubscribe` と `messageReceived` 等の**ライブリスナーは
App.vue が生プラグインを直接操作**しています。`useWifiAware` 側にも同種の
登録コード(`_attachListeners`)がありますが、**ライブ経路は App.vue です**。

- 理由: セッションはアプリ全体で1つ。ページ遷移で生成/破棄される composable
  インスタンスに持たせると、画面遷移のたびにセッションが落ちる。
- そのため、チャンク再組立(`ingestAwarePacket`)・チャンク送信
  (`sendChunkedAwareMessage`)・失敗通知(`registerAwareSendFailed` /
  `notifyAwareSendFailed`)を**モジュールレベル**に昇格し、両方から同じ状態を
  共有しています。

**やってはいけないこと**: 「App.vue のリスナーを useWifiAware に統合して
すっきりさせる」。過去にこれで再組立とBLEフォールバックが沈黙の死にコードに
なりました（§5.1）。

**ただし現状は責務が二重化しています**: `ChatPage.onMounted` が毎回
`transport.initTransport()` を呼び、その中で `wifiAwareReady` を上書きします。
画面遷移のたびに可用性判定が走るため、Xiaomi の「起動直後だけ NAN が
unavailable を返す」事象と噛み合うと aware 経路が黙って無効化されえます。
**未修正の課題です**（§7-C）。

### 3.2 BLEのアドレス解決は必ず lastSeen 最新順

Android の BLE ランダムMACは頻繁にローテートします。同一 pubkey に対して
**死んだアドレスと生きているアドレスが同時に peerMap に存在します。**

実機ログ(2026-08-14)では Pixel が Xiaomi を3アドレスで保持しており、
挿入順の先頭（＝最も古い）を選んで7回連続で失敗していました。

`bleService.getDeviceAddressByPubkey()` /
`getAllDeviceAddressesByPubkey()` は lastSeen 降順を返します。
**送信先の選択をここ以外に書かないでください。**
過去に `useTransport._resolveBleAddress` だけが直され、
接続リクエスト経路(DiscoveryPage)に修正が適用されていませんでした。

### 3.3 BLEプロトコル v3 と MeshMessage の関係

```
MeshMessage (ネイティブ)  { msgId, ttl, type, srcPubkey, dstPubkey, payload }
   payload = BlePayload の JSON文字列        ← 2026-08-15にbase64をやめた
BlePayload  { v:3, t, c, mid? }
   c = ENCv2/ENCv2L sealed (必須)
```

- 復号成功 = 会話鍵保持者であることの**認証を兼ねます**。
  `srcPubkey` の申告値を信用してはいけません。
- `payload` は以前 base64 でした。**base64のアルファベットに `{` は
  含まれない**ので、受信側は先頭1文字で新旧を判別できます。旧形式の受理は
  残してありますが、送信は常に新形式です。
- ネイティブの `isChatMessagePayload()` も両形式に対応させる必要があります
  （通知判定に使われるため）。

### 3.4 添付ファイルの経路

添付は `__IMG__` / `__FILE__` プレフィックス + base64 data URI をメッセージ本文
として送ります。大容量は NIP-44 の 65,535B 制限を超えるため、`transportCrypto`
がハイブリッド方式(`ENCv2L:`)に自動切替します。

`AWARE_MAX_SEALED_BYTES` 超の seal 結果は、相手が WiFi Aware 発見済みなら
`WifiAware.sendFile`(TCP DataPath) → 失敗時 BLE/Nostr。
フォロー外からの fileOffer は受けません（会話成立済みなら受けます）。

### 3.5 WiFi Aware DataPath の役割分担

- 送信側 = **Responder**（ServerSocket + `setPort` 付き specifier）
- 受信側 = **Initiator**（ポートなし specifier → `onCapabilitiesChanged` の
  `WifiAwareNetworkInfo` から peerIpv6+port を取得して接続）

3-way handshake で順序を保証しています:
`file_meta` → `file_accept` → **`file_ready`** → requestNetwork。
Initiator が先に要求を出すと、Responder が居ないまま無応答でタイムアウトします。

PSK は JS層(`getAwarePsk`)が NIP-44 会話鍵から導出するペア固有値です。
ServerSocket は全インターフェースにバインドされるため、accept 側で
リンクローカルIPv6以外を拒否しています。API 29+ 必須。

### 3.6 BLEスキャンは「起動時バースト + 低電力 + 喪失時だけ再探索」

サービスUUIDフィルタは維持します。現在の状態機械は次の通りです。

1. 起動直後は`DISCOVERY_BURST`（LOW_LATENCY）を10秒間実行
2. その後は`LOW_POWER`へ移行し、5秒のreport delayで結果をまとめる
3. 接続喪失・初回接続失敗時だけ探索バーストを予約
4. 再探索間隔は15→30→60→120秒まで増加
5. READY接続が45秒安定したらバックオフを15秒へ戻す

Android 9+のスキャン開始頻度制限を避けるため、開始間隔は最低5秒です。
LOW_POWER中は無線で発見済みでも画面反映が数秒遅れる場合があるため、
WebView再生成時は`getConnectedPeers()`で既存READYピアを復元します。

**やってはいけないこと**: 切断のたびに無条件でLOW_LATENCYを再開する、
サービスUUIDフィルタを外す、画面復帰時にネイティブの既存ピアを捨てる。
混雑環境ではスキャン頻度制限とGATT接続嵐を誘発します。

### 3.7 後方互換は原則として持たない

テスト段階で利用者が作者のみのため、旧形式の受信互換は基本的に削除しています。

- BLE: `v:3` かつ `c` が sealed(ENCv2) でないパケットは全type破棄
- WiFi Aware: v2チャンク形式(`m/i/t/s/c`)以外・非sealedは破棄

**含意: 全端末を同時に更新すること。** 新旧混在では通信できません（意図した挙動）。

例外は `MeshMessage.payload` の base64 有無だけで、これは判別が1文字で確実な
うえ、片側だけ更新された端末からの受信を黙って落とさないためです。

---

## 4. 数値パラメータ（コードの写し・2026-08-29時点）

### 4.1 BLE

| 定数 | 値 | 場所 | 理由 |
|---|---|---|---|
| `BLE_SINGLE_PACKET_LIMIT` | 509 | `bleMessaging.ts` | ネイティブ`writeMessageToGatt`の単発上限。超えるとチャンク経路（＝現状届かない） |
| `BLE_PROTOCOL_VERSION` | 3 | `bleMessaging.ts` | |
| `CHUNK_DATA_BYTES` | 318 | `BleMeshService.kt` | `floor((509-85)/4)*3`。base64+JSONヘッダ込みで509に収める |
| 書き込み完了待ち | `onCharacteristicWrite` を最大5秒 | `BleMeshService.kt` | 2026-08-16にリトライ方式から変更。GATT接続単位で直列化 |

| ChunkAssembler上限 | 64chunks / 32groups / 512KB | `MeshProtocol.kt` | 不正パケットによるメモリ枯渇防止 |
| GATT接続試行 | 最大2回・2回目は5秒後かつ autoConnect=true | `BleMeshService.kt` | announce未取得・status=133等への対処 |
| `BLE_ADDRESS_TTL_MS` | 90,000 | `useTransport.ts` | 能力マップ上のBLEアドレス有効期限 |
| `MAX_BLE_FANOUT` | 2 | `useTransport.ts` | 同一pubkeyへ同時に送るREADYアドレス数 |
| 起動時探索バースト | 10,000ms | `BleMeshService.kt` | 起動直後だけLOW_LATENCY |
| LOW_POWER report delay | 5,000ms | `BleMeshService.kt` | 結果をまとめて通知 |
| 接続喪失時の探索バックオフ | 15→30→60→120秒 | `BleMeshService.kt` | 接続喪失のたびのスキャン嵐を防止 |
| 安定接続リセット | 45,000ms | `BleMeshService.kt` | READYが継続した時だけバックオフ初期化 |
| GATT失敗後のアドレス冷却 | 15→30→60→120秒 | `BleMeshService.kt` | 同じ死んだランダムMACへの連続接続を防止 |

### 4.2 WiFi Aware (NAN)

| 定数 | 値 | 場所 | 理由 |
|---|---|---|---|
| `NAN_BUDGET_BYTES` | **248** | `useWifiAware.ts` | NAN実効上限255Bへの安全予算。2026-08-17に240→248。チャンク0の容量が122B→201Bになり、日本語21文字までが1チャンクで送れる |
| `MAX_CHUNKS` | 160 | `useWifiAware.ts` | 受信互換用の上限 |
| `MAX_DATA_FOLLOWUP_CHUNKS` | **2** | `useWifiAware.ts` | follow-upを制御面専用にする。**I-2 が破れている原因のひとつ** |
| `MAX_CONTROL_FOLLOWUP_CHUNKS` | 4 | `useWifiAware.ts` | |
| `INTER_CHUNK_DELAY_MS` | **35** | `useWifiAware.ts` | 10msでは7割欠落(2026-08-08実測) |
| `CHUNK_BURST_SIZE` / `PAUSE` | 8 / 150ms | `useWifiAware.ts` | 一定間隔で送り続けるとキューが徐々に埋まる |
| `NACK_AFTER_MS` | **15,000** | `useWifiAware.ts` | 欠損チャンクの再要求 |
| `CHUNK_TIMEOUT_MS` | 60,000 | `useWifiAware.ts` | 受信バッファのタイムアウト |
| `SENT_CACHE_MAX` / `TTL` | 32 / **180,000** | `useWifiAware.ts` | NACK応答用キャッシュ。2026-08-17に60秒→180秒。NACKの到達が送信から124秒後になり `not in cache` で復旧できなかった |
| `AWARE_MAX_SEALED_BYTES` | **256** | `useTransport.ts` | これ超はTCP DataPathへ。**I-2 が破れている主因** |
| `AWARE_PENDING_TTL_MS` | **45,000** | `useTransport.ts` | 失敗通知が実測20秒後に届くため |
| `AWARE_FILE_LOCK_TTL_MS` | 150,000 | `useTransport.ts` | ピア単位のDataPath排他。解放漏れの保険 |
| `HANDSHAKE_TIMEOUT_MS` | 45,000 | `WifiAwarePlugin.kt` | DataPath確立に実測29秒かかる例あり |
| `ACCEPT_TIMEOUT_MS` | 90,000 | `WifiAwarePlugin.kt` | ServerSocket.accept の待ち |
| `CONNECT_ATTEMPT_TIMEOUT_MS` / `MAX_ATTEMPTS` | 1,500 / 4 | `WifiAwarePlugin.kt` | 短く何度も試す。送信側は約20秒でonLost |
| `IO_TIMEOUT_MS` | 30,000 | `WifiAwarePlugin.kt` | 転送開始後の読み書き |
| `MAX_FILE_BYTES` | 20MB | `WifiAwarePlugin.kt` | OOM DoS対策 |

### 4.3 配達保証・ソーシャル

| 定数 | 値 | 場所 | 理由 |
|---|---|---|---|
| `PENDING_TTL_MS` | 24h(既定) | `conversations.ts` | 保留キューの保持。設定で変更可 |
| `ACK_TTL_MS` | 3h | `conversations.ts` | ACK待ちの保持 |
| `ACK_QUEUE_MAX` | 5 | `conversations.ts` | ピアあたりのメッセージACK待ち件数 |
| `ACK_PENDING_TTL_MS` | 300,000 | `App.vue` | 受信側が返せなかった配送ACKの保持 |
| `ACK_RETRY_DELAYS_MS` | 2/5/10/30/60秒 | `App.vue` | 再接続までの配送ACK再試行 |
| `RETRY_COOLDOWN_MS` | 120,000 | `conversations.ts` | 再送クールダウン |
| `RETRY_MAX_PER_PEER` | 1 | `conversations.ts` | 1回の再送で送る件数 |
| `LEGACY_SOCIAL_TS` | 1 | `conversations.ts` | 旧形式からの移行時刻。**`Date.now()`にしてはいけない**（端末ごとに違う値になりLWWが壊れる） |
| `SEEN_MAX` | 512 | `useWifiAware.ts` / `useTransport.ts` | ネイティブ`MeshProtocol`と同一上限 |
| `PEER_FOUND_DEBOUNCE_MS` | 10,000 | `App.vue` | GATT輻輳防止 |
| `PROFILE_RESOLVE_RETRY_MS` | 300,000 | `App.vue` | Nostrプロフィール問い合わせの間隔 |
| DM再購読間隔 | 5分 | `nostrService.ts` | `subscribeMany`は自動再接続しない |

---

## 5. 過去に踏んだ地雷

同じ穴に落ちないための記録です。

### 5.1 死にコードが2系統あった（2026-07-18）

`useWifiAware._attachListeners` はライブ経路では一度も呼ばれておらず、
その中のチャンク再組立・`onSendFailed` 発火が死にコードでした。結果:

- 145B超のメッセージは最初のチャンクだけ保存され残りは破棄
- WiFi Aware送信失敗→BLEフォールバックが一度も発火していなかった

**教訓: リスナーがどこで登録され、どちらが実際に発火しているかを必ず確認する。**
コメントは実装と乖離します。

### 5.2 送信経路の分裂と失敗の握り潰し（2026-07-18）

送信が3系統に分裂し、うち2つは暗号化なし・チャンクなしの生送信でした。
さらに失敗通知の所有権が ChatPage インスタンスに閉じており、
「not owned by this instance」で握り潰されて誤って送信済み表示になっていました。

**教訓: 入口を一本にする。所有者不明の失敗が発生しえない構造にする。**

### 5.3 Nostrリレー判定の反転（2026-07-19）

`pool.publish()` の Promise は「resolve=受理／reject=拒否」で、
resolve値の理由文字列は**成功時に空が正常**です。旧コードは空文字列を失敗扱いし、
届いているのに全滅と誤判定して全メッセージを保留中に落としていました。

**教訓: ライブラリの成否の表現を、想像ではなくドキュメント/実装で確認する。**

### 5.4 stale なハンドル/アドレスを選び続ける（2026-07-19, 2026-08-14）

**2回起きています。**

1回目: WiFi Aware の `PeerHandle` を `firstOrNull()` で選び、古いものが
先頭に残って片方向送信が全滅。→ 受信/再発見したハンドルを先頭登録、
失敗時は別ハンドルで自動再送。

2回目: BLE の `getDeviceAddressByPubkey()` が Map の挿入順で最初のものを返し、
最も古い（死んだ）アドレスへ送り続けて7回連続失敗。
1回目の修正が `useTransport` にしか入っておらず、
DiscoveryPage は bleService 側を直接呼んでいた。

**教訓: 同種の修正は「その関数」ではなく「その責務」に対して当てる。
選択ロジックを1箇所に寄せる。**

### 5.5 「動いている」のが偶然だった（2026-08-14）

接続リクエスト(`cr`)が Xiaomi→Pixel では成功し、Pixel→Xiaomi では
7回連続で失敗していました。原因は**表示名の長さ**でした。

| | サイズ | 経路 | 結果 |
|---|---|---|---|
| Xiaomi「テスト」/`test` | 460B | 単発 | 成功(9〜16ms) |
| Pixel「野獣先輩」/`yajuu` | 520B | チャンク | 失敗(約1000ms) |

NIP-44 のパディングは32バイト単位なので、平文が数バイト違うだけで暗号文が
数十バイト増えます。それが base64 で4/3倍され、外装244Bが乗って、
ちょうど509Bの境界をまたいでいました。

さらに、1パケット508Bのうち**実データは30B = 5.9%**しかありませんでした。

**教訓: 「動いている」ことと「動く設計になっている」ことは別。
サイズ制約のあるプロトコルでは、上限を実測してテストに焼き込む。**

### 5.6 半分だけ入った修正（2026-08-14 発見 → 2026-08-16 修正済み）

`writeRawToGatt` のコメントには「WRITE_TYPE_NO_RESPONSE は到達を確認しないので
WRITE_TYPE_DEFAULT に変更する」と書かれています。書き込み方式は変更されましたが、
**到達を確認する処理は実装されていません。**
`onCharacteristicWrite` の status は `Log.d` に出るだけで誰も読んでいないため、
JSへ返る成否は依然「ローカルの送信キューが受理したか」でしかありません。

実機ログでは Xiaomi が3回「BLE connect request sent」を**成功として記録**したのに、
Pixel 側に受信ログが一件も無い、という取りこぼしが起きていました。

**教訓: コメントが宣言している保証が、実際にコードで達成されているか確認する。**

2026-08-16に `onCharacteristicWrite` の結果を待つよう修正し、
実機で `chain:writeAcked` が出ることを確認済み。

### 5.7 派生ビューを書き換えていた（2026-08-14）

`block()` が `followList.value.delete()` を呼んでいました。`followList` は
`computed(() => new Set(...))` の派生ビューで、消えるのは Vue がキャッシュした
一時的な Set だけです。次に再計算されるとフォローが復活していました。
エラーも警告も出ません。

同時期に `_saveContacts()` が正本(`followTimestamps`)を保存せず、
派生ビューから書き出していたため、解除が永続化されていませんでした。

**教訓: computed は読み取り専用。正本がどれかを常に意識する。**

### 5.8 libsodium-wrappers の ESM dist は default export のみ

`import * as sodium` や名前空間経由の `sodium.ready` は環境により undefined に
なり、`await undefined` が沈黙で通過して後段で初めて落ちます。
`getSodium()` は `mod?.default ?? mod` の防御的interopにしてあります。

---

### 5.9 ライブラリのAPIコントラクトがバージョンで変わっていた（2026-08-16）

`package.json` は `nostr-tools: ^2.7.0` だったが、実際に入っていたのは 2.24.x。
コードは古いAPI `subscribeMany(relays, [filter], params)` を `as any` で
押し通していたが、2.23.5以降は**単一のFilterオブジェクト**を要求する。

結果、リレーへ送られるREQのfilterが配列になり、
`kinds` も `#p` も `since` もトップレベルに存在しない状態だった。
**DM・プロフィール・ユーザー検索の購読が成立していなかった。**

実機ログの「relay ACK OK なのに受信の痕跡がゼロ」（旧§7-F）は、
送信ではなく購読が壊れていたことが原因だった。

さらに `pool.publish()` の戻り値の意味もバージョンで変わっている。
2.23.5は初回接続失敗を reject ではなく `"connection failure: ..."` という
**解決値**で返す。§5.3で苦労した「resolve=受理」の前提はバージョン依存だった。

そのため `nostr-tools` は `^` を外して固定してある。
**上げるときは `subscribeMany` のシグネチャと `publish` の戻り値仕様を
必ず確認すること。** `npm audit fix` で勝手に上がると静かに壊れる。

**教訓: `as any` で通している箇所は、型が合っていないという警告である。**
インストール済みバージョンの実際のシグネチャを確認すること。

### 5.10 NANのfollow-upは1メッセージあたり数秒かかる（2026-08-17）

`INTER_CHUNK_DELAY_MS = 35ms` を守っていれば速い、と暗黙に想定していたが、
実測ではネイティブの `sendMessage` コールバックが返るまで**2.6〜5.8秒**だった。

```
awareQueue sent mid=ak_d1xi9je9#0 | wait=0ms    callback=5703ms
awareQueue sent mid=ak_p87rzgu1#0 | wait=5608ms callback=2623ms
```

チャンク間ディレイは所要時間にほとんど寄与しない。**支配的なのはチャンク数**。

そしてチャンク0には送信元pubkey(64hex)が常に載っており、容量が122Bしか
なかった。NIP-44のsealed最小サイズは138Bなので、
**「あ」1文字でも必ず2チャンク**になっていた。

**教訓: 遅延の原因を推定でなく計測で特定する。**
`awareQueue sent ... callback=NNNms` の計装が無ければ永久に分からなかった。

### 5.11 ブロックが「一時停止」にしかなっていなかった（2026-08-17）

受信側はブロック中のメッセージを捨てるが、**ACKを返さなかった**。
そのため送信側のOutboxが再送を続け、ブロック解除の直後に
溜まっていたメッセージがまとめて配達された（11:27:41に遮断 → 11:29:49に到達）。
送信側にも最終的に「受信済み」が返るため、解除されたことが相手に分かる。

現在はブロック中でも**配達ACKだけは返す**（受け取ったふりをする）。
保存・通知・プロフィール更新は一切行わない。

**教訓: 「捨てる」だけでは足りない。送信側の再送を止めるところまでが遮断。**

### 5.12 容量稼ぎで送信者ヒントを省いて受信を壊した（2026-08-17）

チャンク0の容量を稼ぐため「1チャンクに収まるなら `s`(送信者pubkey)を省く」
実装にしたところ、実機で受信が壊れた。

```
12:34:56 WARN WIFI unresolved peerId: peer_1786937696316 — dropping message
12:35:21 WARN WIFI unresolved peerId: peer_1786937721540 — dropping message
12:35:21 SUCC WIFI peerDiscovered: ffd87b9ffa9c1dab      ← 2ms後に解決
```

**ネイティブは `peer_1786937696316` という一時IDを先に返し、
pubkeyの解決は数ミリ秒あとの `peerDiscovered` で成立する。**
その間に届いたメッセージは `s` が無いと解決できず、丸ごと捨てられる。

過去ログの一部に「完全なpubkeyが来ている」例があったのを見て
「`s` は実質未使用」と一般化したのが誤りだった。

現在は `s` を**常に**載せる（先頭8hexに切り詰め、受信側は既知ピアとの
前方一致で復元。2件以上一致したらnullを返して破棄＝安全側）。
容量は「単一チャンクでは `i`/`t` を省く」で稼いでいる。

**教訓: 「ログに出ていない」は「起きない」ではない。**
フォールバック経路を削るときは、それが発動する条件を先に特定する。

### 5.13 接続リクエストに重複排除も有効期限も無かった（2026-08-17）

起動直後に接続リクエストのダイアログが連続で開く不具合。
`subscribeDMs` は毎回「今から7日前まで」を購読し直すため、過去の
接続リクエストがNostrから丸ごと再配達される。メッセージ本文は
`addMessage` の重複排除で吸収されるが、**接続リクエストには何も無かった**。
実機ログでは起動後2秒間に同じ相手から5回ダイアログが開いていた。

現在は「同一pubkeyは10分に1回まで」「既にフォロー済みならダイアログを
出さず承認を返し直す」「ダイアログ表示中の後着は捨てる」で抑えている。

**教訓: Nostrの購読は常に過去を引き直す。
再配達されて困る処理には、すべて重複排除か有効期限が要る。**

### 5.14 受信用アドレスと送信用経路を混同した（2026-08-25）

GATTサーバーで受信した相手アドレスを、そのまま送信可能なアドレスとして
JSへ公開していました。切断後も古いランダムMACが残り、本文は届いても
配送ACKが死んだ経路へ向かう状態でした。

現在は受信観測を`routePublished=false`として記録し、送信先はREADYな
GATTクライアント接続だけです。切断時は対応表から除去します。

**教訓: 「相手から受信できた」と「こちらからそのアドレスへ書ける」は別状態。**

### 5.15 CCCD完了前にREADYを公開した（2026-08-26）

announce read直後に`peerFound`を出していたため、Outbox再送とdescriptor writeが
競合し`WRITE_BUSY`になりました。またWebView／Pluginの再生成でBLEエンジンが
多重化し、同一サービスUUIDが複数見える事象も発生しました。

現在はプロセス内所有者を1つにし、
`descriptorWriteQueued → descriptorWrite status=0 → peerReadyPublished`
の順でのみREADYを公開します。

**教訓: 非同期GATT操作の開始は完了ではない。READYはcallback成功後に立てる。**

### 5.16 APK世代をログだけで識別できなかった（2026-08-26）

修正後の試験として提出されたログに、新実装固有のイベントが無く、
別世代APKの可能性を排除できませんでした。0.1.0-alpha.1から
`versionName`と`versionCode`をプレリリース単位で更新します。

**教訓: 不具合報告にはアプリ版、Build identity、発生時刻を必ず含める。**

## 6. テスト

### 6.1 自動テスト

通常は次の2コマンドで確認します。

```bash
npm ci
npm test        # Social 32 / TransportPolicy 6 / BLE 15 / Aware 18
npm run build   # vue-tsc --noEmit + vite build
```

Kotlin純ロジックはOS別ランナーがあります。

```bash
# Linux / macOS / GitHub Actions
bash tests/kotlin/run.sh                 # PASS 22

# Windows / PowerShell
powershell -ExecutionPolicy Bypass -File tests\kotlin\run.ps1   # PASS 22
```

Android全体は次で確認します。

```bash
npx cap sync android
cd android
bash ./gradlew assembleDebug --stacktrace
```

GitHub Actionsの`Transport core`は、Pull Request、
`main`／`review-chatgpt`へのpush、手動実行で上記を自動化し、
成功時に`immunechat-debug-apk`を保存します。2026-08-28のCIでは
全テスト、Webビルド、Android `assembleDebug`が成功しています。

`tests/social/bundle.mjs`と`tests/transport-policy/bundle.mjs`は生成物です。
**テストを変更するときは「旧実装で落ちるか」も確認してください。**
落ちないテストはバグを守っていません。

### 6.2 実機での受け入れ確認

**両端末を同時に新APKへ更新してから**実施してください（§3.7）。

#### 送受信

1. **BLE単発経路** — 日本語20文字を送り、`BleMessaging: sent t=msg ... wire=NNNB`
   が **509B以下**であること。`CHUNKED` が出たら届いていない。
2. **送信所要時間** — `sendToAddress →` から結果まで **20ms以内**。
   `wire=NNNB CHUNKED` が出ていたらチャンク経路（＝届かない）。
3. **接続リクエストの往復** — 双方向に送り、どちらでも
   `Incoming connect request` が出て、承認後に**両方でフォローが成立**すること。
   片方だけなら承認パケットが落ちている。
4. **Nostr往復** — 2台ともBLE/Aware圏外にして送信 → 数秒で届き
   **送信済み→配達済み**になること。ログに `relay OK` / `relay ACK OK`。
5. **長文** — 日本語200文字超+絵文字が完全な本文で届くこと。
6. **保留と再送** — 片方を機内モード→解除 → 自動再送され二重表示されないこと。
7. **添付** — 5MB画像。`fileOffer accepted` / `fileReceived` が出ること。

#### WiFi Aware の速度

7.5. **チャンク数** — 日本語20文字を送り、ログの
   `sendChunked → ... chunks=N` が **chunks=1** であること。
   `chunks=2` なら15秒近くかかる。
7.6. **1チャンクの所要時間** — `awareQueue sent ... callback=NNNms` が
   **6秒以内**であること。これ以上ならNAN側の問題。
7.7. **ACKの往復** — `ack sent (aware)` が1本だけ出ること。
   同じmidに2本出ていたら重複抑止が効いていない。
7.8. **受信の取りこぼし** — `unresolved peerId: peer_... — dropping message`
   が**出ないこと**。出ていたらチャンク外装の `s` が失われている（§5.12）。
7.9. **起動直後** — アプリを再起動して、接続リクエストのダイアログが
   **連続で開かないこと**（§5.13）。

#### 永続化・ソーシャル

8. **フォロー解除の永続化** — フォロー → 解除 → **アプリ再起動** →
   復活しないこと。
9. **ブロック時のフォロー解除** — フォロー中の相手をブロック → 一覧から消え、
   **別の相手をフォローするなど他の操作をしても戻らないこと**。
   （旧実装は直後だけ正しく見えたので、必ず他の操作を挟むこと）
10. **端末間同期** — 2台で同期 → 片方で解除 → 同期 →
    もう片方でも解除されていること。

#### 死点の切り分け

11. **BLE接続チェーン** — `chain:`イベントが
    scanResult→connecting→connected→mtu→servicesDiscovered→announceReadへ進むこと。
12. **READY境界** — `identityAwaitingReady`の後に
    `descriptorWriteQueued`→`descriptorWrite status=0`→
    `peerReadyPublished`となること。公開前に送信が始まってはいけない。
13. **BLE書き込み** — `chain:writeEnqueued`→`chain:writeAcked`が揃うこと。
    `chain:writeFail reason=...`が失敗理由。
14. **再探索** — 切断後に`linkLossBurstScheduled`→
    `linkLossBurstStart`が出ること。短時間に連続開始してはいけない。
15. **ACK回復** — 即時送信できなければ`ack queued for retry`、
    再接続後に`peer ready — retrying queued ACK`が出ること。
16. **スキャン生存** — `scanHeartbeat`のtotalとphaseを確認する。

---

## 7. 未解決の課題

実際の作業状態、優先度、完了条件はGitHub Issuesを正とします。この節は設計背景と
実機記録を残すための要約です。Phase 1の順序は #18 → #17 → #21 → #20 です。

- ストア提出、公開範囲、ライセンス: [#26](https://github.com/PYU224/immu-ne-chat/issues/26)


### A. WiFi Aware: 通常テキストが TCP DataPath に落ちる（I-2違反）

追跡: [#21](https://github.com/PYU224/immu-ne-chat/issues/21)

`AWARE_MAX_SEALED_BYTES = 256` と `MAX_DATA_FOLLOWUP_CHUNKS = 2` により、
**日本語33文字超の通常テキストがファイル転送経路に回されています。**
ロック(150秒)・3-way handshake・45秒タイムアウトを伴い、失敗すると
そこから BLE→Nostr へ落ちます。「届くが大きなタイムラグ」の主因と推定。

**判断が必要**: `AWARE_MAX_SEALED_BYTES` を上げるのか、
`MAX_DATA_FOLLOWUP_CHUNKS` を上げるのか、閾値設計そのものを見直すのか。
どれも実機挙動に依存するため、作者の判断が要ります。

### B'. 【解決済み】Nostrが届かない（旧§7-F）

`subscribeMany` に配列を渡していたことが原因だった（§5.9）。
2026-08-16の修正で解決を実機確認済み。

### B. BLE: チャンク経路は未検証

追跡: [#19](https://github.com/PYU224/immu-ne-chat/issues/19)

短文の単発GATT書き込みは実機確認済みですが、509Bを超えるBLEチャンク経路は
信頼できる成功例がありません。現在は`chain:writeFail reason=`まで記録できるため、
再現時は「何チャンク目」「write enqueue/ack/fail」「切断status」を揃えてください。

修正確認が終わるまで、長文や添付がBLEだけで確実に届くとは扱いません。

### C. `wifiAwareReady` が画面遷移で上書きされる

追跡: [#18](https://github.com/PYU224/immu-ne-chat/issues/18)

`ChatPage.onMounted` が毎回 `initTransport()` を呼び、`checkAwareAvailability()`
の結果を代入します。Xiaomi の「起動直後だけ unavailable」事象と噛み合うと
aware 経路が黙って無効化されえます（§3.1）。

### D. 相互フォローが成立しない

追跡: [#17](https://github.com/PYU224/immu-ne-chat/issues/17)

- `DiscoveryPage.sendRequest()` は `follow()` を**呼んでいません**。
  申請側が相手をフォローするのは、承認パケット(`ca`)が返ってきた時だけです。
  1回落ちると片思いで固定され、再送も申請中状態の保持もありません。
- `acceptRequest()` は `sendConnectAccept` の**戻り値を見ずに**
  「繋がりました！」と表示します。
- **フォロワー（自分をフォローしている人）を保持する状態がそもそもありません。**
  `profile.followers` というラベルはあるのに、実装が存在しません。
  「相互」を判定・表示するには状態設計の追加が要ります。

### E. 【解決済み】送信成功の判定が「キュー受理」止まり

2026-08-16の修正で `onCharacteristicWrite` の結果を待つようになり、
実機で `chain:writeAcked` が出ることを確認済み。

### F. 【解決済み】Nostr経由の接続リクエストが届かない

B' を参照。

### H. Outboxの再送が止まらない相手がいる

追跡: [#20](https://github.com/PYU224/immu-ne-chat/issues/20)

ACKを返さない相手（旧クライアント等）宛のメッセージは、期限（既定24時間）まで
2分ごとに再送され続けます。受信側は重複排除するので実害は薄いですが、
トラフィックは増えます。ブロック時のACK返し（§5.11）は、この性質を
逆手に取った対処です。

### I. 画像がBase64のままメッセージ本文に載っている

追跡: [#22](https://github.com/PYU224/immu-ne-chat/issues/22)

89KBの画像が、画像Base64(119KB) → 暗号文の文字列表現(159KB) →
Capacitor Bridge用に再Base64(212KB) と膨らみます。
「54KBは成功、89KBは失敗」という症状と整合します。

根本的には `file_offer`（id/name/mime/size/sha256）と
ファイル本体のバイナリストリーミングに分離すべきです。
Outboxにはファイル本体ではなくURIと状態だけを持たせます。

### G. 到達不能なコードが残っている

追跡: [#25](https://github.com/PYU224/immu-ne-chat/issues/25)

zero-import で確認済み（`stores/contacts.ts` は2026-08-15に削除済み）。
残り: `stores/nearby.ts`、`services/bleEncryption.ts`、`services/bluetooth.ts`、
`views/HomePage.vue`、`views/ViewMessagePage.vue`、`components/MessageListItem.vue`、
`data/messages.ts`、`theme/variables.css`（`assets/theme/variables.css` が本物）。

§5.1 の教訓があるため独断で消していません。
ただし §5.1 は「実行時に登録されるリスナー」の話で、
**import がゼロの Pinia ストアや Vue コンポーネントは到達不能が確定**します。
判断は作者に委ねます。

### J. 多人数・混雑環境の上限が未検証

追跡: [#24](https://github.com/PYU224/immu-ne-chat/issues/24)

同時に多数の広告が見える状況で、GATT接続キュー、接続上限、スキャン頻度制限、
CPU・電池消費がどう変化するかは未検証です。オニオンケット11の利用者ログでは、
同時に見えたピア数と端末の省電力設定も記録してください。

### K. 無線接続と画面表示の間に遅延がある

追跡: [#23](https://github.com/PYU224/immu-ne-chat/issues/23)

2026-08-28の最終試験では、無線上の発見・READYはおおむね2秒以内でしたが、
画面のピア一覧はさらに数秒遅れる場合がありました。まずログで
scanResult／peerReadyPublishedの時刻を確認し、無線探索、GATT準備、JS復元、
UI更新のどこが遅いかを分けてください。

### L. 【解決済み】署名済みRelease工程

`.github/workflows/signed-release.yml`が、release environmentのSecretsから
PKCS12鍵を復元し、`assembleRelease`、`apksigner verify`、APKとSHA-256の
artifact保存を行う。2026-08-31にmanual dry-run成功。対応する`v<versionName>`
タグではGitHub ReleaseへAPKとチェックサムを自動添付する。

未完了なのはストア提出、リポジトリ公開範囲、ライセンス、Fastlane metadata、
容量ゲート、再現可能ビルドであり、[#26](https://github.com/PYU224/immu-ne-chat/issues/26)
で追跡する。

---

## 8. 環境

- **テスト端末**: Redmi 12 5G (XIG03, Android 15) / Pixel 6a (Android 17)。
  どちらも WiFi Aware 対応確認済。Headwolf Hpad5 は未確認。
- **ビルド**: `npm run build` → `npx cap sync android` → Android Studio
- **CI**: Node.js 24／JDK 21。JS回帰テスト、Kotlin純ロジック、型検査、
  Webビルド、Capacitor同期、Android `assembleDebug assembleRelease`を自動実行。
  `signed-release.yml`は署名済みRelease APKとSHA-256を生成する。
  CI成功は実機通信成功を保証しないため、BLE／Aware状態機械の変更後は
  Pixel/Xiaomiの実機確認も行う。
- **デバッグログ**: アプリ内のデバッグ画面からエクスポート。
  `_env` / `_diagnostics` / `logs` を含むJSON。アプリ版、Build identity、端末、
  Android版、通信モード、発生時刻とタイムゾーンを報告に添える。
  セッションが複数含まれるので `sessionId` で絞ること。秘密鍵は提出しない。

## 9. 2026-09-14 添付取消の修正（#30）

- v2添付の取消は転送鍵によるHMAC-SHA256付き `fc` 制御パケットを1個送る。
  App.vueで相手・転送IDに対応したMACを検証後、native取消と確認画面の閉鎖を行う。
  enqueue／送信callback成功／受信検証成功は別々に記録する。
- 承認待ちでも取消を受け付ける。取消・完了済みIDは10分保持し、遅延承認や
  進捗通知で復活させない。UIの記録上限512、nativeの終端記録上限1024。
  確認画面は45秒で期限切れとし、取消通知が失われても無期限に残さない。
- v2の送信完了には、受信側の復号・ハッシュ検証・保存後の応答byte `0x06` を必要とする。
  EOFだけでは受信中断と正常完了を区別できないため。**両端末を同じ新版APKへ更新すること。**
  旧v2受信端末は応答byteを返さないため、新版送信側では成功にならない。
- 同一peerの転送1本制限は維持。ファイル選択前後にnativeのbusy状態を照会し、
  送信できない時は日本語で案内する。取消ログの方向はメッセージの送信者から求める。
- 不変条件: 保存完了した添付は取消で削除しない。取り消したIDを遅延イベントで再開しない。
  リスナーの所有者と背景サービスの起動条件は変更しない。

実機確認: 双方向で①確認画面表示中の取消 ②承認直後の取消 ③転送中の取消
④完了直後の取消 ⑤中断後の再送 ⑥転送中の追加送信 ⑦45秒放置。
両端の同じgidについて `cancel_button_pressed` → `cancel_send_enqueued` →
`cancel_send_succeeded` → `cancel_received_verified` と画面の閉鎖を確認する。
無線送達・実機画面の確認はCI成功とは別に必要。


## 10. 待ち受け受信の診断

不変条件: 新しい診断記録へ本文・暗号文・秘密鍵を入れない。診断書き込みの失敗で
通信処理を止めない。Android側の直近1000件を保存し、JS不在時と再起動前を追跡する。
`_diagnostics.nativeBackground` とJSの `DIAG` をIDで突き合わせる。
手順とイベントの意味は `docs/BACKGROUND_RECEIVE_DIAGNOSTICS_JA.md` を参照。
これは受信データの永続化ではなく診断ログの永続化。受信停止の修正は別途必要。

## 11. 英語・日本語表示

- 保存済みの言語設定があれば常にそれを優先する。未設定時だけ端末の言語タグを確認し、
  `ja`／`ja-*` は日本語、それ以外は英語にする。判定不能時も英語にフォールバックする。
- 初回画面を表示する前に設定を読み、言語を確定する。言語変更で通信サービスや
  TransportPolicyを再起動・変更しない。
- WebViewの文言とAndroidネイティブ通知の言語を同期する。ただし、既に表示済みの通知は
  再通知されるまで以前の文言が残る場合がある。
- `src/locales/en.json` と `src/locales/ja.json` は同じキーと同じ補間変数を維持する。
  通信診断イベント名はログ照合を壊さないため翻訳しない。
- `npm run test:localization` で初期判定、保存設定の優先、再起動後の保持、翻訳キーと補間変数の
  一致を検証する。実機では英語端末・日本語端末で新規インストールを各1回、設定からの言語変更と
  再起動後の保持、メッセージ通知・接続要求通知・バックグラウンド通知の文言を確認する。

## 12. スワイプ終了中のBLE受信箱

- BLEのローカル宛てMESSAGEは、Capacitor bridgeへ渡す前に暗号化されたままネイティブSQLiteへ
  保存する。最大128件、保持24時間。JSで復号・会話DB保存が正常完了した行だけ削除する。
- 起動時は全受信ハンドラ登録後に古い順で最大128件を再配送する。失敗した行は削除せず、
  次回起動で再試行する。アプリのmessage IDによる既存の重複排除は維持する。
- 通常メッセージの配達ACKは、会話DB保存または既存行確認の後に要求する。ブロック相手への
  ACK（解除後の流入防止）という既存のプライバシー仕様は維持する。
- これはフォアグラウンドサービスのプロセスとBLEエンジンが生存して受信できた場合の
  耐久化である。設定画面の強制停止後や、OSによるプロセス完全終了後の受信を保証しない。
- 実機では双方向に、通常スリープ、スワイプ終了＋スリープ、通知後に1分待って復帰、
  復帰途中での再終了、同じ本文の再送を確認する。`pendingBleInbox` が最終的に0となり、
  `message_save_completed` より前に配達ACKを要求していないことを確認する。

