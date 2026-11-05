package chat.immunechat.blemesh

/** Applies only to discovery advertisements, never GATT messages or file data. */
internal object BleWakeBatch {
    const val REPORT_DELAY_MS = 5_000L

    fun reportDelay(supported: Boolean, disabled: Boolean): Long =
        if (supported && !disabled) REPORT_DELAY_MS else 0L

    // No cache survives a delivery: a disconnected or newly rotated address is
    // eligible again on the very next delivery. Timestamp order is not guaranteed.
    fun <T> latestByAddress(results: List<T>, address: (T) -> String,
                            timestamp: (T) -> Long): List<T> {
        val latest = LinkedHashMap<String, T>()
        for (result in results) {
            val key = address(result)
            val previous = latest[key]
            if (previous == null || timestamp(result) >= timestamp(previous)) latest[key] = result
        }
        return latest.values.toList()
    }
}
