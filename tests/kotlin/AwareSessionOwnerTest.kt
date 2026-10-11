package chat.immunechat.app

fun main() {
    val closed = mutableListOf<String>()
    val owner = AwareSessionOwner<String> { closed.add(it) }
    val callbacks = mutableListOf<(String) -> Unit>()
    var attaches = 0; var ready = 0; var failed = 0
    fun request() = owner.ensure({ ok, _ -> attaches++; callbacks.add(ok) }, { ready++ }, { failed++ })
    request(); request()
    check(attaches == 1) { "publish and subscribe must share in-flight attach" }
    val initial = owner.generation
    owner.invalidate()
    check(failed == 2 && !owner.current(initial))
    request()
    callbacks[0]("old")
    check(closed == listOf("old") && ready == 0 && owner.session == null)
    callbacks[1]("new")
    check(owner.session == "new" && ready == 1)
    request()
    check(attaches == 2 && ready == 2) { "reuse live attach" }
    owner.invalidate(permanent = true)
    check(closed == listOf("old", "new"))
    request()
    check(attaches == 2 && failed == 3) { "disposed engine cannot restart" }

    val late = AwareSessionOwner<String> { closed.add(it) }
    var finish: ((String) -> Unit)? = null
    late.ensure({ ok, _ -> finish = ok }, { error("resurrected closed engine") }, {})
    late.invalidate(permanent = true)
    finish!!("late")
    check(closed.last() == "late" && late.session == null)

    val failedOwner = AwareSessionOwner<String> {}
    var failures = 0
    failedOwner.ensure({ _, _ -> error("attach exception") }, {}, { failures++ })
    failedOwner.ensure({ ok, _ -> ok("retry") }, {}, { failures++ })
    check(failures == 1 && failedOwner.session == "retry")

    // One ready callback can stop the owner before the next waiter is invoked.
    val reentrant = AwareSessionOwner<String> {}
    var complete: ((String) -> Unit)? = null
    var cancelled = false
    reentrant.ensure({ ok, _ -> complete = ok }, { reentrant.invalidate() }, {})
    reentrant.ensure({ _, _ -> error("duplicate attach") }, { error("stale waiter") }, { cancelled = true })
    complete!!("session")
    check(cancelled)
    println("AwareSessionOwner: all tests passed")
}
