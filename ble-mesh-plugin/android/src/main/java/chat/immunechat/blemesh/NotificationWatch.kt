package chat.immunechat.blemesh

/**
 * Notices a GATT client that no longer receives notifications.
 *
 * Android can drop an app's notification registration while the connection stays up and
 * writes keep working. Peers announce themselves by notification every 30 s, so a longer
 * silence means a lost registration or a sleeping peer; registering again is harmless.
 */
internal class NotificationWatch(startedAt: Long) {
    companion object { const val SILENT_MS = 75_000L }
    enum class Check { OK, FIRST_SILENT, STILL_SILENT }
    private var last = startedAt
    private var silent = false

    /** Returns how long the link was silent if this notification ends a silence. */
    @Synchronized fun received(now: Long): Long? {
        val gap = now - last
        last = now
        return if (silent) { silent = false; gap } else null
    }

    @Synchronized fun check(now: Long): Check = when {
        now - last < SILENT_MS -> Check.OK
        silent -> Check.STILL_SILENT
        else -> { silent = true; Check.FIRST_SILENT }
    }
}
