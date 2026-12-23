package com.krewbot.android

import com.krewbot.android.AccountJoin.State
import kotlinx.coroutines.*
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AccountJoinTest {
    private class Asked(val aid: String, val proof: JSONObject, val patient: Boolean)
    private inner class Phone(scope: CoroutineScope, val cloud: FakeAccounts = FakeAccounts()) {
        val key = softwareKey()
        var google: GoogleSignIn = { fakeGoogleToken(it) }
        val account = KrewBotAccount(cloud, MemoryStore(), scope, { key }, "Pixel", { google(it) })
        val asked = mutableListOf<Asked>()
        val kept = mutableMapOf<String, JSONObject>()
        /** What each assistant answers next: a refusal, or null to let the phone in. */
        val refusals = mutableMapOf<String, String?>()
        var gate: CompletableDeferred<Unit>? = null
        val join = AccountJoin(account, scope, { kept.keys }, { kept[it.getString("fingerprint")] = it }) { assistant, proof, _, _, patient ->
            asked.add(Asked(assistant.aid, proof, patient))
            gate?.await()
            refusals[assistant.aid]?.let { throw RelayError(it) }
            obj("fingerprint" to assistant.aid)
        }
        fun state(aid: String) = join.row(aid)?.state
        suspend fun settle() { yield(); while (join.busy) delay(1) }
        suspend fun start() { join.start(); settle() }
    }
    private fun hosted(aid: String, name: String = aid) = obj("aid" to aid, "place" to "hosted", "name" to name)
    private fun test(work: suspend CoroutineScope.() -> Unit) = runBlocking {
        withTimeout(20_000) { coroutineScope { work(); coroutineContext.cancelChildren() } }
    }
    private suspend fun CoroutineScope.signedIn(vararg aids: String) = Phone(this).also { p ->
        aids.forEach { p.cloud.assistants.put(hosted(it)) }
        p.account.signIn()
        p.account.refresh()
    }

    @Test fun eachPrivateServerJoinsOnceWithoutAskingGoogle() = test {
        val phone = signedIn("a1", "a2")
        phone.google = { fail("Asked Google"); "" }
        phone.start()
        assertEquals(setOf("a1", "a2"), phone.kept.keys)
        assertEquals(2, phone.join.joined)
        assertEquals(phone.account.accountHash, phone.kept["a1"]!!.getString("joinedAccount"))
        assertFalse(phone.asked.any { it.proof.has("idToken") })
        assertTrue(phone.asked.all { it.patient })
        assertNull(phone.state("a1"))
        phone.start()
        assertEquals(2, phone.asked.size)
    }

    @Test fun oneAssistantsTroubleDoesNotHoldBackAnother() = test {
        val phone = signedIn("a1", "a2")
        phone.refusals["a1"] = "asleep"
        phone.start()
        assertEquals(setOf("a2"), phone.kept.keys)
        assertEquals(State.Waking, phone.state("a1"))
        // Tried again by itself, this time without a long wait.
        phone.refusals.clear()
        phone.start()
        assertFalse(phone.asked.last().patient)
        assertEquals(setOf("a1", "a2"), phone.kept.keys)
    }

    @Test fun eachRefusalSaysWhatToDo() = test {
        for ((code, state, retried) in listOf(
            Triple("approval_needed", State.Approval, true), Triple("not_fresh", State.NeedsGoogle, false),
            Triple("bad_token", State.NeedsGoogle, false), Triple("removed_key", State.NeedsGoogle, false),
            Triple("wrong_account", State.Gone, false), Triple("subscription_ended", State.Paused, false),
            Triple("too_many_devices", State.Refused, false), Triple("not_bound", State.Refused, false),
            Triple("not_starting", State.Refused, true), Triple("closed", State.Waking, true), Triple("something_new", State.Waking, true))) {
            val phone = signedIn("a1")
            phone.refusals["a1"] = code
            phone.start()
            assertEquals(code, state, phone.state("a1"))
            assertTrue(code, phone.join.row("a1")!!.text.isNotBlank())
            phone.start()
            assertEquals(code, if (retried) 2 else 1, phone.asked.size)
            assertTrue(phone.kept.isEmpty())
        }
    }

    @Test fun aTapBringsANewSignInMeantForThatAssistant() = test {
        val phone = signedIn("a1")
        phone.refusals["a1"] = "not_fresh"
        phone.start()
        val assistant = phone.join.row("a1")!!.assistant
        phone.google = { throw AccountError("cancelled") }
        phone.join.add(assistant)
        phone.settle()
        assertEquals("", phone.join.error)
        assertEquals(State.NeedsGoogle, phone.state("a1"))
        val nonces = mutableListOf<String>()
        phone.google = { nonces.add(it); fakeGoogleToken(it) }
        phone.refusals.clear()
        phone.join.add(assistant)
        phone.settle()
        assertEquals(listOf(phone.key.assistantNonce("a1")), nonces)
        assertTrue(phone.asked.last().proof.getString("idToken").isNotEmpty())
        assertEquals(setOf("a1"), phone.kept.keys)
    }

    @Test fun signingOutDropsAJoinUnderWay() = test {
        val phone = signedIn("a1")
        phone.gate = CompletableDeferred()
        phone.join.start()
        while (phone.asked.isEmpty()) delay(1)
        phone.join.reset()
        phone.gate!!.complete(Unit)
        phone.settle()
        assertTrue(phone.kept.isEmpty())
        assertNull(phone.state("a1"))
    }
}
