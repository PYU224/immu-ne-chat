package chat.immunechat.blemesh

/** A foreground transition can recover a registered scan that stopped delivering results.
 * Never restart a healthy/recent scan, and do not add a background polling loop. */
internal fun shouldRefreshBleScan(now: Long, started: Long, lastResult: Long, active: Boolean): Boolean =
    !active || (now - started >= 30_000L && (lastResult == 0L || now - lastResult >= 30_000L))
