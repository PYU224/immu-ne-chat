package chat.immunechat.blemesh

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** A late response cannot turn a timed-out probe into a successful one. */
internal class BleConnectionProbe(private val expectedPubkey: String?) {
    private val completed = CountDownLatch(1)
    private var closed = false
    @Volatile var valid = false
        private set

    @Synchronized fun complete(success: Boolean, pubkey: String?) {
        if (closed) return
        valid = success && expectedPubkey != null && pubkey == expectedPubkey
        closed = true
        completed.countDown()
    }

    fun await(timeoutMs: Long): Boolean {
        val arrived = completed.await(timeoutMs, TimeUnit.MILLISECONDS)
        synchronized(this) {
            closed = true
            if (!arrived) valid = false
            return valid
        }
    }
}
