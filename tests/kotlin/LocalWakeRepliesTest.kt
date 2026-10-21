package chat.immunechat.app

fun main() {
    val replies=LocalWakeReplies()
    check(replies.begin("pixel","one",0))
    check(replies.begin("pixel","two",0))
    check(replies.begin("xiaomi","one",0))
    check(replies.due(0){true}.size==3)
    check(replies.due(2999){true}.isEmpty())
    val queued=replies.due(3000){true}
    check(queued.size==3)
    replies.complete("pixel","one",3001)
    check(!replies.current("pixel","one",3002)) // cancel already queued GATT writes
    check(replies.current("pixel","two",3002))
    check(replies.current("xiaomi","one",3002))
    check(!replies.begin("pixel","one",3003)) // late wake cannot resurrect completed text
    check(replies.begin("pixel","two",19000))
    check(!replies.current("pixel","two",20000)) // duplicate cannot extend deadline
    replies.complete("pixel","early",21000) // text arrived before wake control
    check(!replies.begin("pixel","early",21001))
    replies.clear();check(!replies.isNotEmpty())
    check(replies.begin("pixel","early",21002))
    check(replies.due(21003){false}.isEmpty())
    println("LocalWakeReplies: completion, queued writes, late wake, peer/attempt isolation, expiry and reset passed")
}
