package chat.immunechat.app

fun main() {
    val deadline=90_000L
    // Reproduce 10/15: ready is delivered over BLE while the duplicate ready
    // is still being received over a 196-byte NAN transfer.
    check(attachmentStart(9_000,deadline,true,true,true)==AttachmentStart.WAIT_SLOT)
    check(attachmentStart(10_000,deadline,true,true,false)==AttachmentStart.START)
    check(attachmentStart(11_000,deadline,true,true,true)==AttachmentStart.WAIT_SLOT)
    // Waiting must stay bounded, even when control retries never release the slot.
    check(attachmentStart(deadline,deadline,true,true,true)==AttachmentStart.EXPIRED)
    check(attachmentStart(0,deadline,false,true,false)==AttachmentStart.WAIT_READY)
    check(attachmentStart(0,deadline,true,false,false)==AttachmentStart.WAIT_PEER)
    // Permission and discovery remain required after the old control transfer ends.
    check(attachmentStart(10_000,deadline,false,true,false)!=AttachmentStart.START)
    // BLE consent arrived with only a publish handle (or no peer at all).
    val discovery = AttachmentDiscovery()
    check(attachmentStart(0, deadline, true, freshSubscribePeer=false, peerBusy=false) == AttachmentStart.WAIT_PEER)
    discovery.refreshIfDue(0) { error("initial discovery still has time") }
    discovery.refreshIfDue(2_999) { error("premature refresh") }
    discovery.refreshIfDue(3_000) { false } // Another transfer owns the subscription.
    check(discovery.refreshes == 0)
    discovery.refreshIfDue(4_000) { true }
    check(attachmentStart(5_000, deadline, true, true, false) == AttachmentStart.START)
    // If discovery is lost after handoff to metadata, retain the same budget.
    discovery.refreshIfDue(5_001) { error("duplicate metadata refresh") }
    discovery.refreshIfDue(19_000) { true }
    discovery.refreshIfDue(34_000) { true }
    discovery.refreshIfDue(49_000) { error("budget exhausted") }
    check(discovery.refreshes == 3)
    println("AttachmentStartGate: overlapping control transfer, bounded wait, consent and discovery passed")
}
