package com.krewbot.android

import java.io.IOException
import java.security.KeyFactory
import java.security.KeyPairGenerator
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject

/** A software key in place of the Android Keystore's. */
fun softwareKey(): DeviceKey = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec("secp256r1"))
    generateKeyPair()
}.let { DeviceKey(it.private, it.public as ECPublicKey) }

/** A Google token as far as the app reads one. Its signature isn't Google's: FakeAccounts checks only what it lists. */
fun fakeGoogleToken(nonce: String, sub: String = "108234567890123456789"): String {
    fun part(value: JSONObject) = value.toString().toByteArray().base64url()
    return part(obj("alg" to "RS256")) + "." + part(obj("iss" to "https://accounts.google.com", "sub" to sub, "nonce" to nonce)) + ".c2ln"
}

class MemoryStore : AccountStore {
    var data: String? = null
    override fun read() = data?.let(::JSONObject)
    override fun write(data: JSONObject) { this.data = data.toString() }
    override fun delete() { data = null }
}

/**
 * The accounts service for one Google account (the cloud's PROTOCOL.md). It checks the nonce, every signature and
 * every approval chain the app sends, and encrypts secret results, so a test fails when the app gets one wrong.
 */
class FakeAccounts(var autoJoin: Boolean = true) : AccountPost {
    class Device(val did: String, val jwk: JSONObject, val name: String, val platform: String) {
        var chain: List<String>? = null
        var token = ""
    }

    val calls = mutableListOf<String>()
    val devices = linkedMapOf<String, Device>()
    val assistants = JSONArray()
    private var root = ""
    private var oh = ""
    private val asks = linkedMapOf<String, Device>()
    private val answers = mutableMapOf<String, CompletableDeferred<JSONObject>>()
    private val spent = mutableSetOf<String>()
    private var next = 0
    /** Refuses the next call to a path with this code. "offline" doesn't answer. */
    val refuse = mutableMapOf<String, String>()
    var renewed: String? = null
    var deleted = false
    /** The plans Stripe sells, or null as an older cloud. */
    var sellable: List<String>? = listOf("base", "plus", "pro")
    /** Checkout's sessions and their plans, those paid, and how often a paid one is asked for before its server is there. */
    val sessions = linkedMapOf<String, String>()
    val paid = mutableSetOf<String>()
    var placedAfter = 0

    /** The person pays on Stripe's page, which sends them back with this link. */
    fun pay(session: String = sessions.keys.last()): String {
        paid.add(session)
        return "krewbot://stripe?session=$session"
    }
    /** Stripe's webhook puts the server on the account by itself. */
    fun place(session: String = sessions.keys.last()) {
        if (assistants.length() == 0) assistants.put(obj("aid" to "bought", "place" to "hosted", "name" to "KrewBot", "size" to sessions.getValue(session),
            "subscription" to obj("store" to "stripe", "tier" to sessions.getValue(session), "state" to "active", "autoRenew" to true, "endsAt" to 1796342400L)))
    }

    private class Refused(val code: String) : Exception()
    private fun check(ok: Boolean, code: String) { if (!ok) throw Refused(code) }

    /** Another phone on the account, already signed in, that can answer this one's request. */
    fun approve(did: String, key: DeviceKey, chain: List<String>) {
        val (id, device) = asks.entries.first { it.value.did == did }
        val approval = key.sign("lm-approve", obj("oh" to oh, "did" to did, "name" to device.name, "platform" to device.platform, "by" to key.did))
        device.chain = chain + approval
        asks.remove(id)
        answers.getValue(id).complete(obj("approval" to approval, "chain" to JSONArray(chain)))
    }
    fun deny(did: String) {
        val id = asks.entries.first { it.value.did == did }.key
        asks.remove(id)
        answers.getValue(id).complete(obj("denied" to true))
    }
    fun waiting(did: String) = asks.values.any { it.did == did }

    override suspend fun send(path: String, body: JSONObject): Pair<Int, JSONObject> {
        calls.add(path.removePrefix("v1/account/"))
        delay(1)
        when (val code = refuse.remove(path.removePrefix("v1/account/"))) {
            null -> {}
            "offline" -> throw IOException("offline")
            else -> return 400 to obj("error" to code)
        }
        return try {
            val id = "request-${++next}"
            val result = answer(path.removePrefix("v1/account/"), body)
            200 to obj("request" to id, "result" to if (result.second) seal(result.first.toString(), id, body.getJSONObject("key")) else result.first)
        } catch (e: Refused) { 400 to obj("error" to e.code) }
    }

    /** The result, and whether it is a secret one. */
    private suspend fun answer(route: String, body: JSONObject): Pair<JSONObject, Boolean> {
        if (route == "google") return signIn(body) to true
        check(!deleted, "deleted")
        val me = devices.values.find { it.token == body.getString("token") } ?: throw Refused("signed_out")
        return when (route) {
            "status" -> status(me) to true
            "approvals/ask" -> {
                check(body.getJSONObject("device").getString("did") == me.did, "bad_approval")
                me.chain?.let { chain -> return obj("approval" to chain.last(), "chain" to JSONArray(chain.dropLast(1))) to false }
                val id = "ask-${++next}"
                asks[id] = me
                answers[id] = CompletableDeferred()
                if (autoJoin) grant(id, me)
                obj("id" to id) to false
            }
            "approvals/wait" -> answers.getValue(body.getString("id")).await() to false
            "approvals/answer" -> {
                val id = body.getString("id")
                val waiting = asks[id] ?: throw Refused("answered")
                check(me.chain != null, "not_approved")
                if (body.optBoolean("deny")) answers.getValue(id).complete(obj("denied" to true)) else {
                    val claims = verified(body.getString("approval"), "lm-approve", me)
                    check(claims.getString("by") == me.did && claims.getString("did") == waiting.did && claims.getString("oh") == oh &&
                        claims.getString("name") == waiting.name && claims.getString("platform") == waiting.platform, "bad_approval")
                    check(strings(body.getJSONArray("chain")) == me.chain, "bad_approval")
                    waiting.chain = me.chain!! + body.getString("approval")
                    answers.getValue(id).complete(obj("approval" to body.getString("approval"), "chain" to body.getJSONArray("chain")))
                }
                asks.remove(id)
                obj() to false
            }
            "devices/remove" -> {
                val claims = logged(body, "remove", me)
                check(me.chain != null, "not_approved")
                devices.remove(claims.getString("did")) ?: throw Refused("not_on_account")
                obj() to false
            }
            "sign-out" -> {
                check(logged(body, "remove", me).getString("did") == me.did, "bad_entry")
                devices.remove(me.did)
                obj() to false
            }
            "settings" -> {
                autoJoin = logged(body, "setting", me).getJSONObject("value").getBoolean("autoJoin")
                obj() to false
            }
            "cloud/checkout" -> {
                check(me.chain != null, "not_approved")
                check((0 until assistants.length()).none { assistants.getJSONObject(it).optJSONObject("subscription")?.optString("state") != "ended" }, "one_per_account")
                check(body.getString("tier") in sellable.orEmpty(), "unknown_tier")
                val session = "cs_test_${++next}"
                sessions[session] = body.getString("tier")
                obj("url" to "https://checkout.stripe.com/c/pay/$session") to true
            }
            "cloud/checkout/done" -> {
                val session = body.getString("session")
                check(session in sessions, "other_account")
                if (session !in paid || placedAfter-- > 0) return obj() to false
                place(session)
                obj("aid" to "bought") to false
            }
            "cloud/portal" -> {
                check((0 until assistants.length()).any { assistants.getJSONObject(it).optJSONObject("subscription")?.optString("store") == "stripe" }, "no_subscription")
                obj("url" to "https://billing.stripe.com/p/session/test") to true
            }
            "cloud/apply-tier" -> {
                val mine = (0 until assistants.length()).map(assistants::getJSONObject).find { it.getString("aid") == body.getString("aid") } ?: throw Refused("not_owner")
                val tier = mine.getJSONObject("subscription").getString("tier")
                check(mine.getString("size") != tier, "no_change")
                mine.put("size", tier)
                obj() to false
            }
            "delete" -> {
                identity(body, "delete", me.jwk)
                check(assistants.length() == 0 || assistants.getJSONObject(0).optJSONObject("subscription")?.optString("store") != "play", "subscription_active")
                deleted = true
                obj() to false
            }
            else -> throw Refused("bad_request")
        }
    }

    /** The cloud's own approval with automatic join on: a chain is links, whoever signed them. */
    private fun grant(id: String, device: Device) {
        val approval = "cloud.approval.${device.did}"
        device.chain = listOf(approval)
        asks.remove(id)
        answers.getValue(id).complete(obj("approval" to approval, "chain" to JSONArray()))
    }

    private fun signIn(body: JSONObject): JSONObject {
        val sent = body.getJSONObject("device")
        val jwk = sent.getJSONObject("jwk")
        val sub = identity(body, "sign-in", jwk)
        val did = sha256(publicKey(jwk).encoded).base64url()
        val first = root.isEmpty()
        if (first) { root = did; oh = googleAccountHash(sub); deleted = false }
        check(oh == googleAccountHash(sub), "wrong_account")
        val device = devices.getOrPut(did) { Device(did, jwk, sent.getString("name"), sent.getString("platform")) }
        if (did == root) device.chain = emptyList()
        device.token = "token-${++next}"
        val approved = device.chain != null
        return obj("token" to device.token, "code" to if (approved) "7Q4M-2XRT" else "", "email" to if (approved) "ann@example.com" else JSONObject.NULL,
            "emailPrivate" to false, "device" to obj("first" to first, "approved" to approved), "autoJoin" to autoJoin, "root" to root)
    }

    /** The token carries JOIN_NONCE of the device's key, its proof is that key's, and each token is taken once per purpose. */
    private fun identity(body: JSONObject, purpose: String, jwk: JSONObject): String {
        val token = body.getString("identityToken")
        val claims = unverifiedClaims(token)
        val key = publicKey(jwk)
        check(claims.getString("nonce") == sha256("krewbot-join".toByteArray() + key.encoded).base64url(), "bad_token")
        val proof = jws(body.getString("deviceProof"), "lm-devproof", key)
        check(proof.getString("purpose") == purpose && proof.getString("token") == sha256(token.toByteArray()).base64url(), "bad_proof")
        check(spent.add("$purpose:$token"), "bad_token")
        return claims.getString("sub")
    }

    private fun logged(body: JSONObject, op: String, me: Device): JSONObject {
        val claims = verified(body.getString("entry"), "lm-acctlog", me)
        check(claims.getString("op") == op && claims.getString("oh") == oh && strings(claims.getJSONArray("chain")) == me.chain.orEmpty(), "bad_entry")
        return claims
    }

    private fun status(me: Device): JSONObject {
        val approved = me.chain != null
        return obj("provider" to "google", "code" to if (approved) "7Q4M-2XRT" else "", "email" to if (approved) "ann@example.com" else JSONObject.NULL,
            "emailPrivate" to false, "autoJoin" to autoJoin, "status" to "active", "assistants" to assistants, "hosted" to JSONArray(),
            "devices" to JSONArray(devices.values.filter { it.chain != null }.mapIndexed { i, d ->
                if (approved) obj("did" to d.did, "name" to d.name, "platform" to d.platform, "approvedAt" to 1, "lastUsedAt" to 1)
                else obj("did" to "pending-${i + 1}", "name" to "Android phone", "platform" to d.platform, "approvedAt" to 0) }),
            "approvals" to JSONArray(if (!approved) emptyList() else asks.map { (id, d) ->
                obj("id" to id, "did" to d.did, "name" to d.name, "platform" to d.platform) })
        ).apply { sellable?.let { put("sellable", obj("stripe" to JSONArray(it))) } }.apply { renewed?.let { put("token", it); me.token = it; renewed = null } }
    }

    private fun strings(array: JSONArray) = List(array.length()) { array.getString(it) }
    private fun verified(jws: String, kind: String, signer: Device) = jws(jws, kind, publicKey(signer.jwk))

    private fun jws(jws: String, kind: String, key: ECPublicKey): JSONObject {
        val (header, payload, signature) = jws.split(".")
        val head = JSONObject(String(header.fromBase64url()))
        check(head.getString("alg") == "ES256" && head.getString("typ") == kind, "bad_proof")
        val raw = signature.fromBase64url()
        check(raw.size == 64, "bad_proof")
        val r = BigInteger(1, raw.copyOfRange(0, 32)).toByteArray()
        val s = BigInteger(1, raw.copyOfRange(32, 64)).toByteArray()
        val der = byteArrayOf(0x30, (r.size + s.size + 4).toByte(), 2, r.size.toByte()) + r + byteArrayOf(2, s.size.toByte()) + s
        check(Signature.getInstance("SHA256withECDSA").run { initVerify(key); update("$header.$payload".toByteArray()); verify(der) }, "bad_proof")
        return JSONObject(String(payload.fromBase64url()))
    }

    private fun publicKey(jwk: JSONObject): ECPublicKey {
        val curve = AlgorithmParameters.getInstance("EC").run {
            init(ECGenParameterSpec("secp256r1"))
            getParameterSpec(ECParameterSpec::class.java)
        }
        fun number(name: String) = BigInteger(1, jwk.getString(name).fromBase64url().also { check(it.size == 32, "bad_request") })
        return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(number("x"), number("y")), curve)) as ECPublicKey
    }

    private fun seal(text: String, id: String, to: JSONObject): String {
        val pair = KeyPairGenerator.getInstance("EC").run { initialize(ECGenParameterSpec("secp256r1")); generateKeyPair() }
        val mine = publicJwk(pair.public as ECPublicKey)
        val shared = KeyAgreement.getInstance("ECDH").run { init(pair.private); doPhase(publicKey(to), true); generateSecret() }
        fun hmac(key: ByteArray, data: ByteArray) = Mac.getInstance("HmacSHA256").run { init(SecretKeySpec(key, "HmacSHA256")); doFinal(data) }
        val key = hmac(hmac(ByteArray(32), shared), "krewbot-result:$id".toByteArray() + 1)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, ByteArray(12) { it.toByte() }))
            updateAAD(id.toByteArray())
        }
        val epk = byteArrayOf(4) + mine.getString("x").fromBase64url() + mine.getString("y").fromBase64url()
        return listOf(epk, cipher.iv, cipher.doFinal(text.toByteArray())).joinToString(".") { it.base64url() }
    }
}
