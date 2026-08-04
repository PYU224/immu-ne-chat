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
// 2026-07-18: 固定PSK("immunechat-tcp"・全端末共通)は削除。
// PSKはJS層がNIP-44会話鍵から導出したペア固有値をsendFile/acceptFileで渡す。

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

    // 送信中メッセージ追跡 ─ onMessageSendFailed/Succeeded用
    // ★ 2026-07-19: 実機で「古いPeerHandleがリスト先頭に残り続け、以降の
    // 送信が全てそのstaleハンドル経由で失敗する」事象を確認(片方向のみ
    // 送信不能・code=unknown連発)。payloadと使用エントリを保持し、失敗時は
    // そのハンドルを退避して別ハンドルで自動再送する自己修復機構を入れた。
    data class PendingSend(
        val mid: String, val peerId: String, val payload: ByteArray,
        val entry: PeerHandleEntry, val attempt: Int,
    )
    private val pendingMsgTokens = ConcurrentHashMap<Int, PendingSend>()
    private val msgTokenCounter  = AtomicInteger(1)
    private val MAX_SEND_ATTEMPTS = 3

    /** ハンドルを先頭(最優先)に登録する。受信・再発見したハンドル=
     * 現在生きている証明なので、常に最新を先頭に保つ。 */
    private fun registerHandleFront(peerId: String, handle: PeerHandle, session: DiscoverySession) {
        val list = peerHandles.getOrPut(peerId) { mutableListOf() }
        synchronized(list) {
            list.removeAll { it.handle == handle && it.session == session }
            list.add(0, PeerHandleEntry(handle, session))
            // 古いハンドルを溜め込まない(上限4)
            while (list.size > 4) list.removeAt(list.size - 1)
        }
    }

    /** 失敗したエントリを退避し、次の候補があれば同一payloadを自動再送する。
     * 全候補が尽きた場合のみJSへmessageSendFailedを通知する。 */
    private fun handleNativeSendFailure(tag: String, ps: PendingSend) {
        val list = peerHandles[ps.peerId]
        if (list != null) {
            synchronized(list) { list.removeAll { it.handle == ps.entry.handle && it.session == ps.entry.session } }
        }
        val next = list?.let { synchronized(it) { it.firstOrNull() } }
        if (next != null && ps.attempt < MAX_SEND_ATTEMPTS) {
            Log.w(TAG, "[$tag] send failed mid=${ps.mid} — retrying via alternate handle (attempt ${ps.attempt + 1})")
            val token = msgTokenCounter.getAndIncrement()
            pendingMsgTokens[token] = PendingSend(ps.mid, ps.peerId, ps.payload, next, ps.attempt + 1)
            try {
                next.session.sendMessage(next.handle, token, ps.payload)
                return
            } catch (e: Exception) {
                pendingMsgTokens.remove(token)
                Log.w(TAG, "[$tag] alternate handle send threw: ${e.message}")
            }
        }
        Log.w(TAG, "[$tag] send failed mid=${ps.mid} (no alternates left)")
        notifyListeners("messageSendFailed",
            JSObject().put("mid", ps.mid).put("peerId", ps.peerId))
    }

    // sessionTerminated の二重発火防止（PublishとSubscribeが両方呼ぶため最初の1回だけ処理）
    @Volatile private var sessionRestartInProgress = false
    private val sessionRestartLock = Any()

    // peerDiscovered 重複排除 (peerId → 最終通知時刻ms)
    private val peerDiscoveredDebounce = ConcurrentHashMap<String, Long>()
    private val PEER_DISCOVERED_DEBOUNCE_MS = 5000L

    // ── TCP / ファイル転送 (2026-07-18 全面実装) ──
    // gid単位のハンドシェイク: file_meta → file_accept → DataPath確立 → TCP転送
    private data class OutgoingFile(
        val gid: String, val peerId: String, val fileName: String, val mimeType: String,
        val bytes: ByteArray, val psk: String, val call: PluginCall,
        var serverSocket: ServerSocket? = null,
        var netCb: ConnectivityManager.NetworkCallback? = null,
        var timeoutTask: Runnable? = null,
    )
    private data class IncomingFile(
        val gid: String, val peerId: String, val expectedSize: Int, val psk: String,
        var netCb: ConnectivityManager.NetworkCallback? = null,
        var timeoutTask: Runnable? = null,
        @Volatile var connecting: Boolean = false,
    )
    private val outgoingFiles = ConcurrentHashMap<String, OutgoingFile>()
    private val incomingFiles = ConcurrentHashMap<String, IncomingFile>()
    private val ioExecutor = Executors.newCachedThreadPool()

    companion object {
        /** 転送ファイルサイズ上限。以前は readInt() の値を無検証でByteArray確保
         * しており最大2GBのOOM DoSが可能だった。 */
        const val MAX_FILE_BYTES = 20 * 1024 * 1024
        const val MAX_NAME_BYTES = 512
        const val MAX_MIME_BYTES = 256
        const val HANDSHAKE_TIMEOUT_MS = 30_000L
        const val ACCEPT_TIMEOUT_MS = 30_000
        const val CONNECT_TIMEOUT_MS = 15_000
    }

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
                        handleIncomingMessage(peerHandle, message, publishSession)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        // 成功したハンドルを最優先へ昇格
                        pendingMsgTokens.remove(messageId)?.let { ps ->
                            registerHandleFront(ps.peerId, ps.entry.handle, ps.entry.session)
                        }
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        val ps = pendingMsgTokens.remove(messageId) ?: return
                        handleNativeSendFailure("Pub", ps)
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
                        // 再発見されたハンドル=最新 → 先頭に登録(staleハンドル優先問題の修正)
                        subscribeSession?.let { registerHandleFront(peerId, peerHandle, it) }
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
                        handleIncomingMessage(peerHandle, message, subscribeSession)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        pendingMsgTokens.remove(messageId)?.let { ps ->
                            registerHandleFront(ps.peerId, ps.entry.handle, ps.entry.session)
                        }
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        val ps = pendingMsgTokens.remove(messageId) ?: return
                        handleNativeSendFailure("Sub", ps)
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
        pendingMsgTokens[token] = PendingSend(mid, peerId, payload, entry, 1)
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

    // ============================================================
    // ファイル転送 (2026-07-18 全面実装 — それまでは受信側のTCP接続処理
    // connectAsClient() がコメントで参照されるのみで存在せず、一度も
    // 機能していなかった)
    //
    // フロー(Android公式のResponder/Initiatorパターン):
    //   送信側: sendFile(gid発行) → NAN msgで file_meta {g,name,mime,size}
    //   受信側: fileOfferイベント → JSが acceptFile(gid, psk, expectedSize)
    //           → NAN msgで file_accept {g} → Initiator specifier(ポートなし)で
    //           requestNetwork → onCapabilitiesChangedのWifiAwareNetworkInfoから
    //           peerIpv6+port取得 → network.socketFactory でTCP接続 → 受信
    //   送信側: file_accept受信 → ServerSocket開設 → Responder specifier
    //           (受信したsession+handle, PSK, port) → accept(1接続のみ) → 送出
    //
    // セキュリティ:
    //   - PSKはJS層がNIP-44会話鍵から導出したペア固有値(旧: 全端末共通の固定文字列)
    //   - ファイル本体はJS層でE2EE(sealForPeer)済みのバイト列
    //   - サイズ上限20MB(旧: readIntの値を無検証確保=OOM DoS可能)
    //   - accept側はリンクローカルIPv6以外からの接続を拒否
    //     (ServerSocketが全インターフェースにバインドされる問題の緩和)
    // ============================================================

    @PluginMethod
    fun sendFile(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("file transfer requires API 29+"); return
        }
        val peerId   = call.getString("peerId")   ?: run { call.reject("peerId required"); return }
        val fileName = call.getString("fileName") ?: "payload.enc"
        val dataUri  = call.getString("data")     ?: run { call.reject("data required"); return }
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        val psk      = call.getString("psk")      ?: run { call.reject("psk required"); return }

        val entry = peerHandles[peerId]?.firstOrNull() ?: run {
            call.reject("Peer not found: $peerId"); return
        }

        val base64Part = if (dataUri.contains(",")) dataUri.substringAfter(",") else dataUri
        val fileBytes = try {
            Base64.decode(base64Part, Base64.DEFAULT)
        } catch (e: Exception) {
            call.reject("Invalid base64: ${e.message}"); return
        }
        if (fileBytes.size > MAX_FILE_BYTES) {
            call.reject("file too large: ${fileBytes.size}B > ${MAX_FILE_BYTES}B"); return
        }

        val gid = UUID.randomUUID().toString().substring(0, 8)
        val out = OutgoingFile(gid, peerId, fileName, mimeType, fileBytes, psk, call)
        outgoingFiles[gid] = out

        // file_meta を安全に構築(255B以内保証: fileNameを段階的に切り詰める)
        // 旧実装の meta.copyOf(255) はJSON全体をぶった切りパース不能にしていた。
        var shortName = fileName.take(40)
        var metaBytes: ByteArray
        while (true) {
            metaBytes = JSONObject()
                .put("_type", "file_meta")
                .put("g", gid)
                .put("fileName", shortName)
                .put("mimeType", mimeType.take(64))
                .put("size", fileBytes.size)
                .toString().toByteArray(Charsets.UTF_8)
            if (metaBytes.size <= 255 || shortName.isEmpty()) break
            shortName = shortName.dropLast(4)
        }
        if (metaBytes.size > 255) {
            outgoingFiles.remove(gid)
            call.reject("file_meta too large even after truncation"); return
        }

        val token = msgTokenCounter.getAndIncrement()
        pendingMsgTokens[token] = PendingSend("filemeta_$gid", peerId, metaBytes, entry, 1)
        try {
            entry.session.sendMessage(entry.handle, token, metaBytes)
        } catch (e: Exception) {
            outgoingFiles.remove(gid)
            call.reject("file_meta send failed: ${e.message}"); return
        }
        Log.d(TAG, "sendFile: file_meta sent gid=$gid size=${fileBytes.size}B → $peerId")

        // file_accept待ちタイムアウト
        val timeout = Runnable {
            val o = outgoingFiles.remove(gid) ?: return@Runnable
            cleanupOutgoing(o)
            notifyListeners("fileError", JSObject()
                .put("peerId", peerId).put("gid", gid).put("error", "accept_timeout"))
            o.call.reject("file transfer timed out (no accept)")
        }
        out.timeoutTask = timeout
        mainHandler.postDelayed(timeout, HANDSHAKE_TIMEOUT_MS)
        // callはfile_accept受信後の転送完了まで保持する
        call.setKeepAlive(true)
    }

    /** 受信側: file_metaを受けたJSが呼ぶ。DataPathを確立してTCP受信する。 */
    @PluginMethod
    fun acceptFile(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("file transfer requires API 29+"); return
        }
        val peerId       = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val gid          = call.getString("gid")    ?: run { call.reject("gid required"); return }
        val psk          = call.getString("psk")    ?: run { call.reject("psk required"); return }
        val expectedSize = call.getInt("expectedSize") ?: MAX_FILE_BYTES
        if (expectedSize > MAX_FILE_BYTES) { call.reject("file too large"); return }

        val entry = peerHandles[peerId]?.firstOrNull() ?: run {
            call.reject("Peer not found: $peerId"); return
        }

        val inc = IncomingFile(gid, peerId, expectedSize, psk)
        incomingFiles[gid] = inc

        // file_accept をNAN msgで返す(送信側はこれを受けてResponderを立てる)
        val acceptBytes = JSONObject().put("_type", "file_accept").put("g", gid)
            .toString().toByteArray(Charsets.UTF_8)
        val token = msgTokenCounter.getAndIncrement()
        pendingMsgTokens[token] = PendingSend("fileaccept_$gid", peerId, acceptBytes, entry, 1)
        try {
            entry.session.sendMessage(entry.handle, token, acceptBytes)
        } catch (e: Exception) {
            incomingFiles.remove(gid)
            call.reject("file_accept send failed: ${e.message}"); return
        }

        // Initiator(クライアント側): ポートなしspecifier
        val specifier = WifiAwareNetworkSpecifier.Builder(entry.session, entry.handle)
            .setPskPassphrase(psk)
            .build()
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
            .setNetworkSpecifier(specifier)
            .build()

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                val info = caps.transportInfo as? WifiAwareNetworkInfo ?: return
                val peerIpv6 = info.peerIpv6Addr ?: return
                val port = info.port
                if (port <= 0) return
                if (inc.connecting) return
                inc.connecting = true
                Log.d(TAG, "acceptFile: DataPath up, connecting to [$peerIpv6]:$port gid=$gid")
                ioExecutor.execute { receiveFileOverTcp(network, peerIpv6, port, inc) }
            }
            override fun onLost(network: Network) {
                Log.w(TAG, "acceptFile: network lost gid=$gid")
            }
            override fun onUnavailable() {
                val i = incomingFiles.remove(gid) ?: return
                cleanupIncoming(i)
                notifyListeners("fileError", JSObject()
                    .put("peerId", peerId).put("gid", gid).put("error", "network_unavailable"))
            }
        }
        inc.netCb = cb
        cm.requestNetwork(request, cb)

        val timeout = Runnable {
            val i = incomingFiles.remove(gid) ?: return@Runnable
            cleanupIncoming(i)
            notifyListeners("fileError", JSObject()
                .put("peerId", peerId).put("gid", gid).put("error", "receive_timeout"))
        }
        inc.timeoutTask = timeout
        mainHandler.postDelayed(timeout, HANDSHAKE_TIMEOUT_MS * 2)
        call.resolve(JSObject().put("status", "accepting").put("gid", gid))
    }

    /** 送信側: file_accept 受信 → Responder(サーバー側)を立てて送出 */
    private fun onFileAccept(gid: String, session: DiscoverySession, peerHandle: PeerHandle) {
        val out = outgoingFiles[gid] ?: run {
            Log.w(TAG, "onFileAccept: unknown gid=$gid — ignoring"); return
        }
        out.timeoutTask?.let { mainHandler.removeCallbacks(it) }

        val ss = try {
            ServerSocket(0).also { it.soTimeout = ACCEPT_TIMEOUT_MS }
        } catch (e: IOException) {
            failOutgoing(out, "ServerSocket failed: ${e.message}"); return
        }
        out.serverSocket = ss

        val specifier = WifiAwareNetworkSpecifier.Builder(session, peerHandle)
            .setPskPassphrase(out.psk)
            .setPort(ss.localPort)   // Responderはポートを指定
            .build()
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
            .setNetworkSpecifier(specifier)
            .build()

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                Log.d(TAG, "sendFile: DataPath up (responder) gid=$gid port=${ss.localPort}")
            }
            override fun onUnavailable() {
                failOutgoing(out, "responder network unavailable")
            }
        }
        out.netCb = cb
        cm.requestNetwork(request, cb)

        // accept(1接続のみ)して送出
        ioExecutor.execute {
            try {
                val client = ss.accept()
                client.use { sock ->
                    val remote = sock.inetAddress
                    // 緩和策: ServerSocket(0)は全インターフェースにバインドされるため、
                    // NANリンク(リンクローカルIPv6)以外からの接続は拒否する
                    if (remote !is java.net.Inet6Address || !remote.isLinkLocalAddress) {
                        Log.w(TAG, "sendFile: rejecting non-linklocal connection from $remote")
                        throw IOException("unauthorized connection source")
                    }
                    DataOutputStream(java.io.BufferedOutputStream(sock.getOutputStream())).use { dos ->
                        val nameBytes = out.fileName.toByteArray(Charsets.UTF_8)
                        val mimeBytes = out.mimeType.toByteArray(Charsets.UTF_8)
                        dos.writeInt(nameBytes.size); dos.write(nameBytes)
                        dos.writeInt(mimeBytes.size); dos.write(mimeBytes)
                        dos.writeInt(out.bytes.size); dos.write(out.bytes)
                        dos.flush()
                    }
                }
                Log.d(TAG, "sendFile: sent gid=$gid ${out.bytes.size}B → ${out.peerId}")
                outgoingFiles.remove(gid)
                mainHandler.post {
                    cleanupOutgoing(out)
                    notifyListeners("fileSent", JSObject()
                        .put("peerId", out.peerId).put("gid", gid).put("size", out.bytes.size))
                    out.call.resolve(JSObject().put("status", "sent").put("size", out.bytes.size))
                }
            } catch (e: Exception) {
                Log.e(TAG, "sendFile transfer error gid=$gid: ${e.message}")
                outgoingFiles.remove(gid)
                mainHandler.post { failOutgoing(out, e.message ?: "transfer failed") }
            }
        }
    }

    /** 受信側: 確立したDataPath経由でTCP受信 */
    private fun receiveFileOverTcp(network: Network, addr: java.net.Inet6Address, port: Int, inc: IncomingFile) {
        try {
            val sock = network.socketFactory.createSocket()
            sock.use { sck ->
                sck.connect(java.net.InetSocketAddress(addr, port), CONNECT_TIMEOUT_MS)
                sck.soTimeout = ACCEPT_TIMEOUT_MS
                DataInputStream(java.io.BufferedInputStream(sck.getInputStream())).use { dis ->
                    val nameLen = dis.readInt()
                    if (nameLen < 0 || nameLen > MAX_NAME_BYTES) throw IOException("bad nameLen=$nameLen")
                    val nameBytes = ByteArray(nameLen).also { dis.readFully(it) }
                    val mimeLen = dis.readInt()
                    if (mimeLen < 0 || mimeLen > MAX_MIME_BYTES) throw IOException("bad mimeLen=$mimeLen")
                    val mimeBytes = ByteArray(mimeLen).also { dis.readFully(it) }
                    val dataLen = dis.readInt()
                    // 2026-07-18: 無検証のByteArray(readInt())は最大2GB確保のOOM DoSだった。
                    // file_metaの申告サイズ+マージンと絶対上限の両方で検証する。
                    val cap = minOf(inc.expectedSize + 4096, MAX_FILE_BYTES)
                    if (dataLen < 0 || dataLen > cap) throw IOException("bad dataLen=$dataLen (cap=$cap)")
                    val dataBytes = ByteArray(dataLen).also { dis.readFully(it) }

                    val fileName = String(nameBytes, Charsets.UTF_8)
                    val mimeType = String(mimeBytes, Charsets.UTF_8)
                    val base64   = Base64.encodeToString(dataBytes, Base64.NO_WRAP)
                    Log.d(TAG, "fileReceived gid=${inc.gid}: $fileName ($dataLen B) from ${inc.peerId}")

                    incomingFiles.remove(inc.gid)
                    mainHandler.post {
                        cleanupIncoming(inc)
                        // peerIdはハンドシェイクで確定済み(旧実装はIPアドレスを渡していて
                        // JS側でpubkeyに紐づけられなかった)
                        notifyListeners("fileReceived", JSObject()
                            .put("peerId",   inc.peerId)
                            .put("gid",      inc.gid)
                            .put("fileName", fileName)
                            .put("mimeType", mimeType)
                            .put("size",     dataLen)
                            .put("data",     base64))
                    }
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "receiveFileOverTcp error gid=${inc.gid}: ${e.message}")
            incomingFiles.remove(inc.gid)
            mainHandler.post {
                cleanupIncoming(inc)
                notifyListeners("fileError", JSObject()
                    .put("peerId", inc.peerId).put("gid", inc.gid)
                    .put("error", e.message ?: "receive failed"))
            }
        }
    }

    private fun cleanupOutgoing(o: OutgoingFile) {
        o.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        try { o.serverSocket?.close() } catch (_: Exception) {}
        o.netCb?.let {
            try {
                (context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager)
                    .unregisterNetworkCallback(it)
            } catch (_: Exception) {}
        }
    }

    private fun cleanupIncoming(i: IncomingFile) {
        i.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        i.netCb?.let {
            try {
                (context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager)
                    .unregisterNetworkCallback(it)
            } catch (_: Exception) {}
        }
    }

    private fun failOutgoing(o: OutgoingFile, reason: String) {
        outgoingFiles.remove(o.gid)
        cleanupOutgoing(o)
        notifyListeners("fileError", JSObject()
            .put("peerId", o.peerId).put("gid", o.gid).put("error", reason))
        o.call.reject("sendFile failed: $reason")
    }

    // ── 受信メッセージ処理 ────────────────────────────────────────────
    // 2026-07-18: (1) 受信元セッションを引数で受け取り正しいセッションに
    // ハンドルを登録する(以前は subscribeSession ?: publishSession の誤登録で
    // "Peer not found in session" 送信失敗の一因になっていた)。
    // (2) チャンクプロトコルv2の短縮キー(m/s)に対応。
    // (3) ファイル転送ハンドシェイク(file_meta/file_accept)を処理。
    private fun handleIncomingMessage(peerHandle: PeerHandle, raw: ByteArray, fromSession: DiscoverySession?) {
        try {
            val json = JSONObject(String(raw, Charsets.UTF_8))
            val type = json.optString("_type", "")

            // ── ファイル転送ハンドシェイク(ネイティブ間プロトコル) ──
            if (type == "file_accept") {
                val gid = json.optString("g")
                val sess = fromSession ?: publishSession ?: subscribeSession
                if (gid.isNotEmpty() && sess != null) onFileAccept(gid, sess, peerHandle)
                return
            }

            // v2チャンクの送信元申告(チャンク0のみ"s"に64hex)
            val srcPeerId = json.optString("s").takeIf { it.matches(Regex("^[0-9a-fA-F]{64}$")) }
            val gid = json.optString("m").ifEmpty { json.optString("g") }
            val mid = gid.ifEmpty { UUID.randomUUID().toString() }

            // 送信元ハンドルを「受信したセッション」に正しく登録する。
            // これでこちらからの返信(ACK/NACK等)がpublish側受信でも通る。
            if (srcPeerId != null && fromSession != null) {
                // 受信できたハンドル=いま生きている証明 → 先頭(最優先)に登録。
                // ★ 2026-07-19: 以前は末尾追記だったため、staleな古いハンドルが
                // firstOrNull()で選ばれ続け、ACK等の返信が全て失敗していた。
                registerHandleFront(srcPeerId, peerHandle, fromSession)
                Log.d(TAG, "peerHandles refreshed from inbound: ${srcPeerId.take(12)} (session=${sessionName(fromSession)})")
            }

            // PeerHandle から peerId を逆引き(src登録済みなら見つかる)
            val peerId = peerHandles.entries
                .firstOrNull { entry -> entry.value.any { it.handle == peerHandle } }?.key
                ?: srcPeerId
                ?: run {
                    val tmp = "peer_${System.currentTimeMillis()}"
                    Log.w(TAG, "peerId unresolved, using tmp: $tmp")
                    tmp
                }

            val rawStr = String(raw, Charsets.UTF_8)
            when (type) {
                "file_meta" -> {
                    // JSに専用イベントで通知(チャンク経路と混ぜない)。
                    // JS側がacceptFile()を呼ぶとハンドシェイクが進む。
                    notifyListeners("fileOffer", JSObject()
                        .put("peerId",   peerId)
                        .put("gid",      json.optString("g"))
                        .put("fileName", json.optString("fileName"))
                        .put("mimeType", json.optString("mimeType"))
                        .put("size",     json.optInt("size")))
                }
                else -> {
                    // v2チャンク(m/i/t/s/c)をそのままJSへ。再組立はJS側のingestAwarePacket。
                    notifyListeners("messageReceived", JSObject()
                        .put("mid",     mid)
                        .put("via",     "aware")
                        .put("content", rawStr)
                        .put("peerId",  peerId))
                }
            }
        } catch (e: Exception) {
            Log.e(TAG, "handleIncomingMessage parse error: ${e.message}")
        }
    }

    private fun sessionName(s: DiscoverySession?): String = when (s) {
        is PublishDiscoverySession -> "publish"
        is SubscribeDiscoverySession -> "subscribe"
        else -> "?"
    }

    // ── 転送クリーンアップ(全件) ─────────────────────────────────────
    private fun releaseAllTransfers() {
        outgoingFiles.values.forEach { cleanupOutgoing(it) }
        outgoingFiles.clear()
        incomingFiles.values.forEach { cleanupIncoming(it) }
        incomingFiles.clear()
    }

    // ── stopSession ──────────────────────────────────────────────────
    @PluginMethod
    fun stopSession(call: PluginCall) {
        releaseAllTransfers()
        publishSession?.close()
        subscribeSession?.close()
        publishSession = null
        subscribeSession = null
        peerHandles.clear()
        pendingMsgTokens.clear()
        call.resolve(JSObject().put("status", "stopped"))
    }

    // ── プラグイン破棄時 ──────────────────────────────────────────────
    override fun handleOnDestroy() {
        releaseAllTransfers()
        publishSession?.close()
        subscribeSession?.close()
        awareSession?.close()
        ioExecutor.shutdownNow()
        super.handleOnDestroy()
    }
}
