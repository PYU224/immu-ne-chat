package chat.immunechat.blemesh

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock

/** Inexact, background-only recovery. Force-stop remains under Android/user control. */
class BleRecoveryReceiver : BroadcastReceiver() {
    companion object {
        private const val PREFS = "immunechat_ble_recovery"
        private const val PENDING = "scheduled_at"
        private const val NEXT = "next_elapsed"
        private const val BACKGROUND = "background"
        private fun operation(context: Context) = PendingIntent.getBroadcast(context, 73,
            Intent(context, BleRecoveryReceiver::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

        /** Reserve before OEM cleanup: onTaskRemoved is not guaranteed to run before a kill. */
        fun schedule(context: Context) {
            if (!BleMeshService.isRuntimeEnabled(context)) return
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(BACKGROUND, true).commit()
            arm(context, BleRecoveryPolicy.FIRST_CHECK_MS)
        }

        fun serviceStarted(context: Context) {
            // NAN preparation can start this service repeatedly while the Activity is asleep.
            // Do not clear the recovery reservation in that case.
            arm(context, BleRecoveryPolicy.BACKGROUND_CHECK_MS)
        }

        private fun arm(context: Context, delay: Long) {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            if (!BleRecoveryPolicy.keepChecking(BleMeshService.isRuntimeEnabled(context), prefs.getBoolean(BACKGROUND, false))) return
            try {
                val now = SystemClock.elapsedRealtime()
                val old = prefs.getLong(NEXT, 0)
                val next = BleRecoveryPolicy.deadline(now, old, delay)
                if (old == next) return
                val alarm = context.getSystemService(Context.ALARM_SERVICE) as AlarmManager
                alarm.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, next, operation(context))
                prefs.edit().putLong(PENDING, System.currentTimeMillis()).putLong(NEXT, next).commit()
                BackgroundDiagnostics.record(context, "recovery_scheduled", "ble",
                    detail = "inexact=true delayMs=${next-now} background=true")
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "recovery_schedule_failed", "ble", detail = e.javaClass.simpleName)
            }
        }

        fun cancel(context: Context, reason: String) {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val scheduled = prefs.getLong(PENDING, 0)
            if (scheduled != 0L) BackgroundDiagnostics.record(context, "recovery_pending_cleared", "ble",
                detail = "reason=$reason ageMs=${System.currentTimeMillis() - scheduled}")
            prefs.edit().remove(PENDING).remove(NEXT).putBoolean(BACKGROUND, false).commit()
            try { (context.getSystemService(Context.ALARM_SERVICE) as AlarmManager).cancel(operation(context)) }
            catch (_: Exception) {}
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val background = prefs.getBoolean(BACKGROUND, false)
        val enabled = BleMeshService.isRuntimeEnabled(context)
        val requested = prefs.getLong(NEXT, 0)
        prefs.edit().remove(PENDING).remove(NEXT).commit()
        BackgroundDiagnostics.record(context, "recovery_alarm_received", "ble",
            detail = "enabled=$enabled background=$background active=${BleMeshService.isActive} latenessMs=${if(requested>0) SystemClock.elapsedRealtime()-requested else -1}")
        if (!BleRecoveryPolicy.keepChecking(enabled, background)) return
        if (!BleMeshService.isActive) {
            BleWakeReceiver.registerBackgroundScan(context)
            try {
                BleMeshForegroundService.start(context)
                BackgroundDiagnostics.record(context, "recovery_foreground_requested", "ble")
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "recovery_foreground_failed", "ble", detail = e.javaClass.simpleName)
                BleWakeReceiver().showWakeNotification(context, recovery = true)
            }
        }
        // Also retain a check if the first alarm fired while the old process was still alive.
        // Fifteen-minute inexact checks avoid fast restart loops and continuous wake locks.
        arm(context, BleRecoveryPolicy.BACKGROUND_CHECK_MS)
    }
}
