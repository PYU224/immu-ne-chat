package chat.immunechat.blemesh

/**
 * Decides which BLE events reach the WebView while the Activity is paused.
 *
 * Android freezes a hidden WebView after about a minute, but the foreground service
 * keeps scanning. Every event sent meanwhile is queued and handled at the next resume,
 * before anything else: 15,713 log entries kept the screen blocked for 11.7 s.
 * Received messages never pass through here; they are stored natively and always sent.
 */
internal class BridgeEventGate(private val now: () -> Long) {
    companion object { const val PEER_GRACE_MS = 60_000L }
    private var pausedAt: Long? = null
    private var peersDropped = false

    @Synchronized fun paused() { if (pausedAt == null) pausedAt = now() }

    /** Returns true when JS missed peer changes and must read the current peers again. */
    @Synchronized fun resumed(): Boolean {
        pausedAt = null
        return peersDropped.also { peersDropped = false }
    }

    /** Signal strength and diagnostics have no value after the fact. */
    @Synchronized fun allowTelemetry(): Boolean = pausedAt == null

    /** Peer changes still start retries until the WebView is frozen. */
    @Synchronized fun allowPeerChange(): Boolean {
        val since = pausedAt ?: return true
        if (now() - since < PEER_GRACE_MS) return true
        peersDropped = true
        return false
    }
}
