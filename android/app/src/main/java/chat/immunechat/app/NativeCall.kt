package chat.immunechat.app

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicBoolean

/** A protocol operation has no Activity/Bridge ownership. */
class NativeCall(
    val data: JSONObject = JSONObject(),
    private val success: (JSObject) -> Unit = {},
    private val failure: (String) -> Unit = {},
) {
    private val completed = AtomicBoolean(false)
    fun getString(key: String): String? = if (data.isNull(key)) null else data.optString(key)
    fun getInt(key: String): Int? = if (data.isNull(key)) null else data.optInt(key)
    fun getBoolean(key: String, defaultValue: Boolean? = null): Boolean? = if (data.isNull(key)) defaultValue else data.optBoolean(key)
    fun resolve(value: JSObject = JSObject()) { if (completed.compareAndSet(false, true)) success(value) }
    fun reject(reason: String) { if (completed.compareAndSet(false, true)) failure(reason) }
    fun setKeepAlive(value: Boolean) = Unit
    companion object {
        fun from(call: PluginCall): NativeCall {
            val ref = WeakReference(call)
            return NativeCall(JSONObject(call.data.toString()), { ref.get()?.resolve(it) }, { ref.get()?.reject(it) })
        }
    }
}
