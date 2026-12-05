package chat.immunechat.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import chat.immunechat.blemesh.AppLanguage
import chat.immunechat.blemesh.BackgroundDiagnostics
import chat.immunechat.blemesh.R

/** Keeps the process eligible for network while Nostr is the only route.
 * Without a foreground service Android freezes the cached process within seconds
 * and blocks its sockets in Doze, so NostrInbox never sees the relay frames.
 * BLE modes already run BleMeshForegroundService, which serves the same purpose. */
class NostrInboxService : Service() {
    companion object {
        private const val CHANNEL_ID = "immunechat_bg"
        private const val NOTIFICATION_ID = 1002
        // Main-thread state of LocalRuntime: whether this process asked for the service.
        @Volatile private var requested = false

        /** Starts from the background are refused on Android 12+ and only logged;
         * LocalRuntime asks again whenever the Activity returns to the foreground. */
        fun start(context: Context) {
            if (requested) return
            try {
                context.startForegroundService(Intent(context, NostrInboxService::class.java))
                requested = true
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "nostr_service_start_failed", "nostr", detail = e.javaClass.simpleName)
            }
        }

        /** stopService, unlike startService, is allowed from the background. */
        fun stop(context: Context) {
            if (!requested) return
            requested = false
            context.stopService(Intent(context, NostrInboxService::class.java))
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        requested = true
        try {
            createChannel()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
            } else {
                startForeground(NOTIFICATION_ID, notification())
            }
        } catch (e: Exception) {
            // A sticky restart from the background can be refused on Android 12+.
            BackgroundDiagnostics.record(this, "nostr_service_foreground_failed", "nostr", detail = e.javaClass.simpleName)
            requested = false
            stopSelf()
            return START_NOT_STICKY
        }
        BackgroundDiagnostics.record(this, "nostr_service_started", "nostr", detail = "restart=${intent == null}")
        // After a process restart no Activity has configured the runtime yet.
        LocalRuntime.get(this).nostrServiceStarted()
        return START_STICKY
    }

    override fun onDestroy() {
        requested = false
        BackgroundDiagnostics.record(this, "nostr_service_destroyed", "nostr")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun createChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL_ID) != null) return
        manager.createNotificationChannel(NotificationChannel(
            CHANNEL_ID, AppLanguage.text(this, R.string.ic_background_channel), NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = AppLanguage.text(this@NostrInboxService, R.string.ic_background_description)
            setShowBadge(false)
            setSound(null, null)
        })
    }

    @Suppress("DEPRECATION") // setPriority matches BleMeshForegroundService on pre-O styles.
    private fun notification(): Notification {
        val launch = packageManager.getLaunchIntentForPackage(packageName)?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val open = PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return Notification.Builder(this, CHANNEL_ID).setContentTitle("ImmuneChat")
            .setContentText(AppLanguage.text(this, R.string.ic_background_running))
            .setSmallIcon(R.drawable.ic_stat_immunechat)
            .setContentIntent(open)
            .setOngoing(true)
            .setPriority(Notification.PRIORITY_MIN)
            .build()
    }
}
