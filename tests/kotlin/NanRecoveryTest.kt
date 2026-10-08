package chat.immunechat.app

fun main() {
    var now = 0L
    val freshness = NanDiscoveryFreshness { now }
    val oldSession = Any(); val newSession = Any()
    // Peer handles have value equality. Recreated callback objects must invalidate the same peer.
    data class Handle(val id: Int)
    freshness.found(oldSession, Handle(7))
    check(freshness.fresh(oldSession, Handle(7)))
    freshness.lost(oldSession, Handle(7))
    check(!freshness.fresh(oldSession, Handle(7)))
    freshness.found(oldSession, Handle(7))
    check(!freshness.fresh(newSession, Handle(7)))
    now = 30_001
    check(!freshness.fresh(oldSession, Handle(7)))
    freshness.found(newSession, Handle(7))
    freshness.forget(oldSession)
    check(freshness.fresh(newSession, Handle(7)))
    freshness.clear()
    check(!freshness.fresh(newSession, Handle(7)))

    // Cache miss -> rediscovery -> request rejected -> rediscovery -> one retry, then stop.
    now = 0
    val recovery = NanPathRecovery { now }
    check(recovery.ready())
    check(recovery.next(false) == NanPathRecovery.Decision.WAIT)
    now = 1_000
    check(recovery.next(true) == NanPathRecovery.Decision.START)
    check(recovery.attempt == 1 && recovery.current(1))
    check(recovery.next(true) == NanPathRecovery.Decision.IGNORE)
    check(recovery.failed(1))
    check(recovery.hasStarted()) // Late accept-send failure stays obsolete during rediscovery.
    check(!recovery.current(1) && !recovery.failed(1))
    check(recovery.next(false) == NanPathRecovery.Decision.WAIT)
    now = 2_000
    check(recovery.next(true) == NanPathRecovery.Decision.START)
    check(recovery.attempt == 2 && recovery.current(2))
    check(!recovery.failed(1)) // Late callback from the first request cannot fail the retry.
    check(recovery.failed(2))
    check(recovery.next(true) == NanPathRecovery.Decision.FAIL)

    now = 0
    val waiting = NanPathRecovery { now }
    check(waiting.ready())
    now = 11_000
    check(!waiting.ready()) // Duplicate BLE/NAN ready cannot extend the discovery deadline.
    now = 12_000
    check(waiting.next(true) == NanPathRecovery.Decision.FAIL)

    now = 0
    val deadline = NanPathRecovery { now }
    deadline.ready(); check(deadline.next(true) == NanPathRecovery.Decision.START)
    now = 59_000
    deadline.failed(1)
    now = 60_000
    check(deadline.next(true) == NanPathRecovery.Decision.FAIL)

    val cancelled = NanPathRecovery { now }
    cancelled.ready(); cancelled.next(true); cancelled.close()
    check(!cancelled.current(1) && !cancelled.failed(1))
    check(!cancelled.ready() && cancelled.next(true) == NanPathRecovery.Decision.IGNORE)

    // The fallback deadline applies even after NAN has begun, and only one route can finish.
    now = 0
    val short = TextSendBudget({ now }, true)
    now = 4_999; check(!short.expired())
    now = 5_000; check(short.expired() && short.finish())
    check(!short.finish()) // late NAN success after fallback
    val nanWon = TextSendBudget({ now }, true)
    check(nanWon.finish())
    now += 5_000; check(nanWon.expired() && !nanWon.finish())
    val longText = TextSendBudget({ now }, false)
    now += 5_000; check(!longText.expired())
    now += 15_000; check(longText.expired())
    println("NanRecovery: discovery loss, stale sessions/callbacks, retry bounds, cancellation and text deadlines passed")
}
