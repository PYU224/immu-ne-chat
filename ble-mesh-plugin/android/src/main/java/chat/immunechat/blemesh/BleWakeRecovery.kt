package chat.immunechat.blemesh

import android.content.Context
import android.os.SystemClock
import android.provider.Settings

/** Shared by scan broadcasts and the inexact recovery alarm. No per-result disk writes/logs. */
internal object BleWakeRecovery {
    private const val PREFS = "immunechat_ble_wake_backoff"
    private fun prefs(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private fun policy(context: Context): BleWakePolicy {
        val p = prefs(context)
        val boot = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, -1)
        return BleWakePolicy(BleWakeState(p.getInt("boot", -1), p.getLong("attempted", -1),
            p.getLong("next", 0), p.getInt("failures", 0), p.getBoolean("notified", false)),
            boot, SystemClock.elapsedRealtime())
    }
    private fun save(context: Context, state: BleWakeState) {
        prefs(context).edit().putInt("boot", state.boot).putLong("attempted", state.attemptedAt)
            .putLong("next", state.nextAttempt).putInt("failures", state.failures)
            .putBoolean("notified", state.notified).commit()
    }

    @Synchronized fun requestStart(context: Context, source: String) {
        if (!BleMeshService.isRuntimeEnabled(context) || BleMeshService.isActive) return
        val policy = policy(context)
        if (!policy.reserve()) return
        save(context, policy.state)
        BackgroundDiagnostics.record(context, "${source}_foreground_attempt", "ble",
            detail = "failures=${policy.state.failures}")
        try {
            BleMeshForegroundService.start(context)
            BackgroundDiagnostics.record(context, "${source}_foreground_requested", "ble")
        } catch (error: Exception) {
            val delay = policy.failed()
            save(context, policy.state)
            BackgroundDiagnostics.record(context, "${source}_foreground_failed", "ble",
                detail = "${error.javaClass.simpleName} retryAfterMs=$delay")
        }
        BleWakeReceiver().showWakeNotification(context, recovery = true)
    }

    @Synchronized fun claimNotification(context: Context): Boolean {
        val policy = policy(context)
        if (!policy.claimNotification()) return false
        save(context, policy.state)
        return true
    }

    @Synchronized fun reset(context: Context, reason: String) {
        val p = prefs(context)
        if (!p.contains("boot")) return
        p.edit().clear().commit()
        BleWakeReceiver.clearWakeNotification(context)
        BackgroundDiagnostics.record(context, "wake_backoff_reset", "ble", detail = "reason=$reason")
    }
}
