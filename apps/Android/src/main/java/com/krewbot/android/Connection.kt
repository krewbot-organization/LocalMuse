package com.krewbot.android

import android.os.Handler
import android.os.Looper
import java.io.IOException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

// LAN certificates are self-signed. Bind this client to the exact DER fingerprint in the QR.
internal class Pinned(private val pin: String) : X509TrustManager {
    override fun getAcceptedIssuers() = emptyArray<X509Certificate>()
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) =
        throw CertificateException()
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
        val hash = MessageDigest.getInstance("SHA-256").digest(chain.first().encoded)
        if (hash.joinToString("") { "%02x".format(it) } != pin) throw CertificateException()
    }
}

private fun client(url: HttpUrl, pin: String): OkHttpClient {
    val builder = OkHttpClient.Builder().followRedirects(false).retryOnConnectionFailure(false)
        .connectTimeout(5, TimeUnit.SECONDS).pingInterval(20, TimeUnit.SECONDS)
    if (!url.host.endsWith(".ts.net")) {
        val trust = Pinned(pin)
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        builder.sslSocketFactory(tls.socketFactory, trust).hostnameVerifier { host, _ -> host == url.host }
    }
    return builder.build()
}

class Connection(
    private val data: JSONObject,
    private val paired: (JSONObject) -> Unit,
    private val ready: (JSONObject) -> Unit,
    private val event: (JSONObject) -> Unit,
    /** Reaches a private server, and keeps the new pass each connection to one brings. */
    private val relay: RelayClient? = null,
    private val renewed: (String) -> Unit = {},
    /** Nobody asked for this connection: it follows one that dropped. */
    private val automatic: Boolean = false,
    private val error: (String) -> Unit
) {
    private val route = data.optJSONObject("relay")
    private val server by lazy { Server.read(data) }
    private val main = Handler(Looper.getMainLooper())
    private var socket: WebSocket? = null
    private var exchange: Call? = null
    private var session: RelaySession? = null
    private val opening = MainScope()
    /** Why a private server's connection ended. */
    var relayError: RelayError? = null
        private set
    var closed = false
        private set
    private var serial = 0
    private class Reply(val success: (JSONObject) -> Unit, val failure: (String) -> Unit)
    private val pending = mutableMapOf<Int, Reply>()

    private val exports=mutableSetOf<Transfer>()
    private val exportCompletion=Handler(Looper.getMainLooper())

    fun close() {
        exports.forEach { it.cancel() }
        exports.clear()
        closed = true
        main.removeCallbacksAndMessages(null)
        exchange?.cancel()
        socket?.cancel()
        opening.cancel()
        session?.end()
        pending.clear()
    }

    private fun dispatch(block: () -> Unit) {
        main.post {
            if (!closed) runCatching(block).onFailure { fail("Unexpected response. Reconnect to try again.") }
        }
    }

    private fun fail(reason: String) {
        close()
        error(reason)
    }

    private fun received(message: JSONObject) {
        if (message.optString("t") == "sleeping") fail("Your Mac is asleep")
        else if (message.optString("method") == "event") event(message.getJSONObject("params"))
        else pending.remove(message.getInt("id"))?.let { receive ->
            if (message.has("error")) receive.failure(message.getJSONObject("error").getString("message"))
            else receive.success(message.getJSONObject("result"))
        }
    }

    private fun relayFailed(e: RelayError) {
        relayError = e
        fail(e.message.orEmpty())
    }

    private fun openRelay(saved: JSONObject) {
        val client = relay ?: return fail("This copy of KrewBot can't reach a private server.")
        opening.launch {
            try {
                val pass = saved.getString("pass")
                session = client.connect(RelayRoute.read(saved), { Admission.pass(pass) }, relayHello(android.os.Build.MODEL.take(64)), automatic,
                    message = { text -> JSONObject(text).let { dispatch { received(it) } } }, ended = { dispatch { relayFailed(it) } })
                renewed(session!!.pass)
                call("server.info") { if (it.getString("serverId") == data.getString("serverId")) ready(it) else fail("Wrong server") }
            } catch (e: CancellationException) { throw e }
            catch (e: Exception) { relayFailed(e as? RelayError ?: RelayError("closed")) }
        }
    }

    fun open(index: Int = 0) {
        if (route != null) return openRelay(route)
        if (index >= server.addresses.size) return fail("Can't reach KrewBot. Check Wi-Fi or Tailscale.")
        val base = server.addresses[index]
        val builder = Request.Builder().url(base)
        val http = client(builder.build().url, server.pin)
        if (data.has("token")) {
            val request = builder.url("$base/ws").header("Authorization", "Bearer " + data.getString("token")).build()
            socket = http.newWebSocket(request, object : WebSocketListener() {
                private var started = false
                override fun onOpen(webSocket: WebSocket, response: Response) = dispatch {
                    started = true
                    transport = http
                    address = base
                    call("server.info") {
                        if (it.getString("serverId") == server.id) ready(it) else fail("Wrong server")
                    }
                }
                override fun onMessage(webSocket: WebSocket, text: String) = dispatch {
                    received(JSONObject(text))
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = dispatch {
                    fail("Server closed the connection.")
                }
                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) = dispatch {
                    if (started) fail("Disconnected. Check recent actions before retrying.")
                    else if (response?.code == 401) fail("Device removed. Pair again.")
                    else open(index + 1)
                }
            })
            return
        }
        val payload = obj("platform" to "android", "name" to android.os.Build.MODEL, "code" to data.getString("code"))
        val post = builder.url("$base/pair").post(payload.toString().toRequestBody("application/json".toMediaType())).build()
        exchange = http.newCall(post).also { call ->
            call.enqueue(object : Callback {
                override fun onFailure(call: Call, e: IOException) = dispatch { open(index + 1) }
                override fun onResponse(call: Call, response: Response) {
                    val body = runCatching { response.use { it.body?.string() } }.getOrNull()
                    dispatch {
                        if (!response.isSuccessful || body == null) fail("Pairing failed. Get a fresh code on your Mac.")
                        else {
                            val result = JSONObject(body)
                            require(result.getString("serverId") == server.id)
                            val saved = obj("v" to 1, "serverId" to server.id, "addresses" to data.getJSONArray("addresses"),
                                "fingerprint" to server.pin, "token" to result.getString("token"))
                            result.optJSONObject("device")?.let { device ->
                                saved.put("deviceId",device.optString("id"))
                                saved.put("guest", device.optString("role") == "guest" || device.optBoolean("shared"))
                            }
                            paired(saved)
                        }
                    }
                }
            })
        }
    }

    fun call(method: String, params: JSONObject = obj(), failure: (String) -> Unit = error, receive: (JSONObject) -> Unit = {}) {
        val id = ++serial
        pending[id] = Reply(receive, failure)
        val text = request(id, method, params).toString()
        val open = session
        if (open != null) open.send(text) else if (socket?.send(text) != true) return fail("Connection lost.")
        main.postDelayed({ if (pending.containsKey(id)) fail("No response. Check recent actions before retrying.") }, 30000)
    }

    private lateinit var transport: OkHttpClient
    private lateinit var address: String
    private val workers = java.util.concurrent.Executors.newCachedThreadPool()
    private fun transfer(block: () -> Unit) {
        workers.execute {
            runCatching(block).onFailure { dispatch { error("File transfer failed. Check access and file size.") } }
        }
    }

    private fun authenticated(url: String) = Request.Builder().url(url)
        .header("Authorization", "Bearer " + data.getString("token"))

    /** One download, by HTTP on the home network or on the private server's channel. It can be cancelled from another thread. */
    private inner class Transfer(private val id: String, private val systemFile: Boolean) {
        private val call = if (route != null) null else
            transport.newCall(authenticated("$address/${if (systemFile) "files" else "library"}/" + android.net.Uri.encode(id)).build())

        fun cancel() { call?.cancel() } // a private server's ends with its session

        fun <T> read(use: (java.io.InputStream) -> T): T {
            if (call == null) return checkNotNull(session).download(if (systemFile) "file" else "library", id, use)
            return call.execute().use { response ->
                check(response.isSuccessful)
                use(checkNotNull(response.body).byteStream())
            }
        }
    }

    /** All of it, or a failure when it's longer than `most`. */
    private fun java.io.InputStream.readUpTo(most: Int): ByteArray {
        val bytes = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(16384)
        while (true) {
            val count = read(buffer)
            if (count < 0) return bytes.toByteArray()
            require(bytes.size() + count <= most)
            bytes.write(buffer, 0, count)
        }
    }

    fun thumbnail(id: String, done: (android.graphics.Bitmap) -> Unit) = transfer {
        // Optional previews fail locally. The original remains available for download.
        val bitmap = runCatching {
            Transfer(id, false).read { it.readUpTo(8 * 1024 * 1024) }.let { bytes ->
                val opts = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
                val edge = maxOf(opts.outWidth, opts.outHeight)
                check(edge in 1..32768)
                opts.inJustDecodeBounds = false
                opts.inSampleSize = 1
                while (edge / opts.inSampleSize > 768) opts.inSampleSize *= 2
                android.graphics.BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
            }
        }.getOrNull()
        if (bitmap != null) dispatch { done(bitmap) }
    }

    fun preview(id: String, done: (String) -> Unit) = transfer {
        val text = String(Transfer(id, false).read { it.readUpTo(512 * 1024) }, Charsets.UTF_8)
        dispatch { done(text) }
    }

    // Stage only a user-selected file in app-private cache. The chooser receives
    // a read-only grant for one URI, never the server URL or credentials.
    fun exportSystemFile(path:String, target:java.io.File, finish:(Boolean)->Unit) {
        val export=Transfer(path,true)
        exports.add(export)
        workers.execute {
            val ok=runCatching { export.read { body -> target.outputStream().use { body.copyTo(it) } } }.isSuccess
            // Connection shutdown clears normal callbacks. Always clean up undelivered files.
            exportCompletion.post {
                exports.remove(export)
                if(closed || !ok) {
                    target.delete()
                    target.parentFile?.delete()
                }
                if(!closed) finish(ok)
            }
        }
    }

    fun download(id: String, resolver: android.content.ContentResolver, uri: android.net.Uri, systemFile:Boolean=false) = transfer {
        Transfer(id, systemFile).read { body ->
            checkNotNull(resolver.openOutputStream(uri)).use { output -> body.copyTo(output) }
        }
    }

    fun upload(resolver: android.content.ContentResolver, uri: android.net.Uri, done: (String) -> Unit) = transfer {
        val name = resolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { if (it.moveToFirst()) it.getString(0) else null } ?: "attachment"
        val bytes = checkNotNull(resolver.openInputStream(uri)).use { it.readUpTo(25 * 1024 * 1024) }
        val mime = resolver.getType(uri) ?: "application/octet-stream"
        if (route != null) {
            val id = checkNotNull(session).upload(name, mime, bytes)
            return@transfer dispatch { done(id) }
        }
        val request = authenticated("$address/attachments").header("x-filename", android.net.Uri.encode(name))
            .post(bytes.toRequestBody(mime.toMediaType())).build()
        transport.newCall(request).execute().use { result ->
            check(result.isSuccessful)
            val id = JSONObject(checkNotNull(result.body).string()).getJSONObject("attachment").getString("id")
            dispatch { done(id) }
        }
    }
}
