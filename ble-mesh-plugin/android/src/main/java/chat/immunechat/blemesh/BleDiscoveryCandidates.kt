package chat.immunechat.blemesh

/** Unresolved discovery evidence only. Times are elapsedRealtime milliseconds,
 * never delivery time or wall-clock time. Live/identified peers are owned elsewhere. */
internal class BleDiscoveryCandidates(
    private val capacity: Int = 64,
    private val retentionMs: Long = 120_000L
) {
    companion object {
        const val CONNECT_MAX_AGE_MS = 30_000L

        fun isFresh(observedMs: Long, nowMs: Long): Boolean =
            observedMs > 0L && observedMs <= nowMs && nowMs - observedMs <= CONNECT_MAX_AGE_MS

        fun shouldDisableBatching(reportDelayMs: Long, newestMs: Long, nowMs: Long): Boolean =
            reportDelayMs > 0L && newestMs > 0L && newestMs <= nowMs &&
                nowMs - newestMs > CONNECT_MAX_AGE_MS
    }

    private data class Entry(var observedMs: Long, val generation: Long)
    private val entries = LinkedHashMap<String, Entry>()
    private var nextGeneration = 0L

    init { require(capacity > 0 && retentionMs >= CONNECT_MAX_AGE_MS) }

    @Synchronized fun observe(address: String, observedMs: Long, nowMs: Long): Boolean {
        if (!isFresh(observedMs, nowMs)) return false
        val existing = entries[address]
        if (existing != null) {
            existing.observedMs = maxOf(existing.observedMs, observedMs)
            return true
        }
        // Do not rotate out still-fresh entries and reset their retry budgets.
        if (entries.size >= capacity) return false
        entries[address] = Entry(observedMs, ++nextGeneration)
        return true
    }

    @Synchronized fun canConnect(address: String, nowMs: Long): Boolean =
        entries[address]?.let { isFresh(it.observedMs, nowMs) } == true

    @Synchronized fun generation(address: String): Long? = entries[address]?.generation

    @Synchronized fun prune(nowMs: Long, protectedAddresses: Set<String>): List<String> {
        val expired = entries.filter { (address, entry) ->
            address !in protectedAddresses && nowMs - entry.observedMs > retentionMs
        }.keys.toList()
        expired.forEach { entries.remove(it) }
        return expired
    }

    @Synchronized fun remove(address: String) { entries.remove(address) }
    @Synchronized fun clear() { entries.clear() } // Never reuse a retired generation.
    @Synchronized fun size(): Int = entries.size
}
