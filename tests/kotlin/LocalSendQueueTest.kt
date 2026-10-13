package chat.immunechat.app

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

fun main() {
    val clock = AtomicLong(0)
    val queue = LocalSendQueue { clock.get() }
    val blocked = CountDownLatch(1); val release = CountDownLatch(1); val complete = CountDownLatch(1)
    val caller = Thread.currentThread()
    check(queue.submit("slow", { true }, {
        check(Thread.currentThread() !== caller)
        blocked.countDown(); check(release.await(3, TimeUnit.SECONDS)); true
    }, { check(it); complete.countDown() }))
    check(blocked.await(1, TimeUnit.SECONDS))
    // The caller can still process input/cancellation while the radio is blocked.
    check(!queue.submit("slow", { true }, { error("duplicate") }, {}))
    val accountValid = AtomicBoolean(true); val staleDone = CountDownLatch(1)
    check(queue.submit("old-account", { accountValid.get() }, { error("stale account sent") }, {
        check(!it); staleDone.countDown()
    }))
    accountValid.set(false)
    // Saturation rejects immediately, never runs radio IO on the caller thread.
    repeat(63) { check(queue.submit("queued-$it", { false }, { error("invalid queued work") }, {})) }
    check(!queue.submit("overflow", { true }, { error("caller-runs would freeze UI") }, {}))
    release.countDown()
    check(complete.await(1, TimeUnit.SECONDS)); check(staleDone.await(1, TimeUnit.SECONDS))
    queue.shutdown()

    val expiryQueue = LocalSendQueue { clock.get() }
    val gate = CountDownLatch(1); val started = CountDownLatch(1); val expired = CountDownLatch(1)
    check(expiryQueue.submit("block", { true }, { started.countDown(); gate.await(3, TimeUnit.SECONDS) }, {}))
    check(started.await(1, TimeUnit.SECONDS))
    check(expiryQueue.submit("expired", { true }, { error("expired request sent") }, { check(!it); expired.countDown() }))
    clock.set(15_000); gate.countDown()
    check(expired.await(1, TimeUnit.SECONDS)); expiryQueue.shutdown()
    println("LocalSendQueue: nonblocking caller, FIFO, duplicate/overflow rejection, stale account and expiry passed")
}
