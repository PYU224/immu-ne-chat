package chat.immunechat.blemesh

import org.json.JSONObject
import java.util.UUID
import java.util.LinkedHashMap

// ============================================================
// UUIDs - ImmuneChat専用
// ============================================================
object BleUuids {
    /** BLEサービスUUID */
    val SERVICE: UUID = UUID.fromString("6e400001-b5a3-f393-e0a9-e50e24dc4179")

    /** アナウンス用Characteristic（Read + Notify）
     * デバイスの pubkey/handle を読み取る */
    val CHAR_ANNOUNCE: UUID = UUID.fromString("6e400002-b5a3-f393-e0a9-e50e24dc4179")

    /** メッセージ受信用Characteristic（Write Without Response）
     * メッセージ送信・リレーはここに書き込む */
    val CHAR_MESSAGE: UUID = UUID.fromString("6e400003-b5a3-f393-e0a9-e50e24dc4179")

    /** Client Characteristic Configuration Descriptor */
    val DESCRIPTOR_CCCD: UUID = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")

    /** Manufacturer ID (ImmuneChat) */
    const val MANUFACTURER_ID = 0x494D // "IM"
}

// ============================================================
// MeshMessageType
// ============================================================
enum class MeshMessageType(val value: String) {
    ANNOUNCE("announce"),
    MESSAGE("message"),
    WD_INVITE("wd_invite"),
    MSG_ACK("msg_ack"),         // メッセージ到達確認（ACK）
    FILE_META("file_meta"),     // ファイル転送開始通知
    FILE_CHUNK("file_chunk"),   // ファイルチャンク
    FILE_ACK("file_ack");       // 受信完了確認

    companion object {
        fun from(value: String) = values().find { it.value == value } ?: MESSAGE
    }
}

// ============================================================
// MeshMessage - ネットワーク上を流れるパケット
// ============================================================
data class MeshMessage(
    /** 重複リレー防止用の一意ID */
    val msgId: String = UUID.randomUUID().toString(),
    /** 残りホップ数（0になったらリレーしない） */
    val ttl: Int,
    val type: MeshMessageType,
    val srcPubkey: String,
    /** nullはブロードキャスト */
    val dstPubkey: String?,
    /** Base64ペイロード */
    val payload: String
) {
    fun toJson(): String = JSONObject().apply {
        put("msgId", msgId)
        put("ttl", ttl)
        put("type", type.value)
        put("srcPubkey", srcPubkey)
        if (dstPubkey != null) put("dstPubkey", dstPubkey)
        put("payload", payload)
    }.toString()

    fun toBytes(): ByteArray = toJson().toByteArray(Charsets.UTF_8)

    companion object {
        fun fromBytes(bytes: ByteArray): MeshMessage? = try {
            val json = JSONObject(String(bytes, Charsets.UTF_8))
            MeshMessage(
                msgId = json.getString("msgId"),
                ttl = json.getInt("ttl"),
                type = MeshMessageType.from(json.getString("type")),
                srcPubkey = json.getString("srcPubkey"),
                dstPubkey = json.optString("dstPubkey").takeIf { it.isNotEmpty() },
                payload = json.getString("payload")
            )
        } catch (e: Exception) {
            null
        }

        /** アナウンスメッセージを作成（TTL=3でブロードキャスト） */
        fun announce(pubkey: String, handle: String, displayName: String, maxHops: Int): MeshMessage {
            val payload = JSONObject().apply {
                put("pubkey", pubkey)
                put("handle", handle)
                put("displayName", displayName)
            }.toString()
            return MeshMessage(
                ttl = maxHops,
                type = MeshMessageType.ANNOUNCE,
                srcPubkey = pubkey,
                dstPubkey = null,
                payload = android.util.Base64.encodeToString(
                    payload.toByteArray(), android.util.Base64.NO_WRAP
                )
            )
        }
    }
}

// ============================================================
// MessageDeduplicator - ループ防止
// ============================================================
class MessageDeduplicator(private val maxSize: Int = 512) {
    // LRUキャッシュ（古いものを自動削除）
    private val seen: LinkedHashMap<String, Long> =
        object : LinkedHashMap<String, Long>(maxSize, 0.75f, true) {
            override fun removeEldestEntry(eldest: Map.Entry<String, Long>): Boolean {
                return size > maxSize
            }
        }

    /** 初めて見るメッセージならtrueを返しキャッシュに追加 */
    @Synchronized
    fun isNew(msgId: String): Boolean {
        if (seen.containsKey(msgId)) return false
        seen[msgId] = System.currentTimeMillis()
        return true
    }

    @Synchronized
    fun clear() = seen.clear()
}


// ============================================================
// ChunkPacket - 大きなメッセージのチャンク分割パケット
// BLE GATT 上限(512バイト)を超えるメッセージを透過的に分割・組み立てする
// ============================================================
data class ChunkPacket(
    val groupId: String,    // 元メッセージの msgId と同じ
    val chunkIdx: Int,      // 0始まり
    val chunkTotal: Int,    // 全チャンク数
    val data: String        // Base64エンコード済みのチャンクデータ
) {
    fun toBytes(): ByteArray = JSONObject().apply {
        put("t",  "mc")
        put("gid", groupId)
        put("ci",  chunkIdx)
        put("ct",  chunkTotal)
        put("d",   data)
    }.toString().toByteArray(Charsets.UTF_8)

    companion object {
        fun fromBytes(bytes: ByteArray): ChunkPacket? = try {
            val j = JSONObject(String(bytes, Charsets.UTF_8))
            if (j.optString("t") != "mc") null
            else ChunkPacket(
                groupId    = j.getString("gid"),
                chunkIdx   = j.getInt("ci"),
                chunkTotal = j.getInt("ct"),
                data       = j.getString("d")
            )
        } catch (e: Exception) { null }
    }
}

// ============================================================
// ChunkAssembler - 受信チャンクを組み立てる
// ============================================================
class ChunkAssembler(private val timeoutMs: Long = 30_000L) {

    private data class Group(
        val total: Int,
        val chunks: MutableMap<Int, ByteArray> = mutableMapOf(),
        val createdAt: Long = System.currentTimeMillis()
    ) {
        fun isComplete() = chunks.size == total
        fun isExpired(now: Long) = now - createdAt > 30_000L

        /** 全チャンクを結合して元のバイト列を返す */
        fun assemble(): ByteArray {
            val buf = mutableListOf<Byte>()
            (0 until total).forEach { i -> buf.addAll(chunks[i]!!.toList()) }
            return buf.toByteArray()
        }
    }

    private val groups = mutableMapOf<String, Group>()

    /**
     * チャンクを追加する。
     * @return 全チャンク揃ったら組み立て済みバイト列を返す、まだなら null
     */
    @Synchronized
    fun add(pkt: ChunkPacket): ByteArray? {
        evictExpired()
        val group = groups.getOrPut(pkt.groupId) { Group(pkt.chunkTotal) }
        group.chunks[pkt.chunkIdx] = android.util.Base64.decode(pkt.data, android.util.Base64.NO_WRAP)
        return if (group.isComplete()) {
            val assembled = group.assemble()
            groups.remove(pkt.groupId)
            assembled
        } else null
    }

    @Synchronized
    fun clear() = groups.clear()

    private fun evictExpired() {
        val now = System.currentTimeMillis()
        groups.entries.removeAll { it.value.isExpired(now) }
    }
}

// ============================================================
// DiscoveredPeer - 発見済みピアの情報
// ============================================================
data class DiscoveredPeer(
    val deviceAddress: String,
    var pubkey: String? = null,
    var handle: String? = null,
    var displayName: String? = null,
    var rssi: Int = -100,
    var reachability: String = "direct", // "direct" or "relayed"
    var relayAddress: String? = null,
    val discoveredAt: Long = System.currentTimeMillis()
) {
    /** RSSI → 距離(m) 概算（Free-space path loss簡易版） */
    fun estimatedDistanceMeters(): Double {
        val txPower = -59.0
        if (rssi == 0) return -1.0
        val ratio = rssi.toDouble() / txPower
        return if (ratio < 1.0) {
            Math.pow(ratio, 10.0)
        } else {
            0.89976 * Math.pow(ratio, 7.7095) + 0.111
        }
    }

    fun toJSObject(): JSObject = JSObject().apply {
        put("deviceAddress", deviceAddress)
        pubkey?.let { put("pubkey", it) }
        handle?.let { put("handle", it) }
        displayName?.let { put("displayName", it) }
        put("rssi", rssi)
        put("reachability", reachability)
        relayAddress?.let { put("relayAddress", it) }
        put("discoveredAt", discoveredAt)
    }
}

// JSObject拡張（Capacitorとの橋渡し）
typealias JSObject = com.getcapacitor.JSObject
