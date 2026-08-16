// ── テスト実行用のシム ──
// android.jar のメソッドは呼ぶと "Stub!" 例外を投げるため、JVM上でロジックを
// 動かすには実装のあるクラスで置き換える必要がある。ここでは Base64 と
// JSONObject の2つだけを実装で差し替える。MeshProtocol が触る Android API は
// この2つしかないため、これで純ロジックがJVM上で動く。
package android.util
object Base64 {
    const val NO_WRAP = 2
    @JvmStatic fun encodeToString(input: ByteArray, flags: Int): String =
        java.util.Base64.getEncoder().encodeToString(input)
    @JvmStatic fun decode(str: String, flags: Int): ByteArray =
        try { java.util.Base64.getDecoder().decode(str) }
        catch (e: Exception) { throw IllegalArgumentException(e.message) }
}
