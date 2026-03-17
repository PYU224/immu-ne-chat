package chat.immunechat.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.aware.*
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.annotation.RequiresApi
import com.getcapacitor.*
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.IOException
import java.net.ServerSocket
import java.util.concurrent.ConcurrentHashMap

private const val TAG = "WifiAwarePlugin"
private const val SERVICE_NAME = "immunechat"

@CapacitorPlugin(name = "WifiAware")
@RequiresApi(Build.VERSION_CODES.O)
class WifiAwarePlugin : Plugin() {

    // ── セッション管理 ──────────────────────────────────
    private var awareManager: WifiAwareManager? = null
    private var awareSession: WifiAwareSession? = null
    private var publishSession: PublishDiscoverySession? = null
    private var subscribeSession: SubscribeDiscoverySession? = null

    private var myPeerId: String = ""
    // peerId → PeerHandle マッピング
    private val peerHandles = ConcurrentHashMap<String, PeerHandle>()
    // peerId → セッション種別（"publish" or "subscribe"）
    private val peerSessionType = ConcurrentHashMap<String, String>()

    // TCP用ポート管理
    private var serverSocket: ServerSocket? = null
    private var serverPort: Int = 0

    private val mainHandler = Handler(Looper.getMainLooper())

    // ── 初期化 ──────────────────────────────────────────

    // ── JSデバッグログ転送 ───────────────────────────────
    private fun logToJS(level: String, msg: String, detail: String = "") {
        Log.d(TAG, "[$level] $msg $detail")
        val obj = JSObject()
            .put("level", level)
            .put("msg", msg)
            .put("detail", detail)
        notifyListeners("diagnosticLog", obj)
    }

    override fun load() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            Log.w(TAG, "WiFi Aware requires API 26+")
            return
        }
        awareManager = context.getSystemService(Context.WIFI_AWARE_SERVICE) as? WifiAwareManager
    }

    // ── デバイス対応チェック ────────────────────────────
    @PluginMethod
    fun isAvailable(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.resolve(JSObject().put("available", false).put("reason", "API < 26"))
            return
        }
        val mgr = awareManager
        if (mgr == null) {
            call.resolve(JSObject().put("available", false).put("reason", "no_service"))
            return
        }
        call.resolve(JSObject().put("available", mgr.isAvailable))
    }

    // ── Publish（ホスト側） ─────────────────────────────
    @PluginMethod
    fun startPublish(call: PluginCall) {
        val myId = call.getString("peerId") ?: run {
            call.reject("peerId required"); return
        }
        myPeerId = myId

        val mgr = awareManager ?: run { call.reject("WiFi Aware not available"); return }

        mgr.attach(object : AttachCallback() {
            override fun onAttached(session: WifiAwareSession) {
                awareSession = session

                val config = PublishConfig.Builder()
                    .setServiceName(SERVICE_NAME)
                    .setServiceSpecificInfo(myId.toByteArray())
                    .build()

                session.publish(config, object : DiscoverySessionCallback() {
                    override fun onPublishStarted(pubSession: PublishDiscoverySession) {
                        publishSession = pubSession
                        Log.d(TAG, "Publish started")
                        call.resolve(JSObject().put("status", "publishing"))
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        // 受信したpeerHandleを記録（Publisher側はここで初めてSubscriberを知る）
                        val msg = try { org.json.JSONObject(String(message)) } catch (e: Exception) { null }
                        val senderId = msg?.optString("_from") ?: run {
                            peerHandles.entries.firstOrNull { it.value == peerHandle }?.key
                                ?: "peer_pub_${System.currentTimeMillis()}"
                        }
                        if (!peerHandles.containsKey(senderId)) {
                            peerHandles[senderId] = peerHandle
                            peerSessionType[senderId] = "publish"
                        }
                        handleIncomingMessage(peerHandle, message)
                    }

                    override fun onSessionTerminated() {
                        logToJS("warn", "WiFi Aware: Publish session terminated")
                        notifyListeners("sessionTerminated", JSObject())
                    }
                }, mainHandler)
            }

            override fun onAttachFailed() {
                call.reject("WiFi Aware attach failed")
            }
        }, mainHandler)
    }

    // ── Subscribe（発見側） ─────────────────────────────
    @PluginMethod
    fun startSubscribe(call: PluginCall) {
        val myId = call.getString("peerId") ?: run {
            call.reject("peerId required"); return
        }

        val mgr = awareManager ?: run { call.reject("WiFi Aware not available"); return }

        mgr.attach(object : AttachCallback() {
            override fun onAttached(session: WifiAwareSession) {
                awareSession = session

                val config = SubscribeConfig.Builder()
                    .setServiceName(SERVICE_NAME)
                    .build()

                session.subscribe(config, object : DiscoverySessionCallback() {
                    override fun onSubscribeStarted(subSession: SubscribeDiscoverySession) {
                        subscribeSession = subSession
                        Log.d(TAG, "Subscribe started")
                        call.resolve(JSObject().put("status", "subscribing"))
                    }

                    override fun onServiceDiscovered(
                        peerHandle: PeerHandle,
                        serviceSpecificInfo: ByteArray,
                        matchFilter: List<ByteArray>
                    ) {
                        val peerId = String(serviceSpecificInfo)
                        peerHandles[peerId] = peerHandle
                        logToJS("success", "WiFi Aware: Peer discovered", peerId)
                        peerHandles[peerId] = peerHandle
                        peerSessionType[peerId] = "subscribe"  // subscribeセッションで発見

                        notifyListeners("peerDiscovered", JSObject()
                            .put("peerId", peerId)
                        )
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        handleIncomingMessage(peerHandle, message)
                    }

                    override fun onSessionTerminated() {
                        notifyListeners("sessionTerminated", JSObject())
                        // セッション終了時に自動再起動（ハンドラに遅延実行）
                        mainHandler.postDelayed({
                            val myId = peerHandles.entries
                                .firstOrNull { peerSessionType[it.key] == "subscribe" }?.key
                                ?: return@postDelayed
                            subscribeSession = null
                            peerHandles.entries.removeIf { peerSessionType[it.key] == "subscribe" }
                            // 再Subscribe
                            awareSession?.let { session ->
                                val config = SubscribeConfig.Builder()
                                    .setServiceName(SERVICE_NAME)
                                    .build()
                                session.subscribe(config, object : DiscoverySessionCallback() {
                                    override fun onSubscribeStarted(subSession: SubscribeDiscoverySession) {
                                        subscribeSession = subSession
                                        logToJS("success", "WiFi Aware: Subscribe restarted")
                                    }
                                    override fun onServiceDiscovered(ph: PeerHandle, ssi: ByteArray, mf: List<ByteArray>) {
                                        val pid = String(ssi)
                                        peerHandles[pid] = ph
                                        peerSessionType[pid] = "subscribe"
                                        logToJS("success", "WiFi Aware: Peer re-discovered", pid)
                                        notifyListeners("peerDiscovered", JSObject().put("peerId", pid))
                                    }
                                    override fun onMessageReceived(ph: PeerHandle, message: ByteArray) {
                                        handleIncomingMessage(ph, message)
                                    }
                                    override fun onSessionTerminated() {
                                        notifyListeners("sessionTerminated", JSObject())
                                    }
                                }, mainHandler)
                            }
                        }, 2000)
                    }
                }, mainHandler)
            }

            override fun onAttachFailed() {
                call.reject("WiFi Aware attach failed")
            }
        }, mainHandler)
    }

    // ── メッセージ送信 ──────────────────────────────────
    @PluginMethod
    fun sendMessage(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val data   = call.getString("data")   ?: run { call.reject("data required"); return }
        val mid    = call.getString("mid") ?: java.util.UUID.randomUUID().toString()

        val peerHandle = peerHandles[peerId] ?: run {
            call.reject("Peer not found: $peerId"); return
        }

        // _mid/_via/_from ラッパー付与（重複排除対応、Publisher側でのpeerId特定用）
        val wrapped = JSONObject()
            .put("_mid", mid)
            .put("_via", "aware")
            .put("_from", peerId.let { pid ->
                // 自分のpeerIdを_fromに入れる（相手がPublisherの場合に使用）
                // 自分はsubscribeで相手を発見した = 相手のpeerIdがpeerId変数
                // 自分自身のpeerIdは直接取れないが、相手の逆引きとして機能する
                myPeerId
            })
            .put("content", data)
            .toString()

        // peerHandleを取得したセッションを使用（セッション間違いで届かなくなるのを防ぐ）
        val sessionType = peerSessionType[peerId] ?: "subscribe"
        val session = if (sessionType == "publish") {
            publishSession ?: subscribeSession
        } else {
            subscribeSession ?: publishSession
        } ?: run {
            call.reject("No active discovery session"); return
        }

        // メッセージIDをユニークな整数に変換（NAN API要件）
        val msgId = (mid.hashCode() and 0x7FFFFFFF)
        session.sendMessage(peerHandle, msgId, wrapped.toByteArray())
        call.resolve(JSObject().put("mid", mid).put("status", "sent"))
    }

    // ── TCP用ネットワーク確立（ファイル転送向け） ────────
    @PluginMethod
    fun requestNetwork(call: PluginCall) {
        val peerId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val peerHandle = peerHandles[peerId] ?: run {
            call.reject("Peer not found: $peerId"); return
        }

        val session = publishSession ?: subscribeSession ?: run {
            call.reject("No active session"); return
        }

        try {
            serverSocket = ServerSocket(0)
            serverPort = serverSocket!!.localPort
        } catch (e: IOException) {
            call.reject("ServerSocket failed: ${e.message}"); return
        }

        val networkSpecifier = WifiAwareNetworkSpecifier.Builder(session, peerHandle)
            .setPskPassphrase("immunechat-tcp")
            .setPort(serverPort)
            .build()

        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
            .setNetworkSpecifier(networkSpecifier)
            .build()

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        cm.requestNetwork(request, object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                Log.d(TAG, "WiFi Aware network available for $peerId")
                notifyListeners("networkAvailable", JSObject()
                    .put("peerId", peerId)
                    .put("port", serverPort)
                )
            }

            override fun onLost(network: Network) {
                notifyListeners("networkLost", JSObject().put("peerId", peerId))
            }

            override fun onUnavailable() {
                notifyListeners("networkUnavailable", JSObject().put("peerId", peerId))
            }
        })

        call.resolve(JSObject().put("status", "requesting").put("port", serverPort))
    }

    // ── セッション停止 ──────────────────────────────────
    @PluginMethod
    fun stopSession(call: PluginCall) {
        publishSession?.close()
        subscribeSession?.close()
        awareSession?.close()
        serverSocket?.close()

        publishSession = null
        subscribeSession = null
        awareSession = null
        serverSocket = null
        peerHandles.clear()

        call.resolve(JSObject().put("status", "stopped"))
    }

    // ── 受信メッセージ処理（内部） ─────────────────────
    private fun handleIncomingMessage(peerHandle: PeerHandle, raw: ByteArray) {
        try {
            val json    = JSONObject(String(raw))
            val mid     = json.optString("_mid")
            val via     = json.optString("_via", "aware")
            val content = json.optString("content")
            // 送信者が_fromに自分のpubkeyを入れているのでそれを使用
            val fromField = json.optString("_from").takeIf { it.isNotEmpty() }

            val peerId = fromField
                ?: peerHandles.entries.firstOrNull { it.value == peerHandle }?.key
                ?: run {
                    // フォールバック: peerHandleを登録して後で名前解決できるよう保持
                    val tempId = "peer_${System.currentTimeMillis()}"
                    peerHandles[tempId] = peerHandle
                    peerSessionType[tempId] = "unknown"
                    Log.w(TAG, "Could not resolve peerId from _from or peerHandles, using tempId")
                    tempId
                }

            // _fromがあれば正式なpeerHandleとしてpeerHandlesに登録
            // ※ 既にpeerSessionTypeが設定されている場合は上書きしない（返信方向が変わるのを防ぐ）
            if (fromField != null && !peerHandles.containsKey(fromField)) {
                peerHandles[fromField] = peerHandle
                // どちらのセッションでこのpeerHandleを受け取ったかを記録
                val sessionType = when {
                    publishSession != null && subscribeSession == null -> "publish"
                    subscribeSession != null && publishSession == null -> "subscribe"
                    // 両方ある場合: onMessageReceivedを呼んだのがどちらか判定できないためフォールバック
                    else -> peerSessionType.getOrDefault(fromField, "subscribe")
                }
                peerSessionType[fromField] = sessionType
            } else if (fromField != null && peerHandles.containsKey(fromField)) {
                // peerHandleが変わった場合（セッション再起動後）は更新
                peerHandles[fromField] = peerHandle
            }

            logToJS("info", "messageReceived from $peerId")

            notifyListeners("messageReceived", JSObject()
                .put("mid", mid)
                .put("via", via)
                .put("content", content)
                .put("peerId", peerId)
            )

        } catch (e: Exception) {
            Log.e(TAG, "Failed to parse message: ${e.message}")
        }
    }

    // ── プラグイン破棄時 ──────────────────────────────
    override fun handleOnDestroy() {
        publishSession?.close()
        subscribeSession?.close()
        awareSession?.close()
        serverSocket?.close()
        super.handleOnDestroy()
    }
}
