package chat.immunechat.app

import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray
import org.json.JSONObject

/**
 * NativeDbPlugin — 会話・メッセージ永続化のためのSQLite (2026-07-19)
 *
 * 背景: これまで全メッセージ履歴をCapacitor Preferences(SharedPreferences)に
 * 会話ごとの巨大JSON文字列として保存しており、メッセージ1件の状態更新でも
 * 履歴全体のJSON.parse/stringifyと全書き換えが発生していた。履歴が増えると
 * 性能が線形悪化し、SharedPreferencesのサイズ上限にも近づく。
 *
 * 方式: @capacitor-community/sqlite等の外部依存は導入せず、Android標準の
 * android.database.sqliteのみで最小のプラグインを自作する
 * (SecureKeyPluginと同じ方針: 依存を増やさない・全コードを掌握する)。
 * スキーマ管理・マイグレーションはJS側(services/db.ts)が担当し、
 * 本プラグインは run / query / batch の3操作だけを提供する。
 *
 * バインド値: JSONの string / number / boolean / null に対応。
 * BLOBは扱わない(添付はbase64文字列のままdata列のJSONに内包)。
 */
@CapacitorPlugin(name = "NativeDb")
class NativeDbPlugin : Plugin() {

    companion object {
        private const val TAG = "NativeDbPlugin"
        private const val DB_NAME = "immunechat.db"
        private const val DB_VERSION = 1
    }

    private var helper: SQLiteOpenHelper? = null

    private fun db(): SQLiteDatabase {
        val h = helper ?: object : SQLiteOpenHelper(context, DB_NAME, null, DB_VERSION) {
            // スキーマはJS側がCREATE TABLE IF NOT EXISTSで管理する
            override fun onCreate(db: SQLiteDatabase) {}
            override fun onUpgrade(db: SQLiteDatabase, oldV: Int, newV: Int) {}
        }.also { helper = it }
        return h.writableDatabase
    }

    /** JSONArrayのバインド値をexecSQL用のObject配列に変換 */
    private fun bindArgs(params: JSONArray?): Array<Any?> {
        if (params == null) return emptyArray()
        return Array(params.length()) { i ->
            when {
                params.isNull(i) -> null
                else -> when (val v = params.get(i)) {
                    is Boolean -> if (v) 1 else 0
                    else -> v  // String / Int / Long / Double
                }
            }
        }
    }

    private fun exec(database: SQLiteDatabase, sql: String, params: JSONArray?) {
        val args = bindArgs(params)
        if (args.isEmpty()) database.execSQL(sql) else database.execSQL(sql, args)
    }

    @PluginMethod
    fun open(call: PluginCall) {
        try {
            db()
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            Log.e(TAG, "open failed: ${e.message}")
            call.reject("open failed: ${e.message}")
        }
    }

    /** 単発の書き込み系SQL */
    @PluginMethod
    fun run(call: PluginCall) {
        val sql = call.getString("sql") ?: run { call.reject("sql required"); return }
        val params = call.getArray("params")
        try {
            exec(db(), sql, params?.let { JSONArray(it.toString()) })
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            Log.e(TAG, "run failed: ${e.message} sql=${sql.take(80)}")
            call.reject("run failed: ${e.message}")
        }
    }

    /**
     * 複数SQLを1トランザクションで実行(全成功or全ロールバック)。
     * statements: [{sql, params?}, ...]
     */
    @PluginMethod
    fun batch(call: PluginCall) {
        val statements = call.getArray("statements") ?: run { call.reject("statements required"); return }
        val database = db()
        try {
            val arr = JSONArray(statements.toString())
            database.beginTransaction()
            try {
                for (i in 0 until arr.length()) {
                    val st = arr.getJSONObject(i)
                    exec(database, st.getString("sql"), st.optJSONArray("params"))
                }
                database.setTransactionSuccessful()
            } finally {
                database.endTransaction()
            }
            call.resolve(JSObject().put("ok", true).put("count", statements.length()))
        } catch (e: Exception) {
            Log.e(TAG, "batch failed: ${e.message}")
            call.reject("batch failed: ${e.message}")
        }
    }

    /** SELECT。rows: 行の配列(列名→値のオブジェクト) */
    @PluginMethod
    fun query(call: PluginCall) {
        val sql = call.getString("sql") ?: run { call.reject("sql required"); return }
        val params = call.getArray("params")
        try {
            val args: Array<String?> = params?.let {
                val ja = JSONArray(it.toString())
                Array(ja.length()) { i -> if (ja.isNull(i)) null else ja.get(i).toString() }
            } ?: emptyArray()
            val cursor = db().rawQuery(sql, args)
            val rows = JSArray()
            cursor.use { c ->
                val cols = c.columnNames
                while (c.moveToNext()) {
                    val row = JSObject()
                    for (idx in cols.indices) {
                        when (c.getType(idx)) {
                            android.database.Cursor.FIELD_TYPE_NULL -> row.put(cols[idx], JSONObject.NULL)
                            android.database.Cursor.FIELD_TYPE_INTEGER -> row.put(cols[idx], c.getLong(idx))
                            android.database.Cursor.FIELD_TYPE_FLOAT -> row.put(cols[idx], c.getDouble(idx))
                            else -> row.put(cols[idx], c.getString(idx))
                        }
                    }
                    rows.put(row)
                }
            }
            call.resolve(JSObject().put("rows", rows))
        } catch (e: Exception) {
            Log.e(TAG, "query failed: ${e.message} sql=${sql.take(80)}")
            call.reject("query failed: ${e.message}")
        }
    }
}
