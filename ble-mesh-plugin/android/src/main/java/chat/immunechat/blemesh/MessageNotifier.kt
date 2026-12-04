package chat.immunechat.blemesh

import android.Manifest
import android.app.ActivityManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat

/**
 * WebView凍結時のフォールバック通知。
 *
 * 【なぜネイティブから通知するのか】
 * Doze/アプリ凍結中はWebViewのJSが停止するため、App.vueの
 * sendMessageNotification()が実行されない。実測(2026-08-06)では
 * バックグラウンド4分36秒の間ログが完全に途切れ、復帰時に
 * 全イベントが一括flushされていた。この間に届いたメッセージは
 * 通知が一切出ない。
 *
 * 【なぜ共有クラスにしたのか】
 * 従来この処理はBleMeshServiceの中に閉じており、BLE受信経路にしか
 * 存在しなかった。WiFi Awareが主経路である現状では通知がほぼ出ない。
 * 通知IDの生成規則はJS側(App.vue notificationIdFor)と一致していないと
 * 重複通知になるため、実装を2箇所にコピーするのは危険。単一の
 * オブジェクトに集約して両経路から呼ぶ。
 *
 * 【前面判定について】
 * JS側は「そのユーザーのチャット画面を開いていたら通知しない」と
 * 判定するが、ネイティブ側はその状態を知らない。無条件に通知すると
 * チャット中に毎回通知が出るデグレになる。
 * そこでプロセスの重要度で前面/背面を判定し、前面ならネイティブは
 * 何もしない(JSが表示名・本文プレビュー付きの通知を出す)。
 * ActivityManagerベースの判定はJSに依存しないため、
 * WebViewが凍結していても正しく動く。
 */
object MessageNotifier {

    private const val TAG = "MessageNotifier"
    private const val MESSAGE_CHANNEL_ID = "messages"

    /**
     * srcPubkeyから決定的な通知IDを生成する。
     * JS側(App.vue notificationIdFor)と同一アルゴリズム(Javaの文字列hashCode相当)。
     * 同じpubkeyから同じIDになるため、後からJSが「表示名つきの通知」を
     * 発行した際に同じ通知として上書きされ、二重通知にならない。
     * ここを変えるならJS側も必ず同時に変えること。
     */
    fun notificationIdFor(pubkey: String): Int {
        var h = 0
        for (c in pubkey) h = 31 * h + c.code
        return h and 0x7fffffff
    }

    const val EXTRA_OFFER_PEER = "immunechat.offer.peer"
    const val EXTRA_OFFER_GID = "immunechat.offer.gid"
    private fun offerTag(peer:String,gid:String) = "file:$peer:$gid"
    fun cancelFileOffer(context:Context,peer:String,gid:String) {
        try { NotificationManagerCompat.from(context).cancel(offerTag(peer,gid),0) } catch(_:Exception) {}
    }
    /** Read the same durable setting as the WebView, even after a swipe-away.
     * Capacitor Preferences uses CapacitorStorage unless configured otherwise. */
    private fun messageNotificationsAllowed(context: Context): Boolean {
        val raw = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE)
            .getString("settings", null) ?: return true
        return try { org.json.JSONObject(raw).optBoolean("messageNotificationsEnabled", true) }
        catch (_: Exception) { false }
    }

    private fun preview(value: String?, limit: Int): String {
        val line = value.orEmpty().take(limit * 4).replace(Regex("[\\p{Cc}\\p{Cf}\\s]+"), " ").trim()
        val count = line.codePointCount(0, line.length)
        return if (count <= limit) line else line.substring(0, line.offsetByCodePoints(0, limit)) + "…"
    }

    private fun senderTitle(context: Context, peer: String): String {
        val raw = context.getSharedPreferences("CapacitorStorage", Context.MODE_PRIVATE)
            .getString("immunechat_contacts", null)
        val contacts = raw?.let { runCatching { org.json.JSONObject(it).optJSONArray("contacts") }.getOrNull() }
        for (i in 0 until (contacts?.length() ?: 0)) {
            val contact = contacts?.optJSONObject(i) ?: continue
            if (!contact.optString("publicKey").equals(peer, ignoreCase = true)) continue
            for (field in listOf("displayName", "handle")) {
                val label = preview(contact.optString(field), 48)
                if (label.isNotBlank()) return label
            }
        }
        return "ImmuneChat · " + peer.take(12)
    }

    fun notifyFileOffer(context:Context,peer:String,gid:String,fileName:String? = null) {
        if(!messageNotificationsAllowed(context) || isAppInForeground(context))return
        try {
            val nm=context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if(Build.VERSION.SDK_INT>=26&&nm.getNotificationChannel(MESSAGE_CHANNEL_ID)==null)
                nm.createNotificationChannel(NotificationChannel(MESSAGE_CHANNEL_ID,AppLanguage.text(context,R.string.ic_message_channel),NotificationManager.IMPORTANCE_HIGH))
            val intent=context.packageManager.getLaunchIntentForPackage(context.packageName)?:return
            intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            intent.data=android.net.Uri.Builder().scheme("immunechat-offer").authority("local").appendPath(peer).appendPath(gid).build()
            intent.putExtra(EXTRA_OFFER_PEER,peer).putExtra(EXTRA_OFFER_GID,gid)
            val pending=PendingIntent.getActivity(context,0,intent,PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            val notification=NotificationCompat.Builder(context,MESSAGE_CHANNEL_ID)
                .setContentTitle(senderTitle(context, peer))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setContentText(listOf(preview(fileName, 100), AppLanguage.text(context,R.string.ic_file_offer)).filter { it.isNotBlank() }.joinToString(" · "))
                .setSmallIcon(R.drawable.ic_stat_immunechat).setContentIntent(pending)
                .setAutoCancel(true).setTimeoutAfter(90_000).setPriority(NotificationCompat.PRIORITY_HIGH).build()
            NotificationManagerCompat.from(context).notify(offerTag(peer,gid),0,notification)
            BackgroundDiagnostics.record(context,"file_offer_notification_submitted","local",gid,
                "enabled=${NotificationManagerCompat.from(context).areNotificationsEnabled()} channelImportance=${if(Build.VERSION.SDK_INT>=26) nm.getNotificationChannel(MESSAGE_CHANNEL_ID)?.importance else -1}")
        }catch(e:Exception){BackgroundDiagnostics.record(context,"file_offer_notification_failed","local",gid,e.javaClass.simpleName)}
    }

    /**
     * アプリが前面にあるか。
     * 前面 = JSが生きている = JS側がより良い通知を出せる、と判断する。
     */
    private fun isAppInForeground(context: Context): Boolean {
        return try {
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                ?: return false
            val procs = am.runningAppProcesses ?: return false
            val myPid = android.os.Process.myPid()
            procs.any {
                it.pid == myPid &&
                    it.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
            }
        } catch (e: Exception) {
            // 判定できない場合は「背面」とみなして通知を出す。
            // 通知が余分に出る方が、届かないより害が小さい。
            Log.w(TAG, "isAppInForeground failed: ${e.message}")
            false
        }
    }

    /**
     * 新着メッセージのフォールバック通知を表示する。
     *
     * @param srcPubkey 送信者のpubkey(通知IDの決定に使う)
     * @param transport ログ用の経路名("ble" / "aware")
     * @return 実際に通知を出したらtrue
     */
    fun notifyNewMessage(context: Context, srcPubkey: String, transport: String, messageId: String? = null, content: String? = null, backgroundConfirmed: Boolean = false): Boolean {
        try {
            if (srcPubkey.isBlank()) return false
            if (!messageNotificationsAllowed(context)) {
                BackgroundDiagnostics.record(context, "notification_disabled_by_setting", transport, messageId)
                return false
            }

            // 前面ならJSに任せる(チャット画面を開いている場合の抑制はJSしか判断できない)
            if (!backgroundConfirmed && isAppInForeground(context)) {
                BackgroundDiagnostics.record(context, "notification_skipped_foreground", transport, messageId)
                Log.d(TAG, "skip: app is in foreground ($transport)")
                return false
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    context, Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) {
                    BackgroundDiagnostics.record(context, "notification_permission_denied", transport, messageId)
                    Log.w(TAG, "POST_NOTIFICATIONS not granted, skip")
                    return false
                }
            }

            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                nm.getNotificationChannel(MESSAGE_CHANNEL_ID) == null
            ) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        MESSAGE_CHANNEL_ID, AppLanguage.text(context, R.string.ic_message_channel), NotificationManager.IMPORTANCE_HIGH
                    )
                )
            }

            BackgroundDiagnostics.record(context, "notification_attempt", transport, messageId,
                "enabled=${NotificationManagerCompat.from(context).areNotificationsEnabled()} channelImportance=${if (Build.VERSION.SDK_INT >= 26) nm.getNotificationChannel(MESSAGE_CHANNEL_ID)?.importance else -1}")
            val launchIntent = context.packageManager
                .getLaunchIntentForPackage(context.packageName)
                ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            val pendingIntent = PendingIntent.getActivity(
                context, 0, launchIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )

            val notification = NotificationCompat.Builder(context, MESSAGE_CHANNEL_ID)
                .setContentTitle(senderTitle(context, srcPubkey))
                .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                .setContentText(preview(content, 120).ifBlank { AppLanguage.text(context, R.string.ic_new_message) })
                .setSmallIcon(R.drawable.ic_stat_immunechat)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .build()

            NotificationManagerCompat.from(context)
                .notify(notificationIdFor(srcPubkey), notification)
            BackgroundDiagnostics.record(context, "notification_submitted", transport, messageId)
            Log.d(TAG, "posted for srcPubkey=${srcPubkey.take(16)} via=$transport")
            return true
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "notification_failed", transport, messageId, e.javaClass.simpleName)
            // 通知失敗で受信処理自体を止めない
            Log.w(TAG, "notifyNewMessage failed: ${e.message}")
            return false
        }
    }
}


