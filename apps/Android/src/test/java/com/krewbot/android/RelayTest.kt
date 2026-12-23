package com.krewbot.android

import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.*
import okhttp3.HttpUrl
import okhttp3.Request
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

private fun fixture(path: String) = JSONObject(RelayTest::class.java.getResource("/$path")!!.readText())
private const val PRINT = "sha-256 AB:CD:EF"
private const val OTHER_PRINT = "sha-256 11:22:33"
private fun sdp(vararg prints: String) = "v=0\r\n" + prints.joinToString("") { "a=fingerprint:$it\r\n" }
private fun plain(value: Any?): Any? = when (value) {
    is JSONObject -> value.keys().asSequence().associateWith { plain(value.get(it)) }
    is JSONArray -> List(value.length()) { plain(value.get(it)) }
    is Number -> value.toDouble()
    else -> value
}
private fun JSONObject.sameAs(other: JSONObject) = plain(this) == plain(other)
private fun <T> LinkedBlockingQueue<T>.next(): T = poll(5, TimeUnit.SECONDS) ?: throw AssertionError("Nothing came")

/** The assistant's end of a channel. */
private class FakeChannel : Channel {
    val sent = LinkedBlockingQueue<String>()
    val bytes = LinkedBlockingQueue<ByteArray>()
    @Volatile var closed = false
    /** Open before anyone listens, so it says so at once. */
    var openAlready = false
    override var listener: Channel.Listener? = null
        set(value) { field = value; if (openAlready) { value!!.opened(); Thread.sleep(50) } }
    override fun send(text: String): Boolean { sent.add(text); return !closed }
    override fun send(bytes: ByteArray): Boolean { this.bytes.add(bytes); return !closed }
    override val waiting = 0L
    override fun close() { closed = true }
    fun say(message: JSONObject) = listener!!.message(message.toString().toByteArray())
}

/** The relay and the assistant behind it. A test plays both. */
private class FakeRelay(val assistant: DeviceKey = softwareKey()) : WebSocket.Factory, PeerFactory {
    val received = LinkedBlockingQueue<JSONObject>()
    val offers = LinkedBlockingQueue<String>()
    val channels = LinkedBlockingQueue<FakeChannel>()
    val route = RelayRoute("https://relay.example", assistant.did, assistant.jwk)
    lateinit var listener: WebSocketListener
    lateinit var events: Peer.Events
    lateinit var request: Request
    var peers = 0
    @Volatile var peerClosed = false
    @Volatile var openAlready = false
    private val socket = object : WebSocket {
        override fun request() = request
        override fun queueSize() = 0L
        override fun send(text: String): Boolean { received.add(JSONObject(text)); return true }
        override fun send(bytes: ByteString) = false
        override fun close(code: Int, reason: String?) = true
        override fun cancel() {}
    }
    override fun newWebSocket(request: Request, listener: WebSocketListener): WebSocket {
        this.request = request
        this.listener = listener
        say(obj("t" to "challenge", "nonce" to "n1"))
        return socket
    }
    override fun create(iceServers: List<IceServer>, events: Peer.Events): Peer {
        peers++
        this.events = events
        return object : Peer {
            override fun offer(sdp: String) { offers.add(sdp); events.answer(sdp(PRINT)) }
            override fun candidate(candidate: String, mid: String) {}
            override fun open(label: String): Channel = FakeChannel().also { it.openAlready = openAlready; channels.add(it) }
            override fun close() { peerClosed = true }
        }
    }
    fun say(message: JSONObject) = listener.onMessage(socket, message.toString())
    fun ice(turn: String = "") = say(obj("t" to "ice", "turn" to turn, "iceServers" to JSONArray()))
    fun offer(did: String, signer: DeviceKey = assistant, print: String = PRINT, sdp: String = sdp(PRINT), kind: String = "lm-dtls", aid: String = assistant.did) =
        say(obj("t" to "signal", "data" to obj("type" to "offer", "sdp" to sdp,
            "dtls" to signer.sign(kind, obj("aid" to aid, "did" to did, "session" to "s1", "fp" to print)))))

    /** Lets the phone in, up to its pass. */
    fun admit(did: String): FakeChannel {
        received.next()
        ice()
        offer(did)
        offers.next()
        val channel = FakeChannel()
        events.channel(channel)
        channel.listener!!.opened()
        channel.sent.next()
        channel.say(obj("t" to "pass", "pass" to "pass-2", "deviceId" to "d1"))
        return channel
    }
}

class RelayTest {
    private val phone = softwareKey()
    private fun client(relay: FakeRelay, attestation: Attestation? = null) = RelayClient(relay, relay, { phone }, attestation, CoroutineScope(Dispatchers.Default))

    private class Attempt(val heard: LinkedBlockingQueue<String>, val ended: LinkedBlockingQueue<String>, val result: Deferred<Result<RelaySession>>)
    private fun CoroutineScope.attempt(relay: FakeRelay, automatic: Boolean = false, attestation: Attestation? = null, proof: JSONObject? = null): Attempt {
        val heard = LinkedBlockingQueue<String>()
        val ended = LinkedBlockingQueue<String>()
        return Attempt(heard, ended, async(Dispatchers.Default) {
            runCatching { client(relay, attestation).connect(relay.route, { Admission.pass("pass-1") }, relayHello("Pixel", proof), automatic,
                { heard.add(it) }, { ended.add(it.code) }) }
        })
    }
    private fun test(work: suspend CoroutineScope.() -> Unit) = runBlocking { withTimeout(20_000) { work(); coroutineContext.cancelChildren() } }
    private suspend fun Attempt.code() = (result.await().exceptionOrNull() as RelayError).code

    @Test fun signedObjectsAreCheckedAsTheRelayAndServerDo() {
        val cases = fixture("relay/signed.json").rows("cases")
        assertTrue(cases.size > 30)
        for (case in cases) {
            val how = case.getJSONObject("verify")
            val expect = case.getJSONObject("expect")
            val got = runCatching { verifySigned(case.getString("kind"), case.getString("jws"), how.getLong("now"),
                how.optString("id").ifBlank { null }, null, if (how.has("maxAgeSeconds")) how.getLong("maxAgeSeconds") else null) }
            if (expect.getBoolean("ok")) assertTrue(case.getString("name"), got.getOrThrow().sameAs(expect.getJSONObject("claims")))
            else assertEquals(case.getString("name"), expect.getString("error"), (got.exceptionOrNull() as? SignedError)?.code)
        }
    }

    @Test fun assistantNonceAndProofOfWorkMatchTheOtherSides() {
        val joins = fixture("cloud/google-join.json")
        val jwk = joins.getJSONObject("device").getJSONObject("publicJwk")
        val key = DeviceKey(object : java.security.PrivateKey {
            override fun getAlgorithm() = "EC"
            override fun getFormat() = null
            override fun getEncoded() = null
        }, p256(jwk.getString("x").fromBase64url(), jwk.getString("y").fromBase64url()))
        assertEquals(joins.getString("assistantNonce"), key.assistantNonce(joins.getJSONObject("assistant").getString("aid")))
        val nonce = Attestation.work("c", "d", 10)
        val hash = sha256("c:d:$nonce".toByteArray())
        assertTrue(hash[0].toInt() == 0 && hash[1].toInt() and 0xC0 == 0)
    }

    @Test fun bigMessagesAreCutBetweenCharactersAndJoinedInOrder() {
        val text = "aé漢😀".repeat(500)
        val pieces = splitMessage(text, 7, 100)
        assertTrue(pieces.size > 2 && pieces.all { it.startsWith("~7:") && "\uFFFD" !in it })
        val joiner = Joiner()
        assertEquals(text, pieces.map { joiner.push(it) }.last())
        assertEquals("{}", joiner.push("{}"))
        assertEquals(listOf("short"), splitMessage("short", 1))
        fun refused(vararg messages: String, most: Int = MAX_JOINED_BYTES) {
            val fresh = Joiner(most)
            assertTrue(messages.joinToString(), runCatching { messages.forEach { fresh.push(it) } }.isFailure)
        }
        refused("~1:1:2\na")
        refused("~1:0:2\na", "~1:0:2\na")
        refused("~1:0:2\na", "~2:1:2\nb")
        refused("~1:0:2\na", "{}")
        refused("~1:0:1\na")
        refused("~x")
        refused("~-1:0:2\na")
        refused("~1:0:2\n" + "a".repeat(2000), "~1:1:2\n" + "a".repeat(2000), most = 3000)
    }

    @Test fun connectsSaysHelloAndCarriesMessages() = test {
        val relay = FakeRelay()
        val proof = joinProof("google-token", listOf("a1"))
        val attempt = attempt(relay, proof = proof)
        val connect = withContext(Dispatchers.IO) { relay.received.next() }
        assertEquals("https://relay.example/v1/device?aid=${relay.assistant.did}", relay.request.url.toString())
        assertEquals("pass-1", connect.getString("pass"))
        assertEquals("", connect.getString("attest"))
        assertFalse(connect.has("turn"))
        val claims = verifySigned("lm-proof", connect.getString("proof"), System.currentTimeMillis() / 1000, phone.did, maxAge = 60)
        assertEquals("n1", claims.getString("nonce"))
        relay.ice()
        relay.offer(phone.did)
        val answer = withContext(Dispatchers.IO) { relay.received.next() }.getJSONObject("data")
        val bound = verifySigned("lm-dtls", answer.getString("dtls"), 0, phone.did)
        assertEquals(PRINT, bound.getString("fp"))
        assertEquals("s1", bound.getString("session"))
        val channel = FakeChannel()
        relay.events.channel(channel)
        channel.listener!!.opened()
        val hello = JSONObject(withContext(Dispatchers.IO) { channel.sent.next() })
        assertEquals("android", hello.getString("platform"))
        assertTrue(hello.getJSONObject("join").sameAs(proof))
        // The relay sees neither the Google token nor the approvals.
        assertFalse("google-token" in connect.toString() + answer)
        channel.say(obj("t" to "pass", "pass" to "pass-2", "deviceId" to "d1"))
        val session = attempt.result.await().getOrThrow()
        assertEquals("pass-2" to "d1", session.pass to session.deviceId)
        // The relay leaving, or saying anything more, doesn't end a session that is up.
        relay.say(obj("t" to "connected"))
        relay.listener.onClosing(relay.listener.let { relay.newSocketForClose() }, 1000, "connected")
        relay.say(obj("t" to "error", "code" to "unknown_device"))
        channel.listener!!.message("ping".toByteArray())
        val big = "x".repeat(PIECE_BYTES + 5)
        splitMessage(big, 3).forEach { channel.listener!!.message(it.toByteArray()) }
        assertEquals(big, withContext(Dispatchers.IO) { attempt.heard.next() })
        session.send(big)
        val joiner = Joiner()
        val pieces = List(2) { withContext(Dispatchers.IO) { channel.sent.next() } }
        assertEquals(big, pieces.map { joiner.push(it) }.last())
        channel.listener!!.closed()
        assertEquals("closed", withContext(Dispatchers.IO) { attempt.ended.next() })
        assertTrue(relay.peerClosed && channel.closed)
    }
    private fun FakeRelay.newSocketForClose(): WebSocket = object : WebSocket {
        override fun request() = request
        override fun queueSize() = 0L
        override fun send(text: String) = false
        override fun send(bytes: ByteString) = false
        override fun close(code: Int, reason: String?) = true
        override fun cancel() {}
    }

    @Test fun onlyThePinnedAssistantCanBeTheOtherEnd() = test {
        val stranger = softwareKey()
        val attacks = listOf<(FakeRelay) -> Unit>(
            { it.offer(phone.did, signer = stranger) }, // the relay's own key
            { it.offer(stranger.did) }, // an offer made for another phone
            { it.offer(phone.did, aid = stranger.did) },
            { it.offer(phone.did, sdp = sdp(OTHER_PRINT)) }, // another certificate
            { it.offer(phone.did, sdp = sdp(PRINT, OTHER_PRINT)) }, // a second certificate slipped in
            { it.offer(phone.did, sdp = sdp()) },
            { it.offer(phone.did, kind = "lm-proof") },
            { it.say(obj("t" to "signal", "data" to obj("type" to "offer", "sdp" to sdp(PRINT)))) }
        )
        for ((n, attack) in attacks.withIndex()) {
            val relay = FakeRelay()
            val attempt = attempt(relay)
            withContext(Dispatchers.IO) { relay.received.next() }
            relay.ice()
            attack(relay)
            assertEquals("attack $n", "not_bound", attempt.code())
            assertTrue(relay.offers.isEmpty() && relay.peerClosed)
        }
        // A route whose key isn't the assistant's never opens a socket.
        val relay = FakeRelay()
        val wrong = RelayRoute("https://relay.example", relay.assistant.did, stranger.jwk)
        val refused = runCatching { client(relay).connect(wrong, { Admission.pass("p") }, obj(), false, {}, {}) }.exceptionOrNull()
        assertEquals("bad_relay", (refused as RelayError).code)
        for (url in listOf("http://relay.example", "ws://10.0.2.2:1", "nonsense", "ftp://x"))
            assertEquals(url, "bad_relay", (runCatching { RelayRoute(url, "", obj()).origin() }.exceptionOrNull() as RelayError).code)
        assertEquals("https://relay.example/", RelayRoute("wss://relay.example/x?y", "", obj()).origin().toString())
    }

    @Test fun refusalsSayWhetherToTryAgain() = test {
        for ((message, expected) in listOf(
            obj("code" to "asleep") to "asleep",
            obj("code" to "asleep", "reason" to "monthly_limit", "resetsAt" to 1796083200) to "monthly_limit",
            obj("code" to "asleep", "reason" to "monthly_limit") to "asleep",
            obj("code" to "asleep", "reason" to "other") to "asleep",
            obj("code" to "unknown_device") to "unknown_device")) {
            val relay = FakeRelay()
            val attempt = attempt(relay)
            withContext(Dispatchers.IO) { relay.received.next() }
            relay.say(message.put("t", "error"))
            assertEquals(expected, attempt.code())
        }
        assertFalse(listOf("asleep", "timeout", "busy", "closed", "timed_out", "rate_limited", "something_new").any { RelayError(it).terminal })
        assertTrue(listOf("bad_pass", "unknown_device", "too_many_devices", "not_bound").all { RelayError(it).terminal })
        assertEquals("Monthly limit reached. Resets on Dec 1.", RelayError.from(obj("code" to "asleep", "reason" to "monthly_limit", "resetsAt" to 1796083200)).message)
    }

    @Test fun anAutomaticReconnectAsksForTurnOnlyWhenItNeedsIt() = test {
        val relay = FakeRelay()
        val attempt = attempt(relay, automatic = true)
        assertFalse(withContext(Dispatchers.IO) { relay.received.next() }.getBoolean("turn"))
        relay.ice("skipped")
        relay.offer(phone.did)
        withContext(Dispatchers.IO) { relay.offers.next(); relay.received.next() }
        relay.events.failed("connection")
        val second = withContext(Dispatchers.IO) { relay.received.next() }
        assertEquals("connect", second.getString("t"))
        assertFalse(second.has("turn"))
        relay.ice("limited")
        relay.offer(phone.did)
        withContext(Dispatchers.IO) { relay.offers.next() }
        relay.events.failed("connection")
        assertEquals("no_turn", attempt.code())
    }

    @Test fun filesHaveTheirOwnChannels() = test {
        val relay = FakeRelay()
        val attempt = attempt(relay)
        withContext(Dispatchers.IO) { relay.admit(phone.did) }
        val session = attempt.result.await().getOrThrow()
        suspend fun file() = withContext(Dispatchers.IO) { relay.channels.next() }.also { while (it.listener == null) delay(1); it.listener!!.opened() }

        val download = async(Dispatchers.IO) { session.download("library", "f1") { it.readBytes() } }
        var channel = file()
        assertTrue(JSONObject(withContext(Dispatchers.IO) { channel.sent.next() }).sameAs(obj("op" to "library", "id" to "f1")))
        channel.say(obj("ok" to true, "size" to 5, "mime" to "a/b", "name" to "f"))
        channel.listener!!.message("he".toByteArray())
        channel.listener!!.message("llo".toByteArray())
        assertEquals("hello", String(download.await()))
        while (!channel.closed) delay(1)

        val body = ByteArray(150_000) { it.toByte() }
        val upload = async(Dispatchers.IO) { session.upload("a.txt", "text/plain", body) }
        channel = file()
        assertEquals(150_000, JSONObject(withContext(Dispatchers.IO) { channel.sent.next() }).getInt("size"))
        val chunks = List(3) { withContext(Dispatchers.IO) { channel.bytes.next() } }
        assertArrayEquals(body, chunks.reduce { a, b -> a + b })
        channel.say(obj("ok" to true, "attachment" to obj("id" to "att1")))
        assertEquals("att1", upload.await())

        // A channel can be open before the transfer listens to it. The request still goes out.
        relay.openAlready = true
        val quick = async(Dispatchers.IO) { session.download("library", "f2") { it.readBytes() } }
        channel = withContext(Dispatchers.IO) { relay.channels.next() }
        withContext(Dispatchers.IO) { channel.sent.next() }
        channel.say(obj("ok" to true, "size" to 0))
        assertEquals(0, quick.await().size)
        relay.openAlready = false

        // Refused, cut short, longer than announced, and the session ending: each fails, none looks complete.
        for (bad in listOf<(FakeChannel) -> Unit>(
            { it.say(obj("error" to "Not found", "status" to 404)) },
            { it.say(obj("ok" to true, "size" to 5)); it.listener!!.message("he".toByteArray()); it.listener!!.closed() },
            { it.say(obj("ok" to true, "size" to 1)); it.listener!!.message("he".toByteArray()) },
            { it.say(obj("ok" to true, "size" to 5)); session.end() })) {
            val failing = async(Dispatchers.IO) { runCatching { session.download("file", "/x") { it.readBytes() } } }
            bad(file())
            assertTrue(failing.await().exceptionOrNull() is IOException)
        }
        assertTrue(withContext(Dispatchers.IO) { runCatching { session.download("file", "/x") { it.readBytes() } } }.isFailure)
    }

    @Test fun cancellingEndsTheAttempt() = test {
        val relay = FakeRelay()
        val attempt = attempt(relay)
        withContext(Dispatchers.IO) { relay.received.next() }
        relay.ice()
        relay.offer(phone.did)
        withContext(Dispatchers.IO) { relay.offers.next() }
        attempt.result.cancelAndJoin()
        while (!relay.peerClosed) delay(1)
        assertTrue(attempt.ended.isEmpty())
    }

    /** The relay's attestation routes. It checks what Google's token is over. */
    private inner class Checks(val refuse: ArrayDeque<String> = ArrayDeque()) : AccountPost {
        val bodies = mutableListOf<JSONObject>()
        var exp = System.currentTimeMillis() / 1000 + 90 * 86_400
        override suspend fun send(path: String, body: JSONObject): Pair<Int, JSONObject> {
            if (path == "v1/attest/challenge") return 200 to obj("challenge" to "c1", "bits" to 4)
            bodies.add(body)
            refuse.removeFirstOrNull()?.let { return 400 to obj("error" to it) }
            assertEquals("playintegrity", body.getString("kind"))
            val previous = body.optString("previous").ifBlank { null }
            val over = "lm-attest:c1:${phone.did}::" + (previous?.let { sha256(it.toByteArray()).base64url() } ?: "") + ":"
            assertEquals("google:" + sha256(over.toByteArray()).base64url(), body.getString("integrityToken"))
            assertEquals("attest", verifySigned("lm-proof", body.getString("proof"), System.currentTimeMillis() / 1000, phone.did, maxAge = 60).getString("aid"))
            return 200 to obj("attest" to phone.sign("lm-attest", obj("did" to phone.did, "exp" to exp)))
        }
    }

    @Test fun aRelayThatAsksForGooglesCheckGetsItOnce() = test {
        val checks = Checks()
        val attestation = Attestation(MemoryStore(), { "google:$it" }, { checks }, { it.host == "relay.example" })
        val relay = FakeRelay()
        val attempt = attempt(relay, attestation = attestation)
        assertEquals("", withContext(Dispatchers.IO) { relay.received.next() }.getString("attest"))
        relay.say(obj("t" to "error", "code" to "attest_required"))
        val again = withContext(Dispatchers.IO) { relay.received.next() }
        assertEquals(attestation.stored(relay.route.origin()), again.getString("attest"))
        // Still not enough: said, not asked in a circle.
        relay.say(obj("t" to "error", "code" to "attest_required"))
        assertEquals("attest_required", attempt.code())
        assertEquals(1, checks.bodies.size)
    }

    @Test fun googlesCheckIsRenewedRetriedAndRefused() = test {
        val origin = RelayRoute("https://relay.example", "", obj()).origin()
        val store = MemoryStore()
        val checks = Checks()
        var clock = System.currentTimeMillis()
        val attestation = Attestation(store, { "google:$it" }, { checks }, { it.host == "relay.example" }) { clock }
        suspend fun refused(code: String, at: HttpUrl = origin) =
            assertEquals(code, (runCatching { attestation.attest(at, phone) }.exceptionOrNull() as RelayError).code)
        attestation.attest(origin, phone)
        attestation.renewIfDue(origin, phone)
        assertEquals(1, checks.bodies.size)
        // Near its end it is renewed with the last one, and a relay that doesn't know that one gets a new one.
        clock += 65 * Attestation.DAY
        checks.refuse.add("bad_previous")
        runCatching { attestation.renewIfDue(origin, phone) }
        assertEquals(listOf(false, true, false), checks.bodies.map { it.has("previous") })
        // Another relay never gets Google's token.
        refused("relay_not_allowed", RelayRoute("https://evil.example", "", obj()).origin())
        assertEquals(3, checks.bodies.size)
        checks.refuse.addAll(listOf("bad_pow", "bad_pow"))
        refused("bad_pow")
        checks.refuse.add("device_banned")
        refused("device_banned")
        assertEquals("device_banned", attestation.blocked(origin))
        clock += 8 * Attestation.DAY
        assertNull(attestation.blocked(origin))
        checks.refuse.add("google_unavailable")
        refused("google_unavailable")
        assertEquals("google_unavailable", attestation.blocked(origin))
        clock += 6 * Attestation.MINUTE
        assertNull(attestation.blocked(origin))
    }
}
