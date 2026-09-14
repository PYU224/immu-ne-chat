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
    println("PASS attachment terminals: cancellation/complete ordering, duplicate, peer isolation, expiry")
}
