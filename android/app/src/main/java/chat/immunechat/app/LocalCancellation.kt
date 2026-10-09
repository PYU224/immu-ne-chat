package chat.immunechat.app

/** Main-thread coordinator shared by BLE receipt and UI cancellation. */
internal class LocalCancellation(now: () -> Long) {
    private val terminals = AttachmentTerminals(now)
    data class Result(val status: String, val first: Boolean, val notification: String)
    fun complete(peer: String, gid: String) { terminals.finish(peer, gid, "complete") }
    fun state(peer: String, gid: String) = terminals.state(peer, gid)
    fun cancel(peer: String, gid: String, notifyPeer: Boolean,
               stopLocal: () -> Unit, sendRemote: () -> Boolean): Result {
        return finish(peer, gid, "cancelled", notifyPeer, stopLocal, sendRemote)
    }
    fun fail(peer: String, gid: String, notifyPeer: Boolean,
             stopLocal: () -> Unit, sendRemote: () -> Boolean): Result =
        finish(peer, gid, "failed", notifyPeer, stopLocal, sendRemote)
    private fun finish(peer: String, gid: String, state: String, notifyPeer: Boolean,
                       stopLocal: () -> Unit, sendRemote: () -> Boolean): Result {
        terminals.state(peer, gid)?.let { return Result(it, false, "not_requested") }
        // Commit before callbacks: synchronous echo/reentrant UI calls must also stop here.
        terminals.finish(peer, gid, state)
        stopLocal()
        val sent = if (!notifyPeer) "not_requested" else if (sendRemote()) "enqueued" else "failed"
        return Result(state, true, sent)
    }
}

