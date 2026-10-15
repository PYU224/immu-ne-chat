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
    println("AttachmentStartGate: overlapping control transfer, bounded wait, consent and discovery passed")
}
