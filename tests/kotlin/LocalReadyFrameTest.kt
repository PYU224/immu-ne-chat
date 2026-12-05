package chat.immunechat.app

import java.util.Base64
import java.util.UUID

fun main() {
    val sender = "0123456789abcdef".repeat(4)
    val recipient = "a".repeat(64)
    val key = ByteArray(32) { it.toByte() }
    val gid = "a".repeat(48)
    val body = """{"t":"ready","gid":"$gid","issued":1794403854000,"nonce":"${UUID.randomUUID()}"}"""
    val sealed = LocalCipher.seal(key, sender, recipient, body)
    val frame = LocalReadyFrame.encode(sender, sealed)
    check(frame.size <= 255 && LocalReadyFrame.matches(frame))
    val (peer, envelope) = LocalReadyFrame.decode(frame)
    check(peer == sender && envelope == sealed && LocalCipher.open(key, peer, recipient, envelope) == body)
    val tampered = frame.copyOf().apply { this[4] = (this[4].toInt() xor 1).toByte() }
    val (wrongPeer, copy) = LocalReadyFrame.decode(tampered)
    check(runCatching { LocalCipher.open(key, wrongPeer, recipient, copy) }.isFailure)
    check(!LocalReadyFrame.matches("""{"_type":"file_meta"}""".toByteArray()))
    check(runCatching { LocalReadyFrame.decode(frame.copyOf(20)) }.isFailure)
    check(runCatching { LocalReadyFrame.decode(frame.copyOf(256)) }.isFailure)
    check(runCatching { LocalReadyFrame.encode(sender, "IC4:" + Base64.getEncoder().encodeToString(ByteArray(256))) }.isFailure)
    println("PASS authenticated ready fits one NAN follow-up, sender binding, bounds and legacy frame recognition")

    // Short texts travel as a text frame; the kind is not interchangeable with ready.
    check(!LocalReadyFrame.isText(frame))
    val mid = "msg_1796477560969_5026hrjsywk"
    val shortText = LocalCipher.seal(key, sender, recipient, """{"t":"text","mid":"$mid","text":"こんにちは、今どこ？"}""")
    check(LocalReadyFrame.fits(shortText))
    val textFrame = LocalReadyFrame.encode(sender, shortText, text = true)
    check(textFrame.size <= 255 && LocalReadyFrame.matches(textFrame) && LocalReadyFrame.isText(textFrame))
    check(LocalReadyFrame.decode(textFrame) == (sender to shortText))
    val receipt = LocalCipher.seal(key, sender, recipient, """{"t":"ack","mid":"$mid"}""")
    check(LocalReadyFrame.fits(receipt))
    // About 45 Japanese characters fit; anything longer must take another route.
    val fitting = (1..200).last { LocalReadyFrame.fits(LocalCipher.seal(key, sender, recipient,
        """{"t":"text","mid":"$mid","text":"${"あ".repeat(it)}"}""")) }
    check(fitting in 40..60) { "fitting=$fitting" }
    val longText = LocalCipher.seal(key, sender, recipient, """{"t":"text","mid":"$mid","text":"${"あ".repeat(fitting + 1)}"}""")
    check(!LocalReadyFrame.fits(longText) && runCatching { LocalReadyFrame.encode(sender, longText, text = true) }.isFailure)
    check(!LocalReadyFrame.fits("not sealed") && !LocalReadyFrame.fits("IC4:%%%"))
    println("PASS short text and receipt fit one NAN follow-up ($fitting Japanese characters), kinds distinct, long texts refused")
}
