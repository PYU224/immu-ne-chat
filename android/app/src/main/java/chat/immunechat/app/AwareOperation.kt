package chat.immunechat.app

/** Use at each asynchronous entry point, not merely around callback registration. */
internal fun runAwareOperation(onFailure: (Exception) -> Unit, operation: () -> Unit) {
    try { operation() } catch (error: Exception) { onFailure(error) }
}
