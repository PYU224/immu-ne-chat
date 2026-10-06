package chat.immunechat.blemesh
fun main() {
    val first=BleRecoveryPolicy.deadline(1_000,0,BleRecoveryPolicy.FIRST_CHECK_MS)
    check(first==16_000L)
    check(BleRecoveryPolicy.deadline(2_000,first,BleRecoveryPolicy.BACKGROUND_CHECK_MS)==first)
    check(BleRecoveryPolicy.deadline(3_000,first,BleRecoveryPolicy.FIRST_CHECK_MS)==first)
    val next=BleRecoveryPolicy.deadline(16_000,0,BleRecoveryPolicy.BACKGROUND_CHECK_MS)
    check(next==916_000L)
    check(BleRecoveryPolicy.deadline(20_000,next,BleRecoveryPolicy.FIRST_CHECK_MS)==35_000L)
    check(BleRecoveryPolicy.keepChecking(true,true))
    check(!BleRecoveryPolicy.keepChecking(false,true))
    check(!BleRecoveryPolicy.keepChecking(true,false))
    println("BleRecoveryPolicy: pre-kill reservation, no postponement, coarse checks, foreground/disabled gates passed")
}
