package chat.immunechat.app

import java.util.Base64

/** A single NAN follow-up carrying the same authenticated ready envelope as BLE. */
internal object LocalReadyFrame {
    private val magic = byteArrayOf(0x49, 0x43, 0x52, 1)
    private const val HEADER = 4 + 32
    private const val MAX_FRAME = 255
    private const val GCM_OVERHEAD = 12 + 16
    private val pubkey = Regex("[0-9a-f]{64}")
    private const val HEX = "0123456789abcdef"

    fun encode(sender: String, sealed: String): ByteArray {
        require(pubkey.matches(sender) && sealed.startsWith("IC4:"))
        val ciphertext = Base64.getDecoder().decode(sealed.substring(4))
        require(ciphertext.size in GCM_OVERHEAD..(MAX_FRAME - HEADER))
        return magic + sender.chunked(2).map { it.toInt(16).toByte() }.toByteArray() + ciphertext
    }

    fun matches(bytes: ByteArray): Boolean =
        bytes.size >= magic.size && magic.indices.all { bytes[it] == magic[it] }

    fun decode(bytes: ByteArray): Pair<String, String> {
        require(matches(bytes) && bytes.size in (HEADER + GCM_OVERHEAD)..MAX_FRAME)
        val sender = buildString(64) {
            for (i in magic.size until HEADER) {
                val b = bytes[i].toInt() and 255
                append(HEX[b ushr 4])
                append(HEX[b and 15])
            }
        }
        return sender to ("IC4:" + Base64.getEncoder().encodeToString(bytes.copyOfRange(HEADER, bytes.size)))
    }
}
