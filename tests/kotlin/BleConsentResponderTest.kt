package chat.immunechat.app
fun main() {
    check(bleConsentResponder("xiaomi","xiaomi",2,false,true,35)==BleConsentResponder.PSK_PUBLISH)
    check(bleConsentResponder("xiaomi","xiaomi",2,true,true,35)==BleConsentResponder.PEER_BOUND)
    check(bleConsentResponder("xiaomi","other",2,false,true,35)==BleConsentResponder.IGNORE)
    check(bleConsentResponder(null,"xiaomi",2,false,true,35)==BleConsentResponder.IGNORE)
    check(bleConsentResponder("xiaomi","xiaomi",1,false,true,35)==BleConsentResponder.IGNORE)
    check(bleConsentResponder("xiaomi","xiaomi",2,false,false,35)==BleConsentResponder.WAIT)
    check(bleConsentResponder("xiaomi","xiaomi",2,false,true,30)==BleConsentResponder.WAIT)
    check(bleConsentResponder("xiaomi","xiaomi",2,true,true,29)==BleConsentResponder.PEER_BOUND)
    println("BleConsentResponder: missing handle, wrong peer, inactive transfer, legacy and API gates passed")
}
