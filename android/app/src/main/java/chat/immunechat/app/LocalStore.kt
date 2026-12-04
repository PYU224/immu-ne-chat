package chat.immunechat.app

import android.content.Context
import android.content.ContentValues
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import org.json.JSONArray
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Accepted receipts never expire before UI import. Capacity exhaustion rejects new input. */
class LocalStore(private val context: Context) : SQLiteOpenHelper(context, "local_delivery_v4.db", null, 2) {
    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE events(id TEXT PRIMARY KEY, body TEXT NOT NULL)")
        db.execSQL("CREATE TABLE offers(id TEXT PRIMARY KEY, body TEXT NOT NULL)")
        db.execSQL("CREATE TABLE seen(id TEXT PRIMARY KEY, at INTEGER NOT NULL)")
        createRejections(db)
    }
    private fun createRejections(db: SQLiteDatabase) {
        db.execSQL("CREATE TABLE IF NOT EXISTS rejected_offers(id TEXT PRIMARY KEY, expires INTEGER NOT NULL)")
    }
    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        if(oldVersion<2)createRejections(db)
    }
    @Synchronized fun isRejected(peer: String, gid: String): Boolean =
        readableDatabase.rawQuery("SELECT 1 FROM rejected_offers WHERE id=? AND expires>?",
            arrayOf("$peer:$gid", System.currentTimeMillis().toString())).use { it.moveToFirst() }

    @Synchronized fun rejectOffer(peer: String, gid: String) {
        val db=writableDatabase
        val now=System.currentTimeMillis()
        db.beginTransaction()
        try {
            db.delete("rejected_offers","expires<=?",arrayOf(now.toString()))
            db.rawQuery("SELECT count(*) FROM rejected_offers",null).use {
                check(it.moveToFirst() && (it.getInt(0)<1024 || isRejected(peer,gid))) { "rejection history full" }
            }
            // Longer than the 90s offer lifetime and 120s control validity window.
            db.insertWithOnConflict("rejected_offers",null,ContentValues().apply {
                put("id","$peer:$gid");put("expires",now+600_000L)
            },SQLiteDatabase.CONFLICT_REPLACE).also { check(it != -1L) }
            db.delete("offers","id=?",arrayOf("$peer:$gid"))
            db.setTransactionSuccessful()
        } finally { db.endTransaction() }
    }
    private fun key(): SecretKey {
        val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (ks.getKey("immunechat-local-v4", null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance("AES", "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder("immunechat-local-v4", KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes("GCM").setEncryptionPaddings("NoPadding").setKeySize(256).build())
        }.generateKey()
    }
    @Synchronized private fun encrypt(text: String): String {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key())
        return Base64.getEncoder().encodeToString(c.iv + c.doFinal(text.toByteArray(Charsets.UTF_8)))
    }
    @Synchronized private fun decrypt(text: String): String {
        val bytes = Base64.getDecoder().decode(text)
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes.copyOfRange(0,12)))
        return String(c.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
    }
    fun config(): JSONObject = try {
        context.getSharedPreferences("local_delivery_v4", 0).getString("config", null)?.let { JSONObject(decrypt(it)) } ?: JSONObject()
    } catch (_: Exception) { JSONObject() }
    fun configure(config: JSONObject) {
        check(context.getSharedPreferences("local_delivery_v4", 0).edit().putString("config", encrypt(config.toString())).commit())
    }
    @Synchronized fun put(id: String, event: JSONObject): Boolean {
        val db = writableDatabase
        db.beginTransaction()
        try {
            db.rawQuery("SELECT 1 FROM seen WHERE id=?", arrayOf(id)).use { if(it.moveToFirst()) return false }
            db.rawQuery("SELECT count(*),coalesce(sum(length(body)),0) FROM events", null).use {
                check(it.moveToFirst() && it.getInt(0) < 2000 && it.getLong(1) < 32L*1024*1024) { "native inbox full" }
            }
            db.insertOrThrow("events", null, ContentValues().apply { put("id",id);put("body",encrypt(event.toString())) })
            db.insertOrThrow("seen", null, ContentValues().apply { put("id",id);put("at",System.currentTimeMillis()) })
            db.setTransactionSuccessful()
            return true
        } finally { db.endTransaction() }
    }
    /** Claim notification ownership after the UI has committed the same message. */
    @Synchronized fun remember(id: String): Boolean =
        writableDatabase.insertWithOnConflict("seen", null, ContentValues().apply {
            put("id", id)
            put("at", System.currentTimeMillis())
        }, SQLiteDatabase.CONFLICT_IGNORE) != -1L

    @Synchronized fun list(): JSONArray {
        val items=JSONArray()
        readableDatabase.rawQuery("SELECT id,body FROM events ORDER BY rowid LIMIT 16",null).use { c ->
            while(c.moveToNext()) items.put(JSONObject(decrypt(c.getString(1))).put("eventId",c.getString(0)))
        }
        return items
    }
    @Synchronized fun acknowledge(id: String) { writableDatabase.delete("events","id=?",arrayOf(id)) }
    @Synchronized fun saveOffer(id: String, offer: JSONObject) {
        writableDatabase.insertWithOnConflict("offers",null,ContentValues().apply {put("id",id);put("body",encrypt(offer.toString()))},SQLiteDatabase.CONFLICT_REPLACE)
    }
    @Synchronized fun deleteOffer(id: String) { writableDatabase.delete("offers","id=?",arrayOf(id)) }
    @Synchronized fun loadOffers(): List<JSONObject> {
        val result=mutableListOf<JSONObject>()
        readableDatabase.rawQuery("SELECT body FROM offers",null).use { c->while(c.moveToNext())result.add(JSONObject(decrypt(c.getString(0)))) }
        return result
    }
    @Synchronized fun clear() { writableDatabase.execSQL("DELETE FROM events"); writableDatabase.execSQL("DELETE FROM seen");writableDatabase.execSQL("DELETE FROM offers");writableDatabase.execSQL("DELETE FROM rejected_offers") }
}

