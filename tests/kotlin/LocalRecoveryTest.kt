package chat.immunechat.app

import chat.immunechat.blemesh.shouldRefreshBleScan

fun main() {
    val failures = mutableListOf<Exception>()
    var pending = true
    var callback: (() -> Unit)? = null
    // Registration succeeds, but the actual platform operation fails later.
    runAwareOperation({ error("registration should succeed") }) {
        callback = { runAwareOperation({ failures += it; pending = false }) {
            throw SecurityException("Fine Location denied in background")
        } }
    }
    check(pending && failures.isEmpty())
    callback!!()
    check(!pending && failures.single() is SecurityException)
    var recovered = false
    runAwareOperation({ throw it }) { recovered = true }
    check(recovered)
    runAwareOperation({ failures += it }) { throw IllegalStateException("session closed") }
    check(failures.size == 2)
    check(!shouldRefreshBleScan(20_000, 0, 0, true))
    check(shouldRefreshBleScan(30_000, 0, 0, true))
    check(!shouldRefreshBleScan(90_000, 0, 85_000, true))
    check(shouldRefreshBleScan(90_000, 0, 50_000, true))
    check(!shouldRefreshBleScan(90_000, 85_000, 0, true))
    check(shouldRefreshBleScan(90_000, 85_000, 0, false))
    println("PASS local recovery: asynchronous permission/session failure, recovery, fresh/stale/stopped BLE scan")
}
