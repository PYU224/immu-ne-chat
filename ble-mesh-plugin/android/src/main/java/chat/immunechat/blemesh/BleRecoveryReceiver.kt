package chat.immunechat.blemesh

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock

/** One best-effort recovery after task removal. No exact alarm or repeating keepalive. */
class BleRecoveryReceiver : BroadcastReceiver() {
    companion object {
        private const val PREFS = "immunechat_ble_recovery"
        private const val PENDING = "scheduled_at"
        private fun operation(context: Context) = PendingIntent.getBroadcast(context, 73,
            Intent(context, BleRecoveryReceiver::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

        fun schedule(context: Context) {
            if (!BleMeshService.isRuntimeEnabled(context)) return
            try {
                val alarm = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
                context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putLong(PENDING, System.currentTimeMillis()).commit()
                alarm.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP,
                    SystemClock.elapsedRealtime() + 15_000L, operation(context))
                BackgroundDiagnostics.record(context, "recovery_scheduled", "ble", detail = "inexact=true once=true")
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "recovery_schedule_failed", "ble", detail = e.javaClass.simpleName)
            }
        }

        fun cancel(context: Context, reason: String) {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val scheduled = prefs.getLong(PENDING, 0)
            if (scheduled != 0L) BackgroundDiagnostics.record(context, "recovery_pending_cleared", "ble",
                detail = "reason=$reason ageMs=${System.currentTimeMillis() - scheduled}")
            prefs.edit().remove(PENDING).apply()
            try { (context.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(operation(context)) }
            catch (_: Exception) {}
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        BackgroundDiagnostics.record(context, "recovery_alarm_received", "ble",
            detail = "enabled=${BleMeshService.isRuntimeEnabled(context)} active=${BleMeshService.isActive}")
        cancel(context, "alarm_received")
        if (!BleMeshService.isRuntimeEnabled(context) || BleMeshService.isActive) return
        // Re-register even if the vendor removed the original PendingIntent scan.
        BleWakeReceiver.registerBackgroundScan(context)
        try {
            BleMeshForegroundService.start(context)
            BackgroundDiagnostics.record(context, "recovery_foreground_requested", "ble")
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "recovery_foreground_failed", "ble", detail = e.javaClass.simpleName)
            BleWakeReceiver().showWakeNotification(context, recovery = true)
        }
    }
}
