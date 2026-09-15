package chat.immunechat.app

fun main() {
    var now = 0L
    val gate = AttachmentTerminals { now }
    check(gate.state("peer", "pending") == null)
    check(gate.finish("peer", "pending", "cancelled") == "cancelled")
    check(gate.finish("peer", "pending", "complete") == "cancelled")
    check(gate.state("other", "pending") == null)
    check(gate.finish("peer", "saved", "complete") == "complete")
    check(gate.finish("peer", "saved", "cancelled") == "complete")
    check(gate.finish("peer", "pending", "cancelled") == "cancelled")
    now = 600_001
    check(gate.state("peer", "pending") == null)
    requireAttachmentReceipt(2, ATTACHMENT_VERIFIED_RECEIPT)
    for (receipt in listOf(-1, -2, 0)) {
        var failed = false
        try { requireAttachmentReceipt(2, receipt) } catch (_: java.io.IOException) { failed = true }
        check(failed) { "EOF, timeout or rejection must not complete a v2 attachment" }
    }
    requireAttachmentReceipt(1, -1)
    println("PASS attachment terminals: cancellation/complete ordering, duplicate, peer isolation, expiry")
}
