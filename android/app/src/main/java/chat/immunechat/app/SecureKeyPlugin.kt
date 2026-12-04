package chat.immunechat.app

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * SecureKeyPlugin — Android Keystore による秘密値の保護 (2026-07-18)
 *
 * 背景: アカウント秘密鍵はCapacitor Preferences(平文のSharedPreferences)に
 * 保存されており、root化端末・バックアップ抽出・他アプリの脆弱性経由で
 * 読み取られるリスクがあった。
 *
 * 方式: Android Keystore内に生成したAES-256-GCM鍵(端末外に取り出し不可)で
 * 値を暗号化し、暗号文(iv||ct)だけをSharedPreferencesに保存する。
 * androidx.security(EncryptedSharedPreferences)は1.1でdeprecatedのため
 * 使わず、標準APIのみで実装(依存追加なし・約100行)。
 *
 * 制約: Keystore鍵は端末ローカル。機種変更やアプリ再インストールでは
 * 復号できないため、アカウントはエクスポート(QR/JSON)でのみ移行できる。
 * これは秘密鍵保護としては正しい性質(クラウドバックアップに平文が
 * 乗らない)なので仕様とする。JS側は書き込み後の読み戻し検証に成功する
 * まで旧平文を消さない(2段階コミット)こと。
 */
@CapacitorPlugin(name = "SecureKey")
class SecureKeyPlugin : Plugin() {

    companion object {
        private const val TAG = "SecureKeyPlugin"
        private const val KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "immunechat-secure-v1"
        private const val PREFS = "immunechat_secure_store"
        private const val GCM_TAG_BITS = 128

        private fun getOrCreateKey(): SecretKey {
            val ks = KeyStore.getInstance(KEYSTORE).apply { load(null) }
            (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
            val kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
            kg.init(
                KeyGenParameterSpec.Builder(
                    KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256)
                    // 画面ロック必須にはしない(ロックなし端末でもアプリを使えるように)
                    .setUserAuthenticationRequired(false)
                    .build()
            )
            return kg.generateKey()
        }

        internal fun readSecret(context: Context, key: String): String? {
            val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            val encoded = prefs.getString(key, null) ?: return null
            val ivLen = prefs.getInt("${key}__ivlen", 12)
            val blob = Base64.decode(encoded, Base64.NO_WRAP)
            require(ivLen == 12 && blob.size > ivLen)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, blob, 0, ivLen))
            return String(cipher.doFinal(blob, ivLen, blob.size - ivLen), Charsets.UTF_8)
        }
    }

    private fun prefs() = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    @PluginMethod
    fun isAvailable(call: PluginCall) {
        try {
            getOrCreateKey()
            call.resolve(JSObject().put("available", true))
        } catch (e: Exception) {
            Log.w(TAG, "Keystore unavailable: ${e.message}")
            call.resolve(JSObject().put("available", false).put("reason", e.message ?: "unknown"))
        }
    }

    @PluginMethod
    fun set(call: PluginCall) {
        val key = call.getString("key") ?: run { call.reject("key required"); return }
        val value = call.getString("value") ?: run { call.reject("value required"); return }
        try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val iv = cipher.iv
            val ct = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
            val blob = ByteArray(iv.size + ct.size)
            iv.copyInto(blob, 0)
            ct.copyInto(blob, iv.size)
            prefs().edit()
                .putString(key, Base64.encodeToString(blob, Base64.NO_WRAP))
                .putInt("${key}__ivlen", iv.size)
                .apply()
            call.resolve(JSObject().put("ok", true))
        } catch (e: Exception) {
            Log.e(TAG, "set failed: ${e.message}")
            call.reject("secure set failed: ${e.message}")
        }
    }

    @PluginMethod
    fun get(call: PluginCall) {
        val key = call.getString("key") ?: run { call.reject("key required"); return }
        try {
            call.resolve(JSObject().put("value", readSecret(context, key)))
        } catch (e: Exception) {
            // 鍵ローテーション・破損・別端末復元などで復号不能な場合はnull
            // (呼び出し側の2段階コミットが平文フォールバックを保持している)
            Log.w(TAG, "get failed for $key: ${e.message}")
            call.resolve(JSObject().put("value", null as String?))
        }
    }

    @PluginMethod
    fun remove(call: PluginCall) {
        val key = call.getString("key") ?: run { call.reject("key required"); return }
        prefs().edit().remove(key).remove("${key}__ivlen").apply()
        call.resolve(JSObject().put("ok", true))
    }
}
