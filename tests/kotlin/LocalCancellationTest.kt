package chat.immunechat.app
fun main() {
    var now=0L
    val pixel=LocalCancellation { now }; val xiaomi=LocalCancellation { now }
    var pixelStops=0; var xiaomiStops=0; var pixelPackets=0; var xiaomiPackets=0
    fun receiveOnXiaomi() {
        xiaomi.cancel("pixel","image",false,{xiaomiStops++},{xiaomiPackets++;true})
        xiaomi.cancel("pixel","image",false,{xiaomiStops++},{xiaomiPackets++;true}) // JS replay
    }
    val first=pixel.cancel("xiaomi","image",true,{pixelStops++},{pixelPackets++;receiveOnXiaomi();true})
    check(first.status=="cancelled" && first.first && first.notification=="enqueued")
    repeat(500) { receiveOnXiaomi();pixel.cancel("xiaomi","image",false,{pixelStops++},{pixelPackets++;true}) }
    check(pixelStops==1 && xiaomiStops==1 && pixelPackets==1 && xiaomiPackets==0)
    check(!xiaomi.cancel("pixel","image",true,{xiaomiStops++},{xiaomiPackets++;true}).first)
    pixel.complete("xiaomi","saved")
    check(pixel.cancel("xiaomi","saved",true,{error("saved file changed")},{error("saved file cancelled remotely")}).status=="complete")
    check(pixel.cancel("another","image",false,{}, {error("remote cancellation echoed")}).first)
    check(pixel.cancel("xiaomi","recursive",true,{
        check(!pixel.cancel("xiaomi","recursive",true,{error("duplicate cleanup")},{error("echo")}).first)
    },{true}).first)
    var failures=0;var notices=0
    pixel.fail("xiaomi","failed",true,{
        failures++
        check(!pixel.fail("xiaomi","failed",true,{error("reentrant cleanup")},{error("echo")}).first)
    },{notices++;true})
    repeat(500) {
        check(!pixel.fail("xiaomi","failed",true,{failures++},{notices++;true}).first)
        xiaomi.fail("pixel","failed",false,{failures++},{error("remote failure echoed")})
    }
    check(failures==2 && notices==1)
    check(xiaomi.state("pixel","failed")=="failed")
    check(xiaomi.cancel("pixel","failed",true,{error("failure reverted")},{error("echo")}).status=="failed")
    check(pixel.fail("xiaomi","saved",true,{error("saved file erased")},{error("saved file failed remotely")}).status=="complete")
    check(pixel.state("other","failed")==null)
    now=600_001;check(pixel.state("xiaomi","image")==null)
    println("LocalCancellation: two-device echo loop, 500 duplicates, reentry, completion and peer isolation passed")
}
