package chat.immunechat.app

fun main() {
    var now = 0L
    val q = FileHandshakeAssist { now }
    q.begin("xiaomi", "image-a", "nan_accept")
    check(q.due() == listOf(FileHandshakeAssist.Attempt("xiaomi", "image-a", "nan_accept", 1)))
    check(q.due().isEmpty())
    now = 2_999
    check(q.due().isEmpty())
    now = 3_000
    check(q.due().single().attempt == 2)
    // A competing/duplicate control must not replace the peer, phase or deadline.
    q.begin("other", "image-a", "nan_ready")
    now = 40_000
    check(q.due().single() == FileHandshakeAssist.Attempt("xiaomi", "image-a", "nan_accept", 3))
    check(q.due().isEmpty()) // waking does not flood BLE with missed retries
    now = 45_000
    check(!q.contains("image-a"))
    check(q.due().isEmpty())
    q.begin("pixel", "image-b", "nan_ready")
    q.begin("xiaomi", "image-c", "nan_accept")
    q.remove("image-b") // completion/cancel of one transfer leaves the other alone
    check(q.due().single().gid == "image-c")
    q.remove("image-c")
    now += 3_000
    check(q.due().isEmpty())
    check(runCatching { q.begin("pixel", "bad", "unknown") }.isFailure)
    println("FileHandshakeAssist: retry deadline, identity, duplicate, cancellation and suspension passed")
}
