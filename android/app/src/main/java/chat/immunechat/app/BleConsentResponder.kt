package chat.immunechat.app

internal enum class BleConsentResponder { IGNORE, WAIT, PEER_BOUND, PSK_PUBLISH }

/** Only authenticated consent for an active v2 transfer can open the PSK-only responder. */
internal fun bleConsentResponder(owner: String?, peer: String, version: Int?,
                                 hasHandle: Boolean, hasPublish: Boolean, sdk: Int): BleConsentResponder {
    if (owner == null || owner != peer || version != 2) return BleConsentResponder.IGNORE
    if (hasHandle) return BleConsentResponder.PEER_BOUND
    if (sdk >= 31 && hasPublish) return BleConsentResponder.PSK_PUBLISH
    return BleConsentResponder.WAIT
}
