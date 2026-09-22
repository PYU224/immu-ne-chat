package chat.immunechat.blemesh

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.bluetooth.BluetoothManager
import android.bluetooth.le.BluetoothLeScanner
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

/**
 * PendingIntentベースのBLEバックグラウンドスキャン専用レシーバー。
 *
 * 通常のScanCallbackベースのスキャン(BleMeshService.startScanning)はアプリの
 * プロセスが生きている間しか動かない。タスクからスワイプで完全終了させると
 * プロセスごと消えるため、それだけでは「近くにピアが現れても気づけない」。
 *
 * このレシーバーはOSのBluetoothスタックに直接登録されるため、アプリの
 * プロセスが終了していても、対象のservice UUIDを広告するピアが検出された
 * 時点でAndroidがこのレシーバーだけを一時的に起動して呼び出してくれる
 * (これは公開APIであり、特別な権限や契約は不要)。
 *
 * ★ 重要: この登録(registerBackgroundScan)は必ずBleMeshForegroundService.
 * onTaskRemoved()からだけ呼ぶこと。通常のBleMeshService.startScanning()と
 * 同時に(同じフィルタで)動かすと、端末によってはBLEスキャン自体が丸ごと
 * 干渉して機能しなくなる不具合が実際に確認されている。あくまで「タスクが
 * スワイプされ、通常のスキャンが今後止まる可能性が高いタイミング」でだけ
 * 保険として登録する。
 *
 * 注意: Android 10+はバックグラウンドコンテキストからのActivity起動を
 * 原則ブロックするため(このレシーバーもその「バックグラウンド」に該当する)、
 * ここから直接アプリ画面を強制的に前面に出すことはしない。信頼性が高く
 * 許可されているのは「フォアグラウンドサービスの起動」と「通知の表示」なので、
 * フォアグラウンドサービスをすぐ起動しつつ、ユーザーにタップで開いてもらう
 * ための通知を出す形にとどめている。
 */
class BleWakeReceiver : BroadcastReceiver() {
    companion object {
        private const val TAG = "BleWakeReceiver"
        private const val WAKE_CHANNEL_ID = "immunechat_wake"
        private const val WAKE_NOTIFICATION_ID = 1002

        private fun pendingIntentFor(context: Context): PendingIntent {
            val intent = Intent(context, BleWakeReceiver::class.java)
            return PendingIntent.getBroadcast(
                context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            )
        }

        /** タスクスワイプ時(onTaskRemoved)からだけ呼ぶこと。通常起動時には呼ばない。 */
        @SuppressLint("MissingPermission")
        fun registerBackgroundScan(context: Context) {
            try {
                val adapter = (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
                val scanner: BluetoothLeScanner = adapter?.bluetoothLeScanner ?: run {
                    Log.w(TAG, "registerBackgroundScan: no BluetoothLeScanner available")
                    return
                }
                val filter = ScanFilter.Builder().setServiceUuid(ParcelUuid(BleUuids.SERVICE)).build()
                // 常時は動かさない前提なので消費電力優先の設定でよい
                val settings = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_POWER).build()
                val result = scanner.startScan(listOf(filter), settings, pendingIntentFor(context))
                BackgroundDiagnostics.record(context, "wake_scan_registration", "ble", detail = "result=$result")
                Log.d(TAG, "Background scan registered (task removed)")
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "wake_scan_registration_failed", "ble", detail = e.javaClass.simpleName)
                Log.w(TAG, "registerBackgroundScan failed: ${e.message}")
            }
        }

        /** アプリが通常起動した際、前回セッションの登録が残っていれば掃除する。 */
        @SuppressLint("MissingPermission")
        fun unregisterBackgroundScan(context: Context) {
            try {
                val adapter = (context.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager)?.adapter
                val scanner = adapter?.bluetoothLeScanner ?: return
                scanner.stopScan(pendingIntentFor(context))
            } catch (e: Exception) {
                Log.d(TAG, "unregisterBackgroundScan: nothing to clean up (${e.message})")
            }
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        try {
            BackgroundDiagnostics.record(context, "wake_receiver", "ble", detail = BackgroundDiagnostics.environment(context).toString())
            val errorCode = intent.getIntExtra(BluetoothLeScanner.EXTRA_ERROR_CODE, -1)
            if (errorCode != -1) {
                BackgroundDiagnostics.record(context, "wake_scan_error", "ble", detail = "code=$errorCode")
                Log.w(TAG, "Background BLE scan error: $errorCode")
                return
            }
            val results: List<ScanResult>? =
                intent.getParcelableArrayListExtra<ScanResult>(BluetoothLeScanner.EXTRA_LIST_SCAN_RESULT)
            if (results.isNullOrEmpty()) {
                Log.d(TAG, "onReceive: no scan results in intent, ignoring")
                return
            }
            Log.d(TAG, "Woken by background BLE scan: ${results.size} result(s) nearby")

            // アプリのプロセスが既に生きていて通常運転中なら、ScanCallback側で
            // 同じ結果を既に処理しているはずなので、ここで何もする必要はない。
            // (プロセスが完全終了していればisActiveはfalseに戻っている)
            if (BleMeshService.isActive) {
                Log.d(TAG, "BleMeshService already active in this process, ignoring wake (no-op)")
                return
            }

            // 1) フォアグラウンドサービスをすぐ起動(通知だけでも即座に出す)。
            //    バックグラウンドからのフォアグラウンドサービス起動は許可された操作。
            try {
                val svcIntent = Intent(context, BleMeshForegroundService::class.java)
                    .setAction(BleMeshForegroundService.ACTION_START)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.startForegroundService(svcIntent)
                } else {
                    context.startService(svcIntent)
                }
            } catch (e: Exception) {
                BackgroundDiagnostics.record(context, "wake_foreground_failed", "ble", detail = e.javaClass.simpleName)
                Log.w(TAG, "Failed to start foreground service from wake receiver: ${e.message}")
            }

            // 2) 「近くにピアがいます、タップして開く」通知を出す。
            //    Activityを直接起動しようとするとAndroid 10+のバックグラウンド起動
            //    制限に阻まれる可能性が高いため、確実に許可されている「通知」で
            //    ユーザー自身にアプリを開いてもらう形にする。
            showWakeNotification(context)
        } catch (e: Exception) {
            Log.e(TAG, "onReceive failed: ${e.message}")
        }
    }

    private fun showWakeNotification(context: Context) {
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
                .setContentText(AppLanguage.text(context, R.string.ic_nearby_device))
                .setSmallIcon(R.drawable.ic_stat_immunechat)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .build()
            NotificationManagerCompat.from(context).notify(WAKE_NOTIFICATION_ID, notification)
        } catch (e: Exception) {
            Log.w(TAG, "showWakeNotification failed: ${e.message}")
        }
    }
}
