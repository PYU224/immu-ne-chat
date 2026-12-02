package chat.immunechat.app

import android.os.Handler
import android.os.Looper
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/** One-shot deadlines while the bridge is alive. No periodic polling or wake lock. */
@CapacitorPlugin(name = "NostrRetry")
class NostrRetryPlugin : Plugin() {
    private val handler = Handler(Looper.getMainLooper())
    private data class Deadline(val task: Runnable, val call: PluginCall)
    private val pending = mutableMapOf<String, Deadline>()
    private var destroyed = false

    @PluginMethod
    fun waitForRetry(call: PluginCall) {
        val token = call.getString("token") ?: return call.reject("missing token")
        val delay = call.getInt("delayMs") ?: return call.reject("missing delay")
        if (delay !in 1..900000) return call.reject("invalid retry delay")
        handler.post {
            if (destroyed || pending.containsKey(token)) {
                call.reject("retry unavailable")
            } else {
                val task = Runnable {
                    pending.remove(token)
                    call.resolve()
                }
                pending[token] = Deadline(task, call)
                handler.postDelayed(task, delay.toLong())
            }
        }
    }

    @PluginMethod
    fun cancel(call: PluginCall) {
        val token = call.getString("token") ?: return call.reject("missing token")
        handler.post {
            pending.remove(token)?.let { stop(it) }
            call.resolve()
        }
    }

    private fun stop(deadline: Deadline) {
        handler.removeCallbacks(deadline.task)
        deadline.call.resolve() // JS invalidates the token before cancellation.
    }

    override fun handleOnDestroy() {
        handler.post {
            destroyed = true
            pending.values.forEach { handler.removeCallbacks(it.task); it.call.reject("bridge destroyed") }
            pending.clear()
        }
    }
}
