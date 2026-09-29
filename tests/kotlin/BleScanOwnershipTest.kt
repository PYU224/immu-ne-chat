package chat.immunechat.blemesh

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

fun main() {
    var normal = false
    var enabled = true
    var wake = false
    val clear = { wake = false }
    fun register() = BleScanOwnership.registerWake({ enabled && !normal }, clear, { wake = true })
    check(register() && wake) // process restart, BLE enabled
    normal = true
    BleScanOwnership.startNormal(clear) { check(!wake) }
    check(!register() && !wake) // swipe while foreground service survives
    wake = true // stale registration from an earlier build
    check(!register() && !wake)
    normal = false
    enabled = false
    check(!register() && !wake) // late callback after switching to Nostr only
    enabled = true
    check(register() && wake)
    var started = false
    runCatching { BleScanOwnership.startNormal({ error("cleanup failed") }) { started = true } }
    check(!started) // don't add a normal scanner when cleanup failed

    // An active native engine hands discovery over without overlapping scanners.
    var callbackScanning = true
    wake = false
    BleScanOwnership.startWake({ callbackScanning = false }) {
        check(!callbackScanning)
        wake = true
    }
    check(wake && !callbackScanning)
    BleScanOwnership.startNormal(clear) { callbackScanning = true }
    check(callbackScanning && !wake)
    runCatching { BleScanOwnership.startWake({ error("stop failed") }) { wake = true } }
    check(!wake && callbackScanning)

    // A fallback registration already in flight must finish before normal startup clears it.
    val entered = CountDownLatch(1)
    val release = CountDownLatch(1)
    val completed = CountDownLatch(1)
    val errors = java.util.concurrent.ConcurrentLinkedQueue<Throwable>()
    val fallback = thread {
        try {
            BleScanOwnership.registerWake({ true }, clear) {
                entered.countDown()
                check(release.await(5, TimeUnit.SECONDS))
                wake = true
            }
        } catch (e: Throwable) { errors.add(e) }
    }
    check(entered.await(5, TimeUnit.SECONDS))
    val startup = thread {
        try { BleScanOwnership.startNormal(clear) { check(!wake); started = true } }
        catch (e: Throwable) { errors.add(e) }
        finally { completed.countDown() }
    }
    check(!completed.await(100, TimeUnit.MILLISECONDS))
    release.countDown()
    fallback.join(5000)
    startup.join(5000)
    check(!fallback.isAlive && !startup.isAlive && errors.isEmpty() && started && !wake)
    println("BleScanOwnership lifecycle and concurrency tests passed")
}
