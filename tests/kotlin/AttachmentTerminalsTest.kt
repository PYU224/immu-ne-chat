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
    // Two connected streams model both directions without Android or a network permission.
    val receiptInput = java.io.PipedInputStream()
    val receiptOutput = java.io.PipedOutputStream(receiptInput)
    val confirmInput = java.io.PipedInputStream()
    val confirmOutput = java.io.PipedOutputStream(confirmInput)
    val readReceipt = java.util.concurrent.CountDownLatch(1)
    val receiverDone = java.util.concurrent.CountDownLatch(1)
    val error = java.util.concurrent.atomic.AtomicReference<Throwable?>()
    val receiver = Thread {
        try {
            receiptOutput.write(ATTACHMENT_VERIFIED_RECEIPT)
            receiptOutput.flush()
            check(awaitAttachmentReceiptSeen(confirmInput))
            check(readReceipt.count == 0L)
        } catch (e: Throwable) { error.set(e) }
        finally { receiverDone.countDown() }
    }.apply { isDaemon = true; start() }
    try {
        requireAttachmentReceipt(2, receiptInput.read())
        check(receiverDone.count == 1L) { "receiver released before sender confirmation" }
        readReceipt.countDown()
        confirmAttachmentReceipt(confirmOutput)
        check(receiverDone.await(2, java.util.concurrent.TimeUnit.SECONDS))
        error.get()?.let { throw it }
    } finally {
        receiptInput.close(); receiptOutput.close(); confirmInput.close(); confirmOutput.close()
        receiver.join(2_000)
    }
    check(!awaitAttachmentReceiptSeen(java.io.ByteArrayInputStream(byteArrayOf()))) // old sender EOF
    check(!awaitAttachmentReceiptSeen(java.io.ByteArrayInputStream(byteArrayOf(0))))
    println("PASS attachment terminals: cancellation/complete ordering, duplicate, peer isolation, expiry")
}

