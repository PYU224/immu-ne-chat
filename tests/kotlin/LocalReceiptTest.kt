package chat.immunechat.app

fun main() {
    val calls = mutableListOf<String>()
    fun send(write: Boolean, reply: Boolean): ReceiptRoute {
        calls.clear()
        return sendReceipt({ calls += "write"; write }, { calls += "reply"; reply })
    }
    // Field case: both routes report success, but notifications never reach the peer's app.
    check(send(true, true) == ReceiptRoute.WRITE && calls == listOf("write"))
    check(send(false, true) == ReceiptRoute.REPLY && calls == listOf("write", "reply"))
    check(send(false, false) == ReceiptRoute.NONE)
    for (duplicate in listOf(false, true)) {
        check(receiptDone(ReceiptRoute.WRITE, duplicate))
        check(!receiptDone(ReceiptRoute.NONE, duplicate))
    }
    check(receiptDone(ReceiptRoute.REPLY, duplicate = false))
    check(!receiptDone(ReceiptRoute.REPLY, duplicate = true)) { "the sender is still waiting" }
    println("LocalReceipt: confirmed write first, reply fallback, repeated text keeps trying passed")
}
