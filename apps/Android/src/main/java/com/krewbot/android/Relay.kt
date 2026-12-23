package com.krewbot.android

import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.WebSocket
import org.json.JSONArray
import org.json.JSONObject

// Reaching a private server through the relay: the phone's half of the relay's PROTOCOL.md "Device connect", as
// Relay/RelayClient.swift on the iPhone. The relay only introduces the two. It never sees what they say.

/** The relay's or the assistant's refusal (its `code`), or one of this app's own: closed, timed_out, not_bound, no_turn, bad_relay. */
class RelayError(val code: String, private val resetsAt: Long = 0) : Exception(relayMessage(code, resetsAt)) {
    /** Trying again won't help until the person does something. A slow wake must never look like this. */
    val terminal get() = code in setOf("bad_pass", "unknown_device", "bad_secret", "too_many_devices", "not_bound", "bad_relay",
        "unsupported_version", "device_banned", "assistant_banned", "attest_unsupported", "relay_not_allowed", "bad_attestation")
    /** This network needs the relay's help to connect, and none was to be had: try again slowly. */
    val slow get() = code in setOf("no_turn", "monthly_limit", "subscription_ended", "identity_pool_full")

    companion object {
        /** From the relay's `{t:"error", code, …}` or the assistant's `{t:"refused", code, …}`. */
        fun from(message: JSONObject): RelayError {
            val code = message.optString("code").ifBlank { "rejected" }
            if (code != "asleep") return RelayError(code)
            val resetsAt = message.optLong("resetsAt")
            return when (val reason = message.optString("reason")) {
                "monthly_limit" -> if (resetsAt > 0) RelayError(reason, resetsAt) else RelayError(code)
                "subscription_ended", "not_starting" -> RelayError(reason)
                else -> RelayError(code)
            }
        }
    }
}

// RelayError.errorDescription in RelayClient.swift, with Google's name for Apple's.
private fun relayMessage(code: String, resetsAt: Long) = when (code) {
    "asleep" -> "Your assistant is asleep and couldn't be woken."
    "resting" -> "Your assistant is resting. Try again in a minute."
    "bad_pass" -> "Your assistant didn't let this device in. Add it again."
    "unknown_device" -> "This device was removed from your assistant. Add it again."
    "timeout" -> "Your assistant didn't answer in time. Try again in a moment."
    "busy", "too_many" -> "Your assistant is busy. Try again in a moment."
    "rate_limited" -> "Too many tries for now. Try again in a minute."
    "unsupported_version" -> "Update KrewBot to keep using your assistant."
    "bad_proof" -> "Couldn't connect. Check that this phone's date and time are right."
    "unknown_assistant" -> "This assistant isn't available. Check your KrewBot account."
    "too_many_devices" -> "Your assistant has as many phones as it takes. Remove one on another device, then try again."
    "monthly_limit" -> "Monthly limit reached. Resets on " +
        SimpleDateFormat("MMM d", Locale.getDefault()).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date(resetsAt * 1000)) + "."
    "subscription_ended" -> "This assistant is paused: its owner's KrewBot Cloud subscription ended. Its data is kept."
    "not_starting" -> "Your assistant isn't starting. We've been told and are looking into it."
    "approval_needed" -> "Waiting for approval on your other devices."
    "not_fresh", "bad_token", "removed_key" -> "Sign in with Google again to add this assistant."
    "account_off", "wrong_account" -> "This assistant isn't on your KrewBot account any more."
    "log_unavailable" -> "Your assistant couldn't check your KrewBot account just now. Try again in a minute."
    "assistant_banned" -> "This assistant can't be reached through KrewBot."
    "device_banned" -> "This phone can't use private servers. If you think that's a mistake, write to info@krewbot.com."
    "attest_unsupported", "bad_attestation" ->
        "Google couldn't confirm this phone or this copy of KrewBot. A private server needs an official copy on a phone with Google Play services."
    "relay_not_allowed", "bad_relay" -> "This assistant's connection details aren't valid."
    "google_unavailable", "identity_pool_full" -> "This phone isn't set up to reach your assistant yet. KrewBot finishes setting it up by itself."
    "not_bound" -> "The connection wasn't from your assistant."
    "no_turn" -> "This network won't let your phone connect directly. Try another Wi-Fi or mobile data. KrewBot keeps trying."
    "timed_out" -> "Couldn't reach your assistant."
    "closed" -> "The connection dropped. Trying again…"
    else -> "Couldn't get through to your assistant. Try again in a moment."
}

/** Where an assistant is reached, and the key it must prove. The key came from the accounts service, not from the relay. */
class RelayRoute(val url: String, val aid: String, val jwk: JSONObject) {
    /** Saved with the assistant's pass, which the assistant renews on each connection. */
    fun json(pass: String) = obj("url" to url, "aid" to aid, "jwk" to jwk, "pass" to pass)

    /** The relay's HTTPS origin. Plain HTTP only reaches this phone itself, for tests. */
    fun origin(): HttpUrl {
        val base = url.trim().replaceFirst(Regex("^ws", RegexOption.IGNORE_CASE), "http").toHttpUrlOrNull()
        if (base == null || !(base.isHttps || base.host in setOf("localhost", "127.0.0.1"))) throw RelayError("bad_relay")
        return HttpUrl.Builder().scheme(base.scheme).host(base.host).port(base.port).build()
    }

    companion object {
        fun read(data: JSONObject) = RelayRoute(data.getString("url"), data.getString("aid"), data.getJSONObject("jwk"))
    }
}

/** How this phone is let in. The relay sees it. */
class Admission private constructor(val kind: String, val value: String) {
    companion object {
        fun pass(pass: String) = Admission("pass", pass)

        /** `tokenId` lets the gateway check that the phone is still on the account before it wakes the assistant. */
        fun join(key: DeviceKey, aid: String, oh: String, tokenId: String?, now: Long) = Admission("join",
            key.sign("lm-join", obj("aid" to aid, "did" to key.did, "oh" to oh, "iat" to now, "jti" to UUID.randomUUID().toString())
                .apply { if (tokenId != null) put("tok", tokenId) }))
    }
}

/** What the assistant is told inside the encrypted channel. `join` is this phone's sign-in, which the relay never sees. */
fun relayHello(name: String, join: JSONObject? = null) = obj("t" to "hello", "name" to name, "platform" to "android")
    .apply { if (join != null) put("join", join) }

/** `idToken` is Google's. An approved phone joins with its approvals alone. */
fun joinProof(idToken: String?, chain: List<String>) = obj("chain" to JSONArray(chain)).apply { if (idToken != null) put("idToken", idToken) }

/** Opens sessions with assistants. */
class RelayClient internal constructor(
    private val sockets: WebSocket.Factory,
    private val peers: PeerFactory,
    private val loadKey: () -> DeviceKey,
    private val attestation: Attestation?,
    private val background: CoroutineScope,
    private val now: () -> Long = System::currentTimeMillis
) {
    /**
     * Connects and says hello. `message` and `ended` are called on the session's own thread.
     * `automatic`: nobody asked for it, so it first tries without the relay's paid help (TURN).
     */
    internal suspend fun connect(route: RelayRoute, admission: suspend (DeviceKey) -> Admission, hello: JSONObject, automatic: Boolean = false,
                                 message: (String) -> Unit, ended: (RelayError) -> Unit): RelaySession {
        val origin = route.origin()
        val key = withContext(Dispatchers.IO) { loadKey() }
        val matches = try { keyId(route.jwk) == route.aid } catch (_: SignedError) { false }
        if (!matches) throw RelayError("bad_relay")
        suspend fun once(turn: Boolean): RelaySession {
            val attest = withContext(Dispatchers.IO) { attestation?.stored(origin).orEmpty() }
            val credential = withContext(Dispatchers.IO) { admission(key) }
            val session = RelaySession(sockets, peers, key, route, credential, hello, turn, attest, message, ended, now)
            // Cancelled while connecting, or just as it connected: nobody would end it.
            return try {
                suspendCancellableCoroutine { waiting ->
                    session.open { result -> result.fold({ waiting.resume(it) }, { waiting.resumeWithException(it) }) }
                }
            } catch (e: CancellationException) {
                session.end()
                throw e
            }
        }
        suspend fun attempt(turn: Boolean): RelaySession = try { once(turn) } catch (e: RelayError) {
            // Not checked by Google yet, or not for this relay's liking any more: once, then again.
            if (e.code == "device_banned") attestation?.banned(origin)
            if (e.code != "attest_required" || attestation == null) throw e
            attestation.attest(origin, key)
            once(turn)
        }
        attestation?.blocked(origin)?.let { throw RelayError(it) }
        val session = try { attempt(!automatic) } catch (e: RelayError) {
            if (e.code != "turn_skipped") throw e
            attempt(true)
        }
        if (attestation != null) background.launch { attestation.renewIfDue(origin, key) }
        return session
    }
}
