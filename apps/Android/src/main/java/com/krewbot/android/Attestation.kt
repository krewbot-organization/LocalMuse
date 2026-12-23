package com.krewbot.android

import android.content.Context
import com.google.android.play.core.integrity.IntegrityManagerFactory
import com.google.android.play.core.integrity.StandardIntegrityException
import com.google.android.play.core.integrity.StandardIntegrityManager.PrepareIntegrityTokenRequest
import com.google.android.play.core.integrity.StandardIntegrityManager.StandardIntegrityToken
import com.google.android.play.core.integrity.StandardIntegrityManager.StandardIntegrityTokenProvider
import com.google.android.play.core.integrity.StandardIntegrityManager.StandardIntegrityTokenRequest
import com.google.android.play.core.integrity.model.StandardIntegrityErrorCode
import java.io.IOException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl
import org.json.JSONObject

// The relay serves only phones Google vouches for (its PROTOCOL.md "Device attestation", kind "playintegrity"), as
// Relay/DeviceAttestation.swift does with Apple. The relay's answer, an `lm-attest`, lasts 90 days and goes with
// every connection. Nothing is shown unless it can't be done.

/** Google's statement that this is a real phone running KrewBot's app, over `requestHash`. */
fun interface IntegrityTokens { suspend fun token(requestHash: String): String }

/** `project`: the number of the Google Cloud project whose service account the relay asks Google with. */
class PlayIntegrity(context: Context, private val project: Long) : IntegrityTokens {
    private val manager = IntegrityManagerFactory.createStandard(context.applicationContext)

    private suspend fun <T> com.google.android.gms.tasks.Task<T>.result(): T = suspendCancellableCoroutine { waiting ->
        addOnSuccessListener { waiting.resume(it) }
        addOnFailureListener { waiting.resumeWithException(if ((it as? StandardIntegrityException)?.errorCode in NEVER) RelayError("attest_unsupported") else it) }
    }

    override suspend fun token(requestHash: String): String {
        // Made afresh each time: it is asked for about every two months.
        val provider: StandardIntegrityTokenProvider =
            manager.prepareIntegrityToken(PrepareIntegrityTokenRequest.builder().setCloudProjectNumber(project).build()).result()
        val token: StandardIntegrityToken = provider.request(StandardIntegrityTokenRequest.builder().setRequestHash(requestHash).build()).result()
        return token.token()
    }

    private companion object {
        /** A phone without Google Play. */
        val NEVER = setOf(StandardIntegrityErrorCode.API_NOT_AVAILABLE, StandardIntegrityErrorCode.PLAY_STORE_NOT_FOUND,
            StandardIntegrityErrorCode.PLAY_SERVICES_NOT_FOUND)
    }
}

/** `post` reaches the relay at an origin. `trusted`: the relays that may have Google's tokens. */
class Attestation(
    private val store: AccountStore,
    private val tokens: IntegrityTokens,
    private val post: (HttpUrl) -> AccountPost,
    private val trusted: (HttpUrl) -> Boolean,
    private val now: () -> Long = System::currentTimeMillis
) {
    private val oneAtATime = Mutex()
    /** Google or the relay asked to wait: when to ask again, and why. Not kept over a restart. */
    private var later = 0L to ""

    private fun all(): JSONObject = runCatching { store.read() }.getOrNull() ?: obj()
    private fun name(origin: HttpUrl) = origin.toString()
    private fun entry(origin: HttpUrl) = all().optJSONObject(name(origin))
    @Synchronized private fun save(origin: HttpUrl, entry: JSONObject?) = store.write(all().apply { if (entry == null) remove(name(origin)) else put(name(origin), entry) })

    /** The `lm-attest` for this relay, or null. */
    fun stored(origin: HttpUrl): String? = entry(origin)?.optString("attest")?.ifBlank { null }

    /** Its end, or 0 without one. The relay checks it, this only plans the renewal. */
    private fun expires(origin: HttpUrl): Long = stored(origin)?.let { runCatching { unverifiedClaims(it).getLong("exp") * 1000 }.getOrNull() } ?: 0

    /** Why this relay isn't asked now. */
    suspend fun blocked(origin: HttpUrl): String? = withContext(Dispatchers.IO) {
        when {
            entry(origin)?.optBoolean("banned") == true && now() < entry(origin)!!.optLong("askAgain") -> "device_banned"
            now() < later.first && expires(origin) <= now() -> later.second
            else -> null
        }
    }

    /** A ban holds until support lifts it. The relay is asked again once a week. */
    suspend fun banned(origin: HttpUrl) = withContext(Dispatchers.IO) { save(origin, obj("banned" to true, "askAgain" to now() + 7 * DAY)) }

    suspend fun renewIfDue(origin: HttpUrl, key: DeviceKey) {
        val until = withContext(Dispatchers.IO) { expires(origin) }
        if (until == 0L || until - now() > 30 * DAY || now() < later.first) return
        // The one it has still works.
        try { attest(origin, key) } catch (e: CancellationException) { throw e } catch (_: Exception) {
            later = now() + DAY to "google_unavailable"
        }
    }

    suspend fun attest(origin: HttpUrl, key: DeviceKey) = oneAtATime.withLock {
        if (!trusted(origin)) throw RelayError("relay_not_allowed")
        val asked = mutableSetOf<String>()
        while (true) try { return@withLock once(origin, key) } catch (e: RelayError) {
            when (e.code) {
                // Each once: a slow answer, or a relay that no longer knows the last one it gave.
                "bad_pow" -> if (!asked.add(e.code)) throw e
                "bad_previous" -> if (!asked.add(e.code)) throw e else withContext(Dispatchers.IO) { save(origin, null) }
                "device_banned" -> { banned(origin); throw e }
                "google_unavailable" -> { later = now() + 5 * MINUTE to e.code; throw e }
                "identity_pool_full" -> { later = now() + 60 * MINUTE to e.code; throw e }
                else -> throw e
            }
        }
    }

    private suspend fun once(origin: HttpUrl, key: DeviceKey) {
        val relay = post(origin)
        val start = send(relay, "v1/attest/challenge", obj())
        val challenge = start.getString("challenge")
        val bits = start.optInt("bits")
        if (bits > MAX_WORK_BITS) throw RelayError("identity_pool_full")
        val previous = withContext(Dispatchers.IO) { stored(origin) }
        val body = obj("kind" to "playintegrity", "did" to key.did, "challenge" to challenge)
        if (bits > 0) body.put("pow", obj("nonce" to withContext(Dispatchers.Default) { work(challenge, key.did, bits) { ensureActive() } }))
        if (previous != null) body.put("previous", previous)
        val token = try { tokens.token(sha256(clientData(challenge, key.did, previous).toByteArray()).base64url()) }
            catch (e: CancellationException) { throw e } catch (e: RelayError) { throw e } catch (_: Exception) { throw RelayError("google_unavailable") }
        body.put("integrityToken", token)
        body.put("proof", withContext(Dispatchers.IO) {
            key.sign("lm-proof", obj("did" to key.did, "aid" to "attest", "nonce" to challenge, "iat" to now() / 1000))
        })
        val attest = send(relay, "v1/attest", body).optString("attest").ifBlank { throw RelayError("google_unavailable") }
        withContext(Dispatchers.IO) { save(origin, obj("attest" to attest)) }
    }

    private suspend fun send(relay: AccountPost, path: String, body: JSONObject): JSONObject {
        val (status, answer) = try { relay.send(path, body) } catch (_: IOException) { throw RelayError("timed_out") }
        if (status != 200) throw RelayError(answer.optString("error").ifBlank { "http_$status" })
        return answer
    }

    internal companion object {
        const val MINUTE = 60_000L
        const val DAY = 24 * 60 * MINUTE
        const val MAX_WORK_BITS = 24

        /** What Google's token is over: `lm-attest:<challenge>:<did>:<device check>:<previous>:<voucher>`, the first and last empty here. */
        fun clientData(challenge: String, did: String, previous: String?) =
            "lm-attest:$challenge:$did::${previous?.let { sha256(it.toByteArray()).base64url() }.orEmpty()}:"

        /** A nonce that makes the hash of `<challenge>:<did>:<nonce>` start with `bits` zero bits. */
        fun work(challenge: String, did: String, bits: Int, check: () -> Unit = {}): String {
            var n = 0L
            while (true) {
                if (n % 4096 == 0L) check()
                val nonce = n.toString(36)
                if (zeroBits(sha256("$challenge:$did:$nonce".toByteArray())) >= bits) return nonce
                n++
            }
        }

        private fun zeroBits(hash: ByteArray): Int {
            val byte = hash.indexOfFirst { it.toInt() != 0 }
            return if (byte < 0) hash.size * 8 else byte * 8 + Integer.numberOfLeadingZeros(hash[byte].toInt() and 0xFF) - 24
        }

        /** KrewBot's relays: production and staging, as the iPhone's PublishedBuild. */
        val RELAYS = setOf("localmuse-relay.threenineosevenllc.workers.dev", "krewbot-relay-staging.threenineosevenllc.workers.dev")
    }
}
