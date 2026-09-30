package chat.immunechat.blemesh

/** App-level receiver installed by Application, also after a cold BLE wake. */
object NativeDelivery {
    @Volatile var receive: ((MeshMessage, String) -> Boolean)? = null
}
