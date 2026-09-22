package chat.immunechat.blemesh

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

/**
 * WebViewが存在しない間に届いたBLEメッセージを、アプリのサンドボックス内へ保持する。
 * payloadは通信層ですでに暗号化済みであり、ここでは復号しない。
 * JS側が処理完了を明示するまで行を削除しない（at-least-once配送）。
 */
object PendingBleInbox {
    private const val DB_NAME = "pending_ble_inbox.db"
    private const val DB_VERSION = 1
    private const val MAX_ROWS = 128
    private const val MAX_AGE_MS = 24L * 60L * 60L * 1000L
    private const val REPLAY_BATCH = MAX_ROWS
    private var helper: SQLiteOpenHelper? = null

    private fun db(context: Context): SQLiteDatabase {
        if (helper == null) helper = object : SQLiteOpenHelper(
            context.applicationContext, DB_NAME, null, DB_VERSION
        ) {
            override fun onCreate(db: SQLiteDatabase) {
                db.execSQL(
                    "CREATE TABLE pending_messages (" +
                        "wire_id TEXT PRIMARY KEY," +
                        "received_at INTEGER NOT NULL," +
                        "from_address TEXT NOT NULL," +
                        "hop_count INTEGER NOT NULL," +
                        "message_json TEXT NOT NULL)"
                )
                db.execSQL("CREATE INDEX pending_received_at ON pending_messages(received_at)")
            }

            override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit
        }
        return helper!!.writableDatabase
    }

    @Synchronized
    fun enqueue(context: Context, message: MeshMessage, fromAddress: String, hopCount: Int): Boolean {
        val database = db(context)
        val now = System.currentTimeMillis()
        database.beginTransaction()
        return try {
            prune(database, now)
            val inserted = database.insertWithOnConflict(
                "pending_messages", null, ContentValues().apply {
                    put("wire_id", message.msgId)
                    put("received_at", now)
                    put("from_address", fromAddress.take(128))
                    put("hop_count", hopCount)
                    put("message_json", message.toJson())
                }, SQLiteDatabase.CONFLICT_IGNORE
            ) != -1L
            database.execSQL(
                "DELETE FROM pending_messages WHERE wire_id IN (" +
                    "SELECT wire_id FROM pending_messages ORDER BY received_at DESC LIMIT -1 OFFSET $MAX_ROWS)"
            )
            database.setTransactionSuccessful()
            inserted
        } finally {
            database.endTransaction()
        }
    }

    @Synchronized
    fun list(context: Context): JSONArray {
        val database = db(context)
        val now = System.currentTimeMillis()
        prune(database, now)
        val result = JSONArray()
        database.rawQuery(
            "SELECT wire_id, received_at, from_address, hop_count, message_json " +
                "FROM pending_messages ORDER BY received_at ASC LIMIT $REPLAY_BATCH", null
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val message = try { JSONObject(cursor.getString(4)) } catch (_: Exception) { null }
                if (message != null) result.put(JSONObject()
                    .put("wireId", cursor.getString(0))
                    .put("receivedAt", cursor.getLong(1))
                    .put("fromAddress", cursor.getString(2))
                    .put("hopCount", cursor.getInt(3))
                    .put("message", message))
            }
        }
        return result
    }

    @Synchronized
    fun acknowledge(context: Context, wireId: String): Boolean =
        db(context).delete("pending_messages", "wire_id = ?", arrayOf(wireId)) > 0

    @Synchronized
    fun count(context: Context): Int {
        val database = db(context)
        prune(database, System.currentTimeMillis())
        database.rawQuery("SELECT COUNT(*) FROM pending_messages", null).use { cursor ->
            return if (cursor.moveToFirst()) cursor.getInt(0) else 0
        }
    }

    private fun prune(database: SQLiteDatabase, now: Long) {
        database.delete("pending_messages", "received_at < ?", arrayOf((now - MAX_AGE_MS).toString()))
    }
}
