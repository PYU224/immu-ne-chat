// テスト実行用の最小 org.json 実装（MeshProtocol が使う範囲のみ）。
// android.jar の org.json は呼ぶと "Stub!" を投げるため差し替える。
package org.json
class JSONException(m: String) : RuntimeException(m)
class JSONObject {
    private val map = LinkedHashMap<String, Any?>()
    constructor()
    constructor(src: String) { Parser(src).parseInto(map) }
    fun put(k: String, v: Any?): JSONObject { map[k] = v; return this }
    fun put(k: String, v: Int): JSONObject { map[k] = v; return this }
    fun has(k: String) = map.containsKey(k)
    fun getString(k: String): String = map[k]?.toString() ?: throw JSONException("no $k")
    fun getInt(k: String): Int = when (val v = map[k]) {
        is Int -> v; is Long -> v.toInt(); is Double -> v.toInt()
        is String -> v.toIntOrNull() ?: throw JSONException("bad int $k")
        else -> throw JSONException("no $k")
    }
    fun optString(k: String): String = map[k]?.toString() ?: ""
    fun optString(k: String, d: String): String = map[k]?.toString() ?: d
    override fun toString(): String = map.entries.joinToString(",", "{", "}") { (k, v) ->
        "\"${esc(k)}\":" + when (v) { null -> "null"; is Int, is Long, is Double, is Boolean -> "$v"; else -> "\"${esc(v.toString())}\"" }
    }
    private fun esc(s: String) = s.replace("\\", "\\\\").replace("\"", "\\\"")
        .replace("\n", "\\n").replace("\r", "\\r").replace("\t", "\\t")

    private class Parser(val s: String) {
        var i = 0
        fun parseInto(m: MutableMap<String, Any?>) {
            ws(); expect('{'); ws()
            if (peek() == '}') { i++; return }
            while (true) {
                ws(); val k = str(); ws(); expect(':'); ws()
                m[k] = value(); ws()
                if (peek() == ',') { i++; continue }
                expect('}'); return
            }
        }
        fun ws() { while (i < s.length && s[i].isWhitespace()) i++ }
        fun peek() = if (i < s.length) s[i] else '\u0000'
        fun expect(c: Char) { if (peek() != c) throw JSONException("expected $c at $i"); i++ }
        fun str(): String {
            expect('"'); val sb = StringBuilder()
            while (true) {
                if (i >= s.length) throw JSONException("eof in string")
                val c = s[i++]
                if (c == '"') break
                if (c == '\\') { val e = s[i++]; sb.append(when (e) {
                    'n' -> '\n'; 'r' -> '\r'; 't' -> '\t'; 'b' -> '\b'
                    'u' -> { val h = s.substring(i, i + 4); i += 4; h.toInt(16).toChar() }
                    else -> e }) } else sb.append(c)
            }
            return sb.toString()
        }
        fun value(): Any? = when (peek()) {
            '"' -> str()
            '{' -> { val m = LinkedHashMap<String, Any?>(); Parser(s.substring(i)).also { p -> p.parseInto(m); i += p.i }; m }
            't' -> { i += 4; true }
            'f' -> { i += 5; false }
            'n' -> { i += 4; null }
            else -> { val st = i; while (i < s.length && (s[i].isDigit() || s[i] in "-+.eE")) i++
                      val t = s.substring(st, i); t.toIntOrNull() ?: t.toDouble() }
        }
    }
}
