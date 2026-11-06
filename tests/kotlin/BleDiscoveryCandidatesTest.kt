package chat.immunechat.blemesh

fun main() {
    val now = 1_000_000L
    check(BleDiscoveryCandidates.isFresh(now - 30_000, now))
    check(!BleDiscoveryCandidates.isFresh(now - 30_001, now))
    check(!BleDiscoveryCandidates.isFresh(0, now))
    check(!BleDiscoveryCandidates.isFresh(now + 1, now))
    val candidates = BleDiscoveryCandidates(capacity = 2)
    // Five-minute-old OEM batch must never create a connection candidate.
    check(!candidates.observe("old", now - 300_000, now))
    check(candidates.size() == 0)
    check(candidates.observe("A", now, now))
    val generation = candidates.generation("A")
    check(candidates.canConnect("A", now + 25_000)) // setup timeout + retry delay
    check(!candidates.canConnect("A", now + 30_001)) // queued/retry evidence expired
    // Delayed/out-of-order results must not refresh or rewind observation time.
    check(candidates.observe("A", now - 5_000, now + 5_000))
    check(candidates.canConnect("A", now + 30_000))
    check(!candidates.canConnect("A", now + 30_001))
    check(candidates.observe("A", now + 40_000, now + 40_000))
    check(candidates.canConnect("A", now + 60_000))
    check(candidates.generation("A") == generation)
    check(candidates.observe("B", now, now))
    repeat(1_000) { check(!candidates.observe("rotated-$it", now, now)) }
    check(candidates.size() == 2)
    check(candidates.prune(now + 120_000, emptySet()).isEmpty())
    check(candidates.prune(now + 160_001, setOf("A")) == listOf("B"))
    // An active setup survives cleanup, then expires once idle.
    check(candidates.generation("A") == generation)
    check(candidates.prune(now + 160_002, emptySet()) == listOf("A"))
    check(!candidates.canConnect("A", now + 160_002))
    check(candidates.observe("A", now + 160_003, now + 160_003))
    check(candidates.generation("A") != generation) // obsolete retry cannot resurrect it
    val secondGeneration = candidates.generation("A")
    candidates.clear()
    check(candidates.observe("A", now + 200_000, now + 200_000))
    check(candidates.generation("A") != secondGeneration) // stop/start too
    candidates.remove("A") // identified peer is no longer an unresolved candidate
    check(candidates.size() == 0)
    check(BleDiscoveryCandidates.shouldDisableBatching(5_000, now - 300_000, now))
    check(!BleDiscoveryCandidates.shouldDisableBatching(0, now - 300_000, now))
    check(!BleDiscoveryCandidates.shouldDisableBatching(5_000, now - 5_000, now))
    check(!BleDiscoveryCandidates.shouldDisableBatching(5_000, 0, now))
    check(!BleDiscoveryCandidates.shouldDisableBatching(5_000, now + 1, now))
    println("BleDiscoveryCandidates: all checks passed")
}
