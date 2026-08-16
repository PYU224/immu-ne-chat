# tests/kotlin — MeshProtocol の純ロジック単体テスト

`ble-mesh-plugin` の `MeshProtocol.kt` を **JVM 上でテストします**。
Gradle も Android SDK も エミュレータも 実機も 不要です。

## なぜテストできるのか

`MeshProtocol.kt` が触っている Android API は、実は次の2つだけです。

- `android.util.Base64`
- `org.json.JSONObject`

この2つを JVM 実装に差し替えれば（`shim/` がそれです）、
`ChunkAssembler` / `MessageDeduplicator` / `MeshMessage` / `ChunkPacket` は
そのまま普通の Kotlin クラスとして動きます。

つまり **「Kotlin だからテストできない」わけではありませんでした。**
テストが無かっただけです。

## 実行

リポジトリのルートで:

```powershell
powershell -ExecutionPolicy Bypass -File tests\kotlin\run.ps1
```

初回のみ Kotlin コンパイラ（約86MB）を `tests/kotlin/.work/` に自動取得します。
2回目以降は数秒で終わります。

期待する出力: `PASS 22 / FAIL 0`

`.work/` は生成物なので `.gitignore` に追加してください。

`MeshProtocol.kt` の場所が違う場合は `run.ps1` の `$src` を書き換えてください。

## 何を守っているか

| ID | 内容 |
|---|---|
| M1 | `MeshMessage` の JSON 往復。**payload に JSON を直接入れても壊れないこと**（2026-08-15の二重base64廃止に対応） |
| M2 | TTL のクランプ（0..8）。**巨大TTLによる無限リレー増幅の防止** |
| M3 | 壊れたJSON・空バイト列・必須項目欠落で例外を投げずに `null` を返す |
| M4 | `MessageDeduplicator` の重複判定と LRU 押し出し |
| M5 | `ChunkAssembler` の正常系（分割 → 復元） |
| M6 | 順不同で到着しても復元できる |
| M7 | **リモートDoS耐性**（2026-07-18の修正） |
| M8 | 同一 groupId で total が矛盾するパケットを拒否 |
| M9 | `ChunkPacket` の往復と `t != "mc"` の拒否 |

### M7 が守っているもの

2026-07-18 に修正された脆弱性です。当時の `ChunkAssembler` は
`chunks[i]!!` を検証なしで呼んでおり、**`total=3` なのに `idx=5` の
パケットを1つ送りつけるだけで NPE クラッシュ**させられました。
アプリを落とすだけのリモートDoSです。

M7 はこれを含む7パターンを網羅しています。

- `total=3` に対する `idx=5`
- 負の `idx`
- `total=0`
- `total` が上限（64）超過
- `groupId` が空
- `groupId` が長すぎる（65文字以上）
- 不正な base64

## シムについて

`shim/JsonShim.kt` は `MeshProtocol.kt` が使う範囲だけを実装した
**最小の `org.json` 実装**です。本物の org.json とは細部が異なる可能性があります。

テストが対象にしているのは `ChunkAssembler` などのロジックであって
JSON パーサそのものではないので実用上は問題ありませんが、
**JSON のパース挙動そのものを検証したい場合はこのテストでは不十分**です。
その場合は Android Studio 側で Robolectric を使った実テストが必要になります。

## より良い統合方法（未検証）

Android Studio が使える環境なら、`ble-mesh-plugin/android/src/test/` に
通常の JVM 単体テストとして置き、`./gradlew test` で回す方が自然です。
その場合も `android.util.Base64` は実装が無い（呼ぶと例外）ため、
`src/test/` 配下に同じシムを置くか、Robolectric を入れる必要があります。

こちらの手順は手元で検証できていないため、上記の `run.ps1` 方式を
検証済みのものとして同梱しています。
