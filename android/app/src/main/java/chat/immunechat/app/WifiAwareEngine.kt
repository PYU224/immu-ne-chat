package chat.immunechat.app

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.aware.*
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.OpenableColumns
import android.util.Base64
import android.util.Log
import androidx.activity.result.ActivityResult
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import chat.immunechat.blemesh.BackgroundDiagnostics
import chat.immunechat.blemesh.MessageNotifier
import com.getcapacitor.*
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.io.*
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import java.security.MessageDigest
import java.security.SecureRandom

private const val TAG          = "WifiAwarePlugin"
private const val SERVICE_NAME = "immunechat"
// 2026-07-18: 固定PSK("immunechat-tcp"・全端末共通)は削除。
// PSKはJS層がNIP-44会話鍵から導出したペア固有値をsendFile/acceptFileで渡す。

@RequiresApi(Build.VERSION_CODES.O)
class WifiAwareEngine(val context: Context) {
    // Called only by LocalRuntime through its authenticated, BLE-only control channel.
    var sendHandshakeControl: ((String, String, String) -> Boolean)? = null
    var receiveReadyFollowup: ((String, String) -> Unit)? = null
    /** A short text or receipt that arrived in one follow-up frame. */
    var receiveTextFollowup: ((String, String) -> Unit)? = null
    var handshakeBleAvailable: (() -> Boolean)? = null
    var handshakePowerState: (() -> String)? = null
    private val handshakeAssist = FileHandshakeAssist { SystemClock.elapsedRealtime() }
    private val discoveryFreshness = NanDiscoveryFreshness { SystemClock.elapsedRealtime() }
    private var lastPathRediscovery = -10_000L
    private var subscribeEpoch = 0
    private var publishEpoch = 0
    private var closed = false
    private val sessionOwner = AwareSessionOwner<WifiAwareSession> { session ->
        closeAwareSession("attach") { session.close() }
    }
    private fun lifecycleDiagnostic(stage: String, detail: String = "") {
        BackgroundDiagnostics.record(context, stage, "aware", detail =
            "engine=${System.identityHashCode(this)} generation=${sessionOwner.generation} closed=$closed $detail")
    }


    /** Android may have already invalidated the uid/client mapping before this callback. */
    private fun closeAwareSession(kind: String, close: () -> Unit) {
        runAwareOperation({ error ->
            lifecycleDiagnostic("aware_session_close_rejected", "kind=$kind error=${error.javaClass.simpleName}")
            Log.w(TAG, "Aware $kind already invalid while closing: ${error.javaClass.simpleName}")
        }, close)
    }

    private fun releaseDiscoverySessions() {
        // Detach ownership first: a failed Binder close must not retain stale sessions or
        // prevent the other discovery session / parent attach from being released.
        val pub = publishSession; val sub = subscribeSession
        activePublishConfig = null
        publishSession = null; subscribeSession = null
        pub?.let { closeAwareSession("publish") { it.close() } }
        sub?.let { closeAwareSession("subscribe") { it.close() } }
    }


    fun retryHandshakeAssist() {
        handshakeAssist.due().forEach { item ->
            val active = if (item.kind == "nan_accept") incomingFiles[item.gid]?.let {
                it.peerId == item.peer && it.netCb == null
            } == true else outgoingFiles[item.gid]?.let {
                it.peerId == item.peer && it.netCb != null && it.clientSocket == null
            } == true
            if (!active) { handshakeAssist.remove(item.gid); return@forEach }
            val queued = sendHandshakeControl?.invoke(item.peer, item.gid, item.kind) == true
            fileDiagnostic(item.gid, item.peer, "handshake_ble_attempt", "control",
                "kind=${item.kind} attempt=${item.attempt} queued=$queued ${powerDetail()}")
        }
    }

    /** The caller has already authenticated/decrypted the peer and checked replay/expiry. */
    fun receiveHandshakeControl(peer: String, gid: String, kind: String, supportsRearm: Boolean = false) {
        if (kind == "nan_rearm" || kind == "nan_rearmed") {
            receiveRearm(peer, gid, kind)
            return
        }
        val owner = if (kind == "nan_accept") preparedFiles[gid]?.peerId ?: outgoingFiles[gid]?.peerId
            else incomingFiles[gid]?.peerId
        val version = if (kind == "nan_accept") preparedFiles[gid]?.protocolVersion ?: outgoingFiles[gid]?.protocolVersion
            else incomingFiles[gid]?.protocolVersion
        if (owner != peer || version != 2) return
        fileDiagnostic(gid, peer, "handshake_ble_received", "control", "kind=$kind ${powerDetail()}")
        if (kind == "nan_accept") {
            val entry = findEntryForRole(peer, wantPublish = true)
            when (bleConsentResponder(owner, peer, version, entry != null, publishSession != null, Build.VERSION.SDK_INT)) {
                BleConsentResponder.IGNORE -> return
                BleConsentResponder.WAIT -> {
                    fileDiagnostic(gid, peer, "handshake_waiting_role", "control", "role=publish session=${publishSession!=null} sdk=${Build.VERSION.SDK_INT}")
                    return
                }
                BleConsentResponder.PEER_BOUND -> onFileAccept(gid, entry!!.session, entry.handle, peerCanRediscover = supportsRearm)
                BleConsentResponder.PSK_PUBLISH -> {
                    fileDiagnostic(gid, peer, "handshake_ble_psk_responder", "control", "consent=authenticated peerHandle=missing")
                    onFileAccept(gid, publishSession, null, authenticatedBle = true, peerCanRediscover = supportsRearm)
                }
            }
        } else if (kind == "nan_ready") {
            startIncomingDataPath(gid, supportsRearm)
        }
    }

    private fun powerDetail(): String {
        val pm = context.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
        return "interactive=${pm.isInteractive} idle=${pm.isDeviceIdleMode} powerSave=${pm.isPowerSaveMode} ${handshakePowerState?.invoke().orEmpty()}"
    }

    var persistAttachment: ((JSObject) -> Unit)? = null
    var eventSink: ((String, JSObject) -> Unit)? = null
    private fun notifyListeners(name: String, data: JSObject) { eventSink?.invoke(name, data) }
    private fun hasListeners(name: String) = eventSink != null
    // Discovery callbacks run on mainHandler, shared with LocalRuntime's transfer registry.
    var discoveryObserver: ((String, String?) -> Unit)? = null
    fun discoveryDetail(peer: String): String =
        "engine=${System.identityHashCode(this)} generation=${sessionOwner.generation} " +
        "publish=${System.identityHashCode(publishSession)} subscribe=${System.identityHashCode(subscribeSession)} " +
        "hasPublishHandle=${findEntryForRole(peer, true) != null} hasSubscribeHandle=${findEntryForRole(peer, false) != null} " +
        "freshSubscribePeer=${hasFreshAttachmentPeer(peer)} interactive=${(context.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager).isInteractive}"

    internal fun hasFreshAttachmentPeer(peer: String) = freshDataPathEntry(peer) != null
    fun hasPeer(peer: String) = findEntryForRole(peer, true) != null || findEntryForRole(peer, false) != null
    fun isBusy() = pathRequests.isNotEmpty() || preparedFiles.isNotEmpty() || incomingFiles.isNotEmpty() || outgoingFiles.isNotEmpty()

    private val attachmentTerminals = AttachmentTerminals { SystemClock.elapsedRealtime() }
    @Synchronized fun fileTransferPeer(gid: String): String? = preparedFiles[gid]?.peerId ?: outgoingFiles[gid]?.peerId ?: incomingFiles[gid]?.peerId
    @Synchronized fun fileTerminalState(peer: String, gid: String) = attachmentTerminals.state(peer, gid)


    // ── セッション管理 ──────────────────────────────────────────────
    private var awareManager:    WifiAwareManager?        = null
    private var awareStateReceiverRegistered = false
    private val awareStateReceiver = object : BroadcastReceiver() {
        override fun onReceive(receiverContext: Context?, intent: Intent?) {
            if (intent?.action != WifiAwareManager.ACTION_WIFI_AWARE_STATE_CHANGED) return
            handleAwareAvailabilityChanged("state_changed")
        }
    }
    private val awareSession: WifiAwareSession? get() = sessionOwner.session
    private var publishSession:  PublishDiscoverySession?  = null
    private var activePublishConfig: PublishConfig? = null
    private val publishStarting = AtomicBoolean(false)

    /** 自分のpubkey(64hex)。startPublish時に記録し、file_accept の "s" に載せる。 */
    @Volatile private var selfPubkey: String? = null
    private var subscribeSession: SubscribeDiscoverySession? = null
    private val subscribeStarting = AtomicBoolean(false)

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
        /** 通常sendMessageだけが保持する。制御メッセージは転送本体のcallで完了する。 */
        val call: NativeCall? = null,
        val enqueuedElapsedMs: Long = SystemClock.elapsedRealtime(),
    )
    private val pendingMsgTokens = ConcurrentHashMap<Int, PendingSend>()
    private val pendingMsgTimeouts = ConcurrentHashMap<Int, Runnable>()
    private val msgTokenCounter  = AtomicInteger(1)
    private val MAX_SEND_ATTEMPTS = 3
    private val sendFailureWindows = ConcurrentHashMap<String, MutableList<Long>>()
    private val SEND_FAILURE_WINDOW_MS = 20_000L
    private val SEND_FAILURES_BEFORE_REDISCOVERY = 3

    private fun shouldRediscoverAfterFailure(peerId: String): Boolean {
        val now = SystemClock.elapsedRealtime()
        val times = sendFailureWindows.getOrPut(peerId) { mutableListOf() }
        return synchronized(times) {
            times.removeAll { now - it > SEND_FAILURE_WINDOW_MS }
            times.add(now)
            times.size >= SEND_FAILURES_BEFORE_REDISCOVERY
        }
    }

    /** WifiAware sendMessageはenqueue後、成功/失敗callbackが数十秒遅れることがある。
     * callbackが消失してPromiseやファイル握手が永久に残らないよう監視する。 */
    private fun trackPendingSend(token: Int, ps: PendingSend) {
        pendingMsgTokens[token] = ps
        traceControlSend(ps, "nan_control_attempt", "token=$token")
        val timeout = Runnable {
            val expired = pendingMsgTokens.remove(token) ?: return@Runnable
            pendingMsgTimeouts.remove(token)
            Log.w(TAG, "send callback timeout mid=${expired.mid} token=$token")
            handleNativeSendFailure("Timeout", expired)
        }
        pendingMsgTimeouts[token] = timeout
        val recoveringMeta = ps.mid.startsWith("filemeta_") &&
            preparedFiles[ps.mid.removePrefix("filemeta_")]?.metadataRecovery != null
        mainHandler.postDelayed(timeout, if (recoveringMeta) NanMetadataRecovery.CALLBACK_MS else SEND_CALLBACK_TIMEOUT_MS)
    }

    private fun takePendingSend(token: Int): PendingSend? {
        pendingMsgTimeouts.remove(token)?.let { mainHandler.removeCallbacks(it) }
        return pendingMsgTokens.remove(token)
    }

    private fun controlObsolete(ps: PendingSend): Boolean = when {
        ps.mid.startsWith("fileaccept_") -> incomingFiles[ps.mid.removePrefix("fileaccept_")]?.pathRecovery?.hasStarted() == true || !incomingFiles.containsKey(ps.mid.removePrefix("fileaccept_"))
        ps.mid.startsWith("fileready_") -> outgoingFiles[ps.mid.removePrefix("fileready_")]?.clientSocket != null || !outgoingFiles.containsKey(ps.mid.removePrefix("fileready_"))
        ps.mid.startsWith("filemeta_") -> preparedFiles[ps.mid.removePrefix("filemeta_")]?.accepted == true || outgoingFiles[ps.mid.removePrefix("filemeta_")]?.serverSocket != null || (!preparedFiles.containsKey(ps.mid.removePrefix("filemeta_")) && !outgoingFiles.containsKey(ps.mid.removePrefix("filemeta_")))
        else -> false
    }

    private fun traceControlSend(ps: PendingSend, stage: String, extra: String = "") {
        val prefix = listOf("fileaccept_", "fileready_", "filemeta_").firstOrNull { ps.mid.startsWith(it) } ?: return
        fileDiagnostic(ps.mid.removePrefix(prefix), ps.peerId, stage, "control",
            "kind=$prefix attempt=${ps.attempt} elapsedMs=${SystemClock.elapsedRealtime()-ps.enqueuedElapsedMs} " +
            "session=${sessionName(ps.entry.session)} sessionId=${System.identityHashCode(ps.entry.session)} handleId=${System.identityHashCode(ps.entry.handle)} " +
            "obsolete=${controlObsolete(ps)} $extra ${powerDetail()}")
    }

    /** subscribe張り直しの最短間隔。連発すると逆に発見できなくなる。 */
    private val REDISCOVERY_MIN_INTERVAL_MS = 10_000L

    /** ハンドルを先頭(最優先)に登録する。受信・再発見したハンドル=
     * 現在生きている証明なので、常に最新を先頭に保つ。 */
    private fun registerHandleFront(peerId: String, handle: PeerHandle, session: DiscoverySession) {
        if (session !== publishSession && session !== subscribeSession) return
        val list = peerHandles.getOrPut(peerId) { mutableListOf() }
        synchronized(list) {
            list.removeAll { it.handle == handle && it.session == session }
            list.add(0, PeerHandleEntry(handle, session))

            // ── セッション種別ごとに保持する (2026-08-13 修正) ──────────────
            // 旧実装は「上限4を超えたら末尾から削除」だったため、
            // 片方のセッション(例: subscribe)のハンドルが連続して
            // 登録されると、もう片方(publish)が全て押し出されていた。
            //
            // DataPathの役割は
            //   publish   = Responder(送信側)
            //   subscribe = Initiator(受信側)
            // とセッション種別で決まるため、どちらか一方が消えると
            // findEntryForRole が null を返し、
            //   [accept_no_sub_handle] / [responder_open]
            // といった形で握手が壊れる(2026-08-13 16:19:51 実測)。
            //
            // 種別ごとに独立した上限(各2)を設け、互いを追い出さないようにする。
            fun prune(isPub: Boolean) {
                var seen = 0
                val it = list.listIterator()
                while (it.hasNext()) {
                    val e = it.next()
                    if ((e.session is PublishDiscoverySession) != isPub) continue
                    seen++
                    if (seen > 2) it.remove()
                }
            }
            prune(true)
            prune(false)
        }
    }

    /** 役割別にPeerHandleEntryを選ぶ (2026-08-07 追加)
     *
     * 【なぜ必要か】
     * NAN DataPath の役割は「NetworkSpecifier に渡す DiscoverySession の型」で
     * 決まる。SubscribeDiscoverySession を渡せば Initiator(接続しに行く側)、
     * PublishDiscoverySession を渡せば Responder(待ち受ける側)になる。
     * DataPath は「片方がInitiator・片方がResponder」でないと成立しない。
     *
     * 旧実装は送受信どちらも peerHandles の先頭(= メッセージ送受信の都合で
     * subscribe が優先登録される)をそのまま使っていたため、
     * 両端末とも Initiator になり、ネゴシエーションが永久に成立しなかった。
     * 実測(2026-08-07 21:39)では requestNetwork 後に onAvailable も
     * onUnavailable も一切呼ばれず、30秒タイムアウトするだけだった。
     *
     * また setPort() は Responder(publish) でしか有効でないため、
     * 送信側が subscribe セッションに setPort していたのも無効だった。
     *
     * 役割の割り当て:
     *   ファイル送信側 → Responder → publishSession  + setPort
     *   ファイル受信側 → Initiator → subscribeSession (ポート指定なし)
     */
    private fun findEntryForRole(peerId: String, wantPublish: Boolean): PeerHandleEntry? {
        val list = peerHandles[peerId] ?: return null
        return synchronized(list) {
            list.firstOrNull {
                if (wantPublish) it.session === publishSession
                else it.session === subscribeSession
            }
        }
    }

    private fun forgetDiscoverySession(session: DiscoverySession) {
        discoveryFreshness.forget(session)
        peerHandles.values.forEach { list -> synchronized(list) { list.removeAll { it.session === session } } }
        discoveryObserver?.invoke("session_forgotten_${System.identityHashCode(session)}", null)
    }

    private fun serviceLost(session: DiscoverySession?, handle: PeerHandle, reason: Int) {
        if (session == null || (session !== subscribeSession && session !== publishSession)) return
        discoveryFreshness.lost(session, handle)
        peerHandles.forEach { (peer, list) ->
            val removed = synchronized(list) { list.removeAll { it.session === session && it.handle == handle } }
            if (removed) {
                discoveryObserver?.invoke("lost_$reason", peer)
                peerDiscoveredDebounce.remove(peer)
                fileDiagnostic("unknown", peer, "nan_discovery_lost", "control", "reason=$reason session=${sessionName(session)}")
                if (!hasPeer(peer)) notifyListeners("peerHandleLost", JSObject().put("peerId", peer))
            }
        }
    }

    private fun freshDataPathEntry(peer: String): PeerHandleEntry? = peerHandles[peer]?.let { list ->
        synchronized(list) { list.firstOrNull { it.session === subscribeSession && discoveryFreshness.fresh(it.session, it.handle) } }
    }

    /** Only restart discovery after releasing the failed request. Preserve publish and live paths. */
    private fun refreshIncomingDiscovery(inc: IncomingFile): Boolean {
        if (incomingFiles[inc.gid] !== inc || inc.netCb != null || inc.connecting) return false
        if (outgoingFiles.isNotEmpty() || preparedFiles.isNotEmpty() ||
            incomingFiles.values.any { it !== inc } ||
            pendingMsgTokens.values.any { it.entry.session === subscribeSession }) return false
        if (subscribeStarting.get()) return false
        val now = SystemClock.elapsedRealtime()
        // One coordinated retry may need a second subscription within the normal cooldown.
        if (!inc.pathRecovery.requiresNewSubscription(subscribeEpoch) &&
            now - lastPathRediscovery < REDISCOVERY_MIN_INTERVAL_MS) return false
        val self = selfPubkey ?: return false
        lastPathRediscovery = now
        val old = subscribeSession
        subscribeSession = null // stale close callbacks must not abort the retained approved transfer
        old?.let { forgetDiscoverySession(it); try { it.close() } catch (_: Exception) {} }
        peerDiscoveredDebounce.clear()
        fileDiagnostic(inc.gid, inc.peerId, "nan_datapath_rediscovery", "incoming", "attempt=${inc.pathRecovery.attempt}")
        startSubscribe(NativeCall(JSONObject().put("peerId", self), {}, { error ->
            fileDiagnostic(inc.gid, inc.peerId, "nan_rediscovery_failed", "incoming", error)
        }))
        return true
    }

    /** 失敗したエントリを退避し、次の候補があれば同一payloadを自動再送する。
     * 全候補が尽きた場合のみJSへmessageSendFailedを通知する。
     *
     * ── 最後の1本を消さない (2026-08-07 修正) ──────────────────────────
     * 旧実装は失敗したハンドルを無条件に removeAll していたため、
     * ハンドルが1本しか無い状態で1回でも送信に失敗すると
     * peerHandles[peerId] が空リストになり、以降 firstOrNull() が
     * 永久に null を返して "Peer not found" が固定化していた。
     *
     * 復活経路は onServiceDiscovered / 受信メッセージの "s" /
     * onMessageSendSucceeded の3つしかなく、NANのサービス発見は
     * 一度マッチすると再発火しないため、送信不能 → ハンドル復活不能 の
     * デッドロックになる(2026-08-07 実測: 5分間 Peer not found が継続)。
     *
     * そもそも NAN の送信失敗(code=unknown)は電波混雑や一時的な
     * キュー溢れでも起きるので、「ハンドルが死んだ証拠」ではない。
     * 代替候補があるときだけ降格・除去し、最後の1本は末尾に残す。
     */
    private fun handleNativeSendFailure(tag: String, ps: PendingSend) {
        traceControlSend(ps, "nan_control_failure", if (tag == "Timeout") "reason=callback_timeout" else "reason=callback_failed callbackSession=$tag platformReason=not_provided")
        // BLE may have completed this handshake before the delayed NAN callback arrives.
        if (controlObsolete(ps)) return
        // v2 metadata retains the approved transfer across discovery loss. Its own token
        // and deadline replace the generic alternate-handle loop.
        preparedFiles[ps.mid.removePrefix("filemeta_")]?.takeIf {
            ps.mid.startsWith("filemeta_") && it.metadataRecovery != null
        }?.let { p ->
            if (p.metadataRecovery!!.failed(ps.attempt)) {
                discoveryFreshness.lost(ps.entry.session, ps.entry.handle)
                fileDiagnostic(p.gid, p.peerId, "nan_metadata_retry_wait", "outgoing", "attempt=${ps.attempt} reason=$tag")
                driveMetadata(p)
            }
            return
        }
        var lastOneKept = false
        val list = peerHandles[ps.peerId]
        // Role changes during accept retries can pair two Initiators. Preserve Subscribe.
        if (list != null) {
            synchronized(list) {
                if (list.size <= 1) {
                    // 唯一のハンドル: 消さずに残す(一時的な失敗の可能性が高い)
                    lastOneKept = true
                } else {
                    // 代替があるので失敗分は末尾へ降格(完全削除ではなく優先度を下げる)
                    val failed = list.filter { it.handle == ps.entry.handle && it.session == ps.entry.session }
                    list.removeAll(failed)
                    list.addAll(failed)
                }
            }
        }
        val next = list?.let {
            synchronized(it) { it.firstOrNull { e -> (e.handle != ps.entry.handle || e.session != ps.entry.session) && (!ps.mid.startsWith("fileaccept_") || e.session is SubscribeDiscoverySession) } }
        }
        if (next != null && ps.attempt < MAX_SEND_ATTEMPTS) {
            Log.w(TAG, "[$tag] send failed mid=${ps.mid} — retrying via alternate handle (attempt ${ps.attempt + 1})")
            val token = msgTokenCounter.getAndIncrement()
            trackPendingSend(token, PendingSend(
                ps.mid, ps.peerId, ps.payload, next, ps.attempt + 1, ps.call))
            try {
                next.session.sendMessage(next.handle, token, ps.payload)
                return
            } catch (e: Exception) {
                takePendingSend(token)?.let { traceControlSend(it, "nan_control_throw", "exception=${e.javaClass.simpleName}") }
                Log.w(TAG, "[$tag] alternate handle send threw: ${e.message}")
            }
        }
        Log.w(TAG, "[$tag] send failed mid=${ps.mid} (no alternates left, lastOneKept=$lastOneKept)")
        // 代替が尽きたら再発見を促す。NANのサービス発見は一度マッチすると
        // 再発火しないため、subscribeを張り直さないとハンドルが更新されない。
        if (shouldRediscoverAfterFailure(ps.peerId)) {
            requestRediscovery(ps.peerId)
        } else {
            Log.i(TAG, "rediscovery not triggered by a single transient failure peer=${ps.peerId.take(16)}")
        }

        // Legacy metadata has no retained v2 recovery state.
        if (ps.mid.startsWith("filemeta_")) {
            val gid = ps.mid.removePrefix("filemeta_")
            preparedFiles[gid]?.let { p ->
                Log.w(TAG, "prepared file_meta送信失敗 — 転送を即座に中止 gid=$gid")
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", ps.peerId).put("stage", "meta_send_failed"))
                failPrepared(p, "file_meta send failed (NAN)")
                return
            }
            outgoingFiles[gid]?.let { o ->
                Log.w(TAG, "file_meta送信失敗 — 転送を即座に中止 gid=$gid")
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", ps.peerId).put("stage", "meta_send_failed"))
                failOutgoing(o, "file_meta send failed (NAN)")
                return
            }
        }
        if (ps.mid.startsWith("fileready_")) {
            val gid = ps.mid.removePrefix("fileready_")
            if (handshakeAssist.contains(gid)) return // bounded BLE assistance; transfer timeout remains armed
            outgoingFiles[gid]?.let { o ->
                Log.w(TAG, "file_ready送信失敗 — 転送を即座に中止 gid=$gid")
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", ps.peerId).put("stage", "ready_send_failed"))
                failOutgoing(o, "file_ready send failed (NAN)")
                return
            }
        }
        if (ps.mid.startsWith("fileaccept_")) {
            val gid = ps.mid.removePrefix("fileaccept_")
            if (handshakeAssist.contains(gid)) return
            incomingFiles.remove(gid)?.let { i ->
                Log.w(TAG, "file_accept送信失敗 — 受信を即座に中止 gid=$gid")
                cleanupIncoming(i)
                notifyListeners("fileError", JSObject()
                    .put("peerId", ps.peerId).put("gid", gid)
                    .put("error", "file_accept send failed (NAN)"))
                return
            }
        }

        if (ps.mid.startsWith("filecancel_")) {
            fileDiagnostic(ps.mid.removePrefix("filecancel_"), ps.peerId,
                "cancel_send_failed", "control", "attempt=${ps.attempt} reason=$tag")
            return
        }
        ps.call?.reject("WiFi Aware send failed: $tag")
        // LocalRuntime owns native text and moves on to its next route; JS never sent it.
        if (ps.mid.startsWith(LOCAL_TEXT_PREFIX)) return
        val elapsedMs = (SystemClock.elapsedRealtime() - ps.enqueuedElapsedMs).coerceAtLeast(0L)
        val handleCount = peerHandles[ps.peerId]?.let { synchronized(it) { it.size } } ?: 0
        notifyListeners("messageSendFailed", JSObject()
            .put("mid", ps.mid).put("peerId", ps.peerId)
            .put("reason", "native_send_failed")
            .put("errorCode", tag)
            .put("elapsedMs", elapsedMs)
            .put("session", sessionName(ps.entry.session))
            .put("attempt", ps.attempt)
            .put("peerHandleCount", handleCount)
            .put("pendingNativeSends", pendingMsgTokens.size))
    }

    /** NAN follow-up は enqueue 成功と無線送達成功が別イベントである。
     *  ファイル制御メッセージについては送達成功をJSログへ流し、
     *  file_metaが「Bridge後に消えた」のか「相手側で捨てられた」のかを
     *  両端ログだけで判定できるようにする。 */
    private fun handleNativeSendSuccess(ps: PendingSend) {
        traceControlSend(ps, "nan_control_success")
        if (controlObsolete(ps)) return
        sendFailureWindows.remove(ps.peerId)
        registerHandleFront(ps.peerId, ps.entry.handle, ps.entry.session)
        // 通常メッセージはここまで待って初めてJSのPromiseを完了させる。
        // これによりチャンク送信がAndroidの実キュー速度に追従する。
        ps.call?.resolve(JSObject().put("mid", ps.mid).put("status", "sent"))
        val (gid, stage) = when {
            ps.mid.startsWith("filemeta_") -> {
                val gid = ps.mid.removePrefix("filemeta_")
                preparedFiles[gid]?.let { p ->
                    if (p.metadataRecovery != null && !p.metadataRecovery.succeeded(ps.attempt)) return
                    p.timeoutTask?.let { mainHandler.removeCallbacks(it) }
                    val timeout = Runnable {
                        preparedFiles[gid]?.let { failPrepared(it, "file transfer timed out (no accept)") }
                    }
                    p.timeoutTask = timeout
                    mainHandler.postDelayed(timeout, minOf(HANDSHAKE_TIMEOUT_MS, p.metadataRecovery?.remaining() ?: HANDSHAKE_TIMEOUT_MS))
                } ?: armOutgoingAcceptTimeout(gid)
                gid to "meta_send_succeeded"
            }
            ps.mid.startsWith("fileaccept_") ->
                ps.mid.removePrefix("fileaccept_") to "accept_send_succeeded"
            ps.mid.startsWith("fileready_") ->
                ps.mid.removePrefix("fileready_") to "ready_send_succeeded"
            ps.mid.startsWith("filereject_") ->
                ps.mid.removePrefix("filereject_") to "reject_send_succeeded"
            ps.mid.startsWith("filecancel_") -> {
                fileDiagnostic(ps.mid.removePrefix("filecancel_"), ps.peerId,
                    "cancel_send_succeeded", "control", "attempt=${ps.attempt}")
                return
            }
            ps.mid.startsWith("fileabort_") -> {
                fileDiagnostic(ps.mid.removePrefix("fileabort_"), ps.peerId,
                    "abort_send_succeeded", "control", "attempt=${ps.attempt}")
                return
            }
            else -> return
        }
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", ps.peerId).put("stage", stage)
            .put("detail", "attempt=${ps.attempt}"))
    }

    /** PSKの一致確認用フィンガープリント。
     *  DataPathのPSKが送信側と受信側でズレると、NANのネゴシエーションが
     *  黙って失敗し、エラーも出さず永久に待つ状態になる。
     *  PSK本体をログに出すのは論外なので、SHA-256の先頭8hexだけを出して
     *  両端末のログを突き合わせられるようにする。 */
    private fun pskFingerprint(psk: String): String = try {
        java.security.MessageDigest.getInstance("SHA-256")
            .digest(psk.toByteArray(Charsets.UTF_8))
            .take(4).joinToString("") { "%02x".format(it) }
    } catch (e: Exception) { "??" }

    /** subscribeセッションを張り直し、NANのサービス発見を再発火させる。
     *  短時間に連発すると逆に発見できないので最短間隔を設ける。 */
    @Volatile private var lastRediscoveryAt = 0L

    /** 転送中に先送りした再発見要求。転送完了後に実行する。 */
    @Volatile private var rediscoveryPending: String? = null

    /** 全転送が終わったら、先送りしていた再発見を実行する。 */
    private fun runDeferredRediscovery() {
        if (outgoingFiles.isNotEmpty() || preparedFiles.isNotEmpty() || incomingFiles.isNotEmpty()) return
        val peerId = rediscoveryPending ?: return
        rediscoveryPending = null
        Log.i(TAG, "rediscovery: 転送完了により先送り分を実行 peer=${peerId.take(16)}")
        requestRediscovery(peerId)
    }
    private fun requestRediscovery(peerId: String) {
        // ── 転送中は絶対にセッションを触らない (2026-08-08 追加) ──────────
        // DataPath は「requestNetwork を出したときの DiscoverySession」に
        // 紐付いている。セッションを閉じて作り直すと、進行中の DataPath 交渉も
        // 一緒に無効化される。
        //
        // 実測(2026-08-08 03:12〜03:15)では3回とも同じ形で潰れていた:
        //   03:14:08 sendFile開始
        //   03:14:18 messageSendFailed(file_meta) → requestRediscovery発火
        //   03:14:20 Publish/Subscribe restarted    ← DataPathごと消滅
        //   03:14:38 aware sendFile timeout(30000ms)
        // 自己修復のつもりで入れた処理が、ファイル転送を確実に殺していた。
        //
        // NANのメッセージ送信失敗は一時的なことも多いので、
        // 転送が終わる(成功/失敗どちらでも)まで再発見を先送りする。
        if (outgoingFiles.isNotEmpty() || preparedFiles.isNotEmpty() || incomingFiles.isNotEmpty()) {
            Log.w(TAG, "rediscovery deferred: ファイル転送中 " +
                "(out=${outgoingFiles.size} prepared=${preparedFiles.size} in=${incomingFiles.size}) peer=${peerId.take(16)}")
            notifyListeners("fileProgress", JSObject()
                .put("gid", "").put("peerId", peerId).put("stage", "rediscovery_deferred")
                .put("detail", "out=${outgoingFiles.size} prepared=${preparedFiles.size} in=${incomingFiles.size}"))
            rediscoveryPending = peerId
            return
        }
        val now = System.currentTimeMillis()
        if (now - lastRediscoveryAt < REDISCOVERY_MIN_INTERVAL_MS) {
            Log.d(TAG, "rediscovery suppressed (too soon)")
            return
        }
        lastRediscoveryAt = now
        Log.w(TAG, "requesting rediscovery for ${peerId.take(16)}")
        // このピアの発見デバウンスを解除しないと、再発見してもJSへ通知されない
        peerDiscoveredDebounce.remove(peerId)
        // JS側にも知らせる。peerCap.wifiAware を落とさないと、
        // ネイティブが送れない状態のまま JS が WiFi Aware を選び続け、
        // 「毎回 aware を試して即失敗 → BLE → Nostr」の無駄な巡回になる。
        notifyListeners("peerHandleLost", JSObject().put("peerId", peerId))
        mainHandler.post {
            try {
                subscribeSession?.close()
            } catch (e: Exception) {
                Log.w(TAG, "subscribe close failed: ${e.message}")
            }
            // closeに伴うonSessionTerminatedだけを唯一の再起動通知にする。
            // rediscoveryNeededも同時に出すとJSがSubscribeを二重起動する。
        }
    }

    // sessionTerminated の二重発火防止（PublishとSubscribeが両方呼ぶため最初の1回だけ処理）
    @Volatile private var sessionRestartInProgress = false
    private val sessionRestartLock = Any()

    private fun notifySessionRestartNeeded() {
        synchronized(sessionRestartLock) {
            if (sessionRestartInProgress) return
            sessionRestartInProgress = true
        }
        notifyListeners("sessionTerminated", JSObject())
        mainHandler.postDelayed({ sessionRestartInProgress = false }, 3000)
    }

    // peerDiscovered 重複排除 (peerId → 最終通知時刻ms)
    private val peerDiscoveredDebounce = ConcurrentHashMap<String, Long>()
    private val PEER_DISCOVERED_DEBOUNCE_MS = 5000L

    // ── TCP / ファイル転送 (2026-07-18 全面実装) ──
    // gid単位のハンドシェイク: file_meta → file_accept → DataPath確立 → TCP転送
    private data class OutgoingFile(
        val gid: String, val messageId: String, val peerId: String,
        val fileName: String, val mimeType: String,
        /** v1互換経路だけが保持する。v2添付ではnullでURIから直接読む。 */
        val bytes: ByteArray?, val psk: String, val call: NativeCall,
        val plainSize: Int,
        val sourceUri: Uri? = null,
        val expectedSha256: String? = null,
        val fileKey: ByteArray? = null,
        val protocolVersion: Int = 1,
        /** 診断用の平文処理量。相手での検証・保存完了を意味しない。 */
        @Volatile var diagnosticPlainBytes: Int = 0,
        var serverSocket: ServerSocket? = null,
        @Volatile var clientSocket: Socket? = null,
        var netCb: ConnectivityManager.NetworkCallback? = null,
        var timeoutTask: Runnable? = null,
        var responderRecovery: NanResponderRecovery? = null,
        var retryRequested: Boolean = false,
        var peerCanRediscover: Boolean = false,
        var rearmResponder: (() -> Unit)? = null,
    )
    /**
     * file_metaだけを送った段階の軽量オファー。
     * 大きいByteArrayを持たないので、NAN制御面とCapacitor Bridgeを塞がない。
     */
    private data class PreparedFile(
        val gid: String, val messageId: String, val peerId: String,
        val fileName: String, val mimeType: String, val expectedSize: Int,
        val psk: String, val prepareCall: NativeCall,
        val sourceUri: Uri? = null,
        val expectedSha256: String? = null,
        val fileKey: ByteArray? = null,
        val protocolVersion: Int = 1,
        @Volatile var acceptedSession: DiscoverySession? = null,
        @Volatile var acceptedHandle: PeerHandle? = null,
        @Volatile var accepted: Boolean = false,
        var timeoutTask: Runnable? = null,
        val metadataRecovery: NanMetadataRecovery? = null,
        val metadata: ByteArray? = null,
        var metadataTask: Runnable? = null,
        val discovery: AttachmentDiscovery = AttachmentDiscovery(),
    )
    private data class IncomingFile(
        val gid: String, val messageId: String, val peerId: String,
        val expectedSize: Int, val psk: String,
        val fileName: String? = null,
        val mimeType: String? = null,
        val expectedSha256: String? = null,
        val fileKey: ByteArray? = null,
        val protocolVersion: Int = 1,
        var clientSocket: Socket? = null,
        @Volatile var diagnosticPlainBytes: Int = 0,
        var netCb: ConnectivityManager.NetworkCallback? = null,
        var timeoutTask: Runnable? = null,
        @Volatile var connecting: Boolean = false,
        val pathEnded: java.util.concurrent.CountDownLatch = java.util.concurrent.CountDownLatch(1),
        var peerSupportsRearm: Boolean = false,
        val pathRecovery: NanPathRecovery = NanPathRecovery { SystemClock.elapsedRealtime() },
        var discoveryTask: Runnable? = null,
        var discoveryRequested: Boolean = false,
    )
    private val pathRequests = NanPathRequests<ConnectivityManager.NetworkCallback>()
    private val outgoingFiles = ConcurrentHashMap<String, OutgoingFile>()
    private val preparedFiles = ConcurrentHashMap<String, PreparedFile>()
    private val incomingFiles = ConcurrentHashMap<String, IncomingFile>()
    private val ioExecutor = Executors.newCachedThreadPool()

    /** 観測専用。発生元で時刻を採り、Bridge到着時刻と区別する。
     * fileProgressとは分離し、診断イベントでJSの転送状態を変えない。 */
    private fun fileDiagnostic(
        gid: String, peerId: String, stage: String, direction: String, detail: String = "",
    ) {
        try {
            BackgroundDiagnostics.record(context, stage, "aware", gid, "peer=${peerId.take(16)} direction=$direction $detail")
            notifyListeners("fileDiagnostic", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", stage)
                .put("direction", direction).put("detail", detail)
                .put("nativeTs", System.currentTimeMillis())
                .put("nativeElapsedMs", SystemClock.elapsedRealtime()))
        } catch (e: Exception) {
            // 診断の失敗を送受信の失敗にしない。鍵・URI・本文は記録しない。
            Log.w(TAG, "fileDiagnostic unavailable: ${e.javaClass.simpleName}")
        }
    }

    /** file_metaの無線送達が確認できてからaccept待ちを開始する。
     * enqueue時点から数えると、端末キュー滞留だけで猶予を消費してしまう。 */
    private fun armOutgoingAcceptTimeout(gid: String) {
        val out = outgoingFiles[gid] ?: return
        // A delayed metadata-send callback must not replace the already accepted transfer's deadline.
        if (out.serverSocket != null || out.responderRecovery != null) return
        out.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        val timeout = Runnable {
            val o = outgoingFiles[gid] ?: return@Runnable
            failOutgoing(o, "file transfer timed out (no accept)")
        }
        out.timeoutTask = timeout
        mainHandler.postDelayed(timeout, HANDSHAKE_TIMEOUT_MS)
    }

    /** NAN DataPathと制御用follow-upを同一peerで直列化する。
     *  実機ログではout=1/in=1の最中に47チャンクのACK再送まで重なり、
     *  file_acceptが送達できず双方がタイムアウトしていた。 */
    internal fun hasFileTransferForPeer(peerId: String): Boolean =
        pathRequests.hasPeer(peerId) ||
        outgoingFiles.values.any { it.peerId == peerId } ||
            preparedFiles.values.any { it.peerId == peerId } ||
            incomingFiles.values.any { it.peerId == peerId }

    private fun stopMetadata(p: PreparedFile) {
        p.metadataRecovery?.close()
        p.metadataTask?.let { mainHandler.removeCallbacks(it) }; p.metadataTask = null
        pendingMsgTokens.entries.filter { it.value.mid == "filemeta_${p.gid}" }
            .forEach { takePendingSend(it.key) }
    }

    internal fun refreshApprovedDiscovery(gid: String, peer: String): Boolean =
        refreshSenderSubscription(gid, peer, null)

    private fun refreshSenderSubscription(gid: String, peer: String, prepared: PreparedFile?): Boolean {
        if (closed || subscribeStarting.get() || pathRequests.isNotEmpty()) return false
        if (prepared != null && (preparedFiles[gid] !== prepared || prepared.accepted)) return false
        if (outgoingFiles.isNotEmpty() || incomingFiles.isNotEmpty() ||
            preparedFiles.values.any { it !== prepared } ||
            pendingMsgTokens.values.any { it.entry.session === subscribeSession }) return false
        val now = SystemClock.elapsedRealtime()
        if (now - lastPathRediscovery < REDISCOVERY_MIN_INTERVAL_MS) return false
        val self = selfPubkey ?: return false
        lastPathRediscovery = now
        val old = subscribeSession
        subscribeSession = null
        old?.let { forgetDiscoverySession(it); try { it.close() } catch (_: Exception) {} }
        peerDiscoveredDebounce.clear()
        fileDiagnostic(gid, peer, "nan_metadata_rediscovery", "outgoing",
            "phase=${if (prepared == null) "approved" else "metadata"} subscribeEpoch=$subscribeEpoch attempt=${prepared?.metadataRecovery?.attempt ?: 0}")
        startSubscribe(NativeCall(JSONObject().put("peerId", self), {}, { error ->
            fileDiagnostic(gid, peer, "nan_metadata_rediscovery_failed", "outgoing", error)
        }))
        return true
    }

    private fun driveMetadata(p: PreparedFile) {
        if (preparedFiles[p.gid] !== p || p.accepted) return
        val recovery = p.metadataRecovery ?: return
        p.metadataTask?.let { mainHandler.removeCallbacks(it) }; p.metadataTask = null
        val entry = freshDataPathEntry(p.peerId)
        when (recovery.next(entry != null)) {
            NanMetadataRecovery.Decision.IGNORE -> return
            NanMetadataRecovery.Decision.FAIL -> {
                fileDiagnostic(p.gid, p.peerId, "nan_metadata_exhausted", "outgoing", "attempts=${recovery.attempt}")
                failPrepared(p, "file metadata recovery exhausted (NAN)")
            }
            NanMetadataRecovery.Decision.WAIT -> {
                p.discovery.refreshIfDue(SystemClock.elapsedRealtime()) {
                    refreshSenderSubscription(p.gid, p.peerId, p)
                }
                val task = Runnable { driveMetadata(p) }
                p.metadataTask = task
                mainHandler.postDelayed(task, 500)
            }
            NanMetadataRecovery.Decision.SEND -> {
                val current = entry ?: return
                val payload = p.metadata ?: return failPrepared(p, "file metadata missing")
                val token = msgTokenCounter.getAndIncrement()
                trackPendingSend(token, PendingSend("filemeta_${p.gid}", p.peerId, payload, current, recovery.attempt))
                try {
                    current.session.sendMessage(current.handle, token, payload)
                } catch (e: Exception) {
                    takePendingSend(token)?.let { handleNativeSendFailure("Exception", it) }
                }
            }
        }
    }

    private fun failPrepared(p: PreparedFile, reason: String) {
        if (!preparedFiles.remove(p.gid, p)) return
        stopMetadata(p)
        p.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        notifyListeners("fileError", JSObject()
            .put("peerId", p.peerId).put("gid", p.gid).put("error", reason))
        if (!p.accepted) {
            p.prepareCall.setKeepAlive(false)
            p.prepareCall.reject("prepareFile failed: $reason")
        }
        mainHandler.post { runDeferredRediscovery() }
    }

    /** 同時転送を45秒待たせず相手へ明示的に拒否する。 */
    private fun sendFileReject(peerId: String, gid: String, reason: String): Boolean {
        val entry = findEntryForRole(peerId, wantPublish = false)
            ?: peerHandles[peerId]?.let { entries ->
                synchronized(entries) { entries.firstOrNull() }
            }
            ?: return false
        val payload = JSONObject()
            .put("_type", "file_reject")
            .put("g", gid)
            .put("reason", reason.take(48))
            .apply { selfPubkey?.let { put("s", it) } }
            .toString().toByteArray(Charsets.UTF_8)
        if (payload.size > 255) return false
        val token = msgTokenCounter.getAndIncrement()
        trackPendingSend(token, PendingSend("filereject_$gid", peerId, payload, entry, 1))
        try {
            entry.session.sendMessage(entry.handle, token, payload)
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "reject_enqueued")
                .put("detail", reason))
            return true
        } catch (e: Exception) {
            takePendingSend(token)
            Log.w(TAG, "file_reject send threw gid=$gid: ${e.message}")
            return false
        }
    }

    /** JSの受信ポリシー（非フォロー・ブロック・不正サイズ等）で拒否する場合も、
     * 無応答にせずfile_rejectを返して送信側の握手待ちを即時解除する。 */
    fun rejectFile(call: NativeCall) {
        val peerId = call.getString("peerId")
            ?: run { call.reject("peerId required"); return }
        val gid = call.getString("gid")
            ?: run { call.reject("gid required"); return }
        val reason = call.getString("reason")?.trim()?.take(48) ?: "rejected"
        if (!peerId.matches(Regex("^[0-9a-fA-F]{64}$"))) {
            call.reject("invalid peerId"); return
        }
        if (!gid.matches(Regex("^[A-Za-z0-9_.:-]{1,64}$"))) {
            call.reject("invalid gid"); return
        }
        if (!sendFileReject(peerId.lowercase(), gid, reason)) {
            call.reject("file_reject could not be sent: peer handle unavailable"); return
        }
        call.resolve(JSObject().put("status", "rejected").put("gid", gid))
    }

    /** 受信側でDataPath/TCPが失敗したことを送信側へ返し、90秒待ちを解放する。 */
    private fun sendFileAbort(peerId: String, gid: String, reason: String) {
        val entry = findEntryForRole(peerId, wantPublish = false)
            ?: peerHandles[peerId]?.let { entries -> synchronized(entries) { entries.firstOrNull() } }
            ?: return
        val payload = JSONObject()
            .put("_type", "file_abort")
            .put("g", gid)
            .put("reason", reason.take(48))
            .apply { selfPubkey?.let { put("s", it) } }
            .toString().toByteArray(Charsets.UTF_8)
        if (payload.size > 255) return
        val token = msgTokenCounter.getAndIncrement()
        trackPendingSend(token, PendingSend("fileabort_$gid", peerId, payload, entry, 1))
        try {
            entry.session.sendMessage(entry.handle, token, payload)
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "abort_enqueued")
                .put("detail", reason))
        } catch (e: Exception) {
            takePendingSend(token)
            Log.w(TAG, "file_abort send threw gid=$gid: ${e.message}")
        }
    }

    companion object {
        /** 転送ファイルサイズ上限。以前は readInt() の値を無検証でByteArray確保
         * しており最大2GBのOOM DoSが可能だった。 */
        const val MAX_FILE_BYTES = 20 * 1024 * 1024
        const val MAX_NAME_BYTES = 512
        const val MAX_MIME_BYTES = 256
        const val FILE_MAGIC_V2 = 0x49434632 // "ICF2"
        const val STREAM_BUFFER_BYTES = 64 * 1024
        const val GCM_IV_BYTES = 12
        const val GCM_TAG_BYTES = 16
        const val GCM_TAG_BITS = GCM_TAG_BYTES * 8
        const val PROGRESS_INTERVAL_MS = 250L
        // ── タイムアウト値 (2026-08-08 見直し) ────────────────────────
        // 実測(2026-08-08 00:19:58→00:20:27)で、requestNetwork から
        // DataPath 確立まで29秒かかるケースを確認した。
        // 旧値(30秒)ではServerSocketのacceptがほぼ同時にタイムアウトし、
        // せっかく確立したDataPathでTCP接続を受けられなかった。
        // NANのリンク確立は相手の状態や電波環境で大きく変動するため、
        // 確立待ちには余裕を持たせる。
        const val HANDSHAKE_TIMEOUT_MS = 45_000L
        const val ACCEPT_TIMEOUT_MS = 90_000    // ServerSocket.accept の待ち
        const val SEND_CALLBACK_TIMEOUT_MS = 45_000L
        const val LOCAL_TEXT_PREFIX = "localtext_"
        const val PAYLOAD_BRIDGE_TIMEOUT_MS = 30_000L
        const val CONNECT_TIMEOUT_MS = 20_000   // (未使用: リトライ方式へ移行)

        // ── connectリトライ (2026-08-13) ────────────────────────────────
        // NANのDataPathは両端で確立タイミングが最大数秒ずれる。
        // 「長く1回待つ」より「短く何度も試す」方が確実に拾える。
        // ずれは実測で2秒程度なので、序盤に密に試すのが有効。
        //
        // 重要: 送信側のDataPathは接続が無いと約20秒でonLostになる
        // (2026-08-13 12:45:06 up → 12:45:26 lost)。
        // リトライ全体をその20秒に収めないと、繋がる前に相手が消える。
        // OEM実装差への保険として短い再試行だけ残す。DataPathが正しく
        // availableなら通常は1回目で接続でき、4回を超える再試行は
        // 壊れたNetworkRequestを隠すだけなので行わない。
        const val CONNECT_ATTEMPT_TIMEOUT_MS = 1_500
        const val CONNECT_MAX_ATTEMPTS = 4
        const val CONNECT_RETRY_INTERVAL_MS = 500L
        /** 転送開始後のソケット読み書きタイムアウト。acceptの待ちとは別物。 */
        const val IO_TIMEOUT_MS = 30_000
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    // ── 初期化 ──────────────────────────────────────────────────────
    /**
     * Android公式の推奨順序どおり、可用性を照会する前に
     * ACTION_WIFI_AWARE_STATE_CHANGED を登録する。
     */
    fun load() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            Log.w(TAG, "WiFi Aware requires API 26+")
            return
        }
        awareManager = context.getSystemService(Context.WIFI_AWARE_SERVICE) as? WifiAwareManager
        try {
            context.registerReceiver(
                awareStateReceiver,
                IntentFilter(WifiAwareManager.ACTION_WIFI_AWARE_STATE_CHANGED),
            )
            awareStateReceiverRegistered = true
        } catch (e: Exception) {
            Log.w(TAG, "WiFi Aware state receiver registration failed: ${e.message}")
        }
    }

    /**
     * 可用性が失われた時点で、Androidの仕様上すべて無効になった
     * Session/PeerHandleを一括破棄する。復帰後のattachはJS側の単一所有者が行う。
     */
    private fun discardAwareStateForAvailabilityLoss() {
        publishEpoch++
        subscribeEpoch++
        releaseAllTransfers()
        publishStarting.set(false)
        subscribeStarting.set(false)

        releaseDiscoverySessions()
        sessionOwner.invalidate()

        peerHandles.clear()
        peerDiscoveredDebounce.clear()
        pendingMsgTimeouts.values.forEach { mainHandler.removeCallbacks(it) }
        pendingMsgTimeouts.clear()
        pendingMsgTokens.clear()
        rediscoveryPending = null
        sessionRestartInProgress = false
    }

    private fun handleAwareAvailabilityChanged(reason: String) {
        val available = awareManager?.isAvailable == true
        Log.i(TAG, "WiFi Aware availability changed: available=$available reason=$reason")
        if (!available) discardAwareStateForAvailabilityLoss()
        notifyListeners(
            "availabilityChanged",
            JSObject().put("available", available).put("reason", reason),
        )
    }

    // ── isAvailable ─────────────────────────────────────────────────
    fun isAvailable(call: NativeCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.resolve(JSObject().put("available", false).put("reason", "api_below_26"))
            return
        }
        if (!context.packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_WIFI_AWARE)) {
            call.resolve(JSObject().put("available", false).put("supported", false).put("reason", "unsupported"))
            return
        }
        val mgr = awareManager
        if (mgr == null) {
            call.resolve(JSObject().put("available", false).put("supported", false).put("reason", "no_service"))
            return
        }
        call.resolve(JSObject().put("available", mgr.isAvailable).put("supported", true))
    }

    private fun sanitizeFileName(name: String): String {
        val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\p{Cntrl}]"), "_").trim().take(120)
        return cleaned.ifEmpty { "attachment" }
    }

    private fun validatedReceivedFile(path: String?): File? {
        if (path.isNullOrBlank()) return null
        return try {
            val root = File(context.filesDir, "received").canonicalFile
            val file = File(path).canonicalFile
            if (file.isFile && file.path.startsWith(root.path + File.separator)) file else null
        } catch (_: Exception) { null }
    }

    private fun ByteArray.toHex(): String = joinToString("") { "%02x".format(it) }


    private fun decodeFileKey(encoded: String?): ByteArray? = try {
        encoded?.let { Base64.decode(it, Base64.NO_WRAP) }?.takeIf { it.size == 32 }
    } catch (_: Exception) { null }

    private fun attachmentAad(gid: String, size: Int, sha256: String): ByteArray =
        "$gid|$size|${sha256.lowercase()}"
        .toByteArray(Charsets.UTF_8)

    /** エクスポートログへ添付する、秘密情報を含まないNative状態。 */
    fun getDiagnostics(call: NativeCall) {
        val now = SystemClock.elapsedRealtime()
        val oldestPendingAge = pendingMsgTokens.values
            .maxOfOrNull { (now - it.enqueuedElapsedMs).coerceAtLeast(0L) } ?: 0L
        var publishHandles = 0
        var subscribeHandles = 0
        peerHandles.values.forEach { entries ->
            synchronized(entries) {
                publishHandles += entries.count { it.session is PublishDiscoverySession }
                subscribeHandles += entries.count { it.session is SubscribeDiscoverySession }
            }
        }
        call.resolve(JSObject()
            .put("capturedAt", System.currentTimeMillis())
            .put("elapsedRealtimeMs", now)
            .put("awareAvailable", awareManager?.isAvailable == true)
            .put("awareStateReceiverRegistered", awareStateReceiverRegistered)
            .put("awareAttached", awareSession != null)
            .put("engineId", System.identityHashCode(this))
            .put("sessionGeneration", sessionOwner.generation)
            .put("engineClosed", closed)
            .put("publishActive", publishSession != null)
            .put("subscribeActive", subscribeSession != null)
            .put("publishStarting", publishStarting.get())
            .put("subscribeStarting", subscribeStarting.get())
            .put("knownPeers", peerHandles.size)
            .put("publishHandles", publishHandles)
            .put("subscribeHandles", subscribeHandles)
            .put("pendingNativeSends", pendingMsgTokens.size)
            .put("pendingSendTimeouts", pendingMsgTimeouts.size)
            .put("oldestPendingSendAgeMs", oldestPendingAge)
            .put("preparedFiles", preparedFiles.size)
            .put("outgoingFiles", outgoingFiles.size)
            .put("incomingFiles", incomingFiles.size)
            .put("rediscoveryPending", rediscoveryPending != null)
            .put("sessionRestartInProgress", sessionRestartInProgress))
    }

    // ── Attach 共通ヘルパー ──────────────────────────────────────────
    // startPublish / startSubscribe の両方から呼ばれる。
    // すでにセッションが存在する場合は再利用し、attach を2回呼ばない。
    private fun ensureAttached(
        onReady: (WifiAwareSession) -> Unit,
        onFail:  () -> Unit,
    ) {
        // attach finishes asynchronously: an outer try/catch cannot protect publish/subscribe.
        fun fail(error: Exception) {
            Log.w(TAG, "WiFi Aware discovery start rejected", error)
            chat.immunechat.blemesh.BackgroundDiagnostics.record(context,
                "aware_discovery_start_rejected", "aware", detail = error.javaClass.simpleName)
            onFail()
        }
        fun ready(session: WifiAwareSession) {
            runAwareOperation(::fail) { onReady(session) }
        }
        val mgr = awareManager ?: run { onFail(); return }
        sessionOwner.ensure(start = { attached, failed ->
            val generation = sessionOwner.generation
            lifecycleDiagnostic("aware_attach_requested")
            mgr.attach(object : AttachCallback() {
                override fun onAttached(session: WifiAwareSession) {
                    lifecycleDiagnostic(if (sessionOwner.current(generation)) "aware_attach_ready" else "aware_attach_stale_closed")
                    attached(session)
                }
                override fun onAttachFailed() {
                    lifecycleDiagnostic("aware_attach_failed")
                    failed()
                }
            }, mainHandler)
        }, ready = ::ready, failed = onFail)
    }

    // ── startPublish ─────────────────────────────────────────────────
    // serviceSpecificInfo に myId を載せることで Subscribe 側が peerId を取得できる
    fun startPublish(call: NativeCall) {
        if (closed) { call.reject("WiFi Aware engine closed"); return }
        val myId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val myHandle = call.getString("handle")?.trim()?.take(16).orEmpty()
        val myDisplayName = call.getString("displayName")?.trim()?.take(20).orEmpty()
        // file_accept の "s" に載せるため保持する。JS側から毎回渡してもらう
        // 手もあるが、acceptFile は fileOffer 起点で呼ばれるため
        // srcPubkey が渡らない経路があり、ここで覚えておく方が確実。
        if (myId.matches(Regex("^[0-9a-fA-F]{64}$"))) selfPubkey = myId
        if (publishSession != null) {
            call.resolve(JSObject().put("status", "publishing")); return
        }
        if (!publishStarting.compareAndSet(false, true)) {
            call.resolve(JSObject().put("status", "publishing")); return
        }

        beginPublication(call) {
            // 公開鍵だけでは受信側が表示名を解決できず、BLE announceが失敗した
            // 端末で「不明」になる。NANのSSIへ小さいプロフィールを同梱し、
            // ピア発見そのものとID解決を同じ原子的イベントにする。
            // 旧版互換のため、255Bを超える場合は従来のpubkey文字列へ戻す。
            val profileSsi = JSONObject()
                .put("v", 2)
                .put("p", myId)
                .put("h", myHandle)
                .put("n", myDisplayName)
                .toString().toByteArray(Charsets.UTF_8)
            val ssi = if (profileSsi.size <= 255) profileSsi
                else myId.toByteArray(Charsets.UTF_8)
            PublishConfig.Builder()
                .setServiceName(SERVICE_NAME)
                .setServiceSpecificInfo(ssi)
                .build()
        }
    }

    /** Resolves after Android installs this publication. The caller owns publishStarting. */
    private fun beginPublication(call: NativeCall, configForSession: () -> PublishConfig) {
        val epoch = ++publishEpoch
        ensureAttached(
            onReady = ready@ { session ->
                if (closed || epoch != publishEpoch) { call.reject("WiFi Aware publish superseded"); return@ready }
                val config = configForSession()
                session.publish(config, object : DiscoverySessionCallback() {
                    private var ownedSession: PublishDiscoverySession? = null

                    override fun onPublishStarted(pub: PublishDiscoverySession) {
                        if (closed || epoch != publishEpoch) {
                            lifecycleDiagnostic("aware_publish_stale_closed", "epoch=$epoch")
                            closeAwareSession("stale_publish") { pub.close() }
                            call.reject("WiFi Aware publish superseded")
                            return
                        }
                        ownedSession = pub
                        publishSession = pub
                        activePublishConfig = config
                        publishStarting.set(false)
                        discoveryObserver?.invoke("publish_started", null)
                        lifecycleDiagnostic("aware_publish_started", "epoch=$epoch session=${System.identityHashCode(pub)}")
                        Log.d(TAG, "Publish started epoch=$epoch")
                        call.resolve(JSObject().put("status", "publishing"))
                    }

                    override fun onServiceLost(peerHandle: PeerHandle, reason: Int) {
                        serviceLost(ownedSession, peerHandle, reason)
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        if (ownedSession == null || ownedSession !== publishSession) return
                        handleIncomingMessage(peerHandle, message, ownedSession)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        if (closed || epoch != publishEpoch) return
                        takePendingSend(messageId)?.let(::handleNativeSendSuccess)
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        if (closed || epoch != publishEpoch) return
                        val ps = takePendingSend(messageId) ?: return
                        handleNativeSendFailure("Pub", ps)
                    }

                    override fun onSessionTerminated() {
                        val terminated = ownedSession
                        ownedSession = null
                        if (closed || epoch != publishEpoch || terminated == null || publishSession !== terminated) return
                        publishStarting.set(false)
                        publishSession = null
                        activePublishConfig = null
                        forgetDiscoverySession(terminated)
                        discoveryObserver?.invoke("publish_terminated", null)
                        peerDiscoveredDebounce.clear()
                        notifySessionRestartNeeded()
                    }

                    override fun onSessionConfigFailed() {
                        if (closed || epoch != publishEpoch) return
                        publishStarting.set(false)
                        call.reject("WiFi Aware publish config failed")
                    }
                }, mainHandler)
            },
            onFail = {
                if (epoch == publishEpoch) publishStarting.set(false)
                call.reject("WiFi Aware attach failed")
            }
        )
    }

    /** Replace only an unused publisher, leaving the attach, subscriber and TCP listener alive. */
    private fun retryResponderPublication(
        out: OutgoingFile, previous: PublishDiscoverySession?, renew: Boolean, register: () -> Unit,
    ) {
        if (closed || outgoingFiles[out.gid] !== out || out.clientSocket != null || out.netCb != null) return
        val config = activePublishConfig
        val shared = preparedFiles.isNotEmpty() || incomingFiles.isNotEmpty() ||
            outgoingFiles.values.any { it !== out } || pendingMsgTokens.values.any { it.entry.session === previous }
        val mayRenew = out.responderRecovery?.mayRenewPublication(out.retryRequested || out.peerCanRediscover, shared) == true
        if (!renew || !mayRenew || previous == null || previous !== publishSession ||
            config == null || !publishStarting.compareAndSet(false, true)) {
            if (out.retryRequested) fileDiagnostic(out.gid, out.peerId, "retry_publish_retained", "outgoing",
                "attempt=2 shared=$shared previousIsCurrent=${previous === publishSession}")
            register()
            return
        }

        publishSession = null // detach ownership before close; old termination cannot abort this transfer
        activePublishConfig = null
        forgetDiscoverySession(previous)
        closeAwareSession("retry_publish") { previous.close() }
        fileDiagnostic(out.gid, out.peerId, "retry_publish_retired", "outgoing",
            "attempt=2 previousEpoch=$publishEpoch")
        beginPublication(NativeCall(success = {
            if (outgoingFiles[out.gid] === out && out.clientSocket == null) {
                fileDiagnostic(out.gid, out.peerId, "retry_publish_started", "outgoing",
                    "attempt=2 publishEpoch=$publishEpoch")
                register()
            }
        }, failure = { reason ->
            if (outgoingFiles[out.gid] === out) failOutgoing(out, "retry publish failed: $reason")
        })) { config }
    }

    // ── startSubscribe ───────────────────────────────────────────────
    // onServiceDiscovered で相手の peerId と PeerHandle を紐づける
    fun startSubscribe(call: NativeCall) {
        if (closed) { call.reject("WiFi Aware engine closed"); return }
        val myId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        if (subscribeSession != null) {
            call.resolve(JSObject().put("status", "subscribing")); return
        }
        if (!subscribeStarting.compareAndSet(false, true)) {
            call.resolve(JSObject().put("status", "subscribing")); return
        }

        val epoch = ++subscribeEpoch
        ensureAttached(
            onReady = ready@ { session ->
                if (closed || epoch != subscribeEpoch) { call.reject("WiFi Aware subscribe superseded"); return@ready }
                val config = SubscribeConfig.Builder()
                    .setServiceName(SERVICE_NAME)
                    .build()

                session.subscribe(config, object : DiscoverySessionCallback() {
                    private var ownedSession: SubscribeDiscoverySession? = null

                    override fun onSubscribeStarted(sub: SubscribeDiscoverySession) {
                        if (closed || epoch != subscribeEpoch) {
                            lifecycleDiagnostic("aware_subscribe_stale_closed", "epoch=$epoch")
                            closeAwareSession("stale_subscribe") { sub.close() }; call.reject("WiFi Aware subscribe superseded"); return
                        }
                        ownedSession = sub
                        subscribeSession = sub
                        subscribeStarting.set(false)
                        discoveryObserver?.invoke("subscribe_started", null)
                        lifecycleDiagnostic("aware_subscribe_started", "epoch=$epoch session=${System.identityHashCode(sub)}")
                        Log.d(TAG, "Subscribe started myId=$myId")
                        call.resolve(JSObject().put("status", "subscribing"))
                    }

                    override fun onServiceDiscovered(
                        peerHandle: PeerHandle,
                        serviceSpecificInfo: ByteArray,
                        matchFilter: List<ByteArray>,
                    ) {
                        val current = ownedSession
                        if (current == null || epoch != subscribeEpoch || current !== subscribeSession) {
                            discoveryObserver?.invoke("stale_callback_$epoch", null)
                            return
                        }
                        val rawSsi = String(serviceSpecificInfo, Charsets.UTF_8)
                        var peerId = rawSsi
                        var peerHandleName = ""
                        var peerDisplayName = ""
                        // v2はJSONプロフィール、v1は64hexのpubkey文字列。
                        if (rawSsi.startsWith("{")) {
                            try {
                                val profile = JSONObject(rawSsi)
                                peerId = profile.optString("p")
                                peerHandleName = profile.optString("h").take(32)
                                peerDisplayName = profile.optString("n").take(64)
                            } catch (e: Exception) {
                                discoveryObserver?.invoke("invalid_profile", null)
                                Log.w(TAG, "invalid profile SSI: ${e.message}")
                                return
                            }
                        }
                        if (!peerId.matches(Regex("^[0-9a-fA-F]{64}$"))) {
                            discoveryObserver?.invoke("invalid_peer", null)
                            Log.w(TAG, "invalid peerId in SSI: ${peerId.take(24)}")
                            return
                        }
                        peerId = peerId.lowercase()
                        // 再発見されたハンドル=最新 → 先頭に登録(staleハンドル優先問題の修正)
                        discoveryFreshness.found(current, peerHandle)
                        registerHandleFront(peerId, peerHandle, current)
                        // Wake the approved transfer before UI discovery notifications are debounced.
                        for (inc in incomingFiles.values) {
                            if (inc.peerId == peerId && inc.discoveryTask != null) {
                                advanceIncomingPath(inc, fromDiscovery = true)
                            }
                        }
                        discoveryObserver?.invoke("discovered", peerId)
                        // 5秒以内の同一ピアへの重複通知を抑制
                        val now = System.currentTimeMillis()
                        val last = peerDiscoveredDebounce[peerId] ?: 0L
                        if (now - last < PEER_DISCOVERED_DEBOUNCE_MS) {
                            Log.d(TAG, "peerDiscovered suppressed (debounce): $peerId")
                            return
                        }
                        peerDiscoveredDebounce[peerId] = now
                        fileDiagnostic("unknown", peerId, "nan_discovery_fresh", "control", "sessionId=${System.identityHashCode(current)} handleId=${System.identityHashCode(peerHandle)}")
                        Log.d(TAG, "Peer discovered: $peerId (total handles: ${peerHandles[peerId]?.size}, profile=${peerDisplayName.isNotEmpty() || peerHandleName.isNotEmpty()})")
                        notifyListeners("peerDiscovered", JSObject()
                            .put("peerId", peerId)
                            .put("handle", peerHandleName)
                            .put("displayName", peerDisplayName)
                            .put("profileVersion", if (rawSsi.startsWith("{")) 2 else 1))
                    }

                    override fun onServiceLost(peerHandle: PeerHandle, reason: Int) {
                        serviceLost(ownedSession, peerHandle, reason)
                    }

                    override fun onMessageReceived(peerHandle: PeerHandle, message: ByteArray) {
                        if (ownedSession == null || ownedSession !== subscribeSession || epoch != subscribeEpoch) return
                        handleIncomingMessage(peerHandle, message, ownedSession)
                    }

                    override fun onMessageSendSucceeded(messageId: Int) {
                        if (closed || epoch != subscribeEpoch) return
                        takePendingSend(messageId)?.let(::handleNativeSendSuccess)
                    }

                    override fun onMessageSendFailed(messageId: Int) {
                        if (closed || epoch != subscribeEpoch) return
                        val ps = takePendingSend(messageId) ?: return
                        handleNativeSendFailure("Sub", ps)
                    }

                    override fun onSessionTerminated() {
                        val terminated = ownedSession
                        ownedSession = null
                        if (epoch != subscribeEpoch || terminated == null || subscribeSession !== terminated) return
                        subscribeStarting.set(false)
                        subscribeSession = null
                        forgetDiscoverySession(terminated)
                        discoveryObserver?.invoke("subscribe_terminated", null)
                        peerDiscoveredDebounce.clear()
                        notifySessionRestartNeeded()
                    }

                    override fun onSessionConfigFailed() {
                        if (epoch != subscribeEpoch) return
                        subscribeStarting.set(false)
                        call.reject("WiFi Aware subscribe config failed")
                    }
                }, mainHandler)
            },
            onFail = {
                if (epoch == subscribeEpoch) subscribeStarting.set(false)
                call.reject("WiFi Aware attach failed")
            }
        )
    }

    // ── sendMessage ──────────────────────────────────────────────────
    // NAN Message は 255 バイト上限あり。大きなデータは sendFile を使うこと。
    fun sendMessage(call: NativeCall) {
        val peerId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val data   = call.getString("data")   ?: run { call.reject("data required"); return }
        val mid    = call.getString("mid") ?: UUID.randomUUID().toString()
        val control = call.getBoolean("control", false) ?: false

        // ファイル握手中はACK/NACKを含む外部follow-upを止める。
        // 制御扱いを通すと、Native直送のfile_meta/accept/readyと並列になり、
        // まさに今回観測した制御キュー飽和が再発する。ACKはJSがBLEへ退避する。
        if (hasFileTransferForPeer(peerId)) {
            notifyListeners("messageSendFailed", JSObject()
                .put("mid", mid).put("peerId", peerId).put("reason", "file_transfer_busy")
                .put("control", control))
            call.reject("WiFi Aware file transfer active for peer")
            return
        }

        val entry = findEntryForRole(peerId, wantPublish = false)
            ?: peerHandles[peerId]?.let { entries ->
                synchronized(entries) { entries.firstOrNull() }
            } ?: run {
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
        trackPendingSend(token, PendingSend(mid, peerId, payload, entry, 1, call))
        try {
            session.sendMessage(peerHandle, token, payload)
        } catch (e: IllegalArgumentException) {
            Log.e(TAG, "sendMessage: IllegalArgumentException: ${e.message}")
            takePendingSend(token)
            notifyListeners("messageSendFailed",
                JSObject().put("mid", mid).put("peerId", peerId).put("reason", "device_limit"))
            call.reject("sendMessage failed: ${e.message}")
        } catch (e: Exception) {
            Log.e(TAG, "sendMessage: unexpected error: ${e.message}")
            takePendingSend(token)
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

    fun sendFile(call: NativeCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("file transfer requires API 29+"); return
        }
        val peerId   = call.getString("peerId")   ?: run { call.reject("peerId required"); return }
        val fileName = call.getString("fileName") ?: "payload.enc"
        val dataUri  = call.getString("data")     ?: run { call.reject("data required"); return }
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        val psk      = call.getString("psk")      ?: run { call.reject("psk required"); return }
        val gid = call.getString("gid")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_-]{1,48}$")) }
            ?: UUID.randomUUID().toString().substring(0, 8)
        val messageId = call.getString("messageId")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) }
            ?: "awf_$gid"

        if (hasFileTransferForPeer(peerId)) {
            call.reject("file transfer already active for peer")
            return
        }

        val entry = peerHandles[peerId]?.let { entries ->
            synchronized(entries) { entries.firstOrNull() }
        } ?: run { call.reject("Peer not found: $peerId"); return }

        val base64Part = if (dataUri.contains(",")) dataUri.substringAfter(",") else dataUri
        val fileBytes = try {
            Base64.decode(base64Part, Base64.DEFAULT)
        } catch (e: Exception) {
            call.reject("Invalid base64: ${e.message}"); return
        }
        if (fileBytes.size > MAX_FILE_BYTES) {
            call.reject("file too large: ${fileBytes.size}B > ${MAX_FILE_BYTES}B"); return
        }

        val out = OutgoingFile(
            gid, messageId, peerId, fileName, mimeType,
            fileBytes, psk, call, plainSize = fileBytes.size,
        )
        if (outgoingFiles.putIfAbsent(gid, out) != null) {
            call.reject("duplicate file transfer gid"); return
        }

        // file_meta を安全に構築(255B以内保証: fileNameを段階的に切り詰める)
        // 旧実装の meta.copyOf(255) はJSON全体をぶった切りパース不能にしていた。
        //
        // ── "s"(送信元pubkey)の追加 (2026-08-07) ──────────────────────
        // 受信側は onMessageReceived で「PeerHandle逆引き → "s" → 仮ID」の順に
        // 送信元を決めるが、file_metaには "s" が無かったため、逆引きに失敗すると
        // peer_<ts> という仮IDになり、JS側のfileOfferハンドラが
        // 「送信元を特定できません」で黙って捨てていた。
        // 結果、acceptFileが呼ばれず送信側が必ず30秒タイムアウトし、
        // WiFi Aware TCP経路が100%失敗してNostrへフォールバックしていた。
        // v2チャンクと同じく "s" を載せれば、受信側の既存の解決ロジック
        // (registerHandleFront含む)がそのまま働く。受信側の変更は不要。
        val srcPubkey = call.getString("srcPubkey")
            ?.takeIf { it.matches(Regex("^[0-9a-fA-F]{64}$")) }
        if (srcPubkey == null) {
            // ── 即座に失敗させる (2026-08-13 修正) ──────────────────────
            // "s" が載らない file_meta は、受信側で必ず
            // 「fileOffer rejected: 送信元を特定できません」になる。
            // 送っても100%失敗すると分かっているので、握手タイムアウト
            // (45秒)まで待たずにここで畳み、BLE/Nostrへ回す。
            // 旧実装は警告をlogcatに出すだけで転送を続行しており、
            // JS側からは「なぜか45秒後に失敗する」ようにしか見えなかった。
            Log.e(TAG, "sendFile: srcPubkey missing/invalid — 転送を中止 gid=$gid")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "no_src_pubkey"))
            outgoingFiles.remove(gid)
            call.reject("srcPubkey missing — receiver cannot resolve sender")
            return
        }
        var shortName = fileName.take(40)
        var metaBytes: ByteArray
        while (true) {
            metaBytes = JSONObject()
                .put("_type", "file_meta")
                .put("g", gid)
                .put("m", messageId)
                .apply { if (srcPubkey != null) put("s", srcPubkey) }
                .put("fileName", shortName)
                .put("mimeType", mimeType.take(32))
                .put("size", fileBytes.size)
                .toString().toByteArray(Charsets.UTF_8)
            if (metaBytes.size <= 255 || shortName.isEmpty()) break
            shortName = shortName.dropLast(4)
        }
        if (metaBytes.size > 255) {
            outgoingFiles.remove(gid)
            call.reject("file_meta too large even after truncation"); return
        }

        // ── file_meta も subscribe から送る (2026-08-08) ────────────────
        // file_accept と対称の理由。こちらが subscribe から送れば、
        // 受信側は publish で受信する。受信側は Initiator(subscribe)として
        // DataPathを張るので publish ハンドルは必須ではないが、
        // 「どちらのセッションで送ったか」を不定のままにすると、
        // 相手側のハンドル登録先が毎回変わって再現性が無くなる。
        // 送受信の対応関係を固定して、挙動を追えるようにしておく。
        val metaEntry = findEntryForRole(peerId, wantPublish = false) ?: entry

        // callは転送完了(またはfailOutgoing)まで保持する。
        // ここでresolveすると、JS側の await WifiAware.sendFile() が
        // 転送前に返ってしまい「送信成功」と誤判定される。
        call.setKeepAlive(true)
        // 固定waitは使わない。Bridge処理の呼び出しスタックだけを抜け、
        // NANの実送達速度はonMessageSendSucceeded待ちで制御する。
        mainHandler.post {
            sendFileMeta(gid, peerId, metaBytes, metaEntry, fileBytes.size)
        }
    }

    /** file_meta を実際に送る。sendFileのBridge処理完了後に実行される。 */
    private fun sendFileMeta(
        gid: String, peerId: String, metaBytes: ByteArray,
        metaEntry: PeerHandleEntry, fileSize: Int,
    ) {
        val out = outgoingFiles[gid] ?: return   // 途中でキャンセルされた
        val token = msgTokenCounter.getAndIncrement()
        trackPendingSend(token, PendingSend("filemeta_$gid", peerId, metaBytes, metaEntry, 1))
        try {
            metaEntry.session.sendMessage(metaEntry.handle, token, metaBytes)
        } catch (e: Exception) {
            takePendingSend(token)
            Log.w(TAG, "sendFile: file_meta send threw gid=$gid: ${e.message}")
            failOutgoing(out, "file_meta send failed: ${e.message}")
            return
        }
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", peerId).put("stage", "meta_enqueued")
            .put("detail", "bytes=${metaBytes.size}"))
        Log.d(TAG, "sendFile: file_meta sent gid=$gid size=${fileSize}B → $peerId " +
            "via=${if (metaEntry.session is SubscribeDiscoverySession) "subscribe" else "publish"}")

        // accept待ちはonMessageSendSucceeded(meta_send_succeeded)から計測する。
    }

    /**
     * 二段階送信の第1段階。ここではサイズとメタデータしか受け取らない。
     * 相手の file_accept を受けた時点でPromiseをresolveし、その後にだけ
     * JSが sendPreparedFile で大きいbase64をBridgeへ渡す。
     */
    fun prepareFile(call: NativeCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("file transfer requires API 29+"); return
        }
        val peerId = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val gid = call.getString("gid")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_-]{1,48}$")) }
            ?: run { call.reject("valid gid required"); return }
        val messageId = call.getString("messageId")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) }
            ?: run { call.reject("valid messageId required"); return }
        val fileName = call.getString("fileName") ?: "payload.enc"
        val mimeType = call.getString("mimeType") ?: "application/octet-stream"
        val expectedSize = call.getInt("size") ?: run { call.reject("size required"); return }
        val psk = call.getString("psk") ?: run { call.reject("psk required"); return }
        val srcPubkey = call.getString("srcPubkey")
            ?.takeIf { it.matches(Regex("^[0-9a-fA-F]{64}$")) }
            ?: run { call.reject("valid srcPubkey required"); return }
        if (expectedSize <= 0 || expectedSize > MAX_FILE_BYTES) {
            call.reject("invalid file size: $expectedSize"); return
        }
        if (hasFileTransferForPeer(peerId)) {
            call.reject("file transfer already active for peer"); return
        }
        val entry = findEntryForRole(peerId, wantPublish = false)
            ?: peerHandles[peerId]?.let { entries ->
                synchronized(entries) { entries.firstOrNull() }
            }
            ?: run { call.reject("Peer not found: $peerId"); return }

        var shortName = fileName.take(40)
        var metaBytes: ByteArray
        while (true) {
            metaBytes = JSONObject()
                .put("_type", "file_meta")
                .put("g", gid)
                .put("m", messageId)
                .put("s", srcPubkey)
                .put("fileName", shortName)
                .put("mimeType", mimeType.take(32))
                .put("size", expectedSize)
                .toString().toByteArray(Charsets.UTF_8)
            if (metaBytes.size <= 255 || shortName.isEmpty()) break
            shortName = shortName.dropLast(4)
        }
        if (metaBytes.size > 255) {
            call.reject("file_meta too large even after truncation"); return
        }

        val prepared = PreparedFile(
            gid, messageId, peerId, fileName, mimeType,
            expectedSize, psk, call,
        )
        if (preparedFiles.putIfAbsent(gid, prepared) != null) {
            call.reject("duplicate file transfer gid"); return
        }
        call.setKeepAlive(true)
        mainHandler.post {
            val current = preparedFiles[gid] ?: return@post
            val token = msgTokenCounter.getAndIncrement()
            trackPendingSend(token, PendingSend(
                "filemeta_$gid", peerId, metaBytes, entry, 1))
            try {
                entry.session.sendMessage(entry.handle, token, metaBytes)
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", peerId).put("stage", "meta_enqueued")
                    .put("detail", "meta=${metaBytes.size}B payload=$expectedSize B bridgeDeferred=true"))
                Log.i(TAG, "prepareFile: meta enqueued gid=$gid expected=$expectedSize B")
            } catch (e: Exception) {
                takePendingSend(token)
                failPrepared(current, "file_meta send failed: ${e.message}")
            }
        }
    }

    /**
     * Phase 2添付。content:// URIだけを保持し、accept後もWebViewへ本体を戻さず
     * Android側で暗号化ストリーミングする。
     */
    @Synchronized
    internal fun sendAttachment(call: NativeCall, discovery: AttachmentDiscovery) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("attachment transfer requires API 29+"); return
        }
        val peerId = call.getString("peerId")
            ?.lowercase()?.takeIf { it.matches(Regex("^[0-9a-f]{64}$")) }
            ?: run { call.reject("valid peerId required"); return }
        val gid = call.getString("gid")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) }
            ?: run { call.reject("valid gid required"); return }
        if (attachmentTerminals.state(peerId, gid) != null) {
            call.reject("cancelled or completed transfer ID"); return
        }
        val sourceUri = call.getString("uri")?.let(Uri::parse)
            ?: run { call.reject("uri required"); return }
        if (sourceUri.scheme != "content") {
            call.reject("only content URI attachments are accepted"); return
        }
        val fileName = sanitizeFileName(call.getString("fileName") ?: "attachment")
        val mimeType = (call.getString("mimeType") ?: "application/octet-stream").take(MAX_MIME_BYTES)
        val size = call.getInt("size") ?: run { call.reject("size required"); return }
        val sha256 = call.getString("sha256")?.lowercase()
            ?.takeIf { it.matches(Regex("^[0-9a-f]{64}$")) }
            ?: run { call.reject("valid sha256 required"); return }
        val psk = call.getString("psk") ?: run { call.reject("psk required"); return }
        val fileKey = decodeFileKey(call.getString("fileKey"))
            ?: run { call.reject("valid 32-byte fileKey required"); return }
        val srcPubkey = call.getString("srcPubkey")
            ?.lowercase()?.takeIf { it.matches(Regex("^[0-9a-f]{64}$")) }
            ?: run { call.reject("valid srcPubkey required"); return }
        if (size <= 0 || size > MAX_FILE_BYTES) {
            call.reject("invalid attachment size: $size"); return
        }
        if (hasFileTransferForPeer(peerId)) {
            call.reject("file transfer already active for peer"); return
        }
        val hashB64 = Base64.encodeToString(
            sha256.chunked(2).map { it.toInt(16).toByte() }.toByteArray(),
            Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING,
        )
        var shortName = fileName.take(36)
        var shortMime = mimeType.take(24)
        var metaBytes: ByteArray
        while (true) {
            metaBytes = JSONObject()
                .put("_type", "f2")
                .put("g", gid)
                .put("s", srcPubkey)
                .put("n", shortName)
                .put("t", shortMime)
                .put("z", size)
                .put("h", hashB64)
                .toString().toByteArray(Charsets.UTF_8)
            if (metaBytes.size <= 255) break
            when {
                shortName.length > 8 -> shortName = shortName.dropLast(4)
                shortMime.length > 8 -> shortMime = shortMime.dropLast(4)
                else -> { call.reject("attachment offer too large"); return }
            }
        }

        val prepared = PreparedFile(
            gid = gid,
            messageId = gid,
            peerId = peerId,
            fileName = fileName,
            mimeType = mimeType,
            expectedSize = size,
            psk = psk,
            prepareCall = call,
            sourceUri = sourceUri,
            expectedSha256 = sha256,
            fileKey = fileKey,
            protocolVersion = 2,
            metadataRecovery = NanMetadataRecovery { SystemClock.elapsedRealtime() },
            metadata = metaBytes,
            discovery = discovery,
        )
        if (preparedFiles.putIfAbsent(gid, prepared) != null) {
            call.reject("duplicate attachment gid"); return
        }
        call.setKeepAlive(true)
        // The total deadline includes missing discovery and missing callbacks.
        val timeout = Runnable { if (preparedFiles[gid] === prepared) failPrepared(prepared, "file metadata preparation timed out (NAN)") }
        prepared.timeoutTask = timeout
        mainHandler.postDelayed(timeout, NanMetadataRecovery.TOTAL_MS)
        notifyListeners("fileProgress", JSObject().put("gid", gid).put("peerId", peerId)
            .put("stage", "offer_enqueued").put("transferred", 0).put("total", size))
        driveMetadata(prepared)
    }

    /** 二段階送信の第2段階。accept済みでなければ大きいデータを保持しない。 */
    fun sendPreparedFile(call: NativeCall) {
        val gid = call.getString("gid") ?: run { call.reject("gid required"); return }
        val prepared = preparedFiles[gid] ?: run {
            call.reject("prepared file not found or expired: $gid"); return
        }
        if (!prepared.accepted) {
            call.reject("file has not been accepted yet: $gid"); return
        }
        val session = prepared.acceptedSession ?: run { call.reject("accepted session missing"); return }
        val handle = prepared.acceptedHandle ?: run { call.reject("accepted peer handle missing"); return }
        val dataUri = call.getString("data") ?: run { call.reject("data required"); return }
        val base64Part = if (dataUri.contains(",")) dataUri.substringAfter(",") else dataUri
        val bytes = try {
            Base64.decode(base64Part, Base64.DEFAULT)
        } catch (e: Exception) {
            call.reject("Invalid base64: ${e.message}"); return
        }
        if (bytes.size != prepared.expectedSize) {
            call.reject("payload size mismatch: ${bytes.size} != ${prepared.expectedSize}"); return
        }

        prepared.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        if (!preparedFiles.remove(gid, prepared)) {
            call.reject("prepared file state changed: $gid"); return
        }
        val out = OutgoingFile(
            prepared.gid, prepared.messageId, prepared.peerId,
            prepared.fileName, prepared.mimeType, bytes, prepared.psk, call,
            plainSize = bytes.size,
        )
        if (outgoingFiles.putIfAbsent(gid, out) != null) {
            call.reject("duplicate active file transfer gid"); return
        }
        call.setKeepAlive(true)
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", prepared.peerId).put("stage", "payload_bridge_received")
            .put("detail", "${bytes.size}B"))
        mainHandler.post { onFileAccept(gid, session, handle) }
    }

    /** 受信側: file_metaを受けたJSが呼ぶ。DataPathを確立してTCP受信する。 */
    @Synchronized
    fun acceptFile(call: NativeCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            call.reject("file transfer requires API 29+"); return
        }
        val peerId       = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        val gid          = call.getString("gid")    ?: run { call.reject("gid required"); return }
        val messageId    = call.getString("messageId")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) }
            ?: "awf_$gid"
        val psk          = call.getString("psk")    ?: run { call.reject("psk required"); return }
        val expectedSize = call.getInt("expectedSize") ?: MAX_FILE_BYTES
        if (expectedSize <= 0 || expectedSize > MAX_FILE_BYTES) {
            call.reject("invalid file size"); return
        }
        if (attachmentTerminals.state(peerId, gid) != null) {
            call.reject("cancelled or completed transfer ID"); return
        }
        val attachmentV2 = call.getBoolean("attachmentV2") == true
        val fileName = if (attachmentV2) sanitizeFileName(
            call.getString("fileName") ?: run { call.reject("fileName required"); return }
        ) else null
        val mimeType = if (attachmentV2) (
            call.getString("mimeType") ?: "application/octet-stream"
        ).take(MAX_MIME_BYTES) else null
        val expectedSha256 = if (attachmentV2) call.getString("sha256")?.lowercase()
            ?.takeIf { it.matches(Regex("^[0-9a-f]{64}$")) }
            ?: run { call.reject("valid sha256 required"); return } else null
        val fileKey = if (attachmentV2) decodeFileKey(call.getString("fileKey"))
            ?: run { call.reject("valid 32-byte fileKey required"); return } else null

        // 送受信どちら向きでも同一peerのDataPathは1本だけにする。
        // 同時オファーは双方をNANで続行させず、明示的なrejectで送信側を
        // 即座にフォールバックさせる。これによりout=1/in=1を防ぐ。
        if (hasFileTransferForPeer(peerId)) {
            Log.w(TAG, "acceptFile: peer busy — rejecting gid=$gid peer=${peerId.take(16)}")
            sendFileReject(peerId, gid, "peer_busy")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "offer_rejected_busy"))
            call.reject("another file transfer is active for peer")
            return
        }

        val entry = findEntryForRole(peerId, wantPublish = false)
            ?: peerHandles[peerId]?.let { entries ->
                synchronized(entries) { entries.firstOrNull() }
            } ?: run {
            call.reject("Peer not found: $peerId"); return
        }

        val inc = IncomingFile(
            gid = gid,
            messageId = messageId,
            peerId = peerId,
            expectedSize = expectedSize,
            psk = psk,
            fileName = fileName,
            mimeType = mimeType,
            expectedSha256 = expectedSha256,
            fileKey = fileKey,
            protocolVersion = if (attachmentV2) 2 else 1,
        )
        incomingFiles[gid] = inc
        if (inc.protocolVersion == 2 && handshakeBleAvailable?.invoke() == true)
            handshakeAssist.begin(peerId, gid, "nan_accept")

        // ── 握手の計測 (2026-08-07 追加) ──────────────────────────────
        // 実測(12:51〜12:55)で「fileOffer accepted は出るが fileReceived も
        // sent via WiFi Aware TCP も出ない」状態を確認。acceptFile 以降
        // ①file_accept送信 ②DataPath確立 ③TCP接続 のどこで止まったか
        // 判別できるログが一切なかったため、各段階を可視化する。
        //
        // pskFp は PSK の一致確認用。DataPathのPSKが両端でズレると
        // ネゴシエーションが黙って失敗し、エラーも出さず永久に待つ。
        // 全体を出すのは避け、SHA-256の先頭8hexだけを出す。
        Log.i(TAG, "acceptFile: gid=$gid peer=${peerId.take(16)} size=$expectedSize " +
            "pskFp=${pskFingerprint(psk)} handles=${peerHandles[peerId]?.size ?: 0}")
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", peerId).put("stage", "accept_start")
            .put("detail", "size=$expectedSize pskFp=${pskFingerprint(psk)}"))

        // file_accept をNAN msgで返す(送信側はこれを受けてResponderを立てる)
        //
        // ── "s"(自分のpubkey)を載せる (2026-08-07 追加) ──────────────────
        // 受信側(subscriber)が送るこのメッセージは、送信側では publish
        // セッション上で受信される。handleIncomingMessage は "s" があるときだけ
        // registerHandleFront を呼ぶため、"s" を載せないと送信側に
        // 「publish由来のPeerHandle」が一切登録されない。
        // Responder役はpublishセッションでしか担えないので、これが無いと
        // onFileAccept が Responder になれずDataPathが成立しない。
        // file_meta に "s" を足したのと同じ理由。
        val myPubkey = call.getString("srcPubkey")
            ?.takeIf { it.matches(Regex("^[0-9a-fA-F]{64}$")) }
            ?: selfPubkey
        val acceptJson = JSONObject().put("_type", "file_accept").put("g", gid)
        if (attachmentV2) acceptJson.put("rearm", true)
        if (myPubkey != null) acceptJson.put("s", myPubkey)
        else Log.w(TAG, "acceptFile: 自分のpubkeyが不明 — 送信側がResponderになれない可能性 gid=$gid")
        val acceptBytes = acceptJson.toString().toByteArray(Charsets.UTF_8)

        // ── 送信セッションを subscribe に固定 (2026-08-08) ──────────────
        // 【なぜ必要か】
        // 送信側が Responder になるには「publishセッション由来のPeerHandle」が
        // 必要だが、実測(2026-08-08 15:39)では取得できず、
        // 相手を限定しない Responder(responder_open)に落ちてDataPathが
        // 成立しなかった。
        //
        // NANでは「相手のsubscribeから送られたメッセージは、こちらのpublishで
        // 受信される」という対応関係がある。file_accept に "s" を載せる対応
        // (2026-08-07)は入れたが、送信元セッションが不定だったため、
        // 送信側で subscribe 受信になると publish ハンドルが登録されなかった。
        //
        // ここで subscribe セッションから送ることを保証すれば、
        // 送信側は必ず publish セッションで受信し、
        // handleIncomingMessage が publish 由来のハンドルを登録する。
        // その結果 findEntryForRole(wantPublish=true) が成立し、
        // 相手を限定した正しい Responder になれる。
        val subEntry = findEntryForRole(peerId, wantPublish = false)
        val sendEntry = subEntry ?: entry
        if (subEntry == null) {
            Log.w(TAG, "acceptFile: subscribe由来のハンドルが無い — " +
                "送信側がpublishハンドルを得られずresponder_openになる可能性 gid=$gid")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "accept_no_sub_handle"))
        }
        val token = msgTokenCounter.getAndIncrement()
        trackPendingSend(token, PendingSend("fileaccept_$gid", peerId, acceptBytes, sendEntry, 1))
        try {
            sendEntry.session.sendMessage(sendEntry.handle, token, acceptBytes)
            Log.i(TAG, "acceptFile: file_accept sent gid=$gid token=$token " +
                "via=${if (sendEntry.session is SubscribeDiscoverySession) "subscribe" else "publish"}")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "file_accept_sent"))
        } catch (e: Exception) {
            takePendingSend(token)
            Log.e(TAG, "acceptFile: file_accept send threw gid=$gid: ${e.message}")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "file_accept_throw")
                .put("detail", e.message ?: ""))
            fileDiagnostic(gid, peerId, "nan_control_throw", "control", "kind=fileaccept exception=${e.javaClass.simpleName} ${powerDetail()}")
            if (!handshakeAssist.contains(gid)) {
                incomingFiles.remove(gid)?.let { cleanupIncoming(it) }
                call.reject("file_accept send failed: ${e.message}"); return
            }
        }

        // ── ここで requestNetwork せず file_ready を待つ (2026-08-09) ──────
        // 【なぜか】
        // NANのDataPathは「Responderが先に待ち受けている」ことが前提。
        // Initiatorが先に要求を出しても、相手にResponderが居なければ
        // ネゴシエーションは成立せず、コールバックが一切呼ばれないまま
        // タイムアウトする。
        //
        // 旧実装は file_accept を送った直後(=同期的に)requestNetworkを
        // 呼んでいたため、実測(2026-08-09 03:14)で順序が逆転していた:
        //   03:14:16 [受信] file_accept_sent → 即 requestNetwork(Initiator)
        //   03:14:21 [送信] responder_listening → requestNetwork(Responder)
        // Initiatorが5秒早く、その間Responderは存在しない。
        // 握手(file_meta/file_accept/PSK/役割)は全て正しいのに
        // net_available が両側で0件だったのはこのため。
        //
        // 【対処】
        // 送信側がResponderを立て終えてから file_ready を返し、
        // 受信側はそれを受けてからInitiatorとして要求を出す。
        // 3-way handshake にすることで順序を保証する。
        //   ① sender → file_meta
        //   ② receiver → file_accept   (ここではまだ要求しない)
        //   ③ sender: Responder確立 → file_ready
        //   ④ receiver: Initiatorとして要求 → DataPath成立
        inc.timeoutTask = Runnable {
            val i = incomingFiles.remove(gid) ?: return@Runnable
            cleanupIncoming(i)
            Log.w(TAG, "acceptFile: file_ready が来ないままタイムアウト gid=$gid")
            notifyListeners("fileError", JSObject()
                .put("peerId", peerId).put("gid", gid).put("error", "file_ready_timeout"))
        }
        mainHandler.postDelayed(inc.timeoutTask!!, HANDSHAKE_TIMEOUT_MS)
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", peerId).put("stage", "await_file_ready"))
        call.resolve()
    }

    /** file_ready を受けて Initiator としてDataPathを要求する。
     *  Responderが待ち受けている状態でのみ呼ばれる。 */
    private fun failIncomingPath(inc: IncomingFile, reason: String) {
        if (!incomingFiles.remove(inc.gid, inc)) return
        sendFileAbort(inc.peerId, inc.gid, reason)
        cleanupIncoming(inc)
        notifyListeners("fileError", JSObject().put("peerId", inc.peerId).put("gid", inc.gid).put("error", reason))
    }

    private fun startIncomingDataPath(gid: String, supportsRearm: Boolean) {
        val inc = incomingFiles[gid] ?: return
        if (supportsRearm && inc.protocolVersion == 2) inc.peerSupportsRearm = true
        if (inc.pathRecovery.ready()) {
            handshakeAssist.remove(gid)
            inc.timeoutTask?.let { mainHandler.removeCallbacks(it) }
            inc.timeoutTask = Runnable { failIncomingPath(inc, "datapath_setup_timeout") }
            mainHandler.postDelayed(inc.timeoutTask!!, NanPathRecovery.TOTAL_MS)
        }
        advanceIncomingPath(inc)
    }

    private fun advanceIncomingPath(inc: IncomingFile, fromDiscovery: Boolean = false) {
        if (incomingFiles[inc.gid] !== inc || inc.netCb != null || inc.connecting) return
        val gid = inc.gid
        val peerId = inc.peerId
        val psk = inc.psk
        val expectedSize = inc.expectedSize
        val entry = freshDataPathEntry(peerId)
        when (inc.pathRecovery.next(entry != null, subscribeEpoch, fromDiscovery)) {
            NanPathRecovery.Decision.IGNORE -> return
            NanPathRecovery.Decision.FAIL -> { failIncomingPath(inc, "datapath_recovery_exhausted"); return }
            NanPathRecovery.Decision.AWAIT_RESPONDER -> {
                if (inc.discoveryTask == null) {
                    sendRearm(peerId, gid, "nan_rearm", inc.fileKey!!)
                    inc.discoveryTask = Runnable { inc.discoveryTask = null; advanceIncomingPath(inc) }
                    mainHandler.postDelayed(inc.discoveryTask!!, 3_000)
                }
                return
            }
            NanPathRecovery.Decision.WAIT -> {
                if (!inc.discoveryRequested) inc.discoveryRequested = refreshIncomingDiscovery(inc)
                if (inc.discoveryTask == null) {
                    inc.discoveryTask = Runnable { inc.discoveryTask = null; advanceIncomingPath(inc) }
                    mainHandler.postDelayed(inc.discoveryTask!!, 500)
                }
                return
            }
            NanPathRecovery.Decision.START -> Unit
        }
        val initEntry = entry ?: return
        val attempt = inc.pathRecovery.attempt
        inc.discoveryTask?.let { mainHandler.removeCallbacks(it) }; inc.discoveryTask = null
        fileDiagnostic(gid, peerId, "handshake_datapath_start", "incoming", "attempt=$attempt subscribeEpoch=$subscribeEpoch freshDiscovery=true fromDiscovery=$fromDiscovery ${powerDetail()}")
        notifyListeners("fileProgress", JSObject().put("gid", gid).put("peerId", peerId).put("stage", "file_ready_received"))
        val specifier = try {
            WifiAwareNetworkSpecifier.Builder(initEntry.session, initEntry.handle).setPskPassphrase(psk).build()
        } catch (e: Exception) { failIncomingPath(inc, "specifier_failed:${e.javaClass.simpleName}"); return }
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
            .setNetworkSpecifier(specifier)
            .build()

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            private fun current() = incomingFiles[gid] === inc && inc.netCb === this && inc.pathRecovery.current(attempt)
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
                if (!current()) return
                val info = caps.transportInfo as? WifiAwareNetworkInfo
                if (info == null) {
                    // TRANSPORT_WIFI_AWARE なのに WifiAwareNetworkInfo が無い =
                    // NANのDataPathとして成立していない。ここで黙って return すると
                    // 何も起きないまま受信タイムアウトするので必ず残す。
                    Log.w(TAG, "acceptFile: caps changed but no WifiAwareNetworkInfo gid=$gid")
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", gid).put("peerId", peerId).put("stage", "caps_no_awareinfo"))
                    return
                }
                val peerIpv6 = info.peerIpv6Addr
                val port = info.port
                if (peerIpv6 == null || port <= 0) {
                    // Initiator側は相手(Responder)がポートを提示するまでここに来ない。
                    // 何度か呼ばれるのは正常だが、最後までポートが来ないなら
                    // Responder側の setPort が届いていないということ。
                    Log.d(TAG, "acceptFile: caps changed, ipv6=${peerIpv6 != null} port=$port gid=$gid")
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", gid).put("peerId", peerId).put("stage", "caps_waiting_port")
                        .put("detail", "ipv6=${peerIpv6 != null} port=$port"))
                    return
                }
                if (inc.connecting) return
                inc.connecting = true
                // Transfer has its own IO deadlines; setup expiry must not erase a saved file.
                inc.timeoutTask?.let { mainHandler.removeCallbacks(it) }; inc.timeoutTask = null
                fileDiagnostic(gid, peerId, "handshake_datapath_available", "incoming", powerDetail())
                Log.i(TAG, "acceptFile: DataPath up, connecting to [$peerIpv6]:$port gid=$gid")
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", peerId).put("stage", "datapath_up")
                    .put("detail", "port=$port"))
                ioExecutor.execute { receiveFileOverTcp(network, peerIpv6, port, inc) }
            }
            override fun onAvailable(network: Network) {
                if (!current()) return
                Log.i(TAG, "acceptFile: network onAvailable gid=$gid")
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", peerId).put("stage", "net_available"))
            }
            private fun recover(reason: String) {
                if (!current() || inc.connecting || !inc.pathRecovery.failed(attempt, inc.peerSupportsRearm)) return
                fileDiagnostic(gid, peerId, "handshake_datapath_unavailable", "incoming", "attempt=$attempt reason=$reason ${powerDetail()}")
                inc.netCb = null
                releasePathRequest(this, gid, peerId, "incoming", reason)
                discoveryFreshness.forget(initEntry.session)
                inc.discoveryRequested = false
                advanceIncomingPath(inc)
            }
            override fun onLost(network: Network) {
                if (!current()) return
                if (inc.connecting) inc.pathEnded.countDown()
                else recover("network_lost_before_tcp")
            }
            override fun onUnavailable() { recover("network_unavailable") }
        }

        inc.netCb = cb
        try {
            pathRequests.reserve(cb, peerId)
            cm.requestNetwork(request, cb, mainHandler, NanPathRecovery.REQUEST_MS)
            fileDiagnostic(gid, peerId, "path_request_registered", "incoming", "attempt=$attempt callback=${System.identityHashCode(cb)}")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", peerId).put("stage", "initiator_requested")
                .put("detail", "expected=${expectedSize}B"))
        } catch (e: Exception) {
            failIncomingPath(inc, "request_network_failed:${e.javaClass.simpleName}")
        }
    }

    /** 送信側: file_accept 受信 → Responder(サーバー側)を立てて送出 */
    @Synchronized
    private fun onFileAccept(
        gid: String, session: DiscoverySession?, peerHandle: PeerHandle?,
        authenticatedBle: Boolean = false, peerCanRediscover: Boolean = false,
    ) {
        preparedFiles[gid]?.let { prepared ->
            if (prepared.accepted) {
                Log.d(TAG, "onFileAccept: duplicate accept gid=$gid — ignoring")
                return
            }
            stopMetadata(prepared)
            prepared.timeoutTask?.let { mainHandler.removeCallbacks(it) }
            prepared.accepted = true
            prepared.acceptedSession = session
            prepared.acceptedHandle = peerHandle
            if (prepared.protocolVersion == 2) {
                val source = prepared.sourceUri
                    ?: return failPrepared(prepared, "attachment source URI missing")
                val sha = prepared.expectedSha256
                    ?: return failPrepared(prepared, "attachment SHA-256 missing")
                val key = prepared.fileKey
                    ?: return failPrepared(prepared, "attachment encryption key missing")
                if (!preparedFiles.remove(gid, prepared)) return
                val out = OutgoingFile(
                    gid = prepared.gid,
                    messageId = prepared.messageId,
                    peerId = prepared.peerId,
                    fileName = prepared.fileName,
                    mimeType = prepared.mimeType,
                    bytes = null,
                    psk = prepared.psk,
                    call = prepared.prepareCall,
                    plainSize = prepared.expectedSize,
                    sourceUri = source,
                    expectedSha256 = sha,
                    fileKey = key,
                    protocolVersion = 2,
                )
                if (outgoingFiles.putIfAbsent(gid, out) != null) {
                    prepared.prepareCall.setKeepAlive(false)
                    prepared.prepareCall.reject("duplicate active attachment gid")
                    return
                }
                notifyListeners("fileProgress", JSObject()
                    .put("gid", gid).put("peerId", prepared.peerId)
                    .put("stage", "offer_accepted").put("transferred", 0)
                    .put("total", prepared.expectedSize))
                // 同じ関数へ再入し、既存のResponder/DataPath構築をそのまま使う。
                onFileAccept(gid, session, peerHandle, authenticatedBle, peerCanRediscover)
                return
            }
            val payloadTimeout = Runnable {
                preparedFiles[gid]?.let { failPrepared(it, "payload not supplied after accept") }
            }
            prepared.timeoutTask = payloadTimeout
            mainHandler.postDelayed(payloadTimeout, PAYLOAD_BRIDGE_TIMEOUT_MS)
            Log.i(TAG, "prepareFile: accept received gid=$gid expected=${prepared.expectedSize}B")
            notifyListeners("fileProgress", JSObject()
                .put("gid", gid).put("peerId", prepared.peerId)
                .put("stage", "file_accept_received_payload_deferred")
                .put("detail", "expected=${prepared.expectedSize}B"))
            prepared.prepareCall.setKeepAlive(false)
            prepared.prepareCall.resolve(JSObject()
                .put("status", "accepted").put("gid", gid)
                .put("messageId", prepared.messageId))
            return
        }
        val out = outgoingFiles[gid] ?: run {
            Log.w(TAG, "onFileAccept: unknown gid=$gid — ignoring"); return
        }
        if (peerCanRediscover && out.protocolVersion == 2) out.peerCanRediscover = true
        if (out.serverSocket != null) return // Duplicate accepts must not start another writer.
        out.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        // 送信側から見て「相手がacceptした」ことの証跡。
        // pskFp を受信側のログと突き合わせれば、PSK不一致かどうかが即分かる。
        Log.i(TAG, "onFileAccept: gid=$gid peer=${out.peerId.take(16)} " +
            "size=${out.plainSize} v=${out.protocolVersion} pskFp=${pskFingerprint(out.psk)}")
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", out.peerId).put("stage", "file_accept_received")
            .put("detail", "size=${out.plainSize} v=${out.protocolVersion} pskFp=${pskFingerprint(out.psk)}")
            .put("transferred", 0).put("total", out.plainSize))

        val ss = try {
            ServerSocket(0).also { it.soTimeout = ACCEPT_TIMEOUT_MS }
        } catch (e: IOException) {
            failOutgoing(out, "ServerSocket failed: ${e.message}"); return
        }
        out.serverSocket = ss
        Log.i(TAG, "onFileAccept: ServerSocket listening port=${ss.localPort} gid=$gid")
        notifyListeners("fileProgress", JSObject()
            .put("gid", gid).put("peerId", out.peerId).put("stage", "responder_listening")
            .put("detail", "port=${ss.localPort}"))

        val recovery = NanResponderRecovery { SystemClock.elapsedRealtime() }
        out.responderRecovery = recovery
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        out.timeoutTask = Runnable {
            if (outgoingFiles[gid] === out && out.clientSocket == null)
                failOutgoing(out, "responder setup timeout")
        }
        mainHandler.postDelayed(out.timeoutTask!!, recovery.remaining())
        fun sendReady() {
            // ── Responder確立を相手に通知 (2026-08-09 追加) ────────────────
            // NANのDataPathはResponderが先に待ち受けていないと成立しない。
            // requestNetwork(Responder)とServerSocketが揃った「今」を伝えて、
            // 受信側にInitiatorとして要求を出させる。
            // これが無いと受信側が先走り、相手が居ない状態で要求して
            // 永久にコールバックが来ない(2026-08-09 03:14 実測)。
            if (out.protocolVersion == 2 && handshakeBleAvailable?.invoke() == true)
                handshakeAssist.begin(out.peerId, gid, "nan_ready")
            fileDiagnostic(gid, out.peerId, "handshake_responder_requested", "outgoing", powerDetail())
            val readyJson = JSONObject().put("_type", "file_ready").put("g", gid)
            if (out.protocolVersion == 2) readyJson.put("rearm", true)
            selfPubkey?.let { readyJson.put("s", it) }
            val readyBytes = readyJson.toString().toByteArray(Charsets.UTF_8)
            val readyEntry = findEntryForRole(out.peerId, wantPublish = false) ?: findEntryForRole(out.peerId, wantPublish = true)
            if (readyEntry != null) {
                val rToken = msgTokenCounter.getAndIncrement()
                trackPendingSend(rToken,
                    PendingSend("fileready_$gid", out.peerId, readyBytes, readyEntry, 1))
                try {
                    readyEntry.session.sendMessage(readyEntry.handle, rToken, readyBytes)
                    Log.i(TAG, "onFileAccept: file_ready sent gid=$gid")
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", gid).put("peerId", out.peerId).put("stage", "file_ready_sent"))
                } catch (e: Exception) {
                    takePendingSend(rToken)
                    Log.e(TAG, "onFileAccept: file_ready send threw gid=$gid: ${e.message}")
                    fileDiagnostic(gid, out.peerId, "nan_control_throw", "control", "kind=fileready exception=${e.javaClass.simpleName} ${powerDetail()}")
                    if (!handshakeAssist.contains(gid)) {
                        failOutgoing(out, "file_ready send failed: ${e.message}")
                        return
                    }
                }
            } else if (!handshakeAssist.contains(gid)) {
                Log.e(TAG, "onFileAccept: file_ready を送るハンドルが無い gid=$gid")
                failOutgoing(out, "no handle for file_ready")
                return
            }
        }
        fun requestResponder() {
            if (outgoingFiles[gid] !== out || out.clientSocket != null) return
            val attempt = recovery.next() ?: run {
                failOutgoing(out, "responder recovery exhausted"); return
            }
            val respEntry = findEntryForRole(out.peerId, wantPublish = true)
            val pub = publishSession
            // A receiver can replace Subscribe after consent. Binding to its previous
            // PeerHandle pins the responder to a discovery instance which no longer exists.
            // v2 still requires the pair PSK and per-transfer AEAD/hash/receipt verification.
            val stablePsk = preferStableResponder(out.protocolVersion, Build.VERSION.SDK_INT, pub != null)
            val specifier = try { when {
                stablePsk -> WifiAwareNetworkSpecifier.Builder(pub!!)
                    .setPskPassphrase(out.psk).setPort(ss.localPort).build()
                respEntry != null -> WifiAwareNetworkSpecifier.Builder(respEntry.session, respEntry.handle)
                    .setPskPassphrase(out.psk).setPort(ss.localPort).build()
                pub != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !authenticatedBle ->
                    WifiAwareNetworkSpecifier.Builder(pub).setPskPassphrase(out.psk).setPort(ss.localPort).build()
                else -> { failOutgoing(out, "no publish session for responder role"); return }
            } } catch (e: Exception) {
                failOutgoing(out, "responder specifier failed: ${e.javaClass.simpleName}"); return
            }
            fileDiagnostic(gid, out.peerId, "responder_request", "outgoing",
                "attempt=$attempt binding=${if(stablePsk) "pair_psk" else "peer_handle"} publishSession=${System.identityHashCode(pub)} port=${ss.localPort}")
            val request = NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI_AWARE)
                .setNetworkSpecifier(specifier).build()
            val cb = object : ConnectivityManager.NetworkCallback() {
                var available = false
                private fun current() = outgoingFiles[gid] === out && out.netCb === this && recovery.current(attempt)
                fun recover(reason: String) {
                    if (!current() || out.clientSocket != null || !recovery.failed(attempt)) return
                    out.netCb = null
                    releasePathRequest(this, gid, out.peerId, "outgoing", reason)
                    fileDiagnostic(gid, out.peerId, "responder_request_released", "outgoing", "attempt=$attempt reason=$reason")
                    if (out.protocolVersion != 2) { failOutgoing(out, reason); return }
                    // Keep consent, payload and TCP listener. A late old callback cannot close the replacement.
                    if (attempt == 2) { failOutgoing(out, "responder recovery exhausted"); return }
                    mainHandler.postDelayed({
                        retryResponderPublication(out, pub, stablePsk && !available, ::requestResponder)
                    }, 500)
                }
                override fun onAvailable(network: Network) {
                    if (!current()) return
                    available = true
                    fileDiagnostic(gid, out.peerId, "handshake_datapath_available", "outgoing", "attempt=$attempt ${powerDetail()}")
                    notifyListeners("fileProgress", JSObject().put("gid",gid).put("peerId",out.peerId)
                        .put("stage","responder_datapath_up").put("detail","port=${ss.localPort}"))
                }
                override fun onLost(network: Network) { recover("responder network lost") }
                override fun onUnavailable() { recover("responder network unavailable") }
            }
            out.netCb = cb
            try {
                pathRequests.reserve(cb, out.peerId)
                cm.requestNetwork(request, cb, mainHandler, 30_000)
                fileDiagnostic(gid, out.peerId, "path_request_registered", "outgoing", "attempt=$attempt callback=${System.identityHashCode(cb)}")
            }
            catch (e: Exception) { failOutgoing(out, "requestNetwork failed: ${e.message}"); return }
            out.rearmResponder = {
                if (outgoingFiles[gid] === out && out.netCb === cb && out.clientSocket == null) {
                    when (recovery.peerRetry(attempt, cb.available)) {
                        NanResponderRecovery.PeerRetry.REPLACE -> cb.recover("peer_requested_attempt_2")
                        NanResponderRecovery.PeerRetry.ACK -> {
                            fileDiagnostic(gid, out.peerId, "responder_retry_ready", "outgoing",
                                "attempt=2 registration=$attempt pathAvailable=${cb.available}")
                            sendRearm(out.peerId, gid, "nan_rearmed", out.fileKey!!)
                        }
                        NanResponderRecovery.PeerRetry.IGNORE -> Unit
                    }
                }
            }
            if (out.retryRequested) out.rearmResponder?.invoke() else sendReady()
        }
        requestResponder()
        if (outgoingFiles[gid] !== out) return

        // accept(1接続のみ)して送出
        ioExecutor.execute {
            var verifiedDelivery = false
            try {
                Log.i(TAG, "sendFile: waiting TCP accept gid=$gid port=${ss.localPort}")
                val client = ss.accept()
                out.clientSocket = client
                Log.i(TAG, "sendFile: TCP accepted from ${client.inetAddress} gid=$gid")
                mainHandler.post {
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", gid).put("peerId", out.peerId).put("stage", "tcp_accepted"))
                }
                try { client.use { sock ->
                    val remote = sock.inetAddress
                    // 緩和策: ServerSocket(0)は全インターフェースにバインドされるため、
                    // NANリンク(リンクローカルIPv6)以外からの接続は拒否する
                    if (remote !is java.net.Inet6Address || !remote.isLinkLocalAddress) {
                        Log.w(TAG, "sendFile: rejecting non-linklocal connection from $remote")
                        mainHandler.post {
                            notifyListeners("fileProgress", JSObject()
                                .put("gid", gid).put("peerId", out.peerId)
                                .put("stage", "tcp_rejected_source")
                                .put("detail", "from=$remote"))
                        }
                        throw IOException("unauthorized connection source")
                    }
                    // ── 転送中のソケットタイムアウト ────────────────────
                    // 未設定だと read が永久にブロックしうる。
                    sock.soTimeout = IO_TIMEOUT_MS

                    // ── use{} を使わず明示的に順序を制御 (2026-08-13 修正) ──
                    // 【前回の不具合】
                    // DataOutputStream(BufferedOutputStream(...)).use { ... } で
                    // 囲んでいたため、ブロックを抜けた時点で close() が走り、
                    // その直後に呼んでいた shutdownOutput() と噛み合わず、
                    // バッファに残ったデータが送出される前に接続が畳まれていた。
                    //
                    // 実測(2026-08-09 09:42):
                    //   [送信] tcp_write_done 76554B in 2ms   ← 2msはあり得ない
                    //                                            (バッファに積んだだけ)
                    //   [受信] tcp_header_read expect=76554B  ← ヘッダは届いた
                    //   [受信] SocketException: Software caused connection abort
                    // 受信側が本体を待っている最中に送信側が接続を閉じていた。
                    //
                    // 【修正】
                    // close を自動に任せず、
                    //   write → flush(実送出) → shutdownOutput(送信終了宣言)
                    //   → 相手のcloseを待つ → 最後にsocket close
                    // の順序を明示する。BufferedOutputStreamも挟まない
                    // (out.bytes は既にメモリ上の完全なバイト列なので、
                    //  二重バッファリングは遅延を生むだけで利点がない)。
                    val wStart = System.currentTimeMillis()
                    val dos = DataOutputStream(sock.getOutputStream())
                    if (out.protocolVersion == 2) {
                        writeAttachmentV2(dos, out)
                    } else {
                        val legacyBytes = out.bytes ?: throw IOException("legacy payload missing")
                        val nameBytes = out.fileName.toByteArray(Charsets.UTF_8)
                        val mimeBytes = out.mimeType.toByteArray(Charsets.UTF_8)
                        dos.writeInt(nameBytes.size); dos.write(nameBytes)
                        dos.writeInt(mimeBytes.size); dos.write(mimeBytes)
                        dos.writeInt(legacyBytes.size)
                        Log.i(TAG, "sendFile: legacy header written, writing ${legacyBytes.size}B gid=$gid")
                        dos.write(legacyBytes)
                    }
                    dos.flush()
                    val wMs = System.currentTimeMillis() - wStart
                    fileDiagnostic(gid, out.peerId, "tcp_write_flushed_native", "outgoing",
                        "total=${out.plainSize} durationMs=$wMs")
                    Log.i(TAG, "sendFile: flush完了 ${out.plainSize}B in ${wMs}ms gid=$gid")
                    mainHandler.post {
                        notifyListeners("fileProgress", JSObject()
                            .put("gid", gid).put("peerId", out.peerId)
                            .put("stage", "tcp_write_done")
                            .put("detail", "${out.plainSize}B in ${wMs}ms")
                            .put("transferred", out.plainSize).put("total", out.plainSize))
                    }

                    // 送信方向だけ閉じる。これで相手のreadFullyがEOFで満たされる。
                    // ソケット本体はまだ閉じない(相手が読み終える前にRSTになるため)。
                    if (out.protocolVersion != 2) sock.shutdownOutput()

                    // 相手が読み切ってcloseするまで待つ。EOF(-1)が返れば完了。
                    // ここで待たずに抜けると client.use{} の close が走り、
                    // 転送途中でも接続が切れてしまう。
                    //
                    // 待ち時間は転送時間に比例するので、データ量から見積もる
                    // (最低5秒、1MBあたり+5秒、上限はIO_TIMEOUT_MS)。
                    // 相手が異常終了した場合にここで固まらないための保険。
                    val waitMs = (5_000 + (out.plainSize / 1024 / 1024) * 5_000)
                        .coerceAtMost(IO_TIMEOUT_MS)
                    sock.soTimeout = waitMs
                    val ack = try {
                        sock.getInputStream().read()
                    } catch (e: Exception) {
                        Log.w(TAG, "sendFile: 完了待ちで例外 gid=$gid: ${e.message}")
                        -2
                    }
                    // A cancelled receiver also closes TCP. EOF alone is not success for v2.
                    requireAttachmentReceipt(out.protocolVersion, ack)
                    if (out.protocolVersion == 2) {
                        synchronized(this@WifiAwareEngine) {
                            if (outgoingFiles[gid] !== out) throw IOException("cancelled transfer")
                            attachmentTerminals.finish(out.peerId, gid, "complete")
                            verifiedDelivery = true
                        }
                        sock.soTimeout = ATTACHMENT_CLOSE_TIMEOUT_MS
                        val closeResult = finishVerifiedAttachmentSend(ack, sock.getInputStream(),
                            sock.getOutputStream()) { sock.shutdownOutput() }
                        fileDiagnostic(gid, out.peerId, "receipt_close_native", "outgoing",
                            "result=${closeResult.name} deliveryVerified=true")
                    }
                    Log.i(TAG, "sendFile: peer closed (ack=$ack) gid=$gid")
                    mainHandler.post {
                        notifyListeners("fileProgress", JSObject()
                            .put("gid", gid).put("peerId", out.peerId)
                            .put("stage", "tcp_peer_closed").put("detail", "ack=$ack"))
                    }
                } } catch (e: IOException) {
                    if (!verifiedDelivery) throw e
                    fileDiagnostic(gid, out.peerId, "receipt_cleanup_native", "outgoing",
                        "result=${e.javaClass.simpleName} deliveryVerified=true")
                }
                out.clientSocket = null
                Log.d(TAG, "sendFile: sent gid=$gid ${out.plainSize}B → ${out.peerId}")
                synchronized(this@WifiAwareEngine) {
                    if (!outgoingFiles.remove(gid, out)) throw IOException("cancelled transfer")
                    attachmentTerminals.finish(out.peerId, gid, "complete")
                }
                fileDiagnostic(gid, out.peerId, "send_completed_native", "outgoing",
                    "total=${out.plainSize}")
                mainHandler.post {
                    cleanupOutgoing(out)
                    notifyListeners("fileSent", JSObject()
                        .put("peerId", out.peerId).put("gid", gid)
                        .put("messageId", out.messageId).put("size", out.plainSize)
                        .put("sha256", out.expectedSha256 ?: "")
                        .put("protocolVersion", out.protocolVersion))
                    out.call.setKeepAlive(false)
                    out.call.resolve(JSObject().put("status", "sent").put("gid", gid)
                        .put("messageId", out.messageId).put("size", out.plainSize))
                }
            } catch (e: Exception) {
                Log.e(TAG, "sendFile transfer error gid=$gid: ${e.message}")
                mainHandler.post { failOutgoing(out, e.message ?: "transfer failed") }
            }
        }
    }

    /** v2 wire formatを暗号化しながら送る。平文・暗号文とも全体を保持しない。 */
    private fun writeAttachmentV2(dos: DataOutputStream, out: OutgoingFile) {
        val sourceUri = out.sourceUri ?: throw IOException("attachment source URI missing")
        val expectedHash = out.expectedSha256 ?: throw IOException("attachment SHA-256 missing")
        val key = out.fileKey ?: throw IOException("attachment key missing")
        val nameBytes = out.fileName.toByteArray(Charsets.UTF_8)
        val mimeBytes = out.mimeType.toByteArray(Charsets.UTF_8)
        if (nameBytes.size > MAX_NAME_BYTES || mimeBytes.size > MAX_MIME_BYTES) {
            throw IOException("attachment metadata too large")
        }
        val hashBytes = expectedHash.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
        val iv = ByteArray(GCM_IV_BYTES).also { SecureRandom().nextBytes(it) }
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, iv))
            updateAAD(attachmentAad(out.gid, out.plainSize, expectedHash))
        }

        dos.writeInt(FILE_MAGIC_V2)
        dos.writeInt(nameBytes.size); dos.write(nameBytes)
        dos.writeInt(mimeBytes.size); dos.write(mimeBytes)
        dos.writeInt(out.plainSize)
        dos.write(hashBytes)
        dos.write(iv)

        val digest = MessageDigest.getInstance("SHA-256")
        var sent = 0
        var lastProgressAt = 0L
        context.contentResolver.openInputStream(sourceUri)?.use { input ->
            val buffer = ByteArray(STREAM_BUFFER_BYTES)
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                if (!outgoingFiles.containsKey(out.gid)) throw IOException("transfer cancelled")
                sent += read
                if (sent > out.plainSize) throw IOException("source grew during transfer")
                digest.update(buffer, 0, read)
                cipher.update(buffer, 0, read)?.takeIf { it.isNotEmpty() }?.let(dos::write)
                out.diagnosticPlainBytes = sent
                val now = SystemClock.elapsedRealtime()
                if (now - lastProgressAt >= PROGRESS_INTERVAL_MS || sent == out.plainSize) {
                    lastProgressAt = now
                    val progressSnapshot = sent
                    mainHandler.post {
                        notifyListeners("fileProgress", JSObject()
                            .put("gid", out.gid).put("peerId", out.peerId)
                            .put("stage", "transferring")
                            .put("transferred", progressSnapshot).put("total", out.plainSize))
                    }
                }
            }
        } ?: throw IOException("cannot reopen selected file")
        if (sent != out.plainSize) throw IOException("source size changed: $sent != ${out.plainSize}")
        val actualHash = digest.digest().toHex()
        if (!actualHash.equals(expectedHash, ignoreCase = true)) {
            throw IOException("source SHA-256 changed before transfer")
        }
        cipher.doFinal()?.takeIf { it.isNotEmpty() }?.let(dos::write)
    }

    /** 受信側: 確立したDataPath経由でTCP受信 */
    private fun receiveFileOverTcp(network: Network, addr: java.net.Inet6Address, port: Int, inc: IncomingFile) {
        // ── 受信の各段階を計測 (2026-08-09 追加) ────────────────────────
        // 実測(2026-08-09 06:19)で datapath_up の後、受信側に
        // fileReceived も fileError も一切出ないまま2分経過した。
        // TCP connect したのか、ヘッダを読めたのか、本体で詰まったのかが
        // 判別できなかったため、段階ごとに残す。
        fun stage(name: String, detail: String = "") {
            mainHandler.post {
                notifyListeners("fileProgress", JSObject()
                    .put("gid", inc.gid).put("peerId", inc.peerId)
                    .put("stage", name).put("detail", detail))
            }
        }
        var receivedEventQueued = false
        val storageLease = if (inc.protocolVersion == 2) ReceivedFileStorage.beginReceive() else null
        try {
            Log.i(TAG, "receiveFileOverTcp: connecting to [$addr]:$port gid=${inc.gid}")
            stage("tcp_connecting", "[$addr]:$port")

            // ── connectをリトライする (2026-08-13 追加) ────────────────────
            // 【なぜ必要か】
            // NANのDataPathは両端で確立タイミングがずれる。
            // 受信側(Initiator)の onCapabilitiesChanged でポートが取れても、
            // 送信側(Responder)のリンクがまだ使える状態とは限らない。
            //
            // 実測(2026-08-13 12:45):
            //   12:45:04 [受信] datapath_up → 即 tcp_connecting
            //   12:45:06 [送信] responder_datapath_up   ← 2秒遅れ
            //   12:45:24 [受信] SocketTimeoutException (20秒待って失敗)
            //   12:45:26 [送信] responder_net_lost      ← 誰も来ないままリンク破棄
            // 受信側が2秒早く、その時点では相手が待ち受けられていない。
            // 1回きりの長いタイムアウトでは、この「早すぎた1回」で終わってしまう。
            //
            // 【対処】
            // 短いタイムアウトで何度も試す。合計の待ち時間は同程度でも、
            // 相手が準備できた瞬間を拾える確率が大きく上がる。
            // ソケットは接続失敗すると再利用できないため、毎回作り直す。
            var sock: java.net.Socket? = null
            var lastErr: Exception? = null
            for (attempt in 1..CONNECT_MAX_ATTEMPTS) {
                if (incomingFiles[inc.gid] !== inc) throw IOException("cancelled transfer")
                var attemptSocket: java.net.Socket? = null
                try {
                    val candidate = network.socketFactory.createSocket()
                    attemptSocket = candidate
                    synchronized(this@WifiAwareEngine) {
                        if (incomingFiles[inc.gid] !== inc) {
                            candidate.close()
                            throw IOException("cancelled transfer")
                        }
                        inc.clientSocket = candidate
                    }
                    candidate.connect(
                        java.net.InetSocketAddress(addr, port), CONNECT_ATTEMPT_TIMEOUT_MS)
                    sock = candidate
                    attemptSocket = null // 所有権をsockへ移したのでcatch/finallyでは閉じない
                    Log.i(TAG, "receiveFileOverTcp: connected (attempt $attempt) gid=${inc.gid}")
                    stage("tcp_connected", "attempt=$attempt")
                    break
                } catch (e: Exception) {
                    try { attemptSocket?.close() } catch (_: Exception) {}
                    lastErr = e
                    Log.w(TAG, "receiveFileOverTcp: connect attempt $attempt/$CONNECT_MAX_ATTEMPTS " +
                        "failed gid=${inc.gid}: ${e.javaClass.simpleName}")
                    if (attempt < CONNECT_MAX_ATTEMPTS) {
                        stage("tcp_connect_retry", "attempt=$attempt")
                        Thread.sleep(CONNECT_RETRY_INTERVAL_MS)
                    }
                }
            }
            if (sock == null) throw (lastErr ?: IOException("connect failed"))
            inc.clientSocket = sock

            sock.use { sck ->
                sck.soTimeout = IO_TIMEOUT_MS
                val rStart = System.currentTimeMillis()
                DataInputStream(java.io.BufferedInputStream(sck.getInputStream())).use { dis ->
                    if (inc.protocolVersion == 2) {
                        val received = receiveAttachmentV2(dis, inc, ::stage)
                        // Transfer timeout no longer applies once storage has committed.
                        // Keep incomingFiles registered (and NAN busy) during the final wait.
                        inc.timeoutTask?.let { mainHandler.removeCallbacks(it) }
                        sck.soTimeout = ATTACHMENT_CLOSE_TIMEOUT_MS
                        val confirmation = returnVerifiedAttachmentReceipt(dis, sck.getOutputStream()) {
                            fileDiagnostic(inc.gid, inc.peerId, "receipt_sent_native", "incoming")
                        }
                        if (confirmation == ReceiptConfirmation.SEND_FAILED) {
                            fileDiagnostic(inc.gid, inc.peerId, "receipt_send_failed", "incoming",
                                "saved=true")
                        } else {
                            fileDiagnostic(inc.gid, inc.peerId, "receipt_confirmation_native", "incoming",
                                "seen=${confirmation == ReceiptConfirmation.CONFIRMED} result=${confirmation.name} saved=true")
                        }
                        try { sck.shutdownOutput() } catch (_: Exception) {}
                        // Send EOF first so the sender can finish TCP and release its responder.
                        // Only the IO worker waits. Lost may already have arrived before EOF.
                        if (confirmation == ReceiptConfirmation.CONFIRMED) {
                            val ended = try {
                                inc.pathEnded.await(ATTACHMENT_CLOSE_TIMEOUT_MS.toLong(), java.util.concurrent.TimeUnit.MILLISECONDS)
                            } catch (_: InterruptedException) {
                                Thread.currentThread().interrupt()
                                false
                            }
                            fileDiagnostic(inc.gid, inc.peerId, "receiver_path_close_wait", "incoming", "ended=$ended")
                        }
                        incomingFiles.remove(inc.gid, inc)
                        mainHandler.post {
                            cleanupIncoming(inc)
                            notifyListeners("fileReceived", JSObject()
                                .put("peerId", inc.peerId)
                                .put("gid", inc.gid)
                                .put("messageId", inc.messageId)
                                .put("fileName", received.fileName)
                                .put("mimeType", received.mimeType)
                                .put("size", received.size)
                                .put("sha256", received.sha256)
                                .put("localPath", received.file.absolutePath)
                                .put("contentUri", received.contentUri)
                                .put("protocolVersion", 2))
                        }
                        receivedEventQueued = true
                        return@use
                    }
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
                    Log.i(TAG, "receiveFileOverTcp: header OK, reading ${dataLen}B gid=${inc.gid}")
                    stage("tcp_header_read", "expect=${dataLen}B")
                    val dataBytes = ByteArray(dataLen).also { dis.readFully(it) }
                    BackgroundDiagnostics.record(context, "native_tcp_body_received", "aware", inc.messageId, "bytes=$dataLen")
                    Log.i(TAG, "receiveFileOverTcp: body read ${dataLen}B in " +
                        "${System.currentTimeMillis() - rStart}ms gid=${inc.gid}")
                    stage("tcp_body_read", "${dataLen}B in ${System.currentTimeMillis() - rStart}ms")

                    // ── 読み切りを送信側へ通知 (2026-08-13 追加) ──────────
                    // 送信側は shutdownOutput 後に read() でこちらのcloseを
                    // 待っている。ここで送信方向を閉じてEOFを返し、
                    // 送信側の完了待ちを解く。これをしないと送信側が
                    // IO_TIMEOUT_MS(30秒)まで待たされる。
                    try { sck.shutdownOutput() } catch (_: Exception) {}

                    val fileName = String(nameBytes, Charsets.UTF_8)
                    val mimeType = String(mimeBytes, Charsets.UTF_8)
                    val base64   = Base64.encodeToString(dataBytes, Base64.NO_WRAP)
                    Log.d(TAG, "fileReceived gid=${inc.gid}: $fileName ($dataLen B) from ${inc.peerId}")

                    incomingFiles.remove(inc.gid)
                    mainHandler.post {
                        cleanupIncoming(inc)
                        // peerIdはハンドシェイクで確定済み(旧実装はIPアドレスを渡していて
                        // JS側でpubkeyに紐づけられなかった)
                        BackgroundDiagnostics.record(context, "bridge_emit_tcp", "aware", inc.messageId, "listener=${hasListeners("fileReceived")}")
                        notifyListeners("fileReceived", JSObject()
                            .put("peerId",   inc.peerId)
                            .put("gid",      inc.gid)
                            .put("messageId", inc.messageId)
                            .put("fileName", fileName)
                            .put("mimeType", mimeType)
                            .put("size",     dataLen)
                            .put("data",     base64))
                    }
                }
            }
            inc.clientSocket = null
        } catch (e: Exception) {
            if (receivedEventQueued && e is IOException) {
                fileDiagnostic(inc.gid, inc.peerId, "receipt_cleanup_native", "incoming",
                    "result=${e.javaClass.simpleName} saved=true")
                mainHandler.post { cleanupIncoming(inc) }
                return
            }
            Log.e(TAG, "receiveFileOverTcp error gid=${inc.gid}: " +
                "${e.javaClass.simpleName}: ${e.message}")
            stage("tcp_receive_error", "${e.javaClass.simpleName}: ${e.message}")
            incomingFiles.remove(inc.gid)
            mainHandler.post {
                cleanupIncoming(inc)
                notifyListeners("fileError", JSObject()
                    .put("peerId", inc.peerId).put("gid", inc.gid)
                    .put("error", e.message ?: "receive failed"))
            }
        } finally { storageLease?.close() }
    }

    private data class ReceivedAttachment(
        val file: File,
        val contentUri: String,
        val fileName: String,
        val mimeType: String,
        val size: Int,
        val sha256: String,
    )

    /** v2 wire formatを一時ファイルへ復号し、GCM認証・サイズ・SHAを全て確認後に確定する。 */
    private fun receiveAttachmentV2(
        dis: DataInputStream,
        inc: IncomingFile,
        stage: (String, String) -> Unit,
    ): ReceivedAttachment {
        val key = inc.fileKey ?: throw IOException("attachment key missing")
        if (dis.readInt() != FILE_MAGIC_V2) throw IOException("bad attachment magic")
        val nameLen = dis.readInt()
        if (nameLen <= 0 || nameLen > MAX_NAME_BYTES) throw IOException("bad name length")
        val nameBytes = ByteArray(nameLen).also(dis::readFully)
        val mimeLen = dis.readInt()
        if (mimeLen <= 0 || mimeLen > MAX_MIME_BYTES) throw IOException("bad MIME length")
        val mimeBytes = ByteArray(mimeLen).also(dis::readFully)
        val plainSize = dis.readInt()
        if (plainSize <= 0 || plainSize > MAX_FILE_BYTES || plainSize != inc.expectedSize) {
            throw IOException("attachment size mismatch: $plainSize != ${inc.expectedSize}")
        }
        val wireHash = ByteArray(32).also(dis::readFully).toHex()
        val expectedHash = inc.expectedSha256
            ?: throw IOException("expected attachment SHA-256 missing")
        if (!wireHash.equals(expectedHash, ignoreCase = true)) {
            throw IOException("attachment offer/header SHA-256 mismatch")
        }
        val iv = ByteArray(GCM_IV_BYTES).also(dis::readFully)
        val fileName = sanitizeFileName(String(nameBytes, Charsets.UTF_8))
        val mimeType = String(mimeBytes, Charsets.UTF_8).take(MAX_MIME_BYTES)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_BITS, iv))
            updateAAD(attachmentAad(inc.gid, plainSize, expectedHash))
        }

        val receivedDir = File(context.filesDir, "received").also { dir ->
            if (!dir.exists() && !dir.mkdirs()) throw IOException("cannot create received directory")
        }
        val partFile = File(receivedDir, ".${inc.gid}.part")
        val finalFile = File(receivedDir, "${inc.gid}_$fileName")
        var finalized = false
        try {
            val digest = MessageDigest.getInstance("SHA-256")
            var plainWritten = 0
            var encryptedRemaining = plainSize + GCM_TAG_BYTES
            var lastProgressAt = 0L
            FileOutputStream(partFile, false).use { output ->
                val buffer = ByteArray(STREAM_BUFFER_BYTES)
                while (encryptedRemaining > 0) {
                    if (!incomingFiles.containsKey(inc.gid)) throw IOException("transfer cancelled")
                    val read = dis.read(buffer, 0, minOf(buffer.size, encryptedRemaining))
                    if (read < 0) throw EOFException("attachment ciphertext truncated")
                    encryptedRemaining -= read
                    val plain = cipher.update(buffer, 0, read)
                    if (plain != null && plain.isNotEmpty()) {
                        output.write(plain)
                        digest.update(plain)
                        plainWritten += plain.size
                        inc.diagnosticPlainBytes = plainWritten
                    }
                    val now = SystemClock.elapsedRealtime()
                    if (now - lastProgressAt >= PROGRESS_INTERVAL_MS) {
                        lastProgressAt = now
                        val progressSnapshot = plainWritten
                        stage("transferring", "$progressSnapshot/$plainSize")
                        mainHandler.post {
                            notifyListeners("fileProgress", JSObject()
                                .put("gid", inc.gid).put("peerId", inc.peerId)
                                .put("stage", "transferring")
                                .put("transferred", progressSnapshot).put("total", plainSize))
                        }
                    }
                }
                val tail = cipher.doFinal()
                if (tail.isNotEmpty()) {
                    output.write(tail)
                    digest.update(tail)
                    plainWritten += tail.size
                }
                output.fd.sync()
            }
            if (plainWritten != plainSize) {
                throw IOException("decrypted size mismatch: $plainWritten != $plainSize")
            }
            val actualHash = digest.digest().toHex()
            if (!actualHash.equals(expectedHash, ignoreCase = true)) {
                throw IOException("attachment SHA-256 verification failed")
            }
            val shareUri = FileProvider.getUriForFile(
                context, context.packageName + ".fileprovider", finalFile
            ).toString()
            synchronized(this@WifiAwareEngine) {
                if (incomingFiles[inc.gid] !== inc) throw IOException("cancelled transfer")
                commitReceivedFile(partFile, finalFile) {
                    val persist = persistAttachment ?: throw IOException("native inbox unavailable")
                    persist(JSObject().put("peerId", inc.peerId).put("gid", inc.gid)
                        .put("messageId", inc.messageId).put("fileName", fileName)
                        .put("mimeType", mimeType).put("size", plainSize)
                        .put("sha256", actualHash).put("localPath", finalFile.absolutePath)
                        .put("contentUri", shareUri).put("protocolVersion", 2))
                }
                finalized = true
                attachmentTerminals.finish(inc.peerId, inc.gid, "complete")
            }
            inc.diagnosticPlainBytes = plainSize
            fileDiagnostic(inc.gid, inc.peerId, "receive_verified_saved_native", "incoming", "total=$plainSize")
            stage("verified", "$plainSize bytes sha256=${actualHash.take(12)}")
            return ReceivedAttachment(finalFile, shareUri, fileName, mimeType, plainSize, actualHash)
        } finally {
            if (!finalized) partFile.delete()
        }
    }

    private fun releasePathRequest(cb: ConnectivityManager.NetworkCallback, gid: String, peer: String, direction: String, reason: String) {
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val result = pathRequests.release(cb) { cm.unregisterNetworkCallback(cb) }
        fileDiagnostic(gid, peer, "path_request_release", direction,
            "callback=${System.identityHashCode(cb)} reason=$reason unregister=$result")
    }

    private fun cleanupOutgoing(o: OutgoingFile) {
        o.rearmResponder = null
        o.responderRecovery?.close()
        handshakeAssist.remove(o.gid)
        // 転送が終わったので、先送りしていた再発見があれば実行する
        mainHandler.post { runDeferredRediscovery() }
        o.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        try { o.clientSocket?.close() } catch (_: Exception) {}
        try { o.serverSocket?.close() } catch (_: Exception) {}
        o.netCb?.let { cb ->
            o.netCb = null
            releasePathRequest(cb, o.gid, o.peerId, "outgoing", "cleanup")
        }
    }

    private fun cleanupIncoming(i: IncomingFile) {
        i.pathEnded.countDown()
        i.pathRecovery.close()
        i.discoveryTask?.let { mainHandler.removeCallbacks(it) }; i.discoveryTask = null
        handshakeAssist.remove(i.gid)
        mainHandler.post { runDeferredRediscovery() }
        i.timeoutTask?.let { mainHandler.removeCallbacks(it) }
        try { i.clientSocket?.close() } catch (_: Exception) {}
        i.netCb?.let { cb ->
            i.netCb = null
            releasePathRequest(cb, i.gid, i.peerId, "incoming", "cleanup")
        }
    }

    private fun failOutgoing(o: OutgoingFile, reason: String) {
        // onUnavailable/onLost/ServerSocket.close() がほぼ同時に到来し得る。
        // 最初の完了者だけが後始末と NativeCall.reject を担当する。
        if (!outgoingFiles.remove(o.gid, o)) return
        cleanupOutgoing(o)
        notifyListeners("fileError", JSObject()
            .put("peerId", o.peerId).put("gid", o.gid).put("error", reason))
        o.call.setKeepAlive(false)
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
            if (LocalReadyFrame.matches(raw)) {
                val (sender, sealed) = LocalReadyFrame.decode(raw)
                if (LocalReadyFrame.isText(raw)) receiveTextFollowup?.invoke(sender, sealed)
                else receiveReadyFollowup?.invoke(sender, sealed)
                return
            }
            val json = JSONObject(String(raw, Charsets.UTF_8))
            val type = json.optString("_type", "")

            // Authenticate before using the packet to update any discovery/transfer state.
            if (type == "nan_rearm" || type == "nan_rearmed") {
                val gid = json.optString("g")
                val peer = json.optString("s")
                val key = if (type == "nan_rearm") outgoingFiles[gid]?.takeIf { it.peerId == peer }?.fileKey
                    else incomingFiles[gid]?.takeIf { it.peerId == peer }?.fileKey
                if (key != null && json.optInt("attempt") == 2 &&
                    MessageDigest.isEqual(rearmTag(key, type, gid, peer), Base64.decode(json.optString("a"), Base64.DEFAULT))) {
                    mainHandler.post { receiveRearm(peer, gid, type) }
                }
                return
            }

            // v2チャンクの送信元申告(チャンク0のみ"s"に64hex)
            // ── 登録をハンドシェイク分岐より前に移動 (2026-08-09) ──────────
            // 旧実装は file_accept を先に処理して return していたため、
            // file_accept に載せた "s"(2026-08-07追加)が一度も
            // registerHandleFront に渡っていなかった。
            // publish由来ハンドルを確実に得るには、まず登録してから分岐する。
            val srcPeerId = json.optString("s").takeIf { it.matches(Regex("^[0-9a-fA-F]{64}$")) }
            val gid = json.optString("m").ifEmpty { json.optString("g") }
            val mid = gid.ifEmpty { UUID.randomUUID().toString() }
            BackgroundDiagnostics.record(context, "native_receive", "aware", mid, "chunk=${json.optInt("i", 0)} total=${json.optInt("t", 1)}")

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

            // ── ファイル転送ハンドシェイク(ネイティブ間プロトコル) ──
            // ハンドル登録の後に処理する(上のコメント参照)
            if (type == "file_reject") {
                val g = json.optString("g")
                val reason = json.optString("reason", "rejected")
                preparedFiles[g]?.let { p ->
                    Log.w(TAG, "file_reject received for prepared gid=$g reason=$reason")
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", g).put("peerId", p.peerId)
                        .put("stage", "offer_rejected").put("detail", reason))
                    failPrepared(p, "peer rejected file: $reason")
                } ?: outgoingFiles[g]?.let { o ->
                    Log.w(TAG, "file_reject received gid=$g reason=$reason")
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", g).put("peerId", o.peerId)
                        .put("stage", "offer_rejected").put("detail", reason))
                    failOutgoing(o, "peer rejected file: $reason")
                }
                return
            }
            if (type == "fc") {
                val g = json.optString("g")
                if (g.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) &&
                    peerId.matches(Regex("^[0-9a-f]{64}$"))) {
                    // Do not mutate transfer state before JS verifies the transfer-specific MAC.
                    notifyListeners("fileCancel", JSObject().put("gid", g)
                        .put("peerId", peerId).put("auth", json.optString("a")))
                }
                return
            }
            if (type == "file_abort") {
                val g = json.optString("g")
                val reason = json.optString("reason", "peer_aborted")
                fileDiagnostic(g, peerId, "abort_received_native", "control",
                    "prepared=${preparedFiles.containsKey(g)} outgoing=${outgoingFiles.containsKey(g)} incoming=${incomingFiles.containsKey(g)}")
                preparedFiles[g]?.let { failPrepared(it, "peer aborted: $reason") }
                    ?: outgoingFiles[g]?.let { failOutgoing(it, "peer aborted: $reason") }
                return
            }
            if (type == "file_accept") {
                val g = json.optString("g")
                val sess = fromSession ?: publishSession ?: subscribeSession
                val owner = preparedFiles[g]?.peerId ?: outgoingFiles[g]?.peerId
                if (g.isNotEmpty() && sess != null && owner == peerId) {
                    fileDiagnostic(g, peerId, "handshake_nan_received", "control", "kind=file_accept session=${sessionName(sess)} ${powerDetail()}")
                    onFileAccept(g, sess, peerHandle, peerCanRediscover = json.optBoolean("rearm"))
                }
                return
            }
            if (type == "file_ready") {
                // 送信側のResponderが待ち受け完了 → Initiatorとして要求を出す
                val g = json.optString("g")
                if (g.isNotEmpty() && incomingFiles[g]?.peerId == peerId) mainHandler.post {
                    fileDiagnostic(g, peerId, "handshake_nan_received", "control", "kind=file_ready ${powerDetail()}")
                    startIncomingDataPath(g, json.optBoolean("rearm"))
                }
                return
            }

            val rawStr = String(raw, Charsets.UTF_8)
            when (type) {
                "f2" -> {
                    val offerGid = json.optString("g")
                    val size = json.optInt("z", -1)
                    val hashHex = try {
                        Base64.decode(
                            json.optString("h"),
                            Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING,
                        ).takeIf { it.size == 32 }?.toHex()
                    } catch (_: Exception) { null }
                    if (!offerGid.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) ||
                        size <= 0 || size > MAX_FILE_BYTES || hashHex == null) {
                        Log.w(TAG, "f2: invalid attachment offer gid=$offerGid size=$size")
                        if (offerGid.isNotEmpty()) sendFileReject(peerId, offerGid, "invalid_offer")
                        return
                    }
                    if (attachmentTerminals.state(peerId, offerGid) != null) return
                    incomingFiles[offerGid]?.let { active ->
                        if (active.peerId == peerId && active.expectedSize == size && active.expectedSha256 == hashHex) {
                            fileDiagnostic(offerGid, peerId, "nan_metadata_duplicate", "incoming")
                            retryHandshakeAssist()
                        }
                        return
                    }
                    if (hasFileTransferForPeer(peerId)) {
                        sendFileReject(peerId, offerGid, "peer_busy")
                        return
                    }
                    val offeredName = sanitizeFileName(json.optString("n", "attachment"))
                    val offeredMime = json.optString("t", "application/octet-stream")
                        .take(MAX_MIME_BYTES)
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", offerGid).put("peerId", peerId)
                        .put("stage", "offer_received").put("transferred", 0)
                        .put("total", size))
                    notifyListeners("fileOffer", JSObject()
                        .put("peerId", peerId)
                        .put("gid", offerGid)
                        .put("messageId", offerGid)
                        .put("fileName", offeredName)
                        .put("mimeType", offeredMime)
                        .put("size", size)
                        .put("sha256", hashHex)
                        .put("protocolVersion", 2))
                }
                "file_meta" -> {
                    val offerGid = json.optString("g")
                    val offerMessageId = json.optString("m")
                        .takeIf { it.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) }
                        ?: "awf_$offerGid"
                    if (hasFileTransferForPeer(peerId)) {
                        Log.w(TAG, "file_meta: peer busy — rejecting gid=$offerGid")
                        sendFileReject(peerId, offerGid, "peer_busy")
                        notifyListeners("fileProgress", JSObject()
                            .put("gid", offerGid).put("peerId", peerId)
                            .put("stage", "offer_rejected_busy_native"))
                        return
                    }
                    notifyListeners("fileProgress", JSObject()
                        .put("gid", offerGid).put("peerId", peerId)
                        .put("stage", "meta_received")
                        .put("detail", "size=${json.optInt("size")}"))
                    // JSに専用イベントで通知(チャンク経路と混ぜない)。
                    // JS側がacceptFile()を呼ぶとハンドシェイクが進む。
                    notifyListeners("fileOffer", JSObject()
                        .put("peerId",   peerId)
                        .put("gid",      json.optString("g"))
                        .put("messageId", offerMessageId)
                        .put("fileName", json.optString("fileName"))
                        .put("mimeType", json.optString("mimeType"))
                        .put("size",     json.optInt("size")))
                }
                else -> {
                    // v2チャンク(m/i/t/s/c)をそのままJSへ。再組立はJS側のingestAwarePacket。
                    BackgroundDiagnostics.record(context, "bridge_emit", "aware", mid, "listener=${hasListeners("messageReceived")}")
                    notifyListeners("messageReceived", JSObject()
                        .put("mid",     mid)
                        .put("via",     "aware")
                        .put("content", rawStr)
                        .put("peerId",  peerId))

                    // ── WebView凍結時のフォールバック通知 (2026-08-06 追加) ──────
                    // Doze中はJSが停止するためApp.vueのsendMessageNotificationが
                    // 動かず、WiFi Aware経由の新着が一切通知されなかった。
                    // BLE経路にしか無かったネイティブ通知をこちらにも用意する。
                    //
                    // 発火条件を絞る理由:
                    //  - 最終チャンク(i == t-1)のみ。途中チャンクごとに通知すると
                    //    分割数だけ無駄な発火になる(IDが同じなので見た目は1件だが)。
                    //  - mid が "msg_" で始まるものだけ。ACK("ak_")や
                    //    取り消し("rt_")で「新着メッセージ」が出るのを防ぐ。
                    //    BLE側の isChatMessagePayload と同じ意図。
                    //  - 前面判定は MessageNotifier 側が行うので、ここでは不要。
                    //  - 送信元は srcPeerId ではなく peerId を使う。"s"フィールドは
                    //    チャンク0にしか入らないため、最終チャンクでは常にnullになる。
                    //    peerId は逆引き済みで、64hexならJS側の通知IDと一致する。
                    //    逆引きに失敗した "peer_<ts>" の場合は通知IDがJS側とずれて
                    //    二重通知になるので、その時は出さない。
                    val idx   = json.optInt("i", 0)
                    val total = json.optInt("t", 1)
                    val isComplete   = idx >= total - 1
                    val isChatMsg    = mid.startsWith("msg_")
                    val isResolvedId = peerId.matches(Regex("^[0-9a-fA-F]{16,}$"))
                    if (isComplete && isChatMsg && isResolvedId) {
                        Unit
                    }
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
        preparedFiles.values.forEach {
            stopMetadata(it)
            it.timeoutTask?.let { task -> mainHandler.removeCallbacks(task) }
            if (!it.accepted) {
                it.prepareCall.setKeepAlive(false)
                it.prepareCall.reject("prepareFile cancelled: session stopped")
            }
        }
        preparedFiles.clear()
        incomingFiles.values.forEach { cleanupIncoming(it) }
        incomingFiles.clear()
    }

    @Synchronized
    fun getFileTransferStatus(call: NativeCall) {
        val peer = call.getString("peerId") ?: run { call.reject("peerId required"); return }
        call.resolve(JSObject().put("busy", hasFileTransferForPeer(peer)))
    }

    /** Local UI, or App.vue after authenticating an incoming cancellation. */
    @Synchronized
    fun cancelFile(call: NativeCall) {
        val gid = call.getString("gid")
            ?.takeIf { it.matches(Regex("^[A-Za-z0-9_.:-]{1,48}$")) }
            ?: run { call.reject("valid gid required"); return }
        val out = outgoingFiles[gid]
        val prepared = preparedFiles[gid]
        val incoming = incomingFiles[gid]
        val owner = out?.peerId ?: prepared?.peerId ?: incoming?.peerId
        val peer = call.getString("peerId") ?: owner
            ?: run { call.resolve(JSObject().put("status", "not_found").put("gid", gid)); return }
        if (owner != null && peer != owner) { call.reject("transfer peer mismatch"); return }
        val previous = attachmentTerminals.state(peer, gid)
        if (previous != null) {
            call.resolve(JSObject().put("status", previous).put("gid", gid))
            return
        }
        val notifyPeer = call.getBoolean("notifyPeer") != false
        val key = out?.fileKey ?: prepared?.fileKey ?: incoming?.fileKey
            ?: decodeFileKey(call.getString("fileKey"))
        if (owner == null && previous == null && notifyPeer && key == null) {
            call.resolve(JSObject().put("status", "not_found").put("gid", gid)); return
        }
        val direction = if (incoming != null) "incoming" else if (owner != null) "outgoing" else "control"
        fileDiagnostic(gid, peer, "cancel_requested_native", direction,
            "prepared=${prepared != null} outgoing=${out != null} incoming=${incoming != null}")
        val registry = if (out != null) "outgoing" else if (prepared != null) "prepared"
            else if (incoming != null) "incoming" else "pending_or_terminal"
        fileDiagnostic(gid, peer, "cancel_target_native", direction,
            "registry=$registry total=${out?.plainSize ?: prepared?.expectedSize ?: incoming?.expectedSize ?: 0}" +
            " accepted=${prepared?.accepted} plainBytesProcessed=${out?.diagnosticPlainBytes ?: incoming?.diagnosticPlainBytes ?: 0}")
        val failed = call.getBoolean("failed") == true && !notifyPeer
        val terminal = if (failed) "failed" else "cancelled"
        attachmentTerminals.finish(peer, gid, terminal)
        val reason = if (failed) "peer_transfer_failed" else if (notifyPeer) "cancelled_by_user" else "cancelled_by_peer"
        out?.let { failOutgoing(it, reason) }
        prepared?.let { failPrepared(it, reason) }
        incoming?.let {
            if (incomingFiles.remove(gid, it)) {
                cleanupIncoming(it)
                notifyListeners("fileError", JSObject()
                    .put("peerId", peer).put("gid", gid).put("error", reason))
            }
        }
        val notification = if (!notifyPeer) "not_requested"
            else if (key != null && sendFileCancel(peer, gid, key)) "enqueued" else "failed"
        fileDiagnostic(gid, peer, "cancel_result_native", direction,
            "status=$terminal remoteNotification=$notification")
        call.resolve(JSObject().put("status", terminal).put("gid", gid)
            .put("notification", notification))
    }

    private fun receiveRearm(peer: String, gid: String, kind: String) {
        if (kind == "nan_rearm") {
            val out = outgoingFiles[gid] ?: return
            if (out.peerId != peer || out.protocolVersion != 2 || out.clientSocket != null) return
            out.retryRequested = true
            fileDiagnostic(gid, peer, "responder_rearm_received", "outgoing", "attempt=2")
            out.rearmResponder?.invoke()
        } else {
            val inc = incomingFiles[gid] ?: return
            if (inc.peerId != peer || !inc.pathRecovery.responderReady(subscribeEpoch)) return
            inc.discoveryTask?.let { mainHandler.removeCallbacks(it) }; inc.discoveryTask = null
            fileDiagnostic(gid, peer, "responder_rearmed_received", "incoming", "attempt=2 previousSubscribeEpoch=$subscribeEpoch")
            advanceIncomingPath(inc)
        }
    }

    private fun rearmTag(key: ByteArray, kind: String, gid: String, sender: String): ByteArray {
        val mac = javax.crypto.Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal("immunechat-path-retry-v1:$kind:2:$gid:$sender".toByteArray(Charsets.UTF_8))
    }

    /** Sends a short text or receipt in one follow-up, without a data path. [done] reports
     * the radio result; the follow-up is retried on alternate handles like other sends.
     * Returns false when nothing was queued. Callers must not use this during a file
     * transfer to the same peer: follow-ups would compete with its handshake. */
    internal fun sendTextFollowup(peer: String, sender: String, sealed: String, id: String, done: (Boolean) -> Unit): Boolean {
        if (hasFileTransferForPeer(peer) || !LocalReadyFrame.fits(sealed)) return false
        val entry = findEntryForRole(peer, wantPublish = false) ?: findEntryForRole(peer, wantPublish = true) ?: return false
        val payload = try { LocalReadyFrame.encode(sender, sealed, text = true) } catch (_: Exception) { return false }
        val token = msgTokenCounter.getAndIncrement()
        trackPendingSend(token, PendingSend("$LOCAL_TEXT_PREFIX$id", peer, payload, entry, 1,
            NativeCall(success = { done(true) }, failure = { done(false) })))
        return try {
            entry.session.sendMessage(entry.handle, token, payload)
            true
        } catch (_: Exception) {
            takePendingSend(token)
            false
        }
    }

    /** Whether a data path transfer has reached TCP; cancelling it then only wastes the transfer. */
    @Synchronized fun fileTransferConnected(gid: String): Boolean = outgoingFiles[gid]?.clientSocket != null

    internal fun sendReadyFollowup(peer: String, sender: String, sealed: String): Boolean {
        val entry = findEntryForRole(peer, wantPublish = false) ?: findEntryForRole(peer, wantPublish = true) ?: return false
        return try {
            val bytes = LocalReadyFrame.encode(sender, sealed)
            entry.session.sendMessage(entry.handle, msgTokenCounter.getAndIncrement(), bytes)
            true
        } catch (_: Exception) { false }
    }

    private fun sendRearm(peer: String, gid: String, kind: String, key: ByteArray) {
        val sender = selfPubkey ?: return
        val ble = handshakeBleAvailable?.invoke() == true && sendHandshakeControl?.invoke(peer, gid, kind) == true
        val entry = findEntryForRole(peer, wantPublish = false) ?: findEntryForRole(peer, wantPublish = true)
        val nan = if (entry == null) false else try {
            val payload = JSONObject().put("_type", kind).put("g", gid).put("s", sender).put("attempt", 2)
                .put("a", Base64.encodeToString(rearmTag(key, kind, gid, sender), Base64.NO_WRAP))
                .toString().toByteArray(Charsets.UTF_8)
            entry.session.sendMessage(entry.handle, msgTokenCounter.getAndIncrement(), payload)
            true
        } catch (_: Exception) { false }
        fileDiagnostic(gid, peer, "handshake_retry_control", "control", "kind=$kind attempt=2 bleQueued=$ble nanQueued=$nan")
    }

    /** One authenticated control packet; independent of the bulk-transfer send guard. */
    private fun sendFileCancel(peer: String, gid: String, key: ByteArray): Boolean {
        val sender = selfPubkey ?: return false
        val entry = findEntryForRole(peer, wantPublish = false)
            ?: peerHandles[peer]?.let { entries -> synchronized(entries) { entries.firstOrNull() } }
            ?: return false
        var token: Int? = null
        return try {
            val mac = javax.crypto.Mac.getInstance("HmacSHA256")
            mac.init(SecretKeySpec(key, "HmacSHA256"))
            val auth = Base64.encodeToString(mac.doFinal(
                "immunechat-file-cancel-v1:$gid:$sender".toByteArray(Charsets.UTF_8)), Base64.NO_WRAP)
            val payload = JSONObject().put("_type", "fc").put("g", gid)
                .put("s", sender).put("a", auth).toString().toByteArray(Charsets.UTF_8)
            if (payload.size > 255) return false
            val sendToken = msgTokenCounter.getAndIncrement()
            token = sendToken
            trackPendingSend(sendToken, PendingSend("filecancel_$gid", peer, payload, entry, 1))
            entry.session.sendMessage(entry.handle, sendToken, payload)
            fileDiagnostic(gid, peer, "cancel_send_enqueued", "control")
            true
        } catch (e: Exception) {
            token?.let { takePendingSend(it) }
            fileDiagnostic(gid, peer, "cancel_send_failed", "control", e.javaClass.simpleName)
            false
        }
    }

    // ── stopSession ──────────────────────────────────────────────────
    fun stopSession(call: NativeCall) {
        publishEpoch++
        subscribeEpoch++
        discoveryFreshness.clear()
        releaseAllTransfers()
        publishStarting.set(false)
        subscribeStarting.set(false)
        releaseDiscoverySessions()
        sessionOwner.invalidate()
        peerHandles.clear()
        pendingMsgTimeouts.values.forEach { mainHandler.removeCallbacks(it) }
        pendingMsgTimeouts.clear()
        pendingMsgTokens.clear()
        call.resolve(JSObject().put("status", "stopped"))
    }

    // ── プラグイン破棄時 ──────────────────────────────────────────────
    fun close() {
        if (closed) return
        closed = true
        lifecycleDiagnostic("aware_engine_closed")
        publishEpoch++
        subscribeEpoch++
        discoveryFreshness.clear()
        releaseAllTransfers()
        publishStarting.set(false)
        subscribeStarting.set(false)
        pendingMsgTimeouts.values.forEach { mainHandler.removeCallbacks(it) }
        pendingMsgTimeouts.clear()
        pendingMsgTokens.clear()
        releaseDiscoverySessions()
        peerHandles.clear()
        sessionOwner.invalidate(permanent = true)
        if (awareStateReceiverRegistered) {
            try {
                context.unregisterReceiver(awareStateReceiver)
            } catch (e: Exception) {
                Log.w(TAG, "WiFi Aware state receiver unregister failed: ${e.message}")
            }
            awareStateReceiverRegistered = false
        }
        ioExecutor.shutdownNow()
    }
}



