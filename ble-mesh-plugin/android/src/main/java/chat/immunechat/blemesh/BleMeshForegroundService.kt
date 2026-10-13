package chat.immunechat.blemesh

import android.app.*
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.IBinder

class BleMeshForegroundService : Service() {

    companion object {
        const val CHANNEL_ID = "immunechat_bg"
        const val NOTIFICATION_ID = 1001
        const val ACTION_START = "chat.immunechat.START_FOREGROUND"
        const val ACTION_STOP  = "chat.immunechat.STOP_FOREGROUND"

        fun start(context: Context) {
            val intent = Intent(context, BleMeshForegroundService::class.java)
                .setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, BleMeshForegroundService::class.java)
                .setAction(ACTION_STOP)
            context.startService(intent)
        }
    }

    override fun onCreate() {
        super.onCreate()
        BackgroundDiagnostics.record(this, "foreground_create", detail = BackgroundDiagnostics.environment(this).toString())
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        BackgroundDiagnostics.record(this, "foreground_start_command", detail = "restart=${intent == null} stop=${intent?.action == ACTION_STOP}")
        if (intent?.action == ACTION_STOP) {
            BleRecoveryReceiver.cancel(this, "explicit_service_stop")
            stopForeground(true)
            stopSelf()
            return START_NOT_STICKY
        }
        startForeground(NOTIFICATION_ID, buildNotification())
        BleRecoveryReceiver.serviceStarted(this)
        val restored = try {
            BleMeshService.restoreAndStart(applicationContext)
        } catch (e: Exception) {
            BackgroundDiagnostics.record(
                this, "ble_runtime_restore_failed", "ble",
                detail = "errorType=${e.javaClass.simpleName}"
            )
            false
        }
        if (BleMeshService.isActive) BleWakeRecovery.reset(this, "engine_active")
        BackgroundDiagnostics.record(
            this, "foreground_started",
            detail = "bleEngineActive=${BleMeshService.isActive} restored=$restored"
        )
        if (BleMeshService.isRuntimeEnabled(this) && !BleMeshService.isActive)
            BleWakeReceiver().showWakeNotification(this, recovery = true)
        return START_STICKY
    }

    override fun onDestroy() {
        BackgroundDiagnostics.record(this, "foreground_destroy")
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onTaskRemoved(rootIntent: Intent?) {
        BackgroundDiagnostics.record(this, "task_removed", detail = BackgroundDiagnostics.environment(this).toString())
        super.onTaskRemoved(rootIntent)
        // Keep native GATT delivery but leave a process-independent discovery registration.
        BleMeshService.enterBackgroundDiscovery(applicationContext)
        BleRecoveryReceiver.schedule(applicationContext)
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                AppLanguage.text(this@BleMeshForegroundService, R.string.ic_background_channel),
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = AppLanguage.text(this@BleMeshForegroundService, R.string.ic_background_description)
                setShowBadge(false)
                setSound(null, null)
            }
            getSystemService(NotificationManager::class.java)
                ?.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(): Notification {
        val launchIntent = packageManager
            .getLaunchIntentForPackage(packageName)
            ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pendingIntent = PendingIntent.getActivity(
            this, 0, launchIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, CHANNEL_ID)
                .setContentTitle("ImmuneChat")
                .setContentText(AppLanguage.text(this@BleMeshForegroundService, R.string.ic_background_running))
                .setSmallIcon(R.drawable.ic_stat_immunechat)
                .setContentIntent(pendingIntent)
                .setOngoing(true)
                .setPriority(Notification.PRIORITY_MIN)
                .build()
        } else {
            @Suppress("DEPRECATION")
            Notification.Builder(this)
                .setContentTitle("ImmuneChat")
                .setContentText(AppLanguage.text(this@BleMeshForegroundService, R.string.ic_background_running))
                .setSmallIcon(R.drawable.ic_stat_immunechat)
                .setContentIntent(pendingIntent)
                .setOngoing(true)
                .setPriority(Notification.PRIORITY_MIN)
                .build()
        }
    }
}

