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

@CapacitorPlugin(name = "WifiAware")
class WifiAwarePlugin : Plugin() {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val STREAM_BUFFER_BYTES = 64 * 1024
    private val MAX_FILE_BYTES = 20 * 1024 * 1024
    private val MAX_MIME_BYTES = 128
    private val pendingCalls = java.util.concurrent.ConcurrentHashMap<String, PluginCall>()
    private fun wrap(call: PluginCall): NativeCall {
        pendingCalls[call.callbackId] = call
        val id = call.callbackId
        val weak = java.lang.ref.WeakReference(this)
        return NativeCall(JSONObject(call.data.toString()),
            { value -> weak.get()?.pendingCalls?.remove(id)?.resolve(value) },
            { error -> weak.get()?.pendingCalls?.remove(id)?.reject(error) })
    }
    private val runtime get() = LocalRuntime.get(context)
    override fun load() {
        runtime.attach(this) { name, data -> notifyListeners(name, data) }
    }
    override fun handleOnResume() { runtime.setForeground(true) }
    override fun handleOnPause() { runtime.setForeground(false) }
    override fun handleOnDestroy() {
        runtime.detach(this)
        pendingCalls.clear()
        ioExecutor.shutdown()
        super.handleOnDestroy()
    }
    private fun receivedStorage() = ReceivedFileStorage(File(context.filesDir, "received"))
    @PluginMethod
    fun getReceivedFileStorage(call: PluginCall) { ioExecutor.execute {
        try {
            val info = receivedStorage().snapshot()
            call.resolve(JSObject().put("count", info.count).put("bytes", info.bytes).put("snapshot", info.token))
        } catch (e: Exception) { call.reject(e.message ?: "storage inspection failed") }
    } }
    @PluginMethod
    fun deleteReceivedFiles(call: PluginCall) {
        val snapshot = call.getString("snapshot") ?: run { call.reject("snapshot required"); return }
        ioExecutor.execute {
            try {
                val result = receivedStorage().delete(snapshot)
                call.resolve(JSObject().put("count", result.count).put("bytes", result.bytes).put("failed", result.failed))
            } catch (e: Exception) { call.reject(e.message ?: "storage deletion failed") }
        }
    }
    @PluginMethod
    fun getMissingReceivedFiles(call: PluginCall) {
        val input = call.getArray("paths") ?: run { call.reject("paths required"); return }
        val paths = (0 until input.length()).map { input.optString(it) }
        ioExecutor.execute {
            try { call.resolve(JSObject().put("paths", JSArray(receivedStorage().missing(paths)))) }
            catch (e: Exception) { call.reject(e.message ?: "storage inspection failed") }
        }
    }

    // ── Phase 2: Storage Access Framework ───────────────────────────
    // ファイル本体をWebViewへ渡さず、content:// URIと検証用メタデータだけを返す。
    @PluginMethod
    fun pickAttachment(call: PluginCall) {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "*/*"
            putExtra(Intent.EXTRA_MIME_TYPES, arrayOf(
                "image/*", "application/pdf", "text/plain", "text/markdown",
                "application/zip", "application/octet-stream",
            ))
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        }
        startActivityForResult(call, intent, "pickAttachmentResult")
    }

    @ActivityCallback
    private fun pickAttachmentResult(call: PluginCall, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK) {
            call.reject("file selection cancelled")
            return
        }
        val intent = result.data
        val uri = intent?.data ?: run { call.reject("selected file URI missing"); return }
        try {
            val takeFlags = (intent.flags and
                (Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION))
            context.contentResolver.takePersistableUriPermission(uri, takeFlags)
        } catch (e: SecurityException) {
            // 一部のDocumentProviderは永続権限を提供しない。現在のgrantで処理は続ける。
            Log.w(TAG, "persistable URI permission unavailable: ${e.message}")
        }

        ioExecutor.execute {
            try {
                var displayName = "attachment"
                var declaredSize = -1L
                context.contentResolver.query(
                    uri,
                    arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
                    null, null, null,
                )?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        val sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE)
                        if (nameColumn >= 0) displayName = cursor.getString(nameColumn) ?: displayName
                        if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) declaredSize = cursor.getLong(sizeColumn)
                    }
                }
                val digest = MessageDigest.getInstance("SHA-256")
                var actualSize = 0L
                context.contentResolver.openInputStream(uri)?.use { input ->
                    val buffer = ByteArray(STREAM_BUFFER_BYTES)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        actualSize += read
                        if (actualSize > MAX_FILE_BYTES) throw IOException("file too large")
                        digest.update(buffer, 0, read)
                    }
                } ?: throw IOException("cannot open selected file")
                if (actualSize <= 0L || actualSize > MAX_FILE_BYTES) {
                    throw IOException("invalid file size: $actualSize")
                }
                if (declaredSize >= 0 && declaredSize != actualSize) {
                    Log.w(TAG, "provider size differs: declared=$declaredSize actual=$actualSize")
                }
                val mime = context.contentResolver.getType(uri) ?: "application/octet-stream"
                val resultObject = JSObject()
                    .put("uri", uri.toString())
                    .put("fileName", sanitizeFileName(displayName))
                    .put("mimeType", mime.take(MAX_MIME_BYTES))
                    .put("size", actualSize)
                    .put("sha256", digest.digest().toHex())
                mainHandler.post { call.resolve(resultObject) }
            } catch (e: Exception) {
                mainHandler.post { call.reject("file inspection failed: ${e.message}") }
            }
        }
    }

    /** 検証済み受信ファイルを利用者が選んだ場所へコピーする。 */
    @PluginMethod
    fun saveReceivedFile(call: PluginCall) {
        val source = validatedReceivedFile(call.getString("localPath"))
            ?: run { call.reject("invalid received file path"); return }
        val fileName = sanitizeFileName(call.getString("fileName") ?: source.name)
        val mimeType = call.getString("mimeType")?.take(MAX_MIME_BYTES)
            ?: "application/octet-stream"
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = mimeType
            putExtra(Intent.EXTRA_TITLE, fileName)
        }
        startActivityForResult(call, intent, "saveReceivedFileResult")
    }

    @ActivityCallback
    private fun saveReceivedFileResult(call: PluginCall, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK) {
            call.reject("save cancelled")
            return
        }
        val target = result.data?.data ?: run { call.reject("save destination missing"); return }
        val source = validatedReceivedFile(call.getString("localPath"))
            ?: run { call.reject("invalid received file path"); return }
        ioExecutor.execute {
            try {
                source.inputStream().use { input ->
                    context.contentResolver.openOutputStream(target, "w")?.use { output ->
                        input.copyTo(output, STREAM_BUFFER_BYTES)
                    } ?: throw IOException("cannot open save destination")
                }
                mainHandler.post { call.resolve(JSObject().put("uri", target.toString())) }
            } catch (e: Exception) {
                mainHandler.post { call.reject("save failed: ${e.message}") }
            }
        }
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

    @PluginMethod
    fun rejectFile(call: PluginCall) { runtime.invoke("rejectFile", wrap(call)) }
    @PluginMethod
    fun isAvailable(call: PluginCall) { runtime.invoke("isAvailable", wrap(call)) }
    @PluginMethod
    fun getInteractiveState(call: PluginCall) {
        val power = context.getSystemService(Context.POWER_SERVICE) as android.os.PowerManager
        call.resolve(JSObject().put("interactive", power.isInteractive))
    }
    @PluginMethod
    fun getDiagnostics(call: PluginCall) { runtime.invoke("getDiagnostics", wrap(call)) }
    @PluginMethod
    fun startPublish(call: PluginCall) { runtime.invoke("startPublish", wrap(call)) }
    @PluginMethod
    fun startSubscribe(call: PluginCall) { runtime.invoke("startSubscribe", wrap(call)) }
    @PluginMethod
    fun sendMessage(call: PluginCall) { runtime.invoke("sendMessage", wrap(call)) }
    @PluginMethod
    fun sendFile(call: PluginCall) { runtime.invoke("sendFile", wrap(call)) }
    @PluginMethod
    fun prepareFile(call: PluginCall) { runtime.invoke("prepareFile", wrap(call)) }
    @PluginMethod
    fun sendAttachment(call: PluginCall) { runtime.invoke("sendAttachment", wrap(call)) }
    @PluginMethod
    fun sendPreparedFile(call: PluginCall) { runtime.invoke("sendPreparedFile", wrap(call)) }
    @PluginMethod
    fun acceptFile(call: PluginCall) { runtime.invoke("acceptFile", wrap(call)) }
    @PluginMethod
    fun getFileTransferStatus(call: PluginCall) { runtime.invoke("getFileTransferStatus", wrap(call)) }
    @PluginMethod
    fun cancelFile(call: PluginCall) { runtime.invoke("cancelFile", wrap(call)) }
    @PluginMethod
    fun stopSession(call: PluginCall) { runtime.invoke("stopSession", wrap(call)) }
    @PluginMethod
    fun claimNostrNotification(call: PluginCall) = runtime.claimNostrNotification(wrap(call))

    @PluginMethod
    fun configureLocal(call: PluginCall) = runtime.configure(wrap(call))
    @PluginMethod
    fun sendLocalText(call: PluginCall) = runtime.sendText(wrap(call))
    @PluginMethod
    fun cancelLocalText(call: PluginCall) = runtime.cancelText(wrap(call))
    @PluginMethod
    fun drainLocalEvents(call: PluginCall) = runtime.drain(wrap(call))
    @PluginMethod
    fun acknowledgeLocalEvent(call: PluginCall) = runtime.acknowledge(wrap(call))
}

