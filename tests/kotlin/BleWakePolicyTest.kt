package chat.immunechat.blemesh

fun main() {
    var now = 100_000L
    var stored = BleWakeState()
    fun load() = BleWakePolicy(stored, 10, now)
    val first = load()
    check(first.reserve())
    check(first.failed() == 60_000L)
    check(first.claimNotification())
    stored = first.state

    // Model 112 scan broadcasts AND process recreation: state is loaded afresh each time.
    repeat(112) {
        now += 100
        val broadcast = load()
        check(!broadcast.reserve())
        check(!broadcast.claimNotification())
        check(broadcast.state == stored) // suppressed events do not postpone recovery
    }
    now = stored.nextAttempt - 1
    check(!load().reserve())
    now++
    var attempt = load()
    check(attempt.reserve()) // an alarm and scan use this same reservation
    stored = attempt.state
    check(!load().reserve())
    check(attempt.failed() == 120_000L)
    stored = attempt.state
    for (delay in listOf(240_000L, 480_000L, 900_000L, 900_000L)) {
        now = stored.nextAttempt
        attempt = load()
        check(attempt.reserve())
        check(attempt.failed() == delay)
        check(!attempt.claimNotification())
        stored = attempt.state
    }

    // User opens the app / engine starts: reset allows the next independent recovery.
    stored = BleWakeState()
    attempt = load()
    check(attempt.reserve() && attempt.claimNotification())
    stored = attempt.state
    now += 14_999
    check(!load().reserve()) // successful request, engine restoration still pending
    now++
    check(load().reserve())
    check(BleWakePolicy(stored, 11, now).reserve()) // reboot even if uptime is higher
    check(BleWakePolicy(stored, 10, 1).reserve()) // fallback for a reset elapsed clock
    println("BleWakePolicy: burst/process death/shared reservation/backoff/notification/reset/reboot passed")
}
