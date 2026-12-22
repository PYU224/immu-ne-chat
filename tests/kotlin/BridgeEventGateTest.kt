package chat.immunechat.blemesh

fun main() {
    var now = 1_000L
    val gate = BridgeEventGate { now }
    check(gate.allowTelemetry() && gate.allowPeerChange())
    check(!gate.resumed()) { "first resume needs no resync" }
    gate.paused()
    check(!gate.allowTelemetry()) { "telemetry stops at once" }
    check(gate.allowPeerChange()) { "peer changes continue until the WebView freezes" }
    check(!gate.resumed()) { "a short pause drops no peer change" }
    gate.paused(); now += 30_000; gate.paused(); now += 30_000
    check(!gate.allowPeerChange()) { "a second pause must not extend the grace period" }
    check(!gate.allowPeerChange())
    check(gate.resumed()) { "dropped changes ask for exactly one resync" }
    check(!gate.resumed())
    check(gate.allowTelemetry() && gate.allowPeerChange())
    println("BridgeEventGate: telemetry, grace period and single resync passed")
}
