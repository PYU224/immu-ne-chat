package chat.immunechat.app

/** Main-thread owner of an asynchronous attach. A late callback must close, never resurrect.
 * Kept Android-free so stop/attach/restart orderings can be tested deterministically.
 */
internal class AwareSessionOwner<S : Any>(private val closeSession: (S) -> Unit) {
    var session: S? = null; private set
    var generation = 0; private set
    private var closed = false
    private var starting = false
    private val waiters = mutableListOf<Pair<(S) -> Unit, () -> Unit>>()
    fun current(token: Int) = !closed && generation == token

    fun ensure(start: ((S) -> Unit, () -> Unit) -> Unit, ready: (S) -> Unit, failed: () -> Unit) {
        if (closed) { failed(); return }
        session?.let { ready(it); return }
        waiters.add(ready to failed)
        if (starting) return
        starting = true
        generation++
        val token = generation
        val failure = {
            if (current(token) && starting) {
                starting = false
                val pending = waiters.toList(); waiters.clear()
                pending.forEach { it.second() }
            }
        }
        try {
            start({ value ->
                if (!current(token) || !starting) {
                    if (session !== value) closeSession(value)
                } else {
                    session = value; starting = false
                    val pending = waiters.toList(); waiters.clear()
                    pending.forEach { if (current(token)) it.first(value) else it.second() }
                }
            }, failure)
        } catch (_: Exception) { failure() }
    }

    fun invalidate(permanent: Boolean = false) {
        generation++
        closed = closed || permanent
        starting = false
        val old = session; session = null
        val pending = waiters.toList(); waiters.clear()
        old?.let(closeSession)
        pending.forEach { it.second() }
    }
}
