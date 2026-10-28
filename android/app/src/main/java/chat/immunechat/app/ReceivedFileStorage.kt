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
