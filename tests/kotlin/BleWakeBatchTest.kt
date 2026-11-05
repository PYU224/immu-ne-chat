package chat.immunechat.blemesh

private data class Advertisement(val address: String, val observed: Long, val rssi: Int)

fun main() {
    fun batch(vararg ads: Advertisement) = BleWakeBatch.latestByAddress(
        ads.toList(), { it.address }, { it.observed })
    check(BleWakeBatch.reportDelay(true, false) == 5_000L)
    check(BleWakeBatch.reportDelay(false, false) == 0L)
    check(BleWakeBatch.reportDelay(true, true) == 0L)
    check(batch().isEmpty())
    val old = Advertisement("A", 10, -80)
    val fresh = Advertisement("A", 30, -45)
    val second = Advertisement("B", 20, -60)
    // Unordered batches retain freshest RSSI, distinct/new devices and deterministic order.
    check(batch(fresh, second, old) == listOf(fresh, second))
    check(batch(old, second, fresh) == listOf(fresh, second))
    check(batch(old, old, old) == listOf(old))
    // No cross-delivery cache: reconnect/discovery can act on the next delivery.
    check(batch(fresh) == listOf(fresh))
    check(batch(fresh) == listOf(fresh))
    val rotated = Advertisement("A-new", 40, -50)
    check(batch(fresh, rotated) == listOf(fresh, rotated))
    val burst = (1..10_000).map { Advertisement("A", it.toLong(), -60) }
    check(BleWakeBatch.latestByAddress(burst.reversed(), { it.address }, { it.observed }) == listOf(burst.last()))
    println("BleWakeBatch: all checks passed")
}
