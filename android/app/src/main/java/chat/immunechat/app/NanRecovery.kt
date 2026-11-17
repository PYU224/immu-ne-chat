package chat.immunechat.app

import java.util.concurrent.ConcurrentHashMap

/** A transfer may leave the file registry on the IO thread before the main thread
 * unregisters its network callback. Keep the peer busy through that interval. */
internal class NanPathRequests<C : Any> {
    private val owners = ConcurrentHashMap<C, String>()
    fun reserve(callback: C, peer: String) { owners[callback] = peer }
    fun hasPeer(peer: String) = owners.containsValue(peer)
    fun isNotEmpty() = owners.isNotEmpty()

    // The engine registers and unregisters callbacks on its owner thread.
    fun release(callback: C, unregister: () -> Unit): String {
        if (!owners.containsKey(callback)) return "already_released"
        return try {
            unregister()
            "returned"
        } catch (e: Exception) {
            e.javaClass.simpleName
        } finally {
            owners.remove(callback)
        }
    }
}

/** Follow-up traffic is not evidence that the driver's discovery cache still exists. */
internal class NanDiscoveryFreshness(private val now: () -> Long) {
    private data class Key(val session: Any, val handle: Any)
    private val discovered = mutableMapOf<Key, Long>()
    @Synchronized fun found(session: Any, handle: Any) {
        val time = now()
        discovered.entries.removeAll { time - it.value !in 0..30_000L }
        val key = Key(session, handle)
        if (key !in discovered && discovered.size >= 1024) discovered.remove(discovered.keys.first())
        discovered[key] = time
    }
    @Synchronized fun lost(session: Any, handle: Any) { discovered.remove(Key(session, handle)) }
    @Synchronized fun forget(session: Any) { discovered.keys.removeAll { it.session === session } }
    @Synchronized fun clear() { discovered.clear() }
    @Synchronized fun fresh(session: Any, handle: Any): Boolean =
        discovered[Key(session, handle)]?.let { now() - it in 0..30_000L } == true
}

/** At most two network requests; each retry requires rediscovery. Duplicate ready does not reset it. */
internal class NanPathRecovery(private val now: () -> Long) {
    enum class Decision { START, WAIT, AWAIT_RESPONDER, IGNORE, FAIL }
    private var previousSubscribeEpoch: Int? = null
    private var awaitingResponder = false
    private var began = false
    private var closed = false
    private var active = false
    private var expires = 0L
    private var discoveryUntil = 0L
    var attempt = 0; private set
    @Synchronized fun hasStarted() = began
    @Synchronized fun ready(): Boolean {
        if (began || closed) return false
        began = true; expires = now() + TOTAL_MS; discoveryUntil = now() + DISCOVERY_MS
        return true
    }
    @Synchronized fun next(fresh: Boolean, subscribeEpoch: Int, fromDiscovery: Boolean = false): Decision {
        if (!began || closed || active) return Decision.IGNORE
        // A discovery can start a request, but cannot drive rearm or renew an old subscription.
        if (fromDiscovery && (!fresh || awaitingResponder || requiresNewSubscription(subscribeEpoch))) return Decision.IGNORE
        if (now() >= expires || now() >= discoveryUntil || attempt >= 2) return Decision.FAIL
        if (awaitingResponder) return Decision.AWAIT_RESPONDER
        if (!fresh || requiresNewSubscription(subscribeEpoch)) return Decision.WAIT
        attempt++; active = true
        return Decision.START
    }
    @Synchronized fun current(token: Int) = !closed && active && token == attempt
    @Synchronized fun failed(token: Int, coordinateRetry: Boolean = false): Boolean {
        if (!current(token)) return false
        active = false
        awaitingResponder = coordinateRetry && token == 1
        discoveryUntil = minOf(expires, now() + DISCOVERY_MS)
        return true
    }
    @Synchronized fun requiresNewSubscription(epoch: Int) = previousSubscribeEpoch == epoch
    @Synchronized fun responderReady(subscribeEpoch: Int): Boolean {
        if (!awaitingResponder || closed || now() >= discoveryUntil) return false
        awaitingResponder = false
        previousSubscribeEpoch = subscribeEpoch
        discoveryUntil = minOf(expires, now() + DISCOVERY_MS)
        return true
    }
    @Synchronized fun close() { closed = true; active = false }
    companion object {
        const val DISCOVERY_MS = 12_000L
        const val TOTAL_MS = 60_000L
        const val REQUEST_MS = 20_000
    }
}

/** One terminal route decision even if an old NAN callback arrives after BLE fallback. */
internal class TextSendBudget(private val now: () -> Long, val bleEligible: Boolean) {
    val deadline = now() + if (bleEligible) BLE_WAIT_MS else 20_000L
    @Volatile var finished = false; private set
    fun expired() = now() >= deadline
    @Synchronized fun finish(): Boolean { if (finished) return false; finished = true; return true }
    companion object { const val BLE_WAIT_MS = 5_000L }
}


/** Failed NAN setup should not cost every short message another five seconds. */
internal class NanTextRoutePolicy(private val now: () -> Long) {
    private val failures = mutableMapOf<String, Long>()
    fun failed(peer: String) {
        failures.entries.removeAll { now() - it.value >= 30_000 }
        if (failures.size >= 256) failures.remove(failures.keys.first())
        failures[peer] = now()
    }
    fun preferBle(peer: String) = failures[peer]?.let { now() - it in 0 until 30_000L } == true
    fun succeeded(peer: String) { failures.remove(peer) }
    fun clear() { failures.clear() }
}

/** A released responder request is replaced at most once; stale callbacks cannot end its replacement. */
internal class NanResponderRecovery(private val now: () -> Long) {
    enum class PeerRetry { IGNORE, REPLACE, ACK }
    private val expires = now() + 60_000
    private var attempt = 0
    private var active = false
    private var closed = false
    @Synchronized fun next(): Int? {
        if (closed || active || attempt >= 2 || now() >= expires) return null
        active = true
        return ++attempt
    }
    @Synchronized fun current(token: Int) = !closed && active && token == attempt
    @Synchronized fun peerRetry(token: Int, pathAvailable: Boolean): PeerRetry = when {
        !current(token) || now() >= expires -> PeerRetry.IGNORE
        token == 1 && !pathAvailable -> PeerRetry.REPLACE
        else -> PeerRetry.ACK
    }
    /** Only between release of the first request and registration of its replacement. */
    @Synchronized fun mayRenewPublication(peerCanRediscover: Boolean, shared: Boolean) =
        peerCanRediscover && !shared && !active && !closed && attempt == 1 && now() < expires

    @Synchronized fun failed(token: Int): Boolean {
        if (!current(token)) return false
        active = false
        return true
    }
    @Synchronized fun close() { closed = true; active = false }
    fun remaining() = (expires - now()).coerceAtLeast(0)
}

internal fun preferStableResponder(version: Int, sdk: Int, hasPublish: Boolean) =
    version == 2 && sdk >= 31 && hasPublish
