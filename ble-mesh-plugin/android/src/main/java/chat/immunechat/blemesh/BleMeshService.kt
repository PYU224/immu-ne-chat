package chat.immunechat.blemesh

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelUuid
import android.os.Trace
import android.util.Log
import org.json.JSONObject
import java.util.ArrayDeque
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

private const val TAG = "BleMeshService"
private const val BLE_DISCOVERY_PROTOCOL_VERSION = 4
private const val BLE_IDENTITY_PREFS = "immunechat_ble_identity"
private const val BLE_DEVICE_ID_KEY = "device_id"
private const val BLE_RUNTIME_PUBKEY_KEY = "runtime_pubkey"
private const val BLE_RUNTIME_HANDLE_KEY = "runtime_handle"
private const val BLE_RUNTIME_DISPLAY_NAME_KEY = "runtime_display_name"
private const val BLE_RUNTIME_ANNOUNCE_INTERVAL_KEY = "runtime_announce_interval"
private const val BLE_RUNTIME_MAX_HOPS_KEY = "runtime_max_hops"
private const val BLE_RUNTIME_ENABLED_KEY = "runtime_enabled"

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
        private val ownerLock = Any()
        @Volatile private var activeOwner: BleMeshService? = null
        @Volatile private var sharedInstance: BleMeshService? = null
        // プロセスが生きていて既にBLEメッシュが動いている間は、BleWakeReceiverが
        // 同じスキャン結果を重複して受け取ってもアプリを前面に起こさないようにする
        // ためのフラグ。プロセスが完全終了すればこの値は自動的にfalseへ戻る
        // (companion objectはプロセスと寿命を共にするstaticなので、再起動すれば
        // 初期値に戻る)。
        @Volatile
        var isActive: Boolean = false
            private set

        /**
         * PluginとForegroundServiceが同じBLEエンジンを共有する。
         * WebView再生成時に別インスタンスを作ると、バックグラウンドで復元した
         * GATT server/advertiserを停止してしまうため、プロセス内の所有者を返す。
         */
        fun getOrCreate(context: Context): BleMeshService = synchronized(ownerLock) {
            activeOwner ?: sharedInstance ?: BleMeshService(context.applicationContext).also {
                sharedInstance = it
            }
        }

        fun isRuntimeEnabled(context: Context): Boolean =
            context.getSharedPreferences(BLE_IDENTITY_PREFS, Context.MODE_PRIVATE)
                .getBoolean(BLE_RUNTIME_ENABLED_KEY, false)

        fun usesWakeScan(): Boolean = activeOwner?.wakeScanMode == true

        fun enterBackgroundDiscovery(context: Context) {
            val engine = activeOwner
            if (engine == null) BleWakeReceiver.registerBackgroundScan(context)
            else if (Looper.myLooper() == Looper.getMainLooper()) engine.useWakeScan()
            else engine.mainHandler.post { engine.useWakeScan() }
        }

        fun resumeForegroundDiscovery() {
            activeOwner?.let { engine -> engine.mainHandler.post {
                engine.validateExistingConnections()
                val now = android.os.SystemClock.elapsedRealtime()
                val stale = shouldRefreshBleScan(now, engine.scanStartedElapsed,
                    engine.lastActualResultElapsed, engine.scanActive)
                if (engine.ownsBleEngine() && (engine.wakeScanMode || stale)) {
                    engine.wakeScanMode = false
                    try { engine.startScanning(ScanPhase.DISCOVERY_BURST, "activity_resume") }
                    catch (e: Exception) { engine.scheduleScanRecovery(5_000L, "resume_failed") }
                }
            } }
        }

        fun acceptWakeResults(results: List<ScanResult>) {
            activeOwner?.let { engine -> engine.mainHandler.post {
                if (engine.ownsBleEngine() && engine.wakeScanMode) engine.handleWakeResults(results)
            } }
        }

        /** Restore the native engine after foreground-service process recreation. */
        fun restoreAndStart(context: Context): Boolean {
            val appContext = context.applicationContext
            val prefs = appContext.getSharedPreferences(BLE_IDENTITY_PREFS, Context.MODE_PRIVATE)
            if (!prefs.getBoolean(BLE_RUNTIME_ENABLED_KEY, false)) {
                BackgroundDiagnostics.record(appContext, "ble_runtime_restore_skipped", "ble", detail = "enabled=false")
                return false
            }
            val pubkey = prefs.getString(BLE_RUNTIME_PUBKEY_KEY, "").orEmpty()
            if (!pubkey.matches(Regex("^[0-9a-fA-F]{64}$"))) {
                BackgroundDiagnostics.record(appContext, "ble_runtime_restore_skipped", "ble", detail = "identity=missing")
                return false
            }
            val engine = getOrCreate(appContext)
            engine.initialize(
                pubkey,
                prefs.getString(BLE_RUNTIME_HANDLE_KEY, "").orEmpty(),
                prefs.getString(BLE_RUNTIME_DISPLAY_NAME_KEY, "").orEmpty(),
                prefs.getLong(BLE_RUNTIME_ANNOUNCE_INTERVAL_KEY, 30_000L),
                prefs.getInt(BLE_RUNTIME_MAX_HOPS_KEY, 3),
            )
            val restored = engine.start(persistEnabled = false)
            BackgroundDiagnostics.record(
                appContext, "ble_runtime_restored", "ble",
                detail = "started=$restored engine=${engine.engineId}"
            )
            return restored
        }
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
        MessageNotifier.notifyNewMessage(context, msg.srcPubkey, "ble", msg.msgId)
    }

    private var myPubkey = ""
    private var myHandle = ""
    private var myDisplayName = ""
    private var maxHops = 3
    private var announceIntervalMs = 30_000L

    /**
     * Android の BLE アドレスはプライバシー保護のため変化し得る。アドレスを端末IDとして
     * 扱うと、同じ物理端末に古い GATT が何本も残るため、インストール単位の安定IDを
     * アナウンスへ含める（プロトコルv4、後方互換なし）。
     */
    private val myDeviceId: String by lazy {
        val prefs = context.getSharedPreferences(BLE_IDENTITY_PREFS, Context.MODE_PRIVATE)
        prefs.getString(BLE_DEVICE_ID_KEY, null) ?: UUID.randomUUID().toString().replace("-", "").also {
            prefs.edit().putString(BLE_DEVICE_ID_KEY, it).apply()
        }
    }

    private val bluetoothManager: BluetoothManager =
        context.getSystemService(Context.BLUETOOTH_SERVICE) as BluetoothManager
    private val bluetoothAdapter: BluetoothAdapter = bluetoothManager.adapter
    private var radioReceiverRegistered = false
    private val radioReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            if (intent.action != BluetoothAdapter.ACTION_STATE_CHANGED) return
            val state = intent.getIntExtra(BluetoothAdapter.EXTRA_STATE, BluetoothAdapter.ERROR)
            mainHandler.post {
                if (!radioReceiverRegistered || !isRuntimeEnabled(context)) return@post
                if (state == BluetoothAdapter.STATE_TURNING_OFF || state == BluetoothAdapter.STATE_OFF) {
                    if (ownsBleEngine()) stopInternal("bluetooth_off")
                    BackgroundDiagnostics.record(context, "ble_radio_waiting", "ble", detail = "state=$state")
                } else if (state == BluetoothAdapter.STATE_ON && (activeOwner == null || activeOwner === this@BleMeshService)) {
                    val restored = start(persistEnabled = false)
                    BackgroundDiagnostics.record(context, "ble_radio_restored", "ble", detail = "started=$restored")
                }
            }
        }
    }
    private fun registerRadioReceiver() {
        if (radioReceiverRegistered) return
        val filter = IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED)
        // Bluetooth system broadcasts may originate outside the system UID.
        if (Build.VERSION.SDK_INT >= 33) context.registerReceiver(radioReceiver, filter, Context.RECEIVER_EXPORTED)
        else context.registerReceiver(radioReceiver, filter)
        radioReceiverRegistered = true
    }

    private val bleScanner: BluetoothLeScanner? get() = bluetoothAdapter.bluetoothLeScanner
    private val bleAdvertiser: BluetoothLeAdvertiser? get() = bluetoothAdapter.bluetoothLeAdvertiser

    private var gattServer: BluetoothGattServer? = null
    private val connectedClients = ConcurrentHashMap<String, BluetoothGatt>()
    /**
     * GATT接続確立前のクライアントをアドレス単位で追跡する。
     * connectedClients だけでは connectGatt() ～ STATE_CONNECTED の間を判定できず、
     * 同じ広告を受け取るたび同一端末へ並行接続してBluetoothスタックを輻輳させていた。
     */
    private val connectingClients = ConcurrentHashMap<String, BluetoothGatt>()
    /** connectGatt() 呼び出し前からアドレスを予約し、同期的callbackとの隙間も塞ぐ。 */
    private val connectionReservations = ConcurrentHashMap.newKeySet<String>()
    /** MTU・service discovery・announce readまで完了した送信可能な接続。 */
    private val readyClientAddresses = ConcurrentHashMap.newKeySet<String>()
    private val pendingProbes = ConcurrentHashMap<BluetoothGatt, BleConnectionProbe>()
    private val validatingConnections = ConcurrentHashMap.newKeySet<BluetoothGatt>()
    private var lastValidationElapsed = -30_000L
    private var lastManualScanElapsed = -30_000L

    /** Called on the main thread; user requests never become a background polling loop. */
    fun requestDiscovery(): Boolean {
        if (!ownsBleEngine()) return false
        val now = android.os.SystemClock.elapsedRealtime()
        validateExistingConnections()
        if (now - lastManualScanElapsed < 30_000L ||
            (scanActive && now - scanStartedElapsed < 30_000L)) {
            BackgroundDiagnostics.record(context, "manual_scan_coalesced", "ble")
            return true
        }
        lastManualScanElapsed = now
        wakeScanMode = false
        return try {
            startScanning(ScanPhase.DISCOVERY_BURST, "manual_rescan")
            true
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "manual_scan_failed", "ble", detail = e.javaClass.simpleName)
            scheduleScanRecovery(5_000L, "manual_rescan_failed")
            false
        }
    }

    /** Read the remote application's announce characteristic, not controller RSSI.
     * Share the write lock so probing cannot overlap an outgoing GATT write. */
    private fun validateExistingConnections() {
        val now = android.os.SystemClock.elapsedRealtime()
        if (!ownsBleEngine() || now - lastValidationElapsed < 30_000L) return
        lastValidationElapsed = now
        val candidates = connectedClients.values.filter {
            readyClientAddresses.contains(it.device.address) && validatingConnections.add(it)
        }
        if (candidates.isEmpty()) return
        Thread({
            for (gatt in candidates) {
                val address = gatt.device.address
                val probe = BleConnectionProbe(addressToPubkey[address])
                var attempted = false
                try {
                    synchronized(gattWriteLocks.computeIfAbsent(address) { Any() }) {
                        if (ownsBleEngine() && connectedClients[address] === gatt) {
                            val char = gatt.services.filter { it.uuid == BleUuids.SERVICE }
                                .maxByOrNull { it.instanceId }?.getCharacteristic(BleUuids.CHAR_ANNOUNCE)
                            pendingProbes[gatt] = probe
                            BackgroundDiagnostics.record(context, "ble_probe_started", "ble")
                            @Suppress("DEPRECATION")
                            val accepted = char != null && gatt.readCharacteristic(char)
                            attempted = accepted || char == null
                            if (accepted) probe.await(5_000L)
                            pendingProbes.remove(gatt, probe)
                        }
                    }
                } catch (_: Exception) {
                    attempted = true
                } finally {
                    pendingProbes.remove(gatt, probe)
                }
                val shouldReset = attempted && !probe.valid
                mainHandler.post {
                    validatingConnections.remove(gatt)
                    if (ownsBleEngine() && connectedClients[address] === gatt) {
                        BackgroundDiagnostics.record(context, "ble_probe_finished", "ble",
                            detail = "attempted=$attempted valid=${probe.valid}")
                        if (shouldReset) {
                            resetManagedConnection(address, "probe_failed")
                            removeAddressFromRouting(address, notifyLost = true)
                            connectAttempts.remove(address)
                            scheduleLinkLossDiscoveryBurst("probe_failed")
                        } else {
                            registerNotifications(gatt)
                            // A busy GATT is deferred, not declared dead.
                            peerTable[address]?.let { onPeerFound?.invoke(it) }
                        }
                    }
                }
            }
        }, "ble-connection-check").apply { isDaemon = true }.start()
    }
    /** announce read後、CCCD write完了を待っているGATT。ここが空になるまで送信可能ではない。 */
    private val pendingReadyDescriptors =
        ConcurrentHashMap<BluetoothGatt, BluetoothGattDescriptor>()
    /** GATTセットアップを一度に1台へ限定する。複数同時connectGattはOEMスタックを詰まらせる。 */
    private val connectQueue = ArrayDeque<BluetoothDevice>()
    private val queuedAddresses = ConcurrentHashMap.newKeySet<String>()
    private val connectQueueLock = Any()
    private val maxConcurrentGattSetups = 1
    /** GATTサーバー側へ接続中の相手。送信用client接続とは別資源として計測する。 */
    private val serverConnectedAddresses = ConcurrentHashMap.newKeySet<String>()
    /** 同一アドレスの再接続タイマー多重登録を防ぐ。 */
    private val retryScheduledAddresses = ConcurrentHashMap.newKeySet<String>()
    /** 規定回数失敗した端末を広告のたび即再試行しないための期限。 */
    private val retryCooldownUntil = ConcurrentHashMap<String, Long>()
    private val peerTable = ConcurrentHashMap<String, DiscoveredPeer>()
    private val discoveryCandidates = BleDiscoveryCandidates()
    private val staleScanResults = java.util.concurrent.atomic.AtomicLong()
    private val staleConnectSuppressions = java.util.concurrent.atomic.AtomicLong()
    private var expiredCandidates = 0L
    private var candidateCapacityDrops = 0L
    private var lastCandidatePruneElapsed = 0L
    // pubkey → 現在有効な次ホップアドレス（同一アカウントの複数端末対応）
    private val pubkeyToAddresses = ConcurrentHashMap<String, MutableSet<String>>()
    /** 物理端末IDと現在のランダムBLEアドレスを対応付け、旧アドレスを退役させる。 */
    private val deviceIdToAddress = ConcurrentHashMap<String, String>()
    private val addressToDeviceId = ConcurrentHashMap<String, String>()
    private val addressToPubkey = ConcurrentHashMap<String, String>()
    /** 退役直後の旧ランダムアドレスへ広告のたび再接続しない。 */
    private val retiredAddressUntil = ConcurrentHashMap<String, Long>()
    private val retiredAddressCooldownMs = 15 * 60_000L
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
    /**
     * announce取得前に失敗したアドレスへの基本冷却時間。
     * 広告は数百msごとに届くため、短い冷却では失敗端末へ延々connectGattしてしまう。
     */
    private val gattRetryCooldownBaseMs = 15_000L
    private val gattRetryCooldownMaxMs = 2 * 60_000L
    private var announceRunnable: Runnable? = null
    private var scanHeartbeatRunnable: Runnable? = null
    private var scanModeTransitionRunnable: Runnable? = null
    private var scanRecoveryRunnable: Runnable? = null
    /** 接続喪失時の再探索。scan failure用の復旧タイマーとは所有者を分ける。 */
    private var linkLossDiscoveryRunnable: Runnable? = null
    /** READY接続が一定時間安定した時だけ再探索バックオフを初期化する。 */
    private val stableConnectionRunnables = ConcurrentHashMap<String, Runnable>()
    /**
     * WebView の reload は Capacitor のネイティブ Plugin/Service を破棄しない。
     * JS が再初期化されるたび start() を呼ぶと GATT server/service が多重登録され、
     * 相手側の service discovery に同一 UUID が何個も現れて古い characteristic を
     * 読み続ける。start/stop をネイティブ側でも冪等にする。
     */
    @Volatile private var started = false
    private val engineId = Integer.toHexString(System.identityHashCode(this))

    /** このインスタンスがプロセス内で唯一のBLEエンジン所有者か。 */
    private fun ownsBleEngine(): Boolean = started && activeOwner === this
    private enum class ScanPhase { STOPPED, DISCOVERY_BURST, LOW_POWER }
    @Volatile private var wakeScanMode = false
    @Volatile private var scanActive = false
    @Volatile private var scanPhase = ScanPhase.STOPPED
    private var lastScanResultAt: Long = 0L
    private var lastActualResultElapsed: Long = 0L
    private var scanStartedElapsed: Long = 0L
    private var lastNativeScanSnapshotElapsed: Long = 0L
    private var batchCallbackCount = 0
    private var emptyBatchCount = 0
    private var scanReportDelayMs = 0L
    private var advertisingState = "stopped"
    private var totalScanResultsSeen: Int = 0
    private var wakeDeliveries = 0L
    private var wakeResults = 0L
    private var wakeProcessed = 0L
    private var wakeNewestResultAgeMs = -1L
    private var scanWindowId: Int = 0
    private var scanWindowStartedAt: Long = 0L
    private var scanWindowStartResultCount: Int = 0
    private val initialDiscoveryBurstMs = 10_000L
    private val lowPowerReportDelayMs = 5_000L
    private val scanHeartbeatIntervalMs = 30_000L
    private var scanRestartAttempts = 0
    private var lastScanStartAttemptAt: Long = 0L
    // Android 9+で「30秒間に5回起動で頻度制限」が入ることがあるため、
    // 復旧のための再起動自体がその制限を誘発しないよう間隔を空ける
    private val minScanStartIntervalMs = 5_000L
    private val linkLossBurstInitialBackoffMs = 15_000L
    private val linkLossBurstMaxBackoffMs = 2 * 60_000L
    private val stableConnectionResetMs = 45_000L
    private var linkLossBurstBackoffMs = linkLossBurstInitialBackoffMs
    private var lastLinkLossBurstAt = 0L

    /** 未解決端末の接続失敗を端末横断で制限し、混雑環境でGATTを使い切らない。 */
    private val recentUnknownConnectFailures = ArrayDeque<Long>()
    private val unknownFailureLock = Any()
    private val unknownFailureBudgetWindowMs = 60_000L
    private val unknownFailureBudgetBackoffMs = 15_000L
    private val maxUnknownFailuresPerWindow = 4
    private val connectFailureStreak = ConcurrentHashMap<String, Int>()
    private var suppressedConnectAttempts = 0
    private var lastConnectSuppressionLogAt = 0L

    // ============================================================
    // Perfetto / System Trace 計測
    // ============================================================

    private inline fun <T> traceSection(name: String, block: () -> T): T {
        Trace.beginSection(name.take(127))
        return try { block() } finally { Trace.endSection() }
    }

    private fun traceCounter(name: String, value: Int) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            Trace.setCounter(name.take(127), value.toLong())
        }
    }

    /**
     * System Trace とアプリ内JSONログへ同じ接続スナップショットを出す。
     * 個々のイベントだけでなく「今何本残っているか」を追えるようにする。
     */
    private fun emitConnectionMetrics(reason: String) {
        val queued = synchronized(connectQueueLock) { connectQueue.size }
        traceCounter("IC_BLE_CLIENT_CONNECTED", connectedClients.size)
        traceCounter("IC_BLE_CLIENT_READY", readyClientAddresses.size)
        traceCounter("IC_BLE_CLIENT_CONNECTING", connectionReservations.size)
        traceCounter("IC_BLE_CONNECT_QUEUE", queued)
        traceCounter("IC_BLE_SERVER_CONNECTED", serverConnectedAddresses.size)
        traceCounter("IC_BLE_PHYSICAL_DEVICES", deviceIdToAddress.size)
        traceCounter("IC_BLE_PENDING_WRITES", pendingGattWrites.size)
        traceCounter("IC_BLE_SETUP_OPS", pendingReadyDescriptors.size)
        traceCounter("IC_BLE_SCAN_ACTIVE", if (scanActive) 1 else 0)
        traceCounter("IC_BLE_SCAN_PHASE", scanPhase.ordinal)
        traceCounter("IC_BLE_CONNECT_SUPPRESSED", suppressedConnectAttempts)
        onBleDebug?.invoke(
            "metrics",
            "reason=$reason clientConnected=${connectedClients.size} " +
                "clientReady=${readyClientAddresses.size} connecting=${connectionReservations.size} " +
                "queued=$queued serverConnected=${serverConnectedAddresses.size} " +
                "physicalDevices=${deviceIdToAddress.size} pendingWrites=${pendingGattWrites.size} " +
                "setupOps=${pendingReadyDescriptors.size} engine=$engineId owner=${ownsBleEngine()} " +
                "scanActive=$scanActive scanPhase=${scanPhase.name} " +
                "connectSuppressed=$suppressedConnectAttempts"
        )
    }

    /** プロトコルv4のアナウンス。安定deviceIdが無い旧版は意図的に非互換。 */
    private fun createAnnounceMessage(): MeshMessage {
        val payload = JSONObject().apply {
            put("v", BLE_DISCOVERY_PROTOCOL_VERSION)
            put("deviceId", myDeviceId)
            put("handle", myHandle)
            put("displayName", myDisplayName)
        }.toString()
        return MeshMessage(
            ttl = maxHops,
            type = MeshMessageType.ANNOUNCE,
            srcPubkey = myPubkey,
            dstPubkey = null,
            payload = android.util.Base64.encodeToString(
                payload.toByteArray(Charsets.UTF_8), android.util.Base64.NO_WRAP
            )
        )
    }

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
        context.getSharedPreferences(BLE_IDENTITY_PREFS, Context.MODE_PRIVATE).edit()
            .putString(BLE_RUNTIME_PUBKEY_KEY, pubkey)
            .putString(BLE_RUNTIME_HANDLE_KEY, handle)
            .putString(BLE_RUNTIME_DISPLAY_NAME_KEY, displayName)
            .putLong(BLE_RUNTIME_ANNOUNCE_INTERVAL_KEY, announceInterval)
            .putInt(BLE_RUNTIME_MAX_HOPS_KEY, this.maxHops)
            .apply()
        wifiDirectManager.myPubkey = pubkey  // Bug 4 fix: required for TCP handshake
        // WiFi Direct は Android 13 以下で BLE ラジオと干渉するため一時無効化
        // discoverServices() が BLE スキャンを破壊する (Bug 20)
        // 再有効化時は wifiDirectEnabled フラグで制御すること
        // wifiDirectManager.initialize()
        // wifiDirectManager.requestOwnAddress()
    }

    @Synchronized
    fun start(): Boolean = start(persistEnabled = true)

    @Synchronized
    private fun start(persistEnabled: Boolean): Boolean {
        BackgroundDiagnostics.record(context, "ble_start_requested", "ble", detail = "engine=$engineId enabled=${bluetoothAdapter.isEnabled}")
        if (persistEnabled) {
            context.getSharedPreferences(BLE_IDENTITY_PREFS, Context.MODE_PRIVATE).edit()
                .putBoolean(BLE_RUNTIME_ENABLED_KEY, true)
                .apply()
        }
        registerRadioReceiver()
        if (!bluetoothAdapter.isEnabled) return false
        val displacedOwner = synchronized(ownerLock) {
            if (activeOwner === this && started) {
                if (!wakeScanMode) BleWakeReceiver.unregisterBackgroundScan(context)
                Log.d(TAG, "start() ignored: BLE mesh already active (engine=$engineId)")
                onBleDebug?.invoke("startSkipped", "already_active engine=$engineId")
                return true
            }
            val previous = activeOwner
            activeOwner = this
            started = true
            isActive = true
            previous
        }
        if (displacedOwner != null && displacedOwner !== this) {
            onBleDebug?.invoke(
                "engineOwnerReplaced",
                "new=$engineId old=${displacedOwner.engineId}"
            )
            displacedOwner.stopInternal("owner_replaced_by_$engineId")
        }
        onBleDebug?.invoke("engineOwnerClaimed", "engine=$engineId")
        return try {
            lastScanResultAt = System.currentTimeMillis()
            totalScanResultsSeen = 0
            wakeDeliveries = 0L
            wakeResults = 0L
            wakeProcessed = 0L
            wakeNewestResultAgeMs = -1L
            lastActualResultElapsed = 0L
            batchCallbackCount = 0
            emptyBatchCount = 0
            lastNativeScanSnapshotElapsed = 0L
            traceSection("IC_BLE_START") {
                startGattServer()
                startAdvertising()
                startScanning(ScanPhase.DISCOVERY_BURST, "service_start")
            }
            scheduleAnnounce()
            scheduleScanHeartbeat()
            emitConnectionMetrics("start")
            true
        } catch (e: Exception) {
            Log.e(TAG, "start() failed", e)
            onBleDebug?.invoke("startFail", e.javaClass.simpleName + ":" + (e.message ?: ""))
            stopInternal("start_failed")
            false
        }
    }

    fun stop() {
        BleRecoveryReceiver.cancel(context, "explicit_stop")
        context.getSharedPreferences(BLE_IDENTITY_PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(BLE_RUNTIME_ENABLED_KEY, false)
            .apply()
        stopInternal("explicit_stop")
    }

    @Synchronized
    private fun stopInternal(reason: String) {
        BackgroundDiagnostics.record(context, "ble_stop", "ble", detail = "engine=$engineId reason=$reason started=$started")
        if (reason != "bluetooth_off" && reason != "start_failed" && radioReceiverRegistered) {
            try { context.unregisterReceiver(radioReceiver) } catch (_: Exception) {}
            radioReceiverRegistered = false
        }
        wakeScanMode = false
        val wasStarted = started
        started = false
        synchronized(ownerLock) {
            if (activeOwner === this) {
                activeOwner = null
                isActive = false
            }
        }
        announceRunnable?.let { mainHandler.removeCallbacks(it) }
        announceRunnable = null
        scanHeartbeatRunnable?.let { mainHandler.removeCallbacks(it) }
        scanHeartbeatRunnable = null
        scanModeTransitionRunnable?.let { mainHandler.removeCallbacks(it) }
        scanModeTransitionRunnable = null
        scanRecoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        scanRecoveryRunnable = null
        linkLossDiscoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        linkLossDiscoveryRunnable = null
        stableConnectionRunnables.values.forEach { mainHandler.removeCallbacks(it) }
        stableConnectionRunnables.clear()
        linkLossBurstBackoffMs = linkLossBurstInitialBackoffMs
        lastLinkLossBurstAt = 0L
        stopScanning("service_stop")
        BleWakeReceiver.unregisterBackgroundScan(context)
        try { bleAdvertiser?.stopAdvertising(advertiseCallback) } catch (_: Exception) {}
        advertisingState = "stopped"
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
        connectionReservations.clear()
        readyClientAddresses.clear()
        pendingReadyDescriptors.clear()
        synchronized(connectQueueLock) { connectQueue.clear() }
        queuedAddresses.clear()
        serverConnectedAddresses.clear()
        serverSubscribers.clear()
        serverMtus.clear()
        pendingServerNotifications.values.forEach { it.completed.countDown() }
        pendingServerNotifications.clear()
        failedNotificationAddresses.clear()
        retryScheduledAddresses.clear()
        retryCooldownUntil.clear()
        connectAttempts.clear()
        connectFailureStreak.clear()
        synchronized(unknownFailureLock) { recentUnknownConnectFailures.clear() }
        suppressedConnectAttempts = 0
        // close前にサービスも明示的に除去する。過去の多重startで同一UUIDの
        // サービスがGATTキャッシュへ残る事象の再発を防ぐ。
        try { gattServer?.clearServices() } catch (_: Exception) {}
        try { gattServer?.close() } catch (_: Exception) {}
        gattServer = null
        peerTable.clear()
        discoveryCandidates.clear()
        staleScanResults.set(0)
        staleConnectSuppressions.set(0)
        expiredCandidates = 0L
        candidateCapacityDrops = 0L
        lastCandidatePruneElapsed = 0L
        pubkeyToAddresses.clear()
        deviceIdToAddress.clear()
        addressToDeviceId.clear()
        addressToPubkey.clear()
        retiredAddressUntil.clear()
        dedup.clear()
        chunkAssembler.clear()
        emitConnectionMetrics("stop")
        onBleDebug?.invoke(
            "stopped",
            "wasStarted=$wasStarted reason=$reason engine=$engineId ownerNow=${activeOwner?.engineId ?: "none"}"
        )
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
                if (ownsBleEngine() && gattServer == null) {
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
            if (newState == BluetoothProfile.STATE_CONNECTED) {
                synchronized(discoveryCandidates) { serverConnectedAddresses.add(device.address) }
            } else if (newState == BluetoothProfile.STATE_DISCONNECTED) {
                synchronized(discoveryCandidates) { serverConnectedAddresses.remove(device.address) }
                serverSubscribers.remove(device.address)
                serverMtus.remove(device.address)
                failedNotificationAddresses.remove(device.address)
                pendingServerNotifications.remove(device.address)?.completed?.countDown()
            }
            emitConnectionMetrics("server_state_$newState")
        }

        override fun onMtuChanged(device: BluetoothDevice, mtu: Int) {
            serverMtus[device.address] = mtu
        }

        override fun onNotificationSent(device: BluetoothDevice, status: Int) {
            pendingServerNotifications.remove(device.address)?.let {
                it.status = status
                it.completed.countDown()
            }
        }

        override fun onCharacteristicReadRequest(device: BluetoothDevice, requestId: Int,
                                                  offset: Int, characteristic: BluetoothGattCharacteristic) {
            if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                val announceMsg = createAnnounceMessage()
                gattServer?.sendResponse(device, requestId,
                    BluetoothGatt.GATT_SUCCESS, 0, announceMsg.toBytes())
            }
        }

        override fun onDescriptorWriteRequest(device: BluetoothDevice, requestId: Int,
                                               descriptor: BluetoothGattDescriptor,
                                               preparedWrite: Boolean, responseNeeded: Boolean,
                                               offset: Int, value: ByteArray) {
            if (descriptor.uuid == BleUuids.DESCRIPTOR_CCCD && offset == 0 && !preparedWrite) {
                if (value.contentEquals(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE))
                    serverSubscribers.add(device.address)
                else serverSubscribers.remove(device.address)
            }
            if (responseNeeded) {
                gattServer?.sendResponse(device, requestId, BluetoothGatt.GATT_SUCCESS, 0, null)
            }
        }

        override fun onCharacteristicWriteRequest(device: BluetoothDevice, requestId: Int,
                                                   characteristic: BluetoothGattCharacteristic,
                                                   preparedWrite: Boolean, responseNeeded: Boolean,
                                                   offset: Int, value: ByteArray) {
            Trace.beginSection("IC_BLE_GATT_RECEIVE")
            try {
                if (characteristic.uuid == BleUuids.CHAR_MESSAGE) {
                    // チャンクパケットかチェック
                    val chunkPkt = ChunkPacket.fromBytes(value)
                    if (chunkPkt != null) {
                        val assembled = chunkAssembler.add(chunkPkt)
                        if (assembled != null) {
                            // 全チャンク揃った → 組み立て済みバイトを通常処理へ
                            MeshMessage.fromBytes(assembled)?.let {
                                handleIncomingMessage(it, device.address)
                            }
                        }
                    } else {
                        MeshMessage.fromBytes(value)?.let {
                            handleIncomingMessage(it, device.address)
                        }
                    }
                }
            } finally {
                // 旧実装はチャンク受信時にreturnしてから応答していたため、
                // WRITE_TYPE_DEFAULTの送信側がACK timeoutになっていた。
                if (responseNeeded) {
                    gattServer?.sendResponse(device, requestId,
                        BluetoothGatt.GATT_SUCCESS, 0, null)
                }
                Trace.endSection()
            }
        }
    }

    // ============================================================
    // GATT クライアント
    // ★ 修正: GATT操作を直列化 (read → writeDescriptor の順)
    // ============================================================

    // 接続リトライ管理: announce読み取り成功までの試行回数(アドレス別)
    private val connectAttempts = ConcurrentHashMap<String, Int>()
    private val MAX_CONNECT_ATTEMPTS = 2

    private fun pruneUnknownFailureBudget(now: Long) {
        synchronized(unknownFailureLock) {
            val cutoff = now - unknownFailureBudgetWindowMs
            while (recentUnknownConnectFailures.isNotEmpty() &&
                recentUnknownConnectFailures.peekFirst() <= cutoff) {
                recentUnknownConnectFailures.removeFirst()
            }
        }
    }

    private fun unknownFailureBudgetExhausted(now: Long): Boolean {
        pruneUnknownFailureBudget(now)
        return synchronized(unknownFailureLock) {
            recentUnknownConnectFailures.size >= maxUnknownFailuresPerWindow
        }
    }

    private fun recordUnknownConnectFailure(address: String, now: Long): Long {
        synchronized(unknownFailureLock) { recentUnknownConnectFailures.addLast(now) }
        val streak = (connectFailureStreak[address] ?: 0) + 1
        connectFailureStreak[address] = streak
        val multiplier = 1L shl (streak - 1).coerceIn(0, 3)
        return (gattRetryCooldownBaseMs * multiplier).coerceAtMost(gattRetryCooldownMaxMs)
    }

    private fun recordConnectSuppressed(address: String, reason: String, remainingMs: Long) {
        suppressedConnectAttempts++
        traceCounter("IC_BLE_CONNECT_SUPPRESSED", suppressedConnectAttempts)
        val now = System.currentTimeMillis()
        // 同じ広告が短時間に多数届いてもJSONログ自体を輻輳させない。
        if (now - lastConnectSuppressionLogAt >= 30_000L) {
            lastConnectSuppressionLogAt = now
            onBleDebug?.invoke(
                "connectSuppressed",
                "addr=$address reason=$reason remaining=${remainingMs.coerceAtLeast(0L)}ms " +
                    "total=$suppressedConnectAttempts"
            )
        }
    }

    /**
     * 接続要求の入口。scan callbackから直接connectGattせず、単一キューへ集約する。
     * 同時セットアップは1本だけにし、GATT 133/147や登録リソース枯渇を抑える。
     */
    private fun connectToDevice(device: BluetoothDevice) {
        if (!ownsBleEngine()) return
        val address = device.address
        if (connectedClients.containsKey(address) || connectionReservations.contains(address)) return
        if (!hasFreshConnectionEvidence(address)) return

        val retiredUntil = retiredAddressUntil[address] ?: 0L
        if (System.currentTimeMillis() < retiredUntil) {
            onBleDebug?.invoke("connectSkipped", "addr=$address reason=retired_address")
            return
        }
        if (retiredUntil != 0L) retiredAddressUntil.remove(address, retiredUntil)

        val now = System.currentTimeMillis()
        val cooldownUntil = retryCooldownUntil[address] ?: 0L
        if (now < cooldownUntil) {
            recordConnectSuppressed(address, "address_cooldown", cooldownUntil - now)
            return
        }
        if (cooldownUntil != 0L) retryCooldownUntil.remove(address)

        if (peerTable[address]?.pubkey == null && unknownFailureBudgetExhausted(now)) {
            // 失敗回数の観測窓は60秒のまま維持するが、1回の抑止で端末発見を
            // 1分丸ごと失わない。短い冷却後に再探索burstへ戻す。
            val delay = unknownFailureBudgetBackoffMs
            retryCooldownUntil[address] = now + delay
            recordConnectSuppressed(address, "global_failure_budget", delay)
            scheduleLinkLossDiscoveryBurst("global_failure_budget")
            return
        }

        if (!queuedAddresses.add(address)) {
            onBleDebug?.invoke("connectDedup", "addr=$address already_queued")
            return
        }
        synchronized(connectQueueLock) { connectQueue.addLast(device) }
        onBleDebug?.invoke("connectQueued", "addr=$address")
        emitConnectionMetrics("connect_queued")
        drainConnectQueue()
    }

    private fun drainConnectQueue() {
        if (!ownsBleEngine()) return
        mainHandler.post {
            if (!ownsBleEngine() || connectionReservations.size >= maxConcurrentGattSetups) return@post
            val device = synchronized(connectQueueLock) {
                if (connectQueue.isEmpty()) null else connectQueue.removeFirst()
            } ?: return@post
            queuedAddresses.remove(device.address)
            connectToDeviceNow(device)
        }
    }

    private fun connectToDeviceNow(device: BluetoothDevice) {
        val address = device.address
        // A fresh advertisement can become stale while another GATT setup owns the queue.
        if (!hasFreshConnectionEvidence(address)) {
            drainConnectQueue()
            return
        }
        if (connectedClients.containsKey(address) || !connectionReservations.add(address)) {
            drainConnectQueue()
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
            traceSection("IC_BLE_CONNECT_GATT") {
                device.connectGatt(context, auto, gattClientCallback, BluetoothDevice.TRANSPORT_LE)
            }
        } catch (e: Exception) {
            connectionReservations.remove(address)
            Log.w(TAG, "connectGatt threw for $address: ${e.message}")
            onBleDebug?.invoke("connectThrow", "addr=$address error=${e.javaClass.simpleName}")
            maybeRetryConnect(device)
            drainConnectQueue()
            return
        }

        // connectGatt()直後に登録し、以降のscanResultを抑止する。
        // 万一OEM実装が同期的にコールバックした場合でも、connectedClients側の
        // 判定が効くため二重接続にはならない。
        if (connectedClients[address] !== gatt && !readyClientAddresses.contains(address)) {
            connectingClients[address] = gatt
        }
        emitConnectionMetrics("connect_started")

        // STATE_CONNECTEDだけでは送信可能ではない。announce readまでをセットアップ
        // とみなし、callback欠落・service discovery停止も同じタイムアウトで回収する。
        mainHandler.postDelayed({
            val active = connectingClients[address]
            if (active === gatt && !readyClientAddresses.contains(address)) {
                connectingClients.remove(address, gatt)
                connectedClients.remove(address, gatt)
                connectionReservations.remove(address)
                pendingReadyDescriptors.remove(gatt)
                Log.w(TAG, "GATT setup timeout: $address attempt=$attempt")
                onBleDebug?.invoke("connectTimeout", "addr=$address attempt=$attempt phase=setup")
                try { gatt.disconnect() } catch (_: Exception) {}
                try { gatt.close() } catch (_: Exception) {}
                emitConnectionMetrics("connect_timeout")
                maybeRetryConnect(device)
                drainConnectQueue()
            }
        }, gattConnectTimeoutMs)
    }

    private fun finishGattSetup(address: String, gatt: BluetoothGatt, ready: Boolean) {
        connectingClients.remove(address, gatt)
        connectionReservations.remove(address)
        pendingReadyDescriptors.remove(gatt)
        val becameReady = if (ready) {
            readyClientAddresses.add(address)
        } else {
            readyClientAddresses.remove(address)
            false
        }
        stableConnectionRunnables.remove(address)?.let { mainHandler.removeCallbacks(it) }
        if (ready) {
            val stable = Runnable {
                stableConnectionRunnables.remove(address)
                if (readyClientAddresses.contains(address)) {
                    linkLossBurstBackoffMs = linkLossBurstInitialBackoffMs
                    onBleDebug?.invoke(
                        "connectionStable",
                        "addr=$address stableFor=${stableConnectionResetMs}ms linkLossBackoffReset=true"
                    )
                }
            }
            stableConnectionRunnables[address] = stable
            mainHandler.postDelayed(stable, stableConnectionResetMs)
        }
        if (becameReady) {
            peerTable[address]?.let { peer ->
                val peerPubkey = peer.pubkey
                if (peerPubkey != null && peerPubkey != myPubkey) {
                    onPeerFound?.invoke(peer)
                    onBleDebug?.invoke(
                        "peerReadyPublished",
                        "addr=$address pubkey=${peerPubkey.take(12)}"
                    )
                }
            }
        }
        emitConnectionMetrics(if (ready) "setup_ready" else "setup_finished")
        drainConnectQueue()
    }

    private fun removeAddressFromRouting(address: String, notifyLost: Boolean) {
        val peer = synchronized(discoveryCandidates) {
            discoveryCandidates.remove(address)
            retryScheduledAddresses.remove(address)
            peerTable.remove(address)
        }
        val deviceId = addressToDeviceId.remove(address)
        if (deviceId != null) deviceIdToAddress.remove(deviceId, address)
        addressToPubkey.remove(address)
        lastRssiEmit.remove(address)
        stableConnectionRunnables.remove(address)?.let { mainHandler.removeCallbacks(it) }
        for ((pubkey, addresses) in pubkeyToAddresses) {
            addresses.remove(address)
            if (addresses.isEmpty()) pubkeyToAddresses.remove(pubkey, addresses)
        }
        if (notifyLost && peer != null) onPeerLost?.invoke(address, peer.pubkey)
    }

    /**
     * 切断のたび常時LOW_LATENCYへ戻すと、混雑環境ではスキャン開始頻度制限と
     * 電池消費を自分で作る。最初の喪失だけ即時、その後は15→30→60→120秒で
     * バックオフし、10秒間のDISCOVERY_BURSTだけを再実行する。
     */
    private fun scheduleLinkLossDiscoveryBurst(reason: String) {
        if (!ownsBleEngine()) return
        if (scanPhase == ScanPhase.DISCOVERY_BURST) {
            onBleDebug?.invoke("linkLossBurstSkipped", "reason=$reason already_in_discovery_burst")
            return
        }
        if (linkLossDiscoveryRunnable != null) {
            onBleDebug?.invoke("linkLossBurstDedup", "reason=$reason already_scheduled")
            return
        }
        val now = System.currentTimeMillis()
        val earliest = if (lastLinkLossBurstAt == 0L) now else lastLinkLossBurstAt + linkLossBurstBackoffMs
        val delay = (earliest - now).coerceAtLeast(0L)
        val recovery = Runnable {
            linkLossDiscoveryRunnable = null
            if (!ownsBleEngine()) return@Runnable
            lastLinkLossBurstAt = System.currentTimeMillis()
            val usedBackoff = linkLossBurstBackoffMs
            linkLossBurstBackoffMs = (linkLossBurstBackoffMs * 2)
                .coerceAtMost(linkLossBurstMaxBackoffMs)
            onBleDebug?.invoke(
                "linkLossBurstStart",
                "reason=$reason previousBackoff=${usedBackoff}ms nextBackoff=${linkLossBurstBackoffMs}ms"
            )
            restartScanning("link_loss:$reason")
        }
        linkLossDiscoveryRunnable = recovery
        onBleDebug?.invoke(
            "linkLossBurstScheduled",
            "reason=$reason delay=${delay}ms backoff=${linkLossBurstBackoffMs}ms"
        )
        mainHandler.postDelayed(recovery, delay)
    }

    /** 現在のregistryから1アドレス分を原子的に退役させ、遅延callbackを無害化する。 */
    private fun retireManagedAddress(address: String, reason: String, notifyLost: Boolean) {
        retiredAddressUntil[address] = System.currentTimeMillis() + retiredAddressCooldownMs
        val gatts = linkedSetOf<BluetoothGatt>()
        connectedClients.remove(address)?.let { gatts.add(it) }
        connectingClients.remove(address)?.let { gatts.add(it) }
        connectionReservations.remove(address)
        readyClientAddresses.remove(address)
        queuedAddresses.remove(address)
        synchronized(connectQueueLock) { connectQueue.removeAll { it.address == address } }
        gattWriteLocks.remove(address)
        gatts.forEach { gatt ->
            pendingReadyDescriptors.remove(gatt)
            pendingGattWrites.remove(gatt)?.completed?.countDown()
            try { gatt.disconnect() } catch (_: Exception) {}
            try { gatt.close() } catch (_: Exception) {}
        }
        removeAddressFromRouting(address, notifyLost)
        onBleDebug?.invoke("addressRetired", "addr=$address reason=$reason closed=${gatts.size}")
        emitConnectionMetrics("address_retired")
        drainConnectQueue()
    }

    /** アドレス自体は有効なまま、壊れたGATTだけを捨てて再接続可能にする。 */
    private fun resetManagedConnection(address: String, reason: String) {
        val gatts = linkedSetOf<BluetoothGatt>()
        connectedClients.remove(address)?.let { gatts.add(it) }
        connectingClients.remove(address)?.let { gatts.add(it) }
        connectionReservations.remove(address)
        readyClientAddresses.remove(address)
        gattWriteLocks.remove(address)
        gatts.forEach { gatt ->
            pendingReadyDescriptors.remove(gatt)
            pendingGattWrites.remove(gatt)?.completed?.countDown()
            try { gatt.disconnect() } catch (_: Exception) {}
            try { gatt.close() } catch (_: Exception) {}
        }
        onBleDebug?.invoke("connectionReset", "addr=$address reason=$reason closed=${gatts.size}")
        emitConnectionMetrics("connection_reset")
        drainConnectQueue()
    }

    /** announce未取得のまま切断された場合、バックオフ付きで再接続する。
     * Android実機ではstatus=133等で初回connectGattが失敗するのは日常茶飯事。 */
    private fun maybeRetryConnect(device: BluetoothDevice) {
        synchronized(discoveryCandidates) {
            if (!ownsBleEngine()) return
            val addr = device.address
            val hasPubkey = peerTable[addr]?.pubkey != null
            if (!hasPubkey && discoveryCandidates.generation(addr) == null) return
            val attempt = connectAttempts[addr] ?: 0
            if (hasPubkey || attempt >= MAX_CONNECT_ATTEMPTS) {
                if (!hasPubkey) {
                    Log.w(TAG, "connect retries exhausted for $addr")
                    onBleDebug?.invoke("connectGiveUp", "addr=$addr attempts=$attempt")
                    // peerTableを外すだけでは次の広告(数ms後)で即attempt=1へ戻り、
                    // 実質無限再試行になる。一定時間はアドレス単位で冷却する。
                    val now = System.currentTimeMillis()
                    val cooldownMs = recordUnknownConnectFailure(addr, now)
                    retryCooldownUntil[addr] = now + cooldownMs
                    onBleDebug?.invoke(
                        "connectCooldownStarted",
                        "addr=$addr attempts=$attempt cooldown=${cooldownMs}ms " +
                            "streak=${connectFailureStreak[addr] ?: 1}"
                    )
                    connectAttempts.remove(addr)
                    if (hasFreshConnectionEvidence(addr)) {
                        scheduleLinkLossDiscoveryBurst("initial_connect_exhausted")
                    }
                }
                retryScheduledAddresses.remove(addr)
                drainConnectQueue()
                return
            }
            if (!hasFreshConnectionEvidence(addr)) return
            val generation = discoveryCandidates.generation(addr) ?: return
            val delayMs = 5_000L * attempt
            if (!retryScheduledAddresses.add(addr)) {
                onBleDebug?.invoke("retryDedup", "addr=$addr already_scheduled")
                return
            }
            Log.d(TAG, "scheduling reconnect to $addr in ${delayMs}ms (attempt ${attempt + 1})")
            mainHandler.postDelayed({
                // Expiry, route retirement and engine stop invalidate old retry callbacks.
                // A newly discovered device at the same address belongs to a new generation.
                if (discoveryCandidates.generation(addr) != generation) return@postDelayed
                retryScheduledAddresses.remove(addr)
                if (ownsBleEngine() && !connectedClients.containsKey(addr) &&
                    !connectionReservations.contains(addr) && !queuedAddresses.contains(addr)) {
                    // The entry point checks observation age again after the retry delay.
                    connectToDevice(device)
                }
            }, delayMs)
        }
    }

    private class PendingGattWrite {
        val completed = CountDownLatch(1)
        @Volatile var status: Int = BluetoothGatt.GATT_FAILURE
    }

    /** GATTインスタンスごとにwriteを追跡する。切断済みGATTの遅延callbackが、
     * 同じアドレスへ再接続した新GATTのwriteを完了扱いしないため。 */
    private val pendingGattWrites = ConcurrentHashMap<BluetoothGatt, PendingGattWrite>()
    private val serverSubscribers = ConcurrentHashMap.newKeySet<String>()
    private val serverMtus = ConcurrentHashMap<String, Int>()
    private val pendingServerNotifications = ConcurrentHashMap<String, PendingGattWrite>()
    private val failedNotificationAddresses = ConcurrentHashMap.newKeySet<String>()
    private val notificationWatches = ConcurrentHashMap<BluetoothGatt, NotificationWatch>()

    /** Local to this device: it registers with the Bluetooth stack and sends nothing. */
    private fun registerNotifications(gatt: BluetoothGatt): Boolean = try {
        gatt.services.filter { it.uuid == BleUuids.SERVICE }.maxByOrNull { it.instanceId }
            ?.getCharacteristic(BleUuids.CHAR_ANNOUNCE)
            ?.let { gatt.setCharacteristicNotification(it, true) } == true
    } catch (_: Exception) { false }

    private fun checkNotifications() {
        notificationWatches.keys.retainAll(connectedClients.values.toSet())
        val now = android.os.SystemClock.elapsedRealtime()
        for ((gatt, watch) in notificationWatches) {
            val state = watch.check(now)
            if (state == NotificationWatch.Check.OK) continue
            val registered = registerNotifications(gatt)
            if (state == NotificationWatch.Check.FIRST_SILENT)
                BackgroundDiagnostics.record(context, "ble_notifications_silent", "ble", detail = "registered=$registered")
        }
    }
    private val serverNotificationLock = Any()
    private val announceInFlight = java.util.concurrent.atomic.AtomicBoolean(false)
    private val gattWriteLocks = ConcurrentHashMap<String, Any>()
    private val gattWriteAckTimeoutMs = 5_000L

    private val gattClientCallback = object : BluetoothGattCallback() {

        override fun onConnectionStateChange(gatt: BluetoothGatt, status: Int, newState: Int) {
            val address = gatt.device.address
            traceSection("IC_BLE_CONNECTION_STATE") {
                onBleDebug?.invoke("connectionCallback",
                    "addr=$address status=$status state=$newState current=${connectedClients[address] === gatt}")
            }
            when (newState) {
                BluetoothProfile.STATE_CONNECTED -> {
                    retryScheduledAddresses.remove(address)
                    Log.d(TAG, "Connected to $address (status=$status)")
                    onBleDebug?.invoke("connected", "addr=$address")
                    val previous = connectedClients.put(address, gatt)
                    if (previous != null && previous !== gatt) {
                        // 遅延した2本目が成立してもregistryには常に1本だけ残す。
                        pendingReadyDescriptors.remove(previous)
                        pendingGattWrites.remove(previous)?.completed?.countDown()
                        try { previous.disconnect() } catch (_: Exception) {}
                        try { previous.close() } catch (_: Exception) {}
                        onBleDebug?.invoke("duplicateGattClosed", "addr=$address phase=connected")
                    }
                    // MTU交渉してからサービス探索（信頼性向上）
                    val mtuRequested = gatt.requestMtu(512)
                    if (!mtuRequested) {
                        onBleDebug?.invoke("mtuRequestRejected", "addr=$address fallback=discoverServices")
                        gatt.discoverServices()
                    }
                    emitConnectionMetrics("client_connected")
                }
                BluetoothProfile.STATE_DISCONNECTED -> {
                    Log.d(TAG, "Disconnected from $address (status=$status)")
                    onBleDebug?.invoke("disconnected", "addr=$address status=$status")
                    val wasCurrent = connectedClients.remove(address, gatt)
                    val wasSettingUp = connectingClients.remove(address, gatt)
                    if (wasSettingUp) connectionReservations.remove(address)
                    if (wasCurrent) readyClientAddresses.remove(address)
                    pendingReadyDescriptors.remove(gatt)
                    pendingGattWrites.remove(gatt)?.completed?.countDown()
                    if (wasCurrent) gattWriteLocks.remove(address)
                    gatt.close()

                    // 退役済み/置換済みGATTの遅延DISCONNECTED callbackで、新しい
                    // 同一アドレス接続やルーティング表を壊さない。
                    if (!wasCurrent && !wasSettingUp) {
                        onBleDebug?.invoke("staleGattCallbackIgnored", "addr=$address state=disconnected")
                        emitConnectionMetrics("stale_disconnect")
                        drainConnectQueue()
                        return
                    }
                    val device = gatt.device
                    val hadPubkey = peerTable[device.address]?.pubkey != null
                    if (hadPubkey) {
                        removeAddressFromRouting(device.address, notifyLost = true)
                        connectAttempts.remove(device.address)
                        scheduleLinkLossDiscoveryBurst("client_disconnect_status_$status")
                    } else {
                        // announce未取得での切断(status=133等) → バックオフ再接続
                        maybeRetryConnect(device)
                    }
                    emitConnectionMetrics("client_disconnected")
                    drainConnectQueue()
                }
            }
        }

        override fun onMtuChanged(gatt: BluetoothGatt, mtu: Int, status: Int) {
            if (connectedClients[gatt.device.address] !== gatt) {
                onBleDebug?.invoke("staleGattCallbackIgnored",
                    "addr=${gatt.device.address} callback=mtu")
                return
            }
            // MTU交渉完了後にサービス探索を開始
            Log.d(TAG, "MTU changed to $mtu for ${gatt.device.address}")
            onBleDebug?.invoke("mtu", "addr=${gatt.device.address} mtu=$mtu status=$status")
            traceSection("IC_BLE_DISCOVER_SERVICES") { gatt.discoverServices() }
        }

        override fun onCharacteristicWrite(
            gatt: BluetoothGatt, characteristic: BluetoothGattCharacteristic, status: Int
        ) {
            if (connectedClients[gatt.device.address] !== gatt) {
                pendingGattWrites.remove(gatt)?.completed?.countDown()
                onBleDebug?.invoke("staleGattCallbackIgnored",
                    "addr=${gatt.device.address} callback=write status=$status")
                return
            }
            traceSection("IC_BLE_WRITE_CALLBACK") {
                traceCounter("IC_BLE_LAST_WRITE_STATUS", status)
            }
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
            traceCounter("IC_BLE_PENDING_WRITES", pendingGattWrites.size)
        }

        override fun onServicesDiscovered(gatt: BluetoothGatt, status: Int) {
            if (connectedClients[gatt.device.address] !== gatt) {
                onBleDebug?.invoke("staleGattCallbackIgnored",
                    "addr=${gatt.device.address} callback=services")
                return
            }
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
                val result = traceSection("IC_BLE_READ_ANNOUNCE") {
                    gatt.readCharacteristic(announceChar)
                }
                Log.d(TAG, "readCharacteristic result=$result for ${gatt.device.address}")
                if (!result) {
                    onBleDebug?.invoke("announceReadFail",
                        "addr=${gatt.device.address} reason=enqueue_rejected")
                    gatt.disconnect()
                }
            } else {
                onBleDebug?.invoke("announceReadFail",
                    "addr=${gatt.device.address} reason=characteristic_missing")
                gatt.disconnect()
            }
            // ★ writeDescriptorはonCharacteristicReadのコールバック後に行う
        }

        override fun onCharacteristicRead(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic,
            status: Int
        ) {
            pendingProbes[gatt]?.let { probe ->
                if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                    @Suppress("DEPRECATION")
                    val msg = characteristic.value?.let { MeshMessage.fromBytes(it) }
                    probe.complete(status == BluetoothGatt.GATT_SUCCESS &&
                        msg?.type == MeshMessageType.ANNOUNCE, msg?.srcPubkey)
                    return
                }
            }
            // The worker may have timed out and posted cleanup to the main thread.
            if (validatingConnections.contains(gatt)) return
            if (connectedClients[gatt.device.address] !== gatt) {
                onBleDebug?.invoke("staleGattCallbackIgnored",
                    "addr=${gatt.device.address} callback=read")
                return
            }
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
                    if (!handleAnnounce(msg, gatt.device.address, -80)) return
                }

                // ★ Step 2: Read完了後にNotify登録 (直列化)。CCCD writeの成功callbackを
                // 受けるまではREADYにしない。ここでpeerFoundを出すと直後のメッセージ
                // writeがdescriptor writeと競合し、ERROR_GATT_WRITE_REQUEST_BUSYになる。
                // 成功したreadと同じcharacteristicを使う。UUIDで再検索すると、
                // 重複サービスの先頭（古いインスタンス）へ戻ってしまう。
                val char = characteristic
                if (!gatt.setCharacteristicNotification(char, true)) {
                    onBleDebug?.invoke("descriptorWriteFail",
                        "addr=${gatt.device.address} reason=notification_registration_rejected")
                    gatt.disconnect()
                    return
                }
                val desc = char.getDescriptor(BleUuids.DESCRIPTOR_CCCD)
                if (desc == null) {
                    onBleDebug?.invoke("descriptorWriteFail",
                        "addr=${gatt.device.address} reason=cccd_missing")
                    gatt.disconnect()
                    return
                }
                pendingReadyDescriptors[gatt] = desc

                val enqueued = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                    // Android 13+ 新API
                    gatt.writeDescriptor(
                        desc,
                        BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    ) == BluetoothStatusCodes.SUCCESS
                } else {
                    @Suppress("DEPRECATION")
                    desc.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE
                    gatt.writeDescriptor(desc)
                }
                onBleDebug?.invoke(
                    "descriptorWriteQueued",
                    "addr=${gatt.device.address} accepted=$enqueued"
                )
                emitConnectionMetrics("descriptor_write_queued")
                if (!enqueued) {
                    pendingReadyDescriptors.remove(gatt, desc)
                    onBleDebug?.invoke("descriptorWriteFail",
                        "addr=${gatt.device.address} reason=enqueue_rejected")
                    gatt.disconnect()
                }
            }
        }

        override fun onDescriptorWrite(
            gatt: BluetoothGatt,
            descriptor: BluetoothGattDescriptor,
            status: Int
        ) {
            val address = gatt.device.address
            if (connectedClients[address] !== gatt) {
                pendingReadyDescriptors.remove(gatt)
                onBleDebug?.invoke(
                    "staleGattCallbackIgnored",
                    "addr=$address callback=descriptor status=$status"
                )
                return
            }
            val expected = pendingReadyDescriptors.remove(gatt)
            if (expected !== descriptor || descriptor.uuid != BleUuids.DESCRIPTOR_CCCD) {
                onBleDebug?.invoke(
                    "descriptorWriteIgnored",
                    "addr=$address status=$status expected=${expected != null} uuid=${descriptor.uuid}"
                )
                return
            }
            traceCounter("IC_BLE_SETUP_OPS", pendingReadyDescriptors.size)
            onBleDebug?.invoke("descriptorWrite", "addr=$address status=$status")
            if (status != BluetoothGatt.GATT_SUCCESS) {
                onBleDebug?.invoke("descriptorWriteFail", "addr=$address status=$status")
                gatt.disconnect()
                return
            }

            // announce取得とCCCD設定の両方が完了して、ここで初めて送信可能。
            connectAttempts.remove(address)
            connectFailureStreak.remove(address)
            retryCooldownUntil.remove(address)
            retryScheduledAddresses.remove(address)
            notificationWatches[gatt] = NotificationWatch(android.os.SystemClock.elapsedRealtime())
            finishGattSetup(address, gatt, ready = true)
            startRssiPolling(gatt)
        }

        override fun onCharacteristicChanged(
            gatt: BluetoothGatt,
            characteristic: BluetoothGattCharacteristic
        ) {
            if (connectedClients[gatt.device.address] !== gatt) return
            if (characteristic.uuid == BleUuids.CHAR_ANNOUNCE) {
                notificationWatches[gatt]?.received(android.os.SystemClock.elapsedRealtime())?.let {
                    BackgroundDiagnostics.record(context, "ble_notifications_resumed", "ble", detail = "silentMs=$it")
                }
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
                } else {
                    handleIncomingMessage(msg, gatt.device.address)
                }
            }
        }

        /** The stack forgets notification registrations when the peer's services change. */
        override fun onServiceChanged(gatt: BluetoothGatt) {
            if (connectedClients[gatt.device.address] !== gatt) return
            BackgroundDiagnostics.record(context, "ble_service_changed", "ble",
                detail = "registered=${registerNotifications(gatt)}")
        }

        override fun onReadRemoteRssi(gatt: BluetoothGatt, rssi: Int, status: Int) {
            if (connectedClients[gatt.device.address] !== gatt) return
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
                val address = gatt.device.address
                if (connectedClients[address] === gatt && readyClientAddresses.contains(address)) {
                    if (!validatingConnections.contains(gatt)) {
                        traceSection("IC_BLE_READ_RSSI") { gatt.readRemoteRssi() }
                    }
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
            advertisingState = "started"
            BackgroundDiagnostics.record(context, "ble_advertising", "ble", detail = "state=started engine=$engineId")
            Log.d(TAG, "Advertising started")
            onBleDebug?.invoke("advertiseOk", "")
        }
        override fun onStartFailure(errorCode: Int) {
            val reason = when (errorCode) {
                1 -> "DATA_TOO_LARGE"; 2 -> "TOO_MANY_ADVERTISERS"
                3 -> "ALREADY_STARTED"; 4 -> "INTERNAL_ERROR"; 5 -> "FEATURE_UNSUPPORTED"
                else -> "code=$errorCode"
            }
            advertisingState = "failed:$reason"
            BackgroundDiagnostics.record(context, "ble_advertising", "ble", detail = "state=$advertisingState engine=$engineId")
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
                    if (ownsBleEngine()) {
                        Log.w(TAG, "retrying advertising after failure ($reason)")
                        try { bleAdvertiser?.stopAdvertising(cb) } catch (_: Exception) {}
                        startAdvertising()
                    }
                }, 15_000L)
            }
        }
    }

    private fun startAdvertising() {
        advertisingState = "starting"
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

        val ok = BleRadioGate.run({ bluetoothAdapter.isEnabled }, { bleAdvertiser }, { advertiser ->
            traceSection("IC_BLE_START_ADVERTISING") { advertiser.startAdvertising(settings, data, advertiseCallback) }
        }, { e -> onBleDebug?.invoke("advertiseStartFail", e.javaClass.simpleName) })
        if (!ok) {
            advertisingState = "waiting_radio"
            if (bluetoothAdapter.isEnabled && ownsBleEngine() && !advertiseRetryScheduled) {
                advertiseRetryScheduled = true
                mainHandler.postDelayed({
                    advertiseRetryScheduled = false
                    if (ownsBleEngine() && bluetoothAdapter.isEnabled) startAdvertising()
                }, 15_000L)
            }
        }
    }

    // ============================================================
    // BLEスキャン
    // ★ 修正: 公開鍵判明前にpeerFoundを発火しない
    // ============================================================

    private val scanCallback = object : ScanCallback() {
        override fun onScanResult(callbackType: Int, result: ScanResult) {
            handleScanResult(result)
        }

        override fun onBatchScanResults(results: MutableList<ScanResult>) {
            batchCallbackCount++
            if (results.isEmpty()) emptyBatchCount++
            results.forEach { handleScanResult(it) }
        }

        override fun onScanFailed(errorCode: Int) {
            val reason = scanErrorReason(errorCode)
            BackgroundDiagnostics.record(context, "ble_scan_failed", "ble", detail = "engine=$engineId code=$errorCode window=$scanWindowId")
            Log.e(TAG, "Scan failed: $errorCode ($reason)")
            onScanFailedCallback?.invoke(errorCode, reason)
            when (errorCode) {
                1 -> { // 既存スキャンは動作中なので停止扱いにしない
                    scanActive = true
                    traceCounter("IC_BLE_SCAN_ACTIVE", 1)
                }
                4 -> { /* SCAN_FAILED_FEATURE_UNSUPPORTED: 再試行しても無駄 */
                    scanActive = false
                    traceCounter("IC_BLE_SCAN_ACTIVE", 0)
                    Log.e(TAG, "Scan unsupported on this device — not retrying")
                }
                6 -> {
                    scanActive = false
                    traceCounter("IC_BLE_SCAN_ACTIVE", 0)
                    scheduleScanRecovery(30_000L, "onScanFailed code=6 (throttled)")
                }
                else -> {
                    scanActive = false
                    traceCounter("IC_BLE_SCAN_ACTIVE", 0)
                    scheduleScanRecovery(5_000L, "onScanFailed code=$errorCode")
                }
            }
        }
    }

    private fun handleWakeResults(results: List<ScanResult>) {
        wakeDeliveries++
        wakeResults += results.size
        totalScanResultsSeen += results.size
        val eligible = results.filter {
            it.scanRecord?.serviceUuids?.contains(ParcelUuid(BleUuids.SERVICE)) == true
        }
        val latest = BleWakeBatch.latestByAddress(eligible, { it.device.address }, { it.timestampNanos })
        wakeProcessed += latest.size
        val newest = results.maxOfOrNull { it.timestampNanos }
        wakeNewestResultAgeMs = if (newest == null) -1L else
            ((android.os.SystemClock.elapsedRealtimeNanos() - newest) / 1_000_000L).coerceAtLeast(0L)
        val newestEligibleMs = eligible.maxOfOrNull { it.timestampNanos / 1_000_000L } ?: 0L
        if (BleDiscoveryCandidates.shouldDisableBatching(BleWakeReceiver.reportDelayMs,
                newestEligibleMs, android.os.SystemClock.elapsedRealtime())) {
            // A controller delivering only old evidence cannot support safe discovery.
            // Re-register once without batching, rather than connect to stale addresses.
            BleWakeReceiver.fallbackToImmediateReports(context)
        }
        // The existing handler updates RSSI and only connects new/unresolved idle
        // peers. Coalescing never suppresses results across separate deliveries.
        latest.forEach { handleScanResult(it, countResult = false) }
    }

    private fun handleScanResult(result: ScanResult, countResult: Boolean = true) {
        if (!ownsBleEngine()) return
        lastScanResultAt = System.currentTimeMillis()
        if (countResult) totalScanResultsSeen++
        if (totalScanResultsSeen % 25 == 0) {
            traceCounter("IC_BLE_SCAN_RESULTS", totalScanResultsSeen)
        }

        val device = result.device
        val rssi = result.rssi
        val serviceUuids = result.scanRecord?.serviceUuids ?: return
        if (!serviceUuids.contains(ParcelUuid(BleUuids.SERVICE))) return

        val nowElapsed = android.os.SystemClock.elapsedRealtime()
        val observedElapsed = result.timestampNanos / 1_000_000L
        if (!BleDiscoveryCandidates.isFresh(observedElapsed, nowElapsed)) {
            staleScanResults.incrementAndGet()
            return
        }
        lastActualResultElapsed = maxOf(lastActualResultElapsed, observedElapsed)
        pruneDiscoveryCandidates(nowElapsed)

        val address = device.address
        // Android 6以降、通常アプリは端末自身のBluetooth MACを取得できない。
        // 自己広告はOSが通常返さず、返ってもannounceのpubkey照合で除外する。
        if (address.isNullOrEmpty()) return
        val retiredUntil = retiredAddressUntil[address] ?: 0L
        if (System.currentTimeMillis() < retiredUntil) return
        if (retiredUntil != 0L) retiredAddressUntil.remove(address, retiredUntil)

        val isNew = !peerTable.containsKey(address)
        val peer = synchronized(discoveryCandidates) {
            if (peerTable[address]?.pubkey == null &&
                !discoveryCandidates.observe(address, observedElapsed, nowElapsed)) {
                candidateCapacityDrops++
                return
            }
            peerTable.getOrPut(address) {
                DiscoveredPeer(deviceAddress = address, rssi = rssi)
            }
        }
        peer.rssi = rssi

        // 冷却中に広告を受けるとpeerTableだけ再作成され、冷却終了後もisNew=falseの
        // まま永久に再接続されない既存バグを修正する。未解決かつ完全にidleなら再試行。
        val unresolvedAndIdle = peer.pubkey == null &&
            !connectedClients.containsKey(address) &&
            !connectionReservations.contains(address) &&
            !queuedAddresses.contains(address) &&
            !retryScheduledAddresses.contains(address) &&
            System.currentTimeMillis() >= (retryCooldownUntil[address] ?: 0L)

        if (isNew || unresolvedAndIdle) {
            Log.d(TAG, "BLE peer eligible for identity connection: $address")
            onBleDebug?.invoke("scanResult", "addr=$address rssi=$rssi")
            // peerFoundはhandleAnnounceで公開鍵判明後に発火する。
            connectToDevice(device)
        }
    }

    private fun hasFreshConnectionEvidence(address: String): Boolean {
        if (peerTable[address]?.pubkey != null) return true
        if (discoveryCandidates.canConnect(address, android.os.SystemClock.elapsedRealtime())) return true
        staleConnectSuppressions.incrementAndGet()
        return false
    }

    /** Evict only unresolved, idle discoveries. Never close an active GATT link. */
    private fun pruneDiscoveryCandidates(nowElapsed: Long) {
        synchronized(discoveryCandidates) {
            if (lastCandidatePruneElapsed != 0L && nowElapsed - lastCandidatePruneElapsed < 30_000L) return
            lastCandidatePruneElapsed = nowElapsed
            val protectedAddresses = buildSet {
                addAll(connectedClients.keys)
                addAll(connectingClients.keys)
                addAll(connectionReservations)
                addAll(serverConnectedAddresses)
                addAll(peerTable.filterValues { it.pubkey != null }.keys)
            }
            for (address in discoveryCandidates.prune(nowElapsed, protectedAddresses)) {
                peerTable.remove(address)
                synchronized(connectQueueLock) { connectQueue.removeAll { it.address == address } }
                queuedAddresses.remove(address)
                retryScheduledAddresses.remove(address)
                connectAttempts.remove(address)
                connectFailureStreak.remove(address)
                retryCooldownUntil.remove(address)
                lastRssiEmit.remove(address)
                expiredCandidates++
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

    private fun useWakeScan() {
        if (!ownsBleEngine() || !isRuntimeEnabled(context) || wakeScanMode) return
        scanModeTransitionRunnable?.let { mainHandler.removeCallbacks(it) }
        scanModeTransitionRunnable = null
        scanRecoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        scanRecoveryRunnable = null
        linkLossDiscoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        linkLossDiscoveryRunnable = null
        try {
            BleScanOwnership.startWake({ stopScanning("handoff_to_wake", strict = true) }) {
                wakeScanMode = true
                if (!BleWakeReceiver.registerBackgroundScan(context)) {
                    wakeScanMode = false
                    startScanning(ScanPhase.LOW_POWER, "wake_registration_failed")
                }
            }
            BackgroundDiagnostics.record(context, "ble_scan_handoff", "ble", detail = "wake=$wakeScanMode engine=$engineId")
        } catch (e: Exception) {
            wakeScanMode = false
            BackgroundDiagnostics.record(context, "ble_scan_handoff_failed", "ble", detail = e.javaClass.simpleName)
            // Never add a second scanner if stopping the first one failed.
            if (!scanActive) scheduleScanRecovery(5_000L, "handoff_failed")
        }
    }

    private fun startScanning(phase: ScanPhase, reason: String) {
        if (wakeScanMode || !ownsBleEngine()) return
        if (!bluetoothAdapter.isEnabled) { stopScanning("radio_off"); return }
        // サービスUUIDフィルタは維持し、起動直後だけLOW_LATENCY、その後は
        // Androidに無線のデューティ比を委ねるLOW_POWERへ切り替える。
        val filters = listOf(
            ScanFilter.Builder()
                .setServiceUuid(ParcelUuid(BleUuids.SERVICE))
                .build()
        )
        val scanMode = if (phase == ScanPhase.DISCOVERY_BURST) {
            ScanSettings.SCAN_MODE_LOW_LATENCY
        } else {
            ScanSettings.SCAN_MODE_LOW_POWER
        }
        val reportDelay = if (phase == ScanPhase.LOW_POWER &&
            bluetoothAdapter.isOffloadedScanBatchingSupported) {
            lowPowerReportDelayMs
        } else {
            0L
        }
        val settings = ScanSettings.Builder()
            .setScanMode(scanMode)
            .setReportDelay(reportDelay)
            .build()

        // Wake registration and normal scan start share one lock below.

        if (scanActive) stopScanning("mode_transition")
        scanModeTransitionRunnable?.let { mainHandler.removeCallbacks(it) }
        scanModeTransitionRunnable = null

        lastScanStartAttemptAt = System.currentTimeMillis()
        scanWindowStartedAt = lastScanStartAttemptAt
        scanStartedElapsed = android.os.SystemClock.elapsedRealtime()
        scanReportDelayMs = reportDelay
        scanWindowStartResultCount = totalScanResultsSeen
        scanWindowId++
        scanPhase = phase
        try {
            val ok = BleRadioGate.run({ bluetoothAdapter.isEnabled && ownsBleEngine() }, { bleScanner }, { scanner ->
                traceSection("IC_BLE_START_SCAN") {
                    BleScanOwnership.startNormal(
                        { BleWakeReceiver.unregisterBackgroundScan(context, strict = true) },
                        { scanner.startScan(filters, settings, scanCallback) }
                    )
                }
            }, { e -> onBleDebug?.invoke("scanStartFail", "reason=$reason error=${e.javaClass.simpleName}") })
            if (!ok) {
                scanActive = false; scanPhase = ScanPhase.STOPPED
                scheduleScanRecovery(5_000L, "radio_unavailable")
                return
            }
            scanActive = true
            traceCounter("IC_BLE_SCAN_ACTIVE", 1)
            traceCounter("IC_BLE_SCAN_PHASE", phase.ordinal)
            onBleDebug?.invoke(
                "scanWindowStart",
                "id=$scanWindowId phase=${phase.name} reason=$reason " +
                    "mode=$scanMode reportDelay=${reportDelay}ms"
            )
        } catch (e: Exception) {
            scanActive = false
            scanPhase = ScanPhase.STOPPED
            onBleDebug?.invoke(
                "scanStartFail",
                "reason=$reason error=${e.javaClass.simpleName}:${e.message ?: ""}"
            )
            scheduleScanRecovery(5_000L, "scan_exception")
            return
        }
        BackgroundDiagnostics.record(context, "ble_scan_started", "ble",
            detail = "engine=$engineId window=$scanWindowId phase=$phase reason=$reason reportDelayMs=$reportDelay")
        Log.d(TAG, "Scanning started (phase=$phase reason=$reason)")

        if (phase == ScanPhase.DISCOVERY_BURST) {
            val transition = Runnable {
                if (ownsBleEngine() && scanPhase == ScanPhase.DISCOVERY_BURST) {
                    try {
                        startScanning(ScanPhase.LOW_POWER, "discovery_burst_complete")
                    } catch (e: Exception) {
                        Log.e(TAG, "LOW_POWER scan transition failed", e)
                        scheduleScanRecovery(5_000L, "low_power_transition_failed")
                    }
                }
            }
            scanModeTransitionRunnable = transition
            mainHandler.postDelayed(transition, initialDiscoveryBurstMs)
        }
    }

    private fun stopScanning(reason: String, strict: Boolean = false) {
        if (!scanActive && scanPhase == ScanPhase.STOPPED) return
        if (scanActive) {
            try { bleScanner?.stopScan(scanCallback) } catch (e: Exception) {
                if (strict) throw e
                Log.d(TAG, "stopScanning: stopScan threw (ignoring): ${e.message}")
            }
        }
        val duration = (System.currentTimeMillis() - scanWindowStartedAt).coerceAtLeast(0L)
        val windowResults = (totalScanResultsSeen - scanWindowStartResultCount).coerceAtLeast(0)
        onBleDebug?.invoke(
            "scanWindowStop",
            "id=$scanWindowId phase=${scanPhase.name} reason=$reason " +
                "duration=${duration}ms results=$windowResults"
        )
        BackgroundDiagnostics.record(context, "ble_scan_stopped", "ble",
            detail = "engine=$engineId window=$scanWindowId reason=$reason results=$windowResults")
        scanActive = false
        scanPhase = ScanPhase.STOPPED
        traceCounter("IC_BLE_SCAN_ACTIVE", 0)
        traceCounter("IC_BLE_SCAN_PHASE", ScanPhase.STOPPED.ordinal)
    }

    private fun scheduleScanRecovery(delayMs: Long, reason: String) {
        scanRecoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        scanRecoveryRunnable = null
        if (!ownsBleEngine() || !bluetoothAdapter.isEnabled) return
        val recovery = Runnable {
            scanRecoveryRunnable = null
            if (ownsBleEngine() && bluetoothAdapter.isEnabled) {
                try { restartScanning(reason) }
                catch (e: Exception) {
                    onBleDebug?.invoke("scanRecoveryFailed", e.javaClass.simpleName)
                    scheduleScanRecovery(30_000L, "recovery_exception")
                }
            }
        }
        scanRecoveryRunnable = recovery
        onBleDebug?.invoke("scanRecoveryScheduled", "reason=$reason delay=${delayMs}ms")
        mainHandler.postDelayed(recovery, delayMs)
    }

    /**
     * スキャンを強制的に止めて再登録する。「Bluetoothをオフ/オンし直すと直る」という
     * 定番の民間療法と同じ発想で、スタックの不正状態をクリアする狙い。
     * bitchatのwatchdog実装を参考にしている。
     */
    private fun restartScanning(reason: String) {
        if (wakeScanMode) return
        val now = System.currentTimeMillis()
        if (now - lastScanStartAttemptAt < minScanStartIntervalMs) {
            val delay = minScanStartIntervalMs - (now - lastScanStartAttemptAt)
            Log.d(TAG, "restartScanning: rate limited (reason=$reason), delaying ${delay}ms")
            scheduleScanRecovery(delay, reason)
            return
        }
        scanRestartAttempts++
        Log.w(TAG, "restartScanning: forcing scan restart (reason=$reason, attempt=$scanRestartAttempts)")
        stopScanning("recovery:$reason")
        startScanning(ScanPhase.DISCOVERY_BURST, "recovery:$reason")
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
    // スキャン・接続状態の定期計測。正常時の無条件scan再起動は行わない。
    // ============================================================

    private fun scheduleScanHeartbeat() {
        val runnable = object : Runnable {
            override fun run() {
                if (!ownsBleEngine()) return
                val heartbeatNow = System.currentTimeMillis()
                for ((addr, cooldownDeadline) in retryCooldownUntil) {
                    if (cooldownDeadline <= heartbeatNow) {
                        retryCooldownUntil.remove(addr, cooldownDeadline)
                    }
                }
                for ((addr, retiredDeadline) in retiredAddressUntil) {
                    if (retiredDeadline <= heartbeatNow) {
                        retiredAddressUntil.remove(addr, retiredDeadline)
                    }
                }
                pruneUnknownFailureBudget(heartbeatNow)
                checkNotifications()
                pruneDiscoveryCandidates(android.os.SystemClock.elapsedRealtime())
                val elapsed = System.currentTimeMillis() - lastScanResultAt
                val queued = synchronized(connectQueueLock) { connectQueue.size }
                val windowResults = (totalScanResultsSeen - scanWindowStartResultCount).coerceAtLeast(0)
                traceCounter("IC_BLE_SCAN_RESULTS_WINDOW", windowResults)
                val stateDetail = "connected=${connectedClients.size} " +
                    "ready=${readyClientAddresses.size} connecting=${connectionReservations.size} " +
                    "queued=$queued retryScheduled=${retryScheduledAddresses.size} " +
                    "cooldown=${retryCooldownUntil.size} retired=${retiredAddressUntil.size} " +
                    "physical=${deviceIdToAddress.size} server=${serverConnectedAddresses.size} " +
                    "peers=${peerTable.size} scanActive=$scanActive wakeScan=$wakeScanMode phase=${scanPhase.name} " +
                    "window=$scanWindowId windowResults=$windowResults " +
                    "connectSuppressed=$suppressedConnectAttempts " +
                    "unresolvedCandidates=${discoveryCandidates.size()} expiredCandidates=$expiredCandidates " +
                    "candidateCapacityDrops=$candidateCapacityDrops staleScanResults=$staleScanResults " +
                    "staleConnectSuppressions=$staleConnectSuppressions"
                Log.d(TAG, "scan heartbeat: ${elapsed}ms since last result, total=$totalScanResultsSeen $stateDetail")
                onScanHeartbeat?.invoke(elapsed, totalScanResultsSeen)
                onBleDebug?.invoke("connectionState", stateDetail)
                emitConnectionMetrics("heartbeat")
                // Persist independently of WebView. A missing result is not proof of failure.
                val elapsedNow = android.os.SystemClock.elapsedRealtime()
                if (lastNativeScanSnapshotElapsed == 0L ||
                    elapsedNow - lastNativeScanSnapshotElapsed >= 300_000L) {
                    lastNativeScanSnapshotElapsed = elapsedNow
                    val resultAge = if (lastActualResultElapsed == 0L) -1L else elapsedNow - lastActualResultElapsed
                    BackgroundDiagnostics.record(context, "ble_scan_snapshot", "ble", detail =
                        "engine=$engineId $stateDetail advertising=$advertisingState " +
                        "windowAgeMs=${elapsedNow - scanStartedElapsed} lastActualResultAgeMs=$resultAge " +
                        "batchCallbacks=$batchCallbackCount emptyBatches=$emptyBatchCount " +
                        "reportDelayMs=$scanReportDelayMs wakeReportDelayMs=${BleWakeReceiver.reportDelayMs} " +
                        "wakeDeliveries=$wakeDeliveries wakeResults=$wakeResults wakeProcessed=$wakeProcessed " +
                        "wakeCoalesced=${wakeResults - wakeProcessed} wakeNewestResultAgeMs=$wakeNewestResultAgeMs")
                }

                // フィルタ付きでは「結果0件=相手不在(正常)」。従来の3分ごとの
                // stop/startは開始頻度制限と余計な無線起動を招くため廃止し、
                // onScanFailedまたは明確な停止状態だけを復旧する。
                if (ownsBleEngine() && !wakeScanMode && !scanActive && scanRecoveryRunnable == null) {
                    scheduleScanRecovery(minScanStartIntervalMs, "heartbeat_scan_inactive")
                }

                scanHeartbeatRunnable = this
                mainHandler.postDelayed(this, scanHeartbeatIntervalMs)
            }
        }
        mainHandler.postDelayed(runnable, scanHeartbeatIntervalMs)
    }

    private fun sendAnnounce() {
        if (!announceInFlight.compareAndSet(false, true)) return
        Thread {
            try {
                val bytes = createAnnounceMessage().toBytes()
                serverSubscribers.toList().forEach { sendServerPayload(it, bytes) }
            } finally { announceInFlight.set(false) }
        }.apply { name = "ble-announce"; start() }
    }

    /** Reply on the very connection that delivered an authenticated v4 message.
     * A sleeping peripheral need not establish a second, reverse GATT connection.
     * Called on a worker; notification completion never means application delivery.
     */
    fun sendReplyToAddress(address: String, msg: MeshMessage): Boolean {
        val ok = sendServerPayload(address, msg.toBytes())
        if (!ok) BackgroundDiagnostics.record(context, "ble_reply_failed", "ble", detail =
            "subscribed=${serverSubscribers.contains(address)} timedOut=${failedNotificationAddresses.contains(address)} " +
            "mtu=${serverMtus[address] ?: -1}")
        return ok
    }

    private fun sendServerPayload(address: String, bytes: ByteArray): Boolean = synchronized(serverNotificationLock) {
        if (!serverSubscribers.contains(address) || failedNotificationAddresses.contains(address)) return@synchronized false
        val server = gattServer ?: return@synchronized false
        val char = server.getService(BleUuids.SERVICE)?.getCharacteristic(BleUuids.CHAR_ANNOUNCE)
            ?: return@synchronized false
        val device = try { bluetoothAdapter?.getRemoteDevice(address) } catch (_: Exception) { null }
            ?: return@synchronized false
        val packets = notificationPackets(bytes, serverMtus[address] ?: 23) ?: return@synchronized false
        for (packet in packets) {
            if (gattServer !== server || !serverSubscribers.contains(address)) return@synchronized false
            val pending = PendingGattWrite()
            pendingServerNotifications[address] = pending
            try {
                val queued = if (Build.VERSION.SDK_INT >= 33) {
                    server.notifyCharacteristicChanged(device, char, false, packet) == BluetoothStatusCodes.SUCCESS
                } else {
                    char.value = packet
                    server.notifyCharacteristicChanged(device, char, false)
                }
                if (!queued) return@synchronized false
                if (!pending.completed.await(gattWriteAckTimeoutMs, TimeUnit.MILLISECONDS)) {
                    // Do not let a late callback acknowledge a subsequent packet on this link.
                    failedNotificationAddresses.add(address)
                    return@synchronized false
                }
                if (pending.status != BluetoothGatt.GATT_SUCCESS) return@synchronized false
            } catch (_: Exception) { return@synchronized false }
            finally { pendingServerNotifications.remove(address, pending) }
        }
        true
    }

    // ============================================================
    // メッセージ処理
    // ============================================================

    private fun handleIncomingMessage(msg: MeshMessage, fromAddress: String) {
        if (msg.type == MeshMessageType.MESSAGE && NativeDelivery.receive?.invoke(msg, fromAddress) == true) return
        val isNew = dedup.isNew(msg.msgId)
        if (msg.type == MeshMessageType.MESSAGE) {
            BackgroundDiagnostics.record(context, "native_receive", "ble", msg.msgId,
                "applicationMessageId=${BackgroundDiagnostics.bleApplicationId(msg.payload)} duplicate=${!isNew} forLocal=${msg.dstPubkey == null || msg.dstPubkey == myPubkey} callback=${onMessageReceived != null} engine=$engineId")
        }
        if (!isNew) return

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
                    // WebViewが破棄済みでも失わないよう、bridge通知より先に暗号化済み
                    // ペイロードを永続化する。JSが処理完了を返すまで削除しない。
                    if (msg.type == MeshMessageType.MESSAGE) {
                        try {
                            val inserted = PendingBleInbox.enqueue(context, msg, fromAddress, hopCount)
                            BackgroundDiagnostics.record(context, "pending_inbox_enqueued", "ble", msg.msgId,
                                "inserted=$inserted pending=${PendingBleInbox.count(context)}")
                        } catch (e: Exception) {
                            // 保存できない受信を成功扱いにしない。通知は診断のため出せるが、
                            // JSへのlive配送は維持し、前面中の通信まで止めない。
                            BackgroundDiagnostics.record(context, "pending_inbox_enqueue_failed", "ble", msg.msgId,
                                "errorType=${e.javaClass.simpleName}")
                        }
                    }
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

    private fun handleAnnounce(msg: MeshMessage, fromAddress: String, rssi: Int): Boolean {
        try {
            val payloadJson = org.json.JSONObject(
                String(android.util.Base64.decode(msg.payload, android.util.Base64.DEFAULT))
            )
            val protocolVersion = payloadJson.optInt("v", 0)
            val deviceId = payloadJson.optString("deviceId", "")
            if (protocolVersion != BLE_DISCOVERY_PROTOCOL_VERSION || deviceId.isBlank()) {
                onBleDebug?.invoke("protocolRejected",
                    "addr=$fromAddress got=$protocolVersion required=$BLE_DISCOVERY_PROTOCOL_VERSION deviceId=${deviceId.isNotBlank()}")
                // v4は安定deviceIdを接続一意性の根拠にするため、旧アナウンスを
                // 混在させると多重GATT問題が再発する。全端末同時更新を必須とする。
                retireManagedAddress(fromAddress, "incompatible_protocol", notifyLost = true)
                return false
            }
            // pubkeyはMeshMessage.srcPubkeyに既に存在する。payloadへ重複させないことで、
            // deviceId追加後もannounceサイズをv3以下に保つ。
            val pubkey = msg.srcPubkey
            if (pubkey.isBlank()) return false
            val handle = payloadJson.optString("handle", "")
            val displayName = payloadJson.optString("displayName", "")

            // 同一アカウントでもアドレスマッピングは登録する（デバイス間同期のため）
            // ただし onPeerFound は発火しない（自分を近くのユーザーに表示しない）
            val isSelfDevice = (pubkey == myPubkey)

            val hopCount = maxHops - msg.ttl
            val isRelayed = hopCount > 0

            // GATTサーバー側で受けたannounceの送信元アドレスは「こちらから書ける
            // client GATT」ではない。これをpubkey→送信先へ登録すると、受信はできる
            // のにACKだけ死んだアドレスへ送る非対称障害になる。送信経路として公開
            // するのは、こちらのclient registryに存在するアドレスだけ。
            val outboundRoutable = connectedClients.containsKey(fromAddress)
            if (!outboundRoutable) {
                onBleDebug?.invoke(
                    "inboundIdentityObserved",
                    "addr=$fromAddress pubkey=${pubkey.take(12)} device=${deviceId.take(8)} routePublished=false"
                )
                return true
            }

            // 物理端末とアドレスの一意性を保証できるのは直接announceだけ。
            // リレーannounceのfromAddressは次ホップなのでdeviceIdへ結び付けない。
            if (!isRelayed) {
                val oldAddress = deviceIdToAddress.put(deviceId, fromAddress)
                if (oldAddress != null && oldAddress != fromAddress) {
                    onBleDebug?.invoke("addressRotated",
                        "device=${deviceId.take(8)} old=$oldAddress new=$fromAddress")
                    retireManagedAddress(oldAddress, "device_address_rotated", notifyLost = true)
                    // retireManagedAddressは旧deviceId mappingだけを条件付きで消すため、
                    // 新アドレスのmappingを再確認しておく。
                    deviceIdToAddress[deviceId] = fromAddress
                }

                val previousDeviceId = addressToDeviceId.put(fromAddress, deviceId)
                if (previousDeviceId != null && previousDeviceId != deviceId) {
                    deviceIdToAddress.remove(previousDeviceId, fromAddress)
                    onBleDebug?.invoke("addressReassigned",
                        "addr=$fromAddress oldDevice=${previousDeviceId.take(8)} newDevice=${deviceId.take(8)}")
                }

                val previousPubkey = addressToPubkey.put(fromAddress, pubkey)
                if (previousPubkey != null && previousPubkey != pubkey) {
                    pubkeyToAddresses[previousPubkey]?.let { addresses ->
                        addresses.remove(fromAddress)
                        if (addresses.isEmpty()) pubkeyToAddresses.remove(previousPubkey, addresses)
                    }
                }
            }

            val peer = synchronized(discoveryCandidates) {
                discoveryCandidates.remove(fromAddress)
                retryScheduledAddresses.remove(fromAddress)
                peerTable.getOrPut(fromAddress) {
                    DiscoveredPeer(deviceAddress = fromAddress)
                }.apply {
                    this.pubkey = pubkey
                    this.handle = handle
                    this.displayName = displayName
                    this.rssi = rssi
                    this.reachability = if (isRelayed) "relayed" else "direct"
                }
            }
            pubkeyToAddresses.computeIfAbsent(pubkey) {
                ConcurrentHashMap.newKeySet<String>()
            }.add(fromAddress)

            Log.d(TAG, "Peer announced: handle=$handle pubkey=${pubkey.take(16)}... " +
                "device=${deviceId.take(8)} self=$isSelfDevice relayed=$isRelayed")
            onBleDebug?.invoke("identityBound",
                "addr=$fromAddress device=${deviceId.take(8)} pubkey=${pubkey.take(12)} relayed=$isRelayed")
            if (!isSelfDevice && !readyClientAddresses.contains(fromAddress)) {
                onBleDebug?.invoke(
                    "identityAwaitingReady",
                    "addr=$fromAddress pubkey=${pubkey.take(12)}"
                )
            } else if (!isSelfDevice) {
                onPeerFound?.invoke(peer)
            }
            emitConnectionMetrics("announce_bound")
            return true
        } catch (e: Exception) {
            Log.e(TAG, "Failed to parse announce: ${e.message}")
            onBleDebug?.invoke("announceParseFail",
                "addr=$fromAddress error=${e.javaClass.simpleName}:${e.message ?: ""}")
            return false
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
            Trace.beginSection("IC_BLE_GATT_WRITE")
            val pending = PendingGattWrite()
            pendingGattWrites[gatt] = pending
            traceCounter("IC_BLE_PENDING_WRITES", pendingGattWrites.size)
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
            } finally {
                traceCounter("IC_BLE_PENDING_WRITES", pendingGattWrites.size)
                Trace.endSection()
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
        if (!readyClientAddresses.contains(deviceAddress)) {
            onBleDebug?.invoke("writeDeferred", "addr=$deviceAddress reason=gatt_not_ready")
            return false
        }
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
            resetManagedConnection(deviceAddress, "write_failed")
            // 同じMACへ即再接続すると、ランダムアドレス更新済み端末に対して
            // 失敗を繰り返す。送信経路から外し、広告を再探索して新しいMACを得る。
            removeAddressFromRouting(deviceAddress, notifyLost = true)
            connectAttempts.remove(deviceAddress)
            scheduleLinkLossDiscoveryBurst("write_failed")
        }
        return ok
    }

    /** Whether the Bluetooth radio is on; the transport policy alone does not say so. */
    fun radioOn(): Boolean = bluetoothAdapter.isEnabled

    fun sendToPubkey(dstPubkey: String, msg: MeshMessage): Boolean {
        val addresses = pubkeyToAddresses[dstPubkey]
            ?.filter { readyClientAddresses.contains(it) }
            ?: return false
        var anyOk = false
        for (addr in addresses) {
            if (sendToAddress(addr, msg)) anyOk = true
        }
        return anyOk
    }

    /** pubkeyに対応する全デバイスアドレスを返す（JS側からの多対1送信用） */
    fun getAllAddressesForPubkey(pubkey: String): List<String> {
        return pubkeyToAddresses[pubkey]
            ?.filter { readyClientAddresses.contains(it) }
            ?: emptyList()
    }

    fun broadcast(msg: MeshMessage) {
        if (!dedup.isNew(msg.msgId)) return
        val bytes = msg.toBytes()
        connectedClients.forEach { (_, gatt) -> writeMessageToGatt(gatt, bytes) }
    }

    fun getConnectedPeersSortedByDistance(): List<DiscoveredPeer> {
        return peerTable.values
            .filter { readyClientAddresses.contains(it.deviceAddress) &&
                connectedClients[it.deviceAddress]?.let { gatt -> !validatingConnections.contains(gatt) } == true }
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
