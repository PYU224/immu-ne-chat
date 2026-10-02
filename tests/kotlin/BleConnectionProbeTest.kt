package chat.immunechat.blemesh

fun main() {
    val ok = BleConnectionProbe("peer")
    val callback = Thread { ok.complete(true, "peer") }.apply { start() }
    check(ok.await(1_000)); callback.join()
    val wrong = BleConnectionProbe("peer")
    wrong.complete(true, "other"); check(!wrong.await(1))
    val denied = BleConnectionProbe("peer")
    denied.complete(false, "peer"); check(!denied.await(1))
    val timeout = BleConnectionProbe("peer")
    check(!timeout.await(1))
    timeout.complete(true, "peer"); check(!timeout.valid)
    val missing = BleConnectionProbe(null)
    missing.complete(true, null); check(!missing.await(1))
    println("PASS BLE probe: response, identity mismatch, GATT error, timeout, late callback, missing identity")
}
