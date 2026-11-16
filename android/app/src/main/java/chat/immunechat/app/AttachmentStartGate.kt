package chat.immunechat.app

internal enum class AttachmentStart { WAIT_READY, WAIT_PEER, WAIT_SLOT, START, EXPIRED }

/** Control packets transported over NAN occupy the same peer slot as image bytes.
 * A ready receipt is consent, not proof that that slot has already been released. */
internal fun attachmentStart(now: Long, deadline: Long, ready: Boolean,
                             freshSubscribePeer: Boolean, peerBusy: Boolean): AttachmentStart = when {
    now >= deadline -> AttachmentStart.EXPIRED
    !ready -> AttachmentStart.WAIT_READY
    !freshSubscribePeer -> AttachmentStart.WAIT_PEER
    peerBusy -> AttachmentStart.WAIT_SLOT
    else -> AttachmentStart.START
}

/** Per approved transfer, shared by the consent wait and metadata retries. */
internal class AttachmentDiscovery {
    private var nextRefreshAt: Long? = null
    var refreshes = 0
        private set

    fun refreshIfDue(now: Long, refresh: () -> Boolean) {
        val due = nextRefreshAt
        if (due == null) {
            nextRefreshAt = now + 3_000
            return
        }
        if (now < due || refreshes >= 3 || !refresh()) return
        refreshes++
        nextRefreshAt = now + 15_000
    }
}
