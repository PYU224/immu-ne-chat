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

    // peerId → PeerHandle マッピング
    private val peerHandles = ConcurrentHashMap<String, PeerHandle>()
    // 送信中メッセージ追跡 (token → Pair(mid, peerId)) onMessageSendFailed用
    private val pendingMsgTokens = ConcurrentHashMap<Int, Pair<String, String>>()

    // TCP用ポート管理
    private var serverSocket: ServerSocket? = null
    private var serverPort: Int = 0

    private val mainHandler = Handler(Looper.getMainLooper())

    // ── 初期化 ──────────────────────────────────────────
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
                        handleIncomingMessage(peerHandle, message)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        val (mid, _) = pendingMsgTokens.remove(messageId) ?: return
                        Log.d(TAG, "Message send succeeded: mid=$mid")
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        val (mid, peerId) = pendingMsgTokens.remove(messageId) ?: return
                        Log.w(TAG, "Message send failed: mid=$mid peerId=$peerId")
                        notifyListeners("messageSendFailed", JSObject()
                            .put("mid", mid)
                            .put("peerId", peerId)
                        )
                    }

                    override fun onSessionTerminated() {
                        Log.d(TAG, "Publish session terminated")
                        // セッション終了時にpeerHandlesをクリア（古いハンドルを使い続けないため）
                        peerHandles.clear()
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
                        Log.d(TAG, "Peer discovered: $peerId")

                        notifyListeners("peerDiscovered", JSObject()
                            .put("peerId", peerId)
                        )
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        handleIncomingMessage(peerHandle, message)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        pendingMsgTokens.remove(messageId)
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        val (mid, peerId) = pendingMsgTokens.remove(messageId) ?: return
                        Log.w(TAG, "[Sub] Message send failed: mid=$mid")
                        notifyListeners("messageSendFailed", JSObject()
                            .put("mid", mid)
                            .put("peerId", peerId)
                        )
                    }

                    override fun onSessionTerminated() {
                        peerHandles.clear()
                        notifyListeners("sessionTerminated", JSObject())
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

        // _mid/_via ラッパー付与（重複排除対応）
        val wrapped = JSONObject()
            .put("_mid", mid)
            .put("_via", "aware")
            .put("content", data)
            .toString()

        val session = publishSession ?: subscribeSession ?: run {
            call.reject("No active discovery session"); return
        }

        // onMessageSendFailed でサイレント失敗を検出するため messageId を登録
        val msgToken = (System.currentTimeMillis() % Int.MAX_VALUE).toInt()
        pendingMsgTokens[msgToken] = Pair(mid, peerId)

        session.sendMessage(peerHandle, msgToken, wrapped.toByteArray())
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

            val peerId = peerHandles.entries
                .firstOrNull { it.value == peerHandle }?.key ?: run {
                    val tempId = "peer_${System.currentTimeMillis()}"
                    peerHandles[tempId] = peerHandle
                    tempId
                }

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
