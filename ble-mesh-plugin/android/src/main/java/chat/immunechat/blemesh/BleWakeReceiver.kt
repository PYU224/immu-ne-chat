package chat.immunechat.blemesh

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.bluetooth.BluetoothManager
import android.bluetooth.le.BluetoothLeScanner
import android.bluetooth.le.ScanCallback
import android.bluetooth.le.ScanFilter
import android.bluetooth.le.ScanResult
import android.bluetooth.le.ScanSettings
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.ParcelUuid
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import android.util.Log

/** Process-independent discovery scanner. Never register alongside a callback scanner.
 * A live engine can keep GATT connections while discovery uses this PendingIntent.
 */
class BleWakeReceiver : BroadcastReceiver() {
    companion object {
        private const val TAG = "BleWakeReceiver"
        private const val WAKE_CHANNEL_ID = "immunechat_wake"
        private const val WAKE_NOTIFICATION_ID = 1002
        @Volatile private var batchingDisabled = false
        @Volatile internal var reportDelayMs = 0L
            private set

        /** Some controllers advertise batching support but deliver minutes-old results.
         * Disable batching once per process; keep the same filtered low-power scanner. */
        internal fun fallbackToImmediateReports(context: Context) {
            synchronized(BleScanOwnership) {
                if (batchingDisabled || reportDelayMs == 0L) return
                batchingDisabled = true
                BackgroundDiagnostics.record(context, "wake_scan_stale_batch_fallback", "ble",
                    detail = "previousReportDelayMs=$reportDelayMs newReportDelayMs=0")
                try {
                    unregisterBackgroundScan(context, strict = true)
                    if (registerBackgroundScan(context)) return
                } catch (e: Exception) {
                    BackgroundDiagnostics.record(context, "wake_scan_stale_batch_fallback_failed", "ble",
                        detail = e.javaClass.simpleName)
                }
            }
            BleMeshService.resumeForegroundDiscovery()
        }

        internal fun clearWakeNotification(context: Context) {
            try {
                (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
                    .cancel(WAKE_NOTIFICATION_ID)
            } catch (_: Exception) {}
        }

        private fun pendingIntentFor(context: Context): PendingIntent {
            val intent = Intent(context, BleWakeReceiver::class.java)
            return PendingIntent.getBroadcast(
                context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            )
        }

        /** Allowed only after the callback scanner stops, or when no engine exists. */
        @SuppressLint("MissingPermission")
        fun registerBackgroundScan(context: Context): Boolean {
            try {
                return BleScanOwnership.registerWake(
                    allowed = { BleMeshService.isRuntimeEnabled(context) && (!BleMeshService.isActive || BleMeshService.usesWakeScan()) },
                    clearWake = {
                        unregisterBackgroundScan(context)
                        BackgroundDiagnostics.record(context, "wake_scan_skipped", "ble", detail = "normalActive=${BleMeshService.isActive} enabled=${BleMeshService.isRuntimeEnabled(context)}")
                    },
                    register = {
                        val adapter = (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
                        val scanner: BluetoothLeScanner = adapter?.bluetoothLeScanner ?: run {
                            Log.w(TAG, "registerBackgroundScan: no BluetoothLeScanner available")
                            throw IllegalStateException("Bluetooth scanner unavailable")
                        }
                        val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(BleUuids.SERVICE)).build()
                        // Batch in the controller where supported, before waking the app.
                        // Keep immediate delivery on devices without offloaded batching.
                        reportDelayMs = BleWakeBatch.reportDelay(
                            adapter.isOffloadedScanBatchingSupported, batchingDisabled)
                        fun start(): Int {
                            val settings = ScanSettings.Builder()
                                .setScanMode(ScanSettings.SCAN_MODE_LOW_POWER)
                                .setReportDelay(reportDelayMs).build()
                            return scanner.startScan(listOf(filter), settings, pendingIntentFor(context))
                        }
                        var result = start()
                        if (result == ScanCallback.SCAN_FAILED_FEATURE_UNSUPPORTED && reportDelayMs > 0L) {
                            batchingDisabled = true
                            scanner.stopScan(pendingIntentFor(context))
                            reportDelayMs = 0L
                            result = start()
                        }
                        BackgroundDiagnostics.record(context, "wake_scan_registration", "ble",
                            detail = "result=$result reportDelayMs=$reportDelayMs batchingDisabled=$batchingDisabled")
                        if (result != 0) {
                            throw IllegalStateException("scan_registration_code=$result")
                        }
                    }
                )
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "wake_scan_registration_failed", "ble", detail = e.javaClass.simpleName)
                Log.w(TAG, "registerBackgroundScan failed: ${e.message}")
                return false
            }
        }

        /** アプリが通常起動した際、前回セッションの登録が残っていれば掃除する。 */
        @SuppressLint("MissingPermission")
        fun unregisterBackgroundScan(context: Context, strict: Boolean = false) {
            try {
                val adapter = (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
                val scanner = adapter?.bluetoothLeScanner ?: return
                synchronized(BleScanOwnership) {
                    scanner.stopScan(pendingIntentFor(context))
                }
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "wake_scan_cleanup_failed", "ble", detail = e.javaClass.simpleName)
                if (strict) throw e
                Log.w(TAG, "unregisterBackgroundScan failed: ${e.javaClass.simpleName}")
            }
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        try {
            if (!BleMeshService.isRuntimeEnabled(context) || (BleMeshService.isActive && !BleMeshService.usesWakeScan())) {
                unregisterBackgroundScan(context)
                BackgroundDiagnostics.record(context, "wake_scan_discarded", "ble", detail = "normalActive=${BleMeshService.isActive} enabled=${BleMeshService.isRuntimeEnabled(context)}")
                return
            }
            val errorCode = intent.getIntExtra(BluetoothLeScanner.EXTRA_ERROR_CODE, -1)
            if (errorCode != -1) {
                BackgroundDiagnostics.record(context, "wake_scan_error", "ble", detail = "code=$errorCode")
                Log.w(TAG, "Background BLE scan error: $errorCode")
                // Some stacks accept startScan then reject batching asynchronously.
                // Retry once even if this PendingIntent recreated the process and
                // the in-memory reportDelayMs no longer describes the OS registration.
                if (errorCode == ScanCallback.SCAN_FAILED_FEATURE_UNSUPPORTED && !batchingDisabled) {
                    batchingDisabled = true
                    unregisterBackgroundScan(context, strict = true)
                    if (registerBackgroundScan(context)) return
                }
                BleMeshService.resumeForegroundDiscovery()
                return
            }
            val results: List<ScanResult>? =
                intent.getParcelableArrayListExtra<ScanResult>(BluetoothLeScanner.EXTRA_LIST_SCAN_RESULT)
            if (results.isNullOrEmpty()) {
                Log.d(TAG, "onReceive: no scan results in intent, ignoring")
                return
            }
            // In wake-scan mode discovery feeds the surviving native engine.
            if (BleMeshService.isActive) {
                BleMeshService.acceptWakeResults(results)
                return
            }

            // The persisted gate is shared with recovery alarms. Repeated scan results
            // must not repeatedly ask Android for a denied foreground start.
            BleWakeRecovery.requestStart(context, "wake")
        } catch (e: Exception) {
            Log.e(TAG, "onReceive failed: ${e.message}")
        }
    }

    fun showWakeNotification(context: Context, recovery: Boolean = false) {
        if (!BleWakeRecovery.claimNotification(context)) return
        try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                nm.getNotificationChannel(WAKE_CHANNEL_ID) == null
            ) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        WAKE_CHANNEL_ID, AppLanguage.text(context, R.string.ic_wake_channel), NotificationManager.IMPORTANCE_HIGH
                    )
                )
            }
            val launchIntent = context.packageManager
                .getLaunchIntentForPackage(context.packageName)
                ?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            val pendingIntent = PendingIntent.getActivity(
                context, 1, launchIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )
            val notification = NotificationCompat.Builder(context, WAKE_CHANNEL_ID)
                .setContentTitle("ImmuneChat")
                .setContentText(AppLanguage.text(context, if (recovery) R.string.ic_recovery_required else R.string.ic_nearby_device))
                .setSmallIcon(R.drawable.ic_stat_immunechat)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .build()
            NotificationManagerCompat.from(context).notify(WAKE_NOTIFICATION_ID, notification)
            BackgroundDiagnostics.record(context, "wake_notification_submitted", "ble", detail = "recovery=$recovery")
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "wake_notification_failed", "ble", detail = e.javaClass.simpleName)
            Log.w(TAG, "showWakeNotification failed: ${e.message}")
        }
    }
}

