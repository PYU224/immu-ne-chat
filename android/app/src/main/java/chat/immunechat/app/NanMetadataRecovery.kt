package chat.immunechat.app

/** One bounded metadata exchange. A retry needs a new discovery, never a follow-up ACK.
 * Tokens reject callbacks from attempts that timed out; consent does not renew the deadline.
 */
internal class NanMetadataRecovery(private val now: () -> Long) {
    enum class Decision { SEND, WAIT, IGNORE, FAIL }
    private val deadline = now() + TOTAL_MS
    private var discoveryDeadline = deadline
    private var active = false
    private var delivered = false
    private var closed = false
    var attempt = 0; private set
    fun remaining() = (deadline - now()).coerceAtLeast(0)
    fun next(fresh: Boolean): Decision {
        if (closed || delivered || active) return Decision.IGNORE
        if (now() >= deadline || now() >= discoveryDeadline || attempt >= MAX_ATTEMPTS) return Decision.FAIL
        if (!fresh) return Decision.WAIT
        attempt++; active = true
        return Decision.SEND
    }
    fun current(token: Int) = !closed && active && !delivered && token == attempt
    fun failed(token: Int): Boolean {
        if (!current(token)) return false
        active = false
        discoveryDeadline = minOf(deadline, now() + DISCOVERY_MS)
        return true
    }
    fun succeeded(token: Int): Boolean {
        if (!current(token)) return false
        active = false; delivered = true
        return true
    }
    fun close() { closed = true; active = false }
    companion object {
        const val MAX_ATTEMPTS = 3
        const val TOTAL_MS = 60_000L
        const val DISCOVERY_MS = 20_000L
        const val CALLBACK_MS = 12_000L
    }
}
