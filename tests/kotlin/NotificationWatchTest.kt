package chat.immunechat.blemesh

fun main() {
    val watch = NotificationWatch(0)
    check(watch.check(74_999) == NotificationWatch.Check.OK)
    check(watch.received(30_000) == null)
    check(watch.check(104_999) == NotificationWatch.Check.OK)
    check(watch.check(105_000) == NotificationWatch.Check.FIRST_SILENT)
    check(watch.check(135_000) == NotificationWatch.Check.STILL_SILENT)
    check(watch.received(140_000) == 110_000L)
    check(watch.received(170_000) == null)
    check(watch.check(245_000) == NotificationWatch.Check.FIRST_SILENT) { "a later silence is reported again" }
    println("NotificationWatch: silence, recovery and repeated silence passed")
}
