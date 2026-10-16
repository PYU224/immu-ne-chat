package chat.immunechat.app

internal enum class AttachmentStart { WAIT_READY, WAIT_PEER, WAIT_SLOT, START, EXPIRED }

/** Control packets transported over NAN occupy the same peer slot as image bytes.
 * A ready receipt is consent, not proof that that slot has already been released. */
internal fun attachmentStart(now: Long, deadline: Long, ready: Boolean,
                             peerKnown: Boolean, peerBusy: Boolean): AttachmentStart = when {
    now >= deadline -> AttachmentStart.EXPIRED
    !ready -> AttachmentStart.WAIT_READY
    !peerKnown -> AttachmentStart.WAIT_PEER
    peerBusy -> AttachmentStart.WAIT_SLOT
    else -> AttachmentStart.START
}
