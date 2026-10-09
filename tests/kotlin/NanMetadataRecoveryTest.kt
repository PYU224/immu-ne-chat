package chat.immunechat.app

fun main() {
    var now = 0L
    val recovery = NanMetadataRecovery { now }
    // Oct 9: metadata attempt -> service lost -> callback failure -> rediscovery.
    check(recovery.next(true) == NanMetadataRecovery.Decision.SEND)
    now = 2_273
    check(recovery.failed(1))
    check(recovery.next(false) == NanMetadataRecovery.Decision.WAIT)
    check(!recovery.succeeded(1)) // delayed callback cannot revive a failed attempt
    now = 10_079
    check(recovery.next(true) == NanMetadataRecovery.Decision.SEND)
    check(recovery.attempt == 2)
    check(!recovery.failed(1)) // obsolete callback must not tear down the second send
    check(recovery.succeeded(2))
    check(recovery.next(true) == NanMetadataRecovery.Decision.IGNORE)
    check(!recovery.failed(2))
    check(recovery.remaining() == 49_921L) // success does not extend total consent wait

    now = 0
    val unavailable = NanMetadataRecovery { now }
    check(unavailable.next(true) == NanMetadataRecovery.Decision.SEND)
    now = 100; check(unavailable.failed(1))
    now = 20_099; check(unavailable.next(false) == NanMetadataRecovery.Decision.WAIT)
    now = 20_100; check(unavailable.next(true) == NanMetadataRecovery.Decision.FAIL)

    now = 0
    val bounded = NanMetadataRecovery { now }
    repeat(3) {
        check(bounded.next(true) == NanMetadataRecovery.Decision.SEND)
        now += NanMetadataRecovery.CALLBACK_MS
        check(bounded.failed(it + 1)) // missing callbacks follow the same retry path
    }
    check(bounded.next(true) == NanMetadataRecovery.Decision.FAIL)
    check(bounded.attempt == 3)

    now = 0
    val total = NanMetadataRecovery { now }
    check(total.next(false) == NanMetadataRecovery.Decision.WAIT)
    now = 59_999; check(total.next(false) == NanMetadataRecovery.Decision.WAIT)
    now = 60_000; check(total.next(true) == NanMetadataRecovery.Decision.FAIL)

    now = 0
    val cancel = NanMetadataRecovery { now }
    check(cancel.next(true) == NanMetadataRecovery.Decision.SEND)
    cancel.close() // user cancellation, receiver acceptance, or session shutdown
    repeat(100) {
        check(!cancel.failed(1)); check(!cancel.succeeded(1))
        check(cancel.next(true) == NanMetadataRecovery.Decision.IGNORE)
    }
    println("NanMetadataRecovery: observed discovery-loss sequence, stale callbacks, deadlines, retry cap and close passed")
}
