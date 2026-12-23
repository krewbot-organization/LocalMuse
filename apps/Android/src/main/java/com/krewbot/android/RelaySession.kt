package com.krewbot.android

import java.io.IOException
import java.io.InputStream
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

/** A WebRTC data channel. */
internal interface Channel {
    interface Listener {
        fun opened()
        fun message(bytes: ByteArray)
        fun closed()
    }
    /** Set before anything arrives, on the thread that hands the channel over. */
    var listener: Listener?
    fun send(text: String): Boolean
    fun send(bytes: ByteArray): Boolean
    /** Bytes given to send that haven't gone out. */
    val waiting: Long
    fun close()
}

/** A WebRTC connection the other side offers. */
internal interface Peer {
    interface Events {
        /** Our answer, ready to send. Candidates come after it. */
        fun answer(sdp: String)
        fun candidate(candidate: String, mid: String)
        fun channel(channel: Channel)
        /** False while the other side is out of reach. It may come back. */
        fun reachable(yes: Boolean)
        fun failed(reason: String)
    }
    fun offer(sdp: String)
    fun candidate(candidate: String, mid: String)
    fun open(label: String): Channel
    fun close()
}

internal fun interface PeerFactory {
    /** `iceServers`: the relay's `[{urls, username?, credential?}]`. */
    fun create(iceServers: List<IceServer>, events: Peer.Events): Peer
}

internal class IceServer(val urls: List<String>, val username: String, val credential: String) {
    companion object {
        fun list(message: JSONObject): List<IceServer> {
            val servers = message.optJSONArray("iceServers") ?: return emptyList()
            return (0 until servers.length()).mapNotNull { servers.optJSONObject(it) }.map { server ->
                val urls = server.optJSONArray("urls")?.let { all -> List(all.length()) { all.optString(it) } } ?: listOf(server.optString("urls"))
                IceServer(urls.filter { url -> listOf("stun:", "turn:", "turns:").any { url.startsWith(it) } },
                    server.optString("username"), server.optString("credential"))
            }.filter { it.urls.isNotEmpty() }
        }
    }
}

/** The certificate fingerprints a session description declares, as "sha-256 AB:CD". */
internal fun fingerprints(sdp: String): List<String> = sdp.lines().map { it.trim() }
    .filter { it.startsWith("a=fingerprint:", ignoreCase = true) }.map { normalizedFingerprint(it.substring("a=fingerprint:".length)) }

internal fun normalizedFingerprint(value: String): String {
    val parts = value.trim().split(Regex("[ \t]+"))
    return if (parts.size < 2) value.trim().lowercase() else parts[0].lowercase() + " " + parts[1].uppercase()
}

/**
 * One session with an assistant: the relay's introduction, the assistant's signed offer, the hello, then the channel.
 *
 * The offer must be signed by the assistant's own key, for this phone, over the one certificate fingerprint it declares.
 * WebRTC refuses a peer with any other certificate. So nobody in between, the relay included, can be the other end.
 *
 * Everything runs on the session's one thread, so nothing here needs a lock.
 */
internal class RelaySession(
    private val sockets: WebSocket.Factory,
    private val peers: PeerFactory,
    private val key: DeviceKey,
    private val route: RelayRoute,
    private val admission: Admission,
    private val hello: JSONObject,
    private val turn: Boolean,
    private val attest: String,
    private val message: (String) -> Unit,
    private val ended: (RelayError) -> Unit,
    private val now: () -> Long = System::currentTimeMillis
) {
    private val thread = ScheduledThreadPoolExecutor(1, { Thread(it, "krewbot-relay").apply { isDaemon = true } },
        ThreadPoolExecutor.DiscardPolicy()).apply { removeOnCancelPolicy = true }
    private var deadline: ScheduledFuture<*>? = null
    private var opened: ((Result<RelaySession>) -> Unit)? = null
    private var socket: WebSocket? = null
    private var peer: Peer? = null
    private var channel: Channel? = null
    private var session = ""
    private var early = mutableListOf<JSONObject>()
    private var withoutTurn = ""
    private var introduced = false
    private var greeted = false
    private var over = false
    private val joiner = Joiner()
    private var sentBig = 0
    private var unreachableSince = 0L
    @Volatile private var heardAt = 0L
    private val files = mutableSetOf<FileTransfer>()
    private val fileTurns = Semaphore(MAX_FILES)

    /** Set once, when the assistant let this phone in. */
    @Volatile var pass = ""
        private set
    @Volatile var deviceId = ""
        private set

    // Not called `run`: inside the listeners below that would be Kotlin's own, on the caller's thread.
    private fun onThread(work: () -> Unit) {
        thread.execute { if (!over) try { work() } catch (_: Exception) { fail("closed") } }
    }

    fun open(result: (Result<RelaySession>) -> Unit) = onThread {
        opened = result
        deadline = thread.schedule({ onThread { if (pass.isEmpty()) fail("timed_out") } }, CONNECT_SECONDS, TimeUnit.SECONDS)
        val url = route.origin().newBuilder().addPathSegments("v1/device").addQueryParameter("aid", route.aid).build()
        socket = sockets.newWebSocket(Request.Builder().url(url).build(), object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) = onThread { fromRelay(JSONObject(text)) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = onThread {
                webSocket.close(1000, null)
                relayGone()
            }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = onThread { relayGone() }
        })
    }

    /** The relay leaves once it has introduced the two, and the channel goes on without it. */
    private fun relayGone() { if (!introduced && pass.isEmpty()) fail("closed") }

    private fun fromRelay(m: JSONObject) {
        when (m.optString("t")) {
            "challenge" -> {
                val proof = key.sign("lm-proof", obj("did" to key.did, "aid" to route.aid, "nonce" to m.getString("nonce"), "iat" to now() / 1000))
                val connect = obj("t" to "connect", "proof" to proof, "attest" to attest, admission.kind to admission.value)
                if (!turn) connect.put("turn", false)
                socket?.send(connect.toString())
            }
            "ice" -> if (peer == null) {
                withoutTurn = m.optString("turn")
                peer = peers.create(IceServer.list(m), events)
                early.forEach(::signal)
                early.clear()
            }
            "signal" -> m.optJSONObject("data")?.let { if (peer == null) early.add(it) else signal(it) }
            "connected" -> introduced = true
            // The relay has no say once the channel is up.
            "error" -> if (pass.isEmpty()) end(RelayError.from(m))
        }
    }

    private fun signal(data: JSONObject) {
        val peer = peer ?: return
        if (data.has("sdp")) {
            if (session.isNotEmpty()) return // one offer per session
            val sdp = data.getString("sdp")
            val claims = try { verifySigned("lm-dtls", data.optString("dtls"), now() / 1000, route.aid, route.jwk) } catch (_: SignedError) { return fail("not_bound") }
            // A second fingerprint would let someone in between slip in a certificate of their own.
            val declared = fingerprints(sdp).distinct().singleOrNull()
            if (claims.optString("aid") != route.aid || claims.optString("did") != key.did || claims.optString("session").isEmpty() ||
                declared == null || normalizedFingerprint(claims.optString("fp")) != declared) return fail("not_bound")
            session = claims.getString("session")
            peer.offer(sdp)
        } else if (data.has("candidate") && session.isNotEmpty()) {
            peer.candidate(data.getString("candidate").removePrefix("a="), data.optString("mid", "0"))
        }
    }

    private fun signalBack(data: JSONObject) { socket?.send(obj("t" to "signal", "data" to data).toString()) }

    private val events = object : Peer.Events {
        override fun answer(sdp: String) = onThread {
            val dtls = key.sign("lm-dtls", obj("aid" to route.aid, "did" to key.did, "session" to session, "fp" to fingerprints(sdp).first()))
            signalBack(obj("type" to "answer", "sdp" to sdp, "dtls" to dtls))
        }
        override fun candidate(candidate: String, mid: String) = onThread { signalBack(obj("candidate" to candidate, "mid" to mid)) }
        override fun reachable(yes: Boolean) = onThread { unreachableSince = if (yes) 0 else now() }
        override fun failed(reason: String) = onThread { fail(if (pass.isEmpty()) "no_path" else "closed") }
        override fun channel(channel: Channel) {
            // Kept first: a channel that is open already says so as soon as it has a listener.
            thread.execute {
                if (over || this@RelaySession.channel != null) channel.close() else this@RelaySession.channel = channel
            }
            channel.listener = object : Channel.Listener {
                override fun opened() = onThread { if (this@RelaySession.channel === channel) greet() }
                override fun message(bytes: ByteArray) = onThread { if (this@RelaySession.channel === channel) fromAssistant(String(bytes, Charsets.UTF_8)) }
                override fun closed() = onThread { if (this@RelaySession.channel === channel) fail("closed") }
            }
        }
    }

    private fun greet() {
        if (greeted) return
        greeted = true
        if (channel?.send(hello.toString()) != true) fail("closed")
    }

    private fun fromAssistant(text: String) {
        heardAt = now()
        if (text == PING) return
        val whole = joiner.push(text) ?: return
        if (pass.isNotEmpty()) return message(whole)
        val m = JSONObject(whole)
        if (m.optString("t") == "refused") return end(RelayError.from(m))
        if (m.optString("t") != "pass" || m.optString("deviceId").isEmpty() || m.optString("pass").isEmpty()) return fail("closed")
        deviceId = m.getString("deviceId")
        pass = m.getString("pass")
        deadline?.cancel(false)
        thread.scheduleWithFixedDelay({ onThread { pingOrLetGo() } }, PING_SECONDS, PING_SECONDS, TimeUnit.SECONDS)
        opened?.invoke(Result.success(this))
        opened = null
    }

    /** WebRTC can take half a minute to notice a peer that vanished. */
    private fun pingOrLetGo() {
        val silent = now() - heardAt > SILENT_MS
        val lost = unreachableSince > 0 && now() - unreachableSince > SILENT_MS
        if (silent || lost) return fail("closed")
        channel?.send(PING)
    }

    fun send(text: String) = onThread {
        for (piece in splitMessage(text, ++sentBig)) if (channel?.send(piece) != true) return@onThread fail("closed")
    }

    private fun fail(code: String) {
        // Without TURN a session that finds no path is the network's doing, or this app's own choice.
        val noPath = code == "no_path" || (code == "timed_out" && session.isNotEmpty())
        end(RelayError(when {
            noPath && withoutTurn == "skipped" -> "turn_skipped"
            noPath && withoutTurn in setOf("limited", "unavailable") -> "no_turn"
            code == "no_path" -> "closed"
            else -> code
        }))
    }

    private fun end(error: RelayError) {
        if (over) return
        over = true
        deadline?.cancel(false)
        files.toList().forEach { it.close() }
        runCatching { channel?.close() }
        runCatching { peer?.close() }
        socket?.close(1000, null)
        thread.shutdown()
        val waiting = opened
        opened = null
        if (waiting != null) waiting(Result.failure(error)) else if (pass.isNotEmpty()) ended(error)
    }

    /** Ends it from this side. */
    fun end() = onThread { end(RelayError("closed")) }

    // Files. Each transfer has a channel of its own (the server's relay/files.ts). These block, so call them on a worker thread.

    /** `op`: "library" or "file" (a system file). `use` reads the file's bytes as they come. */
    fun <T> download(op: String, id: String, use: (InputStream) -> T): T = transfer { file ->
        file.request(obj("op" to op, "id" to id))
        use(file.body(file.answer().getLong("size")))
    }

    /** The uploaded attachment's ID. */
    fun upload(name: String, mime: String, bytes: ByteArray): String = transfer { file ->
        file.request(obj("op" to "upload", "name" to name, "mime" to mime, "size" to bytes.size))
        file.send(bytes)
        file.answer().getJSONObject("attachment").getString("id")
    }

    private fun <T> transfer(work: (FileTransfer) -> T): T {
        fileTurns.acquire()
        try {
            val file = FileTransfer { heardAt = now() }
            // Added on the session's thread, which closes it if the session is over.
            thread.execute {
                if (over) return@execute file.close()
                files.add(file)
                try { file.start(peer!!.open("file")) } catch (_: Exception) { file.close() }
            }
            if (thread.isShutdown) file.close()
            try { return work(file) } finally {
                file.close()
                onThread { files.remove(file) }
            }
        } finally { fileTurns.release() }
    }

    internal companion object {
        const val PING = "ping"
        const val PING_SECONDS = 5L
        const val SILENT_MS = 15_000L
        const val CONNECT_SECONDS = 30L
        /** The server takes 4 at once on a session. */
        const val MAX_FILES = 3
    }
}

/** One file on its own channel: a JSON request and answer, and the file's bytes. Used by one worker thread. */
private class FileTransfer(private val heard: () -> Unit) {
    private val arrived = LinkedBlockingQueue<ByteArray>()
    private val open = java.util.concurrent.CountDownLatch(1)
    @Volatile private var channel: Channel? = null
    @Volatile private var closed = false

    /** On the session's thread. */
    fun start(channel: Channel) {
        // Kept first: the channel can open, and let the request go out, as soon as it has a listener.
        this.channel = channel
        channel.listener = object : Channel.Listener {
            override fun opened() = open.countDown()
            override fun message(bytes: ByteArray) {
                heard()
                arrived.add(bytes)
            }
            override fun closed() = finish()
        }
        if (closed) channel.close()
    }

    private fun finish() {
        closed = true
        open.countDown()
        arrived.add(END)
    }

    fun close() {
        finish()
        channel?.close()
    }

    fun request(message: JSONObject) {
        if (!open.await(OPEN_SECONDS, TimeUnit.SECONDS) || closed) throw IOException("The file channel didn't open")
        if (channel?.send(message.toString()) != true) throw IOException("The file channel closed")
    }

    /** Stops early when the server already answered: it refused the file. */
    fun send(bytes: ByteArray) {
        val channel = channel ?: throw IOException("The file channel closed")
        var at = 0
        while (at < bytes.size && arrived.isEmpty()) {
            var waited = 0L
            while (channel.waiting > HIGH_WATER && !closed) {
                Thread.sleep(10)
                waited += 10
                if (waited > IDLE_SECONDS * 1000) throw IOException("The upload stopped")
            }
            val end = minOf(at + CHUNK_BYTES, bytes.size)
            if (closed || !channel.send(bytes.copyOfRange(at, end))) throw IOException("The file channel closed")
            at = end
        }
    }

    private fun next(): ByteArray {
        val bytes = arrived.poll(IDLE_SECONDS, TimeUnit.SECONDS) ?: throw IOException("The file stopped")
        if (bytes === END) {
            arrived.add(END)
            throw IOException("The file channel closed")
        }
        return bytes
    }

    fun answer(): JSONObject {
        val answer = JSONObject(String(next(), Charsets.UTF_8))
        if (answer.has("error")) throw IOException("The server refused the file: ${answer.optInt("status")}")
        return answer
    }

    /** Exactly the bytes the server announced. A file cut short throws rather than looking complete. */
    fun body(size: Long) = object : InputStream() {
        private var left = size
        private var piece = ByteArray(0)
        private var at = 0
        override fun read(): Int = ByteArray(1).let { if (read(it, 0, 1) < 0) -1 else it[0].toInt() and 0xFF }
        override fun read(into: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            if (at == piece.size) {
                if (left == 0L) return -1
                do { piece = next() } while (piece.isEmpty())
                at = 0
                left -= piece.size
                if (left < 0) throw IOException("The file is longer than the server said")
            }
            val count = minOf(length, piece.size - at)
            piece.copyInto(into, offset, at, at + count)
            at += count
            return count
        }
    }

    private companion object {
        val END = ByteArray(0)
        const val CHUNK_BYTES = 64 * 1024
        const val HIGH_WATER = 1024 * 1024L
        const val OPEN_SECONDS = 15L
        const val IDLE_SECONDS = 60L
    }
}
