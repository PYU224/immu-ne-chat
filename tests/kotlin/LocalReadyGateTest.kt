package chat.immunechat.app

fun main() {
    val gate=LocalReadyGate()
    gate.begin("message-a","pixel",20_000)
    check(!gate.ready("message-a","pixel",1)) // cached discovery is not an ACK
    check(!gate.acknowledge("message-a","other",2))
    check(!gate.acknowledge("old-message","pixel",2))
    check(gate.acknowledge("message-a","pixel",3))
    check(gate.ready("message-a","pixel",4))
    check(!gate.ready("message-a","other",4))
    check(!gate.ready("message-a","pixel",20_000))
    check(!gate.acknowledge("message-a","pixel",20_000))
    gate.begin("message-a","pixel",40_000)
    check(!gate.ready("message-a","pixel",20_001)) // a new attempt needs a new ACK
    check(gate.acknowledge("message-a","pixel",20_002))
    gate.remove("message-a")
    check(!gate.ready("message-a","pixel",20_003))
    check(!gate.acknowledge("message-a","pixel",20_003))
    println("LocalReadyGate: authenticated peer, attempt and expiry tests passed")
}
