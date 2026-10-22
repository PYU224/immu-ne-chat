package chat.immunechat.blemesh

fun main() {
    var enabled=false; var resource: String?="scanner"; var writes=0;var failures=0
    fun scan()=BleRadioGate.run({enabled},{resource},{writes++},{failures++})
    check(!scan() && writes==0) // airplane mode
    enabled=true;resource=null
    check(!scan() && writes==0) // adapter ON, scanner not ready yet
    resource="scanner";check(scan() && writes==1)
    check(!BleRadioGate.run({enabled},{enabled=false;resource},{writes++},{failures++}))
    check(writes==1) // radio disappeared after acquiring scanner
    enabled=true
    check(!BleRadioGate.run({enabled},{resource},{throw IllegalStateException("radio off during OS call")},{failures++}))
    check(failures==1)
    check(scan() && writes==2) // later recovery succeeds
    println("BleRadioGate: OFF, null scanner, TOCTOU, callback exception and ON recovery passed")
}
