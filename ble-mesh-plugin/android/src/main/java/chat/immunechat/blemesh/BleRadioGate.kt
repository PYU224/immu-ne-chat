package chat.immunechat.blemesh

/** The adapter can disappear between the state check and the actual OS call. */
internal object BleRadioGate {
    fun <T : Any> run(enabled: () -> Boolean, resource: () -> T?,
                      operation: (T) -> Unit, failed: (Exception) -> Unit): Boolean {
        return try {
            if (!enabled()) return false
            val radio = resource() ?: return false
            if (!enabled()) return false
            operation(radio)
            true
        } catch (e: Exception) {
            failed(e)
            false
        }
    }
}
