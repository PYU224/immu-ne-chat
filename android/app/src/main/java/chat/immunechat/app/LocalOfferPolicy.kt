package chat.immunechat.app

/** An authenticated BLE offer is consent for exactly one peer/gid/size/hash. */
object LocalOfferPolicy {
    fun mayAutoAccept(
        approved: Boolean, expires: Long, now: Long,
        expectedPeer: String, peer: String, expectedId: String, id: String,
        expectedSize: Int, size: Int, expectedHash: String, hash: String,
    ): Boolean = approved && now < expires && expectedPeer == peer && expectedId == id &&
        size in 1..(5 * 1024 * 1024) && expectedSize == size &&
        hash.matches(Regex("[0-9a-f]{64}")) && expectedHash == hash
}
