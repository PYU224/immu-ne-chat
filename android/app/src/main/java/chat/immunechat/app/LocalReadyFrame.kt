package chat.immunechat.app

import java.util.Base64

/** A single NAN follow-up carrying an authenticated v4 envelope, without a data path.
 * Ready frames answer a file offer. Text frames carry a short message or its receipt:
 * a follow-up arrives in well under a second, while a data path takes about five. */
internal object LocalReadyFrame {
    private val readyMagic = byteArrayOf(0x49, 0x43, 0x52, 1)
    private val textMagic = byteArrayOf(0x49, 0x43, 0x54, 1)
    private const val MAGIC = 4
    private const val HEADER = MAGIC + 32
    private const val MAX_FRAME = 255
    private const val GCM_OVERHEAD = 12 + 16
    private val pubkey = Regex("[0-9a-f]{64}")
    private const val HEX = "0123456789abcdef"

    private fun ciphertext(sealed: String): ByteArray? =
        if (!sealed.startsWith("IC4:")) null else try { Base64.getDecoder().decode(sealed.substring(4)) } catch (_: IllegalArgumentException) { null }

    /** Whether a sealed envelope fits one follow-up frame. */
    fun fits(sealed: String): Boolean = ciphertext(sealed)?.size?.let { it in GCM_OVERHEAD..(MAX_FRAME - HEADER) } == true

    fun encode(sender: String, sealed: String, text: Boolean = false): ByteArray {
        require(pubkey.matches(sender) && fits(sealed))
        val magic = if (text) textMagic else readyMagic
        return magic + sender.chunked(2).map { it.toInt(16).toByte() }.toByteArray() + ciphertext(sealed)!!
    }

    private fun starts(bytes: ByteArray, magic: ByteArray) =
        bytes.size >= MAGIC && magic.indices.all { bytes[it] == magic[it] }

    fun matches(bytes: ByteArray): Boolean = starts(bytes, readyMagic) || starts(bytes, textMagic)

    fun isText(bytes: ByteArray): Boolean = starts(bytes, textMagic)

    fun decode(bytes: ByteArray): Pair<String, String> {
        require(matches(bytes) && bytes.size in (HEADER + GCM_OVERHEAD)..MAX_FRAME)
        val sender = buildString(64) {
            for (i in MAGIC until HEADER) {
                val b = bytes[i].toInt() and 255
                append(HEX[b ushr 4])
                append(HEX[b and 15])
            }
        }
        return sender to ("IC4:" + Base64.getEncoder().encodeToString(bytes.copyOfRange(HEADER, bytes.size)))
    }
}
