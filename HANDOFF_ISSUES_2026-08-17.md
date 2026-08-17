# Immu(ne)Chat 引き継ぎ — 未解決課題 (2026-08-17 時点)

このファイルは、次の作業者（別セッションのAI、またはChatGPT）へ渡すための
課題整理です。**まず `HANDOFF.md` を読んでください。**
そちらに設計判断・実機で確定した制約・過去の失敗が入っています。

---

## 0. 前提

- Capacitor + Vue 3 + TypeScript + Kotlin/Android
- BLE / WiFi Aware (NAN) / Nostr の3経路。暗号化はNIP-44に統一
- テスト端末: Xiaomi Redmi 12 5G (XIG03, Android 15) / Pixel 6a (Android 17)
- **リリース前のため後方互換は不要**。両端末を同時更新する運用
- 自動テスト4系統（`tests/social` `tests/ble` `tests/aware` `tests/kotlin`）
- CIあり（`.github/workflows/transport-core.yml`）。PRごとにAPKをビルド

**重要**: `HANDOFF.md` §2（不変条件）と §5（過去に踏んだ地雷）は、
実機でしか得られなかった知識です。設計変更はこれと矛盾しないこと。
数値の正はコードにあり、§4の表はその写しです。

---

## 1. 直近で解決したこと（再発させないこと）

2026-08-17のログ（17:05以降）で確認済み。

| 項目 | 状態 | 監視 |
|---|---|---|
| BLEチャンク経路（日本語10文字で送信不能） | 解決 | `tests/ble` |
| Nostrが届かない（`subscribeMany` に配列を渡していた） | 解決 | — |
| BLE送信成功の判定が「キュー受理」止まり | 解決（`chain:writeAcked`） | — |
| フォロー/ブロックの永続化 | 解決 | `tests/social` |
| WiFi Awareが常に2チャンク（1通15秒） | 解決（全て `chunks=1`） | `tests/aware` |
| 受信の取りこぼし（`unresolved peerId`） | 解決（0件） | `tests/aware` A4 |
| 接続リクエストのダイアログ連発 | 解決（0件） | — |

---

## 2. 未解決課題（優先度順）

### 【P1】接続応答(`ca`)に冪等性が無く、起動時にトーストと画面遷移が連発する

**症状**: アプリ起動時に「〜があなたの接続リクエストを承認しました」が
何度も表示され、そのたびにチャット画面へ強制遷移する。1台でも邪魔で、
複数台になると実用に耐えない。

**実機ログ（2026-08-17）**:

```
XI 17:05:51.597 connect request from already-followed peer — auto re-accepting
XI 17:05:51.779 handleConnectResponse: conversation created, navigating to chat
XI 17:05:51.834 handleConnectResponse: ...
XI 17:05:51.973 handleConnectResponse: ...
   （17:05:52.150 まで計10回）
XI 17:05:52.982 acceptRequest(auto): re-accepted yajuu
```

**原因は3つ重なっている**:

1. **`ca`（接続応答）に重複排除が無い。**
   `subscribeDMs` は毎回「今から7日前まで」を購読し直すため、過去の `ca` が
   Nostrから丸ごと再配達される。`cr`（接続リクエスト）には
   2026-08-17に重複排除を入れたが、**`ca` には入っていない**。

2. **`handleConnectResponse` の副作用が強すぎる。**
   トースト表示に加えて `router.push('/chat/${pubkey}')` で画面遷移する。
   受動的なイベントで画面を奪うのは、たとえ1回でも設計として疑わしい。

3. **「既にフォロー済みなら自動で承認を返す」が往復を誘発している。**
   2026-08-17に「接続リクエストのダイアログ連発」を抑えるため入れた処理だが、
   これが `ca` を送り返し、相手の `handleConnectResponse` を発火させる。
   実際、PX 17:06:22 → XI 17:06:25 → と相互に往復している。
   **抑制のつもりで入れた処理が、別の連発を生んでいる。**

**検討してほしい方向**:

- `ca` にも `cr` と同じ重複排除（同一pubkeyは一定時間1回まで）を入れる
- 既にフォロー済みの相手からの `ca` は「状態が既に一致している」ので
  何もしない（トーストも遷移もしない）
- `handleConnectResponse` から `router.push` を外す。
  遷移するのは「利用者が自分で送ったリクエストが承認された」場合だけにする
- **より根本的には**: `cr`/`ca` を「イベント」ではなく「状態の宣言」として
  扱う。同じ状態が何度届いても結果が変わらない設計にする（冪等性）。
  現状は「イベントが届いたら反応する」なので、再配達に弱い

**関連**: `HANDOFF.md` §5.13（接続リクエストに重複排除も有効期限も無かった）

---

### 【P2】通常テキストがWiFi AwareのTCP DataPath経路に落ちる

**これは「大きなタイムラグ」の最大の残存要因**で、まだ手を付けていません。

```ts
// useTransport.ts
const AWARE_MAX_SEALED_BYTES = 256
```

NIP-44のパディングは32バイト単位なので、**日本語33文字を超えると
sealedが256Bを超え**、ファイル転送用のTCP DataPath経路に回されます。
その経路は:

- ピア単位ロック（TTL 150秒）
- `waitForAwarePeerIdle` 最大15秒
- 3-way handshake（`file_meta` → `file_accept` → `file_ready` → requestNetwork）
- `HANDSHAKE_TIMEOUT_MS = 45秒` / `ACCEPT_TIMEOUT_MS = 90秒`

テキスト1通に払うコストではありません。

**判断が必要**: `AWARE_MAX_SEALED_BYTES` を上げるのか、
`MAX_DATA_FOLLOWUP_CHUNKS`（現在2）を上げるのか、閾値設計自体を見直すのか。
どれも実機挙動に依存するため、作者（PYU）の判断が要ります。

**制約**: NANのfollow-upは**1チャンクあたり実測2.6〜5.8秒**かかります
（`HANDOFF.md` §5.10）。チャンク数を増やせば線形に遅くなります。
「follow-upで何チャンクまで許すか」と「どこからTCPに落とすか」は
このコストを踏まえて決める必要があります。

**関連**: `HANDOFF.md` §2 I-2、§7-A

---

### 【P3】ソーシャル機能の意味論が未定義

**これは実装バグではなく、仕様が決まっていない問題です。**

- 接続リクエストの承認フローがあるが、**承認しなくても普通に会話できる**
  （テキストにフォロー判定が無い。判定があるのは添付ファイルのみ）
- **「フォロワー（自分をフォローしている人）」を保持する仕組みが存在しない**
  （UIにラベルだけある）。したがって「相互フォロー」を判定・表示できない
- ブロックはテキストにも効くようになった（2026-08-17）が、
  フォローは依然としてゲートになっていない

この3つが噛み合っていないのは、決定が存在しないからです。

**決めてほしいこと**: 分散環境・オフライン前提のこのアプリで、
フォローは何を意味すべきか。中央サーバが無い状況で「相互フォロー」を
どう定義・検証するか（相手の申告を信じるのか、署名を要求するのか）。

決まれば実装は素直に決まります。決めないまま実装を足すと、また同じことが起きます。

**関連**: `HANDOFF.md` §7-D

---

### 【P4】画像がBase64のままメッセージ本文に載っている

89KBの画像が次のように膨らみます。

```
元画像                89KB
画像をBase64化       119KB
暗号文の文字列表現   159KB
Bridge用に再Base64   212KB
```

「54KBは成功、89KBは失敗」という症状と整合します。

**方向**: `file_offer`（id / name / mime / size / sha256）とファイル本体の
バイナリストリーミングに分離する。Outboxにはファイル本体ではなく
URIと状態だけを持たせる。

**未着手**。通信制御とは別レイヤーの問題です。

**関連**: `HANDOFF.md` §7-I

---

### 【P5】BLEのチャンク経路が動作しない

509バイトを超えるBLEメッセージは、実機で一度も成功していません。

2026-08-16に `writeMessageToGatt` のリトライ方式を
`onCharacteristicWrite` 待ちに変えたので状況は変わっている可能性がありますが、
**未検証**です。`chain:writeFail reason=...` のログを取れば確定します。

現在は通常のメッセージが509B以下に収まっているため表面化していませんが、
長文や添付で必ず踏みます。

**関連**: `HANDOFF.md` §7-B

---

### 【P6】`wifiAwareReady` が画面遷移で上書きされる

`ChatPage.onMounted` が毎回 `transport.initTransport()` を呼び、
その中で `checkAwareAvailability()` の結果を `wifiAwareReady` に代入します。
Xiaomiの「起動直後だけNANが unavailable を返す」事象と噛み合うと、
aware経路が黙って無効化されえます。

App.vueがセッションを管理する設計（`HANDOFF.md` §3.1）と責務が二重化しています。

**関連**: `HANDOFF.md` §7-C

---

### 【P7】Outboxの再送が止まらない相手がいる

ACKを返さない相手宛のメッセージは、期限（既定24時間）まで2分ごとに
再送され続けます。受信側は重複排除するので実害は薄いですが、
トラフィックは増えます。

ブロック時にACKを返す実装（`HANDOFF.md` §5.11）は、この性質を
逆手に取った対処です。

---

### 【P8】到達不能なコードが残っている

import がゼロで確認済み。`HANDOFF.md` §5.1 の教訓があるため独断で消していません。

- `stores/nearby.ts`
- `services/bleEncryption.ts`（CHANGES.mdでは削除済みとされている）
- `services/bluetooth.ts`
- `views/HomePage.vue` / `views/ViewMessagePage.vue` /
  `components/MessageListItem.vue` / `data/messages.ts`（Ionicの雛形の残骸）
- `theme/variables.css`（`assets/theme/variables.css` が実際に使われている方）

---

## 3. 構造上の論点（個別の不具合ではなく）

### 3.1 「イベント駆動」が再配達に弱い

P1の根っこはここです。Nostrの購読は**常に過去7日分を引き直す**ため、
同じイベントが何度も届きます。にもかかわらず、

- `cr`（接続リクエスト）→ ダイアログを開く
- `ca`（接続応答）→ トースト＋画面遷移
- メッセージ → `addMessage` の重複排除で吸収される（唯一まともな例）

と、**受信処理ごとに冪等性の扱いがばらばら**です。
「イベントが届いたら反応する」ではなく「状態の宣言が届いたら状態を合わせる」
という設計に寄せられないか、検討の価値があります。

### 3.2 副作用の強い受信ハンドラ

`handleConnectResponse` が `router.push` するように、
**受動的な受信イベントが画面を奪う**設計になっています。
複数台・複数相手の状況で破綻します。

### 3.3 テストできない層がアプリのプロトコルを知っている

`BleMeshService.isChatMessagePayload()` がアプリ層のJSONをパースして
`t=='msg'` を判定しています。実際、TypeScript側でエンコードを変えただけで
壊れました（`HANDOFF.md` §3.3）。

ただし2026-08-17に **`MeshProtocol.kt` はJVM上でテストできる**ことが判明し、
`tests/kotlin/`（22件）を追加済みです。「Kotlinだからテストできない」は
事実ではありませんでした。テストが無かっただけです。

CIでAPKビルドも回るようになったので、この論点の深刻度は下がっています。

---

## 4. 依頼したいこと

1. **P1を直してほしい**（最優先。実用を妨げている）
2. P2の方針を提案してほしい（判断は作者が行う）
3. 3.1・3.2 の構造論点について意見がほしい。個別に潰すのか、
   受信処理の設計を揃えるのか

## 5. 作業のルール

- 変更前に `HANDOFF.md` §2 の該当する不変条件を確認する
- テストを変更するときは「**旧実装で落ちること**」も確認する。
  落ちないテストはバグを守っていない
- Kotlinを変更したら実機ビルドで確認する
- 「死にコードに見える」ものを消す前に作者に確認する
- パッチは `git apply` 可能な形で渡す。**基準にしたコミットを明記する**
  （過去にPRが古いコミットから作られていて衝突した）

## 6. 検証コマンド

```powershell
node tests/social/build.mjs; node tests/social/social.test.mjs   # PASS 29
node tests/ble/wire.test.mjs                                     # PASS 15
node tests/aware/chunks.test.mjs                                 # PASS 18
powershell -ExecutionPolicy Bypass -File tests\kotlin\run.ps1    # PASS 22
npm run build
```

## 7. 実機ログの読み方

デバッグ画面からJSONでエクスポートできます。`sessionId` で絞ること
（複数セッションが含まれます）。見るべき指標:

| ログ | 意味 |
|---|---|
| `sendChunked → ... chunks=N` | Aware。**2以上なら1通15秒かかる** |
| `awareQueue sent ... callback=NNNms` | NANの実所要時間。2.6〜5.8秒が正常 |
| `BleMessaging: sent ... wire=NNNB` | BLE。**509B超は届かない**（`CHUNKED` 表示） |
| `chain:writeAcked` | BLEが相手に本当に届いた |
| `unresolved peerId: peer_...` | **受信の取りこぼし。出てはいけない** |
| `ack skipped (duplicate within 30s)` | ACK重複抑止が効いている（正常） |
| `handleConnectResponse` が連発 | **P1の症状** |
