package chat.immunechat.app

import java.util.Base64

fun main() {
    val key=ByteArray(32){it.toByte()}
    val a="a".repeat(64);val b="b".repeat(64)
    val text="長文😀".repeat(30000)
    val sealed=LocalCipher.seal(key,a,b,text)
    check(LocalCipher.open(key,a,b,sealed)==text)
    check(LocalCipher.seal(key,a,b,text)!=sealed)
    fun rejects(f:()->Unit){check(runCatching(f).isFailure)}
    rejects{LocalCipher.open(key,b,a,sealed)}
    rejects{LocalCipher.open(ByteArray(32),a,b,sealed)}
    val bytes=Base64.getDecoder().decode(sealed.substring(4));bytes[15]=(bytes[15].toInt() xor 1).toByte()
    rejects{LocalCipher.open(key,a,b,"IC4:"+Base64.getEncoder().encodeToString(bytes))}
    rejects{LocalCipher.open(key,a,b,"IC4:")}
    rejects{LocalCipher.open(key,a,b,"plaintext")}
    rejects{LocalCipher.seal(key,a,b,"x".repeat(LocalCipher.MAX_WIRE_BYTES+1))}
    check(!LocalCipher.derive(key,"immunechat-local-v4").contentEquals(LocalCipher.derive(key,"immunechat-aware-psk-v1")))
    println("PASS local v4: long Unicode text, nonce uniqueness, direction binding, wrong key, tamper, bounds, domain separation")
}
