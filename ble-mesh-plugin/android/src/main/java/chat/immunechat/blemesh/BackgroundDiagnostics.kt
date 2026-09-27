package chat.immunechat.blemesh

import android.Manifest
import android.app.ActivityManager
import android.app.NotificationManager
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** Metadata only; independent of the WebView. This is NOT a message inbox. */
object BackgroundDiagnostics {
    private const val LIMIT = 1000
    private val processSession = UUID.randomUUID().toString()
    private var helper: SQLiteOpenHelper? = null
    private var writeFailures = 0

    private fun db(context: Context): SQLiteDatabase {
        if (helper == null) helper = object : SQLiteOpenHelper(
            context.applicationContext, "background_diagnostics.db", null, 1
        ) {
            override fun onCreate(db: SQLiteDatabase) {
                db.execSQL("CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)")
            }
            override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
        }
        return helper!!.writableDatabase
    }

    // IDs arriving from the radio are untrusted; do not accidentally log arbitrary text.
    fun safeId(value: String?): String = value?.takeIf {
        it.length in 1..128 && it.matches(Regex("[A-Za-z0-9_.:-]+"))
    } ?: "unknown"

    // Parse only the outer ID; never persist payload/ciphertext. It is not authenticated yet.
    fun bleApplicationId(payload: String): String = try {
        val json = if (payload.startsWith("{")) payload else String(
            android.util.Base64.decode(payload, android.util.Base64.NO_WRAP), Charsets.UTF_8)
        safeId(JSONObject(json).optString("mid"))
    } catch (_: Exception) { "unknown" }

    @Synchronized
    fun record(context: Context, stage: String, transport: String = "native",
               messageId: String? = null, detail: String = "") {
        try {
            val event = JSONObject()
                .put("ts", System.currentTimeMillis())
                .put("elapsedRealtimeMs", SystemClock.elapsedRealtime())
                .put("processSession", processSession).put("pid", android.os.Process.myPid())
                .put("stage", stage).put("transport", transport)
                .put("messageId", safeId(messageId)).put("detail", detail.take(2048))
            val database = db(context)
            database.beginTransaction()
            try {
                database.insertOrThrow("events", null, ContentValues().apply { put("data", event.toString()) })
                database.execSQL("DELETE FROM events WHERE id NOT IN (SELECT id FROM events ORDER BY id DESC LIMIT $LIMIT)")
                database.setTransactionSuccessful()
            } finally {
                database.endTransaction()
            }
        } catch (_: Exception) {
            // Diagnostics must never break delivery. Expose the failure count on export.
            writeFailures++
        }
    }

    fun environment(context: Context): JSONObject {
        val result = JSONObject().put("processSession", processSession)
            .put("pid", android.os.Process.myPid()).put("bleEngineActive", BleMeshService.isActive)
        try {
            val info = context.packageManager.getPackageInfo(context.packageName, 0)
            result.put("versionName", info.versionName)
                .put("versionCode", if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong())
            val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
            val state = ActivityManager.RunningAppProcessInfo()
            ActivityManager.getMyMemoryState(state)
            result.put("processImportance", state.importance)
                .put("interactive", power.isInteractive).put("deviceIdle", power.isDeviceIdleMode)
                .put("powerSave", power.isPowerSaveMode)
                .put("ignoringBatteryOptimizations", power.isIgnoringBatteryOptimizations(context.packageName))
                .put("notificationsEnabled", NotificationManagerCompat.from(context).areNotificationsEnabled())
            val permissions = JSONObject()
            val names = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION)
            if (Build.VERSION.SDK_INT >= 31) names.addAll(listOf(
                Manifest.permission.BLUETOOTH_SCAN, Manifest.permission.BLUETOOTH_CONNECT,
                Manifest.permission.BLUETOOTH_ADVERTISE))
            if (Build.VERSION.SDK_INT >= 33) names.addAll(listOf(
                Manifest.permission.POST_NOTIFICATIONS, Manifest.permission.NEARBY_WIFI_DEVICES))
            for (name in names) permissions.put(name,
                ContextCompat.checkSelfPermission(context, name) == PackageManager.PERMISSION_GRANTED)
            result.put("permissions", permissions)
            if (Build.VERSION.SDK_INT >= 28) {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
                result.put("backgroundRestricted", am.isBackgroundRestricted)
            }
            if (Build.VERSION.SDK_INT >= 26) {
                val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                val channels = JSONObject()
                for (id in listOf("messages", "immunechat_bg", "immunechat_wake")) {
                    channels.put(id, nm.getNotificationChannel(id)?.importance ?: JSONObject.NULL)
                }
                result.put("channelImportance", channels)
            }
        } catch (e: Exception) { result.put("errorType", e.javaClass.simpleName) }
        return result
    }

    @Synchronized
    fun snapshot(context: Context): JSONObject {
        val result = environment(context).put("limit", LIMIT).put("writeFailuresThisProcess", writeFailures)
        try { result.put("pendingBleInbox", PendingBleInbox.count(context)) }
        catch (e: Exception) { result.put("pendingBleInboxErrorType", e.javaClass.simpleName) }
        val events = JSONArray()
        try {
            db(context).rawQuery("SELECT id, data FROM events ORDER BY id", null).use { cursor ->
                while (cursor.moveToNext()) events.put(JSONObject(cursor.getString(1)).put("sequence", cursor.getLong(0)))
            }
        } catch (e: Exception) { result.put("readErrorType", e.javaClass.simpleName) }
        return result.put("events", events)
    }

    @Synchronized
    fun clear(context: Context) {
        db(context).delete("events", null, null)
        writeFailures = 0
    }
}

