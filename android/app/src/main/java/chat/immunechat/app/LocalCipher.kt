package chat.immunechat.app

import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** Local protocol v4: AES-256-GCM; directional identities are authenticated as AAD.
 * Key input is a NIP-44 conversation key, never an account private key.
 * Domain separation prevents reuse with Nostr, NAN PSK, or attachment encryption.
 */
object LocalCipher {
    const val MAX_TEXT_BYTES = 1024 * 1024
    const val MAX_WIRE_BYTES = 10 * 1024 * 1024
    fun derive(key: ByteArray, domain: String): ByteArray {
        require(key.size == 32)
        return MessageDigest.getInstance("SHA-256").digest(key + domain.toByteArray(Charsets.UTF_8))
    }
    fun seal(key: ByteArray, from: String, to: String, plain: String): String {
        val bytes = plain.toByteArray(Charsets.UTF_8)
        require(bytes.size <= MAX_WIRE_BYTES)
        val nonce = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(derive(key, "immunechat-local-v4"), "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD("immunechat-local-v4:$from:$to".toByteArray(Charsets.UTF_8))
        return "IC4:" + Base64.getEncoder().encodeToString(nonce + cipher.doFinal(bytes))
    }
    fun open(key: ByteArray, from: String, to: String, sealed: String): String {
        require(sealed.startsWith("IC4:") && sealed.length <= MAX_WIRE_BYTES)
        val bytes = Base64.getDecoder().decode(sealed.substring(4))
        require(bytes.size >= 28)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(derive(key, "immunechat-local-v4"), "AES"), GCMParameterSpec(128, bytes.copyOfRange(0, 12)))
        cipher.updateAAD("immunechat-local-v4:$from:$to".toByteArray(Charsets.UTF_8))
        return String(cipher.doFinal(bytes.copyOfRange(12, bytes.size)), Charsets.UTF_8)
    }
}
