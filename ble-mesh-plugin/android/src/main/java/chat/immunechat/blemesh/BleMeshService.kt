package chat.immunechat.blemesh

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

private const val TAG = "BleMeshService"

/**
 * メッセージ通知チャンネルID。JS側(App.vue)がLocalNotifications.createChannel({id:'messages',...})
 * で作成するチャンネルと同じIDを使う。既に存在する場合、Androidは重複作成を無視するので
 * どちらが先に作成しても問題ない。
 */
private const val MESSAGE_CHANNEL_ID = "messages"

/**
 * srcPubkeyから決定的な通知IDを生成する。
 * JS側(App.vue sendMessageNotification)も同じアルゴリズム(Javaの文字列hashCode相当)で
 * 同じpubkeyから同じIDを計算するため、後からJS側が「表示名つきの通知」を発行した際に
 * 同じ通知として上書きされ、二重通知にならずに済む。
 */
private fun notificationIdFor(pubkey: String): Int {
    var h = 0
    for (c in pubkey) h = 31 * h + c.code
    return h and 0x7fffffff
}

@SuppressLint("MissingPermission")
class BleMeshService(private val context: Context) {

    companion object {
        // プロセスが生きていて既にBLEメッシュが動いている間は、BleWakeReceiverが
        // 同じスキャン結果を重複して受け取ってもアプリを前面に起こさないようにする
        // ためのフラグ。プロセスが完全終了すればこの値は自動的にfalseへ戻る
        // (companion objectはプロセスと寿命を共にするstaticなので、再起動すれば
        // 初期値に戻る)。
        @Volatile
        var isActive: Boolean = false
            private set
    }

    /**
     * BLEで受信したチャットメッセージを即座にネイティブ通知として表示する。
     *
     * 背景: 通知の実体(LocalNotifications.schedule)は現状App.vue側のJSで呼ばれているが、
     * 画面消灯・アプリ未起動が続きAndroidにプロセスを凍結された場合、WebView側のJSは
     * ネイティブのGATT受信イベントを受け取ってもすぐには実行されないことがある。
     * このメソッドはGATT受信直後・JSを一切介さずにAndroidのNotificationManagerを直接叩くため、
     * WebViewの生死に関わらずメッセージ受信を必ずユーザーに知らせられる。
     * 表示名までは(JS側のcontacts storeにネイティブから安全にアクセスする手段がないため)
     * 解決できないので簡素な内容にとどめ、JSが後から動けば表示名つきの通知に更新される。
     */
    private fun notifyNewMessageNative(msg: MeshMessage) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                val granted = ContextCompat.checkSelfPermission(
                    context, Manifest.permission.POST_NOTIFICATIONS
                ) == PackageManager.PERMISSION_GRANTED
                if (!granted) {
                    Log.w(TAG, "notifyNewMessageNative: POST_NOTIFICATIONS not granted, skip")
                    return
                }
            }

            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                nm.getNotificationChannel(MESSAGE_CHANNEL_ID) == null
            ) {
                nm.createNotificationChannel(
                    NotificationChannel(
                        MESSAGE_CHANNEL_ID, "メッセージ", NotificationManager.IMPORTANCE_HIGH
                    )
                )
            }

            val launchIntent = context.packageManager
                .getLaunchIntentForPackage(context.packageName)
                ?.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
            val pendingIntent = PendingIntent.getActivity(
                context, 0, launchIntent,
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
            )

            val notification = NotificationCompat.Builder(context, MESSAGE_CHANNEL_ID)
                .setContentTitle("ImmuneChat")
                .setContentText("新着メッセージがあります")
                .setSmallIcon(R.drawable.ic_stat_immunechat)
                .setContentIntent(pendingIntent)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .build()

            NotificationManagerCompat.from(context).notify(notificationIdFor(msg.srcPubkey), notification)
            Log.d(TAG, "notifyNewMessageNative: posted for srcPubkey=${msg.srcPubkey.take(16)}")
        } catch (e: Exception) {
            // 通知表示に失敗してもBLE受信処理自体は継続させる
            Log.w(TAG, "notifyNewMessageNative failed: ${e.message}")
        }
    }

    private var myPubkey = ""
    private var backgroundScanPendingIntent: PendingIntent? = null
    private var myHandle = ""
    private var myDisplayName = ""
    private var maxHops = 3
    private var announceIntervalMs = 30_000L

    private val bluetoothManager: BluetoothManager =
        context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager
    private val bluetoothAdapter: BluetoothAdapter = bluetoothManager.adapter
    private val bleScanner: BluetoothLeScanner get() = bluetoothAdapter.bluetoothLeScanner
    private val bleAdvertiser: BluetoothLeAdvertiser get() = bluetoothAdapter.bluetoothLeAdvertiser

    private var gattServer: BluetoothGattServer? = null
    private val connectedClients = ConcurrentHashMap<String, BluetoothGatt>()
    private val peerTable = ConcurrentHashMap<String, DiscoveredPeer>()
    // pubkey → 複数アドレス（同一アカウントの複数端末対応）
    private val pubkeyToAddresses = ConcurrentHashMap<String, MutableList<String>>()
    private val dedup = MessageDeduplicator(512)
    private val chunkAssembler = ChunkAssembler()

    /** チャンク送信の1データ単位(バイト)。ヘッダー込みで509バイト以内に収まる値 */
    /** チャンクの生データ上限。Base64+JSONヘッダー込みで509バイト以内に収まる値: floor((509-85)/4)*3 = 318 */
    private val CHUNK_DATA_BYTES = 318

    var onPeerFound: ((DiscoveredPeer) -> Unit)? = null
    var onPeerLost: ((String, String?) -> Unit)? = null
    var onRssiUpdated: ((String, String?, Int) -> Unit)? = null
    var onMessageReceived: ((MeshMessage, String, Int) -> Unit)? = null
    var onWifiDirectMessage: ((MeshMessage, String) -> Unit)? = null
    var onWifiDirectPeerConnected: ((String, Boolean) -> Unit)? = null
    var onFileSendProgress: ((String, Long, Long) -> Unit)? = null
    var onFileReceived: ((String, String, String, String) -> Unit)? = null
    var onWifiDirectPeerDisconnected: ((String) -> Unit)? = null
    var onOwnWdAddressReady: ((String) -> Unit)? = null

    val wifiDirectManager: WifiDirectManager by lazy {
        WifiDirectManager(context).also { wd ->
            wd.onMessageReceived      = { msg, from -> onWifiDirectMessage?.invoke(msg, from) }
            wd.onPeerConnected        = { pubkey, isGO -> onWifiDirectPeerConnected?.invoke(pubkey, isGO) }
            wd.onPeerDisconnected     = { pubkey -> onWifiDirectPeerDisconnected?.invoke(pubkey) }
            wd.onOwnWdAddressReady    = { addr -> onOwnWdAddressReady?.invoke(addr) }
            // Bug 5 fix: file transfer callbacks were missing
            wd.onFileSendProgress     = { transferId, sent, total -> onFileSendProgress?.invoke(transferId, sent, total) }
            wd.onFileReceived         = { transferId, fileName, mimeType, base64 -> onFileReceived?.invoke(transferId, fileName, mimeType, base64) }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private var announceRunnable: Runnable? = null

    // ============================================================
    // 初期化・起動・停止
    // ============================================================

    fun initialize(pubkey: String, handle: String, displayName: String,
                   announceInterval: Long, maxHops: Int) {
        this.myPubkey = pubkey
        this.myHandle = handle
        this.myDisplayName = displayName
        this.announceIntervalMs = announceInterval
        this.maxHops = maxHops.coerceIn(1, 3)
        wifiDirectManager.myPubkey = pubkey  // Bug 4 fix: required for TCP handshake
        // WiFi Direct は Android 13 以下で BLE ラジオと干渉するため一時無効化
        // discoverServices() が BLE スキャンを破壊する (Bug 20)
        // 再有効化時は wifiDirectEnabled フラグで制御すること
        // wifiDirectManager.initialize()
        // wifiDirectManager.requestOwnAddress()
    }

    fun start(): Boolean {
        if (!bluetoothAdapter.isEnabled) return false
        startGattServer()
        startAdvertising()
        startScanning()
        scheduleAnnounce()
        isActive = true
        return true
    }

    fun stop() {
        isActive = false
        announceRunnable?.let { mainHandler.removeCallbacks(it) }
        bleScanner.stopScan(scanCallback)
        backgroundScanPendingIntent?.let {
            try { bleScanner.stopScan(it) } catch (e: Exception) { Log.w(TAG, "stopScan(pendingIntent) failed: ${e.message}") }
        }
        backgroundScanPendingIntent = null
        bleAdvertiser.stopAdvertising(advertiseCallback)
        connectedClients.values.forEach { it.disconnect(); it.close() }
        connectedClients.clear()
        gattServer?.close()
        gattServer = null
        peerTable.clear()
        pubkeyToAddresses.clear()
        dedup.clear()
    }

    // ============================================================
    // GATT サーバー
    // ============================================================

    private fun startGattServer() {
        gattServer = bluetoothManager.openGattServer(context, gattServerCallback)

        val service = BluetoothGattService(BleUuids.SERVICE,
            BluetoothGattService.SERVICE_TYPE_PRIMARY)

        val announceChar = BluetoothGattCharacteristic(
            BleUuids.CHAR_ANNOUNCE,
            BluetoothGattCharacteristic.PROPERTY_READ or
                    BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_READ
        )
        announceChar.addDescriptor(
            BluetoothGattDescriptor(BleUuids.DESCRIPTOR_CCCD,
                BluetoothGattDescriptor.PERMISSION_READ or
                        BluetoothGattDescriptor.PERMISSION_WRITE)
        )

        val messageChar = BluetoothGattCharacteristic(
            BleUuids.CHAR_MESSAGE,
            BluetoothGattCharacteristic.PROPERTY_WRITE or
                    BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE,
            BluetoothGattCharacteristic.PERMISSION_WRITE
        )

        service.addCharacteristic(announceChar)
        service.addCharacteristic(messageChar)
        gattServer?.addService(service)
        Log.d(TAG, "GATT server started")
    }

    private val gattServerCallback = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            Log.d(TAG, "GATT server connection: ${device.address} state=$newState")
        }

        override fun onCharacteristicReadRequest(device: BluetoothDevice, requestId: Int,
                                                  offset: Int, characteristic: BluetoothGattCharacteristic) {
            if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                val announceMsg = MeshMessage.announce(myPubkey, myHandle, myDisplayName, maxHops)
                gattServer?.sendResponse(device, requestId,
                    BluetoothGatt.GATT_SUCCESS, 0, announceMsg.toBytes())
            }
        }

        override fun onDescriptorWriteRequest(device: BluetoothDevice, requestId: Int,
                                               descriptor: BluetoothGattDescriptor,
                                               preparedWrite: Boolean, responseNeeded: Boolean,
                                               offset: Int, value: ByteArray) {
            if (responseNeeded) {
                gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
            }
        }

        override fun onCharacteristicWriteRequest(device: BluetoothDevice, requestId: Int,
                                                   characteristic: BluetoothGattCharacteristic,
                                                   preparedWrite: Boolean, responseNeeded: Boolean,
                                                   offset: Int, value: ByteArray) {
            if (characteristic.uuid == BleUuids.CHAR_MESSAGE) {
                // チャンクパケットかチェック
                val chunkPkt = ChunkPacket.fromBytes(value)
                if (chunkPkt != null) {
                    val assembled = chunkAssembler.add(chunkPkt)
                    if (assembled != null) {
                        // 全チャンク揃った → 組み立て済みバイトを通常処理へ
                        val msg = MeshMessage.fromBytes(assembled) ?: return
                        handleIncomingMessage(msg, device.address)
                    }
                    return
                }
                val msg = MeshMessage.fromBytes(value)
                if (msg != null) handleIncomingMessage(msg, device.address)
            }
            if (responseNeeded) {
                gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
            }
        }
    }

    // ============================================================
    // GATT クライアント
    // ★ 修正: GATT操作を直列化 (read → writeDescriptor の順)
    // ============================================================

    private fun connectToDevice(device: BluetoothDevice) {
        if (connectedClients.containsKey(device.address)) return
        Log.d(TAG, "Connecting to ${device.address}")
        device.connectGatt(context, false, gattClientCallback, BluetoothDevice.TRANSPORT_LE)
    }

    private val gattClientCallback = object : BluetoothGattCallback() {

        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            when (newState) {
                BluetoothProfile.STATE_CONNECTED -> {
                    Log.d(TAG, "Connected to ${gatt.device.address}")
                    connectedClients[gatt.device.address] = gatt
                    // MTU交渉してからサービス探索（信頼性向上）
                    gatt.requestMtu(512)
                }
                BluetoothProfile.STATE_DISCONNECTED -> {
                    Log.d(TAG, "Disconnected from ${gatt.device.address}")
                    connectedClients.remove(gatt.device.address)
                    gatt.close()
                    val peer = peerTable.remove(gatt.device.address)
                    onPeerLost?.invoke(gatt.device.address, peer?.pubkey)
                }
            }
        }

        override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
            // MTU交渉完了後にサービス探索を開始
            Log.d(TAG, "MTU changed to $mtu for ${gatt.device.address}")
            gatt.discoverServices()
        }

        override fun onCharacteristicWrite(
            gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int
        ) {
            // WRITE_TYPE_DEFAULTでは、ここで初めて相手側ATTスタックからの
            // 応答結果が分かる(ローカルのwriteCharacteristic()の戻り値は
            // 「送信キューに受理されたか」でしかなく、相手に届いたかは別)。
            if (status == BluetoothGatt.GATT_SUCCESS) {
                Log.d(TAG, "onCharacteristicWrite: ACKed by ${gatt.device.address}")
            } else {
                Log.w(TAG, "onCharacteristicWrite: FAILED status=$status device=${gatt.device.address}")
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                Log.e(TAG, "Service discovery failed: $status")
                return
            }
            val service = gatt.getService(BleUuids.SERVICE)
            if (service == null) {
                Log.e(TAG, "ImmuneChat service not found on ${gatt.device.address}")
                return
            }

            // ★ Step 1: まずReadだけ実行 (writeDescriptorと同時にやらない)
            val announceChar = service.getCharacteristic(BleUuids.CHAR_ANNOUNCE)
            if (announceChar != null) {
                val result = gatt.readCharacteristic(announceChar)
                Log.d(TAG, "readCharacteristic result=$result for ${gatt.device.address}")
            }
            // ★ writeDescriptorはonCharacteristicReadのコールバック後に行う
        }

        override fun onCharacteristicRead(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            status: Int
        ) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                Log.e(TAG, "Characteristic read failed: $status")
                return
            }
            if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                val value = characteristic.value
                Log.d(TAG, "Announce read: ${value?.size} bytes from ${gatt.device.address}")
                val msg = MeshMessage.fromBytes(value ?: return) ?: return
                if (msg.type == MeshMessageType.ANNOUNCE) {
                    handleAnnounce(msg, gatt.device.address, -80)
                }

                // ★ Step 2: Read完了後にNotify登録 (直列化)
                val service = gatt.getService(BleUuids.SERVICE) ?: return
                val char = service.getCharacteristic(BleUuids.CHAR_ANNOUNCE) ?: return
                gatt.setCharacteristicNotification(char, true)
                val desc = char.getDescriptor(BleUuids.DESCRIPTOR_CCCD) ?: return

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    // Android 13+ 新API
                    gatt.writeDescriptor(desc, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                } else {
                    @Suppress("DEPRECATION")
                    desc.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    gatt.writeDescriptor(desc)
                }

                // ★ Step 3: RSSI polling開始
                startRssiPolling(gatt)
            }
        }

        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic
        ) {
            if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                val rawValue = characteristic.value ?: return
                // チャンクパケットかチェック
                val chunkPkt2 = ChunkPacket.fromBytes(rawValue)
                if (chunkPkt2 != null) {
                    val assembled = chunkAssembler.add(chunkPkt2)
                    if (assembled != null) {
                        val msg = MeshMessage.fromBytes(assembled) ?: return
                        handleIncomingMessage(msg, gatt.device.address)
                    }
                    return
                }
                val msg = MeshMessage.fromBytes(rawValue) ?: return
                if (msg.type == MeshMessageType.ANNOUNCE) {
                    val peer = peerTable[gatt.device.address]
                    handleAnnounce(msg, gatt.device.address, peer?.rssi ?: -80)
                }
            }
        }

        override fun onReadRemoteRssi(gatt: BluetoothGatt, rssi: Int, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) return
            val address = gatt.device.address
            peerTable[address]?.let { peer ->
                peer.rssi = rssi
                onRssiUpdated?.invoke(address, peer.pubkey, rssi)
            }
        }
    }

    private fun startRssiPolling(gatt: BluetoothGatt) {
        val runnable = object : Runnable {
            override fun run() {
                if (connectedClients.containsKey(gatt.device.address)) {
                    gatt.readRemoteRssi()
                    mainHandler.postDelayed(this, 5000)
                }
            }
        }
        mainHandler.postDelayed(runnable, 2000)
    }

    // ============================================================
    // BLEアドバタイズ
    // ============================================================

    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) {
            Log.d(TAG, "Advertising started")
        }
        override fun onStartFailure(errorCode: Int) {
            Log.e(TAG, "Advertising failed: $errorCode")
        }
    }

    private fun startAdvertising() {
        val settings = AdvertiseSettings.Builder()
            .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
            .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_MEDIUM)
            .setConnectable(true)
            .setTimeout(0)
            .build()

        val data = AdvertiseData.Builder()
            .addServiceUuid(ParcelUuid(BleUuids.SERVICE))
            .setIncludeDeviceName(false)
            .build()

        bleAdvertiser.startAdvertising(settings, data, advertiseCallback)
    }

    // ============================================================
    // BLEスキャン
    // ★ 修正: 公開鍵判明前にpeerFoundを発火しない
    // ============================================================

    private val scanCallback = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            val device = result.device
            val rssi = result.rssi

            val serviceUuids = result.scanRecord?.serviceUuids ?: return
            if (!serviceUuids.contains(ParcelUuid(BleUuids.SERVICE))) return

            val address = device.address
            val localAddr = getLocalAddress()
            if (address == null || (localAddr != null && address == localAddr)) return

            val isNew = !peerTable.containsKey(address)
            val peer = peerTable.getOrPut(address) {
                DiscoveredPeer(deviceAddress = address, rssi = rssi)
            }
            peer.rssi = rssi

            if (isNew) {
                Log.d(TAG, "New BLE peer found: $address, connecting for announce...")
                // ★ peerFoundはhandleAnnounceで公開鍵判明後に発火するので、ここでは発火しない
                connectToDevice(device)
            }
        }

        override fun onScanFailed(errorCode: Int) {
            Log.e(TAG, "Scan failed: $errorCode")
        }
    }

    private fun startScanning() {
        val filter = ScanFilter.Builder()
            .setServiceUuid(ParcelUuid(BleUuids.SERVICE))
            .build()

        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .setReportDelay(0)
            .build()

        bleScanner.startScan(listOf(filter), settings, scanCallback)
        Log.d(TAG, "Scanning started")

        // ★ プロセスが完全終了しても近くのピアに気づけるよう、OSに直接登録される
        // PendingIntentベースのスキャンも並行して開始する(BleWakeReceiver参照)。
        // 通常時はScanCallback側が先に結果を拾うので、これは「保険」として動く。
        try {
            val bgIntent = Intent(context, BleWakeReceiver::class.java)
            val pi = PendingIntent.getBroadcast(
                context, 0, bgIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            )
            bleScanner.startScan(listOf(filter), settings, pi)
            backgroundScanPendingIntent = pi
            Log.d(TAG, "Background (PendingIntent) scanning registered")
        } catch (e: Exception) {
            Log.w(TAG, "Failed to register background scan: ${e.message}")
        }
    }

    // ============================================================
    // アナウンス定期送信
    // ============================================================

    private fun scheduleAnnounce() {
        val runnable = object : Runnable {
            override fun run() {
                sendAnnounce()
                announceRunnable = this
                mainHandler.postDelayed(this, announceIntervalMs)
            }
        }
        mainHandler.post(runnable)
    }

    private fun sendAnnounce() {
        val msg = MeshMessage.announce(myPubkey, myHandle, myDisplayName, maxHops)
        gattServer?.getService(BleUuids.SERVICE)
            ?.getCharacteristic(BleUuids.CHAR_ANNOUNCE)
            ?.let { char ->
                char.value = msg.toBytes()
                connectedClients.values.forEach { gatt ->
                    gattServer?.notifyCharacteristicChanged(gatt.device, char, false)
                }
            }
    }

    // ============================================================
    // メッセージ処理
    // ============================================================

    private fun handleIncomingMessage(msg: MeshMessage, fromAddress: String) {
        if (!dedup.isNew(msg.msgId)) return

        when (msg.type) {
            MeshMessageType.ANNOUNCE -> {
                val rssi = peerTable[fromAddress]?.rssi ?: -80
                handleAnnounce(msg, fromAddress, rssi)
                relayIfNeeded(msg, fromAddress)
            }
            MeshMessageType.MSG_ACK -> {
                // ACK受信: JS側に通知してdeliveredマーク
                Log.d(TAG, "MSG_ACK received for msgId=${msg.payload}")
                onMessageReceived?.invoke(msg, fromAddress, 0)
            }
            MeshMessageType.MESSAGE, MeshMessageType.WD_INVITE -> {
                val hopCount = maxHops - msg.ttl
                if (msg.dstPubkey == null || msg.dstPubkey == myPubkey) {
                    onMessageReceived?.invoke(msg, fromAddress, hopCount)
                    // MESSAGE受信時にACKを返送
                    if (msg.type == MeshMessageType.MESSAGE && myPubkey.isNotEmpty()) {
                        sendAck(msg, fromAddress)
                        // WebViewが凍結されていてJS側のonMessageReceivedが実行されない場合に備え、
                        // ネイティブ側からも即座に通知を出す(WD_INVITEはチャットメッセージではないため対象外)
                        notifyNewMessageNative(msg)
                    }
                } else {
                    relayIfNeeded(msg, fromAddress)
                }
            }
            MeshMessageType.FILE_META, MeshMessageType.FILE_CHUNK, MeshMessageType.FILE_ACK -> {
                // WiFi Direct経由のファイル転送はWifiDirectManager側で処理するためここでは無視
            }
        }
    }

    /** メッセージ到達確認(ACK)を送信者に返送する */
    private fun sendAck(originalMsg: MeshMessage, fromAddress: String) {
        val ack = MeshMessage(
            ttl       = 3,
            type      = MeshMessageType.MSG_ACK,
            srcPubkey = myPubkey,
            dstPubkey = originalMsg.srcPubkey,
            payload   = originalMsg.msgId   // 元msgIdをpayloadとして返す
        )
        val gatt = connectedClients[fromAddress] ?: run {
            Log.w(TAG, "sendAck: no connectedClients entry for $fromAddress, cannot ACK msgId=${originalMsg.msgId}")
            return
        }
        val handler = Handler(Looper.getMainLooper())
        // ★ 修正: 以前は書き込みの戻り値を見ずに「ACK sent」と無条件でログしていたため、
        // 実際には書き込みに失敗していても気づけなかった。これがおそらく、相手には届いて
        // いるのに送信者側がずっと「送信中...」のまま変わらない(=ACKが返ってきていない)
        // 不具合の一因。失敗時は少しリトライする。
        // Thread.sleepでブロッキングリトライすると(mainLooper上で実行されるため)UIスレッドを
        // 詰まらせてしまうので、postDelayedの再帰呼び出しで非ブロッキングにリトライする。
        fun attemptSend(attempt: Int) {
            handler.postDelayed({
                val ok = writeRawToGatt(gatt, ack.toBytes())
                if (ok) {
                    Log.d(TAG, "ACK sent for msgId=${originalMsg.msgId} (attempt $attempt)")
                } else if (attempt < 3) {
                    Log.w(TAG, "ACK write failed for msgId=${originalMsg.msgId}, retry $attempt/3")
                    attemptSend(attempt + 1)
                } else {
                    Log.w(TAG, "ACK send FAILED after $attempt attempts for msgId=${originalMsg.msgId}")
                }
            }, if (attempt == 1) 50L else 120L * attempt)
        }
        attemptSend(1)
    }

    private fun handleAnnounce(msg: MeshMessage, fromAddress: String, rssi: Int) {
        try {
            val payloadJson = org.json.JSONObject(
                String(android.util.Base64.decode(msg.payload, android.util.Base64.DEFAULT))
            )
            val pubkey = payloadJson.getString("pubkey")
            val handle = payloadJson.optString("handle", "")
            val displayName = payloadJson.optString("displayName", "")

            // 同一アカウントでもアドレスマッピングは登録する（デバイス間同期のため）
            // ただし onPeerFound は発火しない（自分を近くのユーザーに表示しない）
            val isSelfDevice = (pubkey == myPubkey)

            val hopCount = maxHops - msg.ttl
            val isRelayed = hopCount > 0

            val peer = peerTable.getOrPut(fromAddress) {
                DiscoveredPeer(deviceAddress = fromAddress)
            }.apply {
                this.pubkey = pubkey
                this.handle = handle
                this.displayName = displayName
                this.rssi = rssi
                this.reachability = if (isRelayed) "relayed" else "direct"
            }
            pubkeyToAddresses.getOrPut(pubkey) { mutableListOf() }.let { list ->
                if (!list.contains(fromAddress)) list.add(fromAddress)
            }

            Log.d(TAG, "Peer announced: handle=$handle pubkey=${pubkey.take(16)}... self=$isSelfDevice")
            if (!isSelfDevice) {
                onPeerFound?.invoke(peer)
            }
        } catch (e: Exception) {
            Log.e(TAG, "Failed to parse announce: ${e.message}")
        }
    }

    private fun relayIfNeeded(msg: MeshMessage, receivedFromAddress: String) {
        if (msg.ttl <= 0) return
        val relayed = msg.copy(ttl = msg.ttl - 1)
        val relayedBytes = relayed.toBytes()
        connectedClients.forEach { (address, gatt) ->
            if (address == receivedFromAddress) return@forEach
            writeMessageToGatt(gatt, relayedBytes)
        }
    }

    /** 生バイト列を1パケットとして送信（509バイト上限） */
    private fun writeRawToGatt(gatt: BluetoothGatt, data: ByteArray): Boolean {
        val service = gatt.getService(BleUuids.SERVICE) ?: return false
        val char = service.getCharacteristic(BleUuids.CHAR_MESSAGE) ?: return false
        if (data.size > 509) {
            Log.e(TAG, "writeRawToGatt: data too large (${data.size} bytes), bug?")
            return false
        }
        // ★ 修正: WRITE_TYPE_NO_RESPONSEはローカルのBLEスタックが送信キューに
        // 受理しただけで相手への到達を確認しない。端末・状況次第でキューが
        // 詰まると相手に届かないまま黙って成功扱いになることがあるため、
        // ATTレベルで相手からの応答を要求するWRITE_TYPE_DEFAULTに変更する。
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                gatt.writeCharacteristic(char, data,
                    BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT) ==
                        BluetoothStatusCodes.SUCCESS
            } else {
                @Suppress("DEPRECATION")
                char.value = data
                char.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                @Suppress("DEPRECATION")
                gatt.writeCharacteristic(char)
            }
        } catch (e: IllegalArgumentException) {
            Log.e(TAG, "writeRawToGatt: IllegalArgumentException: ${e.message}")
            false
        }
    }

    /**
     * MeshMessage を送信する。509バイト以内ならそのまま、超過する場合は
     * ChunkPacket に分割して順次送信する。
     * @return 全パケット送信成功なら true
     */
    private fun writeMessageToGatt(gatt: BluetoothGatt, data: ByteArray): Boolean {
        if (data.size <= 509) {
            return writeRawToGatt(gatt, data)
        }
        // ── チャンク分割送信 ──────────────────────────────
        val groupId = UUID.randomUUID().toString()
        // データをCHUNK_DATA_BYTESバイトずつ分割
        val chunks = data.toList().chunked(CHUNK_DATA_BYTES) { it.toByteArray() }
        val total = chunks.size
        Log.d(TAG, "writeMessageToGatt: chunking ${data.size} bytes into $total chunks (gid=$groupId)")
        for ((idx, chunk) in chunks.withIndex()) {
            val pkt = ChunkPacket(
                groupId    = groupId,
                chunkIdx   = idx,
                chunkTotal = total,
                data       = android.util.Base64.encodeToString(chunk, android.util.Base64.NO_WRAP)
            )
            val pktBytes = pkt.toBytes()
            Log.d(TAG, "  chunk[$idx/$total] = ${pktBytes.size} bytes")
            // WRITE_TYPE_DEFAULTは前の書き込みのATT応答が返るまで次の書き込みを
            // 受け付けないことがあるため、一定間隔を空けても失敗した場合は
            // 短い待機を挟んで数回リトライする(固定のThread.sleepだけに頼らない)。
            var ok = false
            for (attempt in 1..3) {
                if (writeRawToGatt(gatt, pktBytes)) { ok = true; break }
                Log.w(TAG, "  chunk[$idx/$total] write busy/failed, retry $attempt/3")
                Thread.sleep(150L * attempt)
            }
            if (!ok) {
                Log.e(TAG, "writeMessageToGatt: chunk $idx send failed after retries")
                return false
            }
            // 連続書き込みの間にわずかなウェイトを入れてGATTキューを詰まらせない
            Thread.sleep(100)
        }
        return true
    }

    // ============================================================
    // 公開API
    // ============================================================

    fun sendToAddress(deviceAddress: String, msg: MeshMessage): Boolean {
        val gatt = connectedClients[deviceAddress] ?: return false
        if (!dedup.isNew(msg.msgId)) return false
        return writeMessageToGatt(gatt, msg.toBytes())
    }

    fun sendToPubkey(dstPubkey: String, msg: MeshMessage): Boolean {
        val addresses = pubkeyToAddresses[dstPubkey] ?: return false
        var anyOk = false
        for (addr in addresses) {
            if (sendToAddress(addr, msg)) anyOk = true
        }
        return anyOk
    }

    /** pubkeyに対応する全デバイスアドレスを返す（JS側からの多対1送信用） */
    fun getAllAddressesForPubkey(pubkey: String): List<String> {
        return pubkeyToAddresses[pubkey] ?: emptyList()
    }

    fun broadcast(msg: MeshMessage) {
        if (!dedup.isNew(msg.msgId)) return
        val bytes = msg.toBytes()
        connectedClients.forEach { (_, gatt) -> writeMessageToGatt(gatt, bytes) }
    }

    fun getConnectedPeersSortedByDistance(): List<DiscoveredPeer> {
        return peerTable.values
            .filter { connectedClients.containsKey(it.deviceAddress) }
            .sortedBy { it.estimatedDistanceMeters() }
    }

    // ── WiFi Direct 公開API ─────────────────────────────────────────

    /** BLE で受け取った相手の WiFi Direct MAC に P2P 接続する */
    fun wifiDirectConnect(wdAddress: String, peerPubkey: String) {
        wifiDirectManager.connect(wdAddress, peerPubkey)
    }

    /** WiFi Direct 経由でメッセージ送信 */
    fun sendViaWifiDirect(dstPubkey: String, msg: MeshMessage): Boolean {
        return wifiDirectManager.sendMessage(dstPubkey, msg)
    }

    /** WiFi Direct 接続を切断 */
    fun wifiDirectDisconnect(peerPubkey: String) {
        wifiDirectManager.disconnect(peerPubkey)
    }

    /** WiFi Direct で繋がっているか */
    fun sendFileViaWifiDirect(dstPubkey: String, transferId: String, fileName: String, mimeType: String, data: ByteArray): Boolean {
        return wifiDirectManager?.sendFile(dstPubkey, transferId, fileName, mimeType, data) ?: false
    }

    fun isWifiDirectConnected(peerPubkey: String): Boolean {
        return wifiDirectManager.isConnected(peerPubkey)
    }

    private fun getLocalAddress(): String? =
        bluetoothAdapter.address.takeIf { it != "02:00:00:00:00:00" }
}
