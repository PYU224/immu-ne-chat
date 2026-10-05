package chat.immunechat.app

/** Bounded retries for encrypted BLE controls. No payload or key is retained here. */
class FileHandshakeAssist(private val clock: () -> Long) {
    data class Attempt(val peer: String, val gid: String, val kind: String, val attempt: Int)
    private data class Pending(val peer: String, val kind: String, val until: Long,
                               var next: Long, var attempts: Int = 0)
    private val pending = mutableMapOf<String, Pending>()

    @Synchronized fun begin(peer: String, gid: String, kind: String) {
        require(kind == "nan_accept" || kind == "nan_ready")
        if (pending.containsKey(gid)) return // duplicates cannot extend the deadline
        val now = clock()
        pending[gid] = Pending(peer, kind, now + 45_000, now)
    }

    @Synchronized fun due(): List<Attempt> {
        val now = clock()
        pending.entries.removeAll { now >= it.value.until }
        return pending.mapNotNull { (gid, p) ->
            if (now < p.next) null else {
                p.next = now + 3_000 // no burst of catch-up sends after suspension
                Attempt(p.peer, gid, p.kind, ++p.attempts)
            }
        }
    }

    @Synchronized fun contains(gid: String): Boolean = pending[gid]?.let { clock() < it.until } == true
    @Synchronized fun remove(gid: String) { pending.remove(gid) }
}
