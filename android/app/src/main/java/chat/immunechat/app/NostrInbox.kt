package chat.immunechat.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import chat.immunechat.blemesh.BackgroundDiagnostics
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/** A paused Activity can lose WebView timers and JS socket callbacks. The native
 * transport owns only the background subscription, while the process is alive. */
internal class NostrInbox(
    private val context: Context,
    private val accept: (account: String, message: JSONObject) -> Unit,
) {
    private val main = Handler(Looper.getMainLooper())
    private val worker = Executors.newSingleThreadScheduledExecutor()
    private val client = OkHttpClient.Builder().pingInterval(60, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).build()
    private val random = SecureRandom()
    // A relay frame can wake the CPU in Doze; hold it until the text is stored and notified.
    private val frameWakeLock = (context.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ImmuneChat:nostr-inbox").apply { setReferenceCounted(false) }
    private val framesInFlight = AtomicInteger()
    private data class Config(val account: String, val relays: List<String>)
    private class Session(val config: Config, val earliest: Long)
    @Volatile private var session: Session? = null
    // All state below is confined to the worker. Network readers wait for it
    // before accepting their next frame, bounding queued work to one per relay.
    private val sockets = mutableMapOf<String, WebSocket>()
    private var sandbox: JavaScriptSandbox? = null
    private var isolate: JavaScriptIsolate? = null
    // Only authenticated, ineligible historical/control wraps enter this cache.
    private val ignored = object : LinkedHashMap<String, Boolean>(256, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Boolean>?): Boolean = size > 2048
    }
    private var cacheAccount = ""
    private val script by lazy { context.assets.open("public/native-nostr.js").bufferedReader().use { it.readText() } }

    /** Called on the main thread. Invalidate old callbacks before scheduling cleanup. */
    fun update(account: String, relays: List<String>) {
        val next = Config(account, relays)
        if (session?.config == next || (relays.isEmpty() && session == null)) return
        val wanted = if (relays.isEmpty()) null else Session(next, System.currentTimeMillis()/1000 - 1)
        session = wanted
        worker.execute {
            sockets.values.forEach { it.cancel() }
            sockets.clear()
            closeEngine()
            if (wanted != null && session === wanted) {
                if (cacheAccount != wanted.config.account) {
                    ignored.clear()
                    cacheAccount = wanted.config.account
                }
                log("started")
                wanted.config.relays.forEach { connect(wanted, it, 0) }
            }
        }
    }

    private fun log(stage: String) = BackgroundDiagnostics.record(context, "native_inbox_$stage", "nostr")
    private fun closeEngine() {
        isolate?.close()
        isolate = null
        sandbox?.close()
        sandbox = null
    }

    private fun evaluate(s: Session, expression: String): String {
        if (isolate == null) {
            check(JavaScriptSandbox.isSupported())
            val key = requireNotNull(SecureKeyPlugin.readSecret(context, "account_privkey"))
            val connecting = JavaScriptSandbox.createConnectedInstanceAsync(context)
            val engine = try {
                connecting.get(15, TimeUnit.SECONDS)
            } catch (e: Exception) {
                connecting.cancel(true)
                throw e
            }
            sandbox = engine
            val js = engine.createIsolate()
            isolate = js
            js.evaluateJavaScriptAsync(script).get(10, TimeUnit.SECONDS)
            val args = JSONArray().put(s.config.account).put(key)
            js.evaluateJavaScriptAsync("Inbox.configure(...$args); ''").get(10, TimeUnit.SECONDS)
        }
        return checkNotNull(isolate).evaluateJavaScriptAsync(expression).get(10, TimeUnit.SECONDS)
    }

    private fun connect(s: Session, relay: String, failures: Int) {
        if (session !== s) return
        val request = try { Request.Builder().url(relay).build() } catch (_: IllegalArgumentException) { return }
        val listener = object : WebSocketListener() {
            var backoff = failures
            var authId: String? = null
            var challenge: String? = null
            var needsAuth = false
            var ready = false
            var requestId = "inbox"

            fun subscribe(ws: WebSocket) {
                val filter = JSONObject().put("kinds", JSONArray().put(1059))
                    .put("#p", JSONArray().put(s.config.account))
                    .put("since", s.earliest - 2 * 86400 - 300)
                ws.send(JSONArray().put("REQ").put(requestId).put(filter).toString())
            }
            fun authenticate(ws: WebSocket) {
                val token = challenge ?: return
                if (!needsAuth || authId != null) return
                val entropy = ByteArray(32).also(random::nextBytes).joinToString("") { "%02x".format(it) }
                val args = JSONArray().put(relay).put(token).put(entropy)
                val event = JSONObject(evaluate(s, "Inbox.authenticate(...$args)"))
                authId = event.getString("id")
                ws.send(JSONArray().put("AUTH").put(event).toString())
            }
            fun retry(ws: WebSocket) {
                if (session !== s || sockets[relay] !== ws) return
                sockets.remove(relay)
                ws.cancel()
                val delay = (2L shl backoff.coerceAtMost(7)).coerceAtMost(180)
                log("reconnect")
                worker.schedule({ connect(s, relay, (backoff + 1).coerceAtMost(7)) }, delay, TimeUnit.SECONDS)
            }
            override fun onOpen(webSocket: WebSocket, response: Response) {
                worker.execute {
                    if (session === s && sockets[relay] === webSocket) {
                        subscribe(webSocket)
                        worker.schedule({ if (!ready) retry(webSocket) }, 30, TimeUnit.SECONDS)
                    }
                }
            }
            override fun onMessage(webSocket: WebSocket, text: String) {
                if (session !== s || text.length > 384 * 1024) return
                // Engine start-up is bounded by 15 s + 2 * 10 s; each evaluation by 10 s.
                framesInFlight.incrementAndGet()
                frameWakeLock.acquire(60_000)
                worker.submit {
                    if (session !== s || sockets[relay] !== webSocket) return@submit
                    try {
                        val frame = JSONArray(text)
                        when (frame.optString(0)) {
                            "AUTH" -> {
                                challenge = frame.getString(1).takeIf { it.length in 1..4096 }
                                authenticate(webSocket)
                            }
                            "OK" -> if (authId != null && frame.optString(1) == authId) {
                                if (frame.optBoolean(2) && requestId == "inbox") {
                                    requestId = "inbox-auth"
                                    subscribe(webSocket)
                                } else retry(webSocket)
                            }
                            "CLOSED" -> if (frame.optString(1) == requestId) {
                                if (!needsAuth && frame.optString(2).removePrefix("ERROR: ").startsWith("auth-required:", true)) {
                                    needsAuth = true
                                    ready = false
                                    authenticate(webSocket)
                                    worker.schedule({ if (!ready) retry(webSocket) }, 15, TimeUnit.SECONDS)
                                } else retry(webSocket)
                            }
                            "EOSE" -> if (frame.optString(1) == requestId) { ready = true; backoff = 0 }
                            "EVENT" -> if (frame.optString(1) == requestId) {
                                val wrap = frame.getJSONObject(2)
                                val id = wrap.optString("id")
                                if (ignored[id] == true) return@submit
                                // Replay uses the authenticated rumor time, never the jittered wrap time.
                                // Live deliveries can have older timestamps due to clock skew or retries.
                                val args = JSONArray().put(wrap.toString()).put(if (ready) 0L else s.earliest)
                                val result = evaluate(s, "Inbox.receive(...$args)")
                                if (result == "skip") {
                                    ignored[id] = true
                                } else if (result.isNotEmpty()) {
                                    val message = JSONObject(result)
                                    main.post { if (session === s) accept(s.config.account, message) }
                                }
                            }
                        }
                    } catch (_: Exception) {
                        closeEngine()
                        log("frame_failed")
                        retry(webSocket)
                    }
                }.also {
                    try { it.get() } finally {
                        // accept() is posted to the main looper; let it run before sleeping.
                        main.post { if (framesInFlight.decrementAndGet() == 0 && frameWakeLock.isHeld) frameWakeLock.release() }
                    }
                }
            }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                worker.execute { retry(webSocket) }
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                worker.execute { retry(webSocket) }
            }
        }
        sockets[relay] = client.newWebSocket(request, listener)
    }
}
