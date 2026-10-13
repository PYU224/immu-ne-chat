package chat.immunechat.blemesh

/** Persisted across process death, but never across a device reboot. */
internal data class BleWakeState(
    val boot: Int = -1,
    val attemptedAt: Long = -1,
    val nextAttempt: Long = 0,
    val failures: Int = 0,
    val notified: Boolean = false,
)

internal class BleWakePolicy(initial: BleWakeState, private val boot: Int, private val now: Long) {
    var state = if (initial.boot != boot || initial.attemptedAt > now) BleWakeState(boot = boot) else initial
        private set

    fun reserve(): Boolean {
        if (now < state.nextAttempt) return false
        // startForegroundService returns before onStartCommand restores the engine.
        // Coalesce scan broadcasts during that interval as well as after a rejection.
        state = state.copy(attemptedAt = now, nextAttempt = now + 15_000)
        return true
    }

    fun failed(): Long {
        val failures = (state.failures + 1).coerceAtMost(5)
        val delay = (60_000L shl (failures - 1)).coerceAtMost(900_000L)
        state = state.copy(failures = failures, nextAttempt = now + delay)
        return delay
    }

    fun claimNotification(): Boolean {
        if (state.notified) return false
        state = state.copy(notified = true)
        return true
    }
}
