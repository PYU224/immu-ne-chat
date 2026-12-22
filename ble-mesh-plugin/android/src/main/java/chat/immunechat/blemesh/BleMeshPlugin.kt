package chat.immunechat.blemesh

import android.Manifest
import android.os.Build
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(
    name = "BleMesh",
    permissions = [
        Permission(
            strings = [Manifest.permission.BLUETOOTH_ADVERTISE],
            alias = "bluetoothAdvertise"
        ),
        Permission(
            strings = [Manifest.permission.BLUETOOTH_CONNECT],
            alias = "bluetoothConnect"
        ),
        Permission(
            strings = [Manifest.permission.BLUETOOTH_SCAN],
            alias = "bluetoothScan"
        ),
        Permission(
            strings = [Manifest.permission.ACCESS_FINE_LOCATION],
            alias = "location"
        ),
        // Android 13+ (API 33) で WiFi Direct に必要
        Permission(
            strings = ["android.permission.NEARBY_WIFI_DEVICES"],
            alias = "nearbyWifi"
        ),
    ]
)
class BleMeshPlugin : Plugin() {

    private lateinit var service: BleMeshService
    private val bridgeGate = BridgeEventGate { android.os.SystemClock.elapsedRealtime() }

    override fun load() {
        BackgroundDiagnostics.record(context, "plugin_load", detail = BackgroundDiagnostics.environment(context).toString())
        service = BleMeshService.getOrCreate(context)

        // イベントをCapacitor経由でJSに通知
        service.onPeerFound = { peer ->
            if (bridgeGate.allowPeerChange()) {
                val evt = JSObject()
                evt.put("peer", peer.toJSObject())
                notifyListeners("peerFound", evt)
            }
        }

        service.onScanFailedCallback = { errorCode, reason ->
            val evt = JSObject()
            evt.put("errorCode", errorCode)
            evt.put("reason", reason)
            notifyListeners("scanFailed", evt)
        }

        service.onBleDebug = { stage, detail ->
            val evt = JSObject()
            evt.put("stage", stage)
            evt.put("detail", detail)
            if (bridgeGate.allowTelemetry()) notifyListeners("bleDebug", evt)
        }

        service.onScanHeartbeat = { msSinceLastResult, totalResultsSeen ->
            val evt = JSObject()
            evt.put("msSinceLastResult", msSinceLastResult)
            evt.put("totalResultsSeen", totalResultsSeen)
            if (bridgeGate.allowTelemetry()) notifyListeners("scanHeartbeat", evt)
        }

        service.onPeerLost = { address, pubkey ->
            val evt = JSObject()
            evt.put("deviceAddress", address)
            pubkey?.let { evt.put("pubkey", it) }
            if (bridgeGate.allowPeerChange()) notifyListeners("peerLost", evt)
        }

        service.onRssiUpdated = { address, pubkey, rssi ->
            val evt = JSObject()
            evt.put("deviceAddress", address)
            pubkey?.let { evt.put("pubkey", it) }
            evt.put("rssi", rssi)
            if (bridgeGate.allowTelemetry()) notifyListeners("rssiUpdated", evt)
        }

        service.onMessageReceived = { msg, fromAddress, hopCount ->
            val evt = JSObject()
            val msgObj = JSObject()
            msgObj.put("msgId", msg.msgId)
            msgObj.put("ttl", msg.ttl)
            msgObj.put("type", msg.type.value)
            msgObj.put("srcPubkey", msg.srcPubkey)
            msg.dstPubkey?.let { msgObj.put("dstPubkey", it) }
            msgObj.put("payload", msg.payload)
            evt.put("message", msgObj)
            evt.put("fromAddress", fromAddress)
            evt.put("hopCount", hopCount)
            BackgroundDiagnostics.record(context, "bridge_emit", "ble", msg.msgId,
                "listener=${hasListeners("messageReceived")}")
            notifyListeners("messageReceived", evt)
        }

        // ── WiFi Direct イベント ──
        service.onWifiDirectMessage = { msg: MeshMessage, fromPubkey: String ->
            val evt = JSObject()
            val msgObj = JSObject()
            msgObj.put("msgId", msg.msgId)
            msgObj.put("type", msg.type.value)
            msgObj.put("srcPubkey", msg.srcPubkey)
            msg.dstPubkey?.let { dstPk: String -> msgObj.put("dstPubkey", dstPk) }
            msgObj.put("payload", msg.payload)
            evt.put("message", msgObj)
            evt.put("fromPubkey", fromPubkey)
            notifyListeners("wifiDirectMessage", evt)
        }
        service.onFileSendProgress = { transferId: String, sent: Long, total: Long ->
            val evt = JSObject()
            evt.put("transferId", transferId)
            evt.put("sent", sent)
            evt.put("total", total)
            notifyListeners("fileSendProgress", evt)
        }
        service.onFileReceived = { transferId: String, fileName: String, mimeType: String, base64: String ->
            val evt = JSObject()
            evt.put("transferId", transferId)
            evt.put("fileName", fileName)
            evt.put("mimeType", mimeType)
            evt.put("data", base64)
            notifyListeners("fileReceived", evt)
        }
        service.onWifiDirectPeerConnected = { pubkey: String, isGO: Boolean ->
            val evt = JSObject()
            evt.put("pubkey", pubkey)
            val isGroupOwnerVal: Boolean = isGO
            evt.put("isGroupOwner", isGroupOwnerVal)
            notifyListeners("wifiDirectPeerConnected", evt)
        }
        service.onWifiDirectPeerDisconnected = { pubkey: String ->
            val evt = JSObject()
            evt.put("pubkey", pubkey)
            notifyListeners("wifiDirectPeerDisconnected", evt)
        }
        service.onOwnWdAddressReady = { addr: String ->
            val evt = JSObject()
            evt.put("address", addr)
            notifyListeners("wifiDirectAddressReady", evt)
        }
        // onP2pStateChanged / onDiagnostic: removed (not in BleMeshService)
    }

    override fun handleOnResume() {
        super.handleOnResume()
        if (bridgeGate.resumed()) notifyListeners("peersStale", JSObject())
        BleRecoveryReceiver.cancel(context, "activity_resume")
        BleMeshService.resumeForegroundDiscovery()
        BackgroundDiagnostics.record(context, "activity_resume", detail = BackgroundDiagnostics.environment(context).toString())
    }

    override fun handleOnPause() {
        bridgeGate.paused()
        BleRecoveryReceiver.schedule(context)
        BleMeshService.enterBackgroundDiscovery(context)
        BackgroundDiagnostics.record(context, "activity_pause", detail = BackgroundDiagnostics.environment(context).toString())
        super.handleOnPause()
    }

    override fun handleOnDestroy() {
        BackgroundDiagnostics.record(context, "plugin_destroy")
        super.handleOnDestroy()
    }

    @PluginMethod
    fun setAppLanguage(call: PluginCall) {
        val language = call.getString("language")
        if (language != "en" && language != "ja") {
            call.reject("Unsupported app language")
            return
        }
        try {
            AppLanguage.save(context, language)
            call.resolve()
        } catch (e: Exception) { call.reject("Unable to save app language", e) }
    }

    @PluginMethod
    fun getBackgroundDiagnostics(call: PluginCall) {
        call.resolve(JSObject(BackgroundDiagnostics.snapshot(context).toString()))
    }

    @PluginMethod
    fun clearBackgroundDiagnostics(call: PluginCall) {
        try {
            BackgroundDiagnostics.clear(context)
            call.resolve()
        } catch (e: Exception) { call.reject("Unable to clear diagnostics", e) }
    }

    @PluginMethod
    fun getPendingMessages(call: PluginCall) {
        try {
            val messages = PendingBleInbox.list(context)
            BackgroundDiagnostics.record(context, "pending_inbox_replay_listed", "ble",
                detail = "count=${messages.length()} pending=${PendingBleInbox.count(context)}")
            val result = JSObject()
            result.put("messages", messages)
            call.resolve(result)
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "pending_inbox_replay_failed", "ble",
                detail = "errorType=${e.javaClass.simpleName}")
            call.reject("Unable to read pending BLE messages", e)
        }
    }

    @PluginMethod
    fun acknowledgePendingMessage(call: PluginCall) {
        val wireId = call.getString("wireId")
        if (wireId.isNullOrBlank() || wireId.length > 128) {
            call.reject("wireId required")
            return
        }
        try {
            val removed = PendingBleInbox.acknowledge(context, wireId)
            BackgroundDiagnostics.record(context, "pending_inbox_acknowledged", "ble", wireId,
                "removed=$removed pending=${PendingBleInbox.count(context)}")
            val result = JSObject()
            result.put("removed", removed)
            call.resolve(result)
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "pending_inbox_ack_failed", "ble", wireId,
                "errorType=${e.javaClass.simpleName}")
            call.reject("Unable to acknowledge pending BLE message", e)
        }
    }

    @PluginMethod
    fun startForegroundService(call: PluginCall) {
        try {
            BleMeshForegroundService.start(context)
            call.resolve()
        } catch (e: Exception) {
            call.reject("Failed to start foreground service: ${e.message}")
        }
    }

    @PluginMethod
    fun stopForegroundService(call: PluginCall) {
        try {
            BleMeshForegroundService.stop(context)
            call.resolve()
        } catch (e: Exception) {
            call.reject("Failed to stop foreground service: ${e.message}")
        }
    }

    @PluginMethod
    override fun checkPermissions(call: PluginCall) {
        val result = JSObject()
        result.put("bluetooth", getBluetoothPermissionStatus())
        result.put("location", getPermissionStatus("location"))
        result.put("nearbyWifi", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            getPermissionStatus("nearbyWifi") else "granted")
        call.resolve(result)
    }

    @PluginMethod
    override fun requestPermissions(call: PluginCall) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // Android 13+: Bluetooth + location + NEARBY_WIFI_DEVICES
            requestPermissionForAliases(
                arrayOf("bluetoothAdvertise", "bluetoothConnect", "bluetoothScan", "location", "nearbyWifi"),
                call, "permissionsCallback"
            )
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            requestPermissionForAliases(
                arrayOf("bluetoothAdvertise", "bluetoothConnect", "bluetoothScan", "location"),
                call, "permissionsCallback"
            )
        } else {
            requestPermissionForAlias("location", call, "permissionsCallback")
        }
    }

    @PermissionCallback
    private fun permissionsCallback(call: PluginCall) {
        val result = JSObject()
        result.put("bluetooth", getBluetoothPermissionStatus())
        result.put("location", getPermissionStatus("location"))
        result.put("nearbyWifi", if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            getPermissionStatus("nearbyWifi") else "granted")
        call.resolve(result)
    }

    @PluginMethod
    fun initialize(call: PluginCall) {
        val pubkey = call.getString("pubkey") ?: run {
            call.reject("pubkey is required")
            return
        }
        val handle = call.getString("handle") ?: ""
        val displayName = call.getString("displayName") ?: ""
        val announceInterval = call.getLong("announceInterval") ?: 30_000L
        val maxHops = call.getInt("maxHops") ?: 3

        service.initialize(pubkey, handle, displayName, announceInterval, maxHops)
        call.resolve()
    }

    @PluginMethod
    fun start(call: PluginCall) {
        val success = service.start()
        val result = JSObject()
        result.put("success", success)
        if (success) call.resolve(result) else call.reject("Failed to start BLE mesh")
    }

    @PluginMethod
    fun requestDiscovery(call: PluginCall) {
        android.os.Handler(android.os.Looper.getMainLooper()).post {
            val result = JSObject().put("success", service.requestDiscovery())
            call.resolve(result)
        }
    }

    @PluginMethod
    fun stop(call: PluginCall) {
        service.stop()
        call.resolve()
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val deviceAddress = call.getString("deviceAddress") ?: run {
            call.reject("deviceAddress is required")
            return
        }
        val msgObj = call.getObject("message") ?: run {
            call.reject("message is required")
            return
        }

        val msg = parseMeshMessage(msgObj) ?: run {
            call.reject("Invalid message format")
            return
        }

        val ok = service.sendToAddress(deviceAddress, msg)
        if (ok) call.resolve() else call.reject("Failed to send message")
    }

    /** A request may arrive on the server side without a reverse client connection.
     * Use that subscribed connection first, then resolve current READY client addresses.
     * Notification completion is a transport handoff, not remote approval.
     */
    @PluginMethod
    fun sendConnectionControl(call: PluginCall) {
        val obj = call.getObject("message")
        val msg = if (obj != null) parseMeshMessage(obj) else null
        val payload = try { org.json.JSONObject(msg?.payload ?: "") } catch (_: Exception) { null }
        if (msg == null || msg.dstPubkey.isNullOrBlank() || payload?.optInt("v") != 3 ||
            payload.optString("t") !in setOf("cr", "ca", "cd")) {
            call.reject("Invalid connection control"); return
        }
        val reply = call.getString("replyAddress")
        Thread {
            try {
                var ok = reply != null && service.sendReplyToAddress(reply, msg)
                if (!ok) {
                    for (address in service.getAllAddressesForPubkey(msg.dstPubkey!!)) {
                        // Native dedup consumes a wire id even if an earlier write failed.
                        val attempt = msg.copy(msgId = java.util.UUID.randomUUID().toString())
                        if (service.sendToAddress(address, attempt)) { ok = true; break }
                    }
                }
                if (ok) call.resolve() else call.reject("No usable BLE connection control route")
            } catch (e: Exception) { call.reject("Connection control send failed", e) }
        }.apply { name = "ble-connect-control"; start() }
    }

    @PluginMethod
    fun broadcast(call: PluginCall) {
        val msgObj = call.getObject("message") ?: run {
            call.reject("message is required")
            return
        }
        val msg = parseMeshMessage(msgObj) ?: run {
            call.reject("Invalid message format")
            return
        }
        service.broadcast(msg)
        call.resolve()
    }

    @PluginMethod
    fun getConnectedPeers(call: PluginCall) {
        val peers = service.getConnectedPeersSortedByDistance()
        val arr = com.getcapacitor.JSArray()
        peers.forEach { arr.put(it.toJSObject()) }
        val result = JSObject()
        result.put("peers", arr)
        call.resolve(result)
    }

    // ============================================================
    // ヘルパー
    // ============================================================

    @PluginMethod
    fun wifiDirectConnect(call: PluginCall) {
        val wdAddress = call.getString("wdAddress") ?: run { call.reject("wdAddress required"); return }
        val peerPubkey = call.getString("peerPubkey") ?: run { call.reject("peerPubkey required"); return }
        service.wifiDirectConnect(wdAddress, peerPubkey)
        call.resolve()
    }

    @PluginMethod
    fun wifiDirectSend(call: PluginCall) {
        val dstPubkey = call.getString("dstPubkey") ?: run { call.reject("dstPubkey required"); return }
        val msgObj = call.getObject("message") ?: run { call.reject("message required"); return }
        val msg = parseMeshMessage(msgObj) ?: run { call.reject("Invalid message"); return }
        val ok = service.sendViaWifiDirect(dstPubkey, msg)
        if (ok) call.resolve() else call.reject("WiFi Direct send failed (not connected?)")
    }

    @PluginMethod
    fun sendFileViaWifiDirect(call: PluginCall) {
        val dstPubkey = call.getString("dstPubkey") ?: run { call.reject("dstPubkey required"); return }
        val transferId = call.getString("transferId") ?: run { call.reject("transferId required"); return }
        val fileName = call.getString("fileName") ?: run { call.reject("fileName required"); return }
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        val base64Data = call.getString("data") ?: run { call.reject("data required"); return }
        val data = android.util.Base64.decode(base64Data, android.util.Base64.NO_WRAP)
        val ok = service.sendFileViaWifiDirect(dstPubkey, transferId, fileName, mimeType, data)
        if (ok) call.resolve() else call.reject("WiFi Direct file send failed")
    }

    @PluginMethod
    fun wifiDirectDisconnect(call: PluginCall) {
        val peerPubkey = call.getString("peerPubkey") ?: run { call.reject("peerPubkey required"); return }
        service.wifiDirectDisconnect(peerPubkey)
        call.resolve()
    }

    @PluginMethod
    fun isWifiDirectConnected(call: PluginCall) {
        val peerPubkey = call.getString("peerPubkey") ?: run { call.reject("peerPubkey required"); return }
        val result = JSObject()
        result.put("connected", service.isWifiDirectConnected(peerPubkey))
        call.resolve(result)
    }

    /**
     * 自分の WiFi Direct MAC アドレスを返す。
     * Android 10+ では wifiDirectAddressReady イベントが発火しない端末があるため
     * JS 側フォールバックとして呼ばれる。
     */
    @PluginMethod
    fun getWifiDirectAddress(call: PluginCall) {
        // アドレスは wifiDirectAddressReady イベントで通知済み
        // 未取得の場合は requestOwnAddress() を再トリガー
        service.wifiDirectManager.requestOwnAddress()
        call.reject("WiFi Direct address not yet available — retrying requestOwnAddress()")
    }

    // discoverAndConnectWifiDirect: 削除（WiFi Direct一時無効化）

    private fun parseMeshMessage(obj: JSObject): MeshMessage? = try {
        MeshMessage(
            msgId = obj.getString("msgId") ?: java.util.UUID.randomUUID().toString(),
            ttl = obj.getInteger("ttl") ?: 3,
            type = MeshMessageType.from(obj.getString("type") ?: "message"),
            srcPubkey = obj.getString("srcPubkey") ?: "",
            dstPubkey = obj.getString("dstPubkey"),
            payload = obj.getString("payload") ?: ""
        )
    } catch (e: Exception) {
        null
    }

    private fun getBluetoothPermissionStatus(): String {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            if (getPermissionStatus("bluetoothAdvertise") == "granted" &&
                getPermissionStatus("bluetoothConnect") == "granted" &&
                getPermissionStatus("bluetoothScan") == "granted") "granted" else "denied"
        } else {
            "granted" // Android 11以下はBluetooth権限不要
        }
    }

    private fun getPermissionStatus(alias: String): String {
        return if (getPermissionState(alias) == PermissionState.GRANTED) "granted" else "denied"
    }
}

