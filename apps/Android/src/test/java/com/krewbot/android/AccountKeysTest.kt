package com.krewbot.android

import java.math.BigInteger
import java.security.AlgorithmParameters
import java.security.KeyFactory
import java.security.KeyPair
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

/** The cloud's own vectors: the bytes that the accounts service and the assistants check. */
class AccountKeysTest {
    private fun vectors(name: String) = JSONObject(checkNotNull(javaClass.classLoader!!.getResource("cloud/$name.json")).readText())
    private val curve = AlgorithmParameters.getInstance("EC").run {
        init(ECGenParameterSpec("secp256r1"))
        getParameterSpec(ECParameterSpec::class.java)
    }
    private fun number(jwk: JSONObject, name: String) = BigInteger(1, jwk.getString(name).fromBase64url())
    private fun publicKey(jwk: JSONObject) = KeyFactory.getInstance("EC")
        .generatePublic(ECPublicKeySpec(ECPoint(number(jwk, "x"), number(jwk, "y")), curve)) as ECPublicKey
    private fun secretKey(jwk: JSONObject) = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(number(jwk, "d"), curve))

    @Test fun deviceIdNonceAndAccountHashMatchTheCloud() {
        val vector = vectors("google-join")
        val jwk = vector.getJSONObject("device").getJSONObject("publicJwk")
        // Only the public half is used here.
        val key = DeviceKey(softwareSecret(), publicKey(jwk))
        assertEquals(vector.getJSONObject("device").getString("did"), key.did)
        assertEquals(vector.getString("joinNonce"), key.joinNonce)
        for (name in listOf("kty", "crv", "x", "y")) assertEquals(jwk.getString(name), key.jwk.getString(name))
        assertEquals(vector.getString("oh"), googleAccountHash(vector.getString("sub")))
        assertNotEquals(vector.getString("appleOh"), googleAccountHash(vector.getString("sub")))
        val token = vector.rows("tokens").first { it.getString("name") == "valid" }.getString("token")
        assertEquals(vector.getString("sub"), unverifiedClaims(token).getString("sub"))
        assertEquals(vector.getJSONObject("deviceProof").getString("tokenHash"), sha256(token.toByteArray()).base64url())
    }

    private fun softwareSecret() = KeyFactory.getInstance("EC").generatePrivate(ECPrivateKeySpec(BigInteger.TWO, curve))

    @Test fun opensTheCloudsSecretResultForItsRequestOnly() {
        val result = vectors("account-result").getJSONObject("result")
        val jwk = result.getJSONObject("privateJwk")
        val key = OneTimeKey(KeyPair(publicKey(jwk), secretKey(jwk)))
        assertEquals(result.getString("plain"), String(key.open(result.getString("box"), result.getString("requestId"))))
        assertThrows(Exception::class.java) { key.open(result.getString("box"), result.getString("otherRequestId")) }
        assertThrows(Exception::class.java) { OneTimeKey().open(result.getString("box"), result.getString("requestId")) }
    }

    @Test fun signaturesAreSixtyFourBytesWhateverTheirDerLength() {
        val key = softwareKey()
        // DER drops leading zeros and adds sign bytes, so try enough to meet short and long integers.
        repeat(300) { round ->
            val (header, payload, signature) = key.sign("lm-devproof", obj("round" to round)).split(".")
            val raw = signature.fromBase64url()
            assertEquals(64, raw.size)
            val valid = Signature.getInstance("SHA256withECDSAinP1363Format").run {
                initVerify(key.public)
                update("$header.$payload".toByteArray())
                verify(raw)
            }
            assertTrue(valid)
            assertEquals("lm-devproof", JSONObject(String(header.fromBase64url())).getString("typ"))
        }
    }

    @Test fun readsTheCloudsStatusForAnApprovedAndAWaitingDevice() {
        val vector = vectors("account-result")
        val status = AccountStatus(JSONObject(vector.getJSONObject("status").getString("plain")))
        assertEquals(listOf("Ada"), status.assistants.map { it.name })
        assertEquals("iPad Pro", status.approvals.single().name)
        assertEquals("12.5 of 100 hours · resets Dec 1", hoursText(status.hosted.single(), now = 1794470400000))
        val waiting = AccountStatus(JSONObject(vector.getJSONObject("pendingStatus").getString("plain")))
        assertEquals("", waiting.code)
        assertNull(waiting.email)
        assertTrue(waiting.approvals.isEmpty())
    }
}
