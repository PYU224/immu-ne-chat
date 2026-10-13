package chat.immunechat.app

import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.RejectedExecutionException

/** Serial, bounded radio IO. The caller must dispatch completion back to its state owner. */
internal class LocalSendQueue(private val now: () -> Long) {
    private val executor = ThreadPoolExecutor(1, 1, 0, TimeUnit.MILLISECONDS,
        ArrayBlockingQueue<Runnable>(64), { task -> Thread(task, "local-ble-send").apply { isDaemon = true } },
        ThreadPoolExecutor.AbortPolicy())
    private val pending = mutableSetOf<String>()
    fun submit(key: String, valid: () -> Boolean, send: () -> Boolean, complete: (Boolean) -> Unit): Boolean {
        synchronized(pending) { if (!pending.add(key)) return false }
        val expires = now() + 15_000
        try {
            executor.execute {
                val ok = try { now() < expires && valid() && send() } catch (_: Exception) { false }
                synchronized(pending) { pending.remove(key) }
                complete(ok)
            }
        } catch (_: RejectedExecutionException) {
            synchronized(pending) { pending.remove(key) }
            return false
        }
        return true
    }
    fun shutdown() { executor.shutdown() }
}
