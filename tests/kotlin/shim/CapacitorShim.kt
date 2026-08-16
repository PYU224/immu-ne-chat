// MeshProtocol.kt の末尾にある `typealias JSObject = com.getcapacitor.JSObject` を
// 解決するためだけの最小スタブ。テストでは JSObject の中身を使わない。
package com.getcapacitor
open class JSObject {
    private val m = LinkedHashMap<String, Any?>()
    fun put(k: String, v: Any?): JSObject { m[k] = v; return this }
    fun put(k: String, v: Int): JSObject { m[k] = v; return this }
    fun put(k: String, v: Long): JSObject { m[k] = v; return this }
    fun put(k: String, v: Boolean): JSObject { m[k] = v; return this }
    fun put(k: String, v: Double): JSObject { m[k] = v; return this }
    fun getString(k: String): String? = m[k] as? String
    override fun toString() = m.toString()
}
