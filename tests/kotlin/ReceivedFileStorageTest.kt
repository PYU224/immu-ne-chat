package chat.immunechat.app

import java.io.File
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import kotlin.concurrent.thread

fun main() {
    val temp = Files.createTempDirectory("received-storage-test").toFile()
    try {
        val root = File(temp, "received").also { it.mkdir() }
        val first = File(root, "first.jpg").also { it.writeBytes(ByteArray(42)) }
        val second = File(root, "second.pdf").also { it.writeBytes(ByteArray(17)) }
        val part = File(root, ".active.part").also { it.writeText("partial") }
        val source = File(temp, "original.jpg").also { it.writeText("keep") }
        val linked = runCatching { Files.createSymbolicLink(File(root, "linked.jpg").toPath(), source.toPath()) }.isSuccess
        File(root, "subdir").mkdir()
        val storage = ReceivedFileStorage(root)
        val initial = storage.snapshot()
        check(initial.count == 2 && initial.bytes == 59L)
        val third = File(root, "new.jpg").also { it.writeText("new") }
        check(runCatching { storage.delete(initial.token) }.exceptionOrNull()?.message == "RECEIVED_FILES_CHANGED")
        check(first.exists() && third.exists())
        val draft = File(root, ".test.part")
        val target = File(root, "delivered.jpg")
        draft.writeText("verified")
        check(runCatching { commitReceivedFile(draft, target) { error("inbox full") } }.isFailure)
        check(!target.exists())
        draft.writeText("original")
        commitReceivedFile(draft, target) { check(target.readText() == "original") }
        draft.writeText("duplicate")
        check(runCatching { commitReceivedFile(draft, target) {} }.isFailure)
        check(target.readText() == "original")
        check(target.delete())
        val entered = CountDownLatch(1); val finish = CountDownLatch(1)
        val receiver = thread {
            ReceivedFileStorage.beginReceive().use { entered.countDown(); finish.await() }
        }
        entered.await()
        try {
            storage.discardAbandonedParts()
            check(part.exists() && draft.exists())
            check(runCatching { storage.delete(storage.snapshot().token) }.exceptionOrNull()?.message == "RECEIVED_FILES_BUSY")
        } finally { finish.countDown(); receiver.join() }
        val withFailure = ReceivedFileStorage(root) { file -> if (file.name == "second.pdf") false else file.delete() }
        val result = withFailure.delete(storage.snapshot().token)
        check(result.count == 2 && result.bytes == 45L && result.failed == 1)
        check(source.exists() && part.exists() && second.exists())
        check(storage.snapshot().count == 1 && storage.snapshot().bytes == 17L)
        check(storage.missing(listOf(first.path, source.path, "/outside/missing", *(if (linked) arrayOf(File(root,"linked.jpg").path) else emptyArray()))) == listOf(first.path))
        val done = storage.delete(storage.snapshot().token)
        check(done.count == 1 && done.bytes == 17L && done.failed == 0)
        check(storage.snapshot().count == 0)
        check(storage.delete(storage.snapshot().token).count == 0)
        val unrelated = File(root, ".keep").also { it.writeText("keep") }
        storage.discardAbandonedParts()
        check(!part.exists() && !draft.exists() && unrelated.exists() && source.exists())
        println("PASS received storage: exact snapshot, transfer exclusion, partial failure, symlink/source/partial safety, idempotence")
    } finally { temp.deleteRecursively() }
}
