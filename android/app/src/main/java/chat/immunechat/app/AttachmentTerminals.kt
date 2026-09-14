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
