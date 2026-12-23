package com.krewbot.android

import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.Signature
import org.json.JSONObject

// Checking signed objects (the relay's PROTOCOL.md), with the same rules as the server, the relay and the iPhone
// (Relay/Signed.swift). protocol/fixtures/relay/signed.json holds all of them to the same answers.

class SignedError(val code: String) : Exception(code)

private const val MAX_SIGNED_LENGTH = 8192
private const val SKEW_SECONDS = 60

/** A public key's ID (`aid`, `did`): the hash of the key, encoded as SPKI. */
internal fun keyId(jwk: JSONObject): String = sha256(publicKey(jwk).encoded).base64url()

private fun publicKey(jwk: JSONObject) = try {
    require(jwk.getString("kty") == "EC" && jwk.getString("crv") == "P-256" && !jwk.has("d"))
    val (x, y) = listOf("x", "y").map { jwk.getString(it).fromBase64url().also { part -> require(part.size == 32) } }
    p256(x, y)
} catch (_: Exception) { throw SignedError("bad_signature") }

/** Java checks a DER signature. A JWS carries r and s as 32 bytes each. */
private fun derSignature(raw: ByteArray): ByteArray {
    val body = ByteArrayOutputStream()
    for (half in listOf(raw.copyOfRange(0, 32), raw.copyOfRange(32, 64))) {
        val number = BigInteger(1, half).toByteArray()
        body.write(2)
        body.write(number.size)
        body.write(number)
    }
    return byteArrayOf(0x30, body.size().toByte()) + body.toByteArray()
}

/**
 * The claims of `jws` when it is of this kind, signed by `key` (or its header's key), whose ID must be `id`, and in time.
 * `now` and `maxAge` are in seconds.
 */
internal fun verifySigned(kind: String, jws: String, now: Long, id: String? = null, key: JSONObject? = null, maxAge: Long? = null): JSONObject {
    fun require(ok: Boolean, code: String) { if (!ok) throw SignedError(code) }
    val parts = jws.split(".")
    require(jws.length <= MAX_SIGNED_LENGTH && parts.size == 3, "bad_signature")
    fun read(part: String, code: String) =
        try { JSONObject(String(part.fromBase64url(), Charsets.UTF_8)) } catch (_: Exception) { throw SignedError(code) }
    val header = read(parts[0], "bad_signature")
    require(header.optString("alg") == "ES256", "bad_signature")
    require(header.optString("typ") == kind, "wrong_kind")
    val jwk = key ?: header.optJSONObject("jwk") ?: throw SignedError("bad_signature")
    val public = publicKey(jwk)
    require(id == null || id == keyId(jwk), "wrong_key")
    val signed = try {
        val raw = parts[2].fromBase64url()
        raw.size == 64 && Signature.getInstance("SHA256withECDSA").run {
            initVerify(public)
            update("${parts[0]}.${parts[1]}".toByteArray())
            verify(derSignature(raw))
        }
    } catch (_: Exception) { false }
    require(signed, "bad_signature")
    val claims = read(parts[1], "bad_claims")
    fun time(name: String): Double? = if (!claims.has(name)) null else (claims.get(name) as? Number)?.toDouble() ?: throw SignedError("bad_claims")
    val made = time("iat")
    require(made == null || made <= now + SKEW_SECONDS, "bad_claims")
    time("exp")?.let { require(it > now, "expired") }
    if (maxAge != null) require(made != null && made >= now - maxAge, "expired")
    return claims
}
