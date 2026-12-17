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
    private val error: (String) -> Unit
) {
    private val server = Server.read(data)
    private val main = Handler(Looper.getMainLooper())
    private var socket: WebSocket? = null
    private var exchange: Call? = null
    var closed = false
        private set
    private var serial = 0
    private val pending = mutableMapOf<Int, (JSONObject) -> Unit>()

    fun close() {
        closed = true
        main.removeCallbacksAndMessages(null)
        exchange?.cancel()
        socket?.cancel()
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

    fun open(index: Int = 0) {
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
                    call("server.info") {
                        if (it.getString("serverId") == server.id) ready(it) else fail("Wrong server")
                    }
                }
                override fun onMessage(webSocket: WebSocket, text: String) = dispatch {
                    val message = JSONObject(text)
                    if (message.optString("method") == "event") event(message.getJSONObject("params"))
                    else pending.remove(message.getInt("id"))?.let { receive ->
                        if (message.has("error")) error(message.getJSONObject("error").getString("message"))
                        else receive(message.getJSONObject("result"))
                    }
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
                            paired(saved)
                        }
                    }
                }
            })
        }
    }

    fun call(method: String, params: JSONObject = obj(), receive: (JSONObject) -> Unit = {}) {
        val id = ++serial
        pending[id] = receive
        if (socket?.send(request(id, method, params).toString()) != true) return fail("Connection lost.")
        main.postDelayed({ if (pending.containsKey(id)) fail("No response. Check recent actions before retrying.") }, 30000)
    }
}
