package chat.immunechat.app

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.locks.ReentrantReadWriteLock

/** Only finalized direct children of files/received are owned by this feature. */
internal class ReceivedFileStorage(private val directory: File, private val remove: (File) -> Boolean = { it.delete() }) {
    data class Snapshot(val count: Int, val bytes: Long, val token: String)
    data class Deletion(val count: Int, val bytes: Long, val failed: Int)
    companion object {
        private val access = ReentrantReadWriteLock()
        // The IO owner holds this through verification, inbox commit and transfer completion.
        fun beginReceive(): Closeable {
            val lock = access.readLock()
            lock.lock()
            return Closeable { lock.unlock() }
        }
    }
    private fun root(): File {
        val file = File(directory.absoluteFile.parentFile.canonicalFile, directory.name)
        check(file.canonicalFile == file) { "invalid received directory" }
        return file
    }
    private fun files(): List<File> {
        val dir = root()
        if (!dir.exists()) return emptyList()
        return (dir.listFiles() ?: throw IOException("cannot list received files"))
            .filter { !it.name.startsWith(".") && it.isFile && it.canonicalFile == it.absoluteFile }
            .sortedBy { it.name }
    }
    private fun snapshot(files: List<File>): Snapshot {
        val digest = MessageDigest.getInstance("SHA-256")
        var bytes = 0L
        files.forEach {
            bytes += it.length()
            digest.update("${it.name}\u0000${it.length()}\u0000${it.lastModified()}\n".toByteArray(Charsets.UTF_8))
        }
        return Snapshot(files.size, bytes, digest.digest().joinToString("") { "%02x".format(it) })
    }
    /** Called at runtime startup. Live receives hold the read lock until their file is committed. */
    fun discardAbandonedParts() {
        val lock = access.writeLock()
        if (!lock.tryLock()) return
        try {
            val dir = root()
            if (!dir.exists()) return
            val partName = Regex("""\.[A-Za-z0-9_.:-]{1,48}\.part""")
            for (file in dir.listFiles() ?: throw IOException("cannot list received files")) {
                if (partName.matches(file.name) && file.isFile && file.canonicalFile == file.absoluteFile) {
                    if (!file.delete()) throw IOException("cannot remove abandoned partial file")
                }
            }
        } finally { lock.unlock() }
    }

    fun snapshot(): Snapshot {
        val lock = access.readLock(); lock.lock()
        try { return snapshot(files()) } finally { lock.unlock() }
    }
    fun delete(expectedToken: String): Deletion {
        val lock = access.writeLock()
        check(lock.tryLock()) { "RECEIVED_FILES_BUSY" }
        try {
            val targets = files()
            check(snapshot(targets).token == expectedToken) { "RECEIVED_FILES_CHANGED" }
            var count = 0; var bytes = 0L; var failed = 0
            for (file in targets) {
                val size = file.length()
                if (remove(file)) { count++; bytes += size } else failed++
            }
            return Deletion(count, bytes, failed)
        } finally { lock.unlock() }
    }
    /** Never interpret sender-owned/document-provider paths as deleted received files. */
    fun missing(paths: List<String>): List<String> {
        val lock = access.readLock(); lock.lock()
        try {
            val dir = root()
            return paths.distinct().filter { path ->
                val file = File(path).absoluteFile
                file.parentFile?.canonicalFile == dir && !file.name.startsWith(".") &&
                    file.canonicalFile == File(dir, file.name) && !file.exists()
            }
        } finally { lock.unlock() }
    }
}

/** Successful return means both the file and its inbox entry exist. */
internal fun commitReceivedFile(part: File, target: File, persist: () -> Unit) {
    if (target.exists() || !part.renameTo(target)) throw IOException("cannot finalize received file")
    try {
        persist()
    } catch (e: Exception) {
        if (!target.delete()) e.addSuppressed(IOException("cannot roll back received file"))
        throw e
    }
}
