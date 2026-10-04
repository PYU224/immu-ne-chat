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
            val result = returnVerifiedAttachmentReceipt(confirmInput, receiptOutput) {}
            check(result == ReceiptConfirmation.CONFIRMED)
            check(readReceipt.count == 0L)
            receiptOutput.close()
        } catch (e: Throwable) { error.set(e) }
        finally { receiverDone.countDown() }
    }.apply { isDaemon = true; start() }
    try {
        requireAttachmentReceipt(2, receiptInput.read())
        check(receiverDone.count == 1L) { "receiver released before sender confirmation" }
        readReceipt.countDown()
        check(finishVerifiedAttachmentSend(ATTACHMENT_VERIFIED_RECEIPT,
            receiptInput, confirmOutput) { confirmOutput.close() } == AttachmentClose.PEER_CLOSED)
        check(receiverDone.await(2, java.util.concurrent.TimeUnit.SECONDS))
        error.get()?.let { throw it }
    } finally {
        receiptInput.close(); receiptOutput.close(); confirmInput.close(); confirmOutput.close()
        receiver.join(2_000)
    }
    check(!awaitAttachmentReceiptSeen(java.io.ByteArrayInputStream(byteArrayOf()))) // old sender EOF
    check(!awaitAttachmentReceiptSeen(java.io.ByteArrayInputStream(byteArrayOf(0))))
    fun inputError(error: java.io.IOException) = object : java.io.InputStream() {
        override fun read(): Int = throw error
    }
    val brokenOutput = object : java.io.OutputStream() {
        override fun write(value: Int) { throw java.net.SocketException("closed") }
    }
    val receiverCases = listOf(
        java.io.ByteArrayInputStream(byteArrayOf(7)) to ReceiptConfirmation.CONFIRMED,
        java.io.ByteArrayInputStream(byteArrayOf()) to ReceiptConfirmation.LEGACY_EOF,
        java.io.ByteArrayInputStream(byteArrayOf(8)) to ReceiptConfirmation.UNEXPECTED_BYTE,
        inputError(java.net.SocketTimeoutException()) to ReceiptConfirmation.TIMED_OUT,
        inputError(java.net.SocketException()) to ReceiptConfirmation.CONNECTION_CLOSED,
    )
    for ((input, expected) in receiverCases) {
        var sent = false
        val output = java.io.ByteArrayOutputStream()
        check(returnVerifiedAttachmentReceipt(input, output) { sent = true } == expected)
        check(sent && output.toByteArray().contentEquals(byteArrayOf(6)))
    }
    check(returnVerifiedAttachmentReceipt(java.io.ByteArrayInputStream(byteArrayOf(7)), brokenOutput) {
        error("send failure must not report receipt sent")
    } == ReceiptConfirmation.SEND_FAILED)
    val senderCases = listOf(
        java.io.ByteArrayInputStream(byteArrayOf()) to AttachmentClose.PEER_CLOSED,
        java.io.ByteArrayInputStream(byteArrayOf(8)) to AttachmentClose.UNEXPECTED_BYTE,
        inputError(java.net.SocketTimeoutException()) to AttachmentClose.TIMED_OUT,
        inputError(java.net.SocketException()) to AttachmentClose.CONNECTION_CLOSED,
    )
    for ((input, expected) in senderCases) {
        val output = java.io.ByteArrayOutputStream()
        var halfClosed = false
        check(finishVerifiedAttachmentSend(6, input, output) { halfClosed = true } == expected)
        check(halfClosed && output.toByteArray().contentEquals(byteArrayOf(7)))
    }
    check(finishVerifiedAttachmentSend(6, java.io.ByteArrayInputStream(byteArrayOf()), brokenOutput) {
        error("cannot half-close before sending confirmation")
    } == AttachmentClose.CONFIRM_SEND_FAILED)
    for (invalid in listOf(-1, -2, 0, 7)) {
        var rejected = false
        val output = java.io.ByteArrayOutputStream()
        try {
            finishVerifiedAttachmentSend(invalid, java.io.ByteArrayInputStream(byteArrayOf()), output) {
                error("invalid receipt cannot complete delivery")
            }
        } catch (_: java.io.IOException) { rejected = true }
        check(rejected && output.size() == 0)
    }
    println("PASS attachment terminals: cancellation/complete ordering, duplicate, peer isolation, expiry")
}

