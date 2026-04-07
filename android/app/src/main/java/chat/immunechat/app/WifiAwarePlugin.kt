package chat.immunechat.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.aware.*
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import androidx.annotation.RequiresApi
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.*
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private const val TAG          = "WifiAwarePlugin"
private const val SERVICE_NAME = "immunechat"
private const val TCP_PSK      = "immunechat-tcp"

@CapacitorPlugin(name = "WifiAware")
@RequiresApi(Build.VERSION_CODES.O)
class WifiAwarePlugin : Plugin() {

    // ── セッション管理 ──────────────────────────────────────────────
    private var awareManager:    WifiAwareManager?        = null
    private var awareSession:    WifiAwareSession?        = null
    private var publishSession:  PublishDiscoverySession?  = null
    private var subscribeSession: SubscribeDiscoverySession? = null

    // peerId → (PeerHandle, DiscoverySession) マッピング
    // PeerHandleはそれを取得したセッション（subscribe）でしか送信できないため、
    // セッション情報も一緒に保持する。
    data class PeerHandleEntry(val handle: PeerHandle, val session: DiscoverySession)
    private val peerHandles = ConcurrentHashMap<String, MutableList<PeerHandleEntry>>()

    // 送信中メッセージ追跡 (token → Pair(mid, peerId)) ─ onMessageSendFailed用
    // AtomicIntegerでトークン衝突を排除
    private val pendingMsgTokens = ConcurrentHashMap<Int, Pair<String, String>>()
    private val msgTokenCounter  = AtomicInteger(1)

    // sessionTerminated の二重発火防止（PublishとSubscribeが両方呼ぶため最初の1回だけ処理）
    @Volatile private var sessionRestartInProgress = false
    private val sessionRestartLock = Any()

    // peerDiscovered 重複排除 (peerId → 最終通知時刻ms)
    private val peerDiscoveredDebounce = ConcurrentHashMap<String, Long>()
    private val PEER_DISCOVERED_DEBOUNCE_MS = 5000L

    // TCP / ファイル転送
    private var serverSocket:    ServerSocket? = null
    private var serverPort:      Int = 0
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val ioExecutor = Executors.newCachedThreadPool()

    private val mainHandler = Handler(Looper.getMainLooper())

    // ── 初期化 ──────────────────────────────────────────────────────
    override fun load() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            Log.w(TAG, "WiFi Aware requires API 26+")
            return
        }
        awareManager = context.getSystemService(Context.WIFI_AWARE_SERVICE) as? WifiAwareManager
    }

    // ── isAvailable ─────────────────────────────────────────────────
    @PluginMethod
    fun isAvailable(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.resolve(JSObject().put("available", false).put("reason", "api_below_26"))
            return
        }
        val mgr = awareManager
        if (mgr == null) {
            call.resolve(JSObject().put("available", false).put("reason", "no_service"))
            return
        }
        call.resolve(JSObject().put("available", mgr.isAvailable))
    }

    // ── Attach 共通ヘルパー ──────────────────────────────────────────
    // startPublish / startSubscribe の両方から呼ばれる。
    // すでにセッションが存在する場合は再利用し、attach を2回呼ばない。
    private fun ensureAttached(
        onReady: (WifiAwareSession) -> Unit,
        onFail:  () -> Unit,
    ) {
        val existing = awareSession
        if (existing != null) {
            onReady(existing)
            return
        }
        val mgr = awareManager ?: run { onFail(); return }
        mgr.attach(object : AttachCallback() {
            override fun onAttached(session: WifiAwareSession) {
                awareSession = session
                onReady(session)
            }
            override fun onAttachFailed() {
                Log.e(TAG, "WiFi Aware attach failed")
                onFail()
            }
        }, mainHandler)
    }

    // ── startPublish ─────────────────────────────────────────────────
    // serviceSpecificInfo に myId を載せることで Subscribe 側が peerId を取得できる
    @PluginMethod
    fun startPublish(call: PluginCall) {
        val myId = call.getString("peerId") ?: run { call.reject("peerId required"); return }

        ensureAttached(
            onReady = { session ->
                val config = PublishConfig.Builder()
                    .setServiceName(SERVICE_NAME)
                    .setServiceSpecificInfo(myId.toByteArray(Charsets.UTF_8))
                    .build()

                session.publish(config, object : DiscoverySessionCallback() {
                    override fun onPublishStarted(pub: PublishDiscoverySession) {
                        publishSession = pub
                        Log.d(TAG, "Publish started myId=$myId")
                        call.resolve(JSObject().put("status", "publishing"))
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        handleIncomingMessage(peerHandle, message)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        pendingMsgTokens.remove(messageId)
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        val (mid, peerId) = pendingMsgTokens.remove(messageId) ?: return
                        Log.w(TAG, "[Pub] send failed mid=$mid")
                        notifyListeners("messageSendFailed",
                            JSObject().put("mid", mid).put("peerId", peerId))
                    }

                    override fun onSessionTerminated() {
                        publishSession = null
                        peerHandles.clear()
                        peerDiscoveredDebounce.clear()
                        synchronized(sessionRestartLock) {
                            if (sessionRestartInProgress) return
                            sessionRestartInProgress = true
                        }
                        notifyListeners("sessionTerminated", JSObject())
                        mainHandler.postDelayed({ sessionRestartInProgress = false }, 3000)
                    }
                }, mainHandler)
            },
            onFail = { call.reject("WiFi Aware attach failed") }
        )
    }

    // ── startSubscribe ───────────────────────────────────────────────
    // onServiceDiscovered で相手の peerId と PeerHandle を紐づける
    @PluginMethod
    fun startSubscribe(call: PluginCall) {
        val myId = call.getString("peerId") ?: run { call.reject("peerId required"); return }

        ensureAttached(
            onReady = { session ->
                val config = SubscribeConfig.Builder()
                    .setServiceName(SERVICE_NAME)
                    .build()

                session.subscribe(config, object : DiscoverySessionCallback() {
                    override fun onSubscribeStarted(sub: SubscribeDiscoverySession) {
                        subscribeSession = sub
                        Log.d(TAG, "Subscribe started myId=$myId")
                        call.resolve(JSObject().put("status", "subscribing"))
                    }

                    override fun onServiceDiscovered(
                        peerHandle: PeerHandle,
                        serviceSpecificInfo: ByteArray,
                        matchFilter: List<ByteArray>,
                    ) {
                        val peerId = String(serviceSpecificInfo, Charsets.UTF_8)
                        peerHandles.getOrPut(peerId) { mutableListOf() }.let { list ->
                            if (list.none { it.handle == peerHandle }) {
                                list.add(PeerHandleEntry(peerHandle, subscribeSession!!))
                            }
                        }
                        // 5秒以内の同一ピアへの重複通知を抑制
                        val now = System.currentTimeMillis()
                        val last = peerDiscoveredDebounce[peerId] ?: 0L
                        if (now - last < PEER_DISCOVERED_DEBOUNCE_MS) {
                            Log.d(TAG, "peerDiscovered suppressed (debounce): $peerId")
                            return
                        }
                        peerDiscoveredDebounce[peerId] = now
                        Log.d(TAG, "Peer discovered: $peerId (total handles: ${peerHandles[peerId]?.size})")
                        notifyListeners("peerDiscovered", JSObject().put("peerId", peerId))
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        handleIncomingMessage(peerHandle, message)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        pendingMsgTokens.remove(messageId)
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        val (mid, peerId) = pendingMsgTokens.remove(messageId) ?: return
                        Log.w(TAG, "[Sub] send failed mid=$mid")
                        notifyListeners("messageSendFailed",
                            JSObject().put("mid", mid).put("peerId", peerId))
                    }

                    override fun onSessionTerminated() {
                        subscribeSession = null
                        peerHandles.clear()
                        peerDiscoveredDebounce.clear()
                        synchronized(sessionRestartLock) {
                            if (sessionRestartInProgress) return
                            sessionRestartInProgress = true
                        }
                        notifyListeners("sessionTerminated", JSObject())
                        mainHandler.postDelayed({ sessionRestartInProgress = false }, 3000)
                    }
                }, mainHandler)
            },
            onFail = { call.reject("WiFi Aware attach failed") }
        )
    }

    // ── sendMessage ──────────────────────────────────────────────────
    // NAN Message は 255 バイト上限あり。大きなデータは sendFile を使うこと。
    @PluginMethod
    fun sendMessage(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val data   = call.getString("data")   ?: run { call.reject("data required"); return }
        val mid    = call.getString("mid") ?: UUID.randomUUID().toString()

        val entry = peerHandles[peerId]?.firstOrNull() ?: run {
            call.reject("Peer not found: $peerId"); return
        }
        // PeerHandleを取得したセッション（subscribe）でのみ送信可能
        // publishSession優先にすると "Peer not found in session" でNAN層が即座に失敗する
        val peerHandle = entry.handle
        val session = entry.session

        // JS側がすでに {"_mid","_via","_src","_i","_t","content"} の形式でチャンク分割済み
        // Kotlin側でさらにラップすると二重エンコードになり255Bを大幅超過してクラッシュするため
        // dataをそのままバイト列として送信する
        val payload = data.toByteArray(Charsets.UTF_8)

        if (payload.size > 255) {
            Log.e(TAG, "sendMessage: payload ${payload.size}B exceeds 255B NAN limit — JS側のCHUNK_CONTENT_BYTESを小さくする必要がある")
            notifyListeners("messageSendFailed",
                JSObject().put("mid", mid).put("peerId", peerId).put("reason", "payload_too_large"))
            call.reject("Payload ${payload.size}B exceeds NAN 255B limit")
            return
        }

        val token = msgTokenCounter.getAndIncrement()
        pendingMsgTokens[token] = Pair(mid, peerId)
        try {
            session.sendMessage(peerHandle, token, payload)
            call.resolve(JSObject().put("mid", mid).put("status", "sent"))
        } catch (e: IllegalArgumentException) {
            Log.e(TAG, "sendMessage: IllegalArgumentException: ${e.message}")
            pendingMsgTokens.remove(token)
            notifyListeners("messageSendFailed",
                JSObject().put("mid", mid).put("peerId", peerId).put("reason", "device_limit"))
            call.reject("sendMessage failed: ${e.message}")
        } catch (e: Exception) {
            Log.e(TAG, "sendMessage: unexpected error: ${e.message}")
            pendingMsgTokens.remove(token)
            notifyListeners("messageSendFailed",
                JSObject().put("mid", mid).put("peerId", peerId).put("reason", "unknown"))
            call.reject("sendMessage error: ${e.message}")
        }
    }

    // ── requestNetwork ───────────────────────────────────────────────
    // WiFi Aware Data Path (TCP用 L3ネットワーク) を確立する。
    // このデバイスが「サーバー側（Responder）」になる。
    // ServerSocket を開いてファイル受信ループを起動する。
    @PluginMethod
    fun requestNetwork(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val rnEntry = peerHandles[peerId]?.firstOrNull() ?: run {
            call.reject("Peer not found: $peerId"); return
        }
        val peerHandle = rnEntry.handle
        val session = rnEntry.session

        // 既存 NetworkCallback を解除してリソースリークを防ぐ
        releaseNetworkCallback()

        // ServerSocket を新規生成（ポートはOSに任せる）
        try {
            serverSocket?.close()
            serverSocket = ServerSocket(0)
            serverPort   = serverSocket!!.localPort
        } catch (e: IOException) {
            call.reject("ServerSocket failed: ${e.message}"); return
        }

        // バックグラウンドでファイル受信ループを起動
        startFileReceiveLoop()

        val specifier = WifiAwareNetworkSpecifier.Builder(session, peerHandle)
            .setPskPassphrase(TCP_PSK)
            .setPort(serverPort)   // Responder（サーバー側）はポートを指定する
            .build()

        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
            .setNetworkSpecifier(specifier)
            .build()

        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                Log.d(TAG, "Data Path available, port=$serverPort peer=$peerId")
                notifyListeners("networkAvailable", JSObject()
                    .put("peerId", peerId)
                    .put("port", serverPort))
            }

            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                // NAN インターフェースの IPv6 リンクローカルアドレスが取得できる
                // クライアント側はここで取得したアドレスへ接続する
                Log.d(TAG, "LinkProperties: ${lp.linkAddresses}")
            }

            override fun onLost(network: Network) {
                notifyListeners("networkLost", JSObject().put("peerId", peerId))
            }

            override fun onUnavailable() {
                notifyListeners("networkUnavailable", JSObject().put("peerId", peerId))
            }
        }

        networkCallback = cb
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        cm.requestNetwork(request, cb)
        call.resolve(JSObject().put("status", "requesting").put("port", serverPort))
    }

    // ── sendFile ─────────────────────────────────────────────────────
    // TCP Data Path 経由でファイルを送信する。
    //
    // フロー:
    //   1. 送信側: sendFile 呼び出し
    //      → NAN Message で file_meta (port込み) を相手に通知
    //      → 自分の ServerSocket で相手の接続を待機
    //   2. 受信側: JS が messageReceived (type=file_meta) を受信
    //      → requestNetwork (クライアント側) で Data Path を確立
    //      → onAvailable 後、送信側の IPv6 アドレス:port に TCP 接続
    //      → handleFileReceive でデータを受け取り fileReceived イベントを発火
    //
    // ※ クライアント側の IPv6 アドレス解決は connectAsClient() を参照
    @PluginMethod
    fun sendFile(call: PluginCall) {
        val peerId   = call.getString("peerId")   ?: run { call.reject("peerId required"); return }
        val fileName = call.getString("fileName") ?: run { call.reject("fileName required"); return }
        val dataUri  = call.getString("data")     ?: run { call.reject("data required"); return }
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"

        val sfEntry = peerHandles[peerId]?.firstOrNull() ?: run {
            call.reject("Peer not found: $peerId"); return
        }
        val peerHandle = sfEntry.handle
        val session = sfEntry.session

        // data:mime;base64,xxx → バイト列
        val base64Part = if (dataUri.contains(",")) dataUri.substringAfter(",") else dataUri
        val fileBytes = try {
            Base64.decode(base64Part, Base64.DEFAULT)
        } catch (e: Exception) {
            call.reject("Invalid base64: ${e.message}"); return
        }

        // ServerSocket がなければここで新規生成（requestNetwork を呼んでいない場合）
        if (serverSocket == null || serverSocket!!.isClosed) {
            try {
                serverSocket = ServerSocket(0)
                serverPort   = serverSocket!!.localPort
                startFileReceiveLoop()
            } catch (e: IOException) {
                call.reject("ServerSocket failed: ${e.message}"); return
            }
        }

        // Step1: NAN Message で file_meta を通知（受信側に接続先ポートを伝える）
        val metaMid = UUID.randomUUID().toString()
        val meta = JSONObject()
            .put("_mid",     metaMid)
            .put("_via",     "aware")
            .put("_type",    "file_meta")
            .put("fileName", fileName)
            .put("mimeType", mimeType)
            .put("size",     fileBytes.size)
            .put("port",     serverPort)
            .toString()
            .toByteArray(Charsets.UTF_8)

        if (meta.size > 255) {
            // ファイル名が長すぎる場合は短縮版で再送
            Log.w(TAG, "file_meta ${meta.size}B > 255B, truncating fileName")
        }

        val token = msgTokenCounter.getAndIncrement()
        pendingMsgTokens[token] = Pair(metaMid, peerId)
        session.sendMessage(peerHandle, token, meta.copyOf(minOf(meta.size, 255)))

        // Step2: ServerSocket でクライアント（受信側）の接続を待ってファイルを送信
        ioExecutor.execute {
            try {
                Log.d(TAG, "sendFile: waiting for receiver to connect on port=$serverPort")
                val client = serverSocket?.accept() ?: run {
                    Log.e(TAG, "sendFile: serverSocket closed before accept")
                    call.reject("ServerSocket closed"); return@execute
                }
                client.use { sock ->
                    DataOutputStream(sock.getOutputStream()).use { dos ->
                        val fileNameBytes = fileName.toByteArray(Charsets.UTF_8)
                        val mimeBytes     = mimeType.toByteArray(Charsets.UTF_8)
                        dos.writeInt(fileNameBytes.size);  dos.write(fileNameBytes)
                        dos.writeInt(mimeBytes.size);      dos.write(mimeBytes)
                        dos.writeInt(fileBytes.size);      dos.write(fileBytes)
                        dos.flush()
                    }
                }
                Log.d(TAG, "sendFile: sent $fileName (${fileBytes.size}B) to $peerId")
                mainHandler.post {
                    notifyListeners("fileSent", JSObject()
                        .put("peerId",   peerId)
                        .put("fileName", fileName)
                        .put("size",     fileBytes.size))
                    call.resolve(JSObject()
                        .put("status", "sent")
                        .put("size",   fileBytes.size))
                }
            } catch (e: Exception) {
                Log.e(TAG, "sendFile error: ${e.message}")
                mainHandler.post {
                    notifyListeners("fileError",
                        JSObject().put("peerId", peerId).put("error", e.message ?: "unknown"))
                    call.reject("sendFile failed: ${e.message}")
                }
            }
        }
    }

    // ── stopSession ──────────────────────────────────────────────────
    @PluginMethod
    fun stopSession(call: PluginCall) {
        releaseNetworkCallback()
        publishSession?.close()
        subscribeSession?.close()
        awareSession?.close()
        serverSocket?.close()

        publishSession   = null
        subscribeSession = null
        awareSession     = null
        serverSocket     = null
        serverPort       = 0
        peerHandles.clear()
        pendingMsgTokens.clear()

        call.resolve(JSObject().put("status", "stopped"))
    }

    // ── ファイル受信ループ（バックグラウンドスレッド） ─────────────────
    // requestNetwork / sendFile でサーバーソケットを開いた後に起動する。
    // 複数ファイルの連続受信に対応するため while ループで accept し続ける。
    private fun startFileReceiveLoop() {
        ioExecutor.execute {
            Log.d(TAG, "FileReceiveLoop started on port=$serverPort")
            try {
                while (true) {
                    val ss = serverSocket ?: break
                    val client: Socket
                    try {
                        client = ss.accept()
                    } catch (e: IOException) {
                        // stopSession() で serverSocket.close() されたら終了
                        Log.d(TAG, "FileReceiveLoop: socket closed, exiting")
                        break
                    }
                    ioExecutor.execute { handleFileReceive(client) }
                }
            } catch (e: Exception) {
                Log.e(TAG, "FileReceiveLoop unexpected error: ${e.message}")
            }
        }
    }

    // ── ファイル受信処理（1接続ごとに呼ばれる） ─────────────────────
    // プロトコル（sendFile の送信側と対称）:
    //   [4B int] fileNameLen, [N bytes] fileName,
    //   [4B int] mimeTypeLen, [M bytes] mimeType,
    //   [4B int] dataLen,     [D bytes] data
    private fun handleFileReceive(sock: Socket) {
        try {
            sock.use { s ->
                DataInputStream(s.getInputStream()).use { dis ->
                    val fileNameBytes = ByteArray(dis.readInt()).also { dis.readFully(it) }
                    val mimeBytes     = ByteArray(dis.readInt()).also { dis.readFully(it) }
                    val dataBytes     = ByteArray(dis.readInt()).also { dis.readFully(it) }

                    val fileName = String(fileNameBytes, Charsets.UTF_8)
                    val mimeType = String(mimeBytes,     Charsets.UTF_8)
                    val base64   = Base64.encodeToString(dataBytes, Base64.NO_WRAP)
                    val dataUri  = "data:$mimeType;base64,$base64"

                    // peerId は IP からの逆引きが難しいため一時 ID を使用
                    // JS 側では fileReceived イベントの後に BLE 側の peerId と照合する
                    val peerIp = s.inetAddress?.hostAddress ?: "unknown"
                    Log.d(TAG, "File received: $fileName (${dataBytes.size}B) from $peerIp")

                    mainHandler.post {
                        notifyListeners("fileReceived", JSObject()
                            .put("peerId",   peerIp)
                            .put("fileName", fileName)
                            .put("mimeType", mimeType)
                            .put("size",     dataBytes.size)
                            .put("data",     dataUri))
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "handleFileReceive error: ${e.message}")
        }
    }

    // ── 受信メッセージ処理 ────────────────────────────────────────────
    private fun handleIncomingMessage(peerHandle: PeerHandle, raw: ByteArray) {
        try {
            val json    = JSONObject(String(raw, Charsets.UTF_8))
            val mid     = json.optString("_mid").ifEmpty { UUID.randomUUID().toString() }
            val via     = json.optString("_via", "aware")
            val type    = json.optString("_type", "")
            val content = json.optString("content")
            // _src: 送信者がJSレイヤーで埋めたpubkey（peerId逆引き用）
            val srcPeerId = json.optString("_src").takeIf { it.isNotEmpty() }

            // _srcがあればpeerHandlesに登録/更新する
            // これによりpublishセッションで受信したメッセージも正しくpeerIdと紐づく
            if (srcPeerId != null) {
                val sess = subscribeSession ?: publishSession
                if (sess != null) {
                    peerHandles.getOrPut(srcPeerId) { mutableListOf() }.let { list ->
                        if (list.none { it.handle == peerHandle }) {
                            list.add(PeerHandleEntry(peerHandle, sess))
                            Log.d(TAG, "peerHandles updated from _src: $srcPeerId")
                        }
                    }
                }
            }

            // PeerHandle から peerId を逆引き（_srcで登録済みなら見つかる）
            val peerId = peerHandles.entries
                .firstOrNull { entry -> entry.value.any { it.handle == peerHandle } }?.key
                ?: srcPeerId  // _srcがあればそれを使う
                ?: run {
                    val tmp = "peer_${System.currentTimeMillis()}"
                    Log.w(TAG, "peerId unresolved, using tmp: $tmp")
                    tmp
                }

            // rawをそのままJS側に渡す（ChunkPacket全体: _mid/_i/_t/_src/contentを含む）
            // JS側(App.vue)がJSON.parseしてcontentや_midを取り出す
            val rawStr = String(raw, Charsets.UTF_8)
            when (type) {
                "file_meta" -> {
                    Log.d(TAG, "file_meta from $peerId: " +
                        "${json.optString("fileName")} ${json.optInt("size")}B")
                    notifyListeners("messageReceived", JSObject()
                        .put("mid",     mid)
                        .put("via",     via)
                        .put("content", rawStr)
                        .put("peerId",  peerId))
                }
                else -> {
                    notifyListeners("messageReceived", JSObject()
                        .put("mid",     mid)
                        .put("via",     via)
                        .put("content", rawStr)   // ChunkPacket全体をJSONとして渡す
                        .put("peerId",  peerId))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "handleIncomingMessage parse error: ${e.message}")
        }
    }

    // ── NetworkCallback 解除ヘルパー ─────────────────────────────────
    private fun releaseNetworkCallback() {
        val cb = networkCallback ?: return
        try {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            cm.unregisterNetworkCallback(cb)
            Log.d(TAG, "NetworkCallback unregistered")
        } catch (e: Exception) {
            Log.w(TAG, "releaseNetworkCallback: ${e.message}")
        }
        networkCallback = null
    }

    // ── プラグイン破棄時 ──────────────────────────────────────────────
    override fun handleOnDestroy() {
        releaseNetworkCallback()
        publishSession?.close()
        subscribeSession?.close()
        awareSession?.close()
        serverSocket?.close()
        ioExecutor.shutdownNow()
        super.handleOnDestroy()
    }
}
