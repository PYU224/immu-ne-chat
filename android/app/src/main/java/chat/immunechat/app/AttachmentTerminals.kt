package chat.immunechat.app

/** Called under the plugin monitor together with registry changes. IDs must never be reused. */
internal class AttachmentTerminals(private val now: () -> Long) {
    private data class Entry(val state: String, val expires: Long)
    private val entries = LinkedHashMap<String, Entry>()
    fun state(peer: String, gid: String): String? {
        entries.entries.removeAll { it.value.expires <= now() }
        return entries["$peer:$gid"]?.state
    }
    fun finish(peer: String, gid: String, nextState: String): String {
        val previous = state(peer, gid)
        if (previous != null) return previous
        if (entries.size >= 1024) entries.remove(entries.keys.first())
        entries["$peer:$gid"] = Entry(nextState, now() + 600_000L)
        return nextState
    }
}

internal const val ATTACHMENT_VERIFIED_RECEIPT = 0x06

internal fun requireAttachmentReceipt(protocolVersion: Int, receipt: Int) {
    if (protocolVersion == 2 && receipt != ATTACHMENT_VERIFIED_RECEIPT) {
        throw java.io.IOException("receiver did not confirm verified attachment")
    }
}


/** The receiver keeps its NAN request alive until this confirmation is read (or timeout).
 * Old senders half-close before the receipt: EOF remains a compatible receiver fallback.
 */
internal const val ATTACHMENT_RECEIPT_SEEN = 0x07
internal fun confirmAttachmentReceipt(output: java.io.OutputStream) {
    output.write(ATTACHMENT_RECEIPT_SEEN)
    output.flush()
}
internal fun awaitAttachmentReceiptSeen(input: java.io.InputStream): Boolean =
    input.read() == ATTACHMENT_RECEIPT_SEEN

internal const val ATTACHMENT_CLOSE_TIMEOUT_MS = 5_000

internal enum class ReceiptConfirmation {
    CONFIRMED, LEGACY_EOF, UNEXPECTED_BYTE, TIMED_OUT, CONNECTION_CLOSED, SEND_FAILED
}

/** Called only after verification and durable storage. Send failure and subsequent
 * confirmation-read failure are separate outcomes; neither erases the saved file.
 * The caller configures a bounded socket read timeout.
 */
internal fun returnVerifiedAttachmentReceipt(
    input: java.io.InputStream,
    output: java.io.OutputStream,
    onSent: () -> Unit,
): ReceiptConfirmation {
    try {
        output.write(ATTACHMENT_VERIFIED_RECEIPT)
        output.flush()
    } catch (_: java.io.IOException) { return ReceiptConfirmation.SEND_FAILED }
    onSent()
    return try {
        when (input.read()) {
            ATTACHMENT_RECEIPT_SEEN -> ReceiptConfirmation.CONFIRMED
            -1 -> ReceiptConfirmation.LEGACY_EOF
            else -> ReceiptConfirmation.UNEXPECTED_BYTE
        }
    } catch (_: java.net.SocketTimeoutException) { ReceiptConfirmation.TIMED_OUT }
    catch (_: java.io.IOException) { ReceiptConfirmation.CONNECTION_CLOSED }
}

internal enum class AttachmentClose {
    PEER_CLOSED, UNEXPECTED_BYTE, TIMED_OUT, CONNECTION_CLOSED, CONFIRM_SEND_FAILED
}

/** A verified receipt is the success gate. After it, keep the NAN request alive
 * while returning 0x07 and waiting for the receiver's EOF. This final wait is
 * cleanup only: timeout/reset cannot revoke verified delivery.
 */
internal fun finishVerifiedAttachmentSend(
    receipt: Int,
    input: java.io.InputStream,
    output: java.io.OutputStream,
    halfClose: () -> Unit,
): AttachmentClose {
    requireAttachmentReceipt(2, receipt)
    try { confirmAttachmentReceipt(output) }
    catch (_: java.io.IOException) { return AttachmentClose.CONFIRM_SEND_FAILED }
    return try {
        halfClose()
        if (input.read() == -1) AttachmentClose.PEER_CLOSED else AttachmentClose.UNEXPECTED_BYTE
    } catch (_: java.net.SocketTimeoutException) { AttachmentClose.TIMED_OUT }
    catch (_: java.io.IOException) { AttachmentClose.CONNECTION_CLOSED }
}
