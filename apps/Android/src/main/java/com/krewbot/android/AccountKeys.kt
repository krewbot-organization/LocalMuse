package com.krewbot.android

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.MessageDigest
import java.security.PrivateKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.security.spec.ECParameterSpec
import java.security.spec.ECPoint
import java.security.spec.ECPublicKeySpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyAgreement
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

// The KrewBot account's keys and signed objects, the same bytes as the iPhone's
// (KrewBotAccount.swift, Relay/Signed.swift) and the cloud's PROTOCOL.md.

internal fun ByteArray.base64url(): String = Base64.getUrlEncoder().withoutPadding().encodeToString(this)
internal fun String.fromBase64url(): ByteArray = Base64.getUrlDecoder().decode(this)
internal fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

private fun BigInteger.bytes32(): ByteArray = toByteArray().let { raw ->
    ByteArray(32).also { out ->
        val size = minOf(raw.size, 32)
        raw.copyInto(out, 32 - size, raw.size - size)
    }
}

internal fun publicJwk(key: ECPublicKey) = obj("kty" to "EC", "crv" to "P-256",
    "x" to key.w.affineX.bytes32().base64url(), "y" to key.w.affineY.bytes32().base64url())

internal fun p256(x: ByteArray, y: ByteArray): ECPublicKey {
    val curve = AlgorithmParameters.getInstance("EC").run {
        init(ECGenParameterSpec("secp256r1"))
        getParameterSpec(ECParameterSpec::class.java)
    }
    return KeyFactory.getInstance("EC").generatePublic(ECPublicKeySpec(ECPoint(BigInteger(1, x), BigInteger(1, y)), curve)) as ECPublicKey
}

/** This phone's P-256 key. Its ID (`did`) is the hash of its public key, encoded as SPKI. */
class DeviceKey(private val secret: PrivateKey, val public: ECPublicKey) {
    val jwk: JSONObject get() = publicJwk(public)
    val did: String = sha256(public.encoded).base64url()

    /** The account sign-in's nonce, only ever sent to the accounts service. */
    val joinNonce: String get() = sha256("krewbot-join".toByteArray() + public.encoded).base64url()

    /** The nonce of a sign-in sent to the assistant `aid`. It is no use anywhere else. */
    fun assistantNonce(aid: String): String =
        sha256("krewbot-assistant".toByteArray() + public.encoded + aid.toByteArray()).base64url()

    /** A compact JWS, ES256 only. `kind` names what is signed and the header carries the signer's public key. */
    fun sign(kind: String, claims: JSONObject): String {
        val header = obj("alg" to "ES256", "typ" to kind, "jwk" to jwk)
        val input = header.toString().toByteArray().base64url() + "." + claims.toString().toByteArray().base64url()
        val der = Signature.getInstance("SHA256withECDSA").run {
            initSign(secret)
            update(input.toByteArray())
            sign()
        }
        return input + "." + rawSignature(der).base64url()
    }

    companion object {
        private const val ALIAS = "krewbot-device"

        /** Loaded from the Android Keystore, or made there. The private half never leaves the phone's secure hardware. */
        fun load(): DeviceKey {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            val secret = store.getKey(ALIAS, null) as? PrivateKey
            if (secret != null) return DeviceKey(secret, store.getCertificate(ALIAS).publicKey as ECPublicKey)
            // Few phones have StrongBox. The others keep the key in their trusted execution environment.
            val pair = try { generate(true) } catch (_: StrongBoxUnavailableException) { generate(false) }
            return DeviceKey(pair.private, pair.public as ECPublicKey)
        }

        private fun generate(strongBox: Boolean): KeyPair =
            KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore").run {
                initialize(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_SIGN)
                    .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                    .setDigests(KeyProperties.DIGEST_SHA256).setIsStrongBoxBacked(strongBox).build())
                generateKeyPair()
            }
    }
}

/** Java signs in DER. A JWS carries r and s as 32 bytes each. */
internal fun rawSignature(der: ByteArray): ByteArray {
    fun integer(at: Int): Pair<BigInteger, Int> {
        require(der[at].toInt() == 0x02)
        val end = at + 2 + der[at + 1]
        return BigInteger(der.copyOfRange(at + 2, end)) to end
    }
    require(der[0].toInt() == 0x30 && der[1].toInt() == der.size - 2)
    val (r, next) = integer(2)
    val (s, end) = integer(next)
    require(end == der.size)
    return r.bytes32() + s.bytes32()
}

/** `oh`, the only form of Google's user ID that anything keeps. An Apple account's hash has no "google:". */
internal fun googleAccountHash(sub: String) = sha256("krewbot-owner:google:$sub".toByteArray()).base64url()

/** A JWT's claims, read and not checked. The accounts service checks them. */
internal fun unverifiedClaims(jwt: String) = JSONObject(String(jwt.split(".")[1].fromBase64url(), Charsets.UTF_8))

/** A one-time key. The accounts service encrypts a secret result to it. */
internal class OneTimeKey(private val pair: KeyPair = KeyPairGenerator.getInstance("EC").run {
    initialize(ECGenParameterSpec("secp256r1"))
    generateKeyPair()
}) {
    val jwk: JSONObject get() = publicJwk(pair.public as ECPublicKey)

    /** Opens `epk "." iv "." ciphertext+tag`, made for the request `id`. */
    fun open(box: String, id: String): ByteArray {
        val (epk, iv, sealed) = box.split(".").also { require(it.size == 3) }.map { it.fromBase64url() }
        require(epk.size == 65 && epk[0].toInt() == 4)
        val shared = KeyAgreement.getInstance("ECDH").run {
            init(pair.private)
            doPhase(p256(epk.copyOfRange(1, 33), epk.copyOfRange(33, 65)), true)
            generateSecret()
        }
        // HKDF-SHA256 with an empty salt and a single block of output.
        val extracted = hmac(ByteArray(32), shared)
        val key = hmac(extracted, "krewbot-result:$id".toByteArray() + 1)
        return Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
            updateAAD(id.toByteArray())
            doFinal(sealed)
        }
    }

    private fun hmac(key: ByteArray, data: ByteArray) = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key, "HmacSHA256"))
        doFinal(data)
    }
}
