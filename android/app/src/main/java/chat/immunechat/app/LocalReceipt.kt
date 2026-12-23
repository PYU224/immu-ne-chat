package chat.immunechat.app

/** Outcome of one attempt to return a receipt over BLE. */
internal enum class ReceiptRoute(val label: String, val sent: Boolean, val confirmed: Boolean) {
    /** A GATT write; the peer's app answered it. */
    WRITE("ble_write", true, true),
    /** A GATT notification; the OS reports success even if the peer's app never sees it. */
    REPLY("ble_reply", true, false),
    NONE("none", false, false),
}

/** The confirmed route first: receipts sent only as notifications were lost for hours
 * on a link whose writes still worked. The reply remains for peers without a return link. */
internal fun sendReceipt(write: () -> Boolean, reply: () -> Boolean): ReceiptRoute = when {
    write() -> ReceiptRoute.WRITE
    reply() -> ReceiptRoute.REPLY
    else -> ReceiptRoute.NONE
}

/** A repeated text means that earlier receipts did not arrive, so an unconfirmed reply
 * must not end the attempts. */
internal fun receiptDone(route: ReceiptRoute, duplicate: Boolean): Boolean =
    route.confirmed || (route.sent && !duplicate)
