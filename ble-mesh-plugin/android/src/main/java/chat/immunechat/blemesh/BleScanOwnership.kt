package chat.immunechat.blemesh

/** Serializes OS registrations; state is read inside the lock, never cached. */
object BleScanOwnership {
    @Synchronized
    fun startNormal(clearWake: () -> Unit, start: () -> Unit) {
        clearWake()
        start()
    }

    @Synchronized
    fun startWake(stopNormal: () -> Unit, register: () -> Unit) {
        stopNormal()
        register()
    }

    @Synchronized
    fun registerWake(allowed: () -> Boolean, clearWake: () -> Unit, register: () -> Unit): Boolean {
        if (!allowed()) {
            clearWake()
            return false
        }
        register()
        return true
    }
}
