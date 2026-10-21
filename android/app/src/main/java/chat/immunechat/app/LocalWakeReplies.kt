package chat.immunechat.app

/** A reply belongs to a peer and one attempt. Completion also suppresses a late
 * wake packet already in flight. Synchronized: GATT queue guards run off-main. */
internal class LocalWakeReplies {
    data class Reply(val peer: String, val request: String, val expires: Long, var next: Long = 0)
    private val replies = mutableMapOf<Pair<String,String>, Reply>()
    private val completed = mutableMapOf<Pair<String,String>, Long>()
    @Synchronized fun prune(now: Long) {
        replies.entries.removeAll { now >= it.value.expires }
        completed.entries.removeAll { now >= it.value }
    }
    @Synchronized fun begin(peer: String, request: String, now: Long): Boolean {
        prune(now)
        val key = peer to request
        if (completed.containsKey(key)) return false
        if (replies.containsKey(key)) return true // duplicate cannot extend the deadline
        if (replies.size >= 8) return false
        replies[key] = Reply(peer, request, now + 20_000)
        return true
    }
    @Synchronized fun complete(peer: String, request: String, now: Long): Boolean {
        prune(now)
        val key = peer to request
        val removed = replies.remove(key) != null
        if (completed.size >= 128) completed.remove(completed.keys.first())
        completed[key] = now + 120_000
        return removed
    }
    @Synchronized fun current(peer: String, request: String, now: Long): Boolean =
        replies[peer to request]?.let { now < it.expires } ?: false
    @Synchronized fun due(now: Long, available: (String) -> Boolean): List<Reply> {
        prune(now)
        return replies.values.filter { now >= it.next && available(it.peer) }.map {
            it.next = now + 3_000
            it.copy()
        }
    }
    @Synchronized fun isNotEmpty(): Boolean = replies.isNotEmpty()
    @Synchronized fun clear() { replies.clear(); completed.clear() }
}
