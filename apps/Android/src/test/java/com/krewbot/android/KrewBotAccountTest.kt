package com.krewbot.android

import kotlinx.coroutines.*
import org.junit.Assert.*
import org.junit.Test

class KrewBotAccountTest {
    /** Everything runs on this one thread, as on the phone's main thread. The scope ends with the test. */
    private fun test(work: suspend CoroutineScope.() -> Unit) = runBlocking {
        withTimeout(20_000) { coroutineScope { work(); coroutineContext.cancelChildren() } }
    }
    private fun CoroutineScope.phone(cloud: FakeAccounts, key: DeviceKey = softwareKey(), store: MemoryStore = MemoryStore(),
                                     name: String = "Pixel", google: GoogleSignIn = { fakeGoogleToken(it) }) =
        KrewBotAccount(cloud, store, this, { key }, name, google)
    private suspend fun until(done: () -> Boolean) { while (!done()) delay(2) }
    private suspend fun refused(code: String, work: suspend () -> Unit) {
        try { work() } catch (e: AccountError) { assertEquals(code, e.code); return }
        fail("Expected $code")
    }

    @Test fun firstPhoneIsApprovedAndStaysSignedInAcrossRestarts() = test {
        val cloud = FakeAccounts()
        val key = softwareKey()
        val store = MemoryStore()
        val account = phone(cloud, key, store)
        account.signIn()
        assertTrue(account.signedIn && account.approved)
        assertEquals("ann@example.com", account.email)
        assertEquals("7Q4M-2XRT", account.code)
        assertFalse("approvals/ask" in cloud.calls)
        // Google's user ID isn't kept, only its hash.
        assertFalse("108234567890123456789" in store.data!!)
        val restarted = phone(cloud, key, store)
        assertTrue(restarted.signedIn && restarted.approved)
        restarted.refresh()
        assertEquals(listOf("Pixel"), restarted.status!!.devices.map { it.name })
    }

    @Test fun closingGooglesSheetSaysNothingAndLeavesNothing() = test {
        val store = MemoryStore()
        val account = phone(FakeAccounts(), store = store, google = { throw AccountError("cancelled") })
        account.perform { signIn() }
        assertTrue(account.busy)
        until { !account.busy }
        assertEquals("", account.error)
        assertFalse(account.signedIn)
        assertNull(store.data)
    }

    @Test fun aFailureIsSaidAndCanBeTriedAgain() = test {
        val cloud = FakeAccounts()
        val account = phone(cloud)
        for ((code, words) in listOf("offline" to "Couldn't reach KrewBot", "not_enabled" to "isn't available yet", "bad_token" to "didn't go through")) {
            cloud.refuse["google"] = code
            account.perform { signIn() }
            until { !account.busy }
            assertTrue(account.error, words in account.error)
            assertFalse(account.signedIn)
        }
        account.perform { signIn() }
        until { !account.busy }
        assertEquals("", account.error)
        assertTrue(account.signedIn)
    }

    @Test fun signedInEvenWhenTheFirstStatusReadFails() = test {
        val cloud = FakeAccounts()
        val account = phone(cloud)
        cloud.refuse["status"] = "offline"
        account.signIn()
        assertTrue(account.signedIn)
        assertNull(account.status)
        account.resume()
        until { account.status != null }
    }

    @Test fun aSecondPhoneJoinsByItselfWithAutomaticJoin() = test {
        val cloud = FakeAccounts(autoJoin = true)
        phone(cloud).signIn()
        val second = phone(cloud, name = "Galaxy")
        second.signIn()
        until { second.approved && !second.waitingForApproval }
        assertEquals("ann@example.com", second.email)
        assertEquals(1, cloud.calls.count { it == "approvals/ask" })
    }

    @Test fun anApprovedPhoneAllowsAnotherAndItsChainHoldsForTheNext() = test {
        val cloud = FakeAccounts(autoJoin = false)
        val first = phone(cloud)
        first.signIn()
        val second = phone(cloud, name = "Galaxy")
        second.signIn()
        until { second.status != null && cloud.waiting(second.did!!) }
        assertTrue(second.waitingForApproval && !second.approved)
        assertNull(second.email)
        assertEquals(listOf("Android phone"), second.otherDevices)
        first.refresh()
        first.answer(first.status!!.approvals.single(), allow = true)
        assertTrue(first.status!!.approvals.isEmpty())
        until { second.approved && second.status?.code != "" && !second.waitingForApproval }
        // The second signs with a chain of one. The stand-in checks that chain against what it approved.
        val third = phone(cloud, name = "Tablet")
        third.signIn()
        until { cloud.waiting(third.did!!) }
        second.refresh()
        second.answer(second.status!!.approvals.single(), allow = true)
        until { third.approved }
        third.removeDevice(second.did!!)
        assertFalse(third.status!!.devices.any { it.name == "Galaxy" })
        second.refresh()
        assertTrue(!second.signedIn && second.signedOutElsewhere)
    }

    @Test fun aDenyStopsAskingUntilThePersonAsksAgain() = test {
        val cloud = FakeAccounts(autoJoin = false)
        val first = phone(cloud)
        first.signIn()
        val second = phone(cloud)
        second.signIn()
        until { cloud.waiting(second.did!!) }
        first.refresh()
        first.answer(first.status!!.approvals.single(), allow = false)
        until { second.refusal != null }
        assertEquals("denied", second.refusal!!.code)
        assertFalse(second.waitingForApproval)
        repeat(3) { second.refresh() }
        delay(20)
        assertEquals(1, cloud.calls.count { it == "approvals/ask" })
        second.askAgain()
        until { cloud.waiting(second.did!!) }
        assertNull(second.refusal)
        assertEquals(2, cloud.calls.count { it == "approvals/ask" })
    }

    @Test fun aLostRequestIsAskedAgainAtTheNextRead() = test {
        val cloud = FakeAccounts(autoJoin = false)
        phone(cloud).signIn()
        val second = phone(cloud)
        cloud.refuse["approvals/wait"] = "offline"
        second.signIn()
        until { !second.waitingForApproval }
        assertNull(second.refusal)
        second.resume()
        until { second.waitingForApproval && cloud.waiting(second.did!!) }
    }

    @Test fun anAnswerForASignInThatEndedIsDropped() = test {
        val cloud = FakeAccounts(autoJoin = false)
        val root = softwareKey()
        phone(cloud, root).signIn()
        val store = MemoryStore()
        val second = phone(cloud, store = store)
        second.signIn()
        until { cloud.waiting(second.did!!) }
        val did = second.did!!
        second.signOut()
        assertFalse(second.waitingForApproval)
        cloud.approve(did, root, emptyList())
        delay(20)
        assertFalse(second.signedIn || second.approved)
        assertNull(store.data)
    }

    @Test fun signingOutWhileGooglesSheetIsOpenCancelsThatSignIn() = test {
        val cloud = FakeAccounts()
        val sheet = CompletableDeferred<Unit>()
        var wait = false
        val account = phone(cloud, google = { nonce -> if (wait) sheet.await(); fakeGoogleToken(nonce) })
        account.signIn()
        wait = true
        val again = async { runCatching { account.signIn() }.exceptionOrNull() }
        yield()
        account.signOut()
        sheet.complete(Unit)
        assertEquals("cancelled", (again.await() as AccountError).code)
        assertFalse(account.signedIn)
    }

    @Test fun aRenewedTokenReplacesTheKeptOne() = test {
        val cloud = FakeAccounts()
        val key = softwareKey()
        val store = MemoryStore()
        val account = phone(cloud, key, store)
        account.signIn()
        cloud.renewed = "renewed-token"
        account.refresh()
        assertTrue("renewed-token" in store.data!!)
        phone(cloud, key, store).refresh()
    }

    @Test fun settingsSignOutAndOfflineSignOut() = test {
        val cloud = FakeAccounts()
        val store = MemoryStore()
        val account = phone(cloud, store = store)
        account.signIn()
        account.setAutoJoin(false)
        assertFalse(account.status!!.autoJoin || cloud.autoJoin)
        cloud.refuse["sign-out"] = "offline"
        refused("unreachable") { account.signOut() }
        assertTrue(account.signedIn)
        account.signOut()
        assertFalse(account.signedIn)
        assertNull(store.data)
        assertTrue(cloud.devices.isEmpty())
    }

    @Test fun resetSignsOutHereEvenOffline() = test {
        val cloud = FakeAccounts()
        val store = MemoryStore()
        val account = phone(cloud, store = store)
        account.signIn()
        cloud.refuse["sign-out"] = "offline"
        account.signOutHere()
        assertFalse(account.signedIn)
        assertNull(store.data)
        until { cloud.calls.last() == "sign-out" }
    }

    @Test fun deletingTakesANewGoogleSignInAndForgetsTheAccount() = test {
        val cloud = FakeAccounts()
        val store = MemoryStore()
        // Google gives a new token each time, even for one nonce.
        var tokens = 0
        val account = phone(cloud, store = store, google = { fakeGoogleToken(it) + (++tokens) })
        account.signIn()
        cloud.refuse["delete"] = "subscription_active"
        refused("subscription_active") { account.delete() }
        assertTrue(account.signedIn)
        account.delete()
        assertEquals(3, tokens)
        assertTrue(cloud.deleted && account.deleted && !account.signedIn)
        assertNull(store.data)
    }

    @Test fun anAccountDeletedOnAnotherPhoneIsSaid() = test {
        val cloud = FakeAccounts()
        val account = phone(cloud)
        account.signIn()
        cloud.deleted = true
        account.refresh()
        assertTrue(account.deleted && !account.signedIn && !account.signedOutElsewhere)
    }

    @Test fun anUnreadableRecordIsSignedOutAndNotDeleted() = test {
        val store = MemoryStore().apply { data = "{\"token\":1}" }
        val account = phone(FakeAccounts(), store = store)
        assertFalse(account.signedIn)
        assertNotNull(store.data)
    }
}
