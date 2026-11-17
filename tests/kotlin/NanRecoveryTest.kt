package chat.immunechat.app

fun main() {
    val paths = NanPathRequests<Any>()
    val first = Any()
    val second = Any()
    paths.reserve(first, "peer")
    paths.reserve(second, "other")
    check(paths.release(first) {
        check(paths.hasPeer("peer")) // File IO finished, Android unregister still running.
    } == "returned")
    check(!paths.hasPeer("peer") && paths.hasPeer("other"))
    paths.reserve(first, "peer")
    check(paths.release(second) { throw IllegalArgumentException("expired request") } == "IllegalArgumentException")
    check(!paths.hasPeer("other") && paths.hasPeer("peer"))
    check(paths.release(second) { error("stale callback unregistered twice") } == "already_released")
    paths.release(first) {}
    check(!paths.isNotEmpty())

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
    check(recovery.next(false, 1) == NanPathRecovery.Decision.WAIT)
    now = 1_000
    check(recovery.next(true, 1) == NanPathRecovery.Decision.START)
    check(recovery.attempt == 1 && recovery.current(1))
    check(recovery.next(true, 1) == NanPathRecovery.Decision.IGNORE)
    check(recovery.failed(1))
    check(recovery.hasStarted()) // Late accept-send failure stays obsolete during rediscovery.
    check(!recovery.current(1) && !recovery.failed(1))
    check(recovery.next(false, 1) == NanPathRecovery.Decision.WAIT)
    now = 2_000
    check(recovery.next(true, 1) == NanPathRecovery.Decision.START)
    check(recovery.attempt == 2 && recovery.current(2))
    check(!recovery.failed(1)) // Late callback from the first request cannot fail the retry.
    check(recovery.failed(2))
    check(recovery.next(true, 1) == NanPathRecovery.Decision.FAIL)

    now = 0
    val waiting = NanPathRecovery { now }
    check(waiting.ready())
    now = 11_000
    check(!waiting.ready()) // Duplicate BLE/NAN ready cannot extend the discovery deadline.
    now = 12_000
    check(waiting.next(true, 1) == NanPathRecovery.Decision.FAIL)

    now = 0
    val deadline = NanPathRecovery { now }
    deadline.ready(); check(deadline.next(true, 1) == NanPathRecovery.Decision.START)
    now = 59_000
    deadline.failed(1)
    now = 60_000
    check(deadline.next(true, 1) == NanPathRecovery.Decision.FAIL)

    now = 0
    val coordinated = NanPathRecovery { now }
    check(coordinated.next(true, 1, fromDiscovery = true) == NanPathRecovery.Decision.IGNORE)
    check(coordinated.ready() && !coordinated.responderReady(1))
    check(coordinated.next(true, 1) == NanPathRecovery.Decision.START)
    check(coordinated.failed(1, coordinateRetry = true))
    check(!coordinated.ready()) // Delayed attempt-one ready cannot release the gate.
    check(coordinated.next(true, 1) == NanPathRecovery.Decision.AWAIT_RESPONDER)
    check(coordinated.next(true, 1, fromDiscovery = true) == NanPathRecovery.Decision.IGNORE)
    check(coordinated.responderReady(1) && !coordinated.responderReady(1))
    // Even a fresh discovery delivered on the pre-ack subscription cannot start attempt two.
    check(coordinated.requiresNewSubscription(1) && !coordinated.requiresNewSubscription(2))
    check(coordinated.next(true, 1) == NanPathRecovery.Decision.WAIT)
    check(coordinated.next(true, 1, fromDiscovery = true) == NanPathRecovery.Decision.IGNORE)
    check(coordinated.next(false, 2) == NanPathRecovery.Decision.WAIT)
    check(coordinated.next(true, 2, fromDiscovery = true) == NanPathRecovery.Decision.START)
    check(coordinated.next(true, 2, fromDiscovery = true) == NanPathRecovery.Decision.IGNORE)
    check(coordinated.next(true, 2) == NanPathRecovery.Decision.IGNORE) // scheduled poll after discovery
    check(coordinated.failed(2, coordinateRetry = true))
    check(coordinated.next(true, 1) == NanPathRecovery.Decision.FAIL)
    val missingAck = NanPathRecovery { now }
    missingAck.ready(); missingAck.next(true, 1); missingAck.failed(1, true)
    now += NanPathRecovery.DISCOVERY_MS
    check(!missingAck.responderReady(1) && missingAck.next(true, 1) == NanPathRecovery.Decision.FAIL)

    val cancelled = NanPathRecovery { now }
    cancelled.ready(); cancelled.next(true, 1); cancelled.close()
    check(!cancelled.current(1) && !cancelled.failed(1))
    check(!cancelled.ready() && cancelled.next(true, 1) == NanPathRecovery.Decision.IGNORE)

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
    now = 0
    val responder = NanResponderRecovery { now }
    check(responder.next() == 1 && responder.current(1))
    check(responder.next() == null) // duplicate approval cannot create a second listener
    check(responder.peerRetry(1, pathAvailable = true) == NanResponderRecovery.PeerRetry.ACK)
    check(responder.peerRetry(1, pathAvailable = false) == NanResponderRecovery.PeerRetry.REPLACE)
    check(!responder.mayRenewPublication(true, false)) // first request still registered
    check(responder.failed(1))
    check(responder.mayRenewPublication(true, false))
    check(!responder.mayRenewPublication(true, true)) // another transfer or send owns this publisher
    check(!responder.mayRenewPublication(false, false)) // independent legacy retry
    check(responder.peerRetry(1, false) == NanResponderRecovery.PeerRetry.IGNORE)
    check(responder.next() == 2)
    check(!responder.current(1) && !responder.failed(1)) // released callback is stale
    check(responder.current(2) && !responder.mayRenewPublication(true, false))
    check(responder.peerRetry(2, false) == NanResponderRecovery.PeerRetry.ACK)
    check(responder.peerRetry(2, true) == NanResponderRecovery.PeerRetry.ACK)
    check(responder.failed(2) && responder.next() == null) // two requests maximum
    val closedResponder = NanResponderRecovery { now }
    closedResponder.next(); closedResponder.close()
    check(!closedResponder.failed(1) && closedResponder.next() == null)
    val expiredResponder = NanResponderRecovery { now }
    expiredResponder.next(); expiredResponder.failed(1)
    now = 60_000; check(!expiredResponder.mayRenewPublication(true, false))
    check(expiredResponder.next() == null && expiredResponder.remaining() == 0L)
    check(preferStableResponder(2, 31, true))
    check(preferStableResponder(2, 37, true))
    check(!preferStableResponder(1, 37, true))
    check(!preferStableResponder(2, 30, true) && !preferStableResponder(2, 37, false))

    val routes = NanTextRoutePolicy { now }
    check(!routes.preferBle("peer"))
    routes.failed("peer"); check(routes.preferBle("peer") && !routes.preferBle("other"))
    now += 29_999; check(routes.preferBle("peer"))
    now++; check(!routes.preferBle("peer")) // NAN is retried after bounded cooldown
    routes.failed("peer"); routes.succeeded("peer"); check(!routes.preferBle("peer"))
    routes.failed("peer"); routes.clear(); check(!routes.preferBle("peer")) // account/mode change

    println("NanRecovery: discovery loss, stale sessions/callbacks, retry bounds, cancellation and text deadlines passed")
}

