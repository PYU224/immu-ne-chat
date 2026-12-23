package chat.immunechat.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.os.Build
import android.content.pm.PackageManager
import com.getcapacitor.JSObject
import org.json.JSONObject
import org.json.JSONArray
import chat.immunechat.blemesh.*
import java.util.UUID
import java.util.Base64
import java.lang.ref.WeakReference

/** Main-thread owner of local delivery. Activity owns only rendering and SAF selection. */
class LocalRuntime private constructor(private val context: Context) {
    companion object {
        @Volatile private var instance: LocalRuntime? = null
        @Synchronized fun get(context: Context): LocalRuntime = instance ?: LocalRuntime(context.applicationContext).also { instance=it }
        /** A follow-up normally reports within a second; past this the data path takes over. */
        private const val FOLLOWUP_WAIT_MS = 3_000L
        /** Extra time for a text whose data path already reached TCP. */
        private const val TCP_GRACE_MS = 3_000L
        /** Envelope types accepted in a NAN text follow-up frame. */
        const val NAN_UNSUPPORTED = "nan_unsupported"
        const val PROFILE_AVATAR_PREFIX = "pfa_"
        private val AWARE_TEXT_TYPES = setOf("text", "ack", "wake", "wake_ready", "ready", "file", "cancel", "decline")
    }
    private val handler=Handler(Looper.getMainLooper())
    private val bleSendQueue = LocalSendQueue { SystemClock.elapsedRealtime() }
    private val textRoutes = NanTextRoutePolicy { SystemClock.elapsedRealtime() }
    @Volatile private var radioGeneration = 0L
    private val sendWakeLock = (context.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"ImmuneChat:ble-send").apply { setReferenceCounted(false) }
    private val store=LocalStore(context)
    @Volatile private var config=store.config()
    private var owner: WeakReference<Any>?=null
    private var sink: ((String,JSObject)->Unit)?=null
    private var foreground=false
    private var configuredByActivity=false
    // A sticky NostrInboxService restart recreates the process without an Activity.
    private var restoredByService=false
    private val nostrInbox = NostrInbox(context, ::acceptNostr)
    // Any mode with the Nostr route receives natively while the WebView is paused.
    // BLE modes keep the process alive with BleMeshForegroundService; Nostr-only
    // mode has no radio service and needs NostrInboxService for the same reason.
    private val nativeNostrEnabled get() = allowed("nostr")
    private val nostrOnly get() = allowed("nostr") && !allowed("aware") && !allowed("ble")

    private fun refreshNostrInbox() {
        val urls = config.optJSONArray("inboxRelays") ?: JSONArray()
        val inboxRelays = (0 until urls.length()).map { urls.optString(it) }
            .filter { it.startsWith("wss://") }.distinct().take(3)
        val armed = (configuredByActivity || restoredByService) && self.isNotBlank() &&
            nativeNostrEnabled && inboxRelays.isNotEmpty()
        // The Activity being destroyed (e.g. swiped from recents) must not stop
        // reception while the foreground service keeps the process alive.
        nostrInbox.update(self, if (armed && !foreground) inboxRelays else emptyList())
        if (armed && nostrOnly) NostrInboxService.start(context) else NostrInboxService.stop(context)
    }

    /** Called by NostrInboxService on (re)start; the stored configuration is current. */
    fun nostrServiceStarted() { handler.post { restoredByService = true; refreshNostrInbox() } }

    private fun blocked(peer: String): Boolean {
        val peers = config.optJSONArray("blocked") ?: return false
        return (0 until peers.length()).any { peers.optString(it) == peer }
    }

    private fun acceptNostr(account: String, message: JSONObject) {
        val peer = message.getString("fromPubkey")
        if (foreground || account != self || !nativeNostrEnabled || blocked(peer)) return
        val mid = message.getString("mid")
        val data = message.put("transport", "nostr").put("nativeNostrAccount", account)
        try {
            if (store.put("text:$peer:$mid", JSONObject().put("name", "localText").put("data", data))) {
                BackgroundDiagnostics.record(context, "native_text_saved", "nostr", mid)
                MessageNotifier.notifyNewMessage(context, peer, "nostr", mid, data.getString("content"), backgroundConfirmed = true)
                sink?.invoke("localEventsAvailable", JSObject())
            }
        } catch (e: Exception) {
            BackgroundDiagnostics.record(context, "native_inbox_save_failed", "nostr", mid, e.javaClass.simpleName)
        }
    }

    /** Serializes native and WebView notification decisions on the same ledger.
     * The WebView calls this only after durable history insertion. */
    fun claimNostrNotification(call: NativeCall) { handler.post {
        try {
            val peer = call.data.getString("peer")
            val mid = call.data.getString("mid")
            val current = self == call.data.getString("account")
            val claimed = when {
                !current || blocked(peer) -> false
                !nativeNostrEnabled -> true
                !store.remember("text:$peer:$mid") -> false
                !foreground -> {
                    MessageNotifier.notifyNewMessage(context, peer, "nostr", mid, call.data.getString("content"), backgroundConfirmed = true)
                    false
                }
                else -> true
            }
            call.resolve(JSObject().put("claimed", claimed))
        } catch (e: Exception) { call.reject("notification ownership unavailable") }
    } }

    @Volatile private var engine: WifiAwareEngine?=null
    private var lastUse=0L
    private val wakeLock=(context.getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"ImmuneChat:local-transfer").apply { setReferenceCounted(false) }
    private data class Offer(val peer:String,val data:JSONObject,val expires:Long,var approved:Boolean=false,var nextReady:Long=0,var lastDiscovery:String="")
    private data class Sending(val peer:String,val data:JSONObject,val call:NativeCall,val expires:Long,var ready:Boolean=false,var started:Boolean=false,var offered:Boolean=false,var nextOffer:Long=0,var waitingForSlot:Boolean=false,var lastDiscovery:String="",val discovery:AttachmentDiscovery=AttachmentDiscovery())
    private val offers=mutableMapOf<String,Offer>()
    init {
        try {
            ReceivedFileStorage(java.io.File(context.filesDir, "received")).discardAbandonedParts()
        } catch (e: Exception) {
            diag("partial_cleanup_failed", detail=e.javaClass.simpleName)
        }
        try { store.loadOffers().forEach { data ->
            val remaining=data.optLong("expiresAt")-System.currentTimeMillis()
            val peer=data.optString("peerId");val gid=data.optString("gid")
            if(remaining>0 && !store.isRejected(peer,gid)) offers["$peer:$gid"]=Offer(peer,data,SystemClock.elapsedRealtime()+remaining)
            else store.deleteOffer("$peer:$gid")
        } }catch(_:Exception){diag("offer_restore_failed")}
    }
    private fun retainOffer(peer:String,gid:String,data:JSONObject,ttl:Long) {
        data.put("expiresAt",System.currentTimeMillis()+ttl)
        store.saveOffer("$peer:$gid",data)
        offers["$peer:$gid"]=Offer(peer,data,SystemClock.elapsedRealtime()+ttl)
    }
    private fun removeOffer(peer:String,gid:String):Offer? { MessageNotifier.cancelFileOffer(context,peer,gid);store.deleteOffer("$peer:$gid");return offers.remove("$peer:$gid") }
    private val sending=mutableMapOf<String,Sending>()
    private val readyGate=LocalReadyGate()
    private var cancellations=LocalCancellation { SystemClock.elapsedRealtime() }
    private val wakeReplies=LocalWakeReplies()
    private var notificationTarget:Pair<String,String>?=null
    private val negotiations=mutableMapOf<String,Pair<String,Long>>()
    private val recentControl=mutableMapOf<String,Long>()
    private val receiptWorker = java.util.concurrent.Executors.newSingleThreadExecutor()
    private val pendingReceipts = mutableSetOf<String>()
    private val receiptWakeLock=(context.getSystemService(Context.POWER_SERVICE) as PowerManager)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"ImmuneChat:text-receipt").apply { setReferenceCounted(false) }
    private var tickScheduled=false
    private val self get()=config.optString("pubkey")
    private fun allowed(route:String)=config.optJSONObject("enabled")?.optBoolean(route)==true
    private fun peerKey(peer:String):ByteArray? = try {
        if(config.optJSONArray("blocked")?.let { a -> (0 until a.length()).any { a.optString(it)==peer } }==true) null
        else config.optJSONObject("keys")?.optString(peer)?.takeIf { it.isNotEmpty() }?.let { Base64.getDecoder().decode(it).takeIf { b->b.size==32 } }
    } catch(_:Exception){null}
    private fun diag(stage:String,id:String?=null,detail:String="")=BackgroundDiagnostics.record(context,stage,"local",id,detail)
    fun notificationOpened(peer:String,gid:String) { handler.post {
        if(!peer.matches(Regex("[0-9a-f]{64}"))||!gid.matches(Regex("[A-Za-z0-9_.:-]{1,48}")))return@post
        diag("file_notification_opened",gid,"peer=${peer.take(16)} pending=${offers.containsKey("$peer:$gid")}")
        notificationTarget=Pair(peer,gid)
        sink?.invoke("localEventsAvailable",JSObject())
    } }
    private fun offerFailed(o:Offer,reason:String) {
        val gid=o.data.optString("gid")
        diag("file_negotiation_failed",gid,reason)
        removeOffer(o.peer,gid)
        if(o.approved) persist("fileError",JSObject().put("peerId",o.peer).put("gid",gid).put("error",reason).put("reason",reason),"fileError:${o.peer}:$gid")
        sendControl(o.peer,JSONObject().put("t","decline").put("gid",gid))
    }
    fun attach(owner:Any, sink:(String,JSObject)->Unit) { this.owner=WeakReference(owner);this.sink=sink }
    fun detach(owner:Any) { if(this.owner?.get()===owner){this.owner=null;sink=null;setForeground(false)} }
    fun setForeground(value:Boolean) { handler.post { foreground=value;refreshNostrInbox();traceDiscovery(engine,if(value) "resume" else "pause");if(value&&allowed("aware")) startAware();if(value)sink?.invoke("localEventsAvailable",JSObject());scheduleTick() } }
    fun configure(call:NativeCall) { handler.post {
        try {
            val next=call.data
            require(next.optString("pubkey").matches(Regex("[0-9a-f]{64}")) || (next.optString("pubkey").isEmpty() && next.optJSONObject("enabled")?.optBoolean("ble")!=true && next.optJSONObject("enabled")?.optBoolean("aware")!=true))
            if(self.isNotBlank()&&self!=next.optString("pubkey")) { activeTextSends.values.toList().forEach { it() };activeTextSends.clear();stoppedTextSends.clear();stopAware();cancellations=LocalCancellation { SystemClock.elapsedRealtime() };offers.clear();failureReplies.clear();declineReplies.clear();sending.values.toList().forEach { it.call.reject("account changed") };sending.clear();store.clear() }
            if (self != next.optString("pubkey") || allowed("ble") != (next.optJSONObject("enabled")?.optBoolean("ble") == true)) radioGeneration++
            if (self != next.optString("pubkey") || next.optJSONObject("enabled")?.optBoolean("aware") != true) textRoutes.clear()
            if (self != next.optString("pubkey") || next.optJSONObject("enabled")?.optBoolean("aware") != true) { wakeReplies.clear(); negotiations.clear() }
            store.configure(next);config=JSONObject(next.toString())
            configuredByActivity=true
            refreshNostrInbox()
            if(!allowed("aware")){stopAware();offers.clear();sending.values.toList().forEach { it.call.reject("NAN disabled") };sending.clear()}
            if(!allowed("ble")) BleMeshService.getOrCreate(context).stop()
            if(!allowed("ble")&&!allowed("aware")) BleMeshForegroundService.stop(context)
            if(foreground&&allowed("aware"))startAware()
            call.resolve()
        }catch(e:Exception){call.reject(e.message?:"local configuration failed")}
    } }
    private fun traceDiscovery(source: WifiAwareEngine?, event: String, observedPeer: String? = null) {
        if (source !== engine || (sending.isEmpty() && offers.isEmpty())) return
        fun detail(peer: String): String {
            val match = when (observedPeer) { null -> "unknown"; peer -> "target"; else -> "other" }
            return "event=$event match=$match foreground=$foreground " +
                (source?.discoveryDetail(peer) ?: "engine=absent")
        }
        for ((gid, send) in sending) {
            if (send.started) continue
            val state = detail(send.peer)
            if (state == send.lastDiscovery) continue
            send.lastDiscovery = state
            diag("file_discovery_state", gid, "direction=outgoing $state")
        }
        for (offer in offers.values) {
            val state = detail(offer.peer)
            if (state == offer.lastDiscovery) continue
            offer.lastDiscovery = state
            diag("file_discovery_state", offer.data.optString("gid"), "direction=incoming $state")
        }
    }

    private fun stopAware() { val old=engine;traceDiscovery(old,"engine_stop");engine=null;old?.discoveryObserver=null;old?.eventSink=null;old?.close() }
    private fun aware():WifiAwareEngine = engine ?: WifiAwareEngine(context).also { e -> engine=e;e.load()
        e.handshakePowerState={ "foreground=$foreground transferWakeLock=${wakeLock.isHeld}" }
        e.discoveryObserver = { event, peer -> traceDiscovery(e, event, peer) }
        e.receiveReadyFollowup = { peer, sealed ->
            if (engine === e && allowed("aware")) {
                try { receive(peer, sealed, "aware_ready") }
                catch (_: Exception) { diag("file_ready_followup_rejected") }
            }
        }
        e.receiveTextFollowup = { peer, sealed ->
            if (engine === e && allowed("aware")) {
                try { receive(peer, sealed, "aware_text") }
                catch (_: Exception) { diag("text_followup_rejected") }
            }
        }
        e.handshakeBleAvailable={ bleUsable() }
        e.sendHandshakeControl={peer,gid,kind ->
            try {
                val body = JSONObject().put("t",kind).put("gid",gid)
                if (kind == "nan_ready" || kind == "nan_accept") body.put("rearm",true)
                if (kind == "nan_rearm" || kind == "nan_rearmed") body.put("attempt",2)
                queueBle(peer,controlCipher(peer,body),
                "$kind:$gid", current = { engine === e && e.fileTransferPeer(gid) == peer }) { ok ->
                    diag("handshake_ble_completed",gid,"kind=$kind sent=$ok")
                } } catch(_:Exception){false}
        }
        e.persistAttachment = { data ->
            val id = "file:${data.optString("peerId")}:${data.optString("gid")}"
            check(store.put(id, JSONObject().put("name","fileReceived").put("data",data))) {
                "attachment already registered"
            }
        }
        e.eventSink={name,data->handler.post { onAwareEvent(name,data) }} }
    /** Hardware support, not momentary availability: devices without NAN never retry attach. */
    private fun awareSupported()=Build.VERSION.SDK_INT>=Build.VERSION_CODES.O&&context.packageManager.hasSystemFeature(PackageManager.FEATURE_WIFI_AWARE)&&context.getSystemService(Context.WIFI_AWARE_SERVICE)!=null
    private fun startAware() {
        if(!allowed("aware")||self.isBlank()||!awareSupported())return
        lastUse=SystemClock.elapsedRealtime()
        try {
            BleMeshForegroundService.start(context)
            val args=JSONObject().put("peerId",self)
            val startingEngine=aware()
            startingEngine.startPublish(NativeCall(args,{
                // Never create a new engine from an old engine's delayed callback.
                if(engine===startingEngine && allowed("aware")) startingEngine.startSubscribe(NativeCall(args))
            },{diag("aware_start_failed",detail=it)}))
        }catch(e:Exception){diag("aware_start_failed",detail=e.javaClass.simpleName)}
        scheduleTick()
    }
    private fun scheduleTick() {
        if(tickScheduled)return
        tickScheduled=true
        handler.postDelayed({
            tickScheduled=false
            val now=SystemClock.elapsedRealtime()
            engine?.retryHandshakeAssist()
            offers.values.filter { now>it.expires }.toList().forEach { offerFailed(it,if(it.approved) "NAN preparation timed out" else "offer expired") }
            offers.values.filter { it.approved&&!it.data.optBoolean("nativeDirect")&&now>=it.nextReady }.forEach { o ->
                val gid=o.data.optString("gid")
                o.nextReady=now+3_000
                if(engine?.hasPeer(o.peer)==true) {
                    val queued=sendControl(o.peer,JSONObject().put("t","ready").put("gid",gid))
                    diag("file_ready_retry",gid,"queued=$queued")
                }else diag("file_waiting_peer",gid,"approved=true")
            }
            wakeReplies.due(now) { engine?.hasPeer(it)==true }.forEach { w ->
                sendControl(w.peer,JSONObject().put("t","wake_ready").put("mid",w.request),
                    current = { wakeReplies.current(w.peer,w.request,SystemClock.elapsedRealtime()) })
            }
            negotiations.entries.removeAll { now>it.value.second }
            recentControl.entries.removeAll { now-it.value>120_000 }
            sending.toMap().forEach { (gid,s)->
                if(!s.started) when(attachmentStart(now,s.expires,s.ready,
                    engine?.hasFreshAttachmentPeer(s.peer)==true,engine?.hasFileTransferForPeer(s.peer)==true)) {
                    AttachmentStart.EXPIRED -> {
                        val reason=if(s.waitingForSlot) "NAN transfer slot timed out" else if(s.ready) "NAN peer discovery timed out" else "file negotiation timed out"
                        traceDiscovery(engine,"deadline");diag("file_negotiation_failed",gid,reason);s.call.reject(reason)
                    }
                    AttachmentStart.WAIT_READY -> if(now>=s.nextOffer){
                        s.nextOffer=now+5_000;s.offered=sendControl(s.peer,fileRequest(s.data))
                        diag("file_offer_retry",gid,"queued=${s.offered}")
                    }
                    AttachmentStart.WAIT_PEER -> s.discovery.refreshIfDue(now) {
                        engine?.refreshApprovedDiscovery(gid, s.peer) == true
                    }
                    AttachmentStart.WAIT_SLOT -> if(!s.waitingForSlot){
                        s.waitingForSlot=true;diag("file_waiting_transfer_slot",gid,"peer=${s.peer.take(16)}")
                    }
                    AttachmentStart.START -> {
                        s.started=true
                        diag("file_transfer_start",gid,"peer=${s.peer.take(16)} waitedForSlot=${s.waitingForSlot} discoveryRefreshes=${s.discovery.refreshes}")
                        engine!!.sendAttachment(s.call, s.discovery)
                    }
                }
            }
            val busy=engine?.isBusy()==true || negotiations.isNotEmpty() || wakeReplies.isNotEmpty() || sending.isNotEmpty() || offers.values.any { it.approved }
            if(busy){wakeLock.acquire(120_000)}else if(wakeLock.isHeld)wakeLock.release()
            if(engine!=null&&!foreground&&!busy&&now-lastUse>30_000){stopAware();diag("aware_idle_stopped")}
            if(engine!=null||offers.isNotEmpty()||sending.isNotEmpty()||negotiations.isNotEmpty())scheduleTick()
        },1000)
    }
    private fun controlCipher(peer:String,body:JSONObject):String {
        body.put("issued",System.currentTimeMillis()).put("nonce",UUID.randomUUID().toString())
        return LocalCipher.seal(peerKey(peer)?:error("peer key missing"),self,peer,body.toString())
    }
    /** BLE is allowed by the policy and its radio is on. With Bluetooth switched off,
     * waiting for BLE only cost each text its 5 s budget and then failed. */
    private fun bleUsable()=allowed("ble") && BleMeshService.getOrCreate(context).radioOn()
    /** Blocking GATT writes are forbidden on the runtime/UI owner thread. */
    private fun sendBle(peer:String,sealed:String,account:String=self):Boolean {
        check(Looper.myLooper() != Looper.getMainLooper()) { "BLE write on main thread" }
        if(self!=account || !allowed("ble") || peerKey(peer)==null)return false
        val message=MeshMessage(ttl=3,type=MeshMessageType.MESSAGE,srcPubkey=account,dstPubkey=peer,
            payload=JSONObject().put("v",4).put("c",sealed).toString())
        return BleMeshService.getOrCreate(context).sendToPubkey(peer,message)
    }
    private fun queueBle(peer:String,sealed:String,id:String,current:()->Boolean={true},done:(Boolean)->Unit):Boolean {
        if(!allowed("ble") || peerKey(peer)==null)return false
        val account=self; val generation=radioGeneration
        val enqueuedAt=SystemClock.elapsedRealtime()
        // Handshake guards only read the volatile engine and its concurrent transfer registry.
        if(!current())return false
        return bleSendQueue.submit("$generation:$peer:$id",
            { self==account && radioGeneration==generation && allowed("ble") && peerKey(peer)!=null && current() },
            {
                diag("ble_send_started",id,"queueMs=${SystemClock.elapsedRealtime()-enqueuedAt} thread=${Thread.currentThread().name}")
                sendWakeLock.acquire(30_000)
                try { sendBle(peer,sealed,account) } finally { if(sendWakeLock.isHeld)sendWakeLock.release() }
            }, { ok -> handler.post {
                val valid=self==account && radioGeneration==generation && allowed("ble") && peerKey(peer)!=null
                diag("ble_send_completed",id,"sent=$ok current=$valid")
                done(ok && valid)
            } })
    }
    private fun sendAwareControl(peer:String,sealed:String):Boolean {
        if(!allowed("aware") || engine?.hasPeer(peer)!=true || peerKey(peer)==null || engine?.hasFileTransferForPeer(peer)==true)return false
        return try {
        val gid=UUID.randomUUID().toString()
        aware().sendFile(NativeCall(JSONObject().put("peerId",peer).put("gid",gid).put("messageId",gid)
            .put("srcPubkey",self).put("psk",psk(peer)).put("fileName","local-v4")
            .put("mimeType","application/octet-stream").put("data",Base64.getEncoder().encodeToString(sealed.toByteArray()))))
        true
        } catch (_: Exception) { false }
    }
    // Runs on the runtime thread, including after asynchronous BLE failure.
    private fun controlOverAware(peer: String, body: JSONObject, sealed: String): Boolean {
        val gid = body.optString("gid")
        when (body.optString("t")) {
            "ready" -> {
                val offer = offers["$peer:$gid"] ?: return false
                if (!offer.approved || SystemClock.elapsedRealtime() >= offer.expires) return false
                if (offer.data.optBoolean("readyFollowup")) {
                    if (!allowed("aware") || peerKey(peer) == null) return false
                    val queued = engine?.sendReadyFollowup(peer, self, sealed) == true
                    diag("file_ready_followup", gid, "queued=$queued")
                    return queued
                }
            }
            "file" -> {
                val pending = sending[gid] ?: return false
                if (pending.peer != peer || pending.ready || SystemClock.elapsedRealtime() >= pending.expires) return false
            }
        }
        // A control fits one follow-up; a data path costs about four seconds each.
        val e = engine
        if (allowed("aware") && peerKey(peer) != null && e?.hasPeer(peer) == true &&
            e.sendTextFollowup(peer, self, sealed, "control_${body.optString("t")}") { ok ->
                if (!ok) handler.post { diag("control_followup_failed", body.optString("t")); sendAwareControl(peer, sealed) }
            }) return true
        return sendAwareControl(peer, sealed)
    }

    /** true means queued, never peer delivery. NAN fallback runs on main after radio IO. */
    private fun sendControl(peer:String,body:JSONObject,current:()->Boolean={true}):Boolean = try {
        val sealed=controlCipher(peer,body)
        val account=self; val generation=radioGeneration
        val expires=SystemClock.elapsedRealtime()+15_000
        val id="${body.optString("t")}:${body.optString("gid",body.optString("mid"))}"
        if(!current())false
        else if(!bleUsable())controlOverAware(peer,body,sealed)
        else queueBle(peer,sealed,id,current) { ok ->
            if(!ok && current() && self==account && radioGeneration==generation && peerKey(peer)!=null && SystemClock.elapsedRealtime()<expires) {
                val scheduled=try { controlOverAware(peer,body,sealed) }catch(_:Exception){false}
                diag("control_fallback",id,"awareQueued=$scheduled")
            }
        }
    }catch(_:Exception){false}
    /** Called before the legacy JS path. v4 never falls through to an unauthenticated notification. */
    fun receiveBle(msg:MeshMessage,address:String):Boolean {
        val env=try { JSONObject(msg.payload) }catch(_:Exception){return false}
        if(env.optInt("v")!=4)return false
        if(msg.dstPubkey!=self)return false
        if(!allowed("ble"))return true
        handler.post { try { receive(msg.srcPubkey,env.getString("c"),"ble",address) }catch(e:Exception){diag("local_receive_rejected",detail=e.javaClass.simpleName)} }
        return true
    }
    private fun persist(name:String,data:JSONObject,id:String) {
        val fresh=store.put(id,JSONObject().put("name",name).put("data",data))
        sink?.invoke("localEventsAvailable",JSObject())
    }
    private fun queueReceipt(peer:String,mid:String,address:String?,duplicate:Boolean) {
        val account = self
        val id = "$account:$peer:$mid"
        if (pendingReceipts.size >= 128 || !pendingReceipts.add(id)) return
        fun attempt(number:Int) {
            if (self != account || peerKey(peer) == null || (!allowed("ble") && !allowed("aware"))) {
                pendingReceipts.remove(id); return
            }
            val body = JSONObject().put("t","ack").put("mid",mid)
            val sealed = controlCipher(peer,body)
            receiptWorker.execute {
                val result = try {
                    // Hold only during the actual return attempt, never during retry backoff.
                    receiptWakeLock.acquire(15_000)
                    if (self != account || !bleUsable()) ReceiptRoute.NONE
                    else {
                        val service = BleMeshService.getOrCreate(context)
                        val msg = MeshMessage(ttl=3,type=MeshMessageType.MESSAGE,srcPubkey=account,dstPubkey=peer,
                            payload=JSONObject().put("v",4).put("c",sealed).toString())
                        sendReceipt({ sendBle(peer,sealed,account) },
                            { address != null && service.sendReplyToAddress(address,msg) })
                    }
                } catch (_: Exception) { ReceiptRoute.NONE }
                finally { if (receiptWakeLock.isHeld) receiptWakeLock.release() }
                handler.post {
                    if (self != account) { pendingReceipts.remove(id); return@post }
                    diag("text_receipt_attempt",mid,"attempt=$number route=${result.label} sent=${result.sent} confirmed=${result.confirmed}")
                    if (receiptDone(result,duplicate)) pendingReceipts.remove(id)
                    else if (allowed("aware") && sendAckFollowup(peer,mid)) {
                        diag("text_receipt_followup_queued",mid);pendingReceipts.remove(id)
                    }
                    else if (allowed("aware") && engine?.hasPeer(peer)==true && sendAwareControl(peer,sealed)) {
                        diag("text_receipt_aware_scheduled",mid);pendingReceipts.remove(id)
                    } else if (number < 4) {
                        val delay = longArrayOf(2_000,5_000,10_000,30_000)[number]
                        handler.postDelayed({ attempt(number+1) },delay)
                    } else {
                        pendingReceipts.remove(id)
                        diag("text_receipt_deferred",mid,"no return route; duplicate text will retry")
                    }
                }
            }
        }
        attempt(0)
    }
    /** A receipt in one NAN follow-up; the data path costs seconds for a few bytes. */
    private fun sendAckFollowup(peer:String,mid:String):Boolean {
        val e=engine?:return false
        val key=peerKey(peer)?:return false
        if(!e.hasPeer(peer))return false
        val frame=LocalCipher.seal(key,self,peer,JSONObject().put("t","ack").put("mid",mid).toString())
        return e.sendTextFollowup(peer,self,frame,"ack_$mid") { ok -> if(!ok)diag("text_receipt_followup_failed",mid) }
    }
    private fun receive(peer:String,sealed:String,route:String,address:String?=null) {
        val key=peerKey(peer)?:return
        val body=JSONObject(LocalCipher.open(key,peer,self,sealed))
        val t=body.getString("t")
        if (route == "aware_ready") require(t == "ready")
        // Controls other than text and receipts keep their issued/nonce replay checks below.
        if (route == "aware_text") require(t in AWARE_TEXT_TYPES)
        val mid=body.optString("mid")
        if(t=="text") {
            require(mid.matches(Regex("[A-Za-z0-9_.:-]{1,96}")))
            val text=body.getString("text")
            require(text.toByteArray().size<=LocalCipher.MAX_TEXT_BYTES&&!text.startsWith("__IMG__")&&!text.startsWith("__FILE__"))
            val id="text:$peer:$mid"
            val fresh=store.put(id,JSONObject().put("name","localText").put("data",JSONObject().put("fromPubkey",peer).put("content",text).put("mid",mid).put("ts",System.currentTimeMillis()).put("transport",if(route.startsWith("aware"))"wifiaware" else "ble").put("nativeReceipt",true)))
            // The request ID is inside the authenticated text envelope. Remove
            // only this attempt; another pending message from the peer survives.
            val request=body.optString("requestId")
            if(request.matches(Regex("[A-Za-z0-9_.:-]{1,80}"))) {
                wakeReplies.complete(peer,request,SystemClock.elapsedRealtime())
                negotiations.remove("wake:$peer:$request")
                diag("text_wake_reply_completed",mid,"request=$request")
            }
            // A receipt is only sent after durable storage; duplicates can retry a lost receipt.
            queueReceipt(peer,mid,address,!fresh)
            // Avatar replies (mid "pfa_") are profile data for the WebView, never a new message.
            if(fresh){if(!mid.startsWith(PROFILE_AVATAR_PREFIX))MessageNotifier.notifyNewMessage(context,peer,route,mid,text);sink?.invoke("localEventsAvailable",JSObject())}
            diag("native_text_saved",mid,"route=$route duplicate=${!fresh}")
            return
        }
        if(t=="ack") {
            require(mid.matches(Regex("[A-Za-z0-9_.:-]{1,96}")))
            persist("localAck",JSONObject().put("peerId",peer).put("mid",mid),"ack:$peer:$mid")
            diag("text_receipt_received",mid,"route=$route")
            return
        }
        require(kotlin.math.abs(System.currentTimeMillis()-body.getLong("issued"))<120_000)
        val nonce="$peer:${body.getString("nonce")}"
        if(recentControl.containsKey(nonce))return
        if(recentControl.size>=512)return
        recentControl[nonce]=SystemClock.elapsedRealtime()
        if(!allowed("aware"))return
        when(t) {
            "wake" -> {
                val request=body.optString("mid")
                val now=SystemClock.elapsedRealtime()
                if(request.matches(Regex("[A-Za-z0-9_.:-]{1,80}"))) {
                    if(wakeReplies.begin(peer,request,now)) {
                        negotiations.putIfAbsent("wake:$peer:$request",Pair(peer,now+20_000))
                        wakeLock.acquire(120_000);startAware()
                    }
                } else if(negotiations.size<8) {
                    // Legacy discovery-only wake, without a pending text attempt.
                    negotiations[peer]=Pair(peer,now+30_000)
                    wakeLock.acquire(120_000);startAware()
                }
            }
            "wake_ready" -> { val mid=body.optString("mid");if(readyGate.acknowledge(mid,peer,SystemClock.elapsedRealtime()))diag("text_peer_ready",mid) }
            "file" -> {
                val gid=body.getString("gid")
                if(store.isRejected(peer,gid)){replyDeclined(peer,gid);return}
                if(cancellations.state(peer,gid)!=null)return
                require(gid.matches(Regex("[A-Za-z0-9_.:-]{1,48}")))
                // Without NAN hardware the offer can never complete: decline at once instead of
                // letting the user accept and wait for a peer that discovery will never find.
                if(!awareSupported()){diag("file_offer_unsupported",gid,"peer=${peer.take(16)}");replyDeclined(peer,gid,NAN_UNSUPPORTED);return}
                require(body.getInt("size") in 1..(5*1024*1024))
                require(body.getString("sha256").matches(Regex("[0-9a-f]{64}")))
                if(offers.size>=16||offers.containsKey("$peer:$gid"))return
                val offer=JSONObject(body.toString()).put("peerId",peer).put("messageId",gid).put("protocolVersion",2)
                retainOffer(peer,gid,offer,90_000)
                traceDiscovery(engine,"offer_received");diag("file_offer_received",gid,"peer=${peer.take(16)} foreground=$foreground sink=${sink!=null}")
                MessageNotifier.notifyFileOffer(context,peer,gid,offer.optString("fileName"))
                if(foreground)sink?.invoke("fileOffer",JSObject(offer.toString()))
                scheduleTick()
            }
            "nan_accept", "nan_ready", "nan_rearm", "nan_rearmed" -> {
                if ((t == "nan_rearm" || t == "nan_rearmed") && body.optInt("attempt") != 2) return
                val gid=body.optString("gid")
                if(route=="ble" && gid.matches(Regex("[A-Za-z0-9_.:-]{1,48}"))) engine?.receiveHandshakeControl(peer,gid,t,body.optBoolean("rearm"))
            }
            "ready" -> {
                val failedGid=body.optString("gid")
                if(cancellations.state(peer,failedGid)=="failed")sendFailure(peer,failedGid)
                sending[failedGid]?.takeIf { it.peer==peer&&!it.ready }?.let {
                    it.ready=true
                    val gid=body.optString("gid")
                    traceDiscovery(engine,"recipient_ready");diag("file_recipient_ready",gid,"route=$route")
                    sink?.invoke("fileProgress",JSObject().put("gid",gid).put("peerId",peer).put("stage","recipient_accept_confirmed"))
                    startAware()
                }
            }
            "decline" -> sending[body.optString("gid")]?.takeIf { it.peer==peer }?.let {
                sending.remove(body.optString("gid"))
                it.call.reject(if(body.optString("reason")==NAN_UNSUPPORTED) "recipient_nan_unsupported" else "recipient declined")
            }
            "cancel" -> {
                val gid=body.optString("gid")
                require(gid.matches(Regex("[A-Za-z0-9_.:-]{1,48}")))
                val failed=body.optString("reason")=="transfer_failed"
                val result=cancelLocal(peer,gid,false,failed)
                if(!result.first || result.status=="complete" || failed)return
                val fk=LocalCipher.derive(key,"immunechat-aware-file-v2:$gid")
                val mac=javax.crypto.Mac.getInstance("HmacSHA256").apply { init(javax.crypto.spec.SecretKeySpec(fk,"HmacSHA256")) }
                val auth=Base64.getEncoder().encodeToString(mac.doFinal("immunechat-file-cancel-v1:$gid:$peer".toByteArray()))
                sink?.invoke("fileCancel",JSObject().put("peerId",peer).put("gid",gid).put("auth",auth))
            }
        }
    }
    private fun cancelLocal(peer:String,gid:String,notifyPeer:Boolean,failed:Boolean=false):LocalCancellation.Result {
        val owner=sending[gid]?.peer ?: engine?.fileTransferPeer(gid)
        if(owner!=null && owner!=peer)return LocalCancellation.Result("not_found",false,"not_requested")
        if(engine?.fileTerminalState(peer,gid)=="complete")cancellations.complete(peer,gid)
        val known=owner==peer || offers.containsKey("$peer:$gid")
        if(!known && cancellations.state(peer,gid)==null) {
            // A reordered cancel can precede the offer. Remember it, but do not alter another chat.
            if(!notifyPeer) {
                if(failed)cancellations.fail(peer,gid,false,{}, {false})
                else cancellations.cancel(peer,gid,false,{}, {false})
            }
            return LocalCancellation.Result("not_found",false,"not_requested")
        }
        val stopLocal:()->Unit={
            val pending=sending.remove(gid)
            removeOffer(peer,gid)
            engine?.cancelFile(NativeCall(JSONObject().put("peerId",peer).put("gid",gid).put("notifyPeer",false).put("failed",failed)))
            val reason=if(failed) "peer_transfer_failed" else if(notifyPeer) "cancelled_by_user" else "cancelled_by_peer"
            if(pending?.started==false)pending.call.reject(reason)
            persist("fileError",JSObject().put("peerId",peer).put("gid",gid)
                .put("error",reason),"fileError:$peer:$gid")
            diag(if(failed) "file_failure_committed" else "file_cancel_committed",gid,"peer=${peer.take(16)} origin=${if(notifyPeer) "local" else "remote"}")
        }
        val sendRemote:()->Boolean={
            val queued=sendControl(peer,JSONObject().put("t","cancel").put("gid",gid))
            diag("file_cancel_notification",gid,"queued=$queued")
            queued
        }
        return if(failed)cancellations.fail(peer,gid,false,stopLocal,sendRemote)
            else cancellations.cancel(peer,gid,notifyPeer,stopLocal,sendRemote)
    }
    /** A terminal failure is sent over the encrypted local control channel. An approved
     * receiver's bounded ready retries also solicit this response if the first one was lost.
     */
    private val failureReplies=mutableMapOf<String,Long>()
    private fun sendFailure(peer:String,gid:String):Boolean {
        val now=SystemClock.elapsedRealtime()
        failureReplies.entries.removeAll { now-it.value>120_000 }
        val key="$peer:$gid"
        if(failureReplies[key]?.let { now-it<3_000 }==true)return false
        if(failureReplies.size>=128)return false
        failureReplies[key]=now
        val queued=sendControl(peer,JSONObject().put("t","cancel").put("gid",gid).put("reason","transfer_failed"))
        diag("file_failure_notification",gid,"queued=$queued")
        return queued
    }
    private val declineReplies=mutableMapOf<String,Long>()
    private fun replyDeclined(peer:String,gid:String,reason:String?=null) {
        val now=SystemClock.elapsedRealtime()
        declineReplies.entries.removeAll { now-it.value>120_000 }
        val key="$peer:$gid"
        if(declineReplies[key]?.let { now-it<3_000 }==true || declineReplies.size>=128)return
        declineReplies[key]=now
        val queued=sendControl(peer,JSONObject().put("t","decline").put("gid",gid).apply { if(reason!=null)put("reason",reason) })
        diag("file_decline_reply",gid,"queued=$queued reason=${reason?:"rejected"}")
    }
    private fun psk(peer:String)=LocalCipher.derive(peerKey(peer)?:error("missing peer key"),"immunechat-aware-psk-v1").joinToString(""){"%02x".format(it)}.take(32)
    private val activeTextSends = mutableMapOf<String, () -> Unit>()
    private val stoppedTextSends = mutableMapOf<String, Long>()
    fun cancelText(call: NativeCall) { handler.post {
        try {
            val peer = call.getString("peerId") ?: error("peer required")
            val mid = call.getString("mid") ?: error("mid required")
            require(peer.matches(Regex("[0-9a-f]{64}")) && mid.matches(Regex("[A-Za-z0-9_.:-]{1,128}")))
            val key = "$peer:$mid"
            val now = SystemClock.elapsedRealtime()
            stoppedTextSends.entries.removeAll { it.value <= now }
            stoppedTextSends[key] = now + 120_000
            activeTextSends.remove(key)?.invoke()
            call.resolve()
        } catch (e: Exception) { call.reject(e.message ?: "text cancellation failed") }
    } }
    fun sendText(input:NativeCall) { handler.post {
        var abort: (() -> Unit)? = null
        var reject: (String) -> Unit = { input.reject(it) }
        try {
            val peer=input.getString("peerId")?:error("peer required")
            val mid=input.getString("mid")?:error("mid required")
            val text=input.getString("content")?:error("content required")
            val sendKey = "$peer:$mid"
            stoppedTextSends.entries.removeAll { it.value <= SystemClock.elapsedRealtime() }
            check((stoppedTextSends[sendKey] ?: 0) <= SystemClock.elapsedRealtime()) { "MESSAGE_CANCELLED" }
            check(!activeTextSends.containsKey(sendKey)) { "text send already active" }
            val active = java.util.concurrent.atomic.AtomicBoolean(true)
            val call = NativeCall(input.data, { value ->
                if (active.getAndSet(false)) { activeTextSends.remove(sendKey); input.resolve(value) }
            }, { error ->
                if (active.getAndSet(false)) { activeTextSends.remove(sendKey); input.reject(error) }
            })
            reject = { call.reject(it) }
            val account=self
            val requestId=UUID.randomUUID().toString()
            val gid=UUID.randomUUID().toString()
            require(text.toByteArray().size<=LocalCipher.MAX_TEXT_BYTES&&!text.startsWith("__IMG__")&&!text.startsWith("__FILE__"))
            val sealed=controlCipher(peer,JSONObject().put("t","text").put("mid",mid).put("text",text).put("requestId",requestId))
            // Route order for a text (measured on a Pixel 6a and a XIG03 at 0-1 m):
            //   1. a ready BLE link: about 0.1 s per write;
            //   2. one NAN follow-up when the sealed text fits 255 bytes: under a second;
            //   3. a NAN data path: about five seconds of setup, kept for long texts
            //      and peers that neither of the above reaches.
            // Files keep the data path; they are sent through sendAttachment, not here.
            val bleSized=sealed.toByteArray().size<=4096
            var budget:TextSendBudget?=null
            var expiry:Runnable?=null
            var transferEngine:WifiAwareEngine?=null
            fun clear() { expiry?.let{handler.removeCallbacks(it)};negotiations.remove(mid);readyGate.remove(requestId) }
            fun cancelTransfer() { transferEngine?.cancelFile(NativeCall(JSONObject().put("peerId",peer).put("gid",gid).put("notifyPeer",false))) }
            fun fallback() {
                val b=budget?:return
                if(!active.get() || !b.finish())return
                val attemptedAware = negotiations.containsKey(mid)
                clear()
                cancelTransfer()
                if(account!=self){call.reject("account changed");return}
                if(attemptedAware)textRoutes.failed(peer)
                diag("text_ble_fallback",mid,"budgetExpired=${b.expired()}")
                // Queue the text before cancellation so cleanup cannot hold delivery hostage.
                val queued=allowed("ble") && bleSized && queueBle(peer,sealed,"text:$mid", current = { active.get() }) { sent ->
                    if(sent)call.resolve(JSObject().put("route","ble")) else call.reject("local message pending")
                }
                if(!queued)call.reject("local message pending")
                if(transferEngine!=null)sendControl(peer,JSONObject().put("t","cancel").put("gid",gid))
            }
            abort = { if(budget?.finish()!=false){clear();cancelTransfer()} }
            activeTextSends[sendKey] = {
                budget?.finish()
                clear()
                cancelTransfer()
                call.reject("MESSAGE_CANCELLED")
                diag("text_send_cancelled", mid)
            }
            fun dataPath(bleFailed:Boolean) {
                if(!active.get())return
                if(account!=self){call.reject("account changed");return}
                // After a failed BLE write, do not cut the data path short to retry BLE.
                val b=TextSendBudget({SystemClock.elapsedRealtime()},bleUsable()&&bleSized&&!bleFailed)
                budget=b
                if(!allowed("aware")){fallback();return}
                if(b.bleEligible && textRoutes.preferBle(peer)) {
                    diag("text_route_cooldown",mid,"route=ble reason=recent_nan_failure")
                    fallback();return
                }
                if(bleSized && engine?.hasPeer(peer)!=true && bleUsable()) {
                    if(foreground){startAware();sendControl(peer,JSONObject().put("t","wake"))}
                    fallback();return
                }
                negotiations[mid]=Pair(peer,b.deadline)
                readyGate.begin(requestId,peer,b.deadline)
                startAware()
                wakeLock.acquire(120_000)
                sendControl(peer,JSONObject().put("t","wake").put("mid",requestId))
                diag("text_waiting_peer_ready",mid,"request=$requestId bleBudgetMs=${if(b.bleEligible)TextSendBudget.BLE_WAIT_MS else -1}")
                if(b.bleEligible) {
                    val graceEnds=b.deadline+TCP_GRACE_MS
                    expiry=object:Runnable { override fun run() {
                        // The text is already crossing TCP; cancelling now only sends it twice.
                        if(transferEngine?.fileTransferConnected(gid)==true && SystemClock.elapsedRealtime()<graceEnds) {
                            diag("text_budget_extended",mid,"reason=tcp_connected")
                            handler.postDelayed(this,250);return
                        }
                        fallback()
                    } }
                    handler.postDelayed(expiry!!,(b.deadline-SystemClock.elapsedRealtime()).coerceAtLeast(0))
                }
                fun attempt() {
                    if(!active.get() || b.finished)return
                    if(account!=self || !allowed("aware") || b.expired()){fallback();return}
                    if(engine?.hasPeer(peer)==true&&readyGate.ready(requestId,peer,SystemClock.elapsedRealtime())){
                        readyGate.remove(requestId)
                        val args=JSONObject().put("peerId",peer).put("gid",gid).put("messageId",mid).put("srcPubkey",self).put("psk",psk(peer)).put("fileName","local-v4").put("mimeType","application/x-immunechat-text-v4").put("data",Base64.getEncoder().encodeToString(sealed.toByteArray()))
                        transferEngine=engine
                        try {
                            engine!!.sendFile(NativeCall(args,{
                                handler.post {
                                    if(b.finish()){
                                        clear()
                                        if(account==self){textRoutes.succeeded(peer);call.resolve(JSObject().put("route","aware"))}
                                        else call.reject("account changed")
                                    }
                                }
                            },{handler.post { fallback() }}))
                        } catch(_:Exception) { fallback() }
                    }else handler.postDelayed({attempt()},300)
                }
                attempt()
            }
            fun followup(bleFailed:Boolean) {
                if(!active.get())return
                if(account!=self){call.reject("account changed");return}
                val e=engine
                val key=peerKey(peer)
                // The follow-up frame has no room for the request ID or replay nonce; a
                // text is idempotent by mid, and the receiver accepts only text and receipts.
                val frame=if(key==null || !allowed("aware") || e?.hasPeer(peer)!=true) null
                    else LocalCipher.seal(key,self,peer,JSONObject().put("t","text").put("mid",mid).put("text",text).toString())
                if(frame==null || !LocalReadyFrame.fits(frame)){dataPath(bleFailed);return}
                val settled=java.util.concurrent.atomic.AtomicBoolean(false)
                val timeout=Runnable {
                    if(settled.compareAndSet(false,true)){diag("text_followup_timeout",mid);dataPath(bleFailed)}
                }
                val queued=e!!.sendTextFollowup(peer,self,frame,mid) { ok -> handler.post {
                    if(!settled.compareAndSet(false,true))return@post
                    handler.removeCallbacks(timeout)
                    diag("text_followup_completed",mid,"sent=$ok")
                    if(!active.get())return@post
                    if(account!=self)call.reject("account changed")
                    else if(ok)call.resolve(JSObject().put("route","aware"))
                    else dataPath(bleFailed)
                } }
                if(!queued){settled.set(true);dataPath(bleFailed);return}
                diag("text_followup_queued",mid,"bleFailed=$bleFailed")
                handler.postDelayed(timeout,FOLLOWUP_WAIT_MS)
            }
            val bleReady=bleUsable() && bleSized &&
                BleMeshService.getOrCreate(context).getAllAddressesForPubkey(peer).isNotEmpty()
            if(!bleReady){followup(false);return@post}
            diag("text_ble_first",mid)
            val queued=queueBle(peer,sealed,"text:$mid", current = { active.get() }) { sent ->
                if(!active.get())return@queueBle
                if(sent)call.resolve(JSObject().put("route","ble"))
                else {diag("text_ble_first_failed",mid);followup(true)}
            }
            if(!queued)followup(true)
        }catch(e:Exception){abort?.invoke();reject(e.message?:"local send failed")}
    } }
    private fun fileRequest(args:JSONObject)=JSONObject().put("t","file").put("readyFollowup",true).put("gid",args.getString("gid"))
        .put("size",args.getInt("size")).put("fileName",args.getString("fileName").take(120))
        .put("mimeType",args.getString("mimeType").take(128)).put("sha256",args.getString("sha256"))
    fun invoke(method:String,call:NativeCall) { handler.post {
        try {
            val peer=call.getString("peerId").orEmpty();val gid=call.getString("gid").orEmpty()
            when(method) {
                "sendAttachment" -> {
                    check(awareSupported()){NAN_UNSUPPORTED}
                    check(allowed("aware")&&peerKey(peer)!=null){"NAN unavailable or peer unknown"}
                    check(!sending.containsKey(gid)&&sending.values.none{it.peer==peer}){"peer busy"}
                    val args=JSONObject(call.data.toString())
                    val op=NativeCall(args,{sending.remove(gid);call.resolve(it)},{error ->
                        // Remove and mark terminal before notifying: late ready/metadata must
                        // not resurrect this transfer, nor may cancellation errors echo back.
                        val active=sending.remove(gid)
                        if(active!=null && cancellations.state(peer,gid)==null) {
                            cancellations.fail(peer,gid,true,{}, {sendFailure(peer,gid)})
                        }
                        call.reject(error)
                    })
                    sending[gid]=Sending(peer,args,op,SystemClock.elapsedRealtime()+90_000)
                    traceDiscovery(engine,"offer_send");diag("file_offer_send",gid,"peer=${peer.take(16)}")
                    sending[gid]?.nextOffer=SystemClock.elapsedRealtime()+5_000
                    sending[gid]?.offered=sendControl(peer,fileRequest(args))
                    startAware() // Discover in parallel; the receiver sends ready only after finding us.
                    scheduleTick()
                }
                "acceptFile" -> {
                    val offer=offers["$peer:$gid"]
                    diag("file_accept_requested",gid,"found=${offer!=null}")
                    check(awareSupported()){NAN_UNSUPPORTED}
                    check(allowed("aware")&&peerKey(peer)!=null){"NAN unavailable or peer unknown"}
                    if(offer!=null&&SystemClock.elapsedRealtime()>=offer.expires){offerFailed(offer,"offer expired");call.reject("offer expired");return@post}
                    MessageNotifier.cancelFileOffer(context,peer,gid)
                    if(offer!=null && !offer.data.optBoolean("nativeDirect")){offer.approved=true;offer.nextReady=0;wakeLock.acquire(120_000);startAware();traceDiscovery(engine,"consent");diag("file_accept_committed",gid,"waiting_for_peer=true");scheduleTick();call.resolve()}
                    else if(offer!=null){removeOffer(peer,gid);aware().acceptFile(call)}
                    else call.reject("offer expired or not found")
                }
                "rejectFile" -> {
                    require(gid.matches(Regex("[A-Za-z0-9_.:-]{1,48}")))
                    check(offers.containsKey("$peer:$gid") || store.isRejected(peer,gid)){"offer expired or not found"}
                    // Durable before UI dismissal or network IO: late BLE/NAN offers and
                    // process recreation must not undo the user's decision.
                    store.rejectOffer(peer,gid)
                    diag("file_rejected",gid,call.getString("reason")?:"unknown")
                    removeOffer(peer,gid)
                    replyDeclined(peer,gid)
                    engine?.rejectFile(NativeCall(call.data));call.resolve()
                }
                "cancelFile" -> {
                    require(gid.matches(Regex("[A-Za-z0-9_.:-]{1,48}")))
                    val result=cancelLocal(peer,gid,call.getBoolean("notifyPeer")!=false)
                    call.resolve(JSObject().put("status",result.status).put("notification",result.notification))
                }
                "stopSession" -> {stopAware();call.resolve()}
                else -> {
                    if(method!="isAvailable"&&method!="getDiagnostics")check(allowed("aware")){"NAN disabled"}
                    when(method) {
                        "isAvailable" -> aware().isAvailable(call)
                        "getDiagnostics" -> aware().getDiagnostics(call)
                        "startPublish" -> { lastUse=SystemClock.elapsedRealtime(); BleMeshForegroundService.start(context);aware().startPublish(call);scheduleTick() }
                        "startSubscribe" -> aware().startSubscribe(call)
                        "sendMessage" -> aware().sendMessage(call)
                        "sendFile" -> aware().sendFile(call)
                        "prepareFile" -> aware().prepareFile(call)
                        "sendPreparedFile" -> aware().sendPreparedFile(call)
                        "getFileTransferStatus" -> aware().getFileTransferStatus(call)
                        else -> call.reject("unknown native operation")
                    }
                }
            }
        }catch(e:Exception){call.reject(e.message?:"native operation failed")}
    } }
    private fun onAwareEvent(name:String,data:JSObject) {
        try {
            val peer=data.optString("peerId");val gid=data.optString("gid")
            when(name) {
                "fileOffer" -> {
                    if(store.isRejected(peer,gid)){
                        replyDeclined(peer,gid)
                        engine?.rejectFile(NativeCall(JSONObject().put("peerId",peer).put("gid",gid)))
                        return
                    }
                    if(cancellations.state(peer,gid)!=null)return
                    if(engine?.fileTransferPeer(gid)!=null || engine?.fileTerminalState(peer,gid)!=null)return
                    val key=peerKey(peer)?:return
                    if(data.optInt("protocolVersion",1)==2) {
                        val offer=offers["$peer:$gid"]
                        if(offer != null && LocalOfferPolicy.mayAutoAccept(offer.approved,offer.expires,SystemClock.elapsedRealtime(),offer.peer,peer,offer.data.optString("gid"),gid,offer.data.optInt("size"),data.optInt("size"),offer.data.optString("sha256"),data.optString("sha256"))) {
                            val args=JSONObject(data.toString()).put("psk",psk(peer)).put("expectedSize",data.optInt("size")).put("attachmentV2",true).put("srcPubkey",self)
                                .put("fileKey",Base64.getEncoder().encodeToString(LocalCipher.derive(key,"immunechat-aware-file-v2:$gid")))
                            diag("file_metadata_matched",gid)
                            aware().acceptFile(NativeCall(args, { diag("file_accept_engine_resolved",gid) }, { error ->
                                diag("file_accept_engine_failed",gid,error)
                                persist("fileError",JSObject().put("peerId",peer).put("gid",gid).put("error",error),"fileError:$peer:$gid")
                            }))
                            removeOffer(peer,gid)
                        }else if(offer==null){
                            data.put("nativeDirect",true)
                            retainOffer(peer,gid,JSONObject(data.toString()),45_000)
                            MessageNotifier.notifyFileOffer(context,peer,gid,data.optString("fileName"))
                            if(foreground)sink?.invoke(name,data)
                        }else diag("file_metadata_waiting_or_mismatched",gid,"approved=${offer.approved}")
                    }else if(data.optString("fileName")=="local-v4" && data.optInt("size") in 1..LocalCipher.MAX_WIRE_BYTES) {
                        aware().acceptFile(NativeCall(JSONObject(data.toString()).put("psk",psk(peer)).put("expectedSize",data.optInt("size")).put("srcPubkey",self)))
                        lastUse=SystemClock.elapsedRealtime();scheduleTick()
                    }else sink?.invoke(name,data)
                    return
                }
                "fileReceived" -> {
                    if(data.optInt("protocolVersion",1)!=2 && data.optString("fileName")=="local-v4") {
                        receive(peer,String(Base64.getDecoder().decode(data.getString("data")),Charsets.UTF_8),"aware")
                        return
                    }
                    cancellations.complete(peer,gid)
                    persist(name,data,"file:$peer:$gid")
                    MessageNotifier.notifyNewMessage(context,peer,"aware",gid,data.optString("fileName"))
                    return
                }
                "fileSent","fileError" -> {
                    if(name=="fileSent" && data.optInt("protocolVersion")!=2) return
                    if(name=="fileSent"){cancellations.complete(peer,gid);textRoutes.succeeded(peer)}
                    persist(name,data,"$name:$peer:$gid")
                    return
                }
                "sessionTerminated" -> { val owner = engine
                    handler.postDelayed({
                        if (owner != null && engine === owner &&
                            (foreground || negotiations.isNotEmpty() || owner.isBusy())) startAware()
                    }, 2000) }
            }
            sink?.invoke(name,data)
        }catch(e:Exception){diag("local_event_rejected",detail="$name:${e.javaClass.simpleName}")}
    }
    fun drain(call:NativeCall) { handler.post {
        try {
            // Offer metadata is replayed only while the sender is still awaiting a decision.
            val a=JSONArray()
            notificationTarget?.let { (peer,gid) ->
                a.put(JSONObject().put("name","fileNotificationOpened").put("data",JSONObject().put("peerId",peer).put("gid",gid)))
                notificationTarget=null
            }
            val saved=store.list()
            for(i in 0 until saved.length())a.put(saved.get(i))
            offers.values.filter { foreground && !it.approved && it.expires>SystemClock.elapsedRealtime() }.forEach { o ->
                diag("file_offer_replayed",o.data.optString("gid"))
                a.put(JSONObject().put("name","fileOffer").put("data",o.data))
            }
            call.resolve(JSObject().put("events",a))
        }catch(e:Exception){call.reject("native inbox read failed")}
    } }
    fun acknowledge(call:NativeCall) { handler.post {
        try {store.acknowledge(call.getString("eventId")?:error("event id required"));call.resolve()}
        catch(e:Exception){call.reject("native inbox acknowledgement failed")}
    } }
}




