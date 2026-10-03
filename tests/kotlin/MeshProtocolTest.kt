/**
 * MeshProtocol.kt の純ロジック単体テスト（JVM上で実行・実機不要）。
 *
 * android.util.Base64 と org.json.JSONObject だけシムに差し替えている。
 * MeshProtocol が触る Android API はこの2つだけなので、
 * ChunkAssembler / MessageDeduplicator / MeshMessage は
 * Gradle もエミュレータも無しでテストできる。
 */
package chat.immunechat.blemesh

var pass = 0; var fail = 0
fun check(name: String, cond: Boolean, detail: String = "") {
    if (cond) { pass++; println("  ✅ $name") }
    else { fail++; println("  ❌ $name${if (detail.isNotEmpty()) "  → $detail" else ""}") }
}
fun b64(b: ByteArray) = android.util.Base64.encodeToString(b, android.util.Base64.NO_WRAP)

fun main() {
    println("\n[M1] MeshMessage の往復")
    run {
        val m = MeshMessage(msgId = "abc", ttl = 3, type = MeshMessageType.MESSAGE,
            srcPubkey = "a".repeat(64), dstPubkey = "b".repeat(64), payload = "{\"v\":3,\"t\":\"msg\"}")
        val back = MeshMessage.fromBytes(m.toBytes())
        check("往復して同一", back != null && back.msgId == "abc" && back.payload == m.payload,
              "back=${back?.payload}")
        check("payloadにJSONを直接入れても壊れない", back?.payload?.startsWith("{") == true)
    }

    println("\n[M2] TTLのクランプ（無限リレー増幅の防止）")
    run {
        val evil = "{\"msgId\":\"x\",\"ttl\":99999,\"type\":\"message\",\"srcPubkey\":\"a\",\"payload\":\"p\"}"
        val m = MeshMessage.fromBytes(evil.toByteArray())
        check("ttlが8以下にクランプされる", m != null && m.ttl <= 8, "ttl=${m?.ttl}")
        val neg = "{\"msgId\":\"x\",\"ttl\":-5,\"type\":\"message\",\"srcPubkey\":\"a\",\"payload\":\"p\"}"
        check("負のttlが0以上にクランプされる", (MeshMessage.fromBytes(neg.toByteArray())?.ttl ?: -1) >= 0)
    }

    println("\n[M3] 不正パケットで落ちない")
    run {
        check("壊れたJSONはnull", MeshMessage.fromBytes("not json".toByteArray()) == null)
        check("空バイト列はnull", MeshMessage.fromBytes(ByteArray(0)) == null)
        check("必須項目欠落はnull", MeshMessage.fromBytes("{\"msgId\":\"a\"}".toByteArray()) == null)
    }

    println("\n[M4] MessageDeduplicator")
    run {
        val d = MessageDeduplicator(4)
        check("初回はtrue", d.isNew("m1"))
        check("2回目はfalse", !d.isNew("m1"))
        d.isNew("m2"); d.isNew("m3"); d.isNew("m4"); d.isNew("m5")
        check("LRUで最古が押し出される", d.isNew("m1"), "m1が残っていた")
    }

    println("\n[M5] ChunkAssembler — 正常系")
    run {
        val a = ChunkAssembler()
        val orig = "あ".repeat(100).toByteArray(Charsets.UTF_8)
        val parts = orig.toList().chunked(100).map { it.toByteArray() }
        var out: ByteArray? = null
        parts.forEachIndexed { i, p ->
            out = a.add(ChunkPacket("g1", i, parts.size, b64(p))) ?: out
        }
        check("全チャンクで復元できる", out != null && out!!.contentEquals(orig),
              "size=${out?.size} expected=${orig.size}")
    }

    println("\n[M6] ChunkAssembler — 順不同")
    run {
        val a = ChunkAssembler()
        val orig = ByteArray(300) { (it % 251).toByte() }
        val parts = orig.toList().chunked(100).map { it.toByteArray() }
        var out: ByteArray? = null
        listOf(2, 0, 1).forEach { i -> out = a.add(ChunkPacket("g2", i, 3, b64(parts[i]))) ?: out }
        check("順不同でも復元できる", out != null && out!!.contentEquals(orig))
    }

    println("\n[M7] ChunkAssembler — 攻撃耐性（2026-07-18のリモートDoS修正）")
    run {
        val a = ChunkAssembler()
        check("total=3 なのに idx=5 → null（NPEで落ちない）",
              a.add(ChunkPacket("g3", 5, 3, b64(byteArrayOf(1)))) == null)
        check("負のidx → null", a.add(ChunkPacket("g4", -1, 3, b64(byteArrayOf(1)))) == null)
        check("total=0 → null", a.add(ChunkPacket("g5", 0, 0, b64(byteArrayOf(1)))) == null)
        check("total上限超過 → null", a.add(ChunkPacket("g6", 0, 999, b64(byteArrayOf(1)))) == null)
        check("groupId空 → null", a.add(ChunkPacket("", 0, 1, b64(byteArrayOf(1)))) == null)
        check("groupId長すぎ → null", a.add(ChunkPacket("x".repeat(65), 0, 1, b64(byteArrayOf(1)))) == null)
        check("不正base64 → null", a.add(ChunkPacket("g7", 0, 1, "!!!not-base64!!!")) == null)
    }

    println("\n[M8] ChunkAssembler — totalの矛盾を拒否")
    run {
        val a = ChunkAssembler()
        a.add(ChunkPacket("g8", 0, 3, b64(byteArrayOf(1))))
        check("同じgroupIdで異なるtotalは拒否",
              a.add(ChunkPacket("g8", 1, 5, b64(byteArrayOf(2)))) == null)
    }

    println("\n[M9] ChunkPacket の往復")
    run {
        val p = ChunkPacket("gid-1", 2, 7, b64("test".toByteArray()))
        val back = ChunkPacket.fromBytes(p.toBytes())
        check("往復して同一", back != null && back.groupId == "gid-1" && back.chunkIdx == 2 && back.chunkTotal == 7)
        check("t!=mc は拒否", ChunkPacket.fromBytes("{\"t\":\"xx\"}".toByteArray()) == null)
    }

    println("\n[M10] notification packets obey negotiated MTU and reassemble")
    run {
        val bytes = ByteArray(1500) { (it % 251).toByte() }
        for (mtu in listOf(128, 247, 517)) {
            val packets = notificationPackets(bytes, mtu)!!
            check("MTU $mtu bound", packets.all { it.size <= minOf(mtu-3, 509) })
            val assembler = ChunkAssembler()
            var result: ByteArray? = null
            packets.forEach { result = assembler.add(ChunkPacket.fromBytes(it)!!) ?: result }
            check("MTU $mtu reassembly", result?.contentEquals(bytes) == true)
        }
        check("small payload remains intact", notificationPackets(byteArrayOf(1,2),23)!!.single().contentEquals(byteArrayOf(1,2)))
        check("minimum MTU defers rather than truncates", notificationPackets(bytes,23) == null)
    }

    println("\n──────────────\n  PASS $pass / FAIL $fail\n")
    if (fail > 0) kotlin.system.exitProcess(1)
}

