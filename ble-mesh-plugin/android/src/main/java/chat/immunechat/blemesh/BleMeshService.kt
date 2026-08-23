package chat.immunechat.blemesh

import android.annotation.SuppressLint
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
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val TAG = "BleMeshService"

/**
 * メッセージ通知チャンネルID。JS側(App.vue)がLocalNotifications.createChannel({id:'messages',...})
 * で作成するチャンネルと同じIDを使う。既に存在する場合、Androidは重複作成を無視するので
 * どちらが先に作成しても問題ない。
 */
/** rssiUpdatedをJSへ通知する最小変化量(dB)。
 *  距離表示は対数スケールなので、5dB未満の揺れは表示上ほぼ変わらない。 */
private const val RSSI_MIN_DELTA_DB = 5

/** 変化が小さくても最低この間隔では通知する(ms)。
 *  完全に止めるとピアが「生きている」ことをJS側が確認できなくなる。 */
private const val RSSI_MIN_INTERVAL_MS = 10_000L

/**
 * 通知ID生成と通知表示は MessageNotifier に移設した(2026-08-06)。
 * BLE経路とWiFi Aware経路で実装が分かれると、JS側と通知IDがズレて
 * 二重通知になるため、単一の実装を共有する。
 */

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
    /** BlePayload(Base64 JSON)のtが'msg'(実際のチャットメッセージ)かを判定。
     * パース不能な場合はfalse(=通知しない)。 */
    /**
    * BlePayload の t が 'msg'(実際のチャットメッセージ)かを判定する。
    * パース不能な場合は false(=通知しない)。
    *
    * ── payload形式の変更に対応 (2026-08-15) ──────────────────────────
    * 旧: MeshMessage.payload = Base64(BlePayloadのJSON)
    * 新: MeshMessage.payload = BlePayloadのJSON そのもの
    *
    * 二重base64は1パケットあたり約67B(日本語11文字分)の純粋な無駄で、
    * BLEの509B制限下では致命的だった(実測: 日本語10文字でチャンク経路に落ち、
    * チャンク経路は一度も成功していない)。
    *
    * base64のアルファベットに '{' は含まれないので、先頭1文字で確実に判別できる。
    * 旧形式の受理を残すのは、片側だけ更新された端末からの受信を黙って
    * 落とさないため。
    */
    private fun isChatMessagePayload(msg: MeshMessage): Boolean {
        return try {
            val json = if (msg.payload.startsWith("{")) {
                msg.payload
            } else {
                String(
                    android.util.Base64.decode(msg.payload, android.util.Base64.NO_WRAP),
                    Charsets.UTF_8
                )
            }
            org.json.JSONObject(json).optString("t") == "msg"
        } catch (e: Exception) { false }
    }

    private fun notifyNewMessageNative(msg: MeshMessage) {
        // 実装は MessageNotifier に集約(WiFi Aware経路と共有)。
        // 前面判定・権限確認・チャンネル作成・通知ID生成はすべてそちらが持つ。
        MessageNotifier.notifyNewMessage(context, msg.srcPubkey, "ble")
    }

    private var myPubkey = ""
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
    /**
     * GATT接続確立前のクライアントをアドレス単位で追跡する。
     * connectedClients だけでは connectGatt() ～ STATE_CONNECTED の間を判定できず、
     * 同じ広告を受け取るたび同一端末へ並行接続してBluetoothスタックを輻輳させていた。
     */
    private val connectingClients = ConcurrentHashMap<String, BluetoothGatt>()
    /** 同一アドレスの再接続タイマー多重登録を防ぐ。 */
    private val retryScheduledAddresses = ConcurrentHashMap.newKeySet<String>()
    /** 規定回数失敗した端末を広告のたび即再試行しないための期限。 */
    private val retryCooldownUntil = ConcurrentHashMap<String, Long>()
    private val peerTable = ConcurrentHashMap<String, DiscoveredPeer>()
    // pubkey → 複数アドレス（同一アカウントの複数端末対応）
    private val pubkeyToAddresses = ConcurrentHashMap<String, MutableList<String>>()
    private val dedup = MessageDeduplicator(512)
    private val chunkAssembler = ChunkAssembler()

    /** チャンク送信の1データ単位(バイト)。ヘッダー込みで509バイト以内に収まる値 */
    /** チャンクの生データ上限。Base64+JSONヘッダー込みで509バイト以内に収まる値: floor((509-85)/4)*3 = 318 */
    private val CHUNK_DATA_BYTES = 318

    var onPeerFound: ((DiscoveredPeer) -> Unit)? = null
    /** ScanCallback.onScanFailedの可視化用。JS側のデバッグログに出すためのコールバック。 */
    var onScanFailedCallback: ((errorCode: Int, reason: String) -> Unit)? = null
    /**
     * 定期的なスキャン生存確認用。AndroidはonScanFailedすら呼ばずにスキャンを
     * 黙って止めることがあるため、「スキャンは開始しているはずだが最後に
     * 結果を受け取ってから何ms経過しているか」を可視化する。
     */
    var onScanHeartbeat: ((msSinceLastResult: Long, totalResultsSeen: Int) -> Unit)? = null
    /** BLE接続チェーン各段階のデバッグイベント(JS側debugLoggerに転送)。
     * 2026-07-18: 実機ログで「スキャンは生きているのにpeerFoundが一切出ない」
     * 事象が発生し、connect→announce readのどこで死んでいるかJS側から
     * 全く見えなかったため追加。 */
    var onBleDebug: ((stage: String, detail: String) -> Unit)? = null
    var onPeerLost: ((String, String?) -> Unit)? = null
    var onRssiUpdated: ((String, String?, Int) -> Unit)? = null

    /** rssiUpdated間引き用。「最後にJSへ通知したRSSI値とその時刻」。
     *  peer.rssi はスキャン経路からも書き換わるため比較対象に使えない。 */
    private data class RssiEmit(val rssi: Int, val at: Long)
    private val lastRssiEmit = java.util.concurrent.ConcurrentHashMap<String, RssiEmit>()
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
    private val gattConnectTimeoutMs = 20_000L
    private val gattRetryCooldownMs = 30_000L
    private var announceRunnable: Runnable? = null
    private var scanHeartbeatRunnable: Runnable? = null
    /**
     * WebView の reload は Capacitor のネイティブ Plugin/Service を破棄しない。
     * JS が再初期化されるたび start() を呼ぶと GATT server/service が多重登録され、
     * 相手側の service discovery に同一 UUID が何個も現れて古い characteristic を
     * 読み続ける。start/stop をネイティブ側でも冪等にする。
     */
    @Volatile private var started = false
    private var lastScanResultAt: Long = 0L
    private var totalScanResultsSeen: Int = 0
    private val scanHeartbeatIntervalMs = 30_000L
    // ★ 2026-07-18方針転換: スキャンを定期的(3分毎)に無条件で再起動する。
    // 以前は「フィルタなしスキャン+結果が90秒止まったら再起動」という
    // 生存検出方式だったが、実機(Xiaomi XIG03/HyperOS)でフィルタなし
    // スキャン自体がOSに絞め殺され2分間で結果8件まで低下、生存検出の
    // 前提が崩れた。フィルタ付きスキャンはOSの省電力制限で優遇される
    // 代わりに「結果0件=正常(相手不在)」となり生存判定に使えないため、
    // 判定をやめて時間ベースの定期リフレッシュに切り替えた。
    private val scanPeriodicRestartMs = 180_000L
    private var scanRestartAttempts = 0
    private var lastScanStartAttemptAt: Long = 0L
    // Android 9+で「30秒間に5回起動で頻度制限」が入ることがあるため、
    // 復旧のための再起動自体がその制限を誘発しないよう間隔を空ける
    private val minScanStartIntervalMs = 5_000L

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

    @Synchronized
    fun start(): Boolean {
        if (!bluetoothAdapter.isEnabled) return false
        if (started) {
            Log.d(TAG, "start() ignored: BLE mesh already active")
            onBleDebug?.invoke("startSkipped", "already_active")
            return true
        }
        started = true
        isActive = true
        return try {
            startGattServer()
            startAdvertising()
            startScanning()
            scheduleAnnounce()
            lastScanResultAt = System.currentTimeMillis()
            lastScanStartAttemptAt = System.currentTimeMillis()
            totalScanResultsSeen = 0
            scheduleScanHeartbeat()
            true
        } catch (e: Exception) {
            Log.e(TAG, "start() failed", e)
            onBleDebug?.invoke("startFail", e.javaClass.simpleName + ":" + (e.message ?: ""))
            stop()
            false
        }
    }

    @Synchronized
    fun stop() {
        val wasStarted = started
        started = false
        isActive = false
        announceRunnable?.let { mainHandler.removeCallbacks(it) }
        announceRunnable = null
        scanHeartbeatRunnable?.let { mainHandler.removeCallbacks(it) }
        scanHeartbeatRunnable = null
        try { bleScanner.stopScan(scanCallback) } catch (_: Exception) {}
        BleWakeReceiver.unregisterBackgroundScan(context)
        try { bleAdvertiser.stopAdvertising(advertiseCallback) } catch (_: Exception) {}
        connectedClients.values.forEach {
            try { it.disconnect() } catch (_: Exception) {}
            try { it.close() } catch (_: Exception) {}
        }
        connectedClients.clear()
        connectingClients.values.forEach {
            try { it.disconnect() } catch (_: Exception) {}
            try { it.close() } catch (_: Exception) {}
        }
        connectingClients.clear()
        retryScheduledAddresses.clear()
        retryCooldownUntil.clear()
        connectAttempts.clear()
        // close前にサービスも明示的に除去する。過去の多重startで同一UUIDの
        // サービスがGATTキャッシュへ残る事象の再発を防ぐ。
        try { gattServer?.clearServices() } catch (_: Exception) {}
        try { gattServer?.close() } catch (_: Exception) {}
        gattServer = null
        peerTable.clear()
        pubkeyToAddresses.clear()
        dedup.clear()
        onBleDebug?.invoke("stopped", "wasStarted=$wasStarted")
    }

    // ============================================================
    // GATT サーバー
    // ============================================================

    private fun startGattServer() {
        if (gattServer != null) {
            Log.d(TAG, "startGattServer() ignored: existing server reused")
            onBleDebug?.invoke("gattServerReused", "already_open")
            return
        }
        gattServer = bluetoothManager.openGattServer(context, gattServerCallback)
        // ★ 2026-07-19: 実機で「広告は見えるのにGATT接続が全てstatus=147で
        // タイムアウトする」事象を確認。openGattServerがnullを返しても
        // 従来は沈黙しており、切り分け不能だった。JSへ可視化し、失敗時は
        // 10秒後に一度だけ再試行する。
        if (gattServer == null) {
            Log.e(TAG, "openGattServer returned null")
            onBleDebug?.invoke("gattServerFail", "openGattServer=null")
            mainHandler.postDelayed({
                if (isActive && gattServer == null) {
                    Log.w(TAG, "retrying openGattServer")
                    startGattServer()
                }
            }, 10_000L)
            return
        }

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
        val added = gattServer?.addService(service) ?: false
        Log.d(TAG, "GATT server started (addService=$added)")
        onBleDebug?.invoke(if (added) "gattServerOpened" else "gattServerFail",
            "addService=$added")
    }

    private val gattServerCallback = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(device: BluetoothDevice, status: Int, newState: Int) {
            Log.d(TAG, "GATT server connection: ${device.address} state=$newState status=$status")
            // サーバー側に接続要求が届いているかの切り分け用
            // (相手がstatus=147を見る時、こちらに何も出なければ電波/広告の問題、
            //  こちらでstate=2→0を繰り返すならスタック/リソースの問題)
            onBleDebug?.invoke("serverConn", "addr=${device.address} state=$newState status=$status")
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

    // 接続リトライ管理: announce読み取り成功までの試行回数(アドレス別)
    private val connectAttempts = ConcurrentHashMap<String, Int>()
    private val MAX_CONNECT_ATTEMPTS = 3

    private fun connectToDevice(device: BluetoothDevice) {
        val address = device.address
        if (connectedClients.containsKey(address)) return

        val now = System.currentTimeMillis()
        val cooldownUntil = retryCooldownUntil[address] ?: 0L
        if (now < cooldownUntil) {
            onBleDebug?.invoke("connectCooldown",
                "addr=$address remaining=${cooldownUntil - now}ms")
            return
        }
        if (cooldownUntil != 0L) retryCooldownUntil.remove(address)

        // connectGatt()のコールバック待ちも「接続中」として扱う。
        // putIfAbsent相当の判定を先に行わないと、数ms間隔のscanResultから
        // 同じ端末へ2～3本のGATTが作られる。
        if (connectingClients.containsKey(address)) {
            onBleDebug?.invoke("connectDedup", "addr=$address already_connecting")
            return
        }

        val attempt = (connectAttempts[address] ?: 0) + 1
        connectAttempts[address] = attempt
        // ★ 2026-07-19: 実機で直接接続がstatus=147(接続タイムアウト)を
        // 繰り返す事象を確認。2回目以降はautoConnect=true(バックグラウンド
        // 接続)に切り替える。遅いが省電力制御下の相手にも繋がりやすい。
        val auto = attempt >= 2
        Log.d(TAG, "Connecting to $address (attempt $attempt, auto=$auto)")
        onBleDebug?.invoke("connecting", "addr=$address attempt=$attempt auto=$auto")
        val gatt = try {
            device.connectGatt(context, auto, gattClientCallback, BluetoothDevice.TRANSPORT_LE)
        } catch (e: Exception) {
            Log.w(TAG, "connectGatt threw for $address: ${e.message}")
            onBleDebug?.invoke("connectThrow", "addr=$address error=${e.javaClass.simpleName}")
            maybeRetryConnect(device)
            return
        }

        // connectGatt()直後に登録し、以降のscanResultを抑止する。
        // 万一OEM実装が同期的にコールバックした場合でも、connectedClients側の
        // 判定が効くため二重接続にはならない。
        connectingClients[address] = gatt

        // Androidが接続コールバックを一切返さないケースもあるため、接続中を
        // 永久固定せずタイムアウトで閉じてバックオフ再試行へ進める。
        mainHandler.postDelayed({
            val active = connectingClients[address]
            if (active === gatt && !connectedClients.containsKey(address)) {
                connectingClients.remove(address, gatt)
                Log.w(TAG, "GATT connect timeout: $address attempt=$attempt")
                onBleDebug?.invoke("connectTimeout", "addr=$address attempt=$attempt")
                try { gatt.disconnect() } catch (_: Exception) {}
                try { gatt.close() } catch (_: Exception) {}
                maybeRetryConnect(device)
            }
        }, gattConnectTimeoutMs)
    }

    /** announce未取得のまま切断された場合、バックオフ付きで再接続する。
     * Android実機ではstatus=133等で初回connectGattが失敗するのは日常茶飯事。 */
    private fun maybeRetryConnect(device: BluetoothDevice) {
        if (!isActive) return
        val addr = device.address
        val hasPubkey = peerTable[addr]?.pubkey != null
        val attempt = connectAttempts[addr] ?: 0
        if (hasPubkey || attempt >= MAX_CONNECT_ATTEMPTS) {
            if (!hasPubkey) {
                Log.w(TAG, "connect retries exhausted for $addr")
                onBleDebug?.invoke("connectGiveUp", "addr=$addr attempts=$attempt")
                // peerTableを外すだけでは次の広告(数ms後)で即attempt=1へ戻り、
                // 実質無限再試行になる。一定時間はアドレス単位で冷却する。
                retryCooldownUntil[addr] = System.currentTimeMillis() + gattRetryCooldownMs
                peerTable.remove(addr)
                connectAttempts.remove(addr)
            }
            retryScheduledAddresses.remove(addr)
            return
        }
        val delayMs = 2_000L * attempt
        if (!retryScheduledAddresses.add(addr)) {
            onBleDebug?.invoke("retryDedup", "addr=$addr already_scheduled")
            return
        }
        Log.d(TAG, "scheduling reconnect to $addr in ${delayMs}ms (attempt ${attempt + 1})")
        mainHandler.postDelayed({
            retryScheduledAddresses.remove(addr)
            if (isActive && !connectedClients.containsKey(addr) &&
                !connectingClients.containsKey(addr) && peerTable.containsKey(addr)) {
                connectToDevice(device)
            }
        }, delayMs)
    }

    private class PendingGattWrite {
        val completed = CountDownLatch(1)
        @Volatile var status: Int = BluetoothGatt.GATT_FAILURE
    }

    /** GATTインスタンスごとにwriteを追跡する。切断済みGATTの遅延callbackが、
     * 同じアドレスへ再接続した新GATTのwriteを完了扱いしないため。 */
    private val pendingGattWrites = ConcurrentHashMap<BluetoothGatt, PendingGattWrite>()
    private val gattWriteLocks = ConcurrentHashMap<String, Any>()
    private val gattWriteAckTimeoutMs = 5_000L

    private val gattClientCallback = object : BluetoothGattCallback() {

        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            val address = gatt.device.address
            connectingClients.remove(address, gatt)
            when (newState) {
                BluetoothProfile.STATE_CONNECTED -> {
                    retryScheduledAddresses.remove(address)
                    Log.d(TAG, "Connected to $address (status=$status)")
                    onBleDebug?.invoke("connected", "addr=$address")
                    connectedClients[address] = gatt
                    // MTU交渉してからサービス探索（信頼性向上）
                    gatt.requestMtu(512)
                }
                BluetoothProfile.STATE_DISCONNECTED -> {
                    Log.d(TAG, "Disconnected from $address (status=$status)")
                    onBleDebug?.invoke("disconnected", "addr=$address status=$status")
                    connectedClients.remove(address, gatt)
                    pendingGattWrites.remove(gatt)?.completed?.countDown()
                    gattWriteLocks.remove(address)
                    gatt.close()
                    val device = gatt.device
                    val hadPubkey = peerTable[device.address]?.pubkey != null
                    if (hadPubkey) {
                        val peer = peerTable.remove(device.address)
                        onPeerLost?.invoke(device.address, peer?.pubkey)
                        connectAttempts.remove(device.address)
                    } else {
                        // announce未取得での切断(status=133等) → バックオフ再接続
                        maybeRetryConnect(device)
                    }
                }
            }
        }

        override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
            // MTU交渉完了後にサービス探索を開始
            Log.d(TAG, "MTU changed to $mtu for ${gatt.device.address}")
            onBleDebug?.invoke("mtu", "addr=${gatt.device.address} mtu=$mtu status=$status")
            gatt.discoverServices()
        }

        override fun onCharacteristicWrite(
            gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int
        ) {
            // WRITE_TYPE_DEFAULT では、ここで初めて相手側ATTスタックからの
            // 応答結果が分かる。writeCharacteristic() の戻り値は
            // 「ローカルの送信キューに受理されたか」でしかない。
            //
            // 2026-08-15: JS へ通知するようにした。実機ログ(2026-08-14)で
            // Xiaomi が3回「BLE connect request sent」を成功と記録したのに
            // Pixel 側に受信ログが一切無い、という状況の切り分けに必要。
            // enqueue は成功しているので、差分はここにしか現れない。
            if (status == BluetoothGatt.GATT_SUCCESS) {
                Log.d(TAG, "onCharacteristicWrite: ACKed by ${gatt.device.address}")
                onBleDebug?.invoke("writeAcked", "addr=${gatt.device.address}")
            } else {
                Log.w(TAG, "onCharacteristicWrite: FAILED status=$status device=${gatt.device.address}")
                onBleDebug?.invoke("writeNotAcked", "addr=${gatt.device.address} status=$status")
            }
            pendingGattWrites.remove(gatt)?.let { pending ->
                pending.status = status
                pending.completed.countDown()
            }
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (status != BluetoothGatt.GATT_SUCCESS) {
                Log.e(TAG, "Service discovery failed: $status")
                onBleDebug?.invoke("servicesFail", "addr=${gatt.device.address} status=$status")
                gatt.disconnect()  // → onConnectionStateChange経由でリトライ判定
                return
            }
            val matchingServices = gatt.services.filter { it.uuid == BleUuids.SERVICE }
            val service = matchingServices.maxByOrNull { it.instanceId }
            if (service == null) {
                Log.e(TAG, "ImmuneChat service not found on ${gatt.device.address}")
                onBleDebug?.invoke("serviceMissing", "addr=${gatt.device.address}")
                gatt.disconnect()
                return
            }
            onBleDebug?.invoke("servicesDiscovered",
                "addr=${gatt.device.address} matches=${matchingServices.size} " +
                    "instances=${matchingServices.joinToString(",") { it.instanceId.toString() }} " +
                    "selected=${service.instanceId}")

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
                onBleDebug?.invoke("announceReadFail", "addr=${gatt.device.address} status=$status")
                gatt.disconnect()  // → リトライ判定へ
                return
            }
            if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                val value = characteristic.value
                Log.d(TAG, "Announce read: ${value?.size} bytes from ${gatt.device.address}")
                val msg = MeshMessage.fromBytes(value ?: return) ?: return
                if (msg.type == MeshMessageType.ANNOUNCE) {
                    onBleDebug?.invoke("announceRead", "addr=${gatt.device.address} pubkey=${msg.srcPubkey.take(12)}")
                    connectAttempts.remove(gatt.device.address)  // 成功: リトライカウンタをリセット
                    retryCooldownUntil.remove(gatt.device.address)
                    retryScheduledAddresses.remove(gatt.device.address)
                    handleAnnounce(msg, gatt.device.address, -80)
                }

                // ★ Step 2: Read完了後にNotify登録 (直列化)
                // 成功したreadと同じcharacteristicを使う。UUIDで再検索すると、
                // 重複サービスの先頭（古いインスタンス）へ戻ってしまう。
                val char = characteristic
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
                // ── 間引き (2026-08-06 修正) ────────────────────────────
                // 初版は peer.rssi を「前回値」として比較していたが、
                // peer.rssi はスキャン経路(広告のRSSI)からも上書きされるため
                // 汚染されていた。実測では広告 -62 に対しGATT読み取り -43 と
                // 20dB近く乖離しており、差分が常に閾値を超えて
                // 間引きがまったく効いていなかった。
                // 「最後にJSへ通知した値」を独立して保持して比較する。
                val now = System.currentTimeMillis()
                val last = lastRssiEmit[address]
                val changedEnough = last == null ||
                    kotlin.math.abs(rssi - last.rssi) >= RSSI_MIN_DELTA_DB
                val staleEnough = last == null ||
                    (now - last.at) >= RSSI_MIN_INTERVAL_MS
                if (changedEnough || staleEnough) {
                    lastRssiEmit[address] = RssiEmit(rssi, now)
                    onRssiUpdated?.invoke(address, peer.pubkey, rssi)
                }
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

    private var advertiseRetryScheduled = false
    private val advertiseCallback = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) {
            Log.d(TAG, "Advertising started")
            onBleDebug?.invoke("advertiseOk", "")
        }
        override fun onStartFailure(errorCode: Int) {
            val reason = when (errorCode) {
                1 -> "DATA_TOO_LARGE"; 2 -> "TOO_MANY_ADVERTISERS"
                3 -> "ALREADY_STARTED"; 4 -> "INTERNAL_ERROR"; 5 -> "FEATURE_UNSUPPORTED"
                else -> "code=$errorCode"
            }
            Log.e(TAG, "Advertising failed: $reason")
            // ★ 2026-07-19: 実機で「相手のスキャンに自分の広告が一切映らない」
            // (Pixel側total=0)事象を確認。従来この失敗はLogcatにしか出ず
            // JSログから完全に不可視だった。可視化し、ALREADY_STARTED以外は
            // 15秒後に再試行する。
            onBleDebug?.invoke("advertiseFail", reason)
            if (errorCode != 3 && !advertiseRetryScheduled) {
                advertiseRetryScheduled = true
                // ラムダ内でthisはAdvertiseCallbackを指さないため、明示的に外側のcallbackを掴む
                val cb = this
                mainHandler.postDelayed({
                    advertiseRetryScheduled = false
                    if (isActive) {
                        Log.w(TAG, "retrying advertising after failure ($reason)")
                        try { bleAdvertiser.stopAdvertising(cb) } catch (_: Exception) {}
                        startAdvertising()
                    }
                }, 15_000L)
            }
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
            lastScanResultAt = System.currentTimeMillis()
            totalScanResultsSeen++

            val device = result.device
            val rssi = result.rssi

            val serviceUuids = result.scanRecord?.serviceUuids ?: return
            if (!serviceUuids.contains(ParcelUuid(BleUuids.SERVICE))) return

            val address = device.address
            // Android 6以降、通常アプリは端末自身のBluetooth MACを取得できない。
            // bluetoothAdapter.addressをスキャン結果ごとに読むとPixelで
            // LOCAL_MAC_ADDRESS権限エラーを大量発生させるだけで、自己判定にも
            // 利用できない。自己広告はOSが通常返さず、返ってもannounceの
            // pubkey照合で除外できるためMAC比較は行わない。
            if (address.isNullOrEmpty()) return

            val isNew = !peerTable.containsKey(address)
            val peer = peerTable.getOrPut(address) {
                DiscoveredPeer(deviceAddress = address, rssi = rssi)
            }
            peer.rssi = rssi

            if (isNew) {
                Log.d(TAG, "New BLE peer found: $address, connecting for announce...")
                onBleDebug?.invoke("scanResult", "addr=$address rssi=$rssi")
                // ★ peerFoundはhandleAnnounceで公開鍵判明後に発火するので、ここでは発火しない
                connectToDevice(device)
            }
        }

        override fun onScanFailed(errorCode: Int) {
            val reason = scanErrorReason(errorCode)
            Log.e(TAG, "Scan failed: $errorCode ($reason)")
            onScanFailedCallback?.invoke(errorCode, reason)
            when (errorCode) {
                1 -> { /* SCAN_FAILED_ALREADY_STARTED: 実質問題ないので何もしない */ }
                4 -> { /* SCAN_FAILED_FEATURE_UNSUPPORTED: 再試行しても無駄 */
                    Log.e(TAG, "Scan unsupported on this device — not retrying")
                }
                6 -> { /* SCAN_FAILED_SCANNING_TOO_FREQUENTLY: 30秒の制限窓が明けるまで待つ */
                    mainHandler.postDelayed({ restartScanning("onScanFailed code=6 (throttled)") }, 30_000L)
                }
                else -> { /* 2,3,5等: スタックが不安定な可能性。少し待って再試行 */
                    mainHandler.postDelayed({ restartScanning("onScanFailed code=$errorCode") }, 5_000L)
                }
            }
        }
    }

    /** Android公式のBLUETOOTH_LE_SCAN_FAILED_*コードを人が読める説明に変換する */
    private fun scanErrorReason(code: Int): String = when (code) {
        1 -> "既に同じ設定でスキャン中(SCAN_FAILED_ALREADY_STARTED)"
        2 -> "アプリ登録に失敗(SCAN_FAILED_APPLICATION_REGISTRATION_FAILED)"
        3 -> "Bluetoothスタック内部エラー(SCAN_FAILED_INTERNAL_ERROR)"
        4 -> "この端末はBLEスキャン機能に非対応(SCAN_FAILED_FEATURE_UNSUPPORTED)"
        5 -> "ハードウェアリソース不足(SCAN_FAILED_OUT_OF_HARDWARE_RESOURCES)"
        6 -> "スキャン開始の頻度が高すぎる(SCAN_FAILED_SCANNING_TOO_FREQUENTLY)"
        else -> "不明なエラーコード=$code"
    }

    private fun startScanning() {
        // ★ 2026-07-18方針転換: サービスUUIDフィルタ付きスキャンに戻した。
        // Android(特にMIUI/HyperOS等のOEM)はフィルタなしスキャンを省電力の
        // ためにバックグラウンド/画面消灯時に大幅に絞る(実測: XIG03で2分間に
        // 8件まで低下)一方、フィルタ付きスキャンは制限が大幅に緩い。
        // 「結果が来ない=スキャン死亡」の生存検出はフィルタ付きでは成立
        // しないため、watchdogは時間ベースの定期再起動(3分毎)に変更した。
        val filters = listOf(
            ScanFilter.Builder()
                .setServiceUuid(ParcelUuid(BleUuids.SERVICE))
                .build()
        )
        val settings = ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .setReportDelay(0)
            .build()

        // ★ 修正: 以前はここでPendingIntentベースのバックグラウンドスキャンも
        // 同時に登録していたが、同じフィルタでScanCallbackベースと並行させると
        // 端末によっては干渉し、通常のpeerFound自体が丸ごと止まってしまう
        // (BLEでピアが一切見つからなくなる)不具合につながっている可能性が高い。
        // PendingIntentベースのスキャンは「タスクスワイプで完全終了した時」の
        // 保険としてのみ意味があるので、BleMeshForegroundService.onTaskRemoved()
        // からだけ登録するようにし、通常起動時はここで確実に停止しておく
        // (前回セッションでの登録が残っていた場合の掃除も兼ねる)。
        BleWakeReceiver.unregisterBackgroundScan(context)

        bleScanner.startScan(filters, settings, scanCallback)
        Log.d(TAG, "Scanning started (filtered by service UUID, periodic refresh watchdog)")
    }

    /**
     * スキャンを強制的に止めて再登録する。「Bluetoothをオフ/オンし直すと直る」という
     * 定番の民間療法と同じ発想で、スタックの不正状態をクリアする狙い。
     * bitchatのwatchdog実装を参考にしている。
     */
    private fun restartScanning(reason: String) {
        val now = System.currentTimeMillis()
        if (now - lastScanStartAttemptAt < minScanStartIntervalMs) {
            Log.d(TAG, "restartScanning: rate limited (reason=$reason), skipping")
            return
        }
        lastScanStartAttemptAt = now
        scanRestartAttempts++
        Log.w(TAG, "restartScanning: forcing scan restart (reason=$reason, attempt=$scanRestartAttempts)")
        try {
            bleScanner.stopScan(scanCallback)
        } catch (e: Exception) {
            Log.d(TAG, "restartScanning: stopScan threw (ignoring): ${e.message}")
        }
        startScanning()
        // 再起動した直後を基準にしないと、直後の次回ハートビートでまた
        // 「古い」と判定されて無限リトライしてしまう
        lastScanResultAt = System.currentTimeMillis()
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

    // ============================================================
    // スキャン生存確認 + watchdog（結果が止まっていたら強制再起動する）
    // ============================================================

    private fun scheduleScanHeartbeat() {
        val runnable = object : Runnable {
            override fun run() {
                val heartbeatNow = System.currentTimeMillis()
                for ((addr, cooldownDeadline) in retryCooldownUntil) {
                    if (cooldownDeadline <= heartbeatNow) {
                        retryCooldownUntil.remove(addr, cooldownDeadline)
                    }
                }
                val elapsed = System.currentTimeMillis() - lastScanResultAt
                val stateDetail = "connected=${connectedClients.size} " +
                    "connecting=${connectingClients.size} retryScheduled=${retryScheduledAddresses.size} " +
                    "cooldown=${retryCooldownUntil.size} peers=${peerTable.size}"
                Log.d(TAG, "scan heartbeat: ${elapsed}ms since last result, total=$totalScanResultsSeen $stateDetail")
                onScanHeartbeat?.invoke(elapsed, totalScanResultsSeen)
                onBleDebug?.invoke("connectionState", stateDetail)

                // フィルタ付きスキャンでは「結果0件=相手不在(正常)」のため
                // 結果の有無での生存判定はしない。時間経過で無条件に再起動する。
                if (System.currentTimeMillis() - lastScanStartAttemptAt > scanPeriodicRestartMs) {
                    restartScanning("periodic refresh (${scanPeriodicRestartMs / 1000}s)")
                    scanRestartAttempts = 0
                    // ★ 2026-07-19: 広告もスタック静死し得る(相手のスキャンに
                    // 映らなくなる)ため、スキャンと同じ周期で再起動する。
                    try { bleAdvertiser.stopAdvertising(advertiseCallback) } catch (_: Exception) {}
                    startAdvertising()
                    // GATTサーバーが死んでいたら復旧
                    if (gattServer == null) {
                        Log.w(TAG, "watchdog: gattServer is null — restarting")
                        startGattServer()
                    }
                }

                scanHeartbeatRunnable = this
                mainHandler.postDelayed(this, scanHeartbeatIntervalMs)
            }
        }
        mainHandler.postDelayed(runnable, scanHeartbeatIntervalMs)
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
                // v3(2026-07-18): ネイティブ平文ACKは廃止(会話鍵なしで配達偽装
                // できたため)。旧端末から届いた場合も無視する。
                Log.d(TAG, "legacy MSG_ACK received — ignored (v3)")
            }
            MeshMessageType.MESSAGE, MeshMessageType.WD_INVITE -> {
                val hopCount = maxHops - msg.ttl
                if (msg.dstPubkey == null || msg.dstPubkey == myPubkey) {
                    onMessageReceived?.invoke(msg, fromAddress, hopCount)
                    // v3: ACKはJS層の暗号化ACK(t:'ack')に統一。ネイティブは送らない。
                    // WebView凍結対策のネイティブ通知は「実際のチャットメッセージ
                    // (BlePayload t=='msg')」のみ。以前は全MESSAGE type(cr/sync/ack
                    // 含む)で「新着メッセージ」通知が誤発火していた。
                    if (msg.type == MeshMessageType.MESSAGE && isChatMessagePayload(msg)) {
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

    /** writeCharacteristic() の返却コードを人間が読める名前にする。
     *  数値のままだとログを見ても何も分からない。 */
    private fun writeStatusName(code: Int): String = when (code) {
        BluetoothStatusCodes.SUCCESS -> "SUCCESS"
        BluetoothStatusCodes.ERROR_BLUETOOTH_NOT_ENABLED -> "BT_NOT_ENABLED"
        BluetoothStatusCodes.ERROR_BLUETOOTH_NOT_ALLOWED -> "BT_NOT_ALLOWED"
        BluetoothStatusCodes.ERROR_DEVICE_NOT_BONDED -> "NOT_BONDED"
        BluetoothStatusCodes.ERROR_GATT_WRITE_NOT_ALLOWED -> "WRITE_NOT_ALLOWED"
        BluetoothStatusCodes.ERROR_GATT_WRITE_REQUEST_BUSY -> "WRITE_BUSY"
        BluetoothStatusCodes.ERROR_PROFILE_SERVICE_NOT_BOUND -> "SERVICE_NOT_BOUND"
        BluetoothStatusCodes.ERROR_UNKNOWN -> "UNKNOWN"
        else -> "code=$code"
    }

    /**
     * 生バイト列を1パケットとして送信（509バイト上限）。
     * writeCharacteristic()の戻り値ではなくonCharacteristicWrite()の
     * GATT_SUCCESSまで待って初めてtrueを返す。
     */
    private fun writeRawToGatt(gatt: BluetoothGatt, data: ByteArray): Boolean {
        val addr = gatt.device.address
        val service = gatt.services
            .filter { it.uuid == BleUuids.SERVICE }
            .maxByOrNull { it.instanceId } ?: run {
            // 2026-08-15: 従来はここで黙って false を返しており、
            // 「サービスが見つからない」のか「書き込みが拒否された」のかが
            // 区別できなかった。実機ログの死点特定に必要。
            onBleDebug?.invoke("writeFail", "addr=$addr reason=service_missing")
            return false
        }
        val char = service.getCharacteristic(BleUuids.CHAR_MESSAGE) ?: run {
            onBleDebug?.invoke("writeFail", "addr=$addr reason=char_missing")
            return false
        }
        if (data.size > 509) {
            Log.e(TAG, "writeRawToGatt: data too large (${data.size} bytes), bug?")
            onBleDebug?.invoke("writeFail", "addr=$addr reason=too_large size=${data.size}")
            return false
        }
        val writeLock = gattWriteLocks.computeIfAbsent(addr) { Any() }
        return synchronized(writeLock) {
            val pending = PendingGattWrite()
            pendingGattWrites[gatt] = pending
            try {
                val enqueued = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    val rc = gatt.writeCharacteristic(char, data,
                        BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT)
                    if (rc != BluetoothStatusCodes.SUCCESS) {
                        onBleDebug?.invoke("writeFail",
                            "addr=$addr reason=${writeStatusName(rc)} size=${data.size}")
                        false
                    } else true
                } else {
                    @Suppress("DEPRECATION")
                    char.value = data
                    char.writeType = BluetoothGattCharacteristic.WRITE_TYPE_DEFAULT
                    @Suppress("DEPRECATION")
                    gatt.writeCharacteristic(char)
                }
                if (!enqueued) {
                    pendingGattWrites.remove(gatt, pending)
                    return@synchronized false
                }
                onBleDebug?.invoke("writeEnqueued", "addr=$addr size=${data.size}")

                val callbackArrived = pending.completed.await(
                    gattWriteAckTimeoutMs, TimeUnit.MILLISECONDS)
                pendingGattWrites.remove(gatt, pending)
                if (!callbackArrived) {
                    Log.w(TAG, "writeRawToGatt: ACK timeout for $addr")
                    onBleDebug?.invoke("writeNotAcked",
                        "addr=$addr status=timeout size=${data.size}")
                    return@synchronized false
                }
                pending.status == BluetoothGatt.GATT_SUCCESS
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                pendingGattWrites.remove(gatt, pending)
                onBleDebug?.invoke("writeFail", "addr=$addr reason=interrupted")
                false
            } catch (e: IllegalArgumentException) {
                pendingGattWrites.remove(gatt, pending)
                Log.e(TAG, "writeRawToGatt: IllegalArgumentException: ${e.message}")
                onBleDebug?.invoke("writeFail", "addr=$addr reason=illegal_arg ${e.message}")
                false
            }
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
            // 各writeはonCharacteristicWriteまで待つ。失敗したGATT上で同じ
            // チャンクを即再投入すると、遅延callbackを次のwriteの成功と誤認し得るため
            // この転送は中止し、sendToAddress側の再接続へ任せる。
            if (!writeRawToGatt(gatt, pktBytes)) {
                Log.e(TAG, "writeMessageToGatt: chunk $idx send failed")
                return false
            }
            // onCharacteristicWriteの完了後にのみ次へ進むため固定sleepは不要。
        }
        return true
    }

    // ============================================================
    // 公開API
    // ============================================================

    fun sendToAddress(deviceAddress: String, msg: MeshMessage): Boolean {
        val gatt = connectedClients[deviceAddress] ?: return false
        if (!dedup.isNew(msg.msgId)) return false
        val ok = writeMessageToGatt(gatt, msg.toBytes())
        if (!ok) {
            // ★ 修正: 長時間のスリープ等でOSがonConnectionStateChange(DISCONNECTED)を
            // 遅延・欠落させることがあり、その場合connectedClientsに死んだGATT接続が
            // 残り続けてしまう。connectToDevice()は既にエントリがあると再接続を
            // 試みない(containsKeyガード)ため、今まではアプリを再起動するまで
            // そのピアには一切送れなくなるバグになっていた。
            // 書き込み失敗を「接続が死んでいるかもしれない」signalとして扱い、
            // 古い接続を破棄して次に再接続できるようにする。
            Log.w(TAG, "sendToAddress: write failed, discarding possibly-stale connection to $deviceAddress")
            connectedClients.remove(deviceAddress)
            try { gatt.close() } catch (e: Exception) { }
            try {
                connectToDevice(bluetoothAdapter.getRemoteDevice(deviceAddress))
            } catch (e: Exception) {
                Log.w(TAG, "reconnect attempt after stale connection failed: ${e.message}")
            }
        }
        return ok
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

}
