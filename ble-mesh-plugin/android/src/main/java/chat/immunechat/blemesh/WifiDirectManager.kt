package chat.immunechat.blemesh

import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.NetworkInfo
import android.net.wifi.p2p.*
import android.os.Build
import android.util.Log
import kotlinx.coroutines.*
import java.io.*
import android.util.Base64
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import android.net.wifi.p2p.nsd.WifiP2pDnsSdServiceInfo
import android.net.wifi.p2p.nsd.WifiP2pDnsSdServiceRequest

private const val TAG = "WifiDirectManager"
private const val WD_PORT = 9741
private const val DNS_SD_SERVICE_TYPE = "_immunechat._tcp."
private const val DNS_SD_INSTANCE    = "immunechat"
private const val SOCKET_TIMEOUT_MS = 8000
private const val MAX_MSG_BYTES = 50 * 1024 * 1024  // 50MB（ファイル転送対応）

/**
 * WifiDirectManager
 *
 * BLE で発見したピアと WiFi Direct P2P 接続を確立し、
 * TCP ソケット経由で高帯域（最大250Mbps）のメッセージ送受信を行う。
 *
 * ─ フロー ─
 * 1. [呼び出し元] BLE でピア発見 → wdAddr（WiFi Direct MAC）が届く
 * 2. connect(wdAddr) → Android WifiP2pManager で接続要求
 * 3. WIFI_P2P_CONNECTION_CHANGED_ACTION → GO/クライアント役割決定
 *    - GroupOwner (GO): ServerSocket を開いて待機
 *    - Client      : GO の IP (192.168.49.1) に TCP 接続
 * 4. 接続後は sendMessage() / onMessageReceived で双方向通信
 * 5. メッセージは length(4byte) + JSON の framing
 *    → BLE と同じ MeshMessage フォーマット（暗号化は TS 側で実施済み）
 */
@SuppressLint("MissingPermission")
class WifiDirectManager(private val context: Context) {

    // ── コールバック ──────────────────────────────────────────────
    /** ピアの WiFi Direct MAC アドレスが判明したとき (BLE→JS通知用) */
    var onOwnWdAddressReady: ((String) -> Unit)? = null
    var onP2pStateChanged: ((Boolean) -> Unit)? = null
    /** Kotlin内部の診断情報をJSデバッグログに流す汎用コールバック */
    var onDiagnostic: ((tag: String, msg: String) -> Unit)? = null
    /** 接続確立 */
    var onPeerConnected: ((peerPubkey: String, isGroupOwner: Boolean) -> Unit)? = null
    /** 接続切断 */
    var onPeerDisconnected: ((peerPubkey: String) -> Unit)? = null
    /** メッセージ受信 */
    var onMessageReceived: ((msg: MeshMessage, fromPubkey: String) -> Unit)? = null

    // ── 内部状態 ─────────────────────────────────────────────────
    private val wifiP2pManager: WifiP2pManager =
        context.getSystemService(Context.WIFI_P2P_SERVICE) as WifiP2pManager
    private lateinit var channel: WifiP2pManager.Channel

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    private var serverSocket: ServerSocket? = null
    private val activeSockets = ConcurrentHashMap<String, Socket>()  // pubkey → Socket
    private val running = AtomicBoolean(false)
    /** DNS-SD discoverServices実行中フラグ（並走防止） */
    private val isServiceDiscovering = AtomicBoolean(false)
    /** ピアごとの最終DNS-SD試行時刻（ms）- 30秒以内の再試行を抑制 */
    private val lastDiscoverAttemptMs = ConcurrentHashMap<String, Long>()

    // wdAddr → pubkey のマッピング（BLE 側が connect() 時に渡す）
    private val wdAddrToPubkey = ConcurrentHashMap<String, String>()
    // 自分の WiFi Direct MAC（取得済みなら外部から参照可能）
    var myWdAddress: String? = null
    // 自分の Nostr 公開鍵（ハンドシェイク送信用）
    var myPubkey: String = ""

    // ── BroadcastReceiver ────────────────────────────────────────
    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(ctx: Context, intent: Intent) {
            when (intent.action) {

                WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION -> {
                    val state = intent.getIntExtra(WifiP2pManager.EXTRA_WIFI_STATE, -1)
                    val enabled = state == WifiP2pManager.WIFI_P2P_STATE_ENABLED
                    val msg = "WiFi P2P state: ${if (enabled) "ENABLED" else "DISABLED (code=$state)"}"
                    Log.i(TAG, msg)
                    onDiagnostic?.invoke("WD", msg)
                    onP2pStateChanged?.invoke(enabled)
                    if (enabled && myWdAddress == null) {
                        requestOwnAddress()
                    }
                }

                WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION -> {
                    val msg = "PEERS_CHANGED — discoverServices 中にピア変化"
                    Log.i(TAG, msg)
                    onDiagnostic?.invoke("WD", msg)
                }

                WifiP2pManager.WIFI_P2P_DISCOVERY_CHANGED_ACTION -> {
                    val started = intent.getIntExtra(WifiP2pManager.EXTRA_DISCOVERY_STATE, -1) ==
                        WifiP2pManager.WIFI_P2P_DISCOVERY_STARTED
                    val msg = "P2P discovery: ${if (started) "STARTED" else "STOPPED"}"
                    Log.i(TAG, msg)
                    onDiagnostic?.invoke("WD", msg)
                }

                WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION -> {
                    val networkInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        intent.getParcelableExtra(WifiP2pManager.EXTRA_NETWORK_INFO, NetworkInfo::class.java)
                    } else {
                        @Suppress("DEPRECATION")
                        intent.getParcelableExtra(WifiP2pManager.EXTRA_NETWORK_INFO)
                    }
                    if (networkInfo?.isConnected == true) {
                        onConnected()
                    } else {
                        onDisconnected()
                    }
                }

                WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION -> {
                    val device = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                        intent.getParcelableExtra(WifiP2pManager.EXTRA_WIFI_P2P_DEVICE, WifiP2pDevice::class.java)
                    } else {
                        @Suppress("DEPRECATION")
                        intent.getParcelableExtra(WifiP2pManager.EXTRA_WIFI_P2P_DEVICE)
                    }
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        requestOwnAddress()
                    } else {
                        device?.deviceAddress?.let {
                            myWdAddress = it
                            Log.d(TAG, "My WD address: $it")
                            onOwnWdAddressReady?.invoke(it)
                        }
                    }
                }
            }
        }
    }

    // ── 初期化・終了 ─────────────────────────────────────────────

    fun initialize() {
        channel = wifiP2pManager.initialize(context, context.mainLooper) {
            Log.w(TAG, "WiFi P2P channel disconnected")
        }
        val intentFilter = IntentFilter().apply {
            addAction(WifiP2pManager.WIFI_P2P_STATE_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_CONNECTION_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_THIS_DEVICE_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_PEERS_CHANGED_ACTION)
            addAction(WifiP2pManager.WIFI_P2P_DISCOVERY_CHANGED_ACTION)
        }
        // Android 14 (API 34) 以降は RECEIVER_NOT_EXPORTED or RECEIVER_EXPORTED が必須。
        // WiFi P2P のシステムブロードキャストは外部アプリから送られるわけではないので NOT_EXPORTED で OK。
        // フラグなしだとブロードキャストが届かず P2P 状態変化が全てサイレントに無視される。
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) { // API 34
            context.registerReceiver(receiver, intentFilter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            context.registerReceiver(receiver, intentFilter)
        }
        running.set(true)
        Log.i(TAG, "WifiDirectManager initialized — DNS-SD mode (Android 10+ MAC privacy)")
        // Android 10以降は requestDeviceInfo() が 02:00:00:00:00:00 を返すため
        // 自分のMAC取得を試みない。DNS-SDで相手のMACを検索する方式を使う。
        // registerLocalService() は BleMeshService.initialize() から pubkey付きで呼ばれる。
    }

    fun shutdown() {
        running.set(false)
        scope.cancel()
        serverSocket?.runCatching { close() }
        activeSockets.values.forEach { it.runCatching { close() } }
        activeSockets.clear()
        try { context.unregisterReceiver(receiver) } catch (_: Exception) {}
        wifiP2pManager.removeGroup(channel, null)
        Log.i(TAG, "WifiDirectManager shutdown")
    }

    // ── 自分のWiFi Direct MACアドレス取得（Android 10+では使用不可）──────
    // Android 10以降 requestDeviceInfo() は常に 02:00:00:00:00:00 を返す（プライバシー保護）。
    // そのため自分のMAC取得は諦め、DNS-SDサービス検索で相手のMACを得る方式に変更。
    // このメソッドはAPI 29未満の後方互換のためのみ残す。
    fun requestOwnAddress() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            // API 28以下のみ: THIS_DEVICE_CHANGED_ACTION で取得済みなら即返す
            myWdAddress?.let { onOwnWdAddressReady?.invoke(it) }
        }
        // Android 10以降: DNS-SD経由でのみピアのMACを得るため何もしない
    }
    // ── DNS-SD サービス登録・検索 ──────────────────────────────────
    //
    // Android 10以降 requestDeviceInfo() は常に 02:00:00:00:00:00 を返すため
    // 自分のWiFi Direct MACアドレスを知ることができない。
    // 代わりにDNS-SDでpubkeyを含むサービスを登録し、
    // 接続したい相手がそのサービスを検索してMACアドレスを得る。

    fun registerLocalService(pubkey: String) {
        val record = mapOf("pubkey" to pubkey, "v" to "1")
        val serviceInfo = WifiP2pDnsSdServiceInfo.newInstance(
            DNS_SD_INSTANCE, DNS_SD_SERVICE_TYPE, record)
        wifiP2pManager.addLocalService(channel, serviceInfo,
            object : WifiP2pManager.ActionListener {
                override fun onSuccess() {
                    val msg = "DNS-SD サービス登録成功 pubkey=${pubkey.take(16)}"
                    Log.i(TAG, msg); onDiagnostic?.invoke("WD", msg)
                    wifiP2pManager.discoverPeers(channel,
                        object : WifiP2pManager.ActionListener {
                            override fun onSuccess() { Log.i(TAG, "discoverPeers after DNS-SD register: OK") }
                            override fun onFailure(r: Int) { Log.w(TAG, "discoverPeers after DNS-SD register: reason=$r") }
                        })
                }
                override fun onFailure(reason: Int) {
                    val msg = "DNS-SD サービス登録失敗 reason=$reason"
                    Log.w(TAG, msg); onDiagnostic?.invoke("WD", msg)
                }
            })
    }

    fun discoverAndConnect(peerPubkey: String) {
        val diag: (String) -> Unit = { msg -> Log.i(TAG, msg); onDiagnostic?.invoke("WD", msg) }

        // 30秒以内に同じピアへ試行済みならスキップ
        val lastAttempt = lastDiscoverAttemptMs[peerPubkey] ?: 0L
        if (System.currentTimeMillis() - lastAttempt < 30_000) {
            diag("DNS-SD 試行スキップ (30秒デバウンス): peerPubkey=${peerPubkey.take(16)}")
            return
        }
        lastDiscoverAttemptMs[peerPubkey] = System.currentTimeMillis()

        // 既にdiscoverServices実行中なら並走させない
        if (!isServiceDiscovering.compareAndSet(false, true)) {
            diag("DNS-SD 試行スキップ (discoverServices実行中)")
            return
        }

        diag("DNS-SD 検索開始: peerPubkey=${peerPubkey.take(16)}")

        val txtListener = WifiP2pManager.DnsSdTxtRecordListener { _, txtMap, device ->
            val foundPubkey = txtMap["pubkey"] ?: return@DnsSdTxtRecordListener
            diag("DNS-SD TXT発見: pubkey=${foundPubkey.take(16)} mac=${device.deviceAddress}")
            if (foundPubkey == peerPubkey) {
                diag("ピアWD MAC確定: ${device.deviceAddress} — connect() 開始")
                isServiceDiscovering.set(false)
                connect(device.deviceAddress, peerPubkey)
            }
        }
        val svcListener = WifiP2pManager.DnsSdServiceResponseListener { _, _, _ -> }
        wifiP2pManager.setDnsSdResponseListeners(channel, svcListener, txtListener)

        // 前回のリクエストをクリアしてから新規追加（累積防止）
        wifiP2pManager.clearServiceRequests(channel, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                val req = WifiP2pDnsSdServiceRequest.newInstance()
                wifiP2pManager.addServiceRequest(channel, req,
                    object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            // discoverServices はピア探索を内包するので discoverPeers() は不要
                            wifiP2pManager.discoverServices(channel,
                                object : WifiP2pManager.ActionListener {
                                    override fun onSuccess() { diag("discoverServices 開始") }
                                    override fun onFailure(r: Int) {
                                        diag("discoverServices 失敗 reason=$r")
                                        isServiceDiscovering.set(false)
                                    }
                                })
                        }
                        override fun onFailure(r: Int) {
                            diag("addServiceRequest 失敗 reason=$r")
                            isServiceDiscovering.set(false)
                        }
                    })
            }
            override fun onFailure(r: Int) {
                diag("clearServiceRequests 失敗 reason=$r — そのまま追加を試みる")
                val req = WifiP2pDnsSdServiceRequest.newInstance()
                wifiP2pManager.addServiceRequest(channel, req,
                    object : WifiP2pManager.ActionListener {
                        override fun onSuccess() {
                            wifiP2pManager.discoverServices(channel,
                                object : WifiP2pManager.ActionListener {
                                    override fun onSuccess() { diag("discoverServices 開始 (fallback)") }
                                    override fun onFailure(r2: Int) {
                                        diag("discoverServices 失敗 reason=$r2 (fallback)")
                                        isServiceDiscovering.set(false)
                                    }
                                })
                        }
                        override fun onFailure(r2: Int) {
                            diag("addServiceRequest 失敗 reason=$r2 (fallback)")
                            isServiceDiscovering.set(false)
                        }
                    })
            }
        })

        // 10秒後にフラグをリセット（TXTリスナーが発火しなかった場合のフォールバック）
        scope.launch {
            delay(45_000)
            if (isServiceDiscovering.compareAndSet(true, false)) {
                val msg = "discoverServices タイムアウト (45s) — 30秒後にリトライ"
                Log.w(TAG, msg); onDiagnostic?.invoke("WD", msg)
                // 30秒後にデバウンスをリセットして自動リトライ
                delay(30_000)
                lastDiscoverAttemptMs.remove(peerPubkey)
                diag("DNS-SD 自動リトライ: peerPubkey=${peerPubkey.take(16)}")
                discoverAndConnect(peerPubkey)
            }
        }
    }

    // ── ピアへの接続要求 ─────────────────────────────────────────

    /**
     * BLE 経由で受け取った WiFi Direct MAC アドレスに接続する。
     * @param wdAddress  相手の WiFi Direct MAC (例: "AA:BB:CC:DD:EE:FF")
     * @param peerPubkey 相手の Nostr 公開鍵（ルーティング用）
     */
    fun connect(wdAddress: String, peerPubkey: String) {
        wdAddrToPubkey[wdAddress] = peerPubkey
        val config = WifiP2pConfig().apply { deviceAddress = wdAddress }
        wifiP2pManager.connect(channel, config, object : WifiP2pManager.ActionListener {
            override fun onSuccess() {
                Log.i(TAG, "WD connect initiated → $wdAddress (${peerPubkey.take(16)})")
            }
            override fun onFailure(reason: Int) {
                Log.w(TAG, "WD connect failed: reason=$reason addr=$wdAddress")
            }
        })
    }

    fun disconnect(peerPubkey: String) {
        activeSockets[peerPubkey]?.runCatching { close() }
        activeSockets.remove(peerPubkey)
        wifiP2pManager.removeGroup(channel, null)
    }

    // ── 接続確立後の処理 ─────────────────────────────────────────

    private fun onConnected() {
        wifiP2pManager.requestConnectionInfo(channel) { info ->
            if (info == null) return@requestConnectionInfo
            Log.i(TAG, "WD connected: GO=${info.isGroupOwner} ownerAddr=${info.groupOwnerAddress?.hostAddress}")

            if (info.isGroupOwner) {
                // GO: ServerSocket で待機
                scope.launch { startServer() }
            } else {
                // クライアント: GO (192.168.49.1) に接続
                val goAddr = info.groupOwnerAddress?.hostAddress ?: "192.168.49.1"
                scope.launch { connectToServer(goAddr) }
            }
        }
    }

    private fun onDisconnected() {
        Log.i(TAG, "WD disconnected")
        activeSockets.forEach { (pubkey, _) -> onPeerDisconnected?.invoke(pubkey) }
        activeSockets.clear()
        serverSocket?.runCatching { close() }
        serverSocket = null
    }

    // ── TCP サーバー（GroupOwner側） ──────────────────────────────

    private suspend fun startServer() = withContext(Dispatchers.IO) {
        try {
            val ss = ServerSocket(WD_PORT).also { serverSocket = it }
            Log.i(TAG, "WD server listening on :$WD_PORT")
            while (running.get() && !ss.isClosed) {
                val socket = runCatching { ss.accept() }.getOrNull() ?: break
                Log.i(TAG, "WD client connected: ${socket.inetAddress.hostAddress}")
                scope.launch { handleSocket(socket, fromClient = true) }
            }
        } catch (e: Exception) {
            if (running.get()) Log.w(TAG, "WD server error: ${e.message}")
        }
    }

    // ── TCP クライアント（非GO側） ────────────────────────────────

    private suspend fun connectToServer(goAddr: String) = withContext(Dispatchers.IO) {
        var attempt = 0
        while (running.get() && attempt < 5) {
            attempt++
            try {
                val socket = Socket()
                socket.connect(InetSocketAddress(goAddr, WD_PORT), SOCKET_TIMEOUT_MS)
                Log.i(TAG, "WD connected to server $goAddr:$WD_PORT")
                handleSocket(socket, fromClient = false)
                return@withContext
            } catch (e: Exception) {
                Log.w(TAG, "WD connect attempt $attempt failed: ${e.message}")
                delay(1000L * attempt)
            }
        }
        Log.e(TAG, "WD: failed to connect to GO after $attempt attempts")
    }

    // ── ソケット読み書き ─────────────────────────────────────────

    /**
     * ソケットの読み書きループ。
     * フレーミング: [4byte BigEndian length][JSON bytes]
     *
     * ハンドシェイク順序:
     *   1. 自分の pubkey を送信 (write)
     *   2. 相手の pubkey を受信 (read)
     * 両端が同じ順序で write → read するためデッドロックしない
     * (pubkey は 64byte 以下なのでソケットバッファに収まる)
     */
    private suspend fun handleSocket(socket: Socket, fromClient: Boolean) =
        withContext(Dispatchers.IO) {
            val out = DataOutputStream(BufferedOutputStream(socket.getOutputStream()))
            val input = DataInputStream(BufferedInputStream(socket.getInputStream()))

            // ── ハンドシェイク: まず自分の pubkey を送る ──
            val myPubkeyBytes = myPubkey.toByteArray(Charsets.UTF_8)
            runCatching {
                out.writeInt(myPubkeyBytes.size)
                out.write(myPubkeyBytes)
                out.flush()
            }.onFailure { e ->
                Log.w(TAG, "WD handshake send failed: ${e.message}")
                socket.close(); return@withContext
            }

            // ── ハンドシェイク: 相手の pubkey を読む ──
            val pubkeyLen = runCatching { input.readInt() }.getOrNull() ?: run {
                Log.w(TAG, "WD handshake read: EOF on pubkey length")
                socket.close(); return@withContext
            }
            if (pubkeyLen !in 1..128) {
                Log.w(TAG, "WD handshake: invalid pubkeyLen=$pubkeyLen")
                socket.close(); return@withContext
            }
            val pubkeyBytes = ByteArray(pubkeyLen)
            input.readFully(pubkeyBytes)
            val peerPubkey = String(pubkeyBytes, Charsets.UTF_8)
            Log.i(TAG, "WD handshake OK: peerPubkey=${peerPubkey.take(16)}")

            activeSockets[peerPubkey] = socket
            onPeerConnected?.invoke(peerPubkey, fromClient.not())

            try {
                while (running.get() && !socket.isClosed) {
                    val msgLen = input.readInt()
                    if (msgLen <= 0 || msgLen > MAX_MSG_BYTES) break
                    val msgBytes = ByteArray(msgLen)
                    input.readFully(msgBytes)
                    // FILE_META/FILE_CHUNKは専用ハンドラで処理
                    val rawStr = msgBytes.toString(Charsets.UTF_8)
                    val msgType = runCatching {
                        org.json.JSONObject(rawStr).optString("type")
                    }.getOrNull() ?: ""
                    if (msgType == "file_meta" || msgType == "file_chunk") {
                        val json = org.json.JSONObject(rawStr)
                        handleFileMessage(json)
                    } else {
                        val msg = MeshMessage.fromBytes(msgBytes)
                        if (msg != null) {
                            Log.d(TAG, "WD recv: type=${msg.type} from=${peerPubkey.take(16)}")
                            onMessageReceived?.invoke(msg, peerPubkey)
                        }
                    }
                }
            } catch (e: EOFException) {
                Log.d(TAG, "WD socket EOF: ${peerPubkey.take(16)}")
            } catch (e: Exception) {
                if (running.get()) Log.w(TAG, "WD read error: ${e.message}")
            } finally {
                activeSockets.remove(peerPubkey)
                socket.runCatching { close() }
                onPeerDisconnected?.invoke(peerPubkey)
                Log.i(TAG, "WD socket closed: ${peerPubkey.take(16)}")
            }
        }

    // ── メッセージ送信 ───────────────────────────────────────────

    /**
     * 確立済みの WiFi Direct ソケットにメッセージを送信する。
     * @return 送信成功なら true
     */
    fun sendMessage(dstPubkey: String, msg: MeshMessage): Boolean {
        val socket = activeSockets[dstPubkey] ?: run {
            Log.w(TAG, "WD sendMessage: no socket for ${dstPubkey.take(16)}")
            return false
        }
        return try {
            val bytes = msg.toBytes()
            val out = DataOutputStream(socket.getOutputStream())
            out.writeInt(bytes.size)
            out.write(bytes)
            out.flush()
            Log.d(TAG, "WD sent: type=${msg.type} to=${dstPubkey.take(16)} size=${bytes.size}B")
            true
        } catch (e: Exception) {
            Log.w(TAG, "WD sendMessage failed: ${e.message}")
            activeSockets.remove(dstPubkey)
            false
        }
    }

    // ── ファイル送受信 ──────────────────────────────────────────

    /** 進捗コールバック: (transferId, sentBytes, totalBytes) */
    var onFileSendProgress: ((String, Long, Long) -> Unit)? = null
    /** ファイル受信完了コールバック: (transferId, fileName, mimeType, base64Data) */
    var onFileReceived: ((String, String, String, String) -> Unit)? = null

    // 受信中ファイルのバッファ: transferId → (fileName, mimeType, totalSize, chunks)
    private val receiveBuffers = ConcurrentHashMap<String, FileReceiveBuffer>()

    private data class FileReceiveBuffer(
        val fileName: String,
        val mimeType: String,
        val totalSize: Long,
        val totalChunks: Int,
        val chunks: ConcurrentHashMap<Int, ByteArray> = ConcurrentHashMap()
    )

    private val CHUNK_SIZE = 256 * 1024  // 256KB per chunk

    /**
     * ファイルをチャンク分割してWiFi Direct TCP経由で送信する。
     * @param dstPubkey 送信先の公開鍵
     * @param transferId 転送ID（進捗追跡用）
     * @param fileName ファイル名
     * @param mimeType MIMEタイプ
     * @param data ファイルデータ
     */
    fun sendFile(dstPubkey: String, transferId: String, fileName: String, mimeType: String, data: ByteArray): Boolean {
        val socket = activeSockets[dstPubkey] ?: run {
            Log.w(TAG, "WD sendFile: no socket for ${dstPubkey.take(16)}")
            return false
        }
        return try {
            val totalChunks = (data.size + CHUNK_SIZE - 1) / CHUNK_SIZE
            val out = DataOutputStream(socket.getOutputStream())

            // FILE_META 送信
            val metaJson = org.json.JSONObject().apply {
                put("type", "file_meta")
                put("transferId", transferId)
                put("fileName", fileName)
                put("mimeType", mimeType)
                put("totalSize", data.size.toLong())
                put("totalChunks", totalChunks)
                put("srcPubkey", "")
                put("msgId", transferId)
                put("ttl", 1)
            }
            val metaBytes = metaJson.toString().toByteArray(Charsets.UTF_8)
            out.writeInt(metaBytes.size); out.write(metaBytes); out.flush()

            // チャンク送信
            var offset = 0
            var chunkIndex = 0
            while (offset < data.size) {
                val chunkData = data.copyOfRange(offset, minOf(offset + CHUNK_SIZE, data.size))
                val chunkJson = org.json.JSONObject().apply {
                    put("type", "file_chunk")
                    put("transferId", transferId)
                    put("chunkIndex", chunkIndex)
                    put("totalChunks", totalChunks)
                    put("data", Base64.encodeToString(chunkData, Base64.NO_WRAP))
                    put("srcPubkey", "")
                    put("msgId", "$transferId-$chunkIndex")
                    put("ttl", 1)
                }
                val chunkBytes = chunkJson.toString().toByteArray(Charsets.UTF_8)
                out.writeInt(chunkBytes.size); out.write(chunkBytes); out.flush()

                offset += chunkData.size
                chunkIndex++
                onFileSendProgress?.invoke(transferId, offset.toLong(), data.size.toLong())
            }
            Log.i(TAG, "WD sendFile done: $fileName (${data.size}B, $totalChunks chunks) to ${dstPubkey.take(16)}")
            true
        } catch (e: Exception) {
            Log.w(TAG, "WD sendFile failed: ${e.message}")
            false
        }
    }

    /** FILE_META / FILE_CHUNK メッセージを処理してバッファに格納 */
    private fun handleFileMessage(json: org.json.JSONObject) {
        when (json.optString("type")) {
            "file_meta" -> {
                val transferId = json.getString("transferId")
                receiveBuffers[transferId] = FileReceiveBuffer(
                    fileName = json.getString("fileName"),
                    mimeType = json.getString("mimeType"),
                    totalSize = json.getLong("totalSize"),
                    totalChunks = json.getInt("totalChunks")
                )
                Log.i(TAG, "WD file_meta: $transferId ${json.getString("fileName")} (${json.getLong("totalSize")}B)")
            }
            "file_chunk" -> {
                val transferId = json.getString("transferId")
                val buf = receiveBuffers[transferId] ?: return
                val chunkIndex = json.getInt("chunkIndex")
                val chunkData = Base64.decode(json.getString("data"), Base64.NO_WRAP)
                buf.chunks[chunkIndex] = chunkData

                if (buf.chunks.size == buf.totalChunks) {
                    // 全チャンク受信完了 → 結合してコールバック
                    val combined = ByteArray(buf.totalSize.toInt())
                    var pos = 0
                    for (i in 0 until buf.totalChunks) {
                        val chunk = buf.chunks[i] ?: return
                        System.arraycopy(chunk, 0, combined, pos, chunk.size)
                        pos += chunk.size
                    }
                    val base64 = Base64.encodeToString(combined, Base64.NO_WRAP)
                    receiveBuffers.remove(transferId)
                    Log.i(TAG, "WD file complete: ${buf.fileName} (${combined.size}B)")
                    onFileReceived?.invoke(transferId, buf.fileName, buf.mimeType, base64)
                }
            }
        }
    }

    /**
     * 接続直後に自分の pubkey を相手へ送る（ハンドシェイク）。
     * connectToServer() / startServer() のハンドシェイク完了後に呼ぶ。
     */
    fun sendHandshake(dstPubkey: String, myPubkey: String): Boolean {
        val socket = activeSockets[dstPubkey] ?: return false
        return try {
            val pubkeyBytes = myPubkey.toByteArray(Charsets.UTF_8)
            val out = DataOutputStream(socket.getOutputStream())
            out.writeInt(pubkeyBytes.size)
            out.write(pubkeyBytes)
            out.flush()
            true
        } catch (e: Exception) {
            Log.w(TAG, "WD handshake send failed: ${e.message}")
            false
        }
    }

    /** 接続中のピアかどうか */
    fun isConnected(peerPubkey: String) = activeSockets.containsKey(peerPubkey)

    /** 接続中のすべての pubkey 一覧 */
    fun connectedPubkeys(): List<String> = activeSockets.keys.toList()
}
