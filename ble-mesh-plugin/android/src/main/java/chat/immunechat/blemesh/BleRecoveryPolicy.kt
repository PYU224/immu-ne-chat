package chat.immunechat.blemesh

internal object BleRecoveryPolicy {
    const val FIRST_CHECK_MS = 15_000L
    const val BACKGROUND_CHECK_MS = 15 * 60_000L
    // Repeated background service starts must neither cancel nor postpone a pending check.
    fun deadline(now: Long, pending: Long, delay: Long): Long =
        if (pending > now && pending <= now + delay) pending else now + delay
    fun keepChecking(enabled: Boolean, background: Boolean) = enabled && background
}
